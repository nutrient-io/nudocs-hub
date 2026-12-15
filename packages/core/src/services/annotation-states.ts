// Recorded annotation states (version_annotation_states, 0014; C72 amended).
//
// A version saved from PDF markup carries its Instant JSON as its `instant_json` blob. A version
// an agent uploaded has none, and its annotation state could only be read from its cached copy at
// the provider, which may be gone (10 documents on DWS Free) or, for a PDF whose annotations carry
// no /NM, identify the marks differently from the working copy a later save comes from (live
// probe, 2026-11-26: DWS gives such annotations no name and a new id on every upload). So the hub records the state
// of such a version the first time it reads it:
//
// - `working_copy`: when a working copy is created from the version, the Instant JSON read from
//   that document right after the upload (the read that gives its clean state), in the same
//   transaction that makes the copy ready, under its lease: a create that lost its lease records
//   nothing. A save from that working copy exports the same document, so its marks carry the same
//   names. It wins over any cached copy's state, and replaces an older working copy's: only the
//   last working copy made from a version can save with that version as its parent.
// - `viewer_copy`: when a comparison reads the version's cached copy and nothing is recorded yet.
//
// The text is kept in the row (at most RECORDED_STATE_MAX_BYTES), one row per version and
// source; the trigger of 0015 deletes an item's rows when the item is tombstoned. Only a strict Instant JSON document is recorded: an HTTP 200 that is something else
// (an error object) is not an empty state. Recording is best effort: a failure is logged by the
// caller and changes nothing else.

import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Executor } from "../db/client.js";
import { RECORDED_STATE_MAX_BYTES } from "../db/schema.js";
import { newId } from "../ids.js";
import type { CoreDeps } from "./common.js";

export { RECORDED_STATE_MAX_BYTES };

export type RecordedStateSource = "working_copy" | "viewer_copy";

export type Annotation = Record<string, unknown>;
export type AnnotationState = { annotations: Annotation[]; formFieldValues: Map<string, unknown> };

/** Thrown by parseAnnotationState(strict) for an answer that is not an Instant JSON document. */
export class NotInstantJsonError extends Error {
  constructor() {
    super("the answer is not Instant JSON");
    this.name = "NotInstantJsonError";
  }
}

/**
 * The `format` of an Instant JSON document: the format's URL and its version, as DWS and the
 * Web SDK write it (`https://pspdfkit.com/instant-json/v1`; the nutrient.io host is accepted
 * as well). Anything else, `not-instant-json` included, is not a document.
 */
const INSTANT_JSON_FORMAT = /^https:\/\/(pspdfkit\.com|nutrient\.io)\/instant-json\/v\d+$/;

const isObject = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === "object" && !Array.isArray(x);

/**
 * Reads an Instant JSON document. `strict`, for anything read from the provider: the bytes must
 * be valid UTF-8 and an object whose `format` is INSTANT_JSON_FORMAT; `annotations` and
 * `formFieldValues`, where present, must be lists of objects, and every form value must have a
 * string `name`. Anything else throws NotInstantJsonError: an HTTP 200 that is not a document,
 * or a document with entries the hub would have to drop, is not a state. Without `strict` (a
 * state the hub already checked or saved), unusable entries are left out.
 */
export function parseAnnotationState(bytes: Uint8Array, strict = false): AnnotationState {
  let j: { format?: unknown; annotations?: unknown; formFieldValues?: unknown } | null;
  try {
    const text = strict
      ? new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      : Buffer.from(bytes).toString("utf8");
    j = JSON.parse(text);
  } catch (err) {
    if (strict) throw new NotInstantJsonError();
    throw err;
  }
  if (
    strict &&
    (!isObject(j) ||
      typeof j.format !== "string" ||
      !INSTANT_JSON_FORMAT.test(j.format) ||
      (j.annotations !== undefined && !(Array.isArray(j.annotations) && j.annotations.every(isObject))) ||
      (j.formFieldValues !== undefined &&
        !(
          Array.isArray(j.formFieldValues) &&
          j.formFieldValues.every((f) => isObject(f) && typeof f.name === "string")
        )))
  ) {
    throw new NotInstantJsonError();
  }
  const annotations = Array.isArray(j?.annotations) ? (j.annotations.filter(isObject) as Annotation[]) : [];
  const formFieldValues = new Map<string, unknown>();
  if (Array.isArray(j?.formFieldValues)) {
    for (const f of j.formFieldValues as { name?: unknown; value?: unknown }[]) {
      if (typeof f?.name === "string") formFieldValues.set(f.name, f.value ?? null);
    }
  }
  return { annotations, formFieldValues };
}

export interface RecordAnnotationStateInput {
  itemId: string;
  versionId: string;
  source: RecordedStateSource;
  /** The Instant JSON as the provider answered it. */
  bytes: Uint8Array;
  /** source working_copy: the working copy whose document was read. */
  workingCopyId?: string | null;
}

/**
 * - `recorded`: a row was written (or replaced, for `working_copy`);
 * - `skipped`: the version has its own `instant_json`, the item is deleted, or (`viewer_copy`) a
 *   state is already recorded;
 * - `not_instant_json`: the bytes are not a strict Instant JSON document; nothing written;
 * - `too_large`: over RECORDED_STATE_MAX_BYTES; nothing written.
 */
export type RecordResult = "recorded" | "skipped" | "not_instant_json" | "too_large";

/**
 * Records a version's annotation state in the caller's transaction (createInto records it with
 * the transition to ready, under the working copy's lease). The caller holds the item row FOR
 * SHARE or stronger, so a concurrent deleteItem either ran first (and the item is seen deleted)
 * or waits and then removes the row.
 */
export async function recordAnnotationStateTx(
  tx: Executor,
  input: RecordAnnotationStateInput,
): Promise<RecordResult> {
  if (input.bytes.byteLength > RECORDED_STATE_MAX_BYTES) return "too_large";
  let text: string;
  try {
    // Kept as the provider's exact bytes: invalid UTF-8 is not a document either.
    text = new TextDecoder("utf-8", { fatal: true }).decode(input.bytes);
    parseAnnotationState(input.bytes, true);
  } catch {
    return "not_instant_json";
  }
  const sha256 = createHash("sha256").update(input.bytes).digest("hex");
  const conflict =
    input.source === "working_copy"
      ? sql`DO UPDATE SET instant_json = EXCLUDED.instant_json, sha256 = EXCLUDED.sha256,
             working_copy_id = EXCLUDED.working_copy_id, recorded_at = now()`
      : sql`DO NOTHING`;
  const rows = (await tx.execute(sql`
    INSERT INTO version_annotation_states (id, org_id, version_id, source, instant_json, sha256, working_copy_id)
    SELECT ${newId("annotationState")}::uuid, v.org_id, v.id, ${input.source}, ${text}, ${sha256}, ${input.workingCopyId ?? null}::uuid
    FROM items i JOIN versions v ON v.org_id = i.org_id AND v.item_id = i.id
    WHERE i.id = ${input.itemId} AND v.id = ${input.versionId} AND i.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM version_blobs vb WHERE vb.version_id = v.id AND vb.role = 'instant_json')
      AND (${input.source} = 'working_copy'
           OR NOT EXISTS (SELECT 1 FROM version_annotation_states s WHERE s.version_id = v.id))
    ON CONFLICT (version_id, source) ${conflict}
    RETURNING id`)) as unknown as unknown[];
  return rows.length > 0 ? "recorded" : "skipped";
}

/** recordAnnotationStateTx in a transaction of its own that holds the item row FOR SHARE. */
export async function recordAnnotationState(
  deps: CoreDeps,
  input: RecordAnnotationStateInput,
): Promise<RecordResult> {
  return deps.db.transaction(async (tx) => {
    await tx.execute(sql`SELECT 1 FROM items WHERE id = ${input.itemId} FOR SHARE`);
    return recordAnnotationStateTx(tx, input);
  });
}
