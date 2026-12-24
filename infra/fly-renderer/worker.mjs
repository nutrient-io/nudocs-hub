import v1 from "./frames.json" with {type:"json"};
import v2 from "./frames-v2.json" with {type:"json"};

// Fly remains synchronous. Only the fixed provider metadata URL is fetched.
// No user headers, document IDs, request bodies or redirects go upstream.
async function verified(parent,prefix,lookup,reply,deny){
  try{
    const r=await lookup(parent+"/.well-known/nhub-renderer",{redirect:"manual",credentials:"omit",cache:"no-store",signal:AbortSignal.timeout(5000)});
    if(r.status!==200||!r.headers.get("content-type")?.startsWith("application/json")||r.headers.has("set-cookie"))return deny();
    const reader=r.body.getReader();
    let text="";
    const decoder=new TextDecoder("utf-8",{fatal:true});
    for(;;){
      const {value,done}=await reader.read();
      if(done)break;
      if(value.byteLength>1024||text.length+value.byteLength>1024){await reader.cancel();return deny();}
      text+=decoder.decode(value,{stream:true});
    }
    const proof=JSON.parse(text+decoder.decode());
    if(proof?.origin!==parent||proof.renderer!==prefix||proof.protocol!==1)return deny();
    return reply();
  }catch{return deny();}
}
export default {
 fetch(request,_env,_ctx,lookup=globalThis.fetch){
   const u=new URL(request.url);
   const deny=(status=404)=>new Response(null,{status,headers:{"cache-control":"no-store"}});
   // Version only the provider byte. Workers still has room for a subdomain
   // of up to 11 characters within the 63-character DNS label.
   const m=/^([zvyu]|[wx][a-z0-9](?:[a-z0-9-]{0,9}[a-z0-9])?)([0-9a-f]{24})i[0-7][0-9a-hjkmnp-tv-z]{25}\.avelyn\.app$/.exec(u.hostname);
   if(!m || u.protocol!=="https:" || u.port || u.search)return deny();
   const provider=m[1][0];
   const frames="yux".includes(provider)?v2:v1;
   const fly=provider==="z"||provider==="y";
   const vercel=provider==="v"||provider==="u";
   if(!Object.hasOwn(frames.docs,u.pathname))return deny();
   if(request.method!=="GET" && request.method!=="HEAD")return deny(405);
   if(request.headers.has("cookie") || request.headers.has("authorization"))return deny(403);
   const parent="https://nhub-"+m[2]+(fly?".fly.dev":vercel?".vercel.app":"."+m[1].slice(1)+".workers.dev");
   const reply=()=>{
   const doc=frames.docs[u.pathname];
   const headers=new Headers(doc.headers);
   headers.set("content-security-policy",headers.get("content-security-policy").replaceAll(frames.appOrigin,parent));
   headers.set("x-robots-tag","noindex");
   return new Response(request.method==="HEAD"?null:doc.body.replaceAll(frames.appOrigin,parent),{headers});
   };
   return fly?reply():verified(parent,m[1]+m[2]+"i",lookup,reply,deny);
 }
};
