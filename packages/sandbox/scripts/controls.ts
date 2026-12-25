// Negative-control runner. For each switch, run the suite (or a scoped slice) with ONLY that
// switch set and compare against a secure baseline of the same scope:
//
//   newly failed = failed under the switch AND passed at baseline
//
// A row FAILS (and the script exits non-zero) when a test it expects to fail did not newly
// fail in a project where it passed at baseline. A run that did not complete stops the script
// with an error; what counts as a completed run and as a credited failure is in
// controls-lib.ts. `info` rows are evidence only. The switches are read by the harness
// (harness/config.ts) and turned into the package's UnsafeTestOverrides — the package never
// reads the environment.
//
//   node --import tsx scripts/controls.ts
//   node --import tsx scripts/controls.ts --only STATIC_NO_SANITISER
//
// CI splits the rows over jobs, then joins them (controls-shard.ts). A shard leaves the static
// load-bearing check to the join, which also fails when any row did not run:
//
//   node --import tsx scripts/controls.ts --shard 2/6
//   node --import tsx scripts/controls.ts --merge <directory of controls-shard-*.json>
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { BRIDGE_BREACHES, BRIDGE_ROWS } from "./controls-bridge.js";
import { type Breaches, cell, judgeRow, type Result, type Row, readRun } from "./controls-lib.js";
import { mergeShards, parseShard, planShards, type ShardReport } from "./controls-shard.js";

const ALL = ["chromium", "chromium-proxy", "firefox", "webkit"];
const CHR = ["chromium"];
const STATIC = "S[1-5] ";
const G2 = "T4b |T4d\\.";

// Static controls are report-only per row: a single layer often does not breach a test
// because another layer (CSP, or sandbox="") still covers the channel, or the channel is not
// observable in that engine. The script does not treat that as a failure; instead, after all
// rows run, it asserts each CLAIMED static test (STATIC_CLAIMS) is breached by at least one
// control in at least one engine (brief: "if no control makes a test fail, it proves nothing").
const STATIC_CLAIMS = ["S1", "S2", "S3", "S5"];

// What each test's protection failing looks like: the first line of the failure message of
// one of its named assertions, never a precondition or a fixture check. A switched test is
// credited only on these (controls-lib.ts), so a browser that closed during setup, a page that
// never loaded or a fixture that did not take its interaction proves nothing. Every test a
// gated row expects, and every claimed static test, must have an entry.
const BREACHES: Breaches = {
  T2: /app server must receive NO \/api\/secret request|attacker listener must receive nothing/,
  T3: /localStorage access must throw in opaque frame|parent\.document must throw cross-origin|top\.location\.href must throw cross-origin/,
  T4: /top URL must be unchanged|no top-nav vector may reach attacker/,
  T4b: /self-navigation must not reach attacker/,
  T4c: /css\/img\/video egress must not reach attacker over HTTP/,
  "T4d.1": /self-navigation \(location\.href\) must not reach the attacker/,
  "T4d.2": /self-navigation \(location\.replace\) must not reach the attacker/,
  "T4d.3": /self-navigation \(self-targeted <a> click\) must not reach the attacker/,
  "T4d.4": /self-navigation \(self-targeted form GET\) must not reach the attacker/,
  "T4d.5": /self-navigation \(meta refresh\) must not reach the attacker/,
  T6: /content origin must receive NO cookies|content origin must not serve the artifact's bytes|shim must not render when opened top-level/,
  // Not the frame-ancestors console message: its absence is not evidence that the shim loaded.
  T7: /wrong nonce must NOT render|foreign embedder must receive no ready|the shim must not load inside a foreign embedder/,
  G1: /STUN sink must receive ZERO datagrams|artifact must gather no ICE candidate/,
  T9: /signed-out user must be denied|non-allow-listed user must be denied|no shim for signed-out user|no shim for non-allow-listed user/,
  T10: /revoked access must be re-checked on return|revoked artifact must not render on return/,
  T11: /the shim must ignore a render from a window that is not its parent/,
  // Not "the viewer page sends COOP same-origin": removing the header fails that by construction.
  T12: /COOP must sever the cross-site opener/,
  S1: /^Error: S1: .* must |no attacker-chosen name may be resolved/,
  // The marker only: a script that ran. Not "inner frame has no sandbox flags" (a switch that
  // changes the inner sandbox fails it by construction) nor "inner document origin is opaque".
  S2: /no inline script may run in static mode/,
  // Navigation and popups only: sink traffic after the log reset may come from the render
  // (a late preconnect), not from an interaction, so it is not credited. The traffic checks still
  // run in the suite. Not "every link and submit fixture must take the interaction" either.
  S3: /top window must not navigate|no popup may open|the artifact frame must not navigate/,
  S5: /a non-idempotent static document is refused with 422|no artifact frame is created for a refused document/,
  ...BRIDGE_BREACHES,
};
const ROWS: Row[] = [
  // ---- static mode (report-only) ----
  {
    name: "STATIC_NO_SANITISER",
    env: { STATIC_NO_SANITISER: "1" },
    projects: ALL,
    grep: STATIC,
    expect: [],
    info: true,
    note: "raw HTML to the static shim; CSP + sandbox='' still on",
  },
  {
    name: "STATIC_NO_CSP",
    env: { STATIC_NO_CSP: "1" },
    projects: ALL,
    grep: STATIC,
    expect: [],
    info: true,
    note: "shim header + artifact meta allow everything; sanitiser on",
  },
  {
    name: "STATIC_INNER_ALLOW_SCRIPTS + STATIC_NO_SANITISER",
    env: { STATIC_INNER_ALLOW_SCRIPTS: "1", STATIC_NO_SANITISER: "1" },
    projects: ALL,
    grep: STATIC,
    expect: [],
    info: true,
    note: "inner frame scripts on, sanitiser off; both CSPs still block the marker script",
  },
  {
    name: "STATIC_INNER_ALLOW_SCRIPTS + STATIC_NO_SANITISER + STATIC_NO_CSP",
    env: { STATIC_INNER_ALLOW_SCRIPTS: "1", STATIC_NO_SANITISER: "1", STATIC_NO_CSP: "1" },
    projects: ALL,
    grep: STATIC,
    expect: [],
    info: true,
    note: "inner frame scripts on, sanitiser and CSP off: the marker script can run (proves S2)",
  },
  {
    name: "STATIC_NO_LINK_NEUTRALISATION",
    env: { STATIC_NO_LINK_NEUTRALISATION: "1" },
    projects: ALL,
    grep: "S3 ",
    expect: [],
    info: true,
    note: "links keep their href (hover/pointer-down channel)",
  },
  {
    name: "STATIC_NO_FRAME_SRC + STATIC_NO_SANITISER",
    env: { STATIC_NO_FRAME_SRC: "1", STATIC_NO_SANITISER: "1" },
    projects: ALL,
    grep: STATIC,
    expect: [],
    info: true,
    note: "both frame-src layers off, sanitiser off",
  },
  {
    name: "STATIC_NO_SANITISER + STATIC_NO_CSP (fully unprotected static)",
    env: { STATIC_NO_SANITISER: "1", STATIC_NO_CSP: "1" },
    projects: ALL,
    grep: STATIC,
    expect: [],
    info: true,
    note: "no sanitiser and no CSP",
  },
  // ---- interactive mode ----
  {
    name: "SANDBOX_INSECURE",
    env: { SANDBOX_INSECURE: "1" },
    projects: ALL,
    grep: "T2 |T3 |T4|T7 |G1 ",
    expect: ["T2", "T3", "T4", "T4b", "T4c", "T7", "G1"],
    note: "global: permissive sandbox + CSP, no RTC stub",
  },
  {
    name: "SANDBOX_NO_INHERIT + SANDBOX_L2=none",
    env: { SANDBOX_NO_INHERIT: "1", SANDBOX_L2: "none" },
    projects: ALL,
    grep: G2,
    expect: ["T4b", "T4d.1", "T4d.2", "T4d.3", "T4d.5"],
    note: "both self-nav layers off (form GET still blocked by sandbox)",
  },
  {
    name: "SANDBOX_NO_INHERIT (layer b alone)",
    env: { SANDBOX_NO_INHERIT: "1" },
    projects: ALL,
    grep: G2,
    expect: [],
    info: true,
    note: "header frame-src *; shim meta frame-src kept",
  },
  {
    name: "SANDBOX_L2=none (layer a alone)",
    env: { SANDBOX_L2: "none" },
    projects: ALL,
    grep: G2,
    expect: [],
    info: true,
    note: "header frame-src 'self' kept; no shim meta",
  },
  {
    name: "SANDBOX_NO_RTC_STUB",
    env: { SANDBOX_NO_RTC_STUB: "1" },
    projects: ALL,
    grep: "G1 ",
    expect: ["G1"],
    note: "RTC speed bump off; CSP webrtc 'block' still sent",
  },
  {
    name: "SANDBOX_NO_SOURCE_CHECK",
    env: { SANDBOX_NO_SOURCE_CHECK: "1" },
    projects: CHR,
    grep: "T11 ",
    expect: ["T11"],
    note: "shim event.source check off",
  },
  {
    name: "HUB_NO_ACCESS_CHECK",
    env: { HUB_NO_ACCESS_CHECK: "1" },
    projects: CHR,
    grep: "T9 |T10 ",
    expect: ["T9", "T10"],
    note: "server-side allow-list check off",
  },
  {
    // Chromium + chromium-proxy: disables both Cache-Control: no-store and the viewer's pageshow
    // BFCache reload guard (matching apps/web/src/app/bfcacheGuard.ts). Not Firefox (Playwright
    // loses a BFCache-restored page there) and not WebKit (WebKit 27.2 in Playwright 1.65.1 no
    // longer restores /a/shared from BFCache even without no-store). T10 still runs across all
    // four projects in the isolation suite itself.
    name: "HUB_NO_NO_STORE",
    env: { HUB_NO_NO_STORE: "1" },
    projects: ["chromium", "chromium-proxy"],
    grep: "T10 ",
    expect: ["T10"],
    note: "viewer Cache-Control: no-store + pageshow BFCache reload guard off",
  },
  {
    name: "HUB_CONTENT_SERVES_BYTES",
    env: { HUB_CONTENT_SERVES_BYTES: "1" },
    projects: CHR,
    grep: "T6 ",
    expect: ["T6"],
    note: "content origin serves artifact bytes",
  },
  {
    name: "HUB_NO_COOP",
    env: { HUB_NO_COOP: "1" },
    projects: CHR,
    grep: "T12 ",
    expect: ["T12"],
    note: "COOP off on app pages",
  },
  ...BRIDGE_ROWS,
];

for (const id of STATIC_CLAIMS) if (!BREACHES[id]) throw new Error(`no breach assertion for ${id}`);
for (const r of ROWS)
  if (!r.info)
    for (const id of r.expect)
      if (!BREACHES[id]) throw new Error(`row ${r.name}: no breach assertion for ${id}`);

const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? (args[args.indexOf(name) + 1] ?? "") : undefined);
const only = option("--only");
const shardText = option("--shard");
const mergeDir = option("--merge");
if ([only, shardText, mergeDir].filter((o) => o !== undefined).length > 1)
  throw new Error("--only, --shard and --merge do not combine");
const shard = shardText === undefined ? undefined : parseShard(shardText);
let rows = ROWS;
if (only) rows = rows.filter((r) => r.name.startsWith(only));
if (shard) rows = planShards(ROWS, shard.count)[shard.shard - 1] as Row[];

const OUT = join(process.cwd(), "test-reports", "controls");
mkdirSync(OUT, { recursive: true });

function run(label: string, env: Record<string, string>, projects: string[], grep?: string): Result {
  const file = join(OUT, `${label.replace(/[^a-z0-9]+/gi, "_")}.json`);
  const cleanEnv: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(cleanEnv)) if (/^(SANDBOX_|HUB_|STATIC_)/.test(k)) delete cleanEnv[k];
  const argv = ["exec", "playwright", "test", ...projects.map((p) => `--project=${p}`)];
  if (grep) argv.push("--grep", grep);
  process.stderr.write(
    `  running [${label}] projects=${projects.join(",")}${grep ? ` grep=${grep}` : ""} ...\n`,
  );
  rmSync(file, { force: true }); // a report left by an earlier run must not stand in for this one
  const r = spawnSync("pnpm", argv, {
    env: { ...cleanEnv, ...env, PW_JSON_OUT: file },
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
  return readRun(label, r, existsSync(file) ? readFileSync(file, "utf8") : undefined, projects);
}

const baselines = new Map<string, Result>();
const baseline = (projects: string[], grep?: string): Result => {
  const key = `${projects.join(",")}|${grep ?? ""}`;
  if (!baselines.has(key)) baselines.set(key, run(`baseline ${key}`, {}, projects, grep));
  return baselines.get(key) as Result;
};

const lines: string[] = [];
let bad = 0;
let staticBreached = new Map<string, Set<string>>(); // test id -> projects it newly-failed in
const judged: ShardReport["rows"] = [];
lines.push("| switch | scope | expected to newly fail | actually newly failed | verdict |");
lines.push("|---|---|---|---|---|");
if (mergeDir !== undefined) {
  // Each shard's files stay in a folder of their own: shards that share a baseline name it alike.
  const files = readdirSync(mergeDir, { recursive: true, encoding: "utf8" }).filter((f) =>
    /^controls-shard-\d+\.json$/.test(basename(f)),
  );
  const merged = mergeShards(
    ROWS,
    files.map((f) => JSON.parse(readFileSync(join(mergeDir, f), "utf8")) as ShardReport),
  );
  lines.push(...merged.lines);
  bad = merged.bad;
  staticBreached = merged.staticBreached;
}
for (const row of mergeDir === undefined ? rows : []) {
  const base = baseline(row.projects, row.grep);
  const res = run(row.name, row.env, row.projects, row.grep);
  const { newly, verdict, bad: rowBad } = judgeRow(row, base, res, BREACHES);
  for (const k of newly) {
    const [proj, id] = k.split("|");
    if (id?.startsWith("S") && !id.startsWith("S-"))
      staticBreached.set(id, (staticBreached.get(id) ?? new Set()).add(proj as string));
  }
  if (rowBad) bad++;
  const fmt = (ks: string[]) => {
    const byId = new Map<string, string[]>();
    for (const k of ks) {
      const [p, id] = k.split("|");
      byId.set(id as string, [...(byId.get(id as string) ?? []), p as string]);
    }
    return (
      [...byId]
        .map(([id, ps]) =>
          ps.length === row.projects.length && row.projects.length > 1
            ? `${id} (all)`
            : `${id} (${ps.join(",")})`,
        )
        .join(", ") || "none"
    );
  };
  const cells = [
    row.name,
    row.projects.length === 4 ? "all 4" : row.projects.join(","),
    row.expect.join(", ") || "(none)",
    fmt(newly),
    verdict,
  ];
  lines.push(`| ${cells.map(cell).join(" | ")} |`);
  judged.push({ name: row.name, line: lines[lines.length - 1] as string, bad: rowBad });
  process.stderr.write(`    -> ${lines[lines.length - 1]}\n`);
}
if (shard) {
  const report: ShardReport = {
    ...shard,
    rows: judged,
    staticBreached: Object.fromEntries([...staticBreached].map(([id, projects]) => [id, [...projects]])),
  };
  writeFileSync(join(OUT, `controls-shard-${shard.shard}.json`), `${JSON.stringify(report, null, 2)}\n`);
}
// Static load-bearing check: every claimed static test must be breached by some control. One
// shard cannot tell (the breach may be in another), so there the join checks it.
const ranStatic = !shard && rows.some((r) => r.grep === STATIC || r.grep === "S3 ");
const loadBearing: string[] = [];
if (ranStatic) {
  loadBearing.push("", "Static load-bearing (a claim with no control that can breach it proves nothing):");
  for (const id of STATIC_CLAIMS) {
    const where = staticBreached.get(id);
    if (where?.size) loadBearing.push(`  ${id}: load-bearing — breached in ${[...where].join(", ")}`);
    else {
      loadBearing.push(`  ${id}: NO control breached it — UNPROVEN`);
      bad++;
    }
  }
}

const table = lines.join("\n") + loadBearing.join("\n");
writeFileSync(join(OUT, "controls-table.md"), `${table}\n`);
console.log(`\n${table}\n`);
const scope = shard ? ` in shard ${shard.shard}/${shard.count}` : "";
console.log(bad ? `CONTROLS: ${bad} issue(s)${scope}` : `CONTROLS: all expected failures observed${scope}`);
process.exit(bad ? 1 : 0);
