import { readFileSync } from "node:fs";
import { GetObjectCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Hono } from "hono";
import { html } from "hono/html";

const versionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const platforms = [
  { os: "Linux", name: "linux", extension: "" },
  { os: "macOS", name: "darwin", extension: "" },
  { os: "Windows", name: "windows", extension: ".exe" },
];
const releases = platforms.flatMap(({ os, name, extension }) => [
  {
    platformKey: `${name}-amd64`,
    label: `${os} x86-64`,
    asset: `nudocs-hub-${name}-amd64${extension}`,
    legacyAsset: `hub-${name}-amd64${extension}`,
  },
  {
    platformKey: `${name}-arm64`,
    label: `${os} ARM64`,
    asset: `nudocs-hub-${name}-arm64${extension}`,
    legacyAsset: `hub-${name}-arm64${extension}`,
  },
]);
const assets = new Set([
  "SHA256SUMS",
  ...releases.map(({ asset }) => asset),
  ...releases.map(({ legacyAsset }) => legacyAsset),
]);
const installerPlatforms = releases.filter(({ asset }) => !asset.endsWith(".exe"));
const installerAssets = new Set([
  ...installerPlatforms.map(({ asset }) => asset),
  ...installerPlatforms.map(({ legacyAsset }) => legacyAsset),
]);
const latestCache = "public, max-age=30, no-transform";
const versionCache = "public, max-age=31536000, immutable, no-transform";
export const CLI_RELEASE_PATH = "/api/public/release-cli";
export const CLI_INSTALL_PATH = "/api/public/install-hub.sh";
const installer = readFileSync(new URL("./install-hub.sh", import.meta.url), "utf8");
const manifestKey = "latest.json";
const manifestV2Key = "latest-v2.json";
const maxManifestBytes = 1024;
const maxChecksumBytes = 4096;
/** Maximum CLI binary size accepted by `nhub self-update` (64 MiB; matches `maxUpdateBytes` in Go). */
export const MAX_CLI_RELEASE_BINARY_BYTES = 64 * 1024 * 1024;

export type ReadCliRelease = (
  key: string,
  head?: boolean,
  signal?: AbortSignal,
) => Promise<{ size: number; body: ReadableStream | null } | null>;

export function cliReleasesFromEnv(env: NodeJS.ProcessEnv): ReadCliRelease | undefined {
  const bucket = env.CLI_RELEASE_BUCKET?.trim();
  if (!bucket) return undefined;
  const accessKeyId = env.CLI_RELEASE_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.CLI_RELEASE_SECRET_ACCESS_KEY?.trim();
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(
      "CLI_RELEASE_BUCKET requires CLI_RELEASE_ACCESS_KEY_ID and CLI_RELEASE_SECRET_ACCESS_KEY",
    );
  }
  const client = new S3Client({
    endpoint: "https://t3.storage.dev",
    region: "auto",
    credentials: { accessKeyId, secretAccessKey },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    requestHandler: { connectionTimeout: 3000, requestTimeout: 5000, socketTimeout: 15000 },
    maxAttempts: 2,
  });

  return async (key, head, signal) => {
    const input = { Bucket: bucket, Key: key };
    const timeoutSignal = AbortSignal.timeout(10000);
    const abortSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
    const options = { abortSignal };
    try {
      if (head) {
        const { ContentLength } = await client.send(new HeadObjectCommand(input), options);
        return { size: ContentLength ?? 0, body: null };
      }
      const command = new GetObjectCommand(input);
      if (key === manifestV2Key || key === manifestKey || key.endsWith("/manifest.json")) {
        // Tigris can serve an old manifest from its regional cache after publication.
        command.middlewareStack.add(
          (next) => (args) => {
            const { request } = args;
            if (request && typeof request === "object" && "headers" in request && request.headers) {
              Object.assign(request.headers, { "cache-control": "no-cache" });
            }
            return next(args);
          },
          { step: "build", name: "revalidateCliReleaseManifest" },
        );
      }
      const { Body, ContentLength } = await client.send(command, options);
      if (!Body || ContentLength === undefined) throw new Error("Incomplete CLI release object");
      return { size: ContentLength, body: Body.transformToWebStream() };
    } catch (error) {
      if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404)
        return null;
      throw new Error("CLI release storage request failed");
    }
  };
}

interface ValidatedReleaseInventory {
  version: string;
  checksums: Map<string, string>;
  available: Array<{ platformKey: string; label: string; asset: string }>;
  installerChecksums: Map<string, string>;
  installerReady: boolean;
  incomplete: boolean;
  inconclusivePlatforms: string[];
}

class InvalidChecksumInventoryError extends Error {}
class InvalidMetadataContentError extends Error {}

export interface CliReleaseAvailability {
  installerReady: boolean;
  hasManualDownloads: boolean;
  /** False when a configured release store could not be verified (timeout or transient storage error). */
  verified?: boolean;
}

/** End-to-end discovery deadline for `/latest.json`, leaving delivery headroom inside Go's 2s check. */
const DISCOVERY_TOTAL_BUDGET_MS = 1500;
/** Generous interactive deadline for `/downloads`, `/install-hub.sh`, and setup-guide availability. */
const INTERACTIVE_PROBE_BUDGET_MS = 5000;

async function readWithDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
  deadlineMs: number | undefined,
  onTimeout: () => T,
): Promise<T> {
  if (deadlineMs === undefined) {
    return run(new AbortController().signal);
  }
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) return onTimeout();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      try {
        resolve(onTimeout());
      } catch (err) {
        reject(err);
      }
    }, remaining);
    timer.unref?.();
  });
  try {
    return await Promise.race([run(controller.signal), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readMetadataObject(
  read: ReadCliRelease,
  key: string,
  maxBytes: number,
  deadlineMs?: number,
): Promise<string | null> {
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let bodyToCancel: ReadableStream | null = null;
  return readWithDeadline(
    async (signal) => {
      const object = await read(key, false, signal);
      if (signal.aborted) {
        await object?.body?.cancel().catch(() => {});
        throw new Error("CLI release metadata request timed out");
      }
      if (!object) return null;
      if (object.size < 1 || object.size > maxBytes) {
        await object.body?.cancel().catch(() => {});
        throw new InvalidMetadataContentError("Invalid CLI release metadata size");
      }
      if (!object.body) return "";
      bodyToCancel = object.body;
      const reader = object.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
      activeReader = reader;
      bodyToCancel = null;
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      let text = "";
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new InvalidMetadataContentError("Invalid CLI release metadata size");
          }
          try {
            text += decoder.decode(value, { stream: true });
          } catch {
            await reader.cancel().catch(() => {});
            throw new InvalidMetadataContentError("Invalid UTF-8 in CLI release metadata");
          }
        }
        try {
          text += decoder.decode();
        } catch {
          throw new InvalidMetadataContentError("Invalid UTF-8 in CLI release metadata");
        }
        return text;
      } finally {
        activeReader = null;
        reader.releaseLock();
      }
    },
    deadlineMs,
    () => {
      void activeReader?.cancel().catch(() => {});
      void bodyToCancel?.cancel().catch(() => {});
      throw new Error("CLI release metadata request timed out");
    },
  );
}

function parseLatestVersionManifest(content: string): string {
  let manifest: unknown;
  try {
    manifest = JSON.parse(content);
  } catch {
    throw new InvalidMetadataContentError("Invalid CLI release manifest JSON");
  }
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("version" in manifest) ||
    typeof manifest.version !== "string" ||
    !versionPattern.test(manifest.version)
  ) {
    throw new InvalidMetadataContentError("Invalid CLI release manifest version");
  }
  return manifest.version;
}

function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map((part) => BigInt(part));
  const pb = b.split(".").map((part) => BigInt(part));
  for (let i = 0; i < 3; i++) {
    const va = pa[i] ?? 0n;
    const vb = pb[i] ?? 0n;
    if (va !== vb) return va > vb ? 1 : -1;
  }
  return 0;
}

async function readAndParseLatestPointer(
  read: ReadCliRelease,
  key: string,
  deadlineMs?: number,
): Promise<string | null> {
  const content = await readMetadataObject(read, key, maxManifestBytes, deadlineMs);
  return content !== null ? parseLatestVersionManifest(content) : null;
}

type LegacyPointerOutcome = { kind: "valid"; version: string } | { kind: "missing" } | { kind: "malformed" };

interface LegacyLatestCache {
  /** Last confirmed valid version (preserved across transient outages, cleared on confirmed missing/malformed). */
  lastVerified: string | null;
  /** Latest authoritative non-transient outcome (valid / missing / malformed) in read-start sequence order. */
  lastOutcome: LegacyPointerOutcome | null;
  nextReadSeq: number;
  lastWrittenSeq: number;
}

function startLegacyCacheRead(cache?: LegacyLatestCache): number {
  if (!cache) return 0;
  cache.nextReadSeq += 1;
  return cache.nextReadSeq;
}

function updateLegacyCache(
  cache: LegacyLatestCache | undefined,
  seq: number,
  outcome: LegacyPointerOutcome,
): void {
  if (!cache || seq < cache.lastWrittenSeq) return;
  cache.lastOutcome = outcome;
  cache.lastVerified = outcome.kind === "valid" ? outcome.version : null;
  cache.lastWrittenSeq = seq;
}

function resolveAuthoritativeLegacyOutcome(
  cache: LegacyLatestCache | undefined,
  seq: number,
  localOutcome: LegacyPointerOutcome,
): { superseded: boolean; outcome: LegacyPointerOutcome } {
  updateLegacyCache(cache, seq, localOutcome);
  if (cache && seq < cache.lastWrittenSeq && cache.lastOutcome !== null) {
    return { superseded: true, outcome: cache.lastOutcome };
  }
  return { superseded: false, outcome: localOutcome };
}

interface LatestVersionResolution {
  version: string | null;
  legacyLatest: string | null;
  /** True when `latest.json` did not settle before the grace window expired while falling back to v2. */
  legacyUnresolved?: boolean;
  prefetchedInventory?: {
    version: string;
    promise: ReturnType<typeof loadValidatedInventoryForVersion>;
  };
}

async function readLatestVersionInfo(
  read: ReadCliRelease,
  deadlineMs?: number,
  legacyCache?: LegacyLatestCache,
  prefetchPlatforms?: typeof releases,
): Promise<LatestVersionResolution> {
  // Parse BOTH `latest-v2.json` and legacy `latest.json` inside independently settled promises so
  // malformed JSON or a transient failure on legacy `latest.json` never blocks a healthy v2
  // release. Give legacy-only buckets most of the budget (reserving >= 400ms for inventory
  // validation) when `latest-v2.json` is absent (404), and start speculative legacy inventory
  // validation as soon as `latest.json` resolves while `latest-v2.json` is still pending so a slow
  // v2 404 never consumes the inventory budget on a legacy-only store.
  const startMs = Date.now();
  const remainingMs = deadlineMs !== undefined ? Math.max(0, deadlineMs - startMs) : undefined;
  const discoveryReserveMs = remainingMs !== undefined ? Math.min(400, Math.floor(remainingMs * 0.5)) : 0;
  const legacyFullDeadlineMs =
    deadlineMs !== undefined && remainingMs !== undefined
      ? startMs + Math.max(0, remainingMs - discoveryReserveMs)
      : undefined;
  const legacyReadSeq = startLegacyCacheRead(legacyCache);
  const v2Promise = readAndParseLatestPointer(read, manifestV2Key, deadlineMs);
  const v1Promise = readAndParseLatestPointer(read, manifestKey, legacyFullDeadlineMs);
  // Apply legacy cache updates/invalidations in read-start sequence order even if `v1Promise`
  // settles after the discovery grace window, so an older slow read can never restore a stale
  // version after a newer request already observed malformed/missing legacy metadata.
  v1Promise.then(
    (value) => {
      updateLegacyCache(
        legacyCache,
        legacyReadSeq,
        value !== null ? { kind: "valid", version: value } : { kind: "missing" },
      );
    },
    (err) => {
      if (err instanceof InvalidMetadataContentError) {
        updateLegacyCache(legacyCache, legacyReadSeq, { kind: "malformed" });
      }
    },
  );

  let v2Settled = false;
  let v2ResolvedVersion: string | null = null;
  v2Promise.then(
    (v) => {
      v2Settled = true;
      v2ResolvedVersion = v;
    },
    () => {
      v2Settled = true;
    },
  );

  let prefetchedInventory: LatestVersionResolution["prefetchedInventory"];
  if (prefetchPlatforms) {
    v1Promise.then(
      (v1Ver) => {
        if (
          v1Ver !== null &&
          (!v2Settled || v2ResolvedVersion === null || compareSemver(v1Ver, v2ResolvedVersion) > 0)
        ) {
          const promise = loadValidatedInventoryForVersion(read, v1Ver, prefetchPlatforms, deadlineMs, v1Ver);
          // Prevent unhandled rejections if a newer v2 release wins and this speculative probe is discarded.
          promise.catch(() => {});
          prefetchedInventory = { version: v1Ver, promise };
        }
      },
      () => {},
    );
  }

  const v2Version = await v2Promise;
  if (v2Version !== null) {
    // Valid v2 candidate is already in hand: wait a bounded share of the remaining budget for
    // `latest.json` (up to 350ms on tight 1.5s automatic checks, up to 1250ms on 5s interactive
    // routes so healthy 500ms legacy reads resolve higher releases instead of falling back to v2).
    const remainingAfterV2 = deadlineMs !== undefined ? Math.max(0, deadlineMs - Date.now()) : 5000;
    const graceCapMs = remainingAfterV2 > 2000 ? 1250 : 350;
    const graceMs =
      deadlineMs !== undefined ? Math.max(0, Math.min(graceCapMs, Math.floor(remainingAfterV2 * 0.25))) : 350;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const v1Race = await Promise.race<
      | { settled: true; ok: true; value: string | null }
      | { settled: true; ok: false; invalidContent: boolean }
      | { settled: false }
    >([
      v1Promise.then(
        (value) => ({ settled: true as const, ok: true as const, value }),
        (err) => ({
          settled: true as const,
          ok: false as const,
          invalidContent: err instanceof InvalidMetadataContentError,
        }),
      ),
      new Promise<{ settled: false }>((resolve) => {
        graceTimer = setTimeout(() => resolve({ settled: false }), graceMs);
      }),
    ]).finally(() => {
      if (graceTimer) clearTimeout(graceTimer);
    });
    if (v1Race.settled && (v1Race.ok || v1Race.invalidContent)) {
      const localOutcome: LegacyPointerOutcome = v1Race.ok
        ? v1Race.value !== null
          ? { kind: "valid", version: v1Race.value }
          : { kind: "missing" }
        : { kind: "malformed" };
      // Apply read-sequence ordering to BOTH cache updates and response selection across valid,
      // missing, and malformed reads so an older read never overrides a newer authoritative state.
      const { superseded, outcome } = resolveAuthoritativeLegacyOutcome(
        legacyCache,
        legacyReadSeq,
        localOutcome,
      );
      if (outcome.kind !== "valid") {
        return { version: v2Version, legacyLatest: null };
      }
      const effectiveLegacy = outcome.version;
      const selected = compareSemver(v2Version, effectiveLegacy) >= 0 ? v2Version : effectiveLegacy;
      const canReusePrefetch =
        prefetchedInventory?.version === selected &&
        (!superseded || (v1Race.ok && v1Race.value === effectiveLegacy));
      return {
        version: selected,
        legacyLatest: effectiveLegacy,
        ...(canReusePrefetch ? { prefetchedInventory } : {}),
      };
    }
    if (!v1Race.settled) {
      // Legacy read is still pending when the grace window expires (could still settle as a higher
      // release or malformed content after the grace window); select the healthy v2 release AND
      // mark `legacyUnresolved: true` so callers return `Cache-Control: no-store` instead of
      // caching a potentially stale fallback for 30s.
      return { version: v2Version, legacyLatest: null, legacyUnresolved: true };
    }
    // Settled transient storage failure on `latest.json`: preserve a previously verified higher
    // legacy version so brief storage blips do not downgrade fresh installs.
    const preservedLegacy = legacyCache?.lastVerified ?? null;
    if (preservedLegacy !== null && compareSemver(preservedLegacy, v2Version) > 0) {
      return {
        version: preservedLegacy,
        legacyLatest: preservedLegacy,
        ...(prefetchedInventory?.version === preservedLegacy ? { prefetchedInventory } : {}),
      };
    }
    return { version: v2Version, legacyLatest: preservedLegacy };
  }

  // Legacy-only deployment (`latest-v2.json` absent): await `latest.json` with its full reserved budget.
  let localLegacyOutcome: LegacyPointerOutcome;
  try {
    const v1Version = await v1Promise;
    localLegacyOutcome = v1Version !== null ? { kind: "valid", version: v1Version } : { kind: "missing" };
  } catch (err) {
    if (err instanceof InvalidMetadataContentError) {
      localLegacyOutcome = { kind: "malformed" };
    } else {
      throw err;
    }
  }
  const { superseded, outcome } = resolveAuthoritativeLegacyOutcome(
    legacyCache,
    legacyReadSeq,
    localLegacyOutcome,
  );
  if (outcome.kind === "malformed") {
    throw new InvalidMetadataContentError("Invalid legacy CLI release manifest");
  }
  if (outcome.kind === "missing") {
    return { version: null, legacyLatest: null };
  }
  const effectiveLegacy = outcome.version;
  const canReusePrefetch =
    prefetchedInventory?.version === effectiveLegacy &&
    (!superseded || (localLegacyOutcome.kind === "valid" && localLegacyOutcome.version === effectiveLegacy));
  return {
    version: effectiveLegacy,
    legacyLatest: effectiveLegacy,
    ...(canReusePrefetch ? { prefetchedInventory } : {}),
  };
}

const stagedBuildIdPattern = /^[0-9a-f]{16,64}(?:-[0-9a-f]{16,64})?$/;

/**
 * Resolves the storage prefix for a published CLI version.
 * Resolves `<version>/manifest.json` FIRST so healthy manifest-committed releases never depend on
 * legacy `latest.json` availability. Only on a manifest miss does it consult `latest.json`, and
 * flat `<version>` fallback is permitted ONLY for known legacy versions (`version <= latest.json`)
 * that also carry a valid `<version>/SHA256SUMS` inventory (checked by callers).
 */
async function resolveVersionPrefix(
  read: ReadCliRelease,
  version: string,
  deadlineMs?: number,
  knownLegacyLatest?: string | null,
  legacyCache?: LegacyLatestCache,
): Promise<{ prefix: string; legacyFlat: boolean } | null> {
  const content = await readMetadataObject(read, `${version}/manifest.json`, maxManifestBytes, deadlineMs);
  if (content === null) {
    let legacyLatest = knownLegacyLatest ?? null;
    if (knownLegacyLatest === undefined) {
      // Use the initial cache snapshot ONLY to decide how much of the remaining budget to spend
      // on refreshing `latest.json`, while ALWAYS reserving inventory-verification time (even after
      // a late `<version>/manifest.json` miss leaves < 250ms) so a concurrent cache upgrade still
      // leaves budget for the mandatory `SHA256SUMS` read.
      const initialCacheCoversVersion =
        legacyCache?.lastVerified != null && compareSemver(version, legacyCache.lastVerified) <= 0;
      const nowMs = Date.now();
      const remainingMs = deadlineMs !== undefined ? Math.max(0, deadlineMs - nowMs) : undefined;
      const verificationReserveMs =
        remainingMs !== undefined
          ? remainingMs <= 1
            ? 0
            : Math.min(
                remainingMs - 1,
                Math.min(
                  600,
                  Math.max(Math.floor(remainingMs * 0.25), Math.min(100, Math.floor(remainingMs * 0.5))),
                ),
              )
          : 0;
      const maxPointerBudgetMs =
        remainingMs !== undefined ? Math.max(0, remainingMs - verificationReserveMs) : undefined;
      const pointerBudgetMs =
        maxPointerBudgetMs !== undefined && remainingMs !== undefined
          ? initialCacheCoversVersion
            ? Math.min(maxPointerBudgetMs, Math.max(150, Math.floor(remainingMs * 0.3)))
            : maxPointerBudgetMs
          : undefined;
      const pointerDeadlineMs =
        deadlineMs !== undefined && pointerBudgetMs !== undefined ? nowMs + pointerBudgetMs : deadlineMs;
      const legacyReadSeq = startLegacyCacheRead(legacyCache);
      let localOutcome: LegacyPointerOutcome | null = null;
      try {
        const legacyLatestRaw = await readMetadataObject(
          read,
          manifestKey,
          maxManifestBytes,
          pointerDeadlineMs,
        );
        if (legacyLatestRaw === null) {
          localOutcome = { kind: "missing" };
        } else {
          try {
            localOutcome = { kind: "valid", version: parseLatestVersionManifest(legacyLatestRaw) };
          } catch {
            localOutcome = { kind: "malformed" };
          }
        }
      } catch (err) {
        if (err instanceof InvalidMetadataContentError) {
          localOutcome = { kind: "malformed" };
        } else {
          // Transient legacy `latest.json` outage or stall: reuse the CURRENT verified legacy
          // latest pointer ONLY when it covers `version` right now.
          const currentCached = legacyCache?.lastVerified ?? null;
          if (currentCached !== null && compareSemver(version, currentCached) <= 0) {
            legacyLatest = currentCached;
          } else {
            throw err;
          }
        }
      }
      if (localOutcome !== null) {
        const { outcome } = resolveAuthoritativeLegacyOutcome(legacyCache, legacyReadSeq, localOutcome);
        if (outcome.kind === "malformed") {
          throw new InvalidMetadataContentError("Invalid legacy CLI release manifest");
        }
        if (outcome.kind === "missing") {
          return null;
        }
        legacyLatest = outcome.version;
      }
    }
    if (legacyLatest === null) return null;
    return compareSemver(version, legacyLatest) <= 0 ? { prefix: version, legacyFlat: true } : null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new InvalidMetadataContentError("Invalid CLI version manifest JSON");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("version" in parsed) ||
    !("prefix" in parsed) ||
    parsed.version !== version ||
    typeof parsed.prefix !== "string"
  ) {
    throw new InvalidMetadataContentError("Invalid CLI version manifest fields");
  }
  const expectedPrefix = `builds/${version}/`;
  if (
    !parsed.prefix.startsWith(expectedPrefix) ||
    !stagedBuildIdPattern.test(parsed.prefix.slice(expectedPrefix.length))
  ) {
    throw new InvalidMetadataContentError("Invalid CLI version manifest prefix");
  }
  return { prefix: parsed.prefix, legacyFlat: false };
}

async function readStrictChecksums(
  read: ReadCliRelease,
  versionPrefix: string,
  deadlineMs?: number,
): Promise<Map<string, string>> {
  let sums: string | null;
  try {
    sums = await readMetadataObject(read, `${versionPrefix}/SHA256SUMS`, maxChecksumBytes, deadlineMs);
  } catch (err) {
    if (err instanceof InvalidMetadataContentError) {
      throw new InvalidChecksumInventoryError(err.message);
    }
    throw err;
  }
  const checksums = new Map<string, string>();
  const seenFiles = new Set<string>();
  for (const rawLine of sums?.split("\n") ?? []) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (/^[ \t]*$/.test(line)) continue;
    // Shared strict byte grammar with Go updater and install.sh:
    // no BOM, 64 lowercase hex + ("  "|" *") + printable ASCII filename without slashes.
    const match = /^([0-9a-f]{64}) [ *]([\x21-\x7e]+)$/.exec(line);
    if (!match) throw new InvalidChecksumInventoryError("Malformed CLI release checksum line");
    const digest = match[1] as string;
    const asset = match[2] as string;
    if (asset.includes("/") || asset.includes("\\")) {
      throw new InvalidChecksumInventoryError("Malformed CLI release checksum filename");
    }
    if (seenFiles.has(asset)) throw new InvalidChecksumInventoryError("Duplicate CLI release checksum");
    seenFiles.add(asset);
    if (!assets.has(asset) || asset === "SHA256SUMS") continue;
    checksums.set(asset, digest);
  }
  return checksums;
}

/**
 * Probes a single release object for positive byte length using the caller's `AbortSignal`.
 * Distinguishes genuine 404/empty (`"missing"`) from abort/error (`"inconclusive"`).
 */
async function probeObjectWithSignal(
  read: ReadCliRelease,
  key: string,
  signal: AbortSignal,
): Promise<"present" | "missing" | "inconclusive"> {
  if (signal.aborted) return "inconclusive";
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<"inconclusive">((resolve) => {
    onAbort = () => resolve("inconclusive");
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([
      read(key, true, signal)
        .then((meta): "present" | "missing" | "inconclusive" => {
          if (signal.aborted) return "inconclusive";
          return meta !== null && meta.size > 0 && meta.size <= MAX_CLI_RELEASE_BINARY_BYTES
            ? "present"
            : "missing";
        })
        .catch(() => "inconclusive" as const),
      aborted,
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function probeNonEmptyObject(
  read: ReadCliRelease,
  key: string,
  deadlineMs: number,
): Promise<"present" | "missing" | "inconclusive"> {
  return readWithDeadline(
    (signal) => probeObjectWithSignal(read, key, signal),
    deadlineMs,
    () => "inconclusive" as const,
  );
}

/**
 * Resolves a platform's verified binary asset within `deadlineMs`. When both branded and legacy
 * checksummed aliases exist, gives the branded primary a head-start (~55% of remaining budget)
 * so healthy primaries never issue unused legacy HEADs, then starts a hedged legacy probe and
 * cancels whichever request loses so a stalled primary cannot hide a healthy legacy alias.
 */
async function resolvePlatformAsset(
  read: ReadCliRelease,
  versionPrefix: string,
  r: (typeof releases)[number],
  checksums: Map<string, string>,
  deadlineMs: number,
): Promise<{
  entry: { platformKey: string; label: string; asset: string } | null;
  inconclusive: boolean;
}> {
  const hasPrimary = checksums.has(r.asset);
  const hasLegacy = checksums.has(r.legacyAsset);
  if (!hasPrimary && !hasLegacy) return { entry: null, inconclusive: false };

  if (hasPrimary && !hasLegacy) {
    const status = await probeNonEmptyObject(read, `${versionPrefix}/${r.asset}`, deadlineMs);
    return status === "present"
      ? { entry: { platformKey: r.platformKey, label: r.label, asset: r.asset }, inconclusive: false }
      : { entry: null, inconclusive: status === "inconclusive" };
  }
  if (!hasPrimary && hasLegacy) {
    const status = await probeNonEmptyObject(read, `${versionPrefix}/${r.legacyAsset}`, deadlineMs);
    return status === "present"
      ? { entry: { platformKey: r.platformKey, label: r.label, asset: r.legacyAsset }, inconclusive: false }
      : { entry: null, inconclusive: status === "inconclusive" };
  }

  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) return { entry: null, inconclusive: true };

  const primaryCtrl = new AbortController();
  const legacyCtrl = new AbortController();
  const deadlineTimer = setTimeout(() => {
    primaryCtrl.abort();
    legacyCtrl.abort();
  }, remaining);
  deadlineTimer.unref?.();

  let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const primaryPromise = probeObjectWithSignal(read, `${versionPrefix}/${r.asset}`, primaryCtrl.signal);
    // Cap the primary head-start at 350 ms (and <= 25% of remaining budget) so fast healthy
    // primaries still issue zero legacy HEADs while a stalled primary leaves enough budget for a
    // moderately slow healthy legacy alias (e.g. 900 ms on default or 2.6 s on interactive).
    const hedgeDelayMs = Math.min(350, Math.max(1, Math.floor(remaining * 0.25)));
    const hedgeFired = new Promise<"hedge">((resolve) => {
      hedgeTimer = setTimeout(() => resolve("hedge"), hedgeDelayMs);
      hedgeTimer.unref?.();
    });

    const first = await Promise.race([
      primaryPromise.then((status) => ({ kind: "primary" as const, status })),
      hedgeFired.then(() => ({ kind: "hedge" as const })),
    ]);

    if (first.kind === "primary") {
      if (hedgeTimer) clearTimeout(hedgeTimer);
      if (first.status === "present") {
        return { entry: { platformKey: r.platformKey, label: r.label, asset: r.asset }, inconclusive: false };
      }
      const legacyStatus = await probeObjectWithSignal(
        read,
        `${versionPrefix}/${r.legacyAsset}`,
        legacyCtrl.signal,
      );
      if (legacyStatus === "present") {
        return {
          entry: { platformKey: r.platformKey, label: r.label, asset: r.legacyAsset },
          inconclusive: false,
        };
      }
      return {
        entry: null,
        inconclusive: first.status === "inconclusive" || legacyStatus === "inconclusive",
      };
    }

    // Hedge delay elapsed while primary is still pending: start legacy probe in parallel and
    // accept whichever succeeds first, cancelling the slower probe.
    const legacyPromise = probeObjectWithSignal(read, `${versionPrefix}/${r.legacyAsset}`, legacyCtrl.signal);
    const winner = await Promise.race([
      primaryPromise.then((status) => ({ which: "primary" as const, status })),
      legacyPromise.then((status) => ({ which: "legacy" as const, status })),
    ]);
    if (winner.status === "present") {
      if (winner.which === "primary") {
        legacyCtrl.abort();
        return { entry: { platformKey: r.platformKey, label: r.label, asset: r.asset }, inconclusive: false };
      }
      primaryCtrl.abort();
      return {
        entry: { platformKey: r.platformKey, label: r.label, asset: r.legacyAsset },
        inconclusive: false,
      };
    }
    const otherStatus = winner.which === "primary" ? await legacyPromise : await primaryPromise;
    if (otherStatus === "present") {
      const chosen = winner.which === "primary" ? r.legacyAsset : r.asset;
      return { entry: { platformKey: r.platformKey, label: r.label, asset: chosen }, inconclusive: false };
    }
    return { entry: null, inconclusive: winner.status === "inconclusive" || otherStatus === "inconclusive" };
  } finally {
    clearTimeout(deadlineTimer);
    if (hedgeTimer) clearTimeout(hedgeTimer);
    primaryCtrl.abort();
    legacyCtrl.abort();
  }
}

/**
 * Single validated release inventory shared by `/latest.json`, `/downloads`, `/install-hub.sh`,
 * and `readCliReleaseAvailability`. Probes only `targetPlatforms` (Unix-only for `/install-hub.sh`),
 * respects one end-to-end `deadlineMs`, and uses hedged fallback to legacy `hub-*` aliases.
 */
async function loadValidatedInventoryForVersion(
  read: ReadCliRelease,
  version: string,
  targetPlatforms: typeof releases = releases,
  deadlineMs = Date.now() + INTERACTIVE_PROBE_BUDGET_MS,
  knownLegacyLatest?: string | null,
): Promise<ValidatedReleaseInventory> {
  let resolvedPrefix: { prefix: string; legacyFlat: boolean } | null;
  try {
    resolvedPrefix = await resolveVersionPrefix(read, version, deadlineMs, knownLegacyLatest);
  } catch (err) {
    if (err instanceof InvalidMetadataContentError) {
      throw new InvalidChecksumInventoryError(err.message);
    }
    throw err;
  }
  if (resolvedPrefix === null) {
    return {
      version,
      checksums: new Map(),
      available: [],
      installerChecksums: new Map(),
      installerReady: false,
      incomplete: true,
      inconclusivePlatforms: [],
    };
  }
  const versionPrefix = resolvedPrefix.prefix;
  const checksums = await readStrictChecksums(read, versionPrefix, deadlineMs);
  if (checksums.size === 0) {
    // A published version with missing or unparseable SHA256SUMS is an unverified release,
    // NOT a verified-empty store ("does not host prebuilt binaries").
    return {
      version,
      checksums,
      available: [],
      installerChecksums: new Map(),
      installerReady: false,
      incomplete: true,
      inconclusivePlatforms: [],
    };
  }

  let incomplete = false;
  const inconclusivePlatforms: string[] = [];
  const selectedPerPlatform = await Promise.all(
    targetPlatforms.map(async (r) => {
      const res = await resolvePlatformAsset(read, versionPrefix, r, checksums, deadlineMs);
      if (res.inconclusive) {
        incomplete = true;
        inconclusivePlatforms.push(r.platformKey);
      }
      return res.entry;
    }),
  );

  const available = selectedPerPlatform.filter(
    (entry): entry is { platformKey: string; label: string; asset: string } => entry !== null,
  );
  const selectedByPlatform = new Map(available.map((entry) => [entry.platformKey, entry.asset]));

  const installerChecksums = new Map<string, string>();
  let installerReady = true;
  for (const r of installerPlatforms) {
    const chosen = selectedByPlatform.get(r.platformKey);
    const digest = chosen ? checksums.get(chosen) : undefined;
    if (!chosen || !digest) {
      installerReady = false;
      continue;
    }
    installerChecksums.set(chosen, digest);
  }

  return {
    version,
    checksums,
    available,
    installerChecksums,
    installerReady,
    incomplete,
    inconclusivePlatforms,
  };
}

export function cliReleaseRoutes(read: ReadCliRelease, log: Pick<Console, "error">, appOrigin: string) {
  const routes = new Hono();
  const httpsOrigin = appOrigin.startsWith("https://");
  const legacyLatestCache: LegacyLatestCache = {
    lastVerified: null,
    lastOutcome: null,
    nextReadSeq: 0,
    lastWrittenSeq: 0,
  };

  routes.onError((error, c) => {
    log.error(`hub: CLI downloads unavailable: ${error.message}`);
    return c.text("CLI downloads temporarily unavailable", 503, { "Cache-Control": "no-store" });
  });

  routes.get(CLI_INSTALL_PATH, async (c) => {
    if (!httpsOrigin) {
      return c.text(
        "Hosted one-line CLI installer requires an https:// APP_ORIGIN; use verified manual downloads or build from source.",
        503,
      );
    }
    const deadlineMs = Date.now() + INTERACTIVE_PROBE_BUDGET_MS;
    const resolved = await readLatestVersionInfo(read, deadlineMs, legacyLatestCache, installerPlatforms);
    const { version, legacyLatest } = resolved;
    if (!version) return c.notFound();
    // Probe ONLY the 4 required Unix platforms with an interactive budget so slow Windows assets
    // never affect install-hub.sh and slow-but-healthy Unix HEADs succeed.
    const inventory = await (resolved.prefetchedInventory?.version === version
      ? resolved.prefetchedInventory.promise
      : loadValidatedInventoryForVersion(read, version, installerPlatforms, deadlineMs, legacyLatest));
    if (!inventory.installerReady) throw new Error("Missing CLI installer assets or checksums");

    const url = `${appOrigin}${CLI_RELEASE_PATH}/v/${version}`;
    const quotedURL = `'${url.replaceAll("'", "'\\''")}'`;
    const quotedOrigin = `'${appOrigin.replaceAll("'", "'\\''")}'`;
    const lookup = [...inventory.installerChecksums]
      .filter(([asset]) => installerAssets.has(asset))
      .map(([asset, digest]) => `    ${asset}) printf '%s\\n' '${digest}';;`)
      .join("\n");
    return c.text(
      `${installer}\nhub_checksum() {\n  case "$1" in\n${lookup}\n    *) return 1;;\n  esac\n}\ninstall_hub ${quotedURL} '${version}' ${quotedOrigin}\n`,
      200,
      { "Cache-Control": resolved.legacyUnresolved ? "no-store" : latestCache },
    );
  });

  routes.get(`${CLI_RELEASE_PATH}/latest.json`, async (c) => {
    // Default mode uses a tight end-to-end discovery deadline for Go's 2s automatic update check;
    // `?mode=interactive` (used by the web Getting Started page and explicit `nhub self-update`)
    // uses the interactive budget and also includes verified per-platform SHA-256 digests.
    const interactive = c.req.query("mode") === "interactive";
    const budgetMs = interactive ? INTERACTIVE_PROBE_BUDGET_MS : DISCOVERY_TOTAL_BUDGET_MS;
    const deadlineMs = Date.now() + budgetMs;
    const resolved = await readLatestVersionInfo(read, deadlineMs, legacyLatestCache, releases);
    const { version, legacyLatest } = resolved;
    if (!version) return c.notFound();
    let assetsMap: Record<string, string> = {};
    let checksumsMap: Record<string, string> = {};
    let installerReady = false;
    let incomplete = false;
    let inconclusivePlatforms: string[] = [];
    let cacheControl = resolved.legacyUnresolved ? "no-store" : latestCache;
    try {
      const inventory = await (resolved.prefetchedInventory?.version === version
        ? resolved.prefetchedInventory.promise
        : loadValidatedInventoryForVersion(read, version, releases, deadlineMs, legacyLatest));
      inconclusivePlatforms = inventory.inconclusivePlatforms;
      incomplete = inventory.incomplete;
      if (inconclusivePlatforms.length > 0 && inventory.available.length === 0) {
        // Transient storage failure/timeout prevented verifying any binary: return a retryable,
        // uncached 503 rather than falsely claiming no binary is published.
        return c.text("CLI downloads temporarily unavailable", 503, { "Cache-Control": "no-store" });
      }
      if (incomplete) {
        cacheControl = "no-store";
      }
      installerReady = httpsOrigin && inventory.installerReady;
      assetsMap = Object.fromEntries(inventory.available.map((r) => [r.platformKey, r.asset]));
      checksumsMap = Object.fromEntries(
        inventory.available
          .map((r) => [r.platformKey, inventory.checksums.get(r.asset)] as const)
          .filter((entry): entry is readonly [string, string] => typeof entry[1] === "string"),
      );
    } catch (err) {
      if (!(err instanceof InvalidChecksumInventoryError)) {
        // Transient storage read error or timeout while reading SHA256SUMS: surface retryable 503.
        throw err;
      }
      // Confirmed invalid/duplicate checksum file: emit an uncached explicit empty asset map so
      // current-format CLI updaters never guess filenames or treat a rejected inventory as legacy.
      assetsMap = {};
      checksumsMap = {};
      installerReady = false;
      cacheControl = "no-store";
    }
    return c.json(
      {
        version,
        assets: assetsMap,
        installer_ready: installerReady,
        ...(inconclusivePlatforms.length > 0
          ? { incomplete: true, inconclusive_platforms: inconclusivePlatforms }
          : {}),
        ...(interactive ? { checksums: checksumsMap } : {}),
      },
      200,
      { "Cache-Control": cacheControl },
    );
  });

  routes.get(`${CLI_RELEASE_PATH}/downloads`, async (c) => {
    const deadlineMs = Date.now() + INTERACTIVE_PROBE_BUDGET_MS;
    const resolved = await readLatestVersionInfo(read, deadlineMs, legacyLatestCache, releases);
    const { version, legacyLatest } = resolved;
    if (!version) return c.notFound();
    const { available, checksums, installerReady, incomplete } = await (resolved.prefetchedInventory
      ?.version === version
      ? resolved.prefetchedInventory.promise
      : loadValidatedInventoryForVersion(read, version, releases, deadlineMs, legacyLatest));
    if (available.length === 0) throw new Error("Missing CLI release checksums");
    const prefix = `${CLI_RELEASE_PATH}/v/${version}`;
    const canInstall = httpsOrigin && installerReady;
    const quotedInstallUrl = `'${`${appOrigin}${CLI_INSTALL_PATH}`.replace(/'/g, "'\\''")}'`;
    const installerSection = canInstall
      ? html`<p>On macOS or Linux, paste this into Terminal to install the CLI binary.</p>
          <pre><code>curl -q --proto '=https' --proto-redir '=https' -fsSL ${quotedInstallUrl} | bash</code></pre>`
      : !httpsOrigin
        ? html`<p>The one-line macOS/Linux installer requires an HTTPS hub origin; use a verified manual binary below.</p>`
        : html`<p>The one-line macOS/Linux installer is currently unavailable for this release; use a verified manual binary below.</p>`;
    return c.html(
      html`<!doctype html>
        <html lang="en">
          <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Download nudocs-hub CLI</title></head>
          <body><main>
            <h1>Install the NuDocs Hub CLI</h1>
            ${installerSection}
            <h2>Manual download</h2>
            <p>Version ${version}</p>
            <ul>${available.map(({ asset, label }) => html`<li><a href="${prefix}/${asset}">${label}</a> — SHA-256: <code>${checksums.get(asset) ?? ""}</code></li>`)}</ul>
            <p><a href="${prefix}/SHA256SUMS">SHA-256 checksums</a></p>
            <p>Verify the exact file you downloaded against its SHA-256 digest above (for example, <code>printf '&lt;sha256&gt;  &lt;downloaded-file&gt;\n' | shasum -a 256 -c -</code> on macOS, <code>printf '&lt;sha256&gt;  &lt;downloaded-file&gt;\n' | sha256sum -c -</code> on Linux, or <code>(Get-FileHash &lt;downloaded-file&gt; -Algorithm SHA256).Hash</code> on Windows; the full manifest is also published at <a href="${prefix}/SHA256SUMS">SHA256SUMS</a>), then rename it to <code>nudocs-hub</code> (or <code>nudocs-hub.exe</code> on Windows), symlink <code>nhub</code>, and put it in a writable directory on your PATH. On macOS and Linux, run <code>chmod +x nudocs-hub</code> first, then check <a href="${appOrigin}/api/public/setup.md">the live setup guide</a> (or <a href="${appOrigin}/getting-started">Getting started</a>) for current sign-in instructions.</p>
          </main></body>
        </html>`,
      200,
      { "Cache-Control": incomplete || resolved.legacyUnresolved ? "no-store" : latestCache },
    );
  });

  async function download(
    version: string,
    asset: string,
    head: boolean,
    cache: string,
    deadlineMs = Date.now() + INTERACTIVE_PROBE_BUDGET_MS,
    knownLegacyLatest?: string | null,
  ): Promise<Response | null> {
    const resolved = await resolveVersionPrefix(
      read,
      version,
      deadlineMs,
      knownLegacyLatest,
      legacyLatestCache,
    );
    if (resolved === null) return null;
    if (resolved.legacyFlat) {
      // Legacy flat releases without a per-version manifest MUST carry a valid SHA256SUMS
      // inventory that explicitly lists the requested asset, so an orphaned/interrupted maintenance
      // upload below `latest.json` can never be served as an immutable release.
      let checksums: Map<string, string>;
      try {
        checksums = await readStrictChecksums(read, resolved.prefix, deadlineMs);
      } catch (err) {
        if (err instanceof InvalidChecksumInventoryError) return null;
        throw err;
      }
      if (checksums.size === 0 || (asset !== "SHA256SUMS" && !checksums.has(asset))) {
        return null;
      }
    }
    const object = await read(`${resolved.prefix}/${asset}`, head);
    if (!object) return null;
    if (asset !== "SHA256SUMS" && (object.size <= 0 || object.size > MAX_CLI_RELEASE_BINARY_BYTES)) {
      if (object.body) await object.body.cancel().catch(() => {});
      return null;
    }
    return new Response(object.body, {
      headers: {
        "Cache-Control": cache,
        "Content-Type": asset === "SHA256SUMS" ? "text/plain; charset=utf-8" : "application/octet-stream",
        "Content-Length": String(object.size),
        "Content-Disposition": `attachment; filename="${asset}"`,
      },
    });
  }

  routes.get(`${CLI_RELEASE_PATH}/:asset`, async (c) => {
    const asset = c.req.param("asset");
    if (!assets.has(asset)) return c.notFound();
    const deadlineMs = Date.now() + INTERACTIVE_PROBE_BUDGET_MS;
    const { version, legacyLatest } = await readLatestVersionInfo(read, deadlineMs, legacyLatestCache);
    if (!version) return c.notFound();
    return (
      (await download(version, asset, c.req.raw.method === "HEAD", latestCache, deadlineMs, legacyLatest)) ??
      c.notFound()
    );
  });

  routes.get(`${CLI_RELEASE_PATH}/v/:version/:asset`, async (c) => {
    const { version, asset } = c.req.param();
    if (!versionPattern.test(version) || !assets.has(asset)) return c.notFound();
    // Hono routes HEAD through GET, but preserves the original request's method.
    return (await download(version, asset, c.req.raw.method === "HEAD", versionCache)) ?? c.notFound();
  });
  return routes;
}

/** Reports both one-line installer readiness and manual download availability from the single validated inventory. */
export async function readCliReleaseAvailability(
  read: ReadCliRelease,
  appOrigin = "https://",
): Promise<CliReleaseAvailability> {
  const httpsOrigin = appOrigin.startsWith("https://");
  const deadlineMs = Date.now() + INTERACTIVE_PROBE_BUDGET_MS;
  try {
    const resolved = await readLatestVersionInfo(read, deadlineMs, undefined, releases);
    const { version, legacyLatest } = resolved;
    if (!version) return { installerReady: false, hasManualDownloads: false, verified: true };
    const inventory = await (resolved.prefetchedInventory?.version === version
      ? resolved.prefetchedInventory.promise
      : loadValidatedInventoryForVersion(read, version, releases, deadlineMs, legacyLatest));
    return {
      installerReady: httpsOrigin && inventory.installerReady,
      hasManualDownloads: inventory.available.length > 0,
      verified: !inventory.incomplete,
    };
  } catch {
    return { installerReady: false, hasManualDownloads: false, verified: false };
  }
}

/** Returns true only when the configured release store currently serves a valid latest manifest and Unix installer inventory. */
export async function hasUsableCliRelease(read: ReadCliRelease, appOrigin = "https://"): Promise<boolean> {
  return (await readCliReleaseAvailability(read, appOrigin)).installerReady;
}
