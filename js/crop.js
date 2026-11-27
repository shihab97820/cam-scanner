/* Corner editor: drag 4 corners (or edges) with a magnifier loupe; corners snap to nearby paper edges. */
import { $ } from './ui.js';

const HANDLE_R = 13, HIT_R = 38;

export class CropEditor {
  constructor(opts) {
    this.stage = $('#cropStage');
    this.img = $('#cropImg');
    this.cv = $('#cropCanvas');
    this.loupe = $('#cropLoupe');
    this.ctx = this.cv.getContext('2d');
    this.lctx = this.loupe.getContext('2d');
    this.onSnap = opts.onSnap; // async (quad, cornerIndex) -> quad
    this.quad = null;
    this.drag = null;
    this.stage.addEventListener('pointerdown', e => this.down(e));
    this.stage.addEventListener('pointermove', e => this.move(e));
    this.stage.addEventListener('pointerup', e => this.up(e));
    this.stage.addEventListener('pointercancel', e => this.up(e));
    window.addEventListener('resize', () => { if (this.url) this.layout(); });
  }

  async open(url, w, h, quad) {
    this.url = url; this.iw = w; this.ih = h;
    this.quad = quad ? quad.map(p => ({ x: p.x, y: p.y })) : this.full();
    this.img.src = url;
    await this.img.decode().catch(() => {});
    this.layout();
  }
  full() {
    return [{ x: 0, y: 0 }, { x: this.iw - 1, y: 0 }, { x: this.iw - 1, y: this.ih - 1 }, { x: 0, y: this.ih - 1 }];
  }
  setQuad(q) { this.quad = q.map(p => ({ x: p.x, y: p.y })); this.draw(); }

  layout() {
    const r = this.stage.getBoundingClientRect();
    this.sw = r.width; this.sh = r.height;
    const pad = 26;
    this.s = Math.min((r.width - pad * 2) / this.iw, (r.height - pad * 2) / this.ih);
    this.ox = (r.width - this.iw * this.s) / 2;
    this.oy = (r.height - this.ih * this.s) / 2;
    Object.assign(this.img.style, { width: this.iw * this.s + 'px', height: this.ih * this.s + 'px', left: this.ox + 'px', top: this.oy + 'px' });
    const dpr = window.devicePixelRatio || 1;
    this.dpr = dpr;
    this.cv.width = Math.round(r.width * dpr); this.cv.height = Math.round(r.height * dpr);
    this.draw();
  }
  toScreen(p) { return { x: this.ox + p.x * this.s, y: this.oy + p.y * this.s }; }
  toImage(x, y) { return { x: (x - this.ox) / this.s, y: (y - this.oy) / this.s }; }
  clamp(p) { return { x: Math.max(0, Math.min(this.iw - 1, p.x)), y: Math.max(0, Math.min(this.ih - 1, p.y)) }; }

  valid() {
    const q = this.quad; let sign = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
      const cr = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
      const s = cr > 0 ? 1 : -1;
      if (Math.abs(cr) < 1) return false;
      if (!sign) sign = s; else if (s !== sign) return false;
    }
    return true;
  }

  draw() {
    if (!this.quad) return;
    const c = this.ctx, d = this.dpr;
    c.setTransform(d, 0, 0, d, 0, 0);
    c.clearRect(0, 0, this.sw, this.sh);
    const P = this.quad.map(p => this.toScreen(p));
    const ok = this.valid();
    // dim everything outside the quad
    c.beginPath();
    c.rect(0, 0, this.sw, this.sh);
    c.moveTo(P[0].x, P[0].y); for (let i = 3; i >= 0; i--) c.lineTo(P[i].x, P[i].y); c.closePath();
    c.fillStyle = 'rgba(0,0,0,.5)';
    c.fill('evenodd');
    c.beginPath(); P.forEach((p, i) => i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y)); c.closePath();
    c.lineWidth = 2.5; c.strokeStyle = ok ? '#3ddc84' : '#ff5252'; c.stroke();
    // edge handles
    for (let i = 0; i < 4; i++) {
      const a = P[i], b = P[(i + 1) % 4];
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2, ang = Math.atan2(b.y - a.y, b.x - a.x);
      c.save(); c.translate(mx, my); c.rotate(ang);
      c.fillStyle = '#fff'; c.strokeStyle = ok ? '#3ddc84' : '#ff5252'; c.lineWidth = 2;
      c.beginPath(); c.roundRect ? c.roundRect(-14, -4, 28, 8, 4) : c.rect(-14, -4, 28, 8); c.fill(); c.stroke();
      c.restore();
    }
    P.forEach((p, i) => {
      c.beginPath(); c.arc(p.x, p.y, HANDLE_R, 0, Math.PI * 2);
      c.fillStyle = this.drag && this.drag.corner === i ? 'rgba(61,220,132,.55)' : 'rgba(255,255,255,.35)';
      c.fill(); c.lineWidth = 3; c.strokeStyle = ok ? '#3ddc84' : '#ff5252'; c.stroke();
    });
  }

  hit(x, y) {
    const P = this.quad.map(p => this.toScreen(p));
    let best = null, bd = HIT_R;
    P.forEach((p, i) => { const d = Math.hypot(p.x - x, p.y - y); if (d < bd) { bd = d; best = { corner: i }; } });
    if (best) return best;
    for (let i = 0; i < 4; i++) {
      const a = P[i], b = P[(i + 1) % 4];
      const d = Math.hypot((a.x + b.x) / 2 - x, (a.y + b.y) / 2 - y);
      if (d < bd) { bd = d; best = { edge: i }; }
    }
    return best;
  }
  down(e) {
    if (!this.quad) return;
    const r = this.stage.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const h = this.hit(x, y);
    if (!h) return;
    this.stage.setPointerCapture(e.pointerId);
    this.drag = Object.assign(h, { sx: x, sy: y, q0: this.quad.map(p => ({ ...p })) });
    this.move(e);
  }
  move(e) {
    if (!this.drag) return;
    const r = this.stage.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const dx = (x - this.drag.sx) / this.s, dy = (y - this.drag.sy) / this.s;
    const q0 = this.drag.q0;
    let focus;
    if (this.drag.corner != null) {
      const i = this.drag.corner;
      this.quad[i] = this.clamp({ x: q0[i].x + dx, y: q0[i].y + dy });
      focus = this.quad[i];
    } else {
      const i = this.drag.edge, j = (i + 1) % 4;
      const a = q0[i], b = q0[j];
      const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const nx = -(b.y - a.y) / len, ny = (b.x - a.x) / len;
      const t = dx * nx + dy * ny; // move along the edge normal only
      this.quad[i] = this.clamp({ x: a.x + nx * t, y: a.y + ny * t });
      this.quad[j] = this.clamp({ x: b.x + nx * t, y: b.y + ny * t });
      focus = { x: (this.quad[i].x + this.quad[j].x) / 2, y: (this.quad[i].y + this.quad[j].y) / 2 };
    }
    this.draw();
    this.showLoupe(focus, x, y);
  }
  async up(e) {
    if (!this.drag) return;
    const d = this.drag; this.drag = null;
    this.loupe.style.display = 'none';
    this.draw();
    if (!this.onSnap) return;
    const idx = d.corner != null ? [d.corner] : [d.edge, (d.edge + 1) % 4];
    try {
      const before = this.quad.map(p => ({ ...p }));
      const snapped = await this.onSnap(before);
      if (!snapped || this.drag) return;
      const lim = 22 / this.s; // only small corrections, in image pixels
      let changed = false;
      for (const i of idx) {
        const p = snapped[i];
        if (Math.hypot(p.x - before[i].x, p.y - before[i].y) < lim && this.quad[i].x === before[i].x && this.quad[i].y === before[i].y) {
          this.quad[i] = this.clamp(p); changed = true;
        }
      }
      if (changed) this.draw();
    } catch (err) { /* snapping is optional */ }
  }
  showLoupe(p, fx, fy) {
    const L = this.loupe, size = 120, zoom = 2.6;
    // keep the loupe away from the finger
    const left = fx < this.sw / 2 ? this.sw - size - 14 : 14;
    L.style.left = left + 'px'; L.style.top = '14px'; L.style.display = 'block';
    const c = this.lctx, W = L.width, k = W / size; // canvas px per css px
    const srcSize = size / (this.s * zoom); // image px shown
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.fillStyle = '#000'; c.fillRect(0, 0, W, W);
    c.imageSmoothingQuality = 'high';
    const sx = p.x - srcSize / 2, sy = p.y - srcSize / 2;
    try { c.drawImage(this.img, sx * this.natScaleX(), sy * this.natScaleY(), srcSize * this.natScaleX(), srcSize * this.natScaleY(), 0, 0, W, W); } catch (e) { /* ignore */ }
    // quad lines inside the loupe
    const f = W / srcSize;
    c.beginPath();
    this.quad.forEach((q, i) => { const x = (q.x - sx) * f, y = (q.y - sy) * f; i ? c.lineTo(x, y) : c.moveTo(x, y); });
    c.closePath(); c.lineWidth = 2 * k; c.strokeStyle = '#3ddc84'; c.stroke();
    c.beginPath(); c.moveTo(W / 2 - 10 * k, W / 2); c.lineTo(W / 2 + 10 * k, W / 2); c.moveTo(W / 2, W / 2 - 10 * k); c.lineTo(W / 2, W / 2 + 10 * k);
    c.lineWidth = 1.5 * k; c.strokeStyle = '#fff'; c.stroke();
  }
  // the <img> natural size can differ from the analysed size (e.g. very large photos are reduced in the worker)
  natScaleX() { return (this.img.naturalWidth || this.iw) / this.iw; }
  natScaleY() { return (this.img.naturalHeight || this.ih) / this.ih; }
  close() { this.url = null; this.img.removeAttribute('src'); this.quad = null; }
}
