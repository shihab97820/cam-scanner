/* Draws a page's edits (adjustments, eraser, pen/marker, text, signatures/images) on top of the scan.
 * All positions are normalised (0..1 of page width/height); sizes are relative to U = min(width, height),
 * so they survive rotation and any output resolution.
 *
 * page.edits = { adj: {b, c}, erase: [stroke], items: [stroke | text | img] }
 *   stroke: {type:'stroke', mode:'pen'|'hl'|'erase', color, w, pts:[[x,y],...]}
 *   text:   {type:'text', text, x, y, size, color, angle}
 *   img:    {type:'img', asset, x, y, w, ar, angle}       (asset id -> page.assets[id] Blob)
 */
export const FONT = '"Noto Sans Bengali", "Nirmala UI", "Hind Siliguri", system-ui, Roboto, sans-serif';

export function emptyEdits() { return { adj: { b: 0, c: 0 }, erase: [], items: [] }; }
export function hasEdits(e) {
  return !!e && ((e.adj && (e.adj.b || e.adj.c)) || (e.erase && e.erase.length) || (e.items && e.items.length));
}

const bmpCache = new WeakMap();
export async function bitmap(blob) {
  if (!blob) return null;
  let p = bmpCache.get(blob);
  if (!p) { p = createImageBitmap(blob); bmpCache.set(blob, p); }
  return p;
}

export function drawStroke(ctx, s, W, H) {
  const u = Math.min(W, H);
  ctx.save();
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.lineWidth = Math.max(1, s.w * u);
  ctx.strokeStyle = ctx.fillStyle = s.color;
  if (s.mode === 'hl') { ctx.globalCompositeOperation = 'multiply'; ctx.globalAlpha = 0.45; ctx.lineCap = 'butt'; }
  const P = s.pts;
  if (P.length === 1) {
    ctx.beginPath(); ctx.arc(P[0][0] * W, P[0][1] * H, ctx.lineWidth / 2, 0, Math.PI * 2); ctx.fill();
  } else {
    ctx.beginPath();
    ctx.moveTo(P[0][0] * W, P[0][1] * H);
    for (let i = 1; i < P.length - 1; i++) {
      const mx = (P[i][0] + P[i + 1][0]) / 2 * W, my = (P[i][1] + P[i + 1][1]) / 2 * H;
      ctx.quadraticCurveTo(P[i][0] * W, P[i][1] * H, mx, my);
    }
    const L = P[P.length - 1]; ctx.lineTo(L[0] * W, L[1] * H);
    ctx.stroke();
  }
  ctx.restore();
}

/* text box size in pixels for a page of W x H */
export function textBox(ctx, it, W, H) {
  const u = Math.min(W, H), fs = Math.max(4, it.size * u);
  ctx.save();
  ctx.font = `600 ${fs}px ${FONT}`;
  const lines = String(it.text).split('\n');
  const w = Math.max(...lines.map(l => ctx.measureText(l || ' ').width));
  ctx.restore();
  return { w, h: lines.length * fs * 1.3, fs, lines };
}
export function drawText(ctx, it, W, H) {
  const b = textBox(ctx, it, W, H);
  ctx.save();
  ctx.translate(it.x * W, it.y * H);
  ctx.rotate((it.angle || 0) * Math.PI / 180);
  ctx.font = `600 ${b.fs}px ${FONT}`;
  ctx.fillStyle = it.color;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  b.lines.forEach((l, i) => ctx.fillText(l, 0, -b.h / 2 + b.fs * 1.3 * (i + 0.5)));
  ctx.restore();
  return b;
}
export function imgBox(it, W, H) {
  const u = Math.min(W, H);
  return { w: it.w * u, h: it.w * u * it.ar };
}
export function drawImg(ctx, it, bmp, W, H) {
  if (!bmp) return;
  const b = imgBox(it, W, H);
  ctx.save();
  ctx.translate(it.x * W, it.y * H);
  ctx.rotate((it.angle || 0) * Math.PI / 180);
  ctx.drawImage(bmp, -b.w / 2, -b.h / 2, b.w, b.h);
  ctx.restore();
}

/* Draw the whole page (base scan + edits) into ctx at size W x H. */
export async function composeTo(ctx, base, edits, assets, W, H) {
  edits = edits || emptyEdits();
  const adj = edits.adj || { b: 0, c: 0 };
  const needLayer = adj.b || adj.c;
  let tctx = ctx, layer = null;
  if (needLayer) {
    layer = new OffscreenCanvas(W, H);
    tctx = layer.getContext('2d');
  }
  tctx.drawImage(base, 0, 0, W, H);
  for (const s of edits.erase || []) drawStroke(tctx, s, W, H);
  if (needLayer) {
    ctx.save();
    ctx.filter = `brightness(${(100 + adj.b) / 100}) contrast(${(100 + adj.c) / 100})`;
    ctx.drawImage(layer, 0, 0);
    ctx.restore();
  }
  for (const it of edits.items || []) {
    if (it.type === 'stroke') drawStroke(ctx, it, W, H);
    else if (it.type === 'text') drawText(ctx, it, W, H);
    else if (it.type === 'img') drawImg(ctx, it, await bitmap(assets && assets[it.asset]), W, H);
  }
}

/* Full-resolution JPEG of the edited page (+ small thumbnail). */
export async function renderFinal(page) {
  const base = await bitmap(page.out);
  const W = base.width, H = base.height;
  const c = new OffscreenCanvas(W, H);
  const ctx = c.getContext('2d');
  await composeTo(ctx, base, page.edits, page.assets, W, H);
  const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
  const tw = 360, th = Math.round(H * tw / W);
  const t = new OffscreenCanvas(tw, th);
  t.getContext('2d').drawImage(c, 0, 0, tw, th);
  const thumb = await t.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
  return { blob, thumb };
}

/* Move edits along with a 90° clockwise page rotation (k times). */
export function rotateEdits(e, k) {
  if (!e) return e;
  k = ((k % 4) + 4) % 4;
  const r = (x, y) => [1 - y, x];
  for (let n = 0; n < k; n++) {
    for (const s of [...(e.erase || []), ...(e.items || [])]) {
      if (s.pts) s.pts = s.pts.map(p => r(p[0], p[1]));
      if (s.x != null) { const [x, y] = r(s.x, s.y); s.x = x; s.y = y; s.angle = ((s.angle || 0) + 90) % 360; }
    }
  }
  return e;
}

/* The image to show / export for a page */
export function pageBlob(p) { return p.final || p.out || p.src; }
export function pageThumb(p) { return p.finalThumb || p.thumb || p.src; }
