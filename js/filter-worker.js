/* Cam Scanner filter worker: filters, crop (4 corners), rotate and book split on scanned pages.
 * Pages arrive already found, cropped and straightened by ML Kit; this only makes them look clean.
 *  render {blob, quad?, rot, filter, maxSide, original} -> {blob, thumb, orig?, w, h}
 *  book   {blob} -> {left, right}
 *  size   {blob} -> {w, h}
 */
'use strict';

async function load(blob, maxSide) {
  const bmp = await createImageBitmap(blob);
  const s = Math.min(1, (maxSide || 3200) / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * s), h = Math.round(bmp.height * s);
  const c = new OffscreenCanvas(w, h), x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  return { c, x, w, h, sx: s };
}
function canvasOf(img) { const c = new OffscreenCanvas(img.width, img.height); c.getContext('2d').putImageData(img, 0, 0); return c; }

/* ---------- perspective crop (homography, bilinear) ---------- */
function solve(A, b) { // gaussian elimination
  const n = b.length;
  for (let i = 0; i < n; i++) {
    let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    [A[i], A[p]] = [A[p], A[i]]; [b[i], b[p]] = [b[p], b[i]];
    for (let r = i + 1; r < n; r++) { const f = A[r][i] / A[i][i]; for (let c = i; c < n; c++) A[r][c] -= f * A[i][c]; b[r] -= f * b[i]; }
  }
  const x = new Array(n);
  for (let i = n - 1; i >= 0; i--) { let s = b[i]; for (let c = i + 1; c < n; c++) s -= A[i][c] * x[c]; x[i] = s / A[i][i]; }
  return x;
}
function homography(src, dst) { // maps dst -> src
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = dst[i], u = src[i].x, v = src[i].y;
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  return solve(A, b);
}
function warp(img, q) {
  const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const W = Math.round(Math.max(d(q[0], q[1]), d(q[3], q[2]))), H = Math.round(Math.max(d(q[0], q[3]), d(q[1], q[2])));
  const m = homography(q, [{ x: 0, y: 0 }, { x: W - 1, y: 0 }, { x: W - 1, y: H - 1 }, { x: 0, y: H - 1 }]);
  const out = new ImageData(W, H), o = out.data, s = img.data, sw = img.width, sh = img.height;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const z = m[6] * x + m[7] * y + 1, u = (m[0] * x + m[1] * y + m[2]) / z, v = (m[3] * x + m[4] * y + m[5]) / z;
    const x0 = Math.max(0, Math.min(sw - 2, Math.floor(u))), y0 = Math.max(0, Math.min(sh - 2, Math.floor(v)));
    const fx = Math.min(1, Math.max(0, u - x0)), fy = Math.min(1, Math.max(0, v - y0));
    const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4, j = (y * W + x) * 4;
    for (let c = 0; c < 3; c++) o[j + c] = (s[i00 + c] * (1 - fx) + s[i10 + c] * fx) * (1 - fy) + (s[i01 + c] * (1 - fx) + s[i11 + c] * fx) * fy;
    o[j + 3] = 255;
  }
  return out;
}
function rotate(img, k) {
  k = ((k % 4) + 4) % 4;
  if (!k) return img;
  const sw = img.width, sh = img.height, W = k % 2 ? sh : sw, H = k % 2 ? sw : sh;
  const out = new ImageData(W, H), s = new Uint32Array(img.data.buffer), o = new Uint32Array(out.data.buffer);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    let nx, ny;
    if (k === 1) { nx = sh - 1 - y; ny = x; } else if (k === 2) { nx = sw - 1 - x; ny = sh - 1 - y; } else { nx = y; ny = sw - 1 - x; }
    o[ny * W + nx] = s[y * sw + x];
  }
  return out;
}

/* ---------- background (paper colour + shadows) ---------- */
// local maximum on a small copy removes the text; a blur smooths it; scaled up it is the paper light
function background(img) {
  const W = img.width, H = img.height, f = Math.max(4, Math.round(Math.max(W, H) / 220));
  const w = Math.max(2, Math.round(W / f)), h = Math.max(2, Math.round(H / f));
  const sc = new OffscreenCanvas(w, h), sx = sc.getContext('2d', { willReadFrequently: true });
  sx.drawImage(canvasOf(img), 0, 0, w, h);
  const d = sx.getImageData(0, 0, w, h), a = d.data, t = new Uint8ClampedArray(a.length);
  const R = 3;
  for (let pass = 0; pass < 2; pass++) { // separable max filter
    const src = pass ? t : a, dst = pass ? a : t;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const j = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) {
        let m = 0;
        for (let k = -R; k <= R; k++) {
          const xx = pass ? x : Math.max(0, Math.min(w - 1, x + k)), yy = pass ? Math.max(0, Math.min(h - 1, y + k)) : y;
          const v = src[(yy * w + xx) * 4 + c]; if (v > m) m = v;
        }
        dst[j + c] = m;
      }
      dst[j + 3] = 255;
    }
  }
  sx.putImageData(d, 0, 0);
  const bc = new OffscreenCanvas(W, H), bx = bc.getContext('2d', { willReadFrequently: true });
  bx.filter = 'blur(' + Math.max(2, Math.round(Math.max(W, H) / 150)) + 'px)';
  bx.imageSmoothingQuality = 'high';
  bx.drawImage(sc, 0, 0, W, H);
  return bx.getImageData(0, 0, W, H).data;
}
function blurred(img, px) {
  const c = new OffscreenCanvas(img.width, img.height), x = c.getContext('2d', { willReadFrequently: true });
  x.filter = `blur(${px}px)`;
  x.drawImage(canvasOf(img), 0, 0);
  return x.getImageData(0, 0, img.width, img.height).data;
}
// lo, hi, gamma, sharpen, how much shadow removal, make near-white pure white, black & white
const TONE = {
  magicpro: [22, 222, 1.45, 0.9, 1, true],
  enhance: [12, 238, 1.2, 0.6, 1, false],
  lighten: [0, 245, 0.85, 0.3, 0.6, false],
  noshadow: [4, 250, 1.0, 0.3, 1, false],
  bw: [0, 255, 1, 0.4, 1, false]
};
function filter(img, mode) {
  if (mode === 'magic') mode = 'magicpro';
  if (mode === 'gray') mode = 'enhance';
  const T = TONE[mode];
  if (!T) return img;
  const [lo, hi, g, amt, mix, clean] = T;
  const d = img.data, n = d.length, bg = background(img);
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) lut[v] = 255 * Math.pow(Math.max(0, Math.min(1, (v - lo) / (hi - lo))), g);
  for (let i = 0; i < n; i += 4) for (let c = 0; c < 3; c++) {
    const flat = Math.min(255, d[i + c] * 255 / Math.max(24, bg[i + c]));
    d[i + c] = lut[Math.round(flat * mix + d[i + c] * (1 - mix))];
  }
  if (amt > 0) { // unsharp mask: sharper, darker text
    const b = blurred(img, Math.max(1, Math.round(Math.max(img.width, img.height) / 1800)));
    for (let i = 0; i < n; i += 4) for (let c = 0; c < 3; c++) d[i + c] = d[i + c] + (d[i + c] - b[i + c]) * amt;
  }
  if (mode === 'bw') {
    for (let i = 0; i < n; i += 4) { const y = 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2]; d[i] = d[i + 1] = d[i + 2] = y < 165 ? 0 : 255; }
  } else if (clean) {
    for (let i = 0; i < n; i += 4) {
      const r = d[i], gg = d[i + 1], b = d[i + 2], mn = Math.min(r, gg, b), mx = Math.max(r, gg, b);
      if (mn > 200 && mx - mn < 32) d[i] = d[i + 1] = d[i + 2] = 255;
    }
  }
  return img;
}

async function toBlob(img, q, maxW) {
  let c = canvasOf(img);
  if (maxW && img.width > maxW) {
    const t = new OffscreenCanvas(maxW, Math.round(img.height * maxW / img.width));
    t.getContext('2d').drawImage(c, 0, 0, t.width, t.height);
    c = t;
  }
  return c.convertToBlob({ type: 'image/jpeg', quality: q });
}

const H = {
  async size(m) { const b = await createImageBitmap(m.blob); const r = { w: b.width, h: b.height }; b.close(); return r; },
  async render(m) {
    const L = await load(m.blob, m.maxSide);
    let img = L.x.getImageData(0, 0, L.w, L.h);
    const full = !m.quad || m.quad.every((p, i) => Math.abs(p.x - [0, 1, 1, 0][i] * (m.sw - 1)) < 2 && Math.abs(p.y - [0, 0, 1, 1][i] * (m.sh - 1)) < 2);
    if (m.quad && !full) img = warp(img, m.quad.map(p => ({ x: p.x * L.sx, y: p.y * L.sx })));
    img = rotate(img, m.rot || 0);
    const out = { w: img.width, h: img.height };
    if (m.original) out.orig = await toBlob(img, 0.88);
    const f = filter(new ImageData(new Uint8ClampedArray(img.data), img.width, img.height), m.filter || 'magicpro');
    out.blob = await toBlob(f, m.quality || 0.9);
    out.thumb = await toBlob(f, 0.8, 360);
    return out;
  },
  /* open book: split at the darkest column near the middle */
  async book(m) {
    const L = await load(m.blob, 4000);
    const { w, h } = L, d = L.x.getImageData(0, 0, w, h).data, col = new Float64Array(w);
    for (let y = Math.round(h * 0.1); y < h * 0.9; y += 2) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; col[x] += d[i] + d[i + 1] + d[i + 2]; }
    let best = w >> 1, bv = Infinity;
    const win = Math.max(3, Math.round(w * 0.01));
    for (let x = Math.round(w * 0.38); x < w * 0.62; x++) {
      let s = 0; for (let k = -win; k <= win; k++) s += col[Math.min(w - 1, Math.max(0, x + k))];
      s *= 1 + 0.4 * Math.abs(x - w / 2) / w;
      if (s < bv) { bv = s; best = x; }
    }
    const part = async (x0, x1) => { const c = new OffscreenCanvas(x1 - x0, h); c.getContext('2d').drawImage(L.c, x0, 0, x1 - x0, h, 0, 0, x1 - x0, h); return c.convertToBlob({ type: 'image/jpeg', quality: 0.93 }); };
    return { left: await part(0, best), right: await part(best, w) };
  }
};

self.postMessage({ type: 'ready' });
self.onmessage = async (e) => {
  const m = e.data;
  try {
    const r = await H[m.type](m);
    self.postMessage(Object.assign({ id: m.id, ok: true }, r));
  } catch (err) {
    self.postMessage({ id: m.id, ok: false, error: err && err.message ? err.message : String(err) });
  }
};
