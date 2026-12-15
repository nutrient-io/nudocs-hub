// Hand-run probe of DWS behaviour that PDF markup depends on. API key only: no
// browser, no sessions. Never run in CI; CI runs it against the fake DWS only.
//
//   node apps/web/live/pdf-markup-probe.mjs --env-file <path to the .env holding DWS_API_KEY> \
//     [--label <run name>] [--office] [--build-markdown]
//   node apps/web/live/pdf-markup-probe.mjs --env-file <...> --count-only
//   node apps/web/live/pdf-markup-probe.mjs --env-file <...> --dws-url http://127.0.0.1:<port>
//     (a dry run against the in-repo fake, packages/core/test/fake-dws.ts; only a loopback
//     address is accepted besides https://api.nutrient.io)
//
// It reads DWS_API_KEY from that file inside this process and never prints, logs or writes it.
// Every file it writes is scanned for the key and for JWT-shaped strings.
//
// What a run does (Free plan: 10 stored documents, 100 uploads, 250 sessions a month):
//  1. counts the stored documents and refuses to go on above 5;
//  2. for each PDF fixture, built below in code, one after another: upload; export twice and
//     compare the bytes; apply one note annotation through apply_instant_json; export twice
//     again and compare; delete it before the next fixture. Fixtures: annotations without /NM,
//     an AcroForm, an embedded file, an incremental update, and a signed PDF (a self-signed
//     certificate made with node:crypto). Uploads: 5;
//  3. for the fixture with unnamed annotations: a second upload of the same bytes, and the
//     annotation names of the two documents' Instant JSON compared (1 more upload; this is the
//     only time 2 documents of this run are stored at once);
//  4. --office (off by default): a minimal DOCX and a minimal XLSX, built in code, uploaded to
//     the same endpoint: accepted or not, the document info, and whether the PDF export is a PDF
//     (2 uploads, more only if DWS answers 415 to the Office media type: then once more each as
//     application/octet-stream);
//  5. --build-markdown (off by default): one POST /viewer/build asking for Markdown output of a
//     small PDF sent in the request; its status, content type and first 200 characters. Nothing
//     is stored. Whether DWS meters it is not known.
// Everything uploaded is deleted in a finally block, also on SIGINT or SIGTERM and on an
// exception; then the documents are counted again and a tally is printed. A delete that fails
// twice stops further uploads; an upload whose answer is lost or has no id stops the run and makes
// it exit nonzero (DWS may hold a document the run cannot name); an incomplete or contradictory
// listing stops it before the first upload; a provider file that holds the key or a JWT is not
// written. Results go to .task-tmp/m4/probe2/run-<label>/ under the directory the script is run from.

import { createHash, generateKeyPairSync, randomBytes, sign as rsaSign } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32 } from "node:zlib";

const argv = process.argv.slice(2);
const arg = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const envFile = arg("--env-file");
const label = arg("--label") ?? new Date().toISOString().replace(/[:.]/g, "-");
const COUNT_ONLY = argv.includes("--count-only");
const OFFICE = argv.includes("--office");
const BUILD_MARKDOWN = argv.includes("--build-markdown");
if (!envFile || !/^[A-Za-z0-9._-]{1,80}$/.test(label)) {
  console.error(
    "usage: --env-file <path> [--label <name: letters, digits, . _ ->] [--office] [--build-markdown] [--count-only] [--dws-url <loopback url>]",
  );
  process.exit(2);
}
const DWS_DEFAULT = "https://api.nutrient.io";
// Live DWS only when --dws-url is left out: a flag given without a value (an unset shell
// variable) must not fall back to the live origin.
const dwsUrlArg = arg("--dws-url");
if (argv.includes("--dws-url") && (!dwsUrlArg || dwsUrlArg.startsWith("--"))) {
  console.error("--dws-url was given without a value; leave the flag out to use DWS");
  process.exit(2);
}
const DWS = (dwsUrlArg ?? DWS_DEFAULT).replace(/\/+$/, "");
{
  // The key goes to DWS or to a fake on this machine, nowhere else.
  let u;
  try {
    u = new URL(DWS);
  } catch {}
  const loopback = u && u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (DWS !== DWS_DEFAULT && !loopback) {
    console.error("--dws-url must be http://127.0.0.1:<port> (a local fake); leave it out for DWS");
    process.exit(2);
  }
}
const MAX_DOCUMENTS_BEFORE = 5;
const outDir = join(process.cwd(), ".task-tmp", "m4", "probe2", `run-${label}`);
mkdirSync(outDir, { recursive: true });

// ---------------------------------------------------------------- secrets and output
const secrets = new Set();
const JWT_RE = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g;
function scrub(input) {
  let s = typeof input === "string" ? input : JSON.stringify(input);
  for (const v of secrets) s = s.split(v).join("[redacted]");
  return s.replace(JWT_RE, "[jwt-redacted]");
}
function containsSecret(text) {
  for (const v of secrets) if (text.includes(v)) return true;
  return new RegExp(JWT_RE.source).test(text);
}
const logFile = join(outDir, "output.log");
function log(...parts) {
  const line = scrub(parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" "));
  console.log(line);
  appendFileSync(logFile, `${line}\n`);
}
/** Artifacts not written because the provider's bytes held the key or a JWT. */
const withheld = [];
function writeOut(name, data) {
  if (typeof data === "string") {
    writeFileSync(join(outDir, name), scrub(data));
    return;
  }
  // Bytes cannot be scrubbed without changing what they show, so a flagged one is never written.
  if (containsSecret(data.toString("latin1"))) {
    withheld.push(name);
    log(`withheld ${name}: it contains the key or a JWT-shaped string`);
    return;
  }
  writeFileSync(join(outDir, name), data);
}

function readKey(path) {
  let key = "";
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = line.match(/^(?:export )?DWS_API_KEY=(.*)$/);
    if (m) key = m[1];
  }
  key = key
    .replace(/^["']/, "")
    .replace(/["']\s*$/, "")
    .replace(/\s+$/, "");
  if (!key) throw new Error("DWS_API_KEY is empty or missing in the env file");
  secrets.add(key);
  return key;
}

// ---------------------------------------------------------------- stopping
// SIGINT and SIGTERM do not abort a request in flight (an upload cut off could leave a document
// whose id was never seen); the run stops at the next step and the finally block cleans up.
let stopSignal = null;
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (stopSignal) {
      log(`${sig} again: still cleaning up`);
      return;
    }
    stopSignal = sig;
    log(`${sig}: stopping after the current request, then deleting what this run uploaded`);
  });
}
class Stopped extends Error {}
function step() {
  if (stopSignal) throw new Stopped(`stopped by ${stopSignal}`);
}

// ---------------------------------------------------------------- DWS calls
let key = "";
const tally = { uploads: 0, deletes: 0, sessions: 0, exports: 0, instantJsonReads: 0, applies: 0, builds: 0 };
/** Every document this run created: id -> {fixture, deleted}. */
const uploaded = new Map();
let peakStored = 0;
const storedNow = () => [...uploaded.values()].filter((d) => !d.deleted).length;

class Fatal extends Error {}
/** Only the provider's error and message fields, cut short and scrubbed. */
function errFields(text) {
  let j = null;
  try {
    j = JSON.parse(text);
  } catch {}
  if (!j || typeof j !== "object") return "";
  const pick = (v) => (typeof v === "string" ? v : v && typeof v === "object" ? JSON.stringify(v) : "");
  return scrub([pick(j.error), pick(j.message), pick(j.details)].filter(Boolean).join(" - ")).slice(0, 200);
}

async function dws(method, path, { body, contentType, timeoutMs = 120_000 } = {}) {
  const res = await fetch(DWS + path, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(contentType ? { "Content-Type": contentType } : {}) },
    ...(body !== undefined ? { body } : {}),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  return { status: res.status, contentType: res.headers.get("content-type") ?? "", bytes };
}
/** A refusal of the account (key, plan, quota) ends the run; anything else ends one fixture. */
function failure(what, r) {
  const msg = `${what}: HTTP ${r.status}${errFields(r.bytes.toString("utf8")) ? ` (${errFields(r.bytes.toString("utf8"))})` : ""}`;
  return [401, 402, 403, 429].includes(r.status) ? new Fatal(msg) : new Error(msg);
}

/**
 * Every stored document, or a Fatal. The completeness rules are the hub's DWS client's
 * (packages/core/src/viewerstore/dws.ts, listDocuments): the listing is incomplete, and nothing is
 * concluded from it, when the pages run past the limit, a cursor repeats, a document is listed
 * twice, document_count changes between pages, or the entries collected are not document_count.
 */
async function listDocuments() {
  const ids = [];
  const seen = new Set();
  const cursors = new Set();
  let cursor = null;
  let total;
  const incomplete = (why) => new Fatal(`list documents: incomplete listing (${why})`);
  for (let page = 0; page < 20; page++) {
    const q = `?page_size=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const r = await dws("GET", `/viewer/documents${q}`);
    if (r.status !== 200) throw new Fatal(`list documents: HTTP ${r.status}`);
    const j = JSON.parse(r.bytes.toString("utf8"));
    const data = Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : null;
    if (!data) throw new Fatal("list documents: unexpected shape");
    for (const d of data) {
      const id = d?.id ?? d?.document_id;
      if (typeof id !== "string") throw incomplete(`an entry without an id on page ${page}`);
      if (seen.has(id)) throw incomplete(`a document listed twice, page ${page}`);
      seen.add(id);
      ids.push(id);
    }
    const count = typeof j?.document_count === "number" ? j.document_count : null;
    if (page > 0 && count !== total)
      throw incomplete(`document_count changed between pages: ${total}, then ${count}`);
    total = count;
    const next = Array.isArray(j) ? null : (j?.next_cursor ?? null);
    if (!next) {
      if (total !== null && total !== ids.length)
        throw incomplete(`${ids.length} documents listed, document_count ${total}`);
      return { count: ids.length, ids };
    }
    if (cursors.has(next)) throw incomplete(`the cursor repeated on page ${page}`);
    cursors.add(next);
    cursor = next;
  }
  throw incomplete("more than 20 pages");
}

/**
 * Uploads whose answer never arrived or carried no id: DWS may have stored a document this run
 * cannot name, so cannot delete. The run stops uploading and exits nonzero. (No document id is
 * chosen in advance: the probe does not rely on a create option the hub has not verified.)
 */
const unresolvedUploads = [];
/** Set when a delete stayed unanswered: no more uploads, so the stored peak stays at 2. */
let uploadsBlocked = null;
async function upload(fixture, bytes, mediaType) {
  step();
  if (uploadsBlocked) throw new Fatal(`upload ${fixture}: not sent, ${uploadsBlocked}`);
  tally.uploads++;
  const unresolved = (why) => {
    unresolvedUploads.push({ fixture, why });
    return new Fatal(`upload ${fixture}: ${why}; DWS may have stored it under an id this run never saw`);
  };
  let r;
  try {
    r = await dws("POST", "/viewer/documents", { body: bytes, contentType: mediaType });
  } catch (e) {
    throw unresolved(`no answer (${e?.name ?? "error"})`);
  }
  if (r.status !== 200 && r.status !== 201) {
    const e = failure(`upload ${fixture}`, r);
    e.status = r.status;
    throw e;
  }
  let id;
  try {
    id = JSON.parse(r.bytes.toString("utf8"))?.data?.document_id;
  } catch {}
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id))
    throw unresolved(`HTTP ${r.status} with no document id in the answer`);
  uploaded.set(id, { fixture, deleted: false });
  peakStored = Math.max(peakStored, storedNow());
  return id;
}
async function remove(id) {
  if (uploaded.get(id)?.deleted) return { status: "already deleted" };
  tally.deletes++;
  const r = await dws("DELETE", `/viewer/documents/${encodeURIComponent(id)}`, { timeoutMs: 60_000 });
  // 404: DWS no longer has it, which is what a delete is for.
  if ([200, 204, 404].includes(r.status)) {
    const d = uploaded.get(id);
    if (d) d.deleted = true;
  }
  return { status: r.status };
}
async function exportPdf(id, { requirePdf = true } = {}) {
  step();
  tally.exports++;
  const r = await dws("GET", `/viewer/documents/${encodeURIComponent(id)}/pdf`);
  if (r.status !== 200) throw failure("export", r);
  // As the hub's save client: an answer that is not a PDF is not an export.
  if (requirePdf && r.bytes.subarray(0, 5).toString("latin1") !== "%PDF-")
    throw new Error(
      `export: HTTP 200 but not a PDF (${r.bytes.length} bytes, ${r.contentType || "no type"})`,
    );
  return r.bytes;
}
async function instantJson(id) {
  step();
  tally.instantJsonReads++;
  const r = await dws("GET", `/viewer/documents/${encodeURIComponent(id)}/document.json`);
  if (r.status !== 200) throw failure("instant json", r);
  return JSON.parse(r.bytes.toString("utf8"));
}
async function applyInstantJson(id, json) {
  step();
  tally.applies++;
  const form = new FormData();
  form.append("instant.json", new Blob([JSON.stringify(json)], { type: "application/json" }), "instant.json");
  const r = await dws("POST", `/viewer/documents/${encodeURIComponent(id)}/apply_instant_json`, {
    body: form,
  });
  if (r.status !== 200) throw failure("apply_instant_json", r);
  return r.status;
}
async function documentInfo(id) {
  step();
  const r = await dws("GET", `/viewer/documents/${encodeURIComponent(id)}/document_info`);
  if (r.status !== 200) return { status: r.status, error: errFields(r.bytes.toString("utf8")) };
  const d = JSON.parse(r.bytes.toString("utf8"))?.data ?? {};
  return {
    status: r.status,
    pageCount: d.pageCount,
    pages: Array.isArray(d.pages) ? d.pages.length : undefined,
    metadata: d.metadata ? Object.keys(d.metadata) : undefined,
    hasXFA: d.hasXFA,
  };
}

// ---------------------------------------------------------------- PDF writing
const latin1 = (s) => Buffer.from(s, "latin1");
const stream = (dict, data) => {
  const b = Buffer.isBuffer(data) ? data : latin1(data);
  return Buffer.concat([latin1(`<< ${dict} /Length ${b.length} >>\nstream\n`), b, latin1("\nendstream")]);
};

/** A whole PDF from its objects (object n is objs[n-1]; strings or Buffers). */
function writePdf(objs, rootId, { info } = {}) {
  const chunks = [latin1("%PDF-1.7\n%\xE2\xE3\xCF\xD3\n")];
  let len = chunks[0].length;
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(len);
    const b = Buffer.concat([
      latin1(`${i + 1} 0 obj\n`),
      Buffer.isBuffer(o) ? o : latin1(o),
      latin1("\nendobj\n"),
    ]);
    chunks.push(b);
    len += b.length;
  });
  let tail = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) tail += `${String(off).padStart(10, "0")} 00000 n \n`;
  tail += `trailer\n<< /Size ${objs.length + 1} /Root ${rootId} 0 R${info ? ` /Info ${info} 0 R` : ""} >>\nstartxref\n${len}\n%%EOF\n`;
  chunks.push(latin1(tail));
  return { bytes: Buffer.concat(chunks), xrefAt: len, size: objs.length + 1 };
}

/** One page of Helvetica text; returns the object list and the ids that matter. */
function basePage(lines, { annots, catalogExtra = "", extraObjs = [] } = {}) {
  const objs = [];
  const add = (o) => {
    objs.push(o);
    return objs.length;
  };
  const CATALOG = add(null);
  const PAGES = add(null);
  const FONT = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const text = lines
    .map((t, i) => `BT /F1 ${i === 0 ? 16 : 11} Tf 40 ${540 - i * 24} Td (${t}) Tj ET`)
    .join("\n");
  const CONTENT = add(stream("", text));
  const PAGE = add(null);
  const ids = { CATALOG, PAGES, FONT, CONTENT, PAGE };
  for (const [name] of extraObjs) ids[name] = add(null);
  for (const [name, make] of extraObjs) objs[ids[name] - 1] = make(ids);
  const annotIds = annots ? annots(ids, add) : [];
  objs[PAGE - 1] =
    `<< /Type /Page /Parent ${PAGES} 0 R /MediaBox [0 0 420 595] /Contents ${CONTENT} 0 R /Resources << /Font << /F1 ${FONT} 0 R >> >>${annotIds.length ? ` /Annots [${annotIds.map((a) => `${a} 0 R`).join(" ")}]` : ""} >>`;
  objs[PAGES - 1] = `<< /Type /Pages /Kids [${PAGE} 0 R] /Count 1 >>`;
  objs[CATALOG - 1] =
    `<< /Type /Catalog /Pages ${PAGES} 0 R${typeof catalogExtra === "function" ? catalogExtra(ids, annotIds) : catalogExtra} >>`;
  return { objs, ids, annotIds };
}

/** Three annotations with no /NM (no name in the PDF): DWS has to name them on import. */
function fixtureAnnotated() {
  const { objs, ids } = basePage(["PROBE: annotations without /NM", "A note, a square and a free text."], {
    annots: (_ids, add) => [
      add(
        "<< /Type /Annot /Subtype /Text /Rect [40 440 64 464] /Contents (a note without a name) /T (Probe) /F 4 >>",
      ),
      add(
        "<< /Type /Annot /Subtype /Square /Rect [100 380 220 430] /C [1 0 0] /Border [0 0 2] /Contents (a square) /F 4 >>",
      ),
      add(
        "<< /Type /Annot /Subtype /FreeText /Rect [40 300 300 330] /Contents (free text without a name) /DA (/Helv 12 Tf 0 0 1 rg) /F 4 >>",
      ),
    ],
  });
  return writePdf(objs, ids.CATALOG).bytes;
}

/** An AcroForm: a filled text field and a combo box with a value. */
function fixtureForm() {
  let formIds = [];
  const { objs, ids } = basePage(["PROBE: AcroForm", "A text field and a combo box."], {
    annots: (ids, add) => {
      formIds = [
        add(
          `<< /Type /Annot /Subtype /Widget /FT /Tx /T (probe_name) /V (Filled by the probe) /Rect [40 440 300 466] /P ${ids.PAGE} 0 R /F 4 /DA (/Helv 11 Tf 0 g) >>`,
        ),
        add(
          `<< /Type /Annot /Subtype /Widget /FT /Ch /Ff 131072 /T (probe_colour) /Opt [(red) (green) (blue)] /V (green) /Rect [40 390 200 416] /P ${ids.PAGE} 0 R /F 4 /DA (/Helv 11 Tf 0 g) >>`,
        ),
      ];
      return formIds;
    },
    catalogExtra: (ids) =>
      ` /AcroForm << /Fields [${formIds.map((f) => `${f} 0 R`).join(" ")}] /NeedAppearances true /DA (/Helv 11 Tf 0 g) /DR << /Font << /Helv ${ids.FONT} 0 R >> >> >>`,
  });
  return writePdf(objs, ids.CATALOG).bytes;
}

const ATTACHMENT_TEXT = "hello from the artifact-hub probe\n";
/** An embedded file in the name tree, and a FileAttachment annotation (named) pointing at it. */
function fixtureEmbedded() {
  const { objs, ids } = basePage(["PROBE: embedded file", "hello.txt is attached to this document."], {
    extraObjs: [
      [
        "EMBEDDED",
        () =>
          stream(
            `/Type /EmbeddedFile /Subtype /text#2Fplain /Params << /Size ${ATTACHMENT_TEXT.length} >>`,
            ATTACHMENT_TEXT,
          ),
      ],
      [
        "FILESPEC",
        (ids) => `<< /Type /Filespec /F (hello.txt) /UF (hello.txt) /EF << /F ${ids.EMBEDDED} 0 R >> >>`,
      ],
    ],
    annots: (ids, add) => [
      add(
        `<< /Type /Annot /Subtype /FileAttachment /NM (probe-attachment) /Rect [40 440 60 470] /FS ${ids.FILESPEC} 0 R /Contents (hello.txt) /Name /Paperclip /F 4 >>`,
      ),
    ],
    catalogExtra: (ids) => ` /Names << /EmbeddedFiles << /Names [(hello.txt) ${ids.FILESPEC} 0 R] >> >>`,
  });
  return writePdf(objs, ids.CATALOG).bytes;
}

/** A PDF and one incremental update after it: the page's content replaced, a second %%EOF. */
function fixtureIncremental() {
  const { objs, ids } = basePage(["PROBE: incremental update", "Revision 1 (replaced by revision 2)."]);
  const base = writePdf(objs, ids.CATALOG);
  const newContent = base.size; // the next free object number
  const text =
    "BT /F1 16 Tf 40 540 Td (PROBE: incremental update) Tj ET\nBT /F1 11 Tf 40 516 Td (Revision 2.) Tj ET";
  const updated = [
    [newContent, stream("", text)],
    [
      ids.PAGE,
      latin1(
        `<< /Type /Page /Parent ${ids.PAGES} 0 R /MediaBox [0 0 420 595] /Contents ${newContent} 0 R /Resources << /Font << /F1 ${ids.FONT} 0 R >> >> >>`,
      ),
    ],
  ];
  const chunks = [base.bytes];
  let len = base.bytes.length;
  const offsets = [];
  for (const [n, body] of updated) {
    offsets.push([n, len]);
    const b = Buffer.concat([latin1(`${n} 0 obj\n`), body, latin1("\nendobj\n")]);
    chunks.push(b);
    len += b.length;
  }
  let xref = "xref\n0 1\n0000000000 65535 f \n";
  for (const [n, off] of offsets.sort((a, b) => a[0] - b[0]))
    xref += `${n} 1\n${String(off).padStart(10, "0")} 00000 n \n`;
  xref += `trailer\n<< /Size ${newContent + 1} /Root ${ids.CATALOG} 0 R /Prev ${base.xrefAt} >>\nstartxref\n${len}\n%%EOF\n`;
  chunks.push(latin1(xref));
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------- a signed PDF (node:crypto only)
// DER, just enough for a self-signed X.509 v1 certificate and a detached CMS SignedData.
function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
};
const seq = (...p) => tlv(0x30, ...p);
const set = (...p) => tlv(0x31, ...[...p].sort(Buffer.compare));
/** A non-negative DER INTEGER: the shortest encoding (no redundant leading zeroes), sign byte if needed. */
const int = (buf) => {
  let at = 0;
  while (at < buf.length - 1 && buf[at] === 0) at++;
  const b = buf.subarray(at);
  return tlv(0x02, b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
};
const intN = (n) => int(Buffer.from([n]));
const nul = () => Buffer.from([0x05, 0x00]);
const octets = (b) => tlv(0x04, b);
const utf8 = (s) => tlv(0x0c, Buffer.from(s, "utf8"));
const utc = (s) => tlv(0x17, Buffer.from(s, "latin1"));
function oid(dotted) {
  const [a, b, ...rest] = dotted.split(".").map(Number);
  const out = [40 * a + b];
  for (const n of rest) {
    const chunk = [];
    let v = n;
    do {
      chunk.unshift(v & 0x7f);
      v = Math.floor(v / 128);
    } while (v > 0);
    for (let i = 0; i < chunk.length - 1; i++) chunk[i] |= 0x80;
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}
const OID = {
  sha256WithRSA: "1.2.840.113549.1.1.11",
  rsa: "1.2.840.113549.1.1.1",
  sha256: "2.16.840.1.101.3.4.2.1",
  data: "1.2.840.113549.1.7.1",
  signedData: "1.2.840.113549.1.7.2",
  contentType: "1.2.840.113549.1.9.3",
  messageDigest: "1.2.840.113549.1.9.4",
  cn: "2.5.4.3",
};

function makeSigner() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const name = seq(set(seq(oid(OID.cn), utf8("Artifact Hub probe (self-signed)"))));
  const serialBytes = randomBytes(8);
  serialBytes[0] |= 0x01; // never zero (RFC 5280 asks for a positive serial)
  const serial = int(serialBytes);
  const algo = seq(oid(OID.sha256WithRSA), nul());
  const tbs = seq(
    serial,
    algo,
    name,
    seq(utc("250101000000Z"), utc("351231235959Z")),
    name,
    publicKey.export({ type: "spki", format: "der" }),
  );
  const cert = seq(tbs, algo, tlv(0x03, Buffer.from([0]), rsaSign("sha256", tbs, privateKey)));
  /** A detached CMS SignedData over `content`. */
  return (content) => {
    const digest = createHash("sha256").update(content).digest();
    const attrs = [
      seq(oid(OID.contentType), set(oid(OID.data))),
      seq(oid(OID.messageDigest), set(octets(digest))),
    ];
    const signed = set(...attrs); // what is signed is the SET OF encoding
    const signerInfo = seq(
      intN(1),
      seq(name, serial),
      seq(oid(OID.sha256)),
      Buffer.concat([Buffer.from([0xa0]), signed.subarray(1)]), // [0] IMPLICIT
      seq(oid(OID.rsa), nul()),
      octets(rsaSign("sha256", signed, privateKey)),
    );
    const signedData = seq(
      intN(1),
      set(seq(oid(OID.sha256))),
      seq(oid(OID.data)),
      tlv(0xa0, cert),
      set(signerInfo),
    );
    return seq(oid(OID.signedData), tlv(0xa0, signedData));
  };
}

const SIG_HEX = 8192; // room for 4096 bytes of CMS
/** A PDF with one signature field, signed over its ByteRange with a self-signed certificate. */
function fixtureSigned() {
  let sigField = 0;
  const { objs, ids } = basePage(["PROBE: signed PDF", "Signed by a self-signed certificate."], {
    extraObjs: [
      [
        "SIG",
        () =>
          `<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 ********** ********** **********] /Contents <${"0".repeat(SIG_HEX)}> /M (D:20261126000000Z) /Name (Artifact Hub probe) >>`,
      ],
    ],
    annots: (ids, add) => {
      sigField = add(
        `<< /Type /Annot /Subtype /Widget /FT /Sig /T (probe_signature) /V ${ids.SIG} 0 R /Rect [0 0 0 0] /P ${ids.PAGE} 0 R /F 132 >>`,
      );
      return [sigField];
    },
    catalogExtra: () => ` /AcroForm << /Fields [${sigField} 0 R] /SigFlags 3 >>`,
  });
  const pdf = writePdf(objs, ids.CATALOG).bytes;
  const text = pdf.toString("latin1");
  const contentsAt = text.indexOf(`/Contents <${"0".repeat(SIG_HEX)}>`) + "/Contents ".length;
  const gapEnd = contentsAt + SIG_HEX + 2;
  const range = `0 ${contentsAt} ${gapEnd} ${pdf.length - gapEnd}`;
  const placeholder = "0 ********** ********** **********";
  const withRange = latin1(text.replace(placeholder, range.padEnd(placeholder.length, " ")));
  const signedPart = Buffer.concat([withRange.subarray(0, contentsAt), withRange.subarray(gapEnd)]);
  const cms = makeSigner()(signedPart);
  const hex = cms.toString("hex").padEnd(SIG_HEX, "0");
  if (hex.length > SIG_HEX) throw new Error("signature does not fit");
  latin1(`<${hex}>`).copy(withRange, contentsAt);
  return withRange;
}

// ---------------------------------------------------------------- Office files (stored zip)
function zip(files) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of files) {
    const data = Buffer.from(content, "utf8");
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(20, 4); // version needed
    h.writeUInt16LE(0, 6); // flags
    h.writeUInt16LE(0, 8); // stored
    h.writeUInt16LE(0, 10); // time
    h.writeUInt16LE(0x21, 12); // date: 1980-01-01
    h.writeUInt32LE(crc, 14);
    h.writeUInt32LE(data.length, 18);
    h.writeUInt32LE(data.length, 22);
    h.writeUInt16LE(nameBuf.length, 26);
    h.writeUInt16LE(0, 28);
    local.push(h, nameBuf, data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0, 8);
    c.writeUInt16LE(0, 10);
    c.writeUInt16LE(0, 12);
    c.writeUInt16LE(0x21, 14);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(data.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(nameBuf.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cd, end]);
}
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
function fixtureDocx() {
  return zip([
    [
      "[Content_Types].xml",
      `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    ],
    [
      "_rels/.rels",
      `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>`,
    ],
    [
      "word/document.xml",
      `${XML}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Artifact Hub probe: a minimal DOCX.</w:t></w:r></w:p></w:body></w:document>`,
    ],
  ]);
}
function fixtureXlsx() {
  return zip([
    [
      "[Content_Types].xml",
      `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
    ],
    [
      "_rels/.rels",
      `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ],
    [
      "xl/workbook.xml",
      `${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL}"><sheets><sheet name="Probe" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    ],
    [
      "xl/_rels/workbook.xml.rels",
      `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    ],
    [
      "xl/worksheets/sheet1.xml",
      `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>probe</t></is></c><c r="B1"><v>42</v></c></row></sheetData></worksheet>`,
    ],
  ]);
}

// ---------------------------------------------------------------- comparing
const sha = (b) => createHash("sha256").update(b).digest("hex").slice(0, 16);
function compareBytes(a, b) {
  if (a.equals(b)) return { identical: true, bytes: a.length, sha256: sha(a) };
  let at = 0;
  while (at < a.length && at < b.length && a[at] === b[at]) at++;
  const around = (x) =>
    scrub(x.subarray(Math.max(0, at - 40), at + 60).toString("latin1")).replace(/[^\x20-\x7e]/g, ".");
  return {
    identical: false,
    bytes: [a.length, b.length],
    sha256: [sha(a), sha(b)],
    firstDifferenceAt: at,
    around: [around(a), around(b)],
  };
}
/** What the export says about itself, read as text (counts only). */
function pdfMarkers(b) {
  const t = b.toString("latin1");
  const n = (re) => (t.match(re) ?? []).length;
  return {
    isPdf: t.startsWith("%PDF-"),
    bytes: b.length,
    eof: n(/%%EOF/g),
    annots: n(/\/Subtype\s*\/(Text|Square|FreeText|FileAttachment|Widget)\b/g),
    nm: n(/\/NM\s*\(/g),
    acroForm: t.includes("/AcroForm"),
    embeddedFiles: t.includes("/EmbeddedFiles"),
    attachmentTextPresent: t.includes(ATTACHMENT_TEXT.trim()),
    byteRange: n(/\/ByteRange/g),
    sigContents: n(/\/Type\s*\/Sig\b/g),
  };
}
const annotationSummary = (j) =>
  (j?.annotations ?? []).map((a) => ({
    type: a.type,
    pageIndex: a.pageIndex,
    name: a.name ?? null,
    id: a.id ?? null,
    bbox: Array.isArray(a.bbox) ? a.bbox.map((v) => Math.round(v)) : null,
  }));
const instantSummary = (j) => ({
  annotations: annotationSummary(j),
  formFieldValues: (j?.formFieldValues ?? []).map((f) => ({ name: f.name, value: f.value })),
  formFields: (j?.formFields ?? []).map((f) => f.name),
  attachments: j?.attachments ? Object.keys(j.attachments).length : 0,
});

/**
 * The fixture's marks matched across the two uploads by type, page and rounded bounds (distinct in
 * the fixture), then each pair's names compared. The hub compares marks by name and falls back to
 * the id when a name is absent, so a missing name is reported with whether the ids would match.
 */
function compareUploadNames(first, second) {
  const key = (a) => `${a.type}|${a.pageIndex}|${JSON.stringify(a.bbox)}`;
  const index = (l) => {
    const m = new Map();
    for (const a of l) m.set(key(a), [...(m.get(key(a)) ?? []), a]);
    return m;
  };
  const a = index(first);
  const b = index(second);
  const pairs = [];
  const unmatched = [];
  for (const [k, list] of a) {
    const other = b.get(k) ?? [];
    if (list.length !== 1 || other.length !== 1)
      unmatched.push({ mark: k, first: list.length, second: other.length });
    else
      pairs.push({
        mark: k,
        nameFirst: list[0].name,
        nameSecond: other[0].name,
        idsMatch: list[0].id === other[0].id,
      });
  }
  for (const [k, other] of b) if (!a.has(k)) unmatched.push({ mark: k, first: 0, second: other.length });
  const named = (n) => typeof n === "string" && n !== "";
  for (const p of pairs)
    p.result =
      !named(p.nameFirst) || !named(p.nameSecond)
        ? p.idsMatch
          ? "name missing; the hub's id fallback would match"
          : "name missing; the hub's id fallback would not match"
        : p.nameFirst === p.nameSecond
          ? "same name"
          : "different names";
  let verdict;
  if (first.length === 0 && second.length === 0)
    verdict = "inconclusive: neither upload's Instant JSON lists an annotation";
  else if (unmatched.length)
    verdict = `inconclusive: ${unmatched.length} mark(s) not matched by type, page and bounds`;
  else if (pairs.some((p) => p.result === "different names")) verdict = "different names on the two uploads";
  else if (pairs.some((p) => p.result.startsWith("name missing")))
    verdict = pairs.some((p) => p.result.endsWith("would not match"))
      ? "names missing, and the hub's id fallback would not match every mark"
      : "names missing, but the hub's id fallback would match every mark";
  else verdict = "same names on both uploads";
  return { pairs, unmatched, verdict };
}

const PROBE_NOTE = {
  format: "https://pspdfkit.com/instant-json/v1",
  annotations: [
    {
      v: 2,
      type: "pspdfkit/note",
      pageIndex: 0,
      bbox: [300, 40, 32, 32],
      opacity: 1,
      createdAt: "2026-11-26T00:00:00Z",
      updatedAt: "2026-11-26T00:00:00Z",
      name: "probe-note",
      creatorName: "artifact-hub probe",
      text: { format: "plain", value: "added by apply_instant_json" },
      icon: "comment",
      color: "#ffd83f",
    },
  ],
};

// ---------------------------------------------------------------- the run
const results = {
  label,
  dws: DWS === DWS_DEFAULT ? "live" : "local fake",
  startedAt: new Date().toISOString(),
  options: { office: OFFICE, buildMarkdown: BUILD_MARKDOWN },
  fixtures: {},
};
let docsBefore = null;

async function probeFixture(name, bytes, { secondUpload = false } = {}) {
  const r = { inputBytes: bytes.length, inputSha256: sha(bytes), input: pdfMarkers(bytes) };
  results.fixtures[name] = r;
  writeOut(`${name}.input.pdf`, bytes);
  const ids = [];
  try {
    const id = await upload(name, bytes, "application/pdf");
    ids.push(id);
    r.uploaded = true;
    r.instantJsonAfterUpload = instantSummary(await instantJson(id));
    const e1 = await exportPdf(id);
    const e2 = await exportPdf(id);
    writeOut(`${name}.export1.pdf`, e1);
    r.exportsBeforeApply = compareBytes(e1, e2);
    r.exportMarkers = pdfMarkers(e1);
    r.exportStartsWithInput = e1.subarray(0, bytes.length).equals(bytes);
    r.applyStatus = await applyInstantJson(id, PROBE_NOTE);
    const j = await instantJson(id);
    r.instantJsonAfterApply = instantSummary(j);
    r.probeNoteNamed = (j.annotations ?? []).some((a) => a.name === "probe-note");
    const e3 = await exportPdf(id);
    const e4 = await exportPdf(id);
    writeOut(`${name}.export-after-apply.pdf`, e3);
    r.exportsAfterApply = compareBytes(e3, e4);
    // The raw equality is kept; it says something about an edited document only when the note
    // is confirmed in the Instant JSON read after the apply.
    r.editedExport = r.probeNoteNamed
      ? r.exportsAfterApply.identical
        ? "identical: two exports of the edited document"
        : "different: two exports of the edited document"
      : "inconclusive: the note is not in the Instant JSON after apply_instant_json";
    r.exportAfterApplyMarkers = pdfMarkers(e3);
    r.exportAfterApplyStartsWithInput = e3.subarray(0, bytes.length).equals(bytes);
    if (secondUpload) {
      const id2 = await upload(`${name} (second upload)`, bytes, "application/pdf");
      ids.push(id2);
      const first = r.instantJsonAfterUpload.annotations;
      const second = annotationSummary(await instantJson(id2));
      r.secondUpload = {
        storedAtOnce: storedNow(),
        annotationsInFirst: first.length,
        annotationsInSecond: second.length,
        ...compareUploadNames(first, second),
      };
      log(`${name}: second upload:`, r.secondUpload.verdict);
    }
    log(
      `${name}: exports identical before apply: ${r.exportsBeforeApply.identical}; after apply: ${r.editedExport}`,
    );
  } catch (e) {
    r.error = scrub(String(e?.message ?? e)).slice(0, 300);
    log(`${name}: ${r.error}`);
    if (e instanceof Fatal || e instanceof Stopped) throw e;
  } finally {
    // Delete before the next fixture, so at most two of this run's documents are stored at once.
    r.deletes = [];
    for (const id of ids)
      r.deletes.push((await remove(id).catch((e) => ({ status: `error ${e.name}` }))).status);
    // A failed delete is retried before the next fixture; if it still fails, no more uploads.
    const left = ids.filter((id) => !uploaded.get(id)?.deleted);
    if (left.length) {
      r.deleteRetries = [];
      for (const id of left)
        r.deleteRetries.push((await remove(id).catch((e) => ({ status: `error ${e.name}` }))).status);
      const still = ids.filter((id) => !uploaded.get(id)?.deleted).length;
      if (still) {
        uploadsBlocked = `${still} document(s) of ${name} could not be deleted`;
        log(`${name}: ${uploadsBlocked}; no more uploads, the final cleanup tries again`);
      }
    }
  }
}

async function probeOffice(name, bytes, mediaType) {
  const r = { inputBytes: bytes.length, mediaType };
  results.office[name] = r;
  writeOut(`${name}.input.${name}`, bytes);
  let id = null;
  try {
    try {
      id = await upload(name, bytes, mediaType);
    } catch (e) {
      if (e.status !== 415) throw e;
      r.refusedMediaType = 415;
      r.mediaType = "application/octet-stream";
      id = await upload(name, bytes, "application/octet-stream");
    }
    r.accepted = true;
    r.documentInfo = await documentInfo(id);
    const pdf = await exportPdf(id, { requirePdf: false });
    r.exportIsPdf = pdf.subarray(0, 5).toString("latin1") === "%PDF-";
    r.exportBytes = pdf.length;
    if (r.exportIsPdf) writeOut(`${name}.export.pdf`, pdf);
  } catch (e) {
    r.accepted = id !== null;
    r.error = scrub(String(e?.message ?? e)).slice(0, 300);
    if (e instanceof Fatal && e.status !== 403) throw e;
    if (e instanceof Stopped) throw e;
  } finally {
    if (id) r.delete = (await remove(id).catch((e) => ({ status: `error ${e.name}` }))).status;
  }
  log(`${name}:`, {
    accepted: r.accepted,
    documentInfo: r.documentInfo,
    exportIsPdf: r.exportIsPdf,
    error: r.error,
  });
}

async function probeBuildMarkdown() {
  step();
  tally.builds++;
  const form = new FormData();
  form.append(
    "instructions",
    new Blob([JSON.stringify({ parts: [{ file: "document" }], output: { type: "markdown" } })], {
      type: "application/json",
    }),
  );
  form.append("document", new Blob([fixtureForm()], { type: "application/pdf" }), "probe.pdf");
  const r = await dws("POST", "/viewer/build", { body: form });
  results.buildMarkdown = {
    status: r.status,
    contentType: r.contentType,
    bytes: r.bytes.length,
    // Scrubbed whole before it is cut, so a credential split at character 200 is still caught.
    first200: scrub(r.bytes.toString("utf8")).slice(0, 200),
  };
  log("build markdown:", results.buildMarkdown);
}

async function main() {
  key = readKey(envFile);
  const before = await listDocuments();
  docsBefore = before;
  results.docsBefore = before.count;
  log(`stored DWS documents before: ${before.count}`);
  if (COUNT_ONLY) return;
  if (before.count > MAX_DOCUMENTS_BEFORE)
    throw new Fatal(`refusing to run: ${before.count} stored documents (more than ${MAX_DOCUMENTS_BEFORE})`);

  await probeFixture("annotated-no-nm", fixtureAnnotated(), { secondUpload: true });
  await probeFixture("acroform", fixtureForm());
  await probeFixture("embedded-file", fixtureEmbedded());
  await probeFixture("incremental-update", fixtureIncremental());
  let signed = null;
  try {
    signed = fixtureSigned();
  } catch (e) {
    results.fixtures.signed = { skipped: `could not build the signed fixture: ${String(e?.message ?? e)}` };
    log("signed: skipped,", results.fixtures.signed.skipped);
  }
  if (signed) await probeFixture("signed", signed);

  if (OFFICE) {
    results.office = {};
    await probeOffice(
      "docx",
      fixtureDocx(),
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    await probeOffice(
      "xlsx",
      fixtureXlsx(),
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
  } else results.office = "not run (--office not given)";
  if (BUILD_MARKDOWN) await probeBuildMarkdown();
  else results.buildMarkdown = "not run (--build-markdown not given)";
}

let cleaning = null;
async function cleanup() {
  if (cleaning) return cleaning;
  cleaning = (async () => {
    for (const [id, d] of uploaded) {
      if (d.deleted) continue;
      const r = await remove(id).catch((e) => ({ status: `error ${e.name}` }));
      log(`cleanup: deleted a document of ${d.fixture} left stored: ${r.status}`);
    }
    if (key && !COUNT_ONLY) {
      const after = await listDocuments().catch((e) => ({ count: `error ${e.message}`, ids: [] }));
      results.docsAfter = after.count;
      // Documents that are new since the start and not this run's: another user of the key, or
      // an upload whose answer never arrived. Reported, never deleted.
      results.unknownNewDocuments = docsBefore
        ? after.ids.filter((id) => !docsBefore.ids.includes(id) && !uploaded.has(id)).length
        : null;
    }
  })();
  return cleaning;
}

let exitCode = 0;
try {
  await main();
} catch (e) {
  exitCode = e instanceof Stopped ? 130 : 1;
  results.error = scrub(String(e?.message ?? e)).slice(0, 500);
  log(`${e instanceof Stopped ? "STOPPED" : "ERROR"}: ${results.error}`);
} finally {
  await cleanup();
  // A signal that arrived during the last request, after which no step() ran, still counts.
  if (stopSignal && exitCode === 0) {
    exitCode = 130;
    results.error = `stopped by ${stopSignal} (during the last request)`;
    log(`STOPPED: ${results.error}`);
  }
  results.leftStored = [...uploaded.values()].filter((d) => !d.deleted).length;
  results.unresolvedUploads = unresolvedUploads;
  if (unresolvedUploads.length) {
    log(
      `UNRESOLVED: ${unresolvedUploads.length} upload(s) may have stored a document this run cannot delete`,
    );
    exitCode = exitCode || 1;
  }
  results.withheldArtifacts = withheld;
  results.tally = {
    ...tally,
    peakStoredByThisRun: peakStored,
    documentsBefore: results.docsBefore ?? null,
    documentsAfter: results.docsAfter ?? null,
  };
  results.finishedAt = new Date().toISOString();
  if (!COUNT_ONLY) {
    writeOut("results.json", JSON.stringify(results, null, 2));
    log(
      `tally: uploads ${tally.uploads}, deletes ${tally.deletes}, sessions ${tally.sessions}, exports ${tally.exports}, Instant JSON reads ${tally.instantJsonReads}, applies ${tally.applies}, builds ${tally.builds}; at most ${peakStored} stored at once; stored documents before ${results.docsBefore ?? "?"}, after ${results.docsAfter ?? "?"}; left stored by this run: ${results.leftStored}`,
    );
    if (results.leftStored > 0) exitCode = exitCode || 1;
  }
  let flagged = 0;
  for (const f of readdirSync(outDir)) {
    const p = join(outDir, f);
    if (statSync(p).isFile() && containsSecret(readFileSync(p, "latin1"))) flagged++;
  }
  log(`secret scan of the run's files: ${flagged === 0 ? "clean" : `${flagged} FLAGGED`}`);
  if (withheld.length) log(`withheld (not written, held the key or a JWT): ${withheld.join(", ")}`);
  if (flagged || withheld.length) exitCode = 2;
  process.exit(exitCode);
}
