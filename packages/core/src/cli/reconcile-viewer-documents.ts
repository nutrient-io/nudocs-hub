// `pnpm --filter @artifact-hub/core viewer:reconcile`: the hub's scheduled DWS reconciliation,
// run by hand. Reads DATABASE_URL, DWS_API_KEY (never printed), the optional DWS_API_URL, and the
// hub's DWS_ACCOUNT_DEDICATED ("1" allows deleting unknown documents) and
// DWS_UNKNOWN_DOCUMENT_MIN_AGE_SECONDS (default 1800, at least 600). Retires abandoned uploads,
// retries pending deletes, then compares DWS's list with the hub's rows, then deletes the
// documents of the PDF working copies this run ended missing_at_provider, so one run finishes
// what it concludes (other pending ends are left to the scheduled maintenance). One DWS listing
// (one call per 100 documents; two listings when the first lacks many of the hub's copies or any
// working copy), one Instant JSON read per working copy two listings lack, plus one delete per
// document it deletes. Exits 0 on success, 1 on any failure, when nothing could be concluded, or
// when a working copy this run ended is still waiting for its document's delete.

import { MemoryBlobStore } from "../blobstore/memory.js";
import { connect } from "../db/client.js";
import { purgeViewerDocuments, reconcileViewerDocuments } from "../services/viewer-documents.js";
import { purgeEndedWorkingCopies } from "../services/working-copies.js";
import { dwsViewerClientFromEnv } from "../viewerstore/dws.js";

async function main(): Promise<number> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("viewer:reconcile: DATABASE_URL is not set");
    return 1;
  }
  const dedicated = process.env.DWS_ACCOUNT_DEDICATED ?? "0";
  if (dedicated !== "0" && dedicated !== "1") {
    console.error("viewer:reconcile: DWS_ACCOUNT_DEDICATED must be 0 or 1");
    return 1;
  }
  const minAge = Number(process.env.DWS_UNKNOWN_DOCUMENT_MIN_AGE_SECONDS ?? "1800");
  if (!Number.isSafeInteger(minAge) || minAge < 600) {
    console.error(
      "viewer:reconcile: DWS_UNKNOWN_DOCUMENT_MIN_AGE_SECONDS must be an integer of at least 600",
    );
    return 1;
  }
  let dws: ReturnType<typeof dwsViewerClientFromEnv>;
  try {
    dws = dwsViewerClientFromEnv(process.env);
  } catch (err) {
    console.error(`viewer:reconcile: ${(err as Error).message}`);
    return 1;
  }
  const handle = connect(url, { max: 1 });
  // No blob is read: viewer deletes and the listing never touch the blob store.
  const deps = { db: handle.db, blobs: new MemoryBlobStore(), viewerStore: dws };
  try {
    const p = await purgeViewerDocuments(deps, dws);
    console.log(
      `viewer:reconcile: purge: retired=${p.retired} deleted=${p.deleted} alreadyGone=${p.alreadyGone} failed=${p.failed}`,
    );
    const r = await reconcileViewerDocuments(deps, dws, {
      deleteUnknown: dedicated === "1",
      unknownMinAgeMs: minAge * 1000,
      log: (line) => console.log(line),
      warn: (line) => console.warn(line),
      error: (line) => console.error(line),
    });
    // The scheduled run leaves this to the next maintenance; by hand there may be none
    // (PURGE_INTERVAL_SECONDS=0), so the ends asked for here are finished here: these rows, not
    // the oldest pending ones, and a delete that fails is a failed run.
    const ids = r.workingCopiesLostIds;
    const w = await purgeEndedWorkingCopies(deps, dws, { ids, limit: ids.length });
    console.log(
      `viewer:reconcile: working copies purged: attempted=${w.attempted} deleted=${w.deleted} alreadyGone=${w.alreadyGone} failed=${w.failed} skipped=${w.skipped}`,
    );
    const unfinished = ids.length - w.deleted - w.alreadyGone;
    if (unfinished > 0) {
      console.error(
        `viewer:reconcile: ${unfinished} of the ${ids.length} working copies this run ended still wait for their document's delete; run it again`,
      );
    }
    return r.complete && unfinished === 0 ? 0 : 1;
  } catch (err) {
    console.error(`viewer:reconcile: failed: ${dws.redact(String((err as Error).message))}`);
    return 1;
  } finally {
    await handle.close().catch(() => {});
  }
}

process.exitCode = await main();
