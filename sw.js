/* Cam Scanner service worker
 * - Works 100% offline after the first visit (everything is pre-cached).
 * - App files: network-first (always the newest code when online), cache as fallback.
 * - Big libraries (OpenCV): cache-first in their own long-lived cache.
 * - Receives photos shared from other apps (Web Share Target).
 * BUILD is replaced with the commit id on every GitHub deploy, so phones pick up each update.
 */
const BUILD = '__BUILD__';
const APP_CACHE = 'cs-app-' + BUILD;
const LIB_CACHE = 'cs-lib-v3'; // bump only when a file in LIBS changes
const SHARE_CACHE = 'cs-share';

const CORE = [
  './', 'index.html', 'manifest.webmanifest',
  'css/app.css',
  'js/app.js', 'js/ui.js', 'js/db.js', 'js/imgworker.js', 'js/camera.js', 'js/crop.js',
  'js/worker.js', 'js/scan-core.js', 'js/editor.js', 'js/compose.js', 'js/export.js', 'js/update.js', 'js/native.js', 'js/ocr.js', 'fonts/Nikosh.ttf',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png'
];
const LIBS = [
  'lib/opencv.js',
  'lib/tesseract/tesseract.min.js', 'lib/tesseract/worker.min.js',
  'lib/tesseract/tesseract-core-simd-lstm.wasm.js', 'lib/tesseract/tesseract-core-lstm.wasm.js'
];
// lib/tesseract/best/*.traineddata.gz (23 MB) are downloaded on the first Extract Text and then kept

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const app = await caches.open(APP_CACHE);
    await app.addAll(CORE.map(u => new Request(u, { cache: 'reload' })));
    const lib = await caches.open(LIB_CACHE);
    for (const u of LIBS) {
      if (!(await lib.match(u))) await lib.add(new Request(u, { cache: 'reload' }));
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keep = [APP_CACHE, LIB_CACHE, SHARE_CACHE];
    for (const k of await caches.keys()) if (!keep.includes(k)) await caches.delete(k);
    await self.clients.claim();
  })());
});

function isLib(url) { return url.pathname.includes('/lib/'); }

async function networkFirst(req) {
  const cache = await caches.open(APP_CACHE);
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch(req, { cache: 'no-cache', signal: ctrl.signal });
    clearTimeout(timer);
    if (res && res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    if (req.mode === 'navigate') return (await cache.match('index.html')) || (await cache.match('./'));
    throw err;
  }
}
async function cacheFirst(req) {
  const cache = await caches.open(LIB_CACHE);
  const hit = await cache.match(req, { ignoreSearch: true });
  if (hit) return hit;
  const res = await fetch(req);
  if (res && res.ok) cache.put(req, res.clone());
  return res;
}

async function receiveShare(req) {
  try {
    const form = await req.formData();
    const files = form.getAll('images').filter(f => f && f.size);
    const cache = await caches.open(SHARE_CACHE);
    for (const k of await cache.keys()) await cache.delete(k);
    let i = 0;
    for (const f of files) {
      const name = encodeURIComponent((i++) + '-' + (f.name || 'shared.jpg'));
      await cache.put(new Request('shared/' + name), new Response(f, { headers: { 'Content-Type': f.type || 'image/jpeg' } }));
    }
  } catch (e) { /* open the app anyway */ }
  return Response.redirect('./?share=1', 303);
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.method === 'POST' && url.pathname.endsWith('/share-target')) { e.respondWith(receiveShare(req)); return; }
  if (req.method !== 'GET') return;
  if (url.pathname.includes('/apk/')) return; // update downloads: always straight from the network, never cached
  e.respondWith(isLib(url) ? cacheFirst(req) : networkFirst(req));
});
