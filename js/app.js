/* Cam Scanner - main app controller */
import { $, uid, icon, esc, fmtSize, fmtDate, toast, Nav, showScreen, confirmDlg, promptDlg, menuDlg, infoDlg } from './ui.js';
import { DB } from './db.js';
import { ImgWorker } from './imgworker.js';
import { Camera } from './camera.js';
import { CropEditor } from './crop.js';

const FILTERS = [['original', 'Original'], ['magic', 'Magic'], ['gray', 'Gray'], ['bw', 'B&W']];
const ls = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } }
};

const S = {
  doc: null,
  pages: new Map(),
  mode: ls.get('mode', 'batch'),
  auto: ls.get('auto', '1') === '1',
  filter: ls.get('filter', 'magic'),
  cur: 0,            // page index in page view
  insertAt: null,    // where new pages go (null = end)
  camFrom: 'home'
};

/* ---------- workers ---------- */
let proc = null, live = null;
const procW = () => proc || (proc = new ImgWorker('proc'));
const liveW = () => live || (live = new ImgWorker('live'));

/* ---------- object URLs ---------- */
const urls = new Map();
function urlFor(key, blob) {
  const old = urls.get(key);
  if (old && old.blob === blob) return old.url;
  if (old) URL.revokeObjectURL(old.url);
  if (!blob) { urls.delete(key); return ''; }
  const url = URL.createObjectURL(blob);
  urls.set(key, { blob, url });
  return url;
}
function dropUrls(id) { for (const k of [...urls.keys()]) if (k.endsWith(':' + id)) { URL.revokeObjectURL(urls.get(k).url); urls.delete(k); } }

/* ---------- processing queue (one heavy job at a time) ---------- */
let chain = Promise.resolve();
function enqueue(fn) { const p = chain.then(fn); chain = p.catch(() => {}); return p; }

function savePage(p) {
  const { busy, ...rec } = p;
  return DB.putPage(rec).catch(e => toast('Storage error: ' + e.message));
}
async function analyzePage(page) {
  const r = await procW().call('analyze', { key: page.id, blob: page.src, portrait: page.portrait });
  if (r.blob) page.src = r.blob;
  page.sw = r.w; page.sh = r.h;
  page.autoQuad = r.quad;
  if (!page.quad) page.quad = r.quad;
}
async function renderPage(page) {
  const r = await procW().call('render', { key: page.id, blob: page.src, quad: page.quad, filter: page.filter, rot: page.rot });
  page.out = r.blob; page.thumb = r.thumb; page.w = r.w; page.h = r.h;
}
function processPage(page, analyze) {
  page.busy = true; refreshPage(page);
  return enqueue(async () => {
    try {
      if (analyze || page.sw == null) await analyzePage(page);
      await renderPage(page);
    } catch (e) {
      console.error(e);
      toast('Could not process page: ' + e.message, 3500);
    } finally {
      page.busy = false;
      await savePage(page);
      refreshPage(page);
    }
  });
}

/* ---------- documents ---------- */
function newDoc() {
  S.doc = { id: uid(), name: '', created: Date.now(), updated: Date.now(), pages: [] };
  S.pages.clear();
}
async function loadDoc(id) {
  const d = await DB.getDoc(id);
  if (!d) throw new Error('Document not found');
  S.doc = d; S.pages.clear();
  for (const pid of d.pages) { const p = await DB.getPage(pid); if (p) S.pages.set(pid, p); }
  d.pages = d.pages.filter(pid => S.pages.has(pid));
}
async function addPage(blob, extra = {}) {
  const p = Object.assign({ id: uid(), docId: S.doc.id, src: blob, srcSize: blob.size, quad: null, filter: S.filter, rot: 0, out: null, thumb: null }, extra);
  const at = S.insertAt == null ? S.doc.pages.length : Math.min(S.insertAt, S.doc.pages.length);
  S.doc.pages.splice(at, 0, p.id);
  if (S.insertAt != null) S.insertAt++;
  S.pages.set(p.id, p);
  await savePage(p);
  await DB.putDoc(S.doc);
  return p;
}
function docSize(doc, pages) {
  let n = 0; doc.pages.forEach(id => { const p = pages.get(id); if (p && p.out) n += p.out.size; }); return n;
}

/* ================= HOME ================= */
async function renderHome() {
  const list = $('#docList');
  const q = ($('#homeSearchInput').value || '').trim().toLowerCase();
  let docs = [];
  try { docs = await DB.allDocs(); } catch (e) { list.innerHTML = `<div class="empty">Storage is not available.<br>${esc(e.message)}</div>`; return; }
  docs = docs.filter(d => d.pages.length);
  const shown = docs.filter(d => !q || (d.name || 'Untitled').toLowerCase().includes(q));
  if (!shown.length) {
    list.innerHTML = q ? `<div class="empty">No match</div>` :
      `<div class="empty">${icon('scan')}<p>No scans yet.<br>Tap the camera button to scan a document.</p></div>`;
    return;
  }
  list.innerHTML = shown.map(d => `<div class="doc-item" data-id="${d.id}">
      <img alt="" data-thumb="${d.pages[0]}">
      <div class="meta"><div class="name">${esc(d.name || 'Untitled')}</div>
      <div class="sub">${d.pages.length} page${d.pages.length > 1 ? 's' : ''} · ${fmtDate(d.updated)}</div></div>
      <button class="ib" data-more="${d.id}" aria-label="Menu">${icon('more')}</button></div>`).join('');
  for (const img of list.querySelectorAll('img[data-thumb]')) {
    DB.getPage(img.dataset.thumb).then(p => { if (p && (p.thumb || p.src)) img.src = urlFor('home:' + p.id, p.thumb || p.src); });
  }
}
$('#docList').addEventListener('click', async (e) => {
  const more = e.target.closest('[data-more]');
  if (more) {
    const doc = await DB.getDoc(more.dataset.more);
    const v = await menuDlg([{ icon: 'edit', label: 'Rename', value: 'rename' }, { icon: 'trash', label: 'Delete', value: 'delete' }]);
    if (v === 'rename') {
      const r = await promptDlg('Rename', doc.name || '', 'File name');
      if (r && r.value) { doc.name = r.value; await DB.putDoc(doc); renderHome(); }
    } else if (v === 'delete') {
      if (await confirmDlg('Delete document?', `"${doc.name || 'Untitled'}" with ${doc.pages.length} page(s) will be deleted. This cannot be undone.`, 'Delete', true)) {
        await DB.deleteDoc(doc); toast('Deleted'); renderHome();
      }
    }
    return;
  }
  const item = e.target.closest('.doc-item');
  if (item) {
    try { await loadDoc(item.dataset.id); openDocScreen(); } catch (err) { toast(err.message); }
  }
});
$('#homeSearchBtn').onclick = () => {
  const bar = $('#homeSearch');
  if (bar.classList.contains('hidden')) {
    bar.classList.remove('hidden'); $('#homeSearchInput').focus();
    Nav.push('search', () => { bar.classList.add('hidden'); $('#homeSearchInput').value = ''; renderHome(); });
  } else Nav.back();
};
$('#homeSearchInput').addEventListener('input', renderHome);
$('#homeScan').onclick = () => { newDoc(); S.insertAt = null; openCamera('home', S.mode === 'single' ? 'batch' : S.mode); };
$('#homeSingle').onclick = () => { newDoc(); S.insertAt = null; openCamera('home', 'single'); };
$('#homeImport').onclick = () => { newDoc(); S.insertAt = null; pickImages('home'); };

/* ================= CAMERA ================= */
const video = $('#camVideo'), overlay = $('#camOverlay');
const cam = new Camera(video);
const octx = overlay.getContext('2d');
const frameCanvas = document.createElement('canvas');
const fctx = frameCanvas.getContext('2d', { willReadFrequently: true });
const C = { on: false, busy: false, shown: null, target: null, miss: 0, hist: [], steadyStart: 0, armed: true, lastCapQuad: null, capturing: false, loopTimer: 0, raf: 0 };

async function openCamera(from, mode) {
  S.camFrom = from;
  if (mode) setMode(mode);
  showScreen('camera');
  Nav.push('camera', closeCamera);
  updateCamThumb();
  updateAutoBtn();
  if (ls.get('camAsked', '') !== '1') {
    const ok = await confirmDlg('Camera access', 'Cam Scanner uses the camera only to scan your documents. Photos never leave your phone.', 'Continue');
    if (!ok) { Nav.back(); return; }
    ls.set('camAsked', '1');
  }
  if (Nav.top() !== 'camera') return;
  await startCamera();
}
async function startCamera() {
  setHint('Starting camera…');
  try {
    await cam.start();
  } catch (e) {
    const msg = e.name === 'NotAllowedError' || e.name === 'SecurityError'
      ? 'Camera permission is blocked. Allow it in phone Settings › Apps › Cam Scanner › Permissions, then try again.'
      : e.name === 'NotFoundError' ? 'No camera was found on this phone.'
        : e.name === 'NotReadableError' ? 'The camera is being used by another app. Close that app and try again.'
          : 'The camera could not start (' + (e.message || e.name) + ').';
    setHint('Camera not available');
    await infoDlg('Camera problem', `<p>${esc(msg)}</p><p>You can still use Import to scan photos from your gallery.</p>`);
    if (Nav.top() === 'camera') Nav.back();
    return;
  }
  if (Nav.top() !== 'camera' || document.hidden) { cam.stop(); return; }
  $('#camTorch').classList.toggle('hidden', !cam.canFlash);
  updateTorchBtn();
  C.on = true; C.shown = null; C.target = null; C.hist = []; C.armed = true;
  liveW();
  setHint('Looking for document…');
  liveLoop();
  drawLoop();
}
function stopCamera() {
  C.on = false;
  clearTimeout(C.loopTimer); cancelAnimationFrame(C.raf);
  cam.stop();
  octx.clearRect(0, 0, overlay.width, overlay.height);
  setRing(0);
}
function closeCamera() {
  stopCamera();
  if (S.camFrom === 'home') {
    if (S.doc && S.doc.pages.length) openDocScreen(); else { showScreen('home'); renderHome(); }
  } else if (S.camFrom === 'page') { showScreen('page'); showPage(); } else { showScreen('doc'); renderDoc(); }
}
document.addEventListener('visibilitychange', () => {
  if (Nav.top() !== 'camera') return;
  if (document.hidden) { if (C.on) stopCamera(); } else if (!C.on) startCamera();
});

function setHint(t) { $('#camHint').textContent = t; }
function setRing(p) { $('#camShutter circle').style.strokeDashoffset = String(226 * (1 - Math.max(0, Math.min(1, p)))); }
function setMode(m) {
  S.mode = m; ls.set('mode', m);
  document.querySelectorAll('#camModes button').forEach(b => b.classList.toggle('on', b.dataset.mode === m));
}
function updateAutoBtn() {
  const b = $('#camAuto');
  b.classList.toggle('on', S.auto);
  b.querySelector('use').setAttribute('href', S.auto ? '#i-auto' : '#i-hand');
  b.querySelector('span').textContent = S.auto ? 'Auto' : 'Manual';
}
function updateTorchBtn() {
  const b = $('#camTorch');
  b.classList.toggle('on', cam.torch);
  b.querySelector('use').setAttribute('href', cam.torch ? '#i-flash' : '#i-flashoff');
}
function updateCamThumb() {
  const n = S.doc ? S.doc.pages.length : 0;
  const t = $('#camThumb');
  t.querySelector('.badge').textContent = n;
  t.classList.toggle('hidden', n === 0);
  if (n) {
    const p = S.pages.get(S.doc.pages[S.insertAt == null ? n - 1 : Math.max(0, S.insertAt - 1)]);
    if (p) t.querySelector('img').src = urlFor('cam:' + p.id, p.thumb || p.src);
  }
}
$('#camClose').onclick = () => Nav.back();
$('#camDone').onclick = () => Nav.back();
$('#camThumb').onclick = () => Nav.back();
$('#camAuto').onclick = () => { S.auto = !S.auto; ls.set('auto', S.auto ? '1' : '0'); updateAutoBtn(); toast(S.auto ? 'Auto capture on' : 'Auto capture off'); };
$('#camTorch').onclick = async () => { await cam.setTorch(!cam.torch); updateTorchBtn(); };
$('#camModes').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { setMode(b.dataset.mode); toast(b.dataset.mode === 'batch' ? 'Batch: scan many pages' : 'Single: scan one page and adjust'); } });
$('#camShutter').onclick = () => capture('manual');

function liveLoop() {
  if (!C.on) return;
  if (C.busy || C.capturing || Nav.top() !== 'camera' || video.readyState < 2 || !video.videoWidth) {
    C.loopTimer = setTimeout(liveLoop, 60); return;
  }
  const vw = video.videoWidth, vh = video.videoHeight;
  const s = Math.min(1, 560 / Math.max(vw, vh));
  const w = Math.round(vw * s), h = Math.round(vh * s);
  if (frameCanvas.width !== w || frameCanvas.height !== h) { frameCanvas.width = w; frameCanvas.height = h; }
  fctx.drawImage(video, 0, 0, w, h);
  const id = fctx.getImageData(0, 0, w, h);
  C.busy = true;
  liveW().call('detect', { w, h, buf: id.data.buffer }, [id.data.buffer]).then(r => {
    onDetect(r.quad ? r.quad.map(p => ({ x: p.x / s, y: p.y / s })) : null, vw, vh);
  }).catch(() => { onDetect(null, vw, vh); }).finally(() => {
    C.busy = false;
    C.loopTimer = setTimeout(liveLoop, 30);
  });
}
function quadMove(a, b) { let m = 0; for (let i = 0; i < 4; i++) m = Math.max(m, Math.hypot(a[i].x - b[i].x, a[i].y - b[i].y)); return m; }
function onDetect(q, vw, vh) {
  const now = performance.now(), diag = Math.hypot(vw, vh);
  C.vw = vw; C.vh = vh;
  if (!q) {
    if (++C.miss >= 3) { C.target = null; C.hist = []; C.steadyStart = 0; C.armed = true; }
  } else {
    C.miss = 0;
    C.target = q;
    C.hist.push({ t: now, q });
    while (C.hist.length && C.hist[0].t < now - 1200) C.hist.shift();
    if (!C.armed && C.lastCapQuad && quadMove(q, C.lastCapQuad) > diag * 0.12) C.armed = true;
  }
  // steady = the outline has hardly moved for ~1 s
  let steady = false;
  if (q && C.hist.length >= 3) {
    const recent = C.hist.filter(h => h.t >= now - 1000);
    steady = recent.every(h => quadMove(h.q, q) < diag * 0.018);
    if (!steady) C.steadyStart = 0;
    else if (!C.steadyStart) C.steadyStart = now;
  } else C.steadyStart = 0;
  const prog = C.steadyStart ? (now - C.steadyStart) / 1000 : 0;
  if (C.capturing) return;
  if (!q) { setHint(C.armed ? 'Looking for document…' : 'Place the next page'); setRing(0); return; }
  if (S.auto && C.armed) {
    setRing(prog);
    setHint(steady ? 'Hold steady…' : 'Document found');
    if (prog >= 1) capture('auto');
  } else {
    setRing(0);
    setHint(S.auto ? 'Place the next page' : 'Tap the button to scan');
  }
}
function drawLoop() {
  if (!C.on) return;
  C.raf = requestAnimationFrame(drawLoop);
  const r = overlay.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  if (overlay.width !== Math.round(r.width * dpr) || overlay.height !== Math.round(r.height * dpr)) {
    overlay.width = Math.round(r.width * dpr); overlay.height = Math.round(r.height * dpr);
  }
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  octx.clearRect(0, 0, r.width, r.height);
  const t = C.target;
  if (t) {
    if (!C.shown) C.shown = t.map(p => ({ ...p }));
    else C.shown = C.shown.map((p, i) => ({ x: p.x + (t[i].x - p.x) * 0.35, y: p.y + (t[i].y - p.y) * 0.35 }));
  } else C.shown = null;
  if (!C.shown || !C.vw) return;
  const s = Math.min(r.width / C.vw, r.height / C.vh);
  const ox = (r.width - C.vw * s) / 2, oy = (r.height - C.vh * s) / 2;
  const P = C.shown.map(p => ({ x: ox + p.x * s, y: oy + p.y * s }));
  octx.beginPath(); P.forEach((p, i) => i ? octx.lineTo(p.x, p.y) : octx.moveTo(p.x, p.y)); octx.closePath();
  octx.fillStyle = 'rgba(61,220,132,.18)'; octx.fill();
  octx.lineWidth = 3; octx.strokeStyle = '#3ddc84'; octx.lineJoin = 'round'; octx.stroke();
  P.forEach(p => { octx.beginPath(); octx.arc(p.x, p.y, 6, 0, Math.PI * 2); octx.fillStyle = '#3ddc84'; octx.fill(); });
}

async function capture(how) {
  if (C.capturing || !C.on) return;
  C.capturing = true;
  setRing(0);
  const fx = $('#camFlashFx');
  fx.classList.add('go'); setTimeout(() => fx.classList.remove('go'), 60);
  if (navigator.vibrate) try { navigator.vibrate(30); } catch (e) { /* ignore */ }
  setHint('Capturing…');
  try {
    const { blob } = await cam.takePhoto();
    if (!blob) throw new Error('No image');
    const portrait = video.videoHeight > video.videoWidth;
    const page = await addPage(blob, { portrait, filter: S.filter });
    C.armed = false; C.lastCapQuad = C.target; C.steadyStart = 0;
    updateCamThumb();
    if (S.mode === 'single') {
      openCrop(page, {
        from: 'camera',
        onNext: () => { processPage(page); Nav.back(2, () => openPageById(page.id)); },
        onCancel: () => processPage(page)
      });
    } else {
      processPage(page, true);
      setHint(`Page ${S.doc.pages.length} added`);
      toast(`Page ${S.doc.pages.length} added`, 1200);
    }
  } catch (e) {
    toast('Capture failed: ' + (e.message || e), 3000);
  } finally {
    setTimeout(() => { C.capturing = false; }, 600);
  }
}

/* ================= CROP ================= */
const crop = new CropEditor({
  onSnap: async (quad) => {
    const p = cropCtx && cropCtx.page;
    if (!p) return null;
    const r = await procW().call('snap', { key: p.id, blob: p.src, quad });
    return r.quad;
  }
});
let cropCtx = null;
async function openCrop(page, ctx) {
  cropCtx = Object.assign({ page, done: false }, ctx);
  const prev = document.querySelector('.screen.active').id;
  showScreen('crop');
  Nav.push('crop', () => {
    crop.close();
    showScreen(prev);
    const c = cropCtx; cropCtx = null;
    if (c && !c.done && c.onCancel) c.onCancel();
  });
  try {
    if (page.sw == null) await enqueue(() => analyzePage(page));
    if (!cropCtx || cropCtx.page !== page) return;
    await crop.open(urlFor('src:' + page.id, page.src), page.sw, page.sh, page.quad);
    if (!page.autoQuad) toast('No edges found. Drag the corners to the paper.', 3000);
  } catch (e) {
    toast('Could not open image: ' + e.message, 3500);
  }
}
$('#cropBack').onclick = () => Nav.back();
$('#cropAuto').onclick = () => {
  const p = cropCtx && cropCtx.page;
  if (p && p.autoQuad) crop.setQuad(p.autoQuad); else toast('No edges found');
};
$('#cropFull').onclick = () => crop.setQuad(crop.full());
$('#cropOk').onclick = () => {
  if (!cropCtx || !crop.quad) return;
  if (!crop.valid()) { toast('The corners are crossed. Please fix them.'); return; }
  cropCtx.page.quad = crop.quad.map(p => ({ x: p.x, y: p.y }));
  cropCtx.done = true;
  cropCtx.onNext();
};

/* ================= DOCUMENT ================= */
function openDocScreen() {
  showScreen('doc');
  renderDoc();
  Nav.push('doc', onDocBack);
}
async function onDocBack() {
  const doc = S.doc;
  showScreen('home');
  if (doc && doc.pages.length && !doc.name) {
    const r = await promptDlg('Save this scan', '', 'File name', 'Save', 'Discard');
    if (r && r.value) { doc.name = r.value; await DB.putDoc(doc); toast('Saved'); }
    else if (r && r.extra) {
      if (await confirmDlg('Discard scan?', `All ${doc.pages.length} page(s) will be deleted.`, 'Discard', true)) await DB.deleteDoc(doc);
    }
  }
  renderHome();
}
function renderDoc() {
  const doc = S.doc;
  $('#docTitle').textContent = doc.name || 'Untitled';
  const g = $('#docGrid');
  if (!doc.pages.length) { g.innerHTML = `<div class="empty" style="grid-column:1/-1">No pages. Tap Add to scan.</div>`; return; }
  g.innerHTML = doc.pages.map((id, i) => {
    const p = S.pages.get(id);
    const src = p ? urlFor('t:' + id, p.thumb || p.src) : '';
    return `<div class="pg" data-id="${id}"><img src="${src}" alt="" draggable="false"><span class="num">${i + 1}</span>${p && p.busy ? '<div class="wait"><div class="spin"></div></div>' : ''}</div>`;
  }).join('');
}
function refreshPage(p) {
  if (!S.doc || p.docId !== S.doc.id) return;
  const active = document.querySelector('.screen.active').id;
  if (active === 'doc') {
    const tile = $(`#docGrid .pg[data-id="${p.id}"]`);
    if (tile) {
      tile.querySelector('img').src = urlFor('t:' + p.id, p.thumb || p.src);
      const w = tile.querySelector('.wait');
      if (p.busy && !w) tile.insertAdjacentHTML('beforeend', '<div class="wait"><div class="spin"></div></div>');
      if (!p.busy && w) w.remove();
    }
  } else if (active === 'page' && S.doc.pages[S.cur] === p.id) showPage();
  else if (active === 'camera') updateCamThumb();
}
$('#docBack').onclick = () => Nav.back();
$('#docAddCam').onclick = () => { S.insertAt = null; openCamera('doc', S.mode); };
$('#docAddImg').onclick = () => { S.insertAt = null; pickImages('doc'); };
$('#docSave').onclick = async () => {
  if (!S.doc.pages.length) { toast('Add a page first'); return; }
  if (!S.doc.name) {
    const r = await promptDlg('File name', '', 'e.g. Bank statement');
    if (!r || !r.value) return;
    S.doc.name = r.value;
  }
  await DB.putDoc(S.doc);
  toast('Saved');
  Nav.back();
};
$('#docMore').onclick = async () => {
  const v = await menuDlg([{ icon: 'edit', label: 'Rename', value: 'rename' }, { icon: 'trash', label: 'Delete document', value: 'delete' }]);
  if (v === 'rename') {
    const r = await promptDlg('Rename', S.doc.name || '', 'File name');
    if (r && r.value) { S.doc.name = r.value; await DB.putDoc(S.doc); renderDoc(); }
  } else if (v === 'delete') {
    if (await confirmDlg('Delete document?', `All ${S.doc.pages.length} page(s) will be deleted. This cannot be undone.`, 'Delete', true)) {
      await DB.deleteDoc(S.doc);
      S.doc.pages = [];
      S.doc.name = 'deleted';
      Nav.back();
    }
  }
};

/* drag to reorder (long-press a page, then move it) */
(() => {
  const g = $('#docGrid');
  let timer = 0, start = null, drag = null, suppressClick = false;
  g.addEventListener('pointerdown', e => {
    const tile = e.target.closest('.pg');
    if (!tile) return;
    start = { x: e.clientX, y: e.clientY, tile, id: e.pointerId };
    timer = setTimeout(() => {
      drag = { tile, from: S.doc.pages.indexOf(tile.dataset.id), over: null };
      tile.classList.add('dragging');
      try { g.setPointerCapture(start.id); } catch (err) { /* ignore */ }
      if (navigator.vibrate) try { navigator.vibrate(20); } catch (err) { /* ignore */ }
    }, 380);
  });
  g.addEventListener('pointermove', e => {
    if (!start) return;
    const dx = e.clientX - start.x, dy = e.clientY - start.y;
    if (!drag) { if (Math.hypot(dx, dy) > 10) { clearTimeout(timer); start = null; } return; }
    drag.tile.style.transform = `translate(${dx}px,${dy}px) scale(1.05)`;
    drag.tile.style.pointerEvents = 'none';
    const el = document.elementFromPoint(e.clientX, e.clientY);
    const over = el && el.closest('.pg');
    if (drag.over && drag.over !== over) drag.over.classList.remove('drop-target');
    drag.over = over && over !== drag.tile ? over : null;
    if (drag.over) drag.over.classList.add('drop-target');
  });
  const end = async () => {
    clearTimeout(timer);
    if (drag) {
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 50);
      const d = drag; drag = null;
      if (d.over) {
        const to = S.doc.pages.indexOf(d.over.dataset.id);
        const [id] = S.doc.pages.splice(d.from, 1);
        S.doc.pages.splice(to, 0, id);
        await DB.putDoc(S.doc);
      }
      renderDoc();
    }
    start = null;
  };
  g.addEventListener('pointerup', end);
  g.addEventListener('pointercancel', end);
  g.addEventListener('touchmove', e => { if (drag) e.preventDefault(); }, { passive: false });
  g.addEventListener('contextmenu', e => e.preventDefault());
  g.addEventListener('click', e => {
    if (suppressClick) return;
    const tile = e.target.closest('.pg');
    if (tile) openPage(S.doc.pages.indexOf(tile.dataset.id));
  });
})();

/* ================= PAGE VIEW ================= */
function openPage(i) {
  S.cur = Math.max(0, Math.min(i, S.doc.pages.length - 1));
  showScreen('page');
  showPage();
  Nav.push('page', () => { closeFilterBar(true); showScreen('doc'); renderDoc(); });
}
function openPageById(id) {
  const i = S.doc.pages.indexOf(id);
  if (i < 0) return;
  if (Nav.top() === 'page') { S.cur = i; showPage(); } else openPage(i);
}
function curPage() { return S.pages.get(S.doc.pages[S.cur]); }
function showPage() {
  const p = curPage();
  if (!p) return;
  $('#pageTitle').textContent = `${S.cur + 1} / ${S.doc.pages.length}`;
  $('#pageImg').src = urlFor('out:' + p.id, p.out || p.src);
  $('#pageBusy').classList.toggle('hidden', !p.busy);
  if (!$('#filterBar').classList.contains('hidden')) markFilter();
}
$('#pageBack').onclick = () => Nav.back();
$('#pageRotate').onclick = () => { const p = curPage(); p.rot = (p.rot + 1) % 4; previews.delete(p.id); processPage(p); };
$('#pageCrop').onclick = () => {
  const p = curPage();
  openCrop(p, { from: 'page', onNext: () => { previews.delete(p.id); processPage(p); Nav.back(); } });
};
$('#pageDelete').onclick = async () => {
  const p = curPage();
  if (!await confirmDlg('Delete this page?', 'This cannot be undone.', 'Delete', true)) return;
  S.doc.pages.splice(S.cur, 1);
  S.pages.delete(p.id);
  await DB.deletePage(p.id);
  await DB.putDoc(S.doc);
  procW().call('drop', { key: p.id }).catch(() => {});
  dropUrls(p.id);
  if (!S.doc.pages.length) { Nav.back(); return; }
  S.cur = Math.min(S.cur, S.doc.pages.length - 1);
  showPage();
};
$('#pageAdd').onclick = async () => {
  const v = await menuDlg([{ icon: 'camplus', label: 'Scan new page', value: 'cam' }, { icon: 'image', label: 'Import new page', value: 'img' }]);
  S.insertAt = S.cur + 1;
  if (v === 'cam') openCamera('page', S.mode);
  else if (v === 'img') pickImages('page');
};
$('#pageInfo').onclick = () => {
  const p = curPage();
  infoDlg('Page info', `<p>Scanned page: <b>${fmtSize(p.out && p.out.size)}</b>${p.w ? ` · ${p.w}×${p.h}` : ''}<br>
    Original photo: <b>${fmtSize(p.src && p.src.size)}</b>${p.sw ? ` · ${p.sw}×${p.sh}` : ''}<br>
    Whole document: <b>${fmtSize(docSize(S.doc, S.pages))}</b> (${S.doc.pages.length} page${S.doc.pages.length > 1 ? 's' : ''})</p>`);
};
// swipe left / right between pages
(() => {
  const st = $('#pageStage'); let s = null;
  st.addEventListener('pointerdown', e => { s = { x: e.clientX, y: e.clientY }; });
  st.addEventListener('pointerup', e => {
    if (!s) return;
    const dx = e.clientX - s.x, dy = e.clientY - s.y; s = null;
    if (Math.abs(dx) > 60 && Math.abs(dy) < 80) {
      const n = S.cur + (dx < 0 ? 1 : -1);
      if (n >= 0 && n < S.doc.pages.length) { S.cur = n; showPage(); }
    }
  });
})();

/* filters */
const previews = new Map(); // pageId -> {filter: url}
$('#pageFilter').onclick = () => {
  if (!$('#filterBar').classList.contains('hidden')) { Nav.back(); return; }
  $('#filterBar').classList.remove('hidden');
  $('#pageFilter').classList.add('on');
  Nav.push('filters', () => closeFilterBar(true));
  buildFilterBar();
};
function closeFilterBar(fromNav) {
  if ($('#filterBar').classList.contains('hidden')) return;
  $('#filterBar').classList.add('hidden');
  $('#pageFilter').classList.remove('on');
  if (!fromNav) Nav.back();
}
function markFilter() {
  const p = curPage();
  document.querySelectorAll('#filterBar button').forEach(b => b.classList.toggle('on', b.dataset.f === p.filter));
  buildPreviews(p);
}
function buildFilterBar() {
  const bar = $('#filterBar');
  bar.innerHTML = FILTERS.map(([f, label]) => `<button data-f="${f}"><img alt=""><span>${label}</span></button>`).join('');
  markFilter();
}
async function buildPreviews(p) {
  let pv = previews.get(p.id);
  if (!pv) { pv = {}; previews.set(p.id, pv); }
  for (const [f] of FILTERS) {
    const img = $(`#filterBar button[data-f="${f}"] img`);
    if (!img) return;
    if (pv[f]) { img.src = pv[f]; continue; }
    if (pv['_' + f]) continue;
    pv['_' + f] = 1;
    enqueue(async () => {
      if (p.sw == null) await analyzePage(p);
      const r = await procW().call('render', { key: p.id, blob: p.src, quad: p.quad, filter: f, rot: p.rot, maxSide: 500, quality: 0.7 });
      pv[f] = URL.createObjectURL(r.thumb);
      const im = $(`#filterBar button[data-f="${f}"] img`);
      if (im && curPage() === p) im.src = pv[f];
    }).catch(() => { delete pv['_' + f]; });
  }
}
$('#filterBar').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  const p = curPage();
  if (p.filter === b.dataset.f) return;
  p.filter = b.dataset.f;
  S.filter = p.filter; ls.set('filter', p.filter);
  markFilter();
  processPage(p);
});

/* ================= IMPORT (gallery) ================= */
let importFrom = 'home';
function pickImages(from) {
  importFrom = from;
  const fi = $('#fileInput');
  fi.value = '';
  fi.click();
}
$('#fileInput').addEventListener('change', async () => {
  const files = [...$('#fileInput').files];
  if (files.length) await importFiles(files, importFrom);
});
async function importFiles(files, from) {
  files = files.filter(f => !f.type || f.type.startsWith('image/'));
  if (!files.length) { toast('Please choose image files'); return; }
  const pages = [];
  for (const f of files) pages.push(await addPage(f, { filter: S.filter }));
  if (pages.length === 1) {
    const page = pages[0];
    openCrop(page, {
      from: 'import',
      onNext: () => {
        processPage(page);
        Nav.back(1, () => {
          if (from === 'home') openDocScreen();
          openPageById(page.id);
        });
      },
      onCancel: () => { processPage(page); if (from === 'home') openDocScreen(); else if (from === 'doc') renderDoc(); }
    });
  } else {
    pages.forEach(p => processPage(p, true));
    if (from === 'home') openDocScreen();
    else if (from === 'doc') renderDoc();
    else showPage();
    toast(`${pages.length} pages added`);
  }
}

/* ================= SHARE TARGET (photos shared from other apps) ================= */
async function checkShared() {
  if (!location.search.includes('share=1')) return;
  history.replaceState(history.state, '', location.pathname);
  try {
    const cache = await caches.open('cs-share');
    const keys = await cache.keys();
    const files = [];
    for (const k of keys) {
      const res = await cache.match(k);
      const blob = await res.blob();
      files.push(new File([blob], decodeURIComponent(k.url.split('/').pop()), { type: blob.type || 'image/jpeg' }));
      await cache.delete(k);
    }
    if (files.length) { newDoc(); S.insertAt = null; await importFiles(files, 'home'); }
  } catch (e) { toast('Could not open shared image'); }
}

/* ================= start ================= */
Nav.init();
renderHome();
checkShared();

if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => {
    document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
  }).catch(() => {});
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    // new version installed: reload when it is safe (on the Home screen)
    const go = () => { if (reloading) return; reloading = true; location.reload(); };
    if (Nav.top() === 'home') go();
    else S.reloadWhenHome = go;
  });
}
setInterval(() => { if (S.reloadWhenHome && Nav.top() === 'home' && !document.querySelector('#sheetWrap:not(.hidden)')) S.reloadWhenHome(); }, 3000);

// test hook used by tools/screenshots.js (screen positions of the crop corners)
window.__cropQuad = () => crop.quad && crop.quad.map(p => crop.toScreen(p));
