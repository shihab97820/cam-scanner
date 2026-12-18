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
    const d = SC.detectBest(cv, src);
    return { quad: d.quad, conf: d.conf, source: d.source, w: src.cols, h: src.rows, blob };
  },
  async render(m) {
    const src = await getSrc(m.key, m.blob);
    const quad = m.quad || fullQuad(src);
    const maxSide = m.maxSide || 3300;
    const wk = m.key + '|' + JSON.stringify(quad.map(p => [Math.round(p.x), Math.round(p.y)])) + '|' + maxSide;
    if (warpCache.key !== wk) {
      if (warpCache.mat) warpCache.mat.delete();
      const w = SC.warp(cv, src, quad, maxSide);
      const dw = m.dewarp === false ? w : SC.dewarp(cv, w);
      if (dw !== w) w.delete();
      warpCache = { key: wk, mat: dw };
    }
    const enh = SC.enhance(cv, warpCache.mat, m.filter || 'magicpro');
    const rot = SC.rotate(cv, enh, m.rot || 0);
    enh.delete();
    const blob = await matToBlob(rot, m.quality || 0.9);
    const thumb = await matToBlob(rot, 0.8, 360);
    const out = { blob, thumb, w: rot.cols, h: rot.rows };
    if (m.original) { const o = SC.rotate(cv, warpCache.mat, m.rot || 0); out.orig = await matToBlob(o, 0.88); o.delete(); }
    rot.delete();
    return out;
  },
  async snap(m) {
    const src = await getSrc(m.key, m.blob);
    const q = SC.refine(cv, src, m.quad, { radius: 0.02 });
    return { quad: q };
  },
  drop(m) { drop(m.key); return {}; },

  /* Signature photo -> transparent PNG with only the ink */
  async sigclean(m) {
    let src = await decode(m.blob);
    const L = Math.max(src.cols, src.rows);
    if (L > 1600) { const t = new cv.Mat(); const s = 1600 / L; cv.resize(src, t, new cv.Size(Math.round(src.cols * s), Math.round(src.rows * s)), 0, 0, cv.INTER_AREA); src.delete(); src = t; }
    // if the photo shows a whole sheet, straighten it first
    const d = SC.detect(cv, src, { work: 640 });
    if (d && d.area > 0.25) { const w = SC.warp(cv, src, SC.refine(cv, src, d.quad), 1600); src.delete(); src = w; }
    const flat = SC.enhance(cv, src, 'magic'); // paper -> white, ink kept
    const W = flat.cols, H = flat.rows, fd = flat.data;
    const out = new cv.Mat(H, W, cv.CV_8UC4);
    const od = out.data;
    let x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (let i = 0, n = W * H; i < n; i++) {
      const r = fd[i * 4], g = fd[i * 4 + 1], b = fd[i * 4 + 2];
      const lum = 0.3 * r + 0.59 * g + 0.11 * b;
      const a = Math.max(0, Math.min(255, Math.round((215 - lum) * 255 / 120)));
      // make ink a bit darker and keep its colour (blue / black pen)
      const k = 0.7;
      od[i * 4] = r * k; od[i * 4 + 1] = g * k; od[i * 4 + 2] = b * k; od[i * 4 + 3] = a;
      if (a > 60) { const x = i % W, y = (i / W) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
    flat.delete(); src.delete();
    if (x1 < 0) { out.delete(); throw new Error('No signature found in the photo'); }
    const m2 = 8;
    x0 = Math.max(0, x0 - m2); y0 = Math.max(0, y0 - m2); x1 = Math.min(W - 1, x1 + m2); y1 = Math.min(H - 1, y1 + m2);
    const roi = out.roi(new cv.Rect(x0, y0, x1 - x0 + 1, y1 - y0 + 1)).clone();
    out.delete();
    const oc = new OffscreenCanvas(roi.cols, roi.rows);
    oc.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(roi.data), roi.cols, roi.rows), 0, 0);
    roi.delete();
    return { blob: await oc.convertToBlob({ type: 'image/png' }) };
  },

  /* Open book -> two straightened pages (split at the spine) */
  async book(m) {
    const src = await getSrc(m.key, m.blob);
    const d = SC.detect(cv, src, { work: 640 });
    const quad = d ? SC.refine(cv, src, d.quad) : fullQuad(src);
    const w = SC.warp(cv, src, quad, 4200);
    // the spine is the darkest vertical band near the middle
    const g = new cv.Mat(); cv.cvtColor(w, g, cv.COLOR_RGBA2GRAY);
    const W = g.cols, H = g.rows, gd = g.data;
    const col = new Float64Array(W);
    for (let y = Math.round(H * 0.1); y < H * 0.9; y++) for (let x = 0; x < W; x++) col[x] += gd[y * W + x];
    const win = Math.max(3, Math.round(W * 0.01));
    let best = Math.round(W / 2), bv = Infinity;
    for (let x = Math.round(W * 0.38); x < W * 0.62; x++) {
      let s = 0; for (let k = -win; k <= win; k++) s += col[Math.min(W - 1, Math.max(0, x + k))];
      // prefer the centre slightly
      s *= 1 + 0.4 * Math.abs(x - W / 2) / W;
      if (s < bv) { bv = s; best = x; }
    }
    g.delete();
    const left = w.roi(new cv.Rect(0, 0, best, H)).clone();
    const right = w.roi(new cv.Rect(best, 0, W - best, H)).clone();
    w.delete();
    const res = { left: await matToBlob(left, 0.93), right: await matToBlob(right, 0.93), lw: left.cols, rw: right.cols, h: H, found: !!d };
    left.delete(); right.delete();
    return res;
  },

  /* ID card front + back -> one A4 page (300 dpi) at real card size */
  async idcard(m) {
    const A4W = 2480, A4H = 3508, CW = 1011, CH = 638; // ID-1 card 85.6 x 54 mm
    const page = new cv.Mat(A4H, A4W, cv.CV_8UC4, new cv.Scalar(255, 255, 255, 255));
    const ys = [Math.round(A4H * 0.2), Math.round(A4H * 0.56)];
    let found = 0;
    for (let i = 0; i < m.blobs.length && i < 2; i++) {
      const src = await decode(m.blobs[i]);
      const d = SC.detect(cv, src, { work: 640 });
      if (d) found++;
      const q = d ? SC.refine(cv, src, d.quad) : fullQuad(src);
      let card = SC.warp(cv, src, q, 2000);
      src.delete();
      if (card.rows > card.cols) { const r = SC.rotate(cv, card, 3); card.delete(); card = r; }
      const enh = SC.enhance(cv, card, m.filter || 'magic');
      card.delete();
      const s = Math.min(CW / enh.cols, CH / enh.rows);
      const w = Math.round(enh.cols * s), h = Math.round(enh.rows * s);
      const rs = new cv.Mat(); cv.resize(enh, rs, new cv.Size(w, h), 0, 0, cv.INTER_AREA);
      enh.delete();
      const x = Math.round((A4W - w) / 2);
      const dst = page.roi(new cv.Rect(x, ys[i], w, h));
      rs.copyTo(dst);
      dst.delete(); rs.delete();
    }
    const blob = await matToBlob(page, 0.92);
    page.delete();
    return { blob, w: A4W, h: A4H, found };
  }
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
