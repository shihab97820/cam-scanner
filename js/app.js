/* Cam Scanner - main app controller */
import { $, uid, icon, esc, fmtSize, fmtDate, toast, Nav, showScreen, confirmDlg, promptDlg, menuDlg, infoDlg, openCustomSheet } from './ui.js';
import { DB } from './db.js';
import { ImgWorker } from './imgworker.js';
import { Camera } from './camera.js';
import { CropEditor } from './crop.js';
import { Editor, signaturePad } from './editor.js';
import { renderFinal, hasEdits, rotateEdits, pageBlob, pageThumb } from './compose.js';
import { readLaunchVersion, installedVersion, inApp, latestRelease, downloadApk, quietCheck, DIRECT_APK } from './update.js';
import { encodeAll, makePdf, download, safeName, shareFiles, canShareFiles, ocrPages } from './export.js';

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
  const { busy, _job, ...rec } = p;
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
  await updateFinal(page);
}
async function updateFinal(page) {
  if (hasEdits(page.edits) && page.out) {
    const f = await renderFinal(page);
    page.final = f.blob; page.finalThumb = f.thumb;
  } else { page.final = null; page.finalThumb = null; }
}
function waitPage(page) { return page._job || Promise.resolve(); }
function processPage(page, analyze) {
  page.busy = true; refreshPage(page);
  return page._job = enqueue(async () => {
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
  let n = 0; doc.pages.forEach(id => { const p = pages.get(id); if (p) n += pageBlob(p).size; }); return n;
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
    DB.getPage(img.dataset.thumb).then(p => { if (p && pageThumb(p)) img.src = urlFor('home:' + p.id, pageThumb(p)); });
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
$('#homeId').onclick = () => { newDoc(); S.insertAt = null; openCamera('home', 'id'); };
$('#homeBook').onclick = () => { newDoc(); S.insertAt = null; openCamera('home', 'book'); };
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
  t.style.visibility = n === 0 ? 'hidden' : 'visible';
  if (n) {
    const p = S.pages.get(S.doc.pages[S.insertAt == null ? n - 1 : Math.max(0, S.insertAt - 1)]);
    if (p) t.querySelector('img').src = urlFor('cam:' + p.id, pageThumb(p));
  }
}
$('#camClose').onclick = () => Nav.back();
$('#camDone').onclick = () => Nav.back();
$('#camThumb').onclick = () => Nav.back();
$('#camAuto').onclick = () => { S.auto = !S.auto; ls.set('auto', S.auto ? '1' : '0'); updateAutoBtn(); toast(S.auto ? 'Auto capture on' : 'Auto capture off'); };
$('#camTorch').onclick = async () => { await cam.setTorch(!cam.torch); updateTorchBtn(); };
$('#camModes').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { setMode(b.dataset.mode); toast(MODE_TIPS[b.dataset.mode]); idShots = []; } });
$('#camShutter').onclick = () => capture('manual');

const MODE_TIPS = {
  batch: 'Batch: scan many pages',
  single: 'Single: scan one page and adjust',
  id: 'ID card: scan the front, then the back',
  book: 'Book: scan an open book, it is split into 2 pages'
};
let idShots = [];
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
  if (!q) { setHint(S.mode === 'id' && idShots.length ? 'Now scan the BACK of the card' : C.armed ? 'Looking for document…' : 'Place the next page'); setRing(0); return; }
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
    C.armed = false; C.lastCapQuad = C.target; C.steadyStart = 0;
    if (S.mode === 'id') { await captureId(blob, portrait); return; }
    if (S.mode === 'book') { await captureBook(blob, portrait); return; }
    const page = await addPage(blob, { portrait, filter: S.filter });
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

async function captureId(blob, portrait) {
  idShots.push(blob);
  if (idShots.length === 1) {
    setHint('Now scan the BACK of the card');
    toast('Front done. Turn the card over.', 2500);
    return;
  }
  const blobs = idShots; idShots = [];
  setHint('Making ID page…');
  const r = await enqueue(() => procW().call('idcard', { blobs, filter: S.filter === 'original' ? 'magic' : S.filter }));
  const page = await addPage(r.blob, { filter: 'original', quad: null, sw: r.w, sh: r.h });
  page.quad = [{ x: 0, y: 0 }, { x: r.w - 1, y: 0 }, { x: r.w - 1, y: r.h - 1 }, { x: 0, y: r.h - 1 }];
  if (r.found < 2) toast('Card edges were not clear; check the result', 3500);
  processPage(page);
  updateCamThumb();
  setHint('ID page added');
}
async function captureBook(blob, portrait) {
  setHint('Splitting pages…');
  const key = uid();
  const r = await enqueue(async () => {
    // orientation check via a throw-away analyze, then split
    const a = await procW().call('analyze', { key, blob, portrait });
    return procW().call('book', { key, blob: a.blob || blob });
  });
  procW().call('drop', { key }).catch(() => {});
  for (const [b, w] of [[r.left, r.lw], [r.right, r.rw]]) {
    const page = await addPage(b, { filter: S.filter, sw: w, sh: r.h });
    page.quad = [{ x: 0, y: 0 }, { x: w - 1, y: 0 }, { x: w - 1, y: r.h - 1 }, { x: 0, y: r.h - 1 }];
    page.autoQuad = page.quad;
    processPage(page);
  }
  if (!r.found) toast('Book edges not found; used the whole photo', 3000);
  updateCamThumb();
  setHint(S.doc.pages.length + ' pages');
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
    const src = p ? urlFor('t:' + id, pageThumb(p)) : '';
    return `<div class="pg" data-id="${id}"><img src="${src}" alt="" draggable="false"><span class="num">${i + 1}</span>${p && p.busy ? '<div class="wait"><div class="spin"></div></div>' : ''}</div>`;
  }).join('');
}
function refreshPage(p) {
  if (!S.doc || p.docId !== S.doc.id) return;
  const active = document.querySelector('.screen.active').id;
  if (active === 'doc') {
    const tile = $(`#docGrid .pg[data-id="${p.id}"]`);
    if (tile) {
      tile.querySelector('img').src = urlFor('t:' + p.id, pageThumb(p));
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
  const v = await menuDlg([...SAVE_MENU, { icon: 'trash', label: 'Delete document', value: 'delete' }]);
  if (v !== 'delete') { await saveAction(v, null); return; }
  {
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
  $('#pageImg').src = urlFor('out:' + p.id, pageBlob(p));
  $('#pageBusy').classList.toggle('hidden', !p.busy);
  if (!$('#filterBar').classList.contains('hidden')) markFilter();
}
$('#pageBack').onclick = () => Nav.back();
$('#pageEdit').onclick = () => { closeFilterBar(); openEditor(curPage()); };
function rotatePage(p) { p.rot = (p.rot + 1) % 4; if (p.edits) rotateEdits(p.edits, 1); previews.delete(p.id); return processPage(p); }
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
  const v = await menuDlg([{ icon: 'camplus', label: 'Scan new page', value: 'cam' }, { icon: 'image', label: 'Import new page', value: 'img' },
    { icon: 'layer', label: 'Place image on this page', value: 'top' }]);
  S.insertAt = S.cur + 1;
  if (v === 'cam') openCamera('page', S.mode === 'id' || S.mode === 'book' ? 'batch' : S.mode);
  else if (v === 'img') pickImages('page');
  else if (v === 'top') {
    const f = await pickOne();
    if (f) openEditor(curPage(), { addImage: f });
  }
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
  setFilter(p, b.dataset.f);
  markFilter();
});

function setFilter(p, f) {
  p.filter = f;
  S.filter = f; ls.set('filter', f);
  return processPage(p);
}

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

/* ================= EDIT ================= */
let editorPage = null;
const editor = new Editor({
  waitPage,
  closed() {
    const p = editorPage; editorPage = null;
    showScreen('page');
    if (p) { previews.delete(p.id); showPage(); }
  },
  async saveEdits(p) {
    await waitPage(p);
    p.busy = true;
    try { await updateFinal(p); } finally { p.busy = false; }
    await savePage(p);
    toast('Saved');
  },
  crop(p) {
    return new Promise(res => {
      openCrop(p, {
        from: 'edit',
        onNext: () => { previews.delete(p.id); processPage(p).then(res); Nav.back(); },
        onCancel: () => res()
      });
    });
  },
  rotate(p) { return rotatePage(p); },
  filterBar(el, p, after) {
    el.innerHTML = FILTERS.map(([f, label]) => `<button data-f="${f}" class="${p.filter === f ? 'on' : ''}"><img alt=""><span>${label}</span></button>`).join('');
    loadPreviews(p, (f, url) => { const im = el.querySelector(`[data-f="${f}"] img`); if (im) im.src = url; });
    el.onclick = async e => {
      const b = e.target.closest('button');
      if (!b || p.filter === b.dataset.f) return;
      el.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
      await setFilter(p, b.dataset.f);
      after();
    };
  },
  listSigns: () => DB.allSigns().catch(() => []),
  saveSign: (blob) => DB.putSign({ id: uid(), blob, created: Date.now() }),
  deleteSign: (id) => DB.deleteSign(id),
  drawSign: () => signaturePad(),
  async importSign() {
    const f = await pickOne();
    if (!f) return null;
    toast('Removing background…');
    try { return (await enqueue(() => procW().call('sigclean', { blob: f }))).blob; } catch (e) { toast(e.message, 3000); return null; }
  }
});
async function openEditor(p, opts) {
  if (!p) return;
  if (p.busy) { toast('Please wait, page is processing'); await waitPage(p); }
  if (!p.out) { toast('This page could not be processed'); return; }
  editorPage = p;
  editor.open(p, opts);
}
function loadPreviews(p, cb) {
  let pv = previews.get(p.id);
  if (!pv) { pv = {}; previews.set(p.id, pv); }
  for (const [f] of FILTERS) {
    if (pv[f]) { cb(f, pv[f]); continue; }
    enqueue(async () => {
      if (pv[f]) return;
      const r = await procW().call('render', { key: p.id, blob: p.src, quad: p.quad, filter: f, rot: p.rot, maxSide: 500, quality: 0.7 });
      pv[f] = URL.createObjectURL(r.thumb);
      cb(f, pv[f]);
    }).catch(() => {});
  }
}
function pickOne() {
  return new Promise(res => {
    const fi = $('#fileInput1');
    fi.value = '';
    const done = () => { window.removeEventListener('focus', onFocus); };
    const onFocus = () => setTimeout(() => { if (!fi.files.length) { done(); res(null); } }, 800);
    fi.onchange = () => { done(); res(fi.files[0] || null); };
    window.addEventListener('focus', onFocus);
    fi.click();
  });
}

/* ================= SAVE & SHARE ================= */
const SAVE_MENU = [
  { icon: 'pdf', label: 'Save as PDF', value: 'pdf' },
  { icon: 'image', label: 'Save as Image', value: 'img' },
  { icon: 'text', label: 'Save as Text', value: 'txt' },
  { icon: 'copy', label: 'Copy text', value: 'copy' },
  { icon: 'edit', label: 'Rename', value: 'rename' }
];
$('#pageMore').onclick = async () => {
  const v = await menuDlg([...SAVE_MENU.slice(0, 4), { icon: 'share', label: 'Share this page', value: 'sharepage' }, SAVE_MENU[4]]);
  if (v === 'sharepage') {
    const p = curPage();
    const name = safeName(S.doc.name || 'Scan') + '-' + (S.cur + 1) + '.jpg';
    try { await shareFiles([new File([pageBlob(p)], name, { type: 'image/jpeg' })], name); } catch (e) { toast(e.message, 3000); }
    return;
  }
  await saveAction(v, [curPage()]);
};
$('#docPdf').onclick = () => saveAction('pdf', null);
$('#docShare').onclick = () => saveAction('pdf', null, true);

function docPages(only) { return only || S.doc.pages.map(id => S.pages.get(id)).filter(Boolean); }
async function ensureReady(pages) {
  if (pages.some(p => p.busy)) { toast('Finishing pages…'); await Promise.all(pages.map(waitPage)); }
  const bad = pages.filter(p => !p.out);
  if (bad.length) throw new Error('Some pages could not be processed');
}
async function askName() {
  const r = await promptDlg('File name', S.doc.name || '', 'Type a file name', 'Next');
  if (!r || !r.value) return null;
  if (r.value !== S.doc.name) { S.doc.name = r.value; await DB.putDoc(S.doc); $('#docTitle').textContent = r.value; }
  return r.value;
}
async function saveAction(v, only, shareFirst) {
  if (!v) return;
  if (v === 'rename') {
    const r = await promptDlg('Rename', S.doc.name || '', 'File name');
    if (r && r.value) { S.doc.name = r.value; await DB.putDoc(S.doc); $('#docTitle').textContent = r.value; toast('Renamed'); }
    return;
  }
  const pages = docPages(only);
  if (!pages.length) { toast('No pages'); return; }
  try { await ensureReady(pages); } catch (e) { toast(e.message); return; }
  if (v === 'pdf') return pdfDialog(pages, shareFirst);
  if (v === 'img') return imageDialog(pages);
  if (v === 'txt' || v === 'copy') return textDialog(pages, v === 'copy');
}

/* --- PDF --- */
async function pdfDialog(pages, shareFirst) {
  const name = await askName();
  if (!name) return;
  const original = pages.reduce((n, p) => n + pageBlob(p).size, 0);
  const o = { size: ls.get('pdfSize', 'a4'), limit: +ls.get('pdfLimit', '0'), q: +ls.get('pdfQ', '85') };
  const html = `<h3>Save as PDF</h3>
    <div class="opt-label">Page size</div>
    <div class="chips" id="pSize">${[['a4', 'A4'], ['letter', 'Letter'], ['fit', 'Original']].map(([k, l]) => `<button data-k="${k}">${l}</button>`).join('')}</div>
    <div class="opt-label">Max file size</div>
    <div class="chips" id="pLimit">${[[0, 'No limit'], [2097152, '2 MB'], [1048576, '1 MB'], [512000, '500 KB'], [204800, '200 KB']].map(([k, l]) => `<button data-k="${k}">${l}</button>`).join('')}</div>
    <div class="opt-label">Quality: <b id="pQv">${o.q}</b></div>
    <input type="range" id="pQ" min="20" max="100" step="5" value="${o.q}">
    <div class="size-line" id="pInfo">Before: <b>${fmtSize(original)}</b> · After: <b id="pAfter">…</b></div>
    <div class="progress hidden" id="pProg"><i></i></div>
    <div class="row wrap"><button class="btn sec" data-v="cancel">Cancel</button>
      <button class="btn sec" data-v="share">${icon('share')} Share</button><button class="btn pri" data-v="save">Save</button></div>`;
  const ui = await customSheet(html);
  const mark = () => {
    ui.querySelectorAll('#pSize button').forEach(b => b.classList.toggle('on', b.dataset.k === o.size));
    ui.querySelectorAll('#pLimit button').forEach(b => b.classList.toggle('on', +b.dataset.k === o.limit));
  };
  mark();
  let result = null, token = 0;
  const compute = async () => {
    const my = ++token;
    result = null;
    ui.querySelector('#pAfter').textContent = 'calculating…';
    const prog = ui.querySelector('#pProg');
    prog.classList.remove('hidden');
    const enc = await encodeAll(pages, { quality: o.q / 100, limit: o.limit, onStep: f => { prog.firstChild.style.width = Math.round(f * 100) + '%'; } });
    if (my !== token) return;
    const pdf = await makePdf(enc.enc, o.size, name);
    if (my !== token) return;
    result = pdf;
    prog.classList.add('hidden');
    ui.querySelector('#pAfter').textContent = fmtSize(pdf.size) + (o.limit && pdf.size > o.limit ? ' (smallest possible)' : '');
  };
  let timer = 0;
  const later = () => { clearTimeout(timer); timer = setTimeout(compute, 350); };
  ui.querySelector('#pSize').onclick = e => { const b = e.target.closest('button'); if (b) { o.size = b.dataset.k; ls.set('pdfSize', o.size); mark(); later(); } };
  ui.querySelector('#pLimit').onclick = e => { const b = e.target.closest('button'); if (b) { o.limit = +b.dataset.k; ls.set('pdfLimit', o.limit); mark(); later(); } };
  ui.querySelector('#pQ').oninput = e => { o.q = +e.target.value; ui.querySelector('#pQv').textContent = o.q; ls.set('pdfQ', o.q); later(); };
  compute();
  const act = async (how) => {
    while (!result) await new Promise(r => setTimeout(r, 150));
    const file = new File([result], safeName(name) + '.pdf', { type: 'application/pdf' });
    if (how === 'share') {
      try { await shareFiles([file], name); } catch (e) { toast(e.message, 3000); }
    } else { download(file, file.name); toast('Saved to Downloads: ' + file.name, 3000); }
  };
  ui.querySelector('[data-v=cancel]').onclick = () => Nav.back();
  ui.querySelector('[data-v=save]').onclick = () => act('save');
  ui.querySelector('[data-v=share]').onclick = () => act('share');
  if (shareFirst) act('share');
}

/* --- images --- */
async function imageDialog(pages) {
  const name = await askName();
  if (!name) return;
  const original = pages.reduce((n, p) => n + pageBlob(p).size, 0);
  let q = +ls.get('imgQ', '90');
  const ui = await customSheet(`<h3>Save as Image</h3>
    <p>${pages.length} JPG image${pages.length > 1 ? 's' : ''}. Saved images appear in your Gallery (Downloads).</p>
    <div class="opt-label">Quality: <b id="iQv">${q}</b></div>
    <input type="range" id="iQ" min="20" max="100" step="5" value="${q}">
    <div class="size-line">Before: <b>${fmtSize(original)}</b> · After: <b id="iAfter">…</b></div>
    <div class="row wrap"><button class="btn sec" data-v="cancel">Cancel</button>
      <button class="btn sec" data-v="share">${icon('share')} Share</button><button class="btn pri" data-v="save">Save</button></div>`);
  let enc = null, token = 0, timer = 0;
  const compute = async () => {
    const my = ++token; enc = null;
    ui.querySelector('#iAfter').textContent = 'calculating…';
    const r = await encodeAll(pages, { quality: q / 100 });
    if (my !== token) return;
    enc = r; ui.querySelector('#iAfter').textContent = fmtSize(r.total);
  };
  ui.querySelector('#iQ').oninput = e => { q = +e.target.value; ui.querySelector('#iQv').textContent = q; ls.set('imgQ', q); clearTimeout(timer); timer = setTimeout(compute, 350); };
  compute();
  const files = () => enc.enc.map((e, i) => new File([e.blob], safeName(name) + (pages.length > 1 ? '-' + (i + 1) : '') + '.jpg', { type: 'image/jpeg' }));
  const act = async (how) => {
    while (!enc) await new Promise(r => setTimeout(r, 150));
    const fs = files();
    if (how === 'share') { try { await shareFiles(fs, name); } catch (e) { toast(e.message, 3000); } return; }
    for (const f of fs) { download(f, f.name); await new Promise(r => setTimeout(r, 400)); }
    toast(`Saved ${fs.length} image${fs.length > 1 ? 's' : ''}`, 2500);
  };
  ui.querySelector('[data-v=cancel]').onclick = () => Nav.back();
  ui.querySelector('[data-v=save]').onclick = () => act('save');
  ui.querySelector('[data-v=share]').onclick = () => act('share');
}

/* --- OCR text --- */
async function textDialog(pages, copyOnly) {
  const ui = await customSheet(`<h3>${copyOnly ? 'Copy text' : 'Save as Text'}</h3>
    <p id="tStatus">Reading text (Bangla + English)…</p>
    <div class="progress" id="tProg"><i></i></div>
    <textarea class="ocr-text hidden" id="tText" spellcheck="false"></textarea>
    <div class="row wrap"><button class="btn sec" data-v="cancel">Close</button>
      <button class="btn sec" data-v="copy" disabled>${icon('copy')} Copy</button>
      <button class="btn sec" data-v="share" disabled>${icon('share')}</button>
      <button class="btn pri" data-v="save" disabled>Save .txt</button></div>`);
  ui.querySelector('[data-v=cancel]').onclick = () => Nav.back();
  let text = '';
  try {
    text = await ocrPages(pages, (f, label) => {
      const st = ui.querySelector('#tStatus'); if (!st) return;
      st.textContent = label; ui.querySelector('#tProg i').style.width = Math.round(f * 100) + '%';
    });
  } catch (e) {
    const st = ui.querySelector('#tStatus'); if (st) st.textContent = 'Text reading failed: ' + e.message;
    return;
  }
  if (!ui.isConnected || !ui.querySelector('#tText')) return;
  ui.querySelector('#tProg').classList.add('hidden');
  ui.querySelector('#tStatus').textContent = text.trim() ? 'You can correct the text before saving.' : 'No text found on this page.';
  const ta = ui.querySelector('#tText');
  ta.value = text; ta.classList.remove('hidden');
  ui.querySelectorAll('button[disabled]').forEach(b => { b.disabled = false; });
  const copy = async () => {
    try { await navigator.clipboard.writeText(ta.value); toast('Text copied'); }
    catch (e) { ta.select(); document.execCommand('copy'); toast('Text copied'); }
  };
  ui.querySelector('[data-v=copy]').onclick = copy;
  const file = async () => new File([ta.value], safeName(S.doc.name || 'Scan') + '.txt', { type: 'text/plain' });
  ui.querySelector('[data-v=save]').onclick = async () => {
    if (!S.doc.name) { const n = await askName(); if (!n) return; }
    const f = await file(); download(f, f.name); toast('Saved: ' + f.name, 2500);
  };
  ui.querySelector('[data-v=share]').onclick = async () => { try { await shareFiles([await file()], 'Text'); } catch (e) { toast(e.message, 3000); } };
  if (copyOnly && text.trim()) copy();
}

/* generic sheet with custom HTML; resolves with the sheet element once shown */
function customSheet(html) { return Promise.resolve(openCustomSheet(html)); }


/* ================= UPDATES ================= */
$('#homeMore').onclick = async () => {
  const v = await menuDlg([{ icon: 'update', label: 'Check for update', value: 'update' }]);
  if (v === 'update') updateDialog();
};
$('#updOpen').onclick = () => { $('#updNote').classList.add('hidden'); updateDialog(S.pendingRelease); };
$('#updClose').onclick = () => $('#updNote').classList.add('hidden');

function notesHtml(notes) {
  const lines = String(notes || '').split('\n').map(l => l.replace(/^\s*[-*]\s*/, '').trim()).filter(Boolean).slice(0, 12);
  return lines.length ? `<ul class="upd-notes">${lines.map(l => `<li>${esc(l)}</li>`).join('')}</ul>` : '<p>Small improvements.</p>';
}
async function updateDialog(known) {
  const ui = await customSheet(`<h3>Check for update</h3><p id="uBody">Checking…</p><div class="row" id="uRow"><button class="btn sec" data-v="close">Close</button></div>`);
  const body = ui.querySelector('#uBody').parentNode;
  const closeBtn = () => { ui.querySelector('[data-v=close]').onclick = () => Nav.back(); };
  closeBtn();
  const have = installedVersion();
  if (!inApp()) {
    body.innerHTML = `<h3>You're up to date</h3>
      <p>You are using the web version, which updates itself automatically.</p>
      <p>Want the Android app? Download it here:</p>
      <div class="row"><button class="btn sec" data-v="close">Close</button><a class="btn pri link-btn" href="${DIRECT_APK}" target="_blank" rel="noopener">Get Android app</a></div>`;
    closeBtn();
    return;
  }
  let rel = known;
  if (!rel) {
    try { rel = await latestRelease(); } catch (e) {
      if (!ui.querySelector('#uBody')) return;
      body.innerHTML = `<h3>Couldn't check</h3><p>Connect to the internet and try again.</p><div class="row"><button class="btn sec" data-v="close">Close</button></div>`;
      closeBtn();
      return;
    }
  }
  if (!ui.querySelector('#uBody')) return; // closed meanwhile
  if (rel.code <= have) {
    body.innerHTML = `<h3>You're up to date</h3><p>Cam Scanner <b>1.0.${have}</b> is the latest version.</p><div class="row"><button class="btn sec" data-v="close">OK</button></div>`;
    closeBtn();
    return;
  }
  body.innerHTML = `<h3>Update available</h3>
    <p class="upd-ver">Version <b>${esc(rel.name)}</b> · you have 1.0.${have}</p>
    <div class="opt-label">What's new</div>${notesHtml(rel.notes)}
    <p class="upd-safe">Your scans are kept.</p>
    <div class="progress hidden" id="uProg"><i></i></div><p class="upd-status hidden" id="uStatus"></p>
    <div class="row" id="uBtns"><button class="btn sec" data-v="close">Later</button><button class="btn pri" data-v="go">${icon('update')} Update</button></div>`;
  closeBtn();
  const ctrl = new AbortController();
  ui.closed.then(() => ctrl.abort());
  ui.querySelector('[data-v=go]').onclick = async () => {
    const prog = ui.querySelector('#uProg'), st = ui.querySelector('#uStatus');
    prog.classList.remove('hidden'); st.classList.remove('hidden');
    ui.querySelector('#uBtns').innerHTML = `<button class="btn sec" data-v="close">Cancel</button>`;
    closeBtn();
    st.textContent = 'Downloading…';
    let file;
    try {
      file = await downloadApk(rel.code, (n, t) => {
        if (t) prog.firstChild.style.width = Math.round(n / t * 100) + '%';
        st.textContent = t ? `Downloading ${fmtSize(n)} of ${fmtSize(t)}` : `Downloading ${fmtSize(n)}`;
      }, ctrl.signal);
    } catch (e) {
      if (ctrl.signal.aborted) return;
      // the copy on this site is not ready (or blocked): let Android download it from GitHub instead
      st.textContent = 'Could not download inside the app. Opening the download page…';
      ui.querySelector('#uBtns').innerHTML = `<button class="btn sec" data-v="close">Close</button><a class="btn pri link-btn" href="${DIRECT_APK}" target="_blank" rel="noopener">Download</a>`;
      closeBtn();
      return;
    }
    prog.firstChild.style.width = '100%';
    const install = () => download(file, file.name);
    install();
    body.innerHTML = `<h3>Install the update</h3>
      <ol class="upd-steps">
        <li>If Chrome warns <i>“File might be harmful”</i>, tap <b>Download anyway</b> (it is your own app).</li>
        <li>Tap <b>Open</b> (or the download notification) to start the installer, then tap <b>Update</b>.</li>
        <li>If Android says <i>“not allowed to install unknown apps”</i>: tap <b>Settings</b>, turn on <b>Allow from this source</b>, go back and tap <b>Update</b>.</li>
      </ol>
      <p class="upd-safe">Your scans are kept. The app reopens with the new version.</p>
      <div class="row"><button class="btn sec" data-v="close">Close</button><button class="btn pri" data-v="again">Open installer</button></div>`;
    closeBtn();
    ui.querySelector('[data-v=again]').onclick = install;
  };
}
function quietUpdateCheck() {
  setTimeout(async () => {
    const rel = await quietCheck();
    if (!rel) return;
    S.pendingRelease = rel;
    $('#updNoteText').textContent = `Update available · ${rel.name}`;
    $('#updNote').classList.remove('hidden');
  }, 2500);
}

/* ================= start ================= */
readLaunchVersion();
Nav.init();
renderHome();
checkShared();
quietUpdateCheck();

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
