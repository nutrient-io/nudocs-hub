import assert from "node:assert/strict";
import test from "node:test";
import renderer from "./worker.mjs";
import legacy from "./frames.json" with { type: "json" };
import current from "./frames-v2.json" with { type: "json" };

const appKey = "a1b2c3d4".repeat(3);
const item = "7" + "0".repeat(25);
const providers = [
  ["Fly", "z", "y", "fly.dev"],
  ["Vercel", "v", "u", "vercel.app"],
  ["Workers", "wa--b", "xa--b", "a--b.workers.dev"],
  ["Workers (63-character label)", "wteam-lab-01", "xteam-lab-01", "team-lab-01.workers.dev"],
];

for (const [name, v1, v2, domain] of providers) {
  for (const [prefix, frames, other] of [[v1, legacy, v2], [v2, current, v1]]) {
    const label = prefix + appKey + "i";
    const parent = "https://nhub-" + appKey + "." + domain;
    const origin = "https://" + label + item + ".avelyn.app";
    const proof = { origin: parent, renderer: label, protocol: 1 };
    test(name + " " + prefix + " binds the exact origin, body, headers and generation", async () => {
      let calls = 0;
      const lookup = async (url, init) => {
        calls++;
        assert.equal(url, parent + "/.well-known/nhub-renderer");
        assert.equal(init.redirect, "manual");
        assert.equal(init.credentials, "omit");
        assert.equal(init.cache, "no-store");
        assert.deepEqual([...new Headers(init.headers)], []);
        return Response.json(proof);
      };
      for (const [path, doc] of Object.entries(frames.docs)) {
        const headers = new Headers(doc.headers);
        headers.set("content-security-policy", doc.headers["content-security-policy"].replaceAll(frames.appOrigin, parent));
        headers.set("x-robots-tag", "noindex");
        for (const method of ["GET", "HEAD"]) {
          const req = new Request(origin + path, { method, headers: { Origin: "https://unrelated.example" } });
          const res = await renderer.fetch(req, {}, null, lookup);
          assert.equal(res.status, 200);
          assert.deepEqual([...res.headers], [...headers]);
          assert.equal(await res.text(), method === "HEAD" ? "" : doc.body.replaceAll(frames.appOrigin, parent));
        }
      }
      assert.equal(calls, name === "Fly" ? 0 : 4);
      if (name === "Fly") return;
      for (const mismatch of [
        { ...proof, origin: parent + ".invalid" },
        { ...proof, renderer: other + appKey + "i" },
        { ...proof, protocol: 2 },
      ]) {
        const res = await renderer.fetch(new Request(origin + "/__shim/static"), {}, null, async () => Response.json(mismatch));
        assert.equal(res.status, 404);
      }
    });
  }
}

test("v2 refuses invalid provider labels and request credentials before lookup", async () => {
  let calls = 0;
  const fetchLocal = (host, init) => renderer.fetch(new Request(
    "https://" + host + appKey + "i" + item + ".avelyn.app/__shim/static", init,
  ), {}, null, () => { calls++; throw new Error("unexpected lookup"); });
  for (const invalid of ["x", "x-abc", "xa-", "xa.b", "x" + "a".repeat(12), "ya", "ua", "q"]) {
    assert.equal((await fetchLocal(invalid)).status, 404);
  }
  for (const prefix of ["y", "u", "xteam"]) {
    for (const key of ["authorization", "cookie"]) {
      assert.equal((await fetchLocal(prefix, { headers: { [key]: "fixture" } })).status, 403);
    }
    assert.equal((await fetchLocal(prefix, { method: "POST" })).status, 405);
  }
  assert.equal(calls, 0);
});
