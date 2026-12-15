// Entry point: validates config (refusing to start on any problem), builds the blob store
// (for s3, checking once that the bucket is reachable with the given keys), builds the DWS
// Viewer API client only for a Viewer build with DWS_API_KEY set (the key never enters the
// config; no call is made at startup, since every DWS call is metered), builds the Markdown
// rendition routes for `get` (renditions.ts: HTML in the hub; PDF, DOCX and XLSX through DWS
// only with DWS_RENDITIONS=1), connects,
// optionally migrates (MIGRATE_ON_START=1), serves, and starts the scheduled general blob
// purge (every PURGE_INTERVAL_SECONDS, see purge-schedule.ts; each run first sweeps the
// comments of deleted items, then purges blobs). With DWS it also starts the working-copy re-key
// sweep (every minute, whatever PURGE_INTERVAL_SECONDS says). On SIGTERM/SIGINT it stops both
// schedules (an in-flight run stops between rows) and waits for re-keys a sharing request
// stopped waiting for, ends every in-flight comment wait
// (answered as a timeout, waits.ts) and drains the server, waits for both, then closes the
// database pool; a 10 s timer forces the exit if that takes longer.

import {
  type AiGatewayProvider,
  aiGatewayFromEnv,
  type BlobStore,
  ConnectorRegistry,
  connect,
  type DwsViewerClient,
  dwsViewerClientFromEnv,
  FsBlobStore,
  formatViewerPurgeRun,
  formatWorkingCopyMaintenance,
  formatWorkingCopyRekeySweep,
  githubConnectorFromEnv,
  linearConnectorFromEnv,
  maintainWorkingCopies,
  migrateDatabase,
  purgeDeletedItemComments,
  purgeDeletedItemPageData,
  purgePendingBlobs,
  purgeViewerDocuments,
  reconcileViewerDocuments,
  s3BlobStoreFromEnv,
  slackFromEnv,
  storage2BlobStoreFromEnv,
  sweepWorkingCopyRekeys,
  waitForBackgroundRekeys,
  waitForSettlingUploads,
} from "@artifact-hub/core";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { cliReleasesFromEnv } from "./cli-releases.js";
import { type Config, ConfigError, loadConfig } from "./config.js";
import { loadMcpSkills } from "./mcp-skills.js";
import { oidcSecretsFromEnv } from "./oidc.js";
import { scheduledPurgeRun, startPurgeSchedule, startRekeySweep } from "./purge-schedule.js";
import { RENDITION_DRAIN_GRACE_MS, RENDITION_DRAIN_SETTLE_MS, RenditionBuilds } from "./rendition-builds.js";
import { describeRenditionRoutes, renditionRoutes } from "./renditions.js";
import { createSlackEvents, type SlackEvents } from "./slack.js";
import { createSlackPosts, type SlackPosts } from "./slack-posts.js";
import { WaitService } from "./waits.js";
import { loadWebEdition } from "./web.js";

function describeDatabase(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}:${u.port || "5432"}${u.pathname}`; // never print credentials
  } catch {
    return "(unparseable URL)";
  }
}

const BUCKET_CHECK_DEADLINE_MS = 20_000;

/**
 * The configured driver. For s3 the store is built from the environment (the keys never pass
 * through Config) and one HeadBucket must succeed, so a wrong secret or bucket name stops the
 * deploy instead of failing the first upload. Exits the process on failure.
 */
async function openBlobStore(config: Config): Promise<BlobStore> {
  if (config.blobDriver === "fs") {
    console.log(`hub: blob store fs at ${config.blobRoot}`);
    return new FsBlobStore(config.blobRoot as string);
  }
  if (config.blobDriver === "storage2") {
    const where = `${config.storage2?.endpointHost}${config.storage2?.tenantId ? ` (tenant ${config.storage2.tenantId})` : ""}`;
    console.log(`hub: blob store storage2 at ${where}`);
    return storage2BlobStoreFromEnv(process.env);
  }
  const where = `bucket ${config.s3?.bucket} at ${config.s3?.endpointHost}`;
  console.log(`hub: blob store s3, ${where}`);
  try {
    const store = s3BlobStoreFromEnv(process.env);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      store.verifyBucket(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`no answer within ${BUCKET_CHECK_DEADLINE_MS} ms`)),
          BUCKET_CHECK_DEADLINE_MS,
        );
      }),
    ]).finally(() => clearTimeout(timer));
    return store;
  } catch (err) {
    // The message names the operation, bucket, status and code; it never holds a key.
    console.error(
      `hub: refusing to start: object storage check failed for ${where}: ${(err as Error).message}`,
    );
    process.exit(1);
  }
}

async function main(): Promise<void> {
  let config: Config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`hub: refusing to start.\n${err.message}`);
      process.exit(1);
    }
    throw err;
  }

  // Validate packaged guidance before opening storage, database connections or schedulers.
  // An absent, malformed or unexpected catalog is a failed deployment, not an empty feature.
  const mcpSkills = await loadMcpSkills();
  const cliReleases = cliReleasesFromEnv(process.env);
  const blobs = await openBlobStore(config);
  // Built here so that DWS_RENDITIONS=1 without a usable key stops the start; createApp hands
  // them to `get` (AppOptions.renditions), which uses the first route that serves the item's kind.
  const renditions = renditionRoutes(config, process.env);
  // Builds a get left running (it answered pending); drained, then cancelled, at shutdown.
  const renditionBuilds = new RenditionBuilds();
  console.log(`hub: markdown renditions: ${describeRenditionRoutes(renditions)}`);
  if (config.dwsRenditions) {
    console.log(`hub: dws renditions for data classes: ${config.dwsRenditionDataClasses.join(", ")}`);
  }
  let dws: DwsViewerClient | undefined;
  // A conversion key alone must not start a Viewer client or its document maintenance jobs.
  if (config.dwsApiKeyConfigured && (await loadWebEdition(config.webDist)).nutrientViewers) {
    dws = dwsViewerClientFromEnv(process.env);
    const engineSummary =
      config.dwsDocumentEngineOrigins.length > 0
        ? config.dwsDocumentEngineOrigins.join(" ")
        : "auto (*.nutrient.io, *.nutrient-powered.io)";
    console.log(
      `hub: pdf viewer: DWS Viewer API at ${config.dwsApiHost}, engines ${engineSummary}, at most ${config.dwsMaxDocuments} documents, sessions ${config.dwsSessionTtlSeconds} s, account dedicated: ${config.dwsAccountDedicated ? `yes (unknown documents older than ${config.dwsUnknownDocumentMinAgeSeconds} s are deleted)` : "no (unknown documents are only counted)"}`,
    );
  }
  let ai: AiGatewayProvider | undefined;
  if (config.ai.configured) {
    ai = aiGatewayFromEnv(process.env, {
      nodeEnv: config.nodeEnv,
      allowedModels: config.ai.models,
      defaultModel: config.ai.defaultModel,
    });
    console.log(
      `hub: ai gateway: ${config.ai.apiHost}, models ${config.ai.models.join(", ")} (default ${config.ai.defaultModel}), rate ${config.ai.rateMaxCalls}/${config.ai.rateWindowSeconds}s, budget ${config.ai.dailyTokenBudgetPerItem} tokens/24h per item`,
    );
  }

  const handle = connect(config.databaseUrl);
  if (config.migrateOnStart) {
    await migrateDatabase(handle.db);
    console.log(`hub: migrations applied to ${describeDatabase(config.databaseUrl)}`);
  }
  // Kept here so shutdown can end every in-flight `wait` (answered as a timeout) before the
  // server drains; otherwise a wait would hold its connection open for up to 50 s.
  const waits = new WaitService();
  // Slack: the token and signing secret are read from the environment by core's
  // slackFromEnv and stay inside the client and the verifier. No Slack call at startup.
  let slackEvents: SlackEvents | undefined;
  let slackPosts: SlackPosts | undefined;
  if (config.slack) {
    const { api, verifier } = slackFromEnv(process.env);
    slackEvents = createSlackEvents({
      config,
      db: handle.db,
      api,
      verifier,
      onInboundComment: () => slackPosts?.kick(),
    });
    // Thread replies for comments: a sweep every minute, and a run soon after each comment.
    slackPosts = createSlackPosts({
      config,
      db: handle.db,
      deps: { db: handle.db, blobs },
      api,
      events: slackEvents,
    });
    slackEvents.start();
    slackPosts.start();
    console.log(
      `hub: slack: workspace ${config.slack.teamId}, Web API at ${config.slack.apiHost}, unfurls for ${config.appOrigin}, at most ${config.slack.unfurlMaxMembers} members`,
    );
  }
  // External read-only connectors: credentials are read only by core's
  // *ConnectorFromEnv helpers and never enter Config, /api/config, logs, or the artifact sandbox.
  let connectors: ConnectorRegistry | undefined;
  const registerConnector = (provider: Parameters<ConnectorRegistry["register"]>[0]) => {
    connectors = (connectors ?? new ConnectorRegistry()).register(provider);
  };
  if (config.linearConfigured) {
    const linear = linearConnectorFromEnv(process.env, { nodeEnv: config.nodeEnv });
    if (linear) {
      registerConnector(linear);
      console.log("hub: connector:linear ready");
    }
  }
  if (config.githubConfigured) {
    const github = githubConnectorFromEnv(process.env, { nodeEnv: config.nodeEnv });
    if (github) {
      registerConnector(github);
      console.log("hub: connector:github ready");
    }
  }
  const app = createApp({
    config,
    db: handle.db,
    blobs,
    oidcSecrets: oidcSecretsFromEnv(process.env),
    mcpSkills,
    ...(cliReleases ? { cliReleases } : {}),
    waits,
    renditions: { routes: renditions, builds: renditionBuilds },
    ...(dws ? { dws } : {}),
    ...(ai ? { ai } : {}),
    ...(slackEvents ? { slackEvents } : {}),
    ...(slackPosts ? { slackPosts } : {}),
    ...(connectors ? { connectors } : {}),
  });
  // HOST=:: (the image and fly.toml) listens on IPv6 and, through Node's dual-stack default,
  // on IPv4 too: Fly's private network (`fly proxy`) is IPv6 only.
  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
    const address = info.family === "IPv6" ? `[${info.address}]` : info.address;
    console.log(
      `hub: listening on http://${address}:${info.port} (auth ${config.authMode}, ${config.nodeEnv})`,
    );
  });
  // The same CoreDeps createApp builds (no hooks: those are test seams). Each run first removes
  // the comments and threads of items deleted by code from before Milestone 2 (a failure there
  // is logged and the run goes on). It also retires abandoned DWS uploads, retries the DWS
  // document deletes that are still pending (eviction, item deletion, orphans), and reconciles
  // DWS's document list with the hub's rows.
  const deps = {
    db: handle.db,
    blobs,
    ...(dws
      ? {
          viewerStore: dws,
          viewerLimits: {
            maxDocuments: config.dwsMaxDocuments,
            sessionTtlMs: config.dwsSessionTtlSeconds * 1000,
          },
        }
      : {}),
  };
  const purgeSchedule = startPurgeSchedule({
    intervalMs: config.purgeIntervalSeconds * 1000,
    run: (signal) =>
      scheduledPurgeRun(signal, {
        sweepComments: (s) => purgeDeletedItemComments(deps, { signal: s }),
        sweepPageData: (s) => purgeDeletedItemPageData(deps, { signal: s }),
        purgeBlobs: (s) => purgeBlobsAndViewerDocuments(s),
      }),
  });

  // Access removal's retry (review of #25): a re-key the sharing request stopped
  // waiting for, or that a process died in, and an old document whose delete failed. Not tied to
  // the purge, so it runs also with PURGE_INTERVAL_SECONDS=0, and within a minute.
  const rekeySweep = dws
    ? startRekeySweep({
        run: async (signal) => {
          const started = Date.now();
          try {
            const r = await sweepWorkingCopyRekeys(deps, {
              store: dws,
              maxDocuments: config.dwsMaxDocuments,
              sessionTtlMs: config.dwsSessionTtlSeconds * 1000,
              signal,
              log: (line) => console.log(line),
              error: (line) => console.error(line),
            });
            const did = r.rekey.rekeyed + r.rekey.lost + r.purge.attempted;
            return did > 0 ? formatWorkingCopyRekeySweep(r, Date.now() - started) : null;
          } catch (err) {
            throw new Error(dws.redact(String((err as Error).message)));
          }
        },
      })
    : null;

  async function purgeBlobsAndViewerDocuments(signal: AbortSignal) {
    const result = await purgePendingBlobs(deps, { signal });
    if (dws && !signal.aborted) {
      const started = Date.now();
      try {
        const v = await purgeViewerDocuments(deps, dws, { signal });
        if (v.attempted > 0 || v.retired > 0) console.log(formatViewerPurgeRun(v, Date.now() - started));
      } catch (err) {
        console.error(`hub: viewer document purge run failed: ${dws.redact(String((err as Error).message))}`);
      }
      // PDF working copies: retire dead creates, finish re-keys, end clean idle copies
      // (nothing lost) and delete ended ones at DWS. Copies holding unsaved markup are kept.
      if (!signal.aborted) {
        const startedWc = Date.now();
        try {
          const m = await maintainWorkingCopies(deps, {
            store: dws,
            maxDocuments: config.dwsMaxDocuments,
            sessionTtlMs: config.dwsSessionTtlSeconds * 1000,
            signal,
            log: (line) => console.log(line),
            error: (line) => console.error(line),
          });
          if (m.retired + m.rekey.rekeyed + m.rekey.lost + m.idleEnded + m.purge.attempted > 0) {
            console.log(formatWorkingCopyMaintenance(m, Date.now() - startedWc));
          }
        } catch (err) {
          console.error(
            `hub: pdf working copy maintenance failed: ${dws.redact(String((err as Error).message))}`,
          );
        }
      }
      // Compare DWS's list with our rows: unknown documents (lost uploads, other tools' files)
      // count toward the cap, and are deleted only on an account declared dedicated.
      if (!signal.aborted) {
        try {
          await reconcileViewerDocuments(deps, dws, {
            deleteUnknown: config.dwsAccountDedicated,
            unknownMinAgeMs: config.dwsUnknownDocumentMinAgeSeconds * 1000,
            signal,
            log: (line) => console.log(line),
            warn: (line) => console.warn(line),
            error: (line) => console.error(line),
          });
        } catch (err) {
          console.error(`hub: viewer reconciliation failed: ${dws.redact(String((err as Error).message))}`);
        }
      }
    }
    return result;
  }

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`hub: ${signal} received, draining`);
    const force = setTimeout(() => {
      console.error("hub: shutdown timed out");
      process.exit(1);
    }, 10_000);
    force.unref();
    // Started now, so an in-flight purge run stops between rows while the server drains.
    const purgeStopped = purgeSchedule.stop();
    const sweepStopped = rekeySweep?.stop() ?? Promise.resolve();
    // In-flight waits answer at once (as a timeout), so their requests finish and server.close
    // is not held open by them.
    waits.drain();
    slackEvents?.stop();
    const slackStopped = slackPosts?.stop() ?? Promise.resolve();
    // Rendition builds in flight: waited for up to 2.5 s, then cancelled through their signal (a
    // cancelled build records its failed attempt within 1.5 s more). Inside Fly's shutdown window:
    // fly.toml sets no kill_timeout, so Fly kills the machine 5 s after its signal.
    const buildsStopped = renditionBuilds
      .drain(RENDITION_DRAIN_GRACE_MS, RENDITION_DRAIN_SETTLE_MS)
      .then((d) => {
        if (d.finished + d.cancelled > 0) {
          console.log(`hub: rendition builds at shutdown: ${d.finished} finished, ${d.cancelled} cancelled`);
        }
      });
    server.close(async (err) => {
      await purgeStopped; // never rejects; an in-flight run must not meet a closed pool
      await sweepStopped; // the same for the re-key sweep
      await waitForBackgroundRekeys(); // a move a sharing request stopped waiting for
      await slackStopped; // a reply run in flight finishes before the pool closes
      await buildsStopped; // a rendition build records its outcome before the pool closes
      // After the drain: a build it cancelled during its store registers that store here
      // as it returns. Also the release of a stopped save's upload still in flight.
      await waitForSettlingUploads();
      await handle.close().catch(() => {});
      console.log("hub: stopped");
      process.exit(err ? 1 : 0);
    });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

await main();
