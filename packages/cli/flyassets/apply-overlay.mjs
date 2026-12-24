// Build-time only. The base image already contains Node and the original sources.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";

const { base, files } = JSON.parse(readFileSync(new URL("./overlay.json", import.meta.url), "utf8"));
const digest = (data) => createHash("sha256").update(data).digest("hex");
// The public image exposes the short SHA to the app and the full revision via OCI.
assert.match(base, /^[a-f0-9]{40}$/);
assert.equal(process.env.GIT_SHA, base.slice(0, 7), "Unexpected Hub base revision");
assert.deepEqual(readdirSync("src").sort(), Object.keys(files).sort(), "Unexpected Hub file list");
for (const [name, { before, after, edits }] of Object.entries(files)) {
  const path = `src/${name}`;
  const input = readFileSync(path);
  assert.equal(digest(input), before, `Unexpected base: ${name}`);
  if (!edits.length) {
    assert.equal(before, after);
    continue;
  }
  assert.match(name, /^[a-z0-9-]+\.ts$/);
  const lines = input.toString("utf8").split("\n");
  const result = [];
  let cursor = 0;
  for (const { line, remove, add } of edits) {
    const index = line - 1;
    assert.ok(Number.isSafeInteger(index) && index >= cursor && index <= lines.length);
    assert.deepEqual(lines.slice(index, index + remove.length), remove);
    result.push(...lines.slice(cursor, index), ...add);
    cursor = index + remove.length;
  }
  const output = result.concat(lines.slice(cursor)).join("\n");
  assert.equal(digest(output), after, `Unexpected output: ${name}`);
  writeFileSync(path, output);
}
