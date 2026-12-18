/* Edit screen: Crop, Rotate, Filter, Adjust, Text, Date, Sign, Erase, Draw, Marker, Undo/Redo. */
import { $, uid, icon, esc, toast, Nav, showScreen, confirmDlg, promptDlg } from './ui.js';
import { composeTo, bitmap, textBox, imgBox, emptyEdits, rotateEdits, hasEdits } from './compose.js';

const PEN_COLORS = ['#111111', '#1a56db', '#d93025', '#0f9d58'];
const HL_COLORS = ['#ffe94d', '#9cf59a', '#ff9ecf', '#8fd3ff'];
const TEXT_COLORS = ['#111111', '#1a56db', '#d93025', '#0f9d58', '#ffffff'];
const clone = o => JSON.parse(JSON.stringify(o));

export class Editor {
  constructor(host) {
    this.host = host;
    this.stage = $('#edStage');
    this.cv = $('#edCanvas');
    this.ctx = this.cv.getContext('2d');
    this.panel = $('#edPanel');
    this.pointers = new Map();
    this.pen = { pen: { color: PEN_COLORS[0], size: 0.006 }, hl: { color: HL_COLORS[0], size: 0.03 }, erase: { size: 0.03 } };
    this.textColor = TEXT_COLORS[0];
    this.cv.addEventListener('pointerdown', e => this.down(e));
    this.cv.addEventListener('pointermove', e => this.move(e));
    this.cv.addEventListener('pointerup', e => this.up(e));
    this.cv.addEventListener('pointercancel', e => this.up(e));
    $('#edTools').addEventListener('click', e => { const b = e.target.closest('[data-tool]'); if (b) this.toolClick(b.dataset.tool); });
    $('#edUndo').onclick = () => this.doUndo();
    $('#edRedo').onclick = () => this.doRedo();
    $('#edDone').onclick = () => this.save();
    $('#edBack').onclick = () => Nav.back();
    window.addEventListener('resize', () => { if (this.page) { this.layout(); this.draw(); } });
  }

  /* ---------- open / close ---------- */
  async open(page, opts = {}) {
    this.page = page;
    this.edits = clone(page.edits || emptyEdits());
    if (!this.edits.adj) this.edits.adj = { b: 0, c: 0 };
    this.assets = Object.assign({}, page.assets || {});
    this.undo = []; this.redo = [];
    this.dirty = false; this.closing = false;
    this.tool = null; this.sel = null; this.panelName = null;
    this.panel.classList.add('hidden');
    showScreen('edit');
    Nav.push('edit', () => this.onPop());
    this.updateTools();
    await this.loadBase();
    if (opts.addImage) await this.addImageBlob(opts.addImage, 0.6);
    if (opts.panel) this.toolClick(opts.panel);
  }
  async loadBase() {
    if (this.page.busy && this.host.waitPage) await this.host.waitPage(this.page);
    this.base = await bitmap(this.page.out);
    if (!this.base) { toast('Page is not ready yet'); return; }
    this.W = this.base.width; this.H = this.base.height;
    // small copy for colour sampling (eraser)
    const s = Math.min(1, 700 / Math.max(this.W, this.H));
    const sm = new OffscreenCanvas(Math.round(this.W * s), Math.round(this.H * s));
    sm.getContext('2d').drawImage(this.base, 0, 0, sm.width, sm.height);
    this.sample = { c: sm.getContext('2d', { willReadFrequently: true }), w: sm.width, h: sm.height };
    this.layout();
    this.draw();
  }
  onPop() {
    if (this.dirty && !this.closing) {
      Nav.push('edit', () => this.onPop()); // stay; ask first
      confirmDlg('Discard changes?', 'Your edits on this page will be lost.', 'Discard', true).then(ok => {
        if (ok) { this.closing = true; Nav.back(); }
      });
      return;
    }
    this.closePanel(true);
    this.page = null; this.base = null;
    this.host.closed();
  }
  async save() {
    this.commitSel();
    const p = this.page;
    // keep only images still in use
    const used = new Set(this.edits.items.filter(i => i.type === 'img').map(i => i.asset));
    const assets = {}; used.forEach(id => { if (this.assets[id]) assets[id] = this.assets[id]; });
    p.edits = hasEdits(this.edits) ? this.edits : null;
    p.assets = assets;
    this.closing = true;
    const levels = this.panelName ? 2 : 1;
    this.closePanel(true);
    await this.host.saveEdits(p);
    Nav.back(levels);
  }

  /* ---------- undo / redo ---------- */
  snap() { this.undo.push(JSON.stringify(this.edits)); if (this.undo.length > 60) this.undo.shift(); this.redo = []; this.dirty = true; this.updateTools(); }
  doUndo() {
    if (!this.undo.length) return;
    this.redo.push(JSON.stringify(this.edits));
    this.edits = JSON.parse(this.undo.pop());
    this.sel = null; this.dirty = true; this.refreshPanel(); this.updateTools(); this.draw();
  }
  doRedo() {
    if (!this.redo.length) return;
    this.undo.push(JSON.stringify(this.edits));
    this.edits = JSON.parse(this.redo.pop());
    this.sel = null; this.dirty = true; this.refreshPanel(); this.updateTools(); this.draw();
  }
  updateTools() {
    $('#edUndo').disabled = !this.undo.length;
    $('#edRedo').disabled = !this.redo.length;
    document.querySelectorAll('#edTools [data-tool]').forEach(b => b.classList.toggle('on', b.dataset.tool === this.tool || b.dataset.tool === this.panelName));
  }

  /* ---------- layout / drawing ---------- */
  layout() {
    if (!this.base) return;
    const r = this.stage.getBoundingClientRect();
    const pad = 12;
    const s = Math.min((r.width - pad * 2) / this.W, (r.height - pad * 2) / this.H);
    this.cw = Math.max(10, Math.round(this.W * s)); this.ch = Math.max(10, Math.round(this.H * s));
    this.dpr = window.devicePixelRatio || 1;
    Object.assign(this.cv.style, { width: this.cw + 'px', height: this.ch + 'px', left: Math.round((r.width - this.cw) / 2) + 'px', top: Math.round((r.height - this.ch) / 2) + 'px' });
    this.cv.width = Math.round(this.cw * this.dpr); this.cv.height = Math.round(this.ch * this.dpr);
  }
  draw() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(async () => {
      this.raf = 0;
      if (!this.base) return;
      const c = this.ctx, W = this.cv.width, H = this.cv.height;
      c.setTransform(1, 0, 0, 1, 0, 0);
      c.clearRect(0, 0, W, H);
      await composeTo(c, this.base, this.edits, this.assets, W, H);
      if (this.sel) this.drawSel(c, W, H);
    });
  }
  itemBox(it, W, H) {
    if (it.type === 'text') { const b = textBox(this.ctx, it, W, H); return { w: b.w + 10 * this.dpr, h: b.h + 6 * this.dpr }; }
    const b = imgBox(it, W, H); return { w: b.w, h: b.h };
  }
  drawSel(c, W, H) {
    const it = this.sel, b = this.itemBox(it, W, H), d = this.dpr;
    c.save();
    c.translate(it.x * W, it.y * H); c.rotate((it.angle || 0) * Math.PI / 180);
    c.setLineDash([6 * d, 4 * d]); c.lineWidth = 1.5 * d; c.strokeStyle = '#ff5a52';
    c.strokeRect(-b.w / 2, -b.h / 2, b.w, b.h);
    c.setLineDash([]);
    // delete (top-left) and resize (bottom-right) handles
    c.fillStyle = '#d93025'; c.beginPath(); c.arc(-b.w / 2, -b.h / 2, 11 * d, 0, Math.PI * 2); c.fill();
    c.strokeStyle = '#fff'; c.lineWidth = 2 * d; c.beginPath();
    c.moveTo(-b.w / 2 - 4 * d, -b.h / 2 - 4 * d); c.lineTo(-b.w / 2 + 4 * d, -b.h / 2 + 4 * d);
    c.moveTo(-b.w / 2 + 4 * d, -b.h / 2 - 4 * d); c.lineTo(-b.w / 2 - 4 * d, -b.h / 2 + 4 * d); c.stroke();
    c.fillStyle = '#ff5a52'; c.beginPath(); c.arc(b.w / 2, b.h / 2, 11 * d, 0, Math.PI * 2); c.fill();
    c.strokeStyle = '#fff'; c.beginPath(); c.moveTo(b.w / 2 - 4 * d, b.h / 2 + 4 * d); c.lineTo(b.w / 2 + 4 * d, b.h / 2 - 4 * d); c.stroke();
    c.restore();
  }

  /* ---------- pointer input ---------- */
  pt(e) { const r = this.cv.getBoundingClientRect(); return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height, sx: e.clientX, sy: e.clientY }; }
  local(it, p) {
    // point (normalised) -> item-local pixels in canvas space
    const W = this.cv.width, H = this.cv.height;
    const dx = (p.x - it.x) * W, dy = (p.y - it.y) * H, a = -(it.angle || 0) * Math.PI / 180;
    return { x: dx * Math.cos(a) - dy * Math.sin(a), y: dx * Math.sin(a) + dy * Math.cos(a) };
  }
  hitItem(p) {
    const W = this.cv.width, H = this.cv.height, R = 22 * this.dpr;
    if (this.sel) {
      const b = this.itemBox(this.sel, W, H), l = this.local(this.sel, p);
      if (Math.hypot(l.x + b.w / 2, l.y + b.h / 2) < R) return { item: this.sel, handle: 'del' };
      if (Math.hypot(l.x - b.w / 2, l.y - b.h / 2) < R) return { item: this.sel, handle: 'size' };
    }
    const items = this.edits.items;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.type !== 'text' && it.type !== 'img') continue;
      const b = this.itemBox(it, W, H), l = this.local(it, p), m = 6 * this.dpr;
      if (Math.abs(l.x) <= b.w / 2 + m && Math.abs(l.y) <= b.h / 2 + m) return { item: it };
    }
    return null;
  }
  down(e) {
    if (!this.base) return;
    this.cv.setPointerCapture(e.pointerId);
    const p = this.pt(e);
    this.pointers.set(e.pointerId, p);
    if (this.pointers.size === 2 && this.sel && this.g) {
      const [a, b] = [...this.pointers.values()];
      this.g = { pinch: true, d0: Math.hypot(a.sx - b.sx, a.sy - b.sy), size0: this.sel.type === 'text' ? this.sel.size : this.sel.w, before: this.g.before };
      return;
    }
    if (this.pointers.size > 1) return;
    if (this.tool === 'pen' || this.tool === 'hl' || this.tool === 'erase') {
      const conf = this.pen[this.tool];
      this.snap();
      const s = { type: 'stroke', mode: this.tool, color: this.tool === 'erase' ? this.sampleColor(p) : conf.color, w: conf.size, pts: [[p.x, p.y]] };
      (this.tool === 'erase' ? this.edits.erase : this.edits.items).push(s);
      this.g = { stroke: s, last: p };
      this.draw();
      return;
    }
    const h = this.hitItem(p);
    if (!h) { if (this.sel) { this.sel = null; this.refreshPanel(); this.draw(); } this.g = null; return; }
    const before = JSON.stringify(this.edits);
    if (h.handle === 'del') { this.snap(); this.edits.items.splice(this.edits.items.indexOf(h.item), 1); this.sel = null; this.refreshPanel(); this.draw(); this.g = null; return; }
    const wasSel = this.sel === h.item;
    this.sel = h.item;
    this.refreshPanel();
    this.g = { item: h.item, mode: h.handle === 'size' ? 'size' : 'move', start: p, x0: h.item.x, y0: h.item.y, before, moved: false, wasSel,
      size0: h.item.type === 'text' ? h.item.size : h.item.w, r0: Math.hypot((p.x - h.item.x) * this.cw, (p.y - h.item.y) * this.ch) };
    this.draw();
  }
  move(e) {
    if (!this.pointers.has(e.pointerId)) return;
    const p = this.pt(e);
    this.pointers.set(e.pointerId, p);
    const g = this.g;
    if (!g) return;
    if (g.pinch) {
      if (this.pointers.size < 2 || !this.sel) return;
      const [a, b] = [...this.pointers.values()];
      const k = Math.hypot(a.sx - b.sx, a.sy - b.sy) / (g.d0 || 1);
      this.setSize(this.sel, g.size0 * k);
      this.draw(); return;
    }
    if (g.stroke) {
      if (Math.hypot((p.x - g.last.x) * this.cw, (p.y - g.last.y) * this.ch) < 1.5) return;
      g.stroke.pts.push([+p.x.toFixed(5), +p.y.toFixed(5)]); g.last = p;
      this.draw(); return;
    }
    if (g.item) {
      if (Math.hypot(p.sx - g.start.sx, p.sy - g.start.sy) > 4) g.moved = true;
      if (g.mode === 'move') {
        g.item.x = Math.max(0, Math.min(1, g.x0 + p.x - g.start.x));
        g.item.y = Math.max(0, Math.min(1, g.y0 + p.y - g.start.y));
      } else {
        const r = Math.hypot((p.x - g.item.x) * this.cw, (p.y - g.item.y) * this.ch);
        this.setSize(g.item, g.size0 * r / (g.r0 || 1));
      }
      this.draw();
    }
  }
  up(e) {
    this.pointers.delete(e.pointerId);
    const g = this.g;
    if (!g || this.pointers.size) return;
    this.g = null;
    if (g.item || g.pinch) {
      const now = JSON.stringify(this.edits);
      if (g.before && now !== g.before) {
        this.undo.push(g.before); this.redo = []; this.dirty = true; this.updateTools();
      } else if (g.item && !g.moved && g.wasSel && g.item.type === 'text') this.editText(g.item);
      this.refreshPanel();
    }
  }
  setSize(it, v) {
    if (it.type === 'text') it.size = Math.max(0.012, Math.min(0.4, v));
    else it.w = Math.max(0.04, Math.min(1.5, v));
  }
  commitSel() { this.sel = null; }
  sampleColor(p) {
    const S = this.sample, x = Math.round(p.x * S.w), y = Math.round(p.y * S.h), r = 8;
    const x0 = Math.max(0, x - r), y0 = Math.max(0, y - r);
    const d = S.c.getImageData(x0, y0, Math.min(S.w - x0, r * 2 + 1), Math.min(S.h - y0, r * 2 + 1)).data;
    const px = [];
    for (let i = 0; i < d.length; i += 4) px.push([d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11, d[i], d[i + 1], d[i + 2]]);
    px.sort((a, b) => b[0] - a[0]);
    const top = px.slice(0, Math.max(1, Math.round(px.length * 0.3)));
    const avg = k => Math.round(top.reduce((s, q) => s + q[k], 0) / top.length);
    return `rgb(${avg(1)},${avg(2)},${avg(3)})`;
  }

  /* ---------- tools ---------- */
  async toolClick(t) {
    this.sel = null;
    if (t === 'crop') { this.closePanel(); await this.host.crop(this.page); await this.loadBase(); return; }
    if (t === 'rotate') {
      this.closePanel();
      rotateEdits(this.edits, 1);
      this.undo.forEach((u, i) => { this.undo[i] = JSON.stringify(rotateEdits(JSON.parse(u), 1)); });
      this.redo.forEach((u, i) => { this.redo[i] = JSON.stringify(rotateEdits(JSON.parse(u), 1)); });
      await this.host.rotate(this.page);
      await this.loadBase(); return;
    }
    if (t === 'text' || t === 'date') {
      this.setTool(null);
      let text;
      if (t === 'date') {
        const d = new Date();
        text = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
      } else {
        const r = await promptDlg('Add text', '', 'Type Bangla or English', 'Add');
        if (!r || !r.value) return;
        text = r.value;
      }
      this.snap();
      const it = { type: 'text', text, x: 0.5, y: 0.5, size: 0.045, color: this.textColor, angle: 0 };
      this.edits.items.push(it);
      this.sel = it;
      this.openPanel('text');
      this.draw();
      return;
    }
    if (t === 'pen' || t === 'hl' || t === 'erase') {
      if (this.tool === t) { this.setTool(null); this.closePanel(); return; }
      this.setTool(t); this.openPanel(t); return;
    }
    // panels: filter / adjust / sign
    this.setTool(null);
    if (this.panelName === t) { this.closePanel(); return; }
    this.openPanel(t);
  }
  setTool(t) { this.tool = t; this.cv.style.cursor = t ? 'crosshair' : 'default'; this.updateTools(); }

  openPanel(name) {
    const wasOpen = !!this.panelName;
    this.panelName = name;
    this.panel.classList.remove('hidden');
    if (wasOpen) Nav.replaceTop('edpanel', () => this.closePanel(true));
    else Nav.push('edpanel', () => this.closePanel(true));
    this.refreshPanel();
    this.updateTools();
    requestAnimationFrame(() => { this.layout(); this.draw(); });
  }
  closePanel(fromNav) {
    if (!this.panelName) return;
    this.panelName = null;
    if (this.tool) this.setTool(null);
    this.panel.classList.add('hidden');
    this.panel.innerHTML = '';
    this.updateTools();
    if (!fromNav) Nav.back();
    requestAnimationFrame(() => { if (this.page) { this.layout(); this.draw(); } });
  }
  refreshPanel() {
    let name = this.panelName;
    if (this.sel && !this.tool) {
      const want = this.sel.type === 'text' ? 'text' : 'img';
      if (name !== want) { this.openPanel(want); return; }
    } else if (!this.sel && (name === 'text' || name === 'img')) { this.closePanel(); return; }
    if (!name) return;
    const P = this.panel;
    const swatches = (cols, cur, attr) => cols.map(c => `<button class="sw${c === cur ? ' on' : ''}" ${attr}="${c}" style="background:${c}"></button>`).join('');
    const slider = (id, label, min, max, val, step = 1) => `<label class="sl"><span>${label}</span><input type="range" id="${id}" min="${min}" max="${max}" step="${step}" value="${val}"></label>`;
    if (name === 'pen' || name === 'hl') {
      const c = this.pen[name];
      P.innerHTML = `<div class="prow">${swatches(name === 'pen' ? PEN_COLORS : HL_COLORS, c.color, 'data-c')}</div>${slider('pSize', 'Size', 1, 40, Math.round(c.size * 1000 / (name === 'pen' ? 1 : 2)))}`;
      P.querySelectorAll('[data-c]').forEach(b => b.onclick = () => { c.color = b.dataset.c; this.refreshPanel(); });
      $('#pSize').oninput = e => { c.size = +e.target.value / 1000 * (name === 'pen' ? 1 : 2); };
    } else if (name === 'erase') {
      const c = this.pen.erase;
      P.innerHTML = `<div class="ptip">Rub over stains, folds or finger marks</div>${slider('pSize', 'Size', 5, 80, Math.round(c.size * 1000))}`;
      $('#pSize').oninput = e => { c.size = +e.target.value / 1000; };
    } else if (name === 'adjust') {
      const a = this.edits.adj;
      P.innerHTML = slider('aB', 'Brightness', -60, 60, a.b) + slider('aC', 'Contrast', -60, 60, a.c) + `<div class="prow"><button class="chip" id="aReset">Reset</button></div>`;
      let snapped = false;
      const upd = () => { if (!snapped) { this.snap(); snapped = true; } a.b = +$('#aB').value; a.c = +$('#aC').value; this.draw(); };
      $('#aB').oninput = upd; $('#aC').oninput = upd;
      $('#aB').onchange = $('#aC').onchange = () => { snapped = false; };
      $('#aReset').onclick = () => { this.snap(); a.b = 0; a.c = 0; this.refreshPanel(); this.draw(); };
    } else if (name === 'text') {
      const it = this.sel;
      if (!it) return;
      P.innerHTML = `<div class="prow">${swatches(TEXT_COLORS, it.color, 'data-c')}
        <button class="chip" id="tEdit">${icon('edit')}Edit</button><button class="chip dng" id="tDel">${icon('trash')}</button></div>
        ${slider('tSize', 'Size', 12, 300, Math.round(it.size * 1000))}`;
      P.querySelectorAll('[data-c]').forEach(b => b.onclick = () => { this.snap(); it.color = b.dataset.c; this.textColor = it.color; this.refreshPanel(); this.draw(); });
      let snapped = false;
      $('#tSize').oninput = e => { if (!snapped) { this.snap(); snapped = true; } it.size = +e.target.value / 1000; this.draw(); };
      $('#tSize').onchange = () => { snapped = false; };
      $('#tEdit').onclick = () => this.editText(it);
      $('#tDel').onclick = () => this.deleteSel();
    } else if (name === 'img') {
      P.innerHTML = `<div class="ptip">Drag to move · drag the green dot or pinch to resize</div><div class="prow"><button class="chip dng" id="iDel">${icon('trash')}Delete</button></div>`;
      $('#iDel').onclick = () => this.deleteSel();
    } else if (name === 'filter') {
      P.innerHTML = `<div class="filters in-panel" id="edFilters"></div>`;
      this.host.filterBar($('#edFilters'), this.page, async () => { await this.loadBase(); });
    } else if (name === 'sign') {
      P.innerHTML = `<div class="signs" id="edSigns"><button class="sign-add" id="sgDraw">${icon('pen')}<span>Draw</span></button><button class="sign-add" id="sgImport">${icon('image')}<span>Import</span></button></div><div class="ptip">Tap a signature to place it. Saved signatures stay for next time.</div>`;
      $('#sgDraw').onclick = () => this.host.drawSign().then(b => b && this.addSign(b));
      $('#sgImport').onclick = () => this.host.importSign().then(b => b && this.addSign(b));
      this.host.listSigns().then(list => {
        const box = $('#edSigns');
        if (!box) return;
        for (const s of list) {
          const el = document.createElement('div');
          el.className = 'sign-item';
          el.innerHTML = `<img alt=""><button class="sign-x" aria-label="Delete">${icon('x')}</button>`;
          el.querySelector('img').src = URL.createObjectURL(s.blob);
          el.querySelector('img').onclick = () => this.addImageBlob(s.blob, 0.35);
          el.querySelector('.sign-x').onclick = async () => {
            if (await confirmDlg('Delete signature?', 'It will be removed from your saved signatures.', 'Delete', true)) { await this.host.deleteSign(s.id); el.remove(); }
          };
          box.appendChild(el);
        }
      });
    }
  }
  async addSign(blob) {
    await this.host.saveSign(blob);
    await this.addImageBlob(blob, 0.35);
  }
  async addImageBlob(blob, w) {
    const bmp = await bitmap(blob);
    if (!bmp || !this.page) return;
    const id = uid();
    this.assets[id] = blob;
    this.snap();
    const it = { type: 'img', asset: id, x: 0.5, y: 0.6, w, ar: bmp.height / bmp.width, angle: 0 };
    this.edits.items.push(it);
    this.sel = it;
    this.refreshPanel();
    this.draw();
  }
  deleteSel() {
    if (!this.sel) return;
    this.snap();
    this.edits.items.splice(this.edits.items.indexOf(this.sel), 1);
    this.sel = null;
    this.refreshPanel(); this.draw();
  }
  async editText(it) {
    const r = await promptDlg('Edit text', it.text, 'Type Bangla or English', 'OK');
    if (r && r.value && r.value !== it.text) { this.snap(); it.text = r.value; this.draw(); }
  }
}

/* Finger signature pad. Resolves with a transparent PNG Blob (or null). */
export function signaturePad() {
  return new Promise(resolve => {
    const wrap = $('#signPad'), cv = $('#signCanvas'), ctx = cv.getContext('2d');
    let color = '#111111', strokes = [], cur = null, done = false;
    wrap.classList.remove('hidden');
    const fit = () => {
      const r = cv.getBoundingClientRect(), d = window.devicePixelRatio || 1;
      cv.width = Math.round(r.width * d); cv.height = Math.round(r.height * d);
      redraw();
    };
    const redraw = () => {
      ctx.clearRect(0, 0, cv.width, cv.height);
      const d = window.devicePixelRatio || 1;
      for (const s of strokes) {
        ctx.strokeStyle = s.c; ctx.lineWidth = 3.2 * d; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
        ctx.beginPath();
        s.p.forEach((q, i) => i ? ctx.lineTo(q[0] * d, q[1] * d) : ctx.moveTo(q[0] * d, q[1] * d));
        if (s.p.length === 1) ctx.lineTo(s.p[0][0] * d + 0.1, s.p[0][1] * d);
        ctx.stroke();
      }
    };
    const pos = e => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    cv.onpointerdown = e => { cv.setPointerCapture(e.pointerId); cur = { c: color, p: [pos(e)] }; strokes.push(cur); redraw(); };
    cv.onpointermove = e => { if (cur) { cur.p.push(pos(e)); redraw(); } };
    cv.onpointerup = cv.onpointercancel = () => { cur = null; };
    wrap.querySelectorAll('[data-sc]').forEach(b => b.onclick = () => {
      color = b.dataset.sc;
      wrap.querySelectorAll('[data-sc]').forEach(x => x.classList.toggle('on', x === b));
    });
    $('#signClear').onclick = () => { strokes = []; redraw(); };
    const finish = (val) => {
      if (done) return; done = true;
      wrap.classList.add('hidden');
      resolve(val);
    };
    Nav.push('signpad', () => finish(null));
    $('#signCancel').onclick = () => Nav.back();
    $('#signSave').onclick = async () => {
      if (!strokes.length) { toast('Draw your signature first'); return; }
      // trim to the ink
      const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
      let x0 = cv.width, y0 = cv.height, x1 = 0, y1 = 0;
      for (let y = 0; y < cv.height; y++) for (let x = 0; x < cv.width; x++) if (d[(y * cv.width + x) * 4 + 3] > 10) {
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
      const m = 6;
      x0 = Math.max(0, x0 - m); y0 = Math.max(0, y0 - m); x1 = Math.min(cv.width - 1, x1 + m); y1 = Math.min(cv.height - 1, y1 + m);
      const out = new OffscreenCanvas(x1 - x0 + 1, y1 - y0 + 1);
      out.getContext('2d').drawImage(cv, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
      const blob = await out.convertToBlob({ type: 'image/png' });
      const val = blob;
      done = false;
      // close through Back so history stays in step, then resolve with the image
      const prevFinish = finish;
      Nav.stack[Nav.stack.length - 1].onPop = () => prevFinish(val);
      Nav.back();
    };
    requestAnimationFrame(fit);
  });
}
