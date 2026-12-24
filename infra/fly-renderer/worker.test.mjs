import {strict as assert} from "node:assert";
import test from "node:test";
import renderer from "./worker.mjs";
import frames from "./frames.json" with {type:"json"};
const base="https://z"+"a".repeat(24)+"i"+"0".repeat(26)+".avelyn.app";
const target=base+"/__shim/interactive";
test("only the fixed, cookie-free frame for its parent",async()=>{
 for(const key of ["a","b"])for (const path of Object.keys(frames.docs)){
 const app="https://nhub-"+key.repeat(24)+".fly.dev";
 const res=renderer.fetch(new Request(base.replace("a".repeat(24),key.repeat(24))+path,{headers:{Origin:"https://other.example"}}));
 assert.equal(res.status,200);
 assert.equal(res.headers.get("set-cookie"),null);
 assert.equal(res.headers.get("content-security-policy"),frames.docs[path].headers["content-security-policy"].replaceAll(frames.appOrigin,app));
 assert.equal(await res.text(),frames.docs[path].body.replaceAll(frames.appOrigin,app));
 }
});
test("deny invalid hosts, state, and routes",()=>{
 for (const url of [target.replace("https","http"),target.replace(".avelyn.",".other."),target.replace("z","b.z"),target.replace("i0","i9"),target.replace("za","z"),base+"/api/me",target+"?x=1",base+"/__shim/other"]){
  assert.equal(renderer.fetch(new Request(url)).status,404);
 }
 for(const k of ["Cookie","Authorization"])assert.equal(renderer.fetch(new Request(target,{headers:{[k]:"fixture"}})).status,403);
 assert.equal(renderer.fetch(new Request(target,{method:"POST"})).status,405);
});
