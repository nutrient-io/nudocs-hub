// Inspect the files as data. Never import or evaluate submitted HTML or instructions.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const community = fileURLToPath(new URL("../examples/community/", import.meta.url));
const reserved = new Set([
  "approval",
  "architecture",
  "board",
  "brief",
  "extraction",
  "forecast",
  "marketing",
  "onboarding",
  "project",
  "review",
  "roadmap",
  "sales",
]);
const slug = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const files = ["manifest.json", "listing.json", "template.html", "preview.png"];
const decoder = new TextDecoder("utf-8", { fatal: true });

function fields(value, path, required) {
  assert(value && typeof value === "object" && !Array.isArray(value), path + " must be an object");
  for (const key of required) assert(Object.hasOwn(value, key), path + " requires " + key);
  for (const key of Object.keys(value)) assert(required.includes(key), path + " has unexpected field " + key);
}

function text(value, field, limit = 2000) {
  assert(
    typeof value === "string" && value.trim() && value.length <= limit && !/[\p{Cc}<>]/u.test(value),
    field + " must be one line of plain text up to " + limit + " characters",
  );
}

function listingDetails(listing) {
  fields(listing, "listing.json", ["displayName", "bio", "portfolio", "releaseNotes", "question", "tryIt"]);
  text(listing.displayName, "displayName", 64);
  assert.match(listing.displayName, /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .'&-]{0,63}$/u, "Use a public creator name");
  for (const key of ["releaseNotes", "question", "tryIt"]) text(listing[key], key);
  if (listing.bio !== "") text(listing.bio, "bio");
  if (listing.portfolio !== "") {
    const link = listing.portfolio;
    text(link, "portfolio");
    const url = URL.parse(link);
    assert(
      url?.protocol === "https:" && !url.username && !url.password && !/[?#]/.test(link),
      "portfolio must be blank or a public HTTPS link without credentials, query or fragment",
    );
  }
}

function rightsDetails(rights) {
  fields(rights, "rights", ["license", "assets", "fonts", "derivedFrom"]);
  assert.equal(rights.license, "Apache-2.0", "Use the Apache-2.0 license for this free gallery");
  for (const key of ["assets", "fonts", "derivedFrom"]) {
    assert(Array.isArray(rights[key]), "List third-party rights for " + key);
    for (const item of rights[key]) {
      fields(item, key, ["name", "license"]);
      text(item.name, key + ".name");
      assert(["Apache-2.0", "CC0-1.0"].includes(item.license), key + " license requires review");
    }
  }
}

function checkHtml(bytes) {
  const html = decoder.decode(bytes);
  assert(
    /<!doctype html>/i.test(html) && /<style>/i.test(html),
    "Use a complete HTML document with inline CSS",
  );
  assert(
    html.match(/<script\b/gi)?.length === 1 && /<script>[\s\S]*?<\/script>/i.test(html),
    "Include exactly one plain inline script",
  );
  // Catch common mistakes early. Passing this lint is never permission to run a submission.
  // Inspect the original text. Comments must never remove neighboring tags
  // from the check. Comparisons inside the one script are not HTML tags.
  const script = /<script>[\s\S]*?<\/script>/i.exec(html);
  const before = html.slice(0, script.index);
  assert(before.lastIndexOf("<!--") <= before.lastIndexOf("-->"), "Use an active inline script");
  const after = html.slice(script.index + script[0].length);
  const handler = /<[a-z][^<>]*\son[a-z]+\s*=/i;
  assert(!handler.test(before) && !handler.test(after), "Use addEventListener instead of inline event handlers");
  const dependencies = [
    /<meta\b[^>]*http-equiv|javascript:/i,
    /\b(?:localStorage|sessionStorage|indexedDB|postMessage|RTCPeerConnection|SharedWorker|BroadcastChannel|eval)\b/,
    /\b(?:parent|top|opener|location|cookie)\s*(?:\.[\w$]|\[|=(?!=))|\bwindow\s*\.\s*open\s*\(/,
    /<(?:iframe|object|embed|base|link|form|frame|applet)\b/i,
    /\b(?:src|srcset|poster|action|href)\s*=\s*(?!["']#[\w-]+["'])/i,
    /@import\b|url\(\s*(?!#[\w-]+\))/i,
    /\b(?:fetch|import|XMLHttpRequest|WebSocket|EventSource|sendBeacon|Worker)\s*\(|\bimport\s*["'{*]|\b(?:import|export)\b[^;<>]*\bfrom\s*["']/i,
  ];
  assert(!dependencies.some((pattern) => pattern.test(html)), "Remove the external dependency or capability");
}

function checkManifest(m, bytes) {
  assert(!bytes.includes(13), "Use LF line endings in template.html before calculating the digests");
  fields(m, "manifest.json", [
    "schemaVersion",
    "templateId",
    "creatorId",
    "slug",
    "version",
    "title",
    "goal",
    "exampleBrief",
    "customization",
    "capabilities",
    "supportedAgents",
    "preview",
    "payload",
    "rights",
  ]);
  assert.equal(m.schemaVersion, 1, "Unsupported schemaVersion");
  assert.match(m.creatorId, slug, "Invalid creatorId");
  assert.notEqual(m.creatorId, "nutrient", "Use your own creatorId");
  assert.equal(m.templateId, m.creatorId + "/" + m.slug, "Use creatorId/slug as templateId");
  assert.match(m.version, /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/, "Use major.minor.patch as version");
  text(m.title, "title", 100);
  assert.match(m.title, /^[\p{L}\p{N}][\p{L}\p{N}\p{M} .,'&():-]{0,99}$/u, "Use a plain template title");
  for (const key of ["goal", "exampleBrief", "customization"]) text(m[key], key);
  assert.deepEqual(m.capabilities, [], "Gallery v1 accepts no extra capabilities");
  assert.deepEqual(m.supportedAgents, ["local-cli"], "supportedAgents must be the local-cli interface");
  rightsDetails(m.rights);
  const digest = createHash("sha256").update(bytes).digest("hex");
  for (const [key, path] of [
    ["preview", "/template-previews/" + m.slug + "/"],
    ["payload", "/templates/" + m.slug + "/original.txt"],
  ]) {
    fields(m[key], key, ["path", "sha256"]);
    assert.equal(m[key].path, path, "Unexpected " + key + ".path");
    assert.equal(
      m[key].sha256,
      digest,
      "Set " + key + ".sha256 to " + digest + " after reviewing template.html",
    );
  }
  checkHtml(bytes);
}

function checkDirectory(directory, name, seen) {
  const folder = join(directory, name);
  assert(lstatSync(folder).isDirectory(), "Expected a template directory");
  const names = readdirSync(folder);
  for (const file of names) assert(files.includes(file), "Remove unexpected file " + file);
  for (const file of files) {
    assert(names.includes(file), "Missing " + file);
    const info = lstatSync(join(folder, file));
    const limit = file.endsWith(".json") ? 65536 : 2097152;
    assert(info.isFile() && info.size <= limit, file + " must be a regular file up to " + limit + " bytes");
  }
  const read = (file) => readFileSync(join(folder, file));
  const m = JSON.parse(decoder.decode(read("manifest.json")));
  assert.match(m?.slug, slug, "Missing or invalid slug");
  assert(!reserved.has(m.slug), "Reserved gallery slug " + m.slug);
  assert(!seen.has(m.slug), "Duplicate slug " + m.slug);
  seen.add(m.slug);
  assert.equal(m.slug, name, "Directory name must equal slug");
  checkManifest(m, read("template.html"));
  listingDetails(JSON.parse(decoder.decode(read("listing.json"))));
  const png = read("preview.png");
  assert(
    png.length >= 45 &&
      png.subarray(0, 16).equals(Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")) &&
      [16, 20].every((offset) => png.readUInt32BE(offset) > 0 && png.readUInt32BE(offset) <= 4096) &&
      png.subarray(-12).equals(Buffer.from("0000000049454e44ae426082", "hex")),
    "preview.png must be a PNG screenshot up to 4096 pixels per side",
  );
  for (let offset = 8; offset < png.length; ) {
    assert(offset + 12 <= png.length, "Incomplete preview.png chunk");
    const size = png.readUInt32BE(offset);
    const type = png.toString("latin1", offset + 4, offset + 8);
    assert(!["eXIf", "tEXt", "zTXt", "iTXt"].includes(type), "Remove metadata from preview.png");
    offset += size + 12;
    assert(offset <= png.length && (type !== "IEND" || offset === png.length), "Invalid preview.png chunk");
  }
}

export function checkCatalog(directory = community, requested) {
  assert(lstatSync(directory).isDirectory(), "Missing community directory");
  const seen = new Set();
  for (const name of readdirSync(directory).sort()) {
    try {
      checkDirectory(directory, name, seen);
    } catch (error) {
      throw new Error(name + " — " + error.message);
    }
  }
  assert(seen.size > 0, "No community templates found");
  if (requested !== undefined) assert(seen.has(requested), "Missing template " + requested);
  return [...seen];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    assert(process.argv.length <= 3, "Usage: node scripts/check-community-templates.mjs [slug]");
    console.log("Static checks passed for", checkCatalog(community, process.argv[2]).join(", "));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
