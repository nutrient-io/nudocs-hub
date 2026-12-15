// Comparing two PDF versions by their annotation state. The hub compares the
// Instant JSON it holds for each version: the `instant_json` blob a save recorded, else the state
// recorded for it (annotation-states.ts: read from a working copy made from it, or from its cached
// copy by an earlier comparison), else what the viewer provider reads from that version's cached
// copy when one is stored (a read, no upload; then recorded). Annotations are matched by `name`,
// which an export and upload round trip keeps while `id` changes (live probe, 2026-11-23); marks
// sharing a name pair identical ones first (pairMarks). A PDF annotation with no /NM has no name
// at DWS, and a different id on every upload of the same bytes (live probe, 2026-11-26; the
// export writes no /NM either): such marks can be matched by id only within one DWS document, so
// unnamed marks left unmatched that are the same in every other field are matched by content
// (`matchedByContent`). Named marks are matched by name only. Page text is not
// compared. Comparing is an audited read (`version.compare`); no audit row holds text.
// Every string taken from a document (type, name, author, text, field names, form values) is cut
// to COMPARE_TEXT_LIMIT characters.

import { sql } from "drizzle-orm";
import { type Principal, RANK, resolveActor } from "../access.js";
import { actorFields, runAudited, writeAudit } from "../audit.js";
import { InvalidError, NotFoundError } from "../errors.js";
import type { WorkingCopyStore } from "../viewerstore/types.js";
import {
  type Annotation,
  type AnnotationState,
  parseAnnotationState,
  type RecordedStateSource,
  recordAnnotationState,
} from "./annotation-states.js";
import { type CoreDeps, requireCurrentAccess, requireItem } from "./common.js";
import { canonicalJson } from "./working-copies.js";

/** Longest string from a document carried in a comparison (text, name, author, form value...). */
export const COMPARE_TEXT_LIMIT = 200;
/** Most changed field names listed per changed mark. */
export const COMPARE_FIELDS_LIMIT = 50;
/** Most entries per list in a comparison; the rest are counted, not listed. */
export const COMPARE_LIST_LIMIT = 500;

/**
 * Where a version's annotation state came from. `saved`: its own `instant_json` blob.
 * `working_copy`: recorded when a working copy was made from it. `viewer_copy`: read from its
 * cached copy (now or by an earlier comparison, which recorded it). `not_recorded`: none of
 * these, and no stored cached copy. `unavailable`: it has a cached copy, but reading it failed
 * (an outage, an error, an answer that is not Instant JSON, or no provider client in this
 * process); asking again may work.
 */
export type AnnotationStateSource = "saved" | "working_copy" | "viewer_copy" | "not_recorded" | "unavailable";

/** One mark. Every string is cut to COMPARE_TEXT_LIMIT characters. */
export interface AnnotationSummary {
  /** The mark's name, else its id, else "". */
  name: string;
  type: string;
  pageIndex: number | null;
  creatorName: string | null;
  text: string | null;
}

export interface VersionComparison {
  itemId: string;
  from: { versionId: string; number: number; source: AnnotationStateSource };
  to: { versionId: string; number: number; source: AnnotationStateSource };
  /** False when either side has no recorded state: the lists are then empty. */
  comparable: boolean;
  added: AnnotationSummary[];
  removed: AnnotationSummary[];
  changed: (AnnotationSummary & { fields: string[] })[];
  /** Marks the same in both, `matchedByContent` included. */
  unchanged: number;
  /**
   * Of `unchanged`, marks with no name whose ids differ between the two states (they were read
   * from different uploads: DWS gives such a mark a new id on each), matched because they are the
   * same in every other field. Such a mark that was also changed cannot be matched, and is
   * listed as removed and added.
   */
  matchedByContent: number;
  /** A value is shown as text: a string as it is, anything else as JSON, cut; no value is null. */
  formFields: { name: string; from: string | null; to: string | null }[];
  /** Entries left out of the lists above past COMPARE_LIST_LIMIT. */
  omitted: number;
}

type State = AnnotationState;

/** Fields that change in a round trip or on every touch, and say nothing about the mark itself. */
const VOLATILE = new Set(["id", "pdfObjectId", "createdAt", "updatedAt", "createdBy", "updatedBy", "v"]);

const cut = (s: string): string => s.slice(0, COMPARE_TEXT_LIMIT);

/**
 * The mark's fields that say something about it, each as canonical JSON (keys sorted at every
 * level, so property order does not matter): volatile ones and an empty `customData` left out.
 */
function stableFields(x: Annotation): Record<string, string> {
  const o: Record<string, string> = {};
  for (const [k, v] of Object.entries(x)) {
    if (VOLATILE.has(k)) continue;
    if (k === "customData" && v && typeof v === "object" && Object.keys(v).length === 0) continue;
    o[k] = canonicalJson(v);
  }
  return o;
}

/** Equal for two marks exactly when no stable field differs. */
const fingerprint = (a: Annotation): string => canonicalJson(stableFields(a));

/** Equal for two marks that differ at most in their name. */
function contentPrint(a: Annotation): string {
  const { name: _name, ...rest } = stableFields(a);
  return canonicalJson(rest);
}

const hasName = (a: Annotation): boolean => typeof a.name === "string" && a.name !== "";

/** Lists of values by key, taken from the front in insertion order; linear in what is added. */
class Buckets<T> {
  readonly #lists = new Map<string, { items: T[]; next: number }>();
  add(key: string, value: T): void {
    const l = this.#lists.get(key);
    if (l) l.items.push(value);
    else this.#lists.set(key, { items: [value], next: 0 });
  }
  take(key: string): T | undefined {
    const l = this.#lists.get(key);
    if (!l || l.next >= l.items.length) return undefined;
    return l.items[l.next++];
  }
}

/** The group a mark is matched within: its name, else its id, else (unnamed) its stable fields. */
function groupKey(a: Annotation): string {
  if (typeof a.name === "string" && a.name) return JSON.stringify(["n", a.name]);
  if (typeof a.id === "string" && a.id) return JSON.stringify(["i", a.id]);
  return JSON.stringify(["u", fingerprint(a)]);
}

/**
 * Pairs the marks of two states. Marks are grouped by name (else id, else stable fields); within
 * a group, identical marks pair first, then the rest pair in document order. Of what is left
 * over, a removed and an added mark that both have no name and are the same in every other
 * field pair as matched by content (in document order); the rest is added or removed. A named
 * mark deleted and an identical one added under another name stays a removal and an addition. So every mark is counted, two marks with
 * one name included, and erasing one of them removes that one, not its namesake.
 */
function pairMarks(
  from: Annotation[],
  to: Annotation[],
): {
  pairs: [Annotation, Annotation][];
  matchedByContent: number;
  added: Annotation[];
  removed: Annotation[];
} {
  const groups = new Map<string, { from: Annotation[]; to: Annotation[] }>();
  const group = (a: Annotation) => {
    const k = groupKey(a);
    let g = groups.get(k);
    if (!g) {
      g = { from: [], to: [] };
      groups.set(k, g);
    }
    return g;
  };
  for (const a of from) group(a).from.push(a);
  for (const b of to) group(b).to.push(b);
  const pairs: [Annotation, Annotation][] = [];
  const added: Annotation[] = [];
  const removed: Annotation[] = [];
  for (const g of groups.values()) {
    const byPrint = new Buckets<number>();
    g.from.forEach((a, i) => {
      byPrint.add(fingerprint(a), i);
    });
    const used = new Set<number>();
    const restTo: Annotation[] = [];
    for (const b of g.to) {
      const i = byPrint.take(fingerprint(b));
      if (i === undefined) restTo.push(b);
      else {
        used.add(i);
        pairs.push([g.from[i] as Annotation, b]);
      }
    }
    const restFrom = g.from.filter((_, i) => !used.has(i));
    const n = Math.min(restFrom.length, restTo.length);
    for (let i = 0; i < n; i++) pairs.push([restFrom[i] as Annotation, restTo[i] as Annotation]);
    removed.push(...restFrom.slice(n));
    added.push(...restTo.slice(n));
  }
  // Left over on both sides: the same unnamed mark, given a new id by another upload.
  const byContent = new Buckets<Annotation>();
  for (const a of removed) if (!hasName(a)) byContent.add(contentPrint(a), a);
  const matched = new Set<Annotation>();
  const stillAdded: Annotation[] = [];
  for (const b of added) {
    const a = hasName(b) ? undefined : byContent.take(contentPrint(b));
    if (a === undefined) stillAdded.push(b);
    else matched.add(a);
  }
  return {
    pairs,
    matchedByContent: matched.size,
    added: stillAdded,
    removed: removed.filter((a) => !matched.has(a)),
  };
}

function summary(a: Annotation): AnnotationSummary {
  const t = a.text as { value?: unknown } | string | undefined;
  const text = typeof t === "string" ? t : typeof t?.value === "string" ? t.value : null;
  const name = typeof a.name === "string" && a.name ? a.name : typeof a.id === "string" ? a.id : "";
  return {
    name: cut(name),
    type: typeof a.type === "string" ? cut(a.type) : "unknown",
    pageIndex: typeof a.pageIndex === "number" ? a.pageIndex : null,
    creatorName: typeof a.creatorName === "string" ? cut(a.creatorName) : null,
    text: text === null ? null : cut(text),
  };
}

/** The fields that differ, volatile ones and an empty `customData` left out; names cut, at most COMPARE_FIELDS_LIMIT. */
function changedFields(a: Annotation, b: Annotation): string[] {
  const na = stableFields(a);
  const nb = stableFields(b);
  return [...new Set([...Object.keys(na), ...Object.keys(nb)])]
    .filter((k) => na[k] !== nb[k])
    .sort()
    .slice(0, COMPARE_FIELDS_LIMIT)
    .map(cut);
}

/** A form value as text for the page: null stays null, a string as it is, anything else as JSON; cut. */
const formValueText = (v: unknown): string | null =>
  v === null || v === undefined ? null : cut(typeof v === "string" ? v : (JSON.stringify(v) ?? String(v)));

/** The pure part: what changed between two annotation states. */
export function diffAnnotationStates(
  from: State,
  to: State,
): Omit<VersionComparison, "itemId" | "from" | "to" | "comparable"> {
  const paired = pairMarks(from.annotations, to.annotations);
  const added = paired.added.map(summary);
  const removed = paired.removed.map(summary);
  const changed: (AnnotationSummary & { fields: string[] })[] = [];
  let unchanged = paired.matchedByContent;
  for (const [before, x] of paired.pairs) {
    const fields = changedFields(before, x);
    if (fields.length > 0) changed.push({ ...summary(x), fields });
    else unchanged++;
  }
  const formFields: VersionComparison["formFields"] = [];
  for (const name of [...new Set([...from.formFieldValues.keys(), ...to.formFieldValues.keys()])].sort()) {
    const x = from.formFieldValues.get(name) ?? null;
    const y = to.formFieldValues.get(name) ?? null;
    // Compared in full; only what is listed is cut.
    if (canonicalJson(x) !== canonicalJson(y))
      formFields.push({ name: cut(name), from: formValueText(x), to: formValueText(y) });
  }
  const byPage = (p: AnnotationSummary, q: AnnotationSummary) =>
    (p.pageIndex ?? 0) - (q.pageIndex ?? 0) || p.name.localeCompare(q.name);
  let omitted = 0;
  const cap = <T>(list: T[]): T[] => {
    if (list.length <= COMPARE_LIST_LIMIT) return list;
    omitted += list.length - COMPARE_LIST_LIMIT;
    return list.slice(0, COMPARE_LIST_LIMIT);
  };
  return {
    added: cap(added.sort(byPage)),
    removed: cap(removed.sort(byPage)),
    changed: cap(changed.sort(byPage)),
    unchanged,
    matchedByContent: paired.matchedByContent,
    formFields: cap(formFields),
    omitted,
  };
}

/** What the comparison's query says about one version: its saved or recorded state, and its cached copy. */
interface VersionStateRow {
  id: string;
  number: number;
  state_sha: string | null;
  state_size: number | string | null;
  /** The recorded state's Instant JSON text (version_annotation_states). */
  recorded_json: string | null;
  recorded_source: RecordedStateSource | null;
  cached_id: string | null;
}

/**
 * The one place a version's annotation state is read: its saved `instant_json` blob, else its
 * recorded state (a working copy's wins over a cached copy's), else its cached copy at the
 * provider, whose state is then recorded (best effort) so the next comparison needs no provider.
 * No saved or recorded state and no cached copy is `not_recorded`; a cached copy that could not
 * be read, for any reason (no provider client in this process included), is `unavailable`
 * (never `not_recorded`: the state may exist, and asking again may work). A failure to read a
 * saved blob is not caught here: `compareVersions` raises it after deciding access.
 */
async function loadVersionState(
  deps: CoreDeps,
  orgId: string,
  itemId: string,
  r: VersionStateRow,
  store: WorkingCopyStore | undefined,
): Promise<{ source: AnnotationStateSource; state: State | null }> {
  const blob = (sha256: string, size: number | string | null) =>
    deps.blobs.get({ namespace: orgId, sha256, size: Number(size ?? 0) });
  if (r.state_sha)
    return { source: "saved", state: parseAnnotationState(await blob(r.state_sha, r.state_size)) };
  if (r.recorded_json !== null && r.recorded_source) {
    // Checked as a strict document when it was recorded.
    return { source: r.recorded_source, state: parseAnnotationState(Buffer.from(r.recorded_json, "utf8")) };
  }
  if (r.cached_id) {
    // A copy is stored but this process has no provider client to read it with: unavailable too.
    if (!store) return { source: "unavailable", state: null };
    let bytes: Uint8Array;
    let state: State;
    try {
      bytes = await store.instantJson(r.cached_id);
      state = parseAnnotationState(bytes, true);
    } catch {
      return { source: "unavailable", state: null };
    }
    await recordAnnotationState(deps, { itemId, versionId: r.id, source: "viewer_copy", bytes }).catch(() => {
      // Not recorded: the next comparison reads the cached copy again.
    });
    return { source: "viewer_copy", state };
  }
  return { source: "not_recorded", state: null };
}

/**
 * Compares two versions of a PDF item. Requires viewer or above (no access: the standard 404,
 * audited). A version without a saved state uses its recorded state; with `store`, one without
 * either is read from its stored cached copy at the provider, if there is one, and that state is
 * recorded; nothing is uploaded to the provider. Audited as `version.compare` with the
 * two versions and the counts, never with text.
 */
export async function compareVersions(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  fromVersionId: string,
  toVersionId: string,
  opts: { store?: WorkingCopyStore } = {},
): Promise<VersionComparison> {
  const actor = await resolveActor(deps.db, principal);
  const located = await runAudited(deps.db, async (tx) => {
    const { item } = await requireItem(tx, actor, "version.compare", itemId, RANK.viewer, { lock: false });
    if (item.kind !== "pdf") throw new InvalidError("only pdf versions can be compared");
    const rows = (await tx.execute(sql`
      SELECT v.id, v.number,
             (SELECT vb.blob_sha256 FROM version_blobs vb WHERE vb.version_id = v.id AND vb.role = 'instant_json') AS state_sha,
             (SELECT bl.size FROM version_blobs vb JOIN blobs bl ON bl.org_id = vb.org_id AND bl.sha256 = vb.blob_sha256
              WHERE vb.version_id = v.id AND vb.role = 'instant_json') AS state_size,
             rec.instant_json AS recorded_json, rec.source AS recorded_source,
             ${
               opts.store
                 ? sql`(SELECT d.external_id FROM viewer_documents d
                        WHERE d.version_id = v.id AND d.provider = ${opts.store.provider}
                          AND d.state = 'ready' AND d.delete_requested_at IS NULL)`
                 : sql`(SELECT d.external_id FROM viewer_documents d
                        WHERE d.version_id = v.id AND d.state = 'ready' AND d.delete_requested_at IS NULL
                        ORDER BY d.external_id LIMIT 1)`
             } AS cached_id
      FROM versions v
      LEFT JOIN LATERAL (
        SELECT s.instant_json, s.source FROM version_annotation_states s
        WHERE s.org_id = v.org_id AND s.version_id = v.id
        ORDER BY (s.source = 'working_copy') DESC
        LIMIT 1) rec ON true
      WHERE v.item_id = ${item.id} AND v.id IN (${fromVersionId}, ${toVersionId})`)) as unknown as VersionStateRow[];
    const from = rows.find((r) => r.id === fromVersionId);
    const to = rows.find((r) => r.id === toVersionId);
    if (!from || !to) throw new NotFoundError("version");
    return { orgId: item.orgId, from, to };
  });

  // One load per version: comparing a version with itself reads it (and the provider) once.
  const loads = new Map<string, ReturnType<typeof loadVersionState>>();
  const read = (r: VersionStateRow) => {
    let p = loads.get(r.id);
    if (!p) {
      p = loadVersionState(deps, located.orgId, itemId, r, opts.store);
      loads.set(r.id, p);
    }
    return p;
  };
  // A failed load (a saved state that could not be read or parsed) is kept, like an error from
  // the diff, until access has been decided. The first failure answers at once: the other
  // load (maybe a slow provider read) goes on unobserved, not waited for (review of R29).
  const notRead = { source: "not_recorded" as const, state: null };
  let loadError: unknown = null;
  const [from, to] = await Promise.all([read(located.from), read(located.to)]).catch((err: unknown) => {
    loadError = err;
    return [notRead, notRead] as const;
  });
  const comparable = from.state !== null && to.state !== null;
  const empty = {
    added: [],
    removed: [],
    changed: [],
    unchanged: 0,
    matchedByContent: 0,
    formFields: [],
    omitted: 0,
  };
  // An error from a load or the diff is kept until access has been decided: a caller who lost
  // access gets the standard not-found and its denied row whatever the load or the diff did (S7,
  // round 2; R29). A caller who still has access gets the error, and no row.
  let diff: ReturnType<typeof diffAnnotationStates> | typeof empty = empty;
  let diffError: unknown = loadError;
  try {
    if (diffError === null && from.state && to.state) diff = diffAnnotationStates(from.state, to.state);
  } catch (err) {
    diffError = err;
  }
  // Time passed (a provider read, maybe): access is decided again before anything is said or
  // audited as allowed, in one transaction with the allowed row, under the token's and the
  // item's locks, so a revocation or a sharing change lands wholly before (refused: the standard
  // not-found and a denied row, nothing of what was read) or wholly after the answer.
  await runAudited(deps.db, async (tx) => {
    await requireCurrentAccess(tx, actor, "version.compare", itemId);
    if (diffError !== null) throw diffError;
    await deps.hooks?.beforeCommit?.("version.compare");
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "version.compare",
      outcome: "allowed",
      itemId,
      versionId: located.to.id,
      detail: {
        fromVersionId: located.from.id,
        toVersionId: located.to.id,
        fromSource: from.source,
        toSource: to.source,
        added: diff.added.length,
        removed: diff.removed.length,
        changed: diff.changed.length,
        formFields: diff.formFields.length,
        ...(diff.matchedByContent > 0 ? { matchedByContent: diff.matchedByContent } : {}),
      },
    });
  });
  return {
    itemId,
    from: { versionId: located.from.id, number: located.from.number, source: from.source },
    to: { versionId: located.to.id, number: located.to.number, source: to.source },
    comparable,
    ...diff,
  };
}
