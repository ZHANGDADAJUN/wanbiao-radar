"use strict";
const id="wanbiao-anhui-public-v2.0.3";
const files=["./","./index.html","./app.css","./app.js","./icons.svg","./brand.svg","./bridge.svg","./feed.json"];
const allowed=new Set(files.map(f=>new URL(f,self.registration.scope).pathname));
self.addEventListener("install",ev=>ev.waitUntil((async()=>{
  const c=await caches.open(id);
  await c.addAll(files.filter(path=>path!=="./index.html"));
  await self.skipWaiting();
})()));
self.addEventListener("activate",e=>e.waitUntil((async()=>{
  for(const key of await caches.keys())if(key.startsWith("wanbiao-anhui-public-")&&key!==id)await caches.delete(key);
  await self.clients.claim();
})()));
self.addEventListener("fetch",e=>{
  const req=e.request,url=new URL(req.url);
  if(req.method!=="GET"||url.origin!==location.origin||!allowed.has(url.pathname))return;
  e.respondWith((async()=>{
    const cache=await caches.open(id);
    const key=new URL(url.pathname,url.origin).href;
    const cached=await cache.match(key);
    const c=new AbortController(),kill=setTimeout(()=>c.abort(),cached?4800:22000);
    try{
      const r=await fetch(req,{signal:c.signal});
      if(r.ok && !r.redirected && r.type==="basic"){
        try{await cache.put(key,r.clone());}catch{}
        return r;
      }
      return cached||r;
    }catch{
      if(cached)return cached;
      if(req.mode==="navigate")return (await cache.match(self.registration.scope))||Response.error();
      return Response.error();
    }finally{clearTimeout(kill);}
  })());
});
