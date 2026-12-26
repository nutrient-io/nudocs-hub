import { describe, expect, it } from "vitest";
import { BRIDGE_ROWS } from "../scripts/controls-bridge.js";
import type { Row } from "../scripts/controls-lib.js";
import { mergeShards, parseShard, planShards, type ShardReport, scopeOf } from "../scripts/controls-shard.js";

const row = (name: string, grep: string): Row => ({
  name,
  env: {},
  projects: ["chromium"],
  expect: [],
  grep,
});
const ROWS = [
  row("A", "S[1-5] "),
  row("B", "S[1-5] "),
  row("C", "T2 |T3 "),
  row("D", "T11 "),
  row("E", "T12 "),
  ...BRIDGE_ROWS,
];
const reportsFor = (count: number): ShardReport[] =>
  planShards(ROWS, count).map((rows, i) => ({
    shard: i + 1,
    count,
    rows: rows.map((r) => ({ name: r.name, line: `| ${r.name} |`, bad: false })),
    staticBreached: {},
  }));

describe("planShards", () => {
  it("puts every row in exactly one shard, for every count", () => {
    for (let count = 1; count <= ROWS.length; count++) {
      const names = planShards(ROWS, count).flatMap((s) => s.map((r) => r.name));
      expect(names.toSorted()).toEqual(ROWS.map((r) => r.name).toSorted());
    }
  });

  it("gives the same plan each time and leaves no shard empty", () => {
    expect(planShards(ROWS, 6)).toEqual(planShards(ROWS, 6));
    expect(planShards(ROWS, 6).every((s) => s.length > 0)).toBe(true);
  });

  it("rejects a count it cannot fill and two rows with one name", () => {
    expect(() => planShards(ROWS, 0)).toThrow(/cannot split/);
    expect(() => planShards(ROWS, ROWS.length + 1)).toThrow(/cannot split/);
    expect(() => planShards([row("A", "x"), row("A", "y")], 1)).toThrow(/same name/);
  });

  it("tells scopes apart by project as well as by grep", () => {
    expect(scopeOf({ projects: ["chromium"], grep: "T10 " })).not.toBe(
      scopeOf({ projects: ["chromium", "firefox"], grep: "T10 " }),
    );
  });
});

describe("parseShard", () => {
  it("reads n/count and rejects anything else", () => {
    expect(parseShard("2/6")).toEqual({ shard: 2, count: 6 });
    for (const bad of [undefined, "", "0/6", "7/6", "2", "a/b"])
      expect(() => parseShard(bad)).toThrow(/--shard/);
  });
});

describe("mergeShards fails closed", () => {
  it("returns every row in table order and joins the static breaches", () => {
    const reports = reportsFor(3);
    (reports[0] as ShardReport).staticBreached = { S1: ["chromium"] };
    (reports[2] as ShardReport).staticBreached = { S1: ["firefox"], S2: ["webkit"] };
    const merged = mergeShards(ROWS, reports.toReversed());
    expect(merged.lines).toEqual(ROWS.map((r) => `| ${r.name} |`));
    expect(merged.bad).toBe(0);
    expect([...(merged.staticBreached.get("S1") ?? [])].toSorted()).toEqual(["chromium", "firefox"]);
    expect([...(merged.staticBreached.get("S2") ?? [])]).toEqual(["webkit"]);
  });

  it("counts a row that failed in its shard", () => {
    const reports = reportsFor(3);
    const first = reports[1]?.rows[0];
    if (first) first.bad = true;
    expect(mergeShards(ROWS, reports).bad).toBe(1);
  });

  it("throws when a shard is absent, repeated or planned for another count", () => {
    const reports = reportsFor(3);
    expect(() => mergeShards(ROWS, [])).toThrow(/no shard reports/);
    expect(() => mergeShards(ROWS, reports.slice(0, 2))).toThrow(/did not report/);
    expect(() => mergeShards(ROWS, [...reports, reports[0] as ShardReport])).toThrow(/reported twice/);
    expect(() => mergeShards(ROWS, [...reports.slice(0, 2), reportsFor(4)[2] as ShardReport])).toThrow(
      /planned for/,
    );
    expect(() => mergeShards(ROWS, [...reports, { ...(reports[0] as ShardReport), shard: 9 }])).toThrow(
      /4 shards reported/,
    );
  });

  it("throws when a shard skipped one of its rows, or the list of rows changed", () => {
    const reports = reportsFor(3);
    reports[0]?.rows.pop();
    expect(() => mergeShards(ROWS, reports)).toThrow(/exactly its planned rows/);
    expect(() => mergeShards([...ROWS, row("NEW", "T9 ")], reportsFor(3))).toThrow(
      /exactly its planned rows/,
    );
  });
});
