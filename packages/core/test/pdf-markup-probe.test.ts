// The hand-run DWS probe (apps/web/live/pdf-markup-probe.mjs) run against the fake DWS: the
// whole flow, the cleanup on success, on an exception and on SIGINT, the refusal above 5 stored
// documents, and the scan for the key. No database, no network beyond 127.0.0.1: every run loads
// a guard that refuses any fetch to another host, so a regression cannot reach live DWS.

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeAnnotation, type FakeDws, startFakeDws } from "./fake-dws.js";

const SCRIPT = resolve(import.meta.dirname, "..", "..", "..", "apps", "web", "live", "pdf-markup-probe.mjs");

// biome-ignore lint/suspicious/noExplicitAny: the probe's results.json, read back from disk
type Json = Record<string, any>;

const FETCH_GUARD = `data:text/javascript,${encodeURIComponent(
  [
    "const real = globalThis.fetch;",
    "globalThis.fetch = (u, o) => {",
    "  const h = new URL(String(u)).hostname;",
    '  if (!["127.0.0.1", "localhost", "[::1]"].includes(h)) {',
    '    process.stderr.write("BLOCKED a fetch to a non-loopback host\\n");',
    '    return Promise.reject(new Error("blocked by the test"));',
    "  }",
    "  return real(u, o);",
    "};",
  ].join("\n"),
)}`;

interface Run {
  code: number | null;
  output: string;
  dir: string;
  results: Json | null;
}

async function runProbe(
  fake: FakeDws,
  extra: string[] = [],
  onChild?: (child: ChildProcess) => void,
  url = fake.url,
  /** The arguments after --env-file <file>, in place of the usual ones. */
  args?: string[],
): Promise<Run> {
  const cwd = mkdtempSync(join(tmpdir(), "ah-probe-run-"));
  const envDir = mkdtempSync(join(tmpdir(), "ah-probe-env-"));
  made.push(cwd, envDir);
  const envFile = join(envDir, "probe.env");
  writeFileSync(envFile, `DWS_API_KEY=${fake.apiKey}\n`);
  const child = spawn(
    process.execPath,
    [
      `--import=${FETCH_GUARD}`,
      SCRIPT,
      "--env-file",
      envFile,
      ...(args ?? ["--dws-url", url, "--label", "t", ...extra]),
    ],
    { cwd, stdio: ["ignore", "pipe", "pipe"] },
  );
  onChild?.(child);
  let output = "";
  child.stdout?.on("data", (d) => {
    output += d;
  });
  child.stderr?.on("data", (d) => {
    output += d;
  });
  const code = await new Promise<number | null>((ok) => child.on("exit", (c) => ok(c)));
  const dir = join(cwd, ".task-tmp", "m4", "probe2", "run-t");
  const file = join(dir, "results.json");
  return {
    code,
    output,
    dir,
    results: existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null,
  };
}

/** The most documents stored at once, replayed from the fake's own request log. */
function peakFromLog(fake: FakeDws): number {
  let now = 0;
  let peak = 0;
  for (const r of fake.requests) {
    if (r.operation === "upload") now++;
    if (r.operation === "delete") now--;
    peak = Math.max(peak, now);
  }
  return peak;
}

function filesContain(dir: string, needle: string): string[] {
  return readdirSync(dir).filter((f) => readFileSync(join(dir, f), "latin1").includes(needle));
}

let fake: FakeDws | null = null;
const made: string[] = [];
afterEach(async () => {
  await fake?.stop();
  fake = null;
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("pdf-markup-probe against the fake DWS", () => {
  it("runs every fixture, the Office uploads and the build, and leaves nothing stored", async () => {
    fake = await startFakeDws();
    const theirs = fake.addExternalDocument();
    const run = await runProbe(fake, ["--office", "--build-markdown"]);
    expect(run.code, run.output).toBe(0);
    const r = run.results as Json;

    // The tally agrees with what the fake saw, and only the other user's document is left.
    expect(r.tally.uploads).toBe(fake.uploads);
    expect(fake.uploads).toBe(8); // 5 fixtures, the second upload, DOCX, XLSX
    expect(r.tally.deletes).toBe(fake.deletes);
    expect(fake.deletes).toBe(8);
    expect(r.tally.sessions).toBe(0);
    expect(fake.sessions).toHaveLength(0);
    expect([...fake.documents.keys()]).toEqual([theirs]);
    expect(r.docsBefore).toBe(1);
    expect(r.docsAfter).toBe(1);
    expect(r.leftStored).toBe(0);
    expect(r.unknownNewDocuments).toBe(0);
    expect(peakFromLog(fake)).toBe(2);
    expect(r.tally.peakStoredByThisRun).toBe(2);

    // Per fixture: two exports compared before and after one apply_instant_json.
    expect(Object.keys(r.fixtures)).toEqual([
      "annotated-no-nm",
      "acroform",
      "embedded-file",
      "incremental-update",
      "signed",
    ]);
    for (const [name, f] of Object.entries<Json>(r.fixtures)) {
      expect(f.error, name).toBeUndefined();
      expect(f.exportsBeforeApply.identical, name).toBe(true);
      expect(f.exportsAfterApply.identical, name).toBe(true);
      expect(f.editedExport, name).toMatch(/^identical/);
      expect(f.probeNoteNamed, name).toBe(true);
      expect(f.deletes, name).toEqual(name === "annotated-no-nm" ? [200, 200] : [200]);
    }
    expect(fake.count("apply_instant_json")).toBe(5);
    expect(fake.count("export")).toBe(22); // 4 per fixture, 1 per Office file
    expect(r.fixtures["incremental-update"].input.eof).toBe(2);
    expect(r.fixtures.signed.input.byteRange).toBe(1);
    expect(r.fixtures["embedded-file"].input.embeddedFiles).toBe(true);
    expect(r.fixtures.acroform.input.acroForm).toBe(true);
    expect(r.fixtures["annotated-no-nm"].input).toMatchObject({ annots: 3, nm: 0 });
    // The fake does not read a PDF's own annotations, so the name comparison cannot conclude.
    expect(r.fixtures["annotated-no-nm"].secondUpload.verdict).toMatch(/^inconclusive/);
    expect(r.fixtures["annotated-no-nm"].secondUpload.storedAtOnce).toBe(2);

    expect(r.office.docx).toMatchObject({ accepted: true, exportIsPdf: false, delete: 200 });
    expect(r.office.xlsx).toMatchObject({ accepted: true, exportIsPdf: false, delete: 200 });
    expect(r.buildMarkdown).toMatchObject({
      status: 200,
      contentType: expect.stringMatching(/^text\/markdown/),
    });
    expect(r.buildMarkdown.first200).toContain("Fake DWS build");

    expect(fake.requests.every((q) => q.keyOk)).toBe(true);
    expect(run.output).not.toContain(fake.apiKey);
    expect(filesContain(run.dir, fake.apiKey)).toEqual([]);
    expect(run.output).toContain("secret scan of the run's files: clean");
    expect(run.output).toMatch(/tally: uploads 8, deletes 8, sessions 0, .*before 1, after 1/);
  });

  it("leaves the Office files and the build out unless asked", async () => {
    fake = await startFakeDws();
    const run = await runProbe(fake);
    expect(run.code, run.output).toBe(0);
    expect(fake.uploads).toBe(6);
    expect(fake.count("build")).toBe(0);
    expect(run.results?.office).toMatch(/^not run/);
    expect(run.results?.buildMarkdown).toMatch(/^not run/);
    expect(fake.documents.size).toBe(0);
  });

  it("refuses to upload anything when more than 5 documents are stored", async () => {
    fake = await startFakeDws();
    for (let i = 0; i < 6; i++) fake.addExternalDocument();
    const run = await runProbe(fake);
    expect(run.code).toBe(1);
    expect(fake.uploads).toBe(0);
    expect(run.results?.error).toMatch(/refusing to run: 6 stored documents/);
    expect(fake.documents.size).toBe(6);
  });

  it("scrubs the key the provider echoes when the account refuses an upload", async () => {
    fake = await startFakeDws();
    fake.echoSecrets = true; // error bodies repeat the Authorization header
    let armed = false;
    fake.onExport = () => {
      if (armed) return;
      armed = true;
      // The next upload is the second upload of the first fixture, while the first is stored.
      fake?.failNext("upload", { status: 402 });
    };
    const run = await runProbe(fake);
    expect(run.output).not.toContain(fake.apiKey);
    expect(filesContain(run.dir, fake.apiKey)).toEqual([]);
    expect(run.results?.error).toMatch(/upload annotated-no-nm \(second upload\): HTTP 402/);
    expect(run.results?.error).toContain("[redacted]");
    expect(run.code).toBe(1);
    expect(fake.uploads).toBe(2);
    expect(fake.documents.size).toBe(0);
    expect(run.results?.leftStored).toBe(0);
  });

  it("deletes both stored documents when the account refuses a request after the second upload", async () => {
    fake = await startFakeDws();
    fake.echoSecrets = true;
    const ids: string[] = [];
    fake.onUpload = (id) => ids.push(id);
    fake.onExport = () => {
      // The 4th export is the first fixture's last; the next Instant JSON read is the second upload's.
      if (fake?.count("export") === 4) fake.failNext("instant_json", { status: 402 });
    };
    const run = await runProbe(fake);
    expect(run.results?.error).toMatch(/instant json: HTTP 402/);
    expect(run.code).toBe(1);
    expect(ids).toHaveLength(2);
    expect(peakFromLog(fake)).toBe(2);
    const deleted = fake.requests.filter((q) => q.operation === "delete").map((q) => q.path.split("/").pop());
    expect(new Set(deleted)).toEqual(new Set(ids));
    expect(fake.documents.size).toBe(0);
    expect(run.output).not.toContain(fake.apiKey);
  });

  it("retries a failed delete before the next fixture", async () => {
    fake = await startFakeDws();
    fake.failNext("delete", { status: 500 }); // the first fixture's first delete
    const run = await runProbe(fake);
    expect(run.results?.fixtures["annotated-no-nm"].deletes).toEqual([500, 200]);
    expect(run.results?.fixtures["annotated-no-nm"].deleteRetries).toEqual([200]);
    expect(peakFromLog(fake)).toBe(2);
    expect(fake.uploads).toBe(6);
    expect(fake.documents.size).toBe(0);
    expect(run.code).toBe(0);
  });

  it("stops uploading while a delete keeps failing, so no more than 2 are stored, and cleans up at the end", async () => {
    fake = await startFakeDws();
    for (let i = 0; i < 4; i++) fake.failNext("delete", { status: 500 }); // both deletes, both retries
    const run = await runProbe(fake);
    expect(peakFromLog(fake)).toBe(2);
    expect(fake.uploads).toBe(2);
    expect(run.output).toMatch(/cleanup: deleted a document of annotated-no-nm left stored: 200/);
    expect(fake.documents.size).toBe(0);
    expect(run.results?.leftStored).toBe(0);
    expect(run.code).toBe(1);
  });

  it("stops at an upload answered without a document id, and exits nonzero", async () => {
    fake = await startFakeDws();
    fake.failNext("upload", { status: 200, body: {} });
    const run = await runProbe(fake);
    expect(fake.uploads).toBe(1);
    expect(run.results?.unresolvedUploads).toHaveLength(1);
    expect(run.output).toContain("UNRESOLVED");
    expect(run.code).toBe(1);
  });

  it("refuses to upload when the listing contradicts itself", async () => {
    fake = await startFakeDws();
    for (let i = 0; i < 6; i++) fake.addExternalDocument();
    fake.onListPage = (page) => ({ ...page, document_count: 5 });
    const run = await runProbe(fake);
    expect(fake.uploads).toBe(0);
    expect(run.results?.error).toMatch(/incomplete listing/);
    expect(run.code).toBe(1);
  });

  it("compares each mark's name across the uploads, matched by type, page and bounds", async () => {
    // As DWS might import the fixture's marks: each upload gets a note and a square.
    const mark = (type: string, bbox: number[], name?: string) =>
      ({
        id: `m${Math.random().toString(36).slice(2)}`,
        type,
        pageIndex: 0,
        bbox,
        ...(name ? { name } : {}),
      }) as unknown as FakeAnnotation;
    const run2 = async (namesPerUpload: (string | undefined)[][]) => {
      fake = await startFakeDws();
      let n = 0;
      fake.onUpload = (id) => {
        const these = namesPerUpload[n++];
        if (!these) return;
        fake?.doc(id).annotations.push(mark("pspdfkit/note", [40, 130, 24, 24], these[0]));
        fake?.doc(id).annotations.push(mark("pspdfkit/shape/rectangle", [100, 165, 120, 50], these[1]));
      };
      const run = await runProbe(fake);
      await fake.stop();
      fake = null;
      return run.results?.fixtures["annotated-no-nm"].secondUpload;
    };
    const unnamed = await run2([[], []]);
    expect(unnamed.verdict).toBe("names missing, and the hub's id fallback would not match every mark");
    const swapped = await run2([
      ["a", "b"],
      ["b", "a"],
    ]);
    expect(swapped.verdict).toBe("different names on the two uploads");
    const same = await run2([
      ["a", "b"],
      ["a", "b"],
    ]);
    expect(same.verdict).toBe("same names on both uploads");
  });

  it("does not count stable exports as an edited document when the note is not confirmed", async () => {
    fake = await startFakeDws();
    fake.failNext("apply_instant_json", { status: 200, body: {} }); // 200, nothing applied
    const run = await runProbe(fake);
    const f = run.results?.fixtures["annotated-no-nm"];
    expect(f.probeNoteNamed).toBe(false);
    expect(f.exportsAfterApply.identical).toBe(true);
    expect(f.editedExport).toMatch(/^inconclusive/);
    expect(run.results?.fixtures.acroform.editedExport).toMatch(/^identical/);
  });

  it("does not take an answer that is not a PDF for an export", async () => {
    fake = await startFakeDws();
    fake.failNext("export", { status: 200, body: {} }); // a JSON body with HTTP 200
    const run = await runProbe(fake);
    const f = run.results?.fixtures["annotated-no-nm"];
    expect(f.error).toEqual(expect.stringMatching(/export: HTTP 200 but not a PDF/));
    expect(f.exportsBeforeApply).toBeUndefined();
    expect(fake.documents.size).toBe(0);
  });

  it("does not write an export that carries the key", async () => {
    fake = await startFakeDws();
    let done = false;
    fake.onExport = (id) => {
      if (done || !fake) return;
      done = true;
      const d = fake.doc(id);
      d.content = Buffer.concat([d.content, Buffer.from(`\n% ${fake.apiKey}\n`)]);
    };
    const run = await runProbe(fake);
    expect(filesContain(run.dir, fake.apiKey)).toEqual([]);
    expect(run.results?.withheldArtifacts).toContain("annotated-no-nm.export1.pdf");
    expect(run.output).not.toContain(fake.apiKey);
    expect(run.code).toBe(2);
  });

  it("stops on SIGINT after the request in flight and deletes what it uploaded", async () => {
    fake = await startFakeDws();
    let child: ChildProcess | null = null;
    fake.onExport = (_id, before) => {
      if (before === 0 && fake?.count("export") === 1) child?.kill("SIGINT");
    };
    const run = await runProbe(fake, [], (c) => {
      child = c;
    });
    expect(run.code).toBe(130);
    expect(run.results?.error).toBe("stopped by SIGINT");
    expect(fake.uploads).toBe(1);
    expect(fake.deletes).toBe(1);
    expect(fake.documents.size).toBe(0);
    expect(run.output).toContain("secret scan of the run's files: clean");
  });

  it("stops on SIGTERM during the last request, with no later step, and exits as stopped", async () => {
    fake = await startFakeDws();
    let child: ChildProcess | null = null;
    fake.onExport = () => {
      if (fake?.count("export") === 20) child?.kill("SIGTERM"); // the signed fixture's last export
    };
    const run = await runProbe(fake, [], (c) => {
      child = c;
    });
    expect(fake.count("export")).toBe(20);
    expect(run.code).toBe(130);
    expect(run.results?.error).toMatch(/stopped by SIGTERM/);
    expect(fake.documents.size).toBe(0);
  });

  it("refuses a --dws-url given without a value instead of using live DWS", async () => {
    fake = await startFakeDws();
    const run = await runProbe(fake, [], undefined, undefined, ["--label", "t", "--dws-url"]);
    expect(run.output).not.toContain("BLOCKED");
    expect(run.output).toContain("--dws-url was given without a value");
    expect(run.code).toBe(2);
  });

  it("sends the key only to DWS or to a loopback address", async () => {
    fake = await startFakeDws();
    const run = await runProbe(fake, [], undefined, "https://dws.example.test");
    expect(run.code).toBe(2);
    expect(fake.requests).toHaveLength(0);
  });
});
