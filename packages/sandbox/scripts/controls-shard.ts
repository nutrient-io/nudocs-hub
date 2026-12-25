// Splits the negative controls (controls.ts) over several CI jobs, and joins what they found.
// Kept apart from the runner so both halves can be tested without browsers
// (test/controls-shard.test.ts).
//
// A shard judges its own rows against its own baseline, with the rules of controls-lib.ts. The
// join decides what no shard can: that every row ran exactly once, and that each claimed static
// test was breached by some control in any shard. It fails closed: a shard that is absent, ran
// twice, or was planned for another count or another list of rows throws.
import type { Row } from "./controls-lib.js";

/** What a shard writes for the join. */
export interface ShardReport {
  shard: number;
  count: number;
  rows: { name: string; line: string; bad: boolean }[];
  staticBreached: Record<string, string[]>;
}

/** Rows with the same scope share one baseline run. */
export const scopeOf = (row: Pick<Row, "projects" | "grep">) => `${row.projects.join(",")}|${row.grep ?? ""}`;

// Seconds on a GitHub ubuntu-24.04 runner (nudocs-hub run 51833612841), only to balance the
// shards. A stale or absent number makes a shard slower, never wrong.
const DEFAULT_SECONDS = 9;
const SCOPE_SECONDS: [RegExp, { baseline: number; row: number }][] = [
  [/\|T2 /, { baseline: 125, row: 140 }],
  [/\|S\[1-5\] /, { baseline: 45, row: 80 }],
  [/\|S3 /, { baseline: 18, row: 47 }],
  [/\|T4b /, { baseline: 49, row: 56 }],
  [/\|G1 /, { baseline: 10, row: 22 }],
  [/\|B6 /, { baseline: 48, row: 8 }],
];
const secondsOf = (row: Row) =>
  SCOPE_SECONDS.find(([scope]) => scope.test(scopeOf(row)))?.[1] ?? {
    baseline: DEFAULT_SECONDS,
    row: DEFAULT_SECONDS,
  };

/** Every row in exactly one shard, longest first into the shard that would finish soonest. */
export function planShards(rows: Row[], count: number): Row[][] {
  if (!Number.isInteger(count) || count < 1 || count > rows.length)
    throw new Error(`cannot split ${rows.length} rows into ${count} shards`);
  const names = new Set(rows.map((r) => r.name));
  if (names.size !== rows.length) throw new Error("two rows have the same name");
  const shards = Array.from({ length: count }, () => ({
    seconds: 0,
    scopes: new Set<string>(),
    rows: new Set<Row>(),
  }));
  const cost = (row: Row) => secondsOf(row).row + secondsOf(row).baseline;
  for (const row of [...rows].sort((a, b) => cost(b) - cost(a) || rows.indexOf(a) - rows.indexOf(b))) {
    const after = (s: (typeof shards)[number]) =>
      s.seconds + secondsOf(row).row + (s.scopes.has(scopeOf(row)) ? 0 : secondsOf(row).baseline);
    const best = shards.reduce((a, b) => (after(b) < after(a) ? b : a));
    best.seconds = after(best);
    best.scopes.add(scopeOf(row));
    best.rows.add(row);
  }
  // Table order inside a shard, so rows that share a baseline stay together.
  return shards.map((s) => rows.filter((r) => s.rows.has(r)));
}

/** "2/6" as shard 2 of 6. */
export function parseShard(text: string | undefined): { shard: number; count: number } {
  const m = /^(\d+)\/(\d+)$/.exec(text ?? "");
  const shard = Number(m?.[1]);
  const count = Number(m?.[2]);
  if (!m || shard < 1 || shard > count) throw new Error(`--shard takes n/count, not ${text}`);
  return { shard, count };
}

/** Join the shards' reports in the order of `rows`, or throw when they do not cover it exactly. */
export function mergeShards(
  rows: Row[],
  reports: ShardReport[],
): { lines: string[]; bad: number; staticBreached: Map<string, Set<string>> } {
  const count = reports[0]?.count;
  if (!count) throw new Error("no shard reports");
  const plan = planShards(rows, count);
  const byShard = new Map<number, ShardReport>();
  for (const r of reports) {
    if (r.count !== count)
      throw new Error(`shard ${r.shard} was planned for ${r.count} shards, not ${count}`);
    if (byShard.has(r.shard)) throw new Error(`shard ${r.shard} reported twice`);
    byShard.set(r.shard, r);
  }
  const found = new Map<string, ShardReport["rows"][number]>();
  const staticBreached = new Map<string, Set<string>>();
  for (const [i, planned] of plan.entries()) {
    const report = byShard.get(i + 1);
    if (!report) throw new Error(`shard ${i + 1}/${count} did not report`);
    const want = planned.map((r) => r.name).join("\n");
    if (report.rows.map((r) => r.name).join("\n") !== want)
      throw new Error(`shard ${i + 1}/${count} did not run exactly its planned rows`);
    for (const r of report.rows) found.set(r.name, r);
    for (const [id, projects] of Object.entries(report.staticBreached))
      for (const p of projects) staticBreached.set(id, (staticBreached.get(id) ?? new Set()).add(p));
  }
  if (byShard.size !== count) throw new Error(`${byShard.size} shards reported, not ${count}`);
  const ordered = rows.map((r) => found.get(r.name) as ShardReport["rows"][number]);
  return { lines: ordered.map((r) => r.line), bad: ordered.filter((r) => r.bad).length, staticBreached };
}
