import test from "node:test";
import assert from "node:assert/strict";
import renderer from "./worker.mjs";
import frames from "./frames.json" with {type:"json"};
const key="a".repeat(24), id="wa--b"+key+"i", app="https://nhub-"+key+".a--b.workers.dev";
const host="https://"+id+"0".repeat(26)+".avelyn.app";
const proof={origin:app,renderer:id,protocol:1};
test("Only the exact production host can enable a Workers frame, without forwarding visitor data",async()=>{
 let calls=0;
 const check=async (address,opts)=>{
   calls++;
   assert.equal(address,app+"/.well-known/nhub-renderer");
   assert.equal(opts.redirect,"manual");
   assert.equal(opts.credentials,"omit");
   for(const k of ["authorization","cookie","origin","referer"])assert.equal(new Headers(opts.headers).has(k),false);
   return Response.json(proof);
 };
 for(const [path,doc] of Object.entries(frames.docs)){
   const r=await renderer.fetch(new Request(host+path,{headers:{Origin:"https://wrong.example.org"}}),{},null,check);
   assert.equal(r.status,200);
   assert.equal(r.headers.get("set-cookie"),null);
   assert.equal(await r.text(),doc.body.replaceAll(frames.appOrigin,app));
   assert.equal(r.headers.get("content-security-policy"),doc.headers["content-security-policy"].replaceAll(frames.appOrigin,app));
 }
 assert.equal(calls,2);
 const url=host+"/__shim/interactive";
 for(const invalid of [{...proof,origin:app+".evil.test"},{...proof,renderer:"z"+key+"i"},{...proof,protocol:2},null]){
   assert.equal((await renderer.fetch(new Request(url),{},null,async()=>Response.json(invalid))).status,404);
 }
 for(const headers of [{Cookie:"fixture"},{Authorization:"fixture"}]){
   assert.equal((await renderer.fetch(new Request(url,{headers}),{},null,check)).status,403);
 }
 assert.equal((await renderer.fetch(new Request(url+"?x=1"),{},null,check)).status,404);
 assert.equal((await renderer.fetch(new Request(url),{},null,async()=>Response.redirect("https://other.example.org",302))).status,404);
 assert.equal((await renderer.fetch(new Request(url),{},null,async()=>{throw Error("offline")})).status,404);
 assert.equal(calls,2);
});

test("reject invalid Workers namespaces before lookup",async()=>{
 let calls=0;
 for (const slug of ["","a-","-a","a.b","a".repeat(12)]){
   const req=new Request(host.replace("wa--b","w"+slug)+"/__shim/interactive");
   assert.equal((await renderer.fetch(req,{},null,async()=>{calls++})).status,404);
 }
 assert.equal(calls,0);
});
