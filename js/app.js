/* Cam Scanner - main app controller */
import { $, uid, icon, esc, fmtSize, fmtDate, toast, Nav, showScreen, confirmDlg, promptDlg, menuDlg, infoDlg, openCustomSheet } from './ui.js';
import { DB } from './db.js';
import { ImgWorker } from './imgworker.js';
import { CropEditor } from './crop.js';
import { Editor, signaturePad } from './editor.js';
import { renderFinal, hasEdits, rotateEdits, pageBlob, pageThumb } from './compose.js';
import { readLaunchVersion, installedVersion, inApp, latestRelease, downloadApk, quietCheck, DIRECT_APK } from './update.js';
import { isNative, Scanner, AppPlugin, b64toBlob, blobToB64, saveBlob, shareBlobs, copyText } from './native.js';
import { openOcr, initOcrScreen, getGeminiKey, setGeminiKey } from './ocr.js';
import { mountSaved, saveText } from './cloud.js';
import { encodeAll, makePdf, download, safeName, shareFiles, canShareFiles } from './export.js';

const FILTERS = [['original', 'Original'], ['lighten', 'Lighten'], ['enhance', 'Enhance'], ['magicpro', 'Magic Pro'], ['noshadow', 'No Shadow'], ['bw', 'B&W']];
const ls = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } }
};
const fixFilter = f => ({ magic: 'magicpro', gray: 'enhance' }[f] || f || 'magicpro');

const S = {
  doc: null,
  pages: new Map(),
  mode: ls.get('mode', 'batch'),
  filter: 'original',      // ML Kit's own cleaned page is the result; Magic Pro is an optional filter
  cur: 0,            // page index in page view
  insertAt: null,    // where new pages go (null = end)
  camFrom: 'home',
  after: null,       // what to do after a scan: 'text' | 'sign'
  tab: 'home',
  view: ls.get('view', 'list'),
  fview: ls.get('fview', 'grid'),
  ffilter: 'all'
};

/* ---------- filter worker (Magic Pro etc.) ---------- */
let proc = null;
const procW = () => proc || (proc = new ImgWorker('proc'));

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

/* ---------- pages: ML Kit finds, crops and straightens; the worker applies the filter ---------- */
async function pageSize(page) {
  if (page.sw == null) { const r = await procW().call('size', { blob: page.src }); page.sw = r.w; page.sh = r.h; }
}
async function renderPage(page) {
  await pageSize(page);
  const r = await procW().call('render', { blob: page.src, quad: page.quad, sw: page.sw, sh: page.sh, filter: page.filter, rot: page.rot || 0, original: true });
  page.out = r.blob; page.thumb = r.thumb; page.orig = r.orig; page.w = r.w; page.h = r.h;
  await updateFinal(page);
}
/* Magic Pro image of a page (for text reading) */
async function cleanImage(page) {
  if (page.filter === 'magicpro' && page.out) return page.out;
  await pageSize(page);
  const r = await enqueue(() => procW().call('render', { blob: page.src, quad: page.quad, sw: page.sw, sh: page.sh, filter: 'magicpro', rot: page.rot || 0, maxSide: 2400 }));
  return r.blob;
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
  for (const pid of d.pages) { const p = await DB.getPage(pid); if (p) { p.filter = fixFilter(p.filter); S.pages.set(pid, p); } }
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

/* ================= HOME, FILES, TOOLS, ACCOUNT ================= */
const isToday = t => new Date(t).toDateString() === new Date().toDateString();
async function allDocs() {
  try { return (await DB.allDocs()).filter(d => d.pages.length); } catch (e) { return []; }
}
function docsHtml(docs, view) {
  if (!docs.length) return '';
  const item = d => `<div class="doc-item" data-id="${d.id}">
      <img alt="" data-thumb="${d.pages[0]}">
      <div class="meta"><div class="name">${esc(d.name || 'Untitled')}</div>
      <div class="sub">${d.pages.length} page${d.pages.length > 1 ? 's' : ''} · ${fmtDate(d.updated)}</div></div>
      <button class="ib star${d.starred ? ' on' : ''}" data-star="${d.id}" aria-label="Star">${icon('star')}</button>
      <button class="ib" data-more="${d.id}" aria-label="Menu">${icon('more')}</button></div>`;
  return `<div class="${view === 'grid' ? 'docs-grid' : 'docs-list'}">${docs.map(item).join('')}</div>`;
}
function fillThumbs(root) {
  for (const img of root.querySelectorAll('img[data-thumb]')) {
    DB.getPage(img.dataset.thumb).then(p => { if (p && pageThumb(p)) img.src = urlFor('home:' + p.id, pageThumb(p)); });
  }
}
async function renderHome() {
  const docs = await allDocs();
  const today = docs.filter(d => isToday(d.created || d.updated)).length;
  $('#homeStats').textContent = `${docs.length} document${docs.length === 1 ? '' : 's'} · ${today} today`;
  const q = ($('#homeSearchInput').value || '').trim().toLowerCase();
  const shown = docs.filter(d => !q || (d.name || 'Untitled').toLowerCase().includes(q) || (d.ocr || '').toLowerCase().includes(q)).slice(0, q ? 100 : 20);
  const list = $('#docList');
  list.innerHTML = shown.length ? docsHtml(shown, S.view) : (q ? `<div class="empty">No match</div>` :
    `<div class="empty">${icon('scan')}<p>No scans yet.<br>Tap the red camera button to scan a document.</p></div>`);
  $('#recView').querySelector('use').setAttribute('href', S.view === 'grid' ? '#i-list' : '#i-apps');
  fillThumbs(list);
  if (S.tab === 'files') renderFiles(docs);
}
async function renderFiles(docs) {
  docs = docs || await allDocs();
  if (S.ffilter === 'star') docs = docs.filter(d => d.starred);
  else if (S.ffilter === 'today') docs = docs.filter(d => isToday(d.updated));
  const el = $('#filesList');
  el.innerHTML = docs.length ? docsHtml(docs, S.fview) : `<div class="empty">Nothing here yet.</div>`;
  $('#filesView').querySelector('use').setAttribute('href', S.fview === 'grid' ? '#i-list' : '#i-apps');
  document.querySelectorAll('#filesFilter button').forEach(b => b.classList.toggle('on', b.dataset.f === S.ffilter));
  fillThumbs(el);
}
async function onDocListClick(e) {
  const star = e.target.closest('[data-star]');
  if (star) {
    const doc = await DB.getDoc(star.dataset.star);
    doc.starred = !doc.starred;
    const up = doc.updated; await DB.putDoc(doc); doc.updated = up; await DB.putDoc(Object.assign(doc, { updated: up }));
    renderHome();
    return;
  }
  const more = e.target.closest('[data-more]');
  if (more) {
    const doc = await DB.getDoc(more.dataset.more);
    const v = await menuDlg([{ icon: 'type', label: 'Extract Text', value: 'text' }, { icon: 'edit', label: 'Rename', value: 'rename' }, { icon: 'trash', label: 'Delete', value: 'delete' }]);
    if (v === 'rename') {
      const r = await promptDlg('Rename', doc.name || '', 'File name');
      if (r && r.value) { doc.name = r.value; await DB.putDoc(doc); renderHome(); }
    } else if (v === 'delete') {
      if (await confirmDlg('Delete document?', `"${doc.name || 'Untitled'}" with ${doc.pages.length} page(s) will be deleted. This cannot be undone.`, 'Delete', true)) {
        await DB.deleteDoc(doc); toast('Deleted'); renderHome();
      }
    } else if (v === 'text') {
      await loadDoc(doc.id); extractText(docPages());
    }
    return;
  }
  const item = e.target.closest('.doc-item');
  if (item) {
    try { await loadDoc(item.dataset.id); openDocScreen(); } catch (err) { toast(err.message); }
  }
}
$('#docList').addEventListener('click', onDocListClick);
$('#filesList').addEventListener('click', onDocListClick);
$('#homeSearchInput').addEventListener('input', renderHome);
$('#recView').onclick = () => { S.view = S.view === 'grid' ? 'list' : 'grid'; ls.set('view', S.view); renderHome(); };
$('#filesView').onclick = () => { S.fview = S.fview === 'grid' ? 'list' : 'grid'; ls.set('fview', S.fview); renderFiles(); };
$('#filesFilter').onclick = e => { const b = e.target.closest('button'); if (b) { S.ffilter = b.dataset.f; renderFiles(); } };

/* tabs: Back from Files / Tools / Account returns to Home */
function setTab(t, fromNav) {
  if (t === S.tab) return;
  const was = S.tab;
  S.tab = t;
  document.querySelectorAll('#home .tab').forEach(el => el.classList.toggle('active', el.id === 'tab' + t[0].toUpperCase() + t.slice(1)));
  document.querySelectorAll('#bnav .nb').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
  if (t === 'files') renderFiles();
  if (t === 'account') renderAccount();
  if (fromNav) return;
  if (was === 'home' && t !== 'home') Nav.push('tab', () => setTab('home', true));
  else if (t === 'home') Nav.back();
}
document.addEventListener('click', e => { const b = e.target.closest('[data-tab]'); if (b && b.closest('#home')) setTab(b.dataset.tab); });
$('#homeScan').onclick = () => openCameraScreen(ls.get('camMode', 'single'));
document.querySelectorAll('[data-act]').forEach(b => b.onclick = () => quickAction(b.dataset.act));
function quickAction(a) {
  if (a === 'scan' || a === 'single') openCameraScreen('single');
  else if (a === 'batch' || a === 'id' || a === 'text' || a === 'sign') openCameraScreen(a);
  else if (a === 'book') startScan('book');
  else if (a === 'import') startScan('batch');
  else if (a === 'saved') openSaved();
  else if (a === 'all') setTab('tools');
  else if (a === 'edit' || a === 'erase') { toast('Open a document, tap a page, then tap Edit', 3000); setTab('files'); }
}

/* account */
function renderAccount() {
  const t = ls.get('theme', 'auto');
  document.querySelectorAll('#themeSeg button').forEach(b => b.classList.toggle('on', b.dataset.t === t));
  $('#gemKey').value = getGeminiKey();
  $('#gemState').textContent = getGeminiKey() ? 'Key saved on this phone.' : 'No key yet: Extract Text needs one.';
  if (isNative) Scanner.appInfo().then(i => { $('#accVersion').textContent = 'Version ' + i.versionName; }).catch(() => {});
}
$('#themeSeg').onclick = e => {
  const b = e.target.closest('button'); if (!b) return;
  ls.set('theme', b.dataset.t);
  if (b.dataset.t === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = b.dataset.t;
  renderAccount();
};
$('#gemSave').onclick = () => {
  const k = $('#gemKey').value.trim();
  if (k && !/^[A-Za-z0-9_\-]{20,}$/.test(k)) { toast('That does not look like a Gemini key'); return; }
  setGeminiKey(k); renderAccount(); toast(k ? 'Key saved on this phone' : 'Key removed');
};
$('#accUpdate').onclick = () => checkUpdate(true);

/* ================= SCAN: ML Kit -> scan line -> Magic Pro ================= */
const pad = n => String(n).padStart(2, '0');
async function autoName() {
  const d = new Date();
  const base = `Scan ${pad(d.getDate())}-${pad(d.getMonth() + 1)}-${d.getFullYear()} ${pad(d.getHours())}.${pad(d.getMinutes())}`;
  const names = new Set((await allDocs()).map(x => x.name));
  if (!names.has(base)) return base;
  for (let i = 2; ; i++) if (!names.has(`${base} (${i})`)) return `${base} (${i})`;
}
function startScan(mode, after) { newDoc(); S.insertAt = null; S.after = after || null; openCamera('home', mode); }
/* from: 'home' (new document), 'doc' or 'page' (add pages) */
async function openCamera(from, mode) {
  S.camFrom = from;
  S.mode = mode || 'batch';
  const limit = mode === 'single' ? 1 : mode === 'id' ? 2 : 50;
  let images = [];
  if (isNative) {
    try { images = (await Scanner.scan({ pageLimit: limit, gallery: true })).pages.map(b => b64toBlob(b)); }
    catch (e) { toast(e.message, 4000); return; }
  } else {
    images = await pickFiles(limit > 1);   // browser: no ML Kit, use photos as they are
  }
  if (!images.length) return;
  await addScanned(images, from, mode);
}
function pickFiles(multi) {
  return new Promise(res => {
    const fi = document.createElement('input');
    fi.type = 'file'; fi.accept = 'image/*'; fi.multiple = multi;
    fi.onchange = () => res([...fi.files]);
    fi.click();
  });
}
async function addScanned(images, from, mode) {
  if (from === 'home' && !S.doc.name) S.doc.name = await autoName();
  const pages = [];
  if (mode === 'id' && images.length === 2) pages.push(await idCard(images));
  else for (const b of images) {
    if (mode === 'book') {
      const r = await procW().call('book', { blob: b });
      pages.push(await addPage(r.left, { filter: S.filter }), await addPage(r.right, { filter: S.filter }));
    } else pages.push(await addPage(b, { filter: S.filter }));
  }
  await DB.putDoc(S.doc);
  await scanReveal(pages, from, mode);
}
/* ID card front + back on one A4 page at real card size (85.6 x 54 mm, 300 dpi) */
async function idCard(images) {
  const W = 2480, H = 3508, CW = 1011, CH = 638;
  const c = new OffscreenCanvas(W, H), x = c.getContext('2d');
  x.fillStyle = '#fff'; x.fillRect(0, 0, W, H);
  for (let i = 0; i < 2; i++) {
    const r = await procW().call('render', { blob: images[i], filter: 'original' });
    const bmp = await createImageBitmap(r.blob);
    let w = bmp.width, h = bmp.height; const rot = h > w;
    if (rot) [w, h] = [h, w];
    const s = Math.min(CW / w, CH / h), dw = w * s, dh = h * s, dx = (W - dw) / 2, dy = [H * 0.2, H * 0.56][i];
    x.save(); x.translate(dx + dw / 2, dy + dh / 2); if (rot) x.rotate(-Math.PI / 2);
    x.drawImage(bmp, -(rot ? dh : dw) / 2, -(rot ? dw : dh) / 2, rot ? dh : dw, rot ? dw : dh); x.restore();
    bmp.close();
  }
  const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
  return addPage(blob, { filter: 'original' });
}

/* Processing screen: the scan with a moving line while Magic Pro is applied, then the clean page appears behind the line. */
const sleep = ms => new Promise(r => setTimeout(r, ms));
function fitBox(w, h) {
  const st = $('#procStage').getBoundingClientRect();
  const s = Math.min((st.width - 32) / w, (st.height - 32) / h);
  Object.assign($('#procBox').style, { width: Math.round(w * s) + 'px', height: Math.round(h * s) + 'px' });
}
async function scanReveal(pages, from, mode) {
  const prev = document.querySelector('.screen.active').id;
  let cancelled = false;
  showScreen('process');
  Nav.push('process', () => { cancelled = true; showScreen(prev); });
  const A = $('#procA'), B = $('#procB'), line = $('#procLine');
  for (let i = 0; i < pages.length; i++) {
    if (cancelled) break;
    const p = pages[i];
    $('#procTitle').textContent = pages.length > 1 ? `Scanning ${i + 1} of ${pages.length}` : 'Scanning…';
    $('#procHint').textContent = 'Cleaning the page…';
    await pageSize(p);
    fitBox(p.sw, p.sh);
    A.src = urlFor('pa:' + p.id, p.src); B.removeAttribute('src');
    B.style.clipPath = 'inset(0 0 100% 0)';
    line.style.top = '0'; line.classList.add('loop');
    await processPage(p);
    if (cancelled) break;
    line.classList.remove('loop');
    if (!p.out) continue;
    fitBox(p.w, p.h);
    B.src = urlFor('pb:' + p.id, p.out);
    await B.decode().catch(() => {});
    const dur = pages.length > 1 ? 450 : 900, start = performance.now();
    await new Promise(res => {
      const step = now => {
        const f = Math.min(1, (now - start) / dur), e = f < .5 ? 2 * f * f : 1 - Math.pow(-2 * f + 2, 2) / 2;
        line.style.top = (e * 100) + '%';
        B.style.clipPath = `inset(0 0 ${100 - e * 100}% 0)`;
        if (f < 1 && !cancelled) requestAnimationFrame(step); else res();
      };
      requestAnimationFrame(step);
    });
    await sleep(pages.length > 1 ? 80 : 200);
  }
  if (cancelled) return;
  Nav.back(1, () => afterScan(pages, from, mode, pages[0]));
}
function afterScan(pages, from, mode, first) {
  if (from === 'home') openDocScreen();
  else if (from === 'doc') renderDoc();
  if (pages.length === 1) openPageById(first.id, true);
  else if (from === 'page') showPage();
  if (S.after === 'text') { S.after = null; extractText([first]); }
  else if (S.after === 'sign') { S.after = null; openEditor(first, { panel: 'sign' }); }
}

/* ================= CAMERA SCREEN: pick a mode, then ML Kit scans ================= */
const CAM_MODES = ['single', 'batch', 'id', 'text', 'sign'];
const CAM_HINT = { single: 'One page', batch: 'Many pages in one document', id: 'Front and back on one A4 page', text: 'Photo → text', sign: 'Scan, then add your signature' };
const CAM_LIMIT = { single: 1, batch: 50, id: 2, text: 1, sign: 1 };
let camStream = null, camTorch = false, camMode = 'single', camBusy = false;
async function camStart() {
  if (camStream || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
  try {
    camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 } }, audio: false });
    if (Nav.top() !== 'camera') { camStop(); return; }
    const v = $('#camVideo'); v.srcObject = camStream; v.play().catch(() => {});
    if (camTorch) setTorch(true);
  } catch (e) { camStream = null; }
}
function camStop() {
  if (camStream) { camStream.getTracks().forEach(t => t.stop()); camStream = null; }
  $('#camVideo').srcObject = null;
}
async function setTorch(on) {
  const t = camStream && camStream.getVideoTracks()[0];
  try { await t.applyConstraints({ advanced: [{ torch: on }] }); return true; } catch (e) { return false; }
}
function setCamMode(m, scroll) {
  camMode = m; ls.set('camMode', m);
  document.querySelectorAll('#camModes button').forEach(b => {
    b.classList.toggle('on', b.dataset.m === m);
    if (scroll && b.dataset.m === m) b.scrollIntoView({ inline: 'center', block: 'nearest', behavior: scroll === 'smooth' ? 'smooth' : 'auto' });
  });
  $('#camHint').textContent = CAM_HINT[m];
}
function openCameraScreen(mode) {
  camMode = CAM_MODES.includes(mode) ? mode : 'single';
  showScreen('camera');
  Nav.push('camera', () => { camStop(); showScreen('home'); });
  requestAnimationFrame(() => setCamMode(camMode, true));
  camStart();
}
$('#camBack').onclick = () => Nav.back();
$('#camFlash').onclick = async () => {
  camTorch = !camTorch;
  $('#camFlash').classList.toggle('on', camTorch);
  $('#camFlash use').setAttribute('href', camTorch ? '#i-flash' : '#i-flashoff');
  if (camStream && !(await setTorch(camTorch)) && camTorch) toast('Flash: use the flash button in the scanner', 2500);
};
$('#camModes').onclick = e => { const b = e.target.closest('button'); if (b) setCamMode(b.dataset.m, 'smooth'); };
(() => {
  const bar = $('#camModes'); let t = 0;
  bar.addEventListener('scroll', () => {
    clearTimeout(t);
    t = setTimeout(() => {
      const mid = bar.getBoundingClientRect().left + bar.clientWidth / 2;
      let best = null, d = 1e9;
      bar.querySelectorAll('button').forEach(b => { const r = b.getBoundingClientRect(), x = Math.abs(r.left + r.width / 2 - mid); if (x < d) { d = x; best = b; } });
      if (best && best.dataset.m !== camMode) setCamMode(best.dataset.m);
    }, 120);
  });
  // swipe left/right on the picture to change mode
  let sx = null, sy = 0;
  const cam = $('#camera');
  cam.addEventListener('touchstart', e => { if (e.target.closest('.cam-bottom, .cam-top')) { sx = null; return; } sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
  cam.addEventListener('touchend', e => {
    if (sx == null) return;
    const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy; sx = null;
    if (Math.abs(dx) < 50 || Math.abs(dy) > Math.abs(dx)) return;
    const i = CAM_MODES.indexOf(camMode) + (dx < 0 ? 1 : -1);
    if (i >= 0 && i < CAM_MODES.length) setCamMode(CAM_MODES[i], 'smooth');
  }, { passive: true });
})();
$('#camShot').onclick = () => camCapture(false);
$('#camImport').onclick = () => camCapture(true);
async function camCapture(fromGallery) {
  if (camBusy) return;
  camBusy = true;
  const m = camMode;
  let images = [];
  try {
    if (fromGallery || !isNative) images = await pickFiles(m === 'batch' || m === 'id');
    else {
      camStop();   // ML Kit needs the camera
      try { images = (await Scanner.scan({ pageLimit: CAM_LIMIT[m], gallery: true })).pages.map(b => b64toBlob(b)); }
      catch (e) { toast(e.message, 4000); }
    }
  } finally { camBusy = false; }
  if (m === 'id') {
    if (images.length && images.length < 2) toast('ID Card needs the front and the back', 3000);
    if (images.length < 2) images = [];
    images = images.slice(0, 2);
  }
  if (!images.length) { if (Nav.top() === 'camera') camStart(); return; }
  camStop();
  Nav.back(1, async () => {
    if (m === 'text') { textFromImage(images[0]); return; }
    newDoc(); S.insertAt = null; S.after = m === 'sign' ? 'sign' : null;
    await addScanned(images, 'home', m === 'batch' || m === 'id' ? m : 'single');
  });
}
/* Extract Text mode: straight from the photo to the text, no document is made */
function textFromImage(blob) {
  return openOcr({ pages: [{ blob }], getClean: async p => p.blob });
}

/* ================= SAVED TEXT (synced with the PC page) ================= */
let savedOff = null;
function openSaved() {
  showScreen('saved');
  savedOff = mountSaved($('#savedList'), { copy: t => copyText(t), toast, confirm: m => confirmDlg(m, '', 'Delete', true) });
  Nav.push('saved', () => { if (savedOff) savedOff(); savedOff = null; showScreen('home'); });
}
$('#savedBack').onclick = () => Nav.back();
$('#ocrCloud').onclick = async () => {
  const ta = $('#ocrText');
  const t = ta.value.slice(ta.selectionStart, ta.selectionEnd) || ta.value;
  try {
    const r = await saveText(t);
    toast(r === 'cloud' ? (navigator.onLine ? 'Saved (with date and time)' : 'Saved on phone. It will sync when online.') : 'Saved on phone. Sign in at Saved Text to sync.', 2800);
  } catch (e) { toast(e.message); }
};

/* ================= CROP (corner adjust) ================= */
const crop = new CropEditor({ onSnap: async () => null });
let cropCtx = null;
const fullQuad = p => [{ x: 0, y: 0 }, { x: p.sw - 1, y: 0 }, { x: p.sw - 1, y: p.sh - 1 }, { x: 0, y: p.sh - 1 }];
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
    await pageSize(page);
    if (!cropCtx || cropCtx.page !== page) return;
    await crop.open(urlFor('src:' + page.id, page.src), page.sw, page.sh, page.quad || fullQuad(page));
  } catch (e) {
    toast('Could not open image: ' + e.message, 3500);
  }
}
$('#cropBack').onclick = () => Nav.back();
$('#cropAuto').onclick = () => { const p = cropCtx && cropCtx.page; if (p) crop.setQuad(fullQuad(p)); };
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
  if (doc && doc.pages.length && !doc.name) { doc.name = await autoName(); await DB.putDoc(doc); }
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
    return `<div class="pg" data-id="${id}"><img src="${src}" alt="" draggable="false"><span class="num">${i + 1}</span><button class="retake" data-retake>Retake</button>${p && p.busy ? '<div class="wait"><div class="spin"></div></div>' : ''}</div>`;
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
}
$('#docBack').onclick = () => Nav.back();
$('#docAddCam').onclick = () => { S.insertAt = null; openCamera('doc', 'batch'); };
$('#docAddImg').onclick = () => { S.insertAt = null; openCamera('doc', 'batch'); };
$('#docSave').onclick = async () => {
  if (!S.doc.pages.length) { toast('Add a page first'); return; }
  if (!S.doc.name) S.doc.name = await autoName();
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
    if (tile && e.target.closest('[data-retake]')) { retakePage(S.pages.get(tile.dataset.id)); return; }
    if (tile) openPage(S.doc.pages.indexOf(tile.dataset.id));
  });
})();

/* Retake: scan only this page again */
async function retakePage(p) {
  if (!p) return;
  let imgs = [];
  if (isNative) {
    try { imgs = (await Scanner.scan({ pageLimit: 1, gallery: true })).pages.map(b => b64toBlob(b)); }
    catch (e) { toast(e.message, 4000); return; }
  } else imgs = await pickFiles(false);
  if (!imgs.length) return;
  Object.assign(p, { src: imgs[0], srcSize: imgs[0].size, quad: null, sw: null, sh: null, rot: 0, edits: null, assets: null, final: null, finalThumb: null, ocr: null });
  previews.delete(p.id); dropUrls(p.id);
  await processPage(p);
  renderDoc();
  toast('Page retaken');
}

/* ================= PAGE VIEW ================= */
function openPage(i) {
  S.cur = Math.max(0, Math.min(i, S.doc.pages.length - 1));
  showScreen('page');
  showPage();
  Nav.push('page', () => { closeFilterBar(true); showScreen('doc'); renderDoc(); });
}
function openPageById(id, withFilters) {
  const i = S.doc.pages.indexOf(id);
  if (i < 0) return;
  if (Nav.top() === 'page') { S.cur = i; showPage(); } else openPage(i);
  if (withFilters && $('#filterPanel').classList.contains('hidden')) $('#pageFilter').onclick();
}
function curPage() { return S.pages.get(S.doc.pages[S.cur]); }
function showPage() {
  const p = curPage();
  if (!p) return;
  $('#pageTitle').textContent = `${S.cur + 1} / ${S.doc.pages.length}`;
  $('#pageImg').src = urlFor('out:' + p.id, pageBlob(p));
  $('#pageBusy').classList.toggle('hidden', !p.busy);
  if (!$('#filterPanel').classList.contains('hidden')) markFilter();
}
$('#pageBack').onclick = () => Nav.back();
$('#pageEdit').onclick = () => afterFilters(() => openEditor(curPage()));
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
  if (v === 'cam' || v === 'img') openCamera('page', 'batch');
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
  if (!$('#filterPanel').classList.contains('hidden')) { Nav.back(); return; }
  $('#filterPanel').classList.remove('hidden');
  $('#pageFilter').classList.add('on');
  Nav.push('filters', () => closeFilterBar(true));
  buildFilterBar();
};
function closeFilterBar(fromNav) {
  if ($('#filterPanel').classList.contains('hidden')) return;
  $('#filterPanel').classList.add('hidden');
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
      pv[f] = URL.createObjectURL(await smallRender(p, f));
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

/* small preview of a page with a filter (filter buttons) */
async function smallRender(p, f) {
  await pageSize(p);
  const r = await procW().call('render', { blob: p.src, quad: p.quad, sw: p.sw, sh: p.sh, filter: f, rot: p.rot || 0, maxSide: 500, quality: 0.7 });
  return r.thumb;
}
/* Compare: hold to see the photo before cleaning */
(() => {
  const b = $('#fCompare');
  const on = () => { const p = curPage(); if (p && p.orig) { $('#pageImg').src = urlFor('cmp:' + p.id, p.orig); b.classList.add('on'); } };
  const off = () => { b.classList.remove('on'); showPage(); };
  b.addEventListener('pointerdown', on);
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => b.addEventListener(ev, off));
  b.addEventListener('click', () => { if (!('ontouchstart' in window)) toast('Hold to compare'); });
})();
$('#fAll').onclick = async () => {
  const cur = curPage();
  const others = S.doc.pages.map(id => S.pages.get(id)).filter(p => p && p !== cur && p.filter !== cur.filter);
  if (!others.length) { toast('All pages already use ' + FILTERS.find(x => x[0] === cur.filter)[1]); return; }
  others.forEach(p => { p.filter = cur.filter; previews.delete(p.id); processPage(p); });
  toast(`${FILTERS.find(x => x[0] === cur.filter)[1]} applied to all pages`);
};
// close the filter panel first (one Back step), then open the next screen
function afterFilters(fn) { if ($('#filterPanel').classList.contains('hidden')) fn(); else { $('#filterPanel').classList.add('hidden'); $('#pageFilter').classList.remove('on'); Nav.back(1, fn); } }
$('#pageText').onclick = () => afterFilters(() => extractText([curPage()]));

/* Extract Text (OCR) */
function extractText(pages) {
  return openOcr({
    pages,
    getClean: async p => { await waitPage(p); return cleanImage(p); },
    onSaved: async (p, text) => {
      p.ocr = text; await savePage(p);
      if (S.doc) { S.doc.ocr = S.doc.pages.map(id => (S.pages.get(id) || {}).ocr || '').join('\n'); await DB.putDoc(S.doc); }
    }
  });
}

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
  await addScanned(files, from, files.length === 1 ? 'single' : 'batch');
}

/* ================= SHARE TARGET (photos shared from other apps) ================= */
async function nativeShared() {
  try {
    const r = await Scanner.getShared();
    if (!r.images || !r.images.length) return;
    const files = r.images.map(b => new File([b64toBlob(b)], 'shared.jpg', { type: 'image/jpeg' }));
    newDoc(); S.insertAt = null;
    await importFiles(files, 'home');
  } catch (e) { toast('Could not open shared image'); }
}
async function checkShared() {
  if (isNative) { nativeShared(); Scanner.addListener('shared', () => nativeShared()); return; }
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
  if (isNative || true) {
    let pv = previews.get(p.id);
    if (!pv) { pv = {}; previews.set(p.id, pv); }
    for (const [f] of FILTERS) {
      if (pv[f]) { cb(f, pv[f]); continue; }
      enqueue(async () => { if (!pv[f]) pv[f] = URL.createObjectURL(await smallRender(p, f)); cb(f, pv[f]); }).catch(() => {});
    }
    return;
  }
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
    try { await shareBlobs([{ blob: pageBlob(p), name }], name); } catch (e) { toast(e.message, 3000); }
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
  if (v === 'pdf') return quickPdf(pages, shareFirst);
  if (v === 'img') return quickImages(pages);
  if (v === 'txt' || v === 'copy') return extractText(pages);
}

/* --- PDF / images: saved straight away with the document's name --- */
function docName() { return safeName(S.doc.name || 'Scan'); }
async function quickPdf(pages, share) {
  toast(share ? 'Preparing PDF…' : 'Saving PDF…');
  try {
    const enc = await encodeAll(pages, { quality: 0.85 });
    const pdf = await makePdf(enc.enc, 'a4', S.doc.name || 'Scan');
    const name = docName() + '.pdf';
    if (share) await shareBlobs([{ blob: pdf, name }], name);
    else toast('Saved to ' + await saveBlob(pdf, name) + ': ' + name, 3500);
  } catch (e) { toast(e.message, 3500); }
}
async function quickImages(pages) {
  try {
    const enc = await encodeAll(pages, { quality: 0.9 });
    let where = '';
    for (let i = 0; i < enc.enc.length; i++) where = await saveBlob(enc.enc[i].blob, docName() + (pages.length > 1 ? '-' + (i + 1) : '') + '.jpg');
    toast(`Saved ${pages.length} image${pages.length > 1 ? 's' : ''} to ${where}`, 3500);
  } catch (e) { toast(e.message, 3500); }
}

/* --- PDF (old dialog, not used) --- */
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

/* generic sheet with custom HTML; resolves with the sheet element once shown */
function customSheet(html) { return Promise.resolve(openCustomSheet(html)); }


/* ================= UPDATES ================= */
$('#homeMore').onclick = async () => {
  const v = await menuDlg([{ icon: 'update', label: 'Check for update', value: 'update' }, { icon: 'user', label: 'Settings', value: 'acc' }]);
  if (v === 'update') checkUpdate(true);
  else if (v === 'acc') setTab('account');
};
async function checkUpdate(manual) {
  if (!isNative) { if (manual) updateDialog(); return; }
  let info, rel;
  try { info = await Scanner.appInfo(); } catch (e) { return; }
  try { rel = await latestRelease(); } catch (e) { if (manual) toast("Couldn't check. Connect to the internet and try again.", 3000); return; }
  if (rel.code <= info.versionCode) {
    if (manual) infoDlg("You're up to date", `<p>Cam Scanner <b>${esc(info.versionName)}</b> is the latest version.</p>`);
    return;
  }
  if (!manual && S.updLater) return;
  updatePopup(rel, info);
}
async function updatePopup(rel, info) {
  const ui = await customSheet(`<h3>Update available – v${esc(rel.name)}</h3>
    <p class="upd-ver">You have ${esc(info.versionName)}</p>
    <div class="opt-label">What's new</div>${notesHtml(rel.notes)}
    <p class="upd-safe">Your scans are kept.</p>
    <div class="progress hidden" id="uProg"><i></i></div><p class="upd-status hidden" id="uStatus"></p>
    <div class="row" id="uBtns"><button class="btn sec" data-v="later">Later</button><button class="btn pri" data-v="go">${icon('update')} Update Now</button></div>`);
  ui.querySelector('[data-v=later]').onclick = () => { S.updLater = true; Nav.back(); };
  ui.querySelector('[data-v=go]').onclick = async () => {
    const prog = ui.querySelector('#uProg'), st = ui.querySelector('#uStatus');
    prog.classList.remove('hidden'); st.classList.remove('hidden');
    ui.querySelector('#uBtns').innerHTML = '';
    st.textContent = 'Downloading…';
    const h = await Scanner.addListener('downloadProgress', e => {
      if (e.total > 0) prog.firstChild.style.width = Math.round(e.loaded / e.total * 100) + '%';
      st.textContent = e.total > 0 ? `Downloading ${fmtSize(e.loaded)} of ${fmtSize(e.total)}` : `Downloading ${fmtSize(e.loaded)}`;
    });
    let path;
    try { path = (await Scanner.downloadApk({ url: DIRECT_APK })).path; } catch (e) {
      h.remove(); st.textContent = e.message;
      ui.querySelector('#uBtns').innerHTML = '<button class="btn sec" data-v="close">Close</button>';
      ui.querySelector('[data-v=close]').onclick = () => Nav.back();
      return;
    }
    h.remove();
    prog.firstChild.style.width = '100%';
    const install = async () => {
      const r = await Scanner.installApk({ path });
      if (r.needsPermission) {
        st.innerHTML = 'Allow Cam Scanner to install updates: turn on <b>Allow from this source</b>, then come back here.';
        ui.querySelector('#uBtns').innerHTML = '<button class="btn sec" data-v="close">Later</button><button class="btn pri" data-v="inst">Install</button>';
        ui.querySelector('[data-v=close]').onclick = () => Nav.back();
        ui.querySelector('[data-v=inst]').onclick = install;
        const rh = await AppPlugin.addListener('resume', () => { rh.remove(); install(); });
      } else {
        st.textContent = 'Opening the installer… tap Update there.';
        ui.querySelector('#uBtns').innerHTML = '<button class="btn sec" data-v="close">Close</button><button class="btn pri" data-v="inst">Install</button>';
        ui.querySelector('[data-v=close]').onclick = () => Nav.back();
        ui.querySelector('[data-v=inst]').onclick = install;
      }
    };
    install();
  };
}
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
  if (isNative) { setTimeout(() => checkUpdate(false), 2500); return; }
  setTimeout(async () => {
    const rel = await quietCheck();
    if (!rel) return;
    S.pendingRelease = rel;
    $('#updNoteText').textContent = `Update available · ${rel.name}`;
    $('#updNote').classList.remove('hidden');
  }, 2500);
}

/* ================= start ================= */
initOcrScreen(() => S.doc && S.doc.name);
if (isNative && AppPlugin) {
  // Back closes the top dialog/screen; on Home, twice within 2 s exits
  AppPlugin.addListener('backButton', () => {
    if (Nav.stack.length) { history.back(); return; }
    const now = Date.now();
    if (now - (S.lastBack || 0) < 2000) AppPlugin.exitApp();
    else { S.lastBack = now; toast('Press back again to exit', 2000); }
  });
}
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
