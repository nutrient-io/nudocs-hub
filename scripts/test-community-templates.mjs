import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkCatalog } from "./check-community-templates.mjs";

const root = new URL("../examples/community/", import.meta.url);
const example = new URL("decision-check/", root);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "community-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "decision-check");
  cpSync(example, path, { recursive: true });
  return {
    dir,
    path,
    check: () => checkCatalog(dir),
    write: (name, value) => writeFileSync(join(path, name), value),
    json(name, change) {
      const data = JSON.parse(readFileSync(new URL(name, example), "utf8"));
      change(data);
      this.write(name, JSON.stringify(data));
    },
  };
}

test("read the example as data and check that the requested slug exists", () => {
  assert(checkCatalog(fileURLToPath(root), "decision-check").includes("decision-check"));
  assert.throws(() => checkCatalog(fileURLToPath(root), "missing-template"), /missing-template/);
});

test("report duplicate and reserved slugs before publishing", (t) => {
  const f = fixture(t);
  cpSync(f.path, join(f.dir, "second"), { recursive: true });
  assert.throws(f.check, /duplicate slug/i);
  rmSync(join(f.dir, "second"), { recursive: true });
  f.json("manifest.json", (m) => {
    m.slug = "forecast";
  });
  assert.throws(f.check, /reserved/i);
});

test("reject missing files, invalid previews and unexpected attachments", (t) => {
  const f = fixture(t);
  f.write("extra.txt", "extra");
  assert.throws(f.check, /extra.txt/);
  rmSync(join(f.path, "extra.txt"));
  f.write("preview.png", "wrong type");
  assert.throws(f.check, /preview.png/);
  const png = readFileSync(new URL("preview.png", example));
  for (const type of ["eXIf", "tEXt", "zTXt", "iTXt"]) {
    const metadata = Buffer.concat([Buffer.alloc(4), Buffer.from(type), Buffer.alloc(4)]);
    f.write("preview.png", Buffer.concat([png.subarray(0, 33), metadata, png.subarray(33)]));
    assert.throws(f.check, /metadata/);
  }
  rmSync(join(f.path, "preview.png"));
  assert.throws(f.check, /preview.png/);
});

test("require the public metadata and explicit rights", (t) => {
  const f = fixture(t);
  for (const [key, replacement, error] of [
    ["slug", undefined, /slug/],
    ["schemaVersion", 2, /schemaVersion/],
    ["creatorId", "different-author", /templateId/],
    ["version", "latest", /version/],
    ["title", "", /title/],
    ["permissions", ["files"], /permissions/],
    ["capabilities", ["state"], /capabilities/],
    ["supportedAgents", ["unverified"], /supportedAgents/],
    ["rights", undefined, /rights/],
    ["rights", { license: "unknown", assets: [], fonts: [], derivedFrom: [] }, /license/],
    ["preview", { path: "/unrelated/" }, /preview/],
  ]) {
    f.json("manifest.json", (m) => {
      m[key] = replacement;
    });
    assert.throws(f.check, error);
  }
  f.json("manifest.json", (m) => {
    m.rights.fonts.push({ name: "unlicensed" });
  });
  assert.throws(f.check, /license/);
});

test("reject private fields and invalid listing metadata", (t) => {
  const f = fixture(t);
  for (const [key, replacement] of [
    ["privateNotes", "extra"],
    ["question", ""],
    ["bio", 52],
    ["portfolio", "http://example.org/"],
    ["portfolio", "https://example.org/?private=yes"],
  ]) {
    f.json("listing.json", (listing) => {
      listing[key] = replacement;
    });
    assert.throws(f.check, new RegExp(key));
  }
});

test("accept ordinary prose and variables alongside a same-page link", (t) => {
  const f = fixture(t);
  const source = readFileSync(new URL("template.html", example), "utf8")
    .replace("<main>", '<main><p>Choose a location. Location (city)</p><a href="#guests">Skip to guests</a>')
    .replace("<script>", "<script>const rows=[]; for(let i=0;i<rows.length;i++){ let once = false; }");
  assert(source.includes("Choose a location."));
  f.write("template.html", source);
  f.json("manifest.json", (m) => {
    m.preview.sha256 = m.payload.sha256 = createHash("sha256").update(source).digest("hex");
  });
  f.check();
});

test("check both digests and flag unsupported references without running the file", (t) => {
  const f = fixture(t);
  const source = readFileSync(new URL("template.html", example), "utf8");
  f.write("template.html", source.replaceAll("\n", "\r\n"));
  assert.throws(f.check, /LF/);
  f.write("template.html", source + "\n");
  assert.throws(f.check, /sha256/);
  f.json("manifest.json", (m) => {
    m.preview.sha256 = createHash("sha256")
      .update(source + "\n")
      .digest("hex");
  });
  assert.throws(f.check, /payload.sha256/);
  for (const extra of [
    '<img src="external.png">',
    '<script src="external.js"></script>',
    "<script></script>",
    '<meta http-equiv="refresh" content="0">',
    "window.open(",
    "location.assign(",
    "localStorage",
    "parent.document",
    "fetch(",
    "new RTCPeerConnection()",
    "new SharedWorker()",
    "new BroadcastChannel()",
    'eval("1")',
    '<button onclick="update()">Refresh</button>',
    '<a href="javascript:void(0)">Action</a>',
    "<frame>",
    "<applet>",
    'import "./module.js";',
  ]) {
    f.write("template.html", source + extra);
    f.json("manifest.json", (m) => {
      const digest = createHash("sha256")
        .update(source + extra)
        .digest("hex");
      m.preview.sha256 = digest;
      m.payload.sha256 = digest;
    });
    assert.throws(f.check, /dependency|script|event handler/);
  }
});

test("commented script markers cannot mask a real event attribute", (t) => {
  const f = fixture(t);
  const html = readFileSync(new URL("template.html", example), "utf8").replace(
    /<script>[\s\S]*?<\/script>/,
    '<!-- <script> --><button onclick="update()">Refresh</button><!-- </script> -->',
  );
  f.write("template.html", html);
  f.json("manifest.json", (m) => {
    m.preview.sha256 = m.payload.sha256 = createHash("sha256").update(html).digest("hex");
  });
  assert.throws(f.check, /script|event handler/);
});
