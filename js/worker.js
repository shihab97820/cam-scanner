/* Cam Scanner - image worker. Runs OpenCV off the main thread so the UI never freezes.
 * Messages (all answered with {id, ok, ...} or {id, ok:false, error}):
 *  detect  {w,h,buf}                         live camera frame -> {quad, conf}
 *  analyze {key, blob}                       full photo -> {quad, w, h}
 *  render  {key, blob, quad, filter, rot}    -> {blob, thumb, w, h}
 *  snap    {key, blob, quad, corner}         snap a corner to nearby edges -> {quad}
 *  drop    {key}                             forget cached images
 */
'use strict';
self.importScripts('../lib/opencv.js', 'scan-core.js');
const SC = self.ScanCore;
let cv = null;

const ready = (async () => {
  let c = self.cv;
  if (c instanceof Promise) c = await c;
  else if (c && typeof c.then === 'function') {
    c = await new Promise(r => c.then(m => { try { delete m.then; } catch (e) { /* ignore */ } r(m); }));
  } else if (c && !c.Mat) {
    await new Promise(r => { c.onRuntimeInitialized = r; });
  }
  cv = c;
  self.postMessage({ type: 'ready' });
})();

/* ---------- caches (decoded source photos and warped pages) ---------- */
const srcCache = new Map(); // key -> Mat (RGBA)
let warpCache = { key: '', mat: null };
const MAX_SRC = 2;
const MAX_DECODE = 4800; // px, longest side we keep from the camera / gallery

async function decode(blob) {
  let bmp = await createImageBitmap(blob);
  const L = Math.max(bmp.width, bmp.height);
  if (L > MAX_DECODE) {
    const s = MAX_DECODE / L;
    const w = Math.round(bmp.width * s), h = Math.round(bmp.height * s);
    bmp.close();
    bmp = await createImageBitmap(blob, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' });
  }
  const oc = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = oc.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  const id = ctx.getImageData(0, 0, oc.width, oc.height);
  return cv.matFromImageData(id);
}
async function getSrc(key, blob) {
  if (srcCache.has(key)) {
    const m = srcCache.get(key); srcCache.delete(key); srcCache.set(key, m); // LRU touch
    return m;
  }
  if (!blob) throw new Error('Image missing');
  const m = await decode(blob);
  srcCache.set(key, m);
  while (srcCache.size > MAX_SRC) {
    const [k, old] = srcCache.entries().next().value;
    srcCache.delete(k); old.delete();
  }
  return m;
}
function drop(key) {
  if (srcCache.has(key)) { srcCache.get(key).delete(); srcCache.delete(key); }
  if (warpCache.key.startsWith(key + '|')) { warpCache.mat.delete(); warpCache = { key: '', mat: null }; }
}

async function matToBlob(mat, quality, maxW) {
  let m = mat, tmp = null;
  if (maxW && mat.cols > maxW) {
    tmp = new cv.Mat();
    const s = maxW / mat.cols;
    cv.resize(mat, tmp, new cv.Size(maxW, Math.max(1, Math.round(mat.rows * s))), 0, 0, cv.INTER_AREA);
    m = tmp;
  }
  const oc = new OffscreenCanvas(m.cols, m.rows);
  oc.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(m.data), m.cols, m.rows), 0, 0);
  const b = await oc.convertToBlob({ type: 'image/jpeg', quality: quality || 0.9 });
  if (tmp) tmp.delete();
  return b;
}
function fullQuad(m) {
  return [{ x: 0, y: 0 }, { x: m.cols - 1, y: 0 }, { x: m.cols - 1, y: m.rows - 1 }, { x: 0, y: m.rows - 1 }];
}

/* ---------- handlers ---------- */
const H = {
  detect(m) {
    const img = new ImageData(new Uint8ClampedArray(m.buf), m.w, m.h);
    const mat = cv.matFromImageData(img);
    const r = SC.detect(cv, mat, { work: 560 });
    mat.delete();
    return { quad: r ? r.quad : null, conf: r ? r.conf : 0, buf: m.buf, transfer: [m.buf] };
  },
  async analyze(m) {
    let src = await getSrc(m.key, m.blob);
    let blob;
    // Some phones return the still photo sideways compared with the preview: fix it once here.
    if (typeof m.portrait === 'boolean' && Math.abs(src.rows - src.cols) > 16 && (src.rows > src.cols) !== m.portrait) {
      const r = SC.rotate(cv, src, 1);
      src.delete();
      srcCache.set(m.key, r);
      src = r;
      blob = await matToBlob(r, 0.95);
    }
    const d = SC.detect(cv, src, { work: 640 });
    const quad = d ? SC.refine(cv, src, d.quad) : null;
    return { quad, conf: d ? d.conf : 0, w: src.cols, h: src.rows, blob };
  },
  async render(m) {
    const src = await getSrc(m.key, m.blob);
    const quad = m.quad || fullQuad(src);
    const maxSide = m.maxSide || 3300;
    const wk = m.key + '|' + JSON.stringify(quad.map(p => [Math.round(p.x), Math.round(p.y)])) + '|' + maxSide;
    if (warpCache.key !== wk) {
      if (warpCache.mat) warpCache.mat.delete();
      warpCache = { key: wk, mat: SC.warp(cv, src, quad, maxSide) };
    }
    const enh = SC.enhance(cv, warpCache.mat, m.filter || 'magic');
    const rot = SC.rotate(cv, enh, m.rot || 0);
    enh.delete();
    const blob = await matToBlob(rot, m.quality || 0.9);
    const thumb = await matToBlob(rot, 0.8, 360);
    const out = { blob, thumb, w: rot.cols, h: rot.rows };
    rot.delete();
    return out;
  },
  async snap(m) {
    const src = await getSrc(m.key, m.blob);
    const q = SC.refine(cv, src, m.quad, { radius: 0.02 });
    return { quad: q };
  },
  drop(m) { drop(m.key); return {}; }
};

self.onmessage = async (e) => {
  const m = e.data;
  try {
    await ready;
    const r = await H[m.type](m);
    const transfer = r.transfer || [];
    delete r.transfer;
    self.postMessage(Object.assign({ id: m.id, ok: true }, r), transfer);
  } catch (err) {
    let msg = err && err.message ? err.message : String(err);
    if (typeof err === 'number' && cv && cv.exceptionFromPtr) {
      try { msg = cv.exceptionFromPtr(err).msg; } catch (e2) { /* ignore */ }
    }
    self.postMessage({ id: m.id, ok: false, error: msg, buf: m.type === 'detect' ? m.buf : undefined },
      m.type === 'detect' && m.buf && m.buf.byteLength ? [m.buf] : []);
  }
};
