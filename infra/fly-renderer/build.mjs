// Build only the current sandbox pin. Never overwrite the v1 renderer needed
// by older installations. scripts/test_renderer_frames.py verifies both.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const manifest=fileURLToPath(new URL("../../packages/sandbox/package.json",import.meta.url));
const pkg=createRequire(manifest);
const {createContentHandler}=pkg("tsx/cjs/api").require("./src/index.ts",manifest);
const appOrigin="https://nhub-placeholder.fly.dev";
const handler=createContentHandler({appOrigin,contentOriginTemplate:"https://{label}.avelyn.app"});
const docs={};
for(const name of ["interactive","static"]){
  const path="/__shim/"+name;
  const r=await handler(new Request("https://itest.avelyn.app"+path));
  assert.equal(r.status,200);
  assert(!r.headers.get("set-cookie"));
  const body=await r.text();
  assert.equal(body.match(/\sdata-app-origin="([^"]+)"/)?.[1],appOrigin);
  const directives=r.headers.get("content-security-policy").split(";").map(s=>s.trim().split(/\s+/));
  assert.deepEqual(directives.filter(([name])=>name==="frame-ancestors"),[["frame-ancestors",appOrigin]]);
  docs[path]={body,headers:{...Object.fromEntries(r.headers),"cache-control":"no-store, no-transform"}};
}
writeFileSync(new URL("./frames-v2.json",import.meta.url),JSON.stringify({appOrigin,docs},null,2)+"\n");
