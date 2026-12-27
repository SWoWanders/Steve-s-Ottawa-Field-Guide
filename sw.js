/* Steve's Audio Field Guide: offline support (free, no server).
   - The app page: network first (so updates arrive), falls back to the saved copy when the signal is
     weak or missing.
   - Leaflet, fonts: saved at install / first use.
   - Map tiles and Wikimedia photos: saved as they are viewed (no bulk map downloading, per OSM's tile policy).
   - Our own map file (maps/ottawa.pmtiles, hosted in this repo): the whole file is saved the first time so the
     map works offline; the map reads it in slices ("range" requests), which we answer from the saved copy.
*/
const SHELL = "ofg-shell-v10";
const RUNTIME = "ofg-runtime-v1";
const MAX_TILES = 900;      // about 15 MB of map tiles
const MAX_PHOTOS = 160;
const NET_WAIT_MS = 4000;   // how long to wait for the network before using the saved page

const PRECACHE_SAME = ["./", "./index.html", "./manifest.webmanifest", "./icons/icon-192.png", "./icons/icon-512.png", "./vendor/protomaps-leaflet.js", "./vendor/leaflet/leaflet.js", "./vendor/leaflet/leaflet.css", "./vendor/leaflet/images/marker-icon.png", "./vendor/leaflet/images/marker-icon-2x.png", "./vendor/leaflet/images/marker-shadow.png", "./vendor/leaflet/images/layers.png", "./vendor/leaflet/images/layers-2x.png"];
const PRECACHE_CROSS = [
  "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js",
  "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css"
];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    // allSettled: a failed item must not stop the worker from installing
    await Promise.allSettled([
      ...PRECACHE_SAME.map(u => cache.add(new Request(u, {cache: "reload"}))),
      ...PRECACHE_CROSS.map(async u => { const r = await fetch(u, {mode: "cors"}); if (r.ok) await cache.put(u, r); })
    ]);
    self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keep = new Set([SHELL, RUNTIME]);
    for (const k of await caches.keys()) if (!keep.has(k)) await caches.delete(k);
    await self.clients.claim();
  })());
});

async function trim(cache, matcher, max){
  const keys = (await cache.keys()).filter(r => matcher(r.url));
  for (let i = 0; i < keys.length - max; i++) await cache.delete(keys[i]);   // oldest first
}

const isTile  = u => /^https:\/\/[abc]\.tile\.openstreetmap\.org\//.test(u);
const isPhoto = u => /^https:\/\/(upload|commons)\.wikimedia\.org\//.test(u) && !/\/w\/api\.php/.test(u);
const isApi   = u => /^https:\/\/([a-z]+\.)?(wikimedia|wikipedia)\.org\/w\/api\.php/.test(u);
const isLib   = u => /^https:\/\/(cdnjs\.cloudflare\.com|fonts\.googleapis\.com|fonts\.gstatic\.com)\//.test(u);

// Fetch with CORS so the saved copy is a normal (not "opaque") response; fall back to the plain request.
async function corsFetch(request){
  try { return await fetch(new Request(request.url, {mode: "cors", credentials: "omit"})); }
  catch (e) { return await fetch(request); }
}

async function cacheFirst(request, cacheName, afterPut){
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request.url);
  if (hit) return hit;
  const res = await corsFetch(request);
  if (res && (res.ok || res.type === "opaque")){ await cache.put(request.url, res.clone()); if (afterPut) afterPut(cache); }
  return res;
}

async function staleWhileRevalidate(request, cacheName){
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request.url);
  const net = corsFetch(request).then(async res => { if (res && res.ok) await cache.put(request.url, res.clone()); return res; }).catch(() => null);
  return hit || (await net) || Response.error();
}

async function appPage(request){
  const cache = await caches.open(SHELL);
  const net = fetch(request).then(async res => { if (res && res.ok) await cache.put("./index.html", res.clone()); return res; });
  net.catch(() => {});                        // avoid an unhandled-rejection log when offline
  const hit = await cache.match("./index.html") || await cache.match("./");
  if (!hit) return net;                       // first visit: no saved copy yet
  const timeout = new Promise(r => setTimeout(() => r(null), NET_WAIT_MS));
  try { return (await Promise.race([net, timeout])) || hit; }
  catch (e) { return hit; }
}


// ---- Our own downtown map file (maps/ottawa.pmtiles) ----
// The map library reads this file in slices (HTTP Range). Cache storage cannot hold slices, so we save the
// whole file once (a normal 200 response) and cut slices out of it ourselves.
const PM_RE = /\/maps\/ottawa\.pmtiles$/;
let pmBlob = null;
let pmSaving = null;

async function pmLoadSaved(){
  if (pmBlob) return pmBlob;
  const hit = await (await caches.open(RUNTIME)).match("./maps/ottawa.pmtiles");
  if (hit) pmBlob = await hit.blob();
  return pmBlob;
}
function pmSaveWhole(url){
  if (pmSaving) return pmSaving;
  pmSaving = (async () => {
    try {
      const res = await fetch(url, {cache: "no-cache"});
      if (res.ok && res.status === 200){
        await (await caches.open(RUNTIME)).put("./maps/ottawa.pmtiles", res.clone());
        pmBlob = await res.blob();
      }
    } catch (e) {}
    pmSaving = null;
  })();
  return pmSaving;
}
async function pmFile(event){
  const req = event.request;
  const blob = await pmLoadSaved();
  if (!blob){
    event.waitUntil(pmSaveWhole(req.url));       // start saving the whole file in the background
    try { return await fetch(req); } catch (e) { return Response.error(); }
  }
  const range = req.headers.get("range");
  const m = range && /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!m) return new Response(blob, {status: 200, headers: {"Content-Type": "application/octet-stream", "Content-Length": String(blob.size)}});
  let start = m[1] === "" ? Math.max(0, blob.size - Number(m[2])) : Number(m[1]);
  let end = (m[1] === "" || m[2] === "") ? blob.size - 1 : Math.min(Number(m[2]), blob.size - 1);
  if (start > end || start >= blob.size) return new Response(null, {status: 416, headers: {"Content-Range": "bytes */" + blob.size}});
  return new Response(blob.slice(start, end + 1), {status: 206, headers: {
    "Content-Type": "application/octet-stream",
    "Content-Range": "bytes " + start + "-" + end + "/" + blob.size,
    "Content-Length": String(end - start + 1)
  }});
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = req.url;
  const u = new URL(url);

  if (u.origin === self.location.origin){
    if (PM_RE.test(u.pathname)){ event.respondWith(pmFile(event)); return; }
    if (req.mode === "navigate" || u.pathname.endsWith("/index.html") || u.pathname.endsWith("/")){
      event.respondWith(appPage(req)); return;
    }
    event.respondWith((async () => (await caches.match(req)) || fetch(req))());
    return;
  }
  if (isTile(url)){
    event.respondWith(cacheFirst(req, RUNTIME, c => trim(c, isTile, MAX_TILES))); return;
  }
  if (isPhoto(url)){
    event.respondWith(cacheFirst(req, RUNTIME, c => trim(c, isPhoto, MAX_PHOTOS))); return;
  }
  if (isApi(url)){
    event.respondWith(staleWhileRevalidate(req, RUNTIME)); return;
  }
  if (isLib(url)){
    event.respondWith((async () => (await (await caches.open(SHELL)).match(url)) || cacheFirst(req, RUNTIME))()); return;
  }
});
