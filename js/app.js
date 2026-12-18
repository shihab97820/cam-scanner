/* Cam Scanner - main app controller */
import { $, uid, icon, esc, fmtSize, fmtDate, toast, Nav, showScreen, confirmDlg, promptDlg, menuDlg, infoDlg, openCustomSheet } from './ui.js';
import { DB } from './db.js';
import { ImgWorker } from './imgworker.js';
import { Camera } from './camera.js';
import { CropEditor } from './crop.js';
import { Editor, signaturePad } from './editor.js';
import { renderFinal, hasEdits, rotateEdits, pageBlob, pageThumb } from './compose.js';
import { readLaunchVersion, installedVersion, inApp, latestRelease, downloadApk, quietCheck, DIRECT_APK } from './update.js';
import { isNative, Scanner, AppPlugin, b64toBlob, blobToB64, saveBlob, shareBlobs } from './native.js';
import { openOcr, initOcrScreen, getGeminiKey, setGeminiKey } from './ocr.js';
import { encodeAll, makePdf, download, safeName, shareFiles, canShareFiles, ocrPages } from './export.js';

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
  filter: fixFilter(ls.get('filter', 'magicpro')),
  cur: 0,            // page index in page view
  insertAt: null,    // where new pages go (null = end)
  camFrom: 'home',
  after: null,       // what to do after a scan: 'text' | 'sign'
  tab: 'home',
  view: ls.get('view', 'list'),
  fview: ls.get('fview', 'grid'),
  ffilter: 'all'
};

/* ---------- worker (browser engine) ---------- */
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

/* ---------- scan engine: native OpenCV on Android, OpenCV.js worker in a browser ---------- */
const qToArr = q => q.flatMap(p => [p.x, p.y]);
const arrToQ = a => [0, 1, 2, 3].map(i => ({ x: a[i * 2], y: a[i * 2 + 1] }));
async function nativePath(page) {
  if (page.npath) return page.npath;
  const r = await Scanner.writeTemp({ data: await blobToB64(page.src), ext: 'jpg' });
  page.npath = r.path;
  return r.path;
}
async function nativeCall(page, fn, args) {
  try { return await Scanner[fn](Object.assign({ path: await nativePath(page) }, args)); } catch (e) {
    // the cached photo file may have been cleaned up by Android: write it again once
    page.npath = null;
    return Scanner[fn](Object.assign({ path: await nativePath(page) }, args));
  }
}
async function makeThumb(blob) {
  const bmp = await createImageBitmap(blob);
  const w = 360, h = Math.round(bmp.height * w / bmp.width);
  const c = new OffscreenCanvas(w, h);
  c.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close();
  return c.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
}
async function analyzePage(page) {
  if (isNative) {
    const r = await nativeCall(page, 'detect', {});
    page.sw = r.width; page.sh = r.height; page.autoQuad = arrToQ(r.quad); page.conf = r.conf; page.source = r.source;
  } else {
    const r = await procW().call('analyze', { key: page.id, blob: page.src, portrait: page.portrait });
    if (r.blob) page.src = r.blob;
    page.sw = r.w; page.sh = r.h; page.autoQuad = r.quad; page.conf = r.conf; page.source = r.source;
  }
  if (!page.quad) page.quad = page.autoQuad;
}
async function renderPage(page) {
  if (isNative) {
    const r = await nativeCall(page, 'process', { quad: page.quad ? qToArr(page.quad) : null, filter: page.filter, rotate: page.rot || 0, original: true, dewarp: page.flat !== false });
    if (!page.quad) { page.quad = arrToQ(r.quad); page.autoQuad = page.quad; page.conf = r.conf; page.source = r.source; page.sw = r.width; page.sh = r.height; }
    const pg = r.pages[0];
    page.out = b64toBlob(pg.image); page.orig = b64toBlob(pg.original); page.w = pg.width; page.h = pg.height;
    page.thumb = await makeThumb(page.out);
  } else {
    const r = await procW().call('render', { key: page.id, blob: page.src, quad: page.quad, filter: page.filter, rot: page.rot, original: true, dewarp: page.flat !== false });
    page.out = r.blob; page.thumb = r.thumb; page.orig = r.orig; page.w = r.w; page.h = r.h;
  }
  await updateFinal(page);
}
/* Magic Pro image of a page (for text reading) */
async function cleanImage(page) {
  if (page.filter === 'magicpro' && page.out) return page.out;
  if (isNative) {
    const r = await nativeCall(page, 'process', { quad: page.quad ? qToArr(page.quad) : null, filter: 'magicpro', rotate: page.rot || 0, maxSide: 2600 });
    return b64toBlob(r.pages[0].image);
  }
  const r = await enqueue(() => procW().call('render', { key: page.id, blob: page.src, quad: page.quad, filter: 'magicpro', rot: page.rot, maxSide: 2600 }));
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
      if (analyze || (!isNative && page.sw == null)) await analyzePage(page);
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
$('#homeScan').onclick = () => startScan('single');
document.querySelectorAll('[data-act]').forEach(b => b.onclick = () => quickAction(b.dataset.act));
function quickAction(a) {
  if (a === 'scan' || a === 'single') startScan('single');
  else if (a === 'batch' || a === 'book' || a === 'id') startScan(a);
  else if (a === 'import') { newDoc(); S.insertAt = null; S.after = null; pickImages('home'); }
  else if (a === 'text') startScan('single', 'text');
  else if (a === 'sign') startScan('single', 'sign');
  else if (a === 'all') setTab('tools');
  else if (a === 'edit' || a === 'erase') { toast('Open a document, tap a page, then tap Edit', 3000); setTab('files'); }
}

/* account */
function renderAccount() {
  const t = ls.get('theme', 'auto');
  document.querySelectorAll('#themeSeg button').forEach(b => b.classList.toggle('on', b.dataset.t === t));
  $('#gemKey').value = getGeminiKey();
  $('#gemState').textContent = getGeminiKey() ? 'Key saved. Text is read online when internet is available.' : 'No key: text is read offline.';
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

/* ================= SCAN: camera -> scan line -> clean page ================= */
const MODE_HINT = { single: 'Tap the button to scan', batch: 'Batch: scan each page, then tap Done', book: 'Book: scan the open book', id: 'Scan the FRONT of the card' };
function startScan(mode, after) { newDoc(); S.insertAt = null; S.after = after || null; openCamera('home', mode); }

async function askCamera() {
  if (ls.get('camAsked', '') === '1') return true;
  const ok = await confirmDlg('Camera access', 'Cam Scanner uses the camera only to scan your documents. Photos never leave your phone.', 'Continue');
  if (ok) ls.set('camAsked', '1');
  return ok;
}
async function openCamera(from, mode) {
  S.camFrom = from;
  if (mode) setMode(mode);
  if (isNative) return nativeScan(from, S.mode);
  showScreen('camera');
  Nav.push('camera', closeCamera);
  updateCamThumb();
  if (!await askCamera()) { Nav.back(); return; }
  if (Nav.top() !== 'camera') return;
  await startCamera();
}
async function nativeScan(from, mode) {
  if (!await askCamera()) return;
  try {
    if (mode === 'id') {
      const a = await Scanner.capture({ hint: 'Scan the FRONT of the card' });
      if (!a.paths.length) return;
      const b = await Scanner.capture({ hint: 'Now scan the BACK of the card' });
      if (!b.paths.length) return;
      return idCardNative(a.paths[0], b.paths[0], from);
    }
    const r = await Scanner.capture({ multi: mode === 'batch' || mode === 'book', hint: MODE_HINT[mode] });
    if (!r.paths.length) { if (r.error === 'permission') toast('Camera permission is needed to scan', 3000); return; }
    const pages = [];
    for (const path of r.paths) {
      if (mode === 'book') pages.push(...await bookPagesNative(path));
      else {
        const blob = b64toBlob((await Scanner.readFile({ path })).data);
        pages.push(await addPage(blob, { npath: path, filter: S.filter }));
      }
    }
    await scanReveal(pages, from, mode);
  } catch (e) { toast('Scan failed: ' + e.message, 3500); }
}
async function bookPagesNative(path) {
  const r = await Scanner.process({ path, filter: 'original', book: true });
  const out = [];
  for (const pg of r.pages) {
    const blob = b64toBlob(pg.image);
    const p = await addPage(blob, { filter: S.filter, sw: pg.width, sh: pg.height });
    p.quad = [{ x: 0, y: 0 }, { x: pg.width - 1, y: 0 }, { x: pg.width - 1, y: pg.height - 1 }, { x: 0, y: pg.height - 1 }];
    p.autoQuad = p.quad; p.conf = 1; p.source = 'book';
    out.push(p);
  }
  return out;
}
/* ID card front + back on one A4 page at real card size (85.6 x 54 mm, 300 dpi) */
async function idCardNative(pathA, pathB, from) {
  const W = 2480, H = 3508, CW = 1011, CH = 638;
  const c = new OffscreenCanvas(W, H), x = c.getContext('2d');
  x.fillStyle = '#fff'; x.fillRect(0, 0, W, H);
  let i = 0;
  for (const path of [pathA, pathB]) {
    const r = await Scanner.process({ path, filter: S.filter === 'original' ? 'magicpro' : S.filter });
    let bmp = await createImageBitmap(b64toBlob(r.pages[0].image));
    let w = bmp.width, h = bmp.height, rot = h > w;
    if (rot) [w, h] = [h, w];
    const s = Math.min(CW / w, CH / h), dw = w * s, dh = h * s, dx = (W - dw) / 2, dy = [H * 0.2, H * 0.56][i++];
    x.save(); x.translate(dx + dw / 2, dy + dh / 2); if (rot) x.rotate(-Math.PI / 2);
    x.drawImage(bmp, -(rot ? dh : dw) / 2, -(rot ? dw : dh) / 2, rot ? dh : dw, rot ? dw : dh); x.restore();
    bmp.close();
  }
  const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
  const p = await addPage(blob, { filter: 'original', sw: W, sh: H });
  p.quad = [{ x: 0, y: 0 }, { x: W - 1, y: 0 }, { x: W - 1, y: H - 1 }, { x: 0, y: H - 1 }]; p.conf = 1; p.flat = false;
  await scanReveal([p], from, 'id');
}

/* Processing screen: the photo with a moving scan line, then the clean page appears behind the line. */
const sleep = ms => new Promise(r => setTimeout(r, ms));
function fitBox(w, h) {
  const st = $('#procStage').getBoundingClientRect();
  const s = Math.min((st.width - 32) / w, (st.height - 32) / h);
  Object.assign($('#procBox').style, { width: Math.round(w * s) + 'px', height: Math.round(h * s) + 'px' });
}
async function imgSize(blob) { const b = await createImageBitmap(blob); const r = [b.width, b.height]; b.close(); return r; }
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
    $('#procHint').textContent = 'Finding the page and cleaning it…';
    fitBox(...await imgSize(p.src));
    A.src = urlFor('pa:' + p.id, p.src); B.removeAttribute('src');
    B.style.clipPath = 'inset(0 0 100% 0)';
    line.style.top = '0'; line.classList.add('loop');
    const t0 = Date.now();
    await processPage(p, !p.quad);
    if (cancelled) break;
    line.classList.remove('loop');
    if (!p.out) continue;
    // phase 2: straight page; the clean version is revealed behind the line
    fitBox(p.w, p.h);
    A.src = urlFor('po:' + p.id, p.orig || p.out); B.src = urlFor('pb:' + p.id, p.out);
    await Promise.all([A.decode().catch(() => {}), B.decode().catch(() => {})]);
    const dur = pages.length > 1 ? 700 : Math.max(900, 1800 - (Date.now() - t0) / 2);
    const start = performance.now();
    await new Promise(res => {
      const step = now => {
        const f = Math.min(1, (now - start) / dur), e = f < .5 ? 2 * f * f : 1 - Math.pow(-2 * f + 2, 2) / 2;
        line.style.top = (e * 100) + '%';
        B.style.clipPath = `inset(0 0 ${100 - e * 100}% 0)`;
        if (f < 1 && !cancelled) requestAnimationFrame(step); else res();
      };
      requestAnimationFrame(step);
    });
    $('#procHint').textContent = 'Done';
    await sleep(pages.length > 1 ? 150 : 350);
  }
  if (cancelled) return;
  const first = pages[0];
  Nav.back(1, () => afterScan(pages, from, mode, first));
}
function afterScan(pages, from, mode, first) {
  const unsure = first && (first.source === 'full' || (first.conf || 0) < 0.35) && mode !== 'id' && first.source !== 'book';
  const show = () => {
    if (from === 'home') openDocScreen();
    else if (from === 'doc') renderDoc();
    if (pages.length === 1 || mode === 'single') openPageById(first.id, true);
    else if (from === 'page') showPage();
    if (S.after === 'text') { const a = S.after; S.after = null; if (a) extractText([first]); }
    else if (S.after === 'sign') { S.after = null; openEditor(first, { panel: 'sign' }); }
  };
  if (unsure) {
    // not sure where the paper is: let the user place the corners (best guess already set)
    openCrop(first, {
      from: 'scan',
      onNext: () => { first.autoQuad = first.autoQuad || first.quad; processPage(first); Nav.back(1, show); },
      onCancel: () => show()
    });
  } else show();
}

/* ---------- browser camera (manual shutter) ---------- */
const video = $('#camVideo'), overlay = $('#camOverlay');
const cam = new Camera(video);
const C = { on: false, capturing: false };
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
  C.on = true;
  setHint(MODE_HINT[S.mode] || 'Tap the button to scan');
}
function stopCamera() { C.on = false; cam.stop(); }
function closeCamera() {
  stopCamera();
  if (S.noCamClose) { S.noCamClose = false; showScreen(S.camFrom === 'page' ? 'page' : S.camFrom === 'doc' ? 'doc' : 'home'); return; }
  if (S.camFrom === 'home') {
    if (S.doc && S.doc.pages.length) openDocScreen(); else { showScreen('home'); renderHome(); }
  } else if (S.camFrom === 'page') { showScreen('page'); showPage(); } else { showScreen('doc'); renderDoc(); }
}
document.addEventListener('visibilitychange', () => {
  if (Nav.top() !== 'camera') return;
  if (document.hidden) { if (C.on) stopCamera(); } else if (!C.on) startCamera();
});
function setHint(t) { $('#camHint').textContent = t; }
function setMode(m) {
  S.mode = m; ls.set('mode', m);
  document.querySelectorAll('#camModes button').forEach(b => b.classList.toggle('on', b.dataset.mode === m));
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
$('#camTorch').onclick = async () => { await cam.setTorch(!cam.torch); updateTorchBtn(); };
$('#camModes').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { setMode(b.dataset.mode); setHint(MODE_HINT[b.dataset.mode]); idShots = []; } });
$('#camShutter').onclick = () => capture();
let idShots = [];
async function capture() {
  if (C.capturing || !C.on) return;
  C.capturing = true;
  const fx = $('#camFlashFx');
  fx.classList.add('go'); setTimeout(() => fx.classList.remove('go'), 60);
  if (navigator.vibrate) try { navigator.vibrate(30); } catch (e) { /* ignore */ }
  try {
    const { blob } = await cam.takePhoto();
    if (!blob) throw new Error('No image');
    const portrait = video.videoHeight > video.videoWidth;
    if (S.mode === 'id') { await captureId(blob); return; }
    if (S.mode === 'book') { await captureBook(blob, portrait); return; }
    const page = await addPage(blob, { portrait, filter: S.filter });
    updateCamThumb();
    if (S.mode === 'single') {
      stopCamera();
      S.noCamClose = true;
      Nav.back(1, () => scanReveal([page], S.camFrom, 'single'));
    } else {
      processPage(page, true);
      setHint(`Page ${S.doc.pages.length} added`);
    }
  } catch (e) {
    toast('Capture failed: ' + (e.message || e), 3000);
  } finally {
    setTimeout(() => { C.capturing = false; }, 500);
  }
}
async function captureId(blob) {
  idShots.push(blob);
  if (idShots.length === 1) { setHint('Now scan the BACK of the card'); toast('Front done. Turn the card over.', 2500); return; }
  const blobs = idShots; idShots = [];
  setHint('Making ID page…');
  const r = await enqueue(() => procW().call('idcard', { blobs, filter: S.filter === 'original' ? 'magicpro' : S.filter }));
  const page = await addPage(r.blob, { filter: 'original', sw: r.w, sh: r.h, flat: false });
  page.quad = [{ x: 0, y: 0 }, { x: r.w - 1, y: 0 }, { x: r.w - 1, y: r.h - 1 }, { x: 0, y: r.h - 1 }];
  processPage(page);
  updateCamThumb();
  setHint('ID page added');
}
async function captureBook(blob, portrait) {
  setHint('Splitting pages…');
  const key = uid();
  const r = await enqueue(async () => {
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
  updateCamThumb();
  setHint(S.doc.pages.length + ' pages');
}

/* ================= CROP (corner adjust) ================= */
const crop = new CropEditor({
  onSnap: async (quad) => {
    const p = cropCtx && cropCtx.page;
    if (!p || isNative) return null;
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
    if (page.sw == null || !page.autoQuad) await enqueue(() => analyzePage(page));
    if (!cropCtx || cropCtx.page !== page) return;
    await crop.open(urlFor('src:' + page.id, page.src), page.sw, page.sh, page.quad || page.autoQuad);
  } catch (e) {
    toast('Could not open image: ' + e.message, 3500);
  }
}
$('#cropBack').onclick = () => Nav.back();
$('#cropAuto').onclick = () => { const p = cropCtx && cropCtx.page; if (p && p.autoQuad) crop.setQuad(p.autoQuad); };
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
  if (isNative) {
    const r = await nativeCall(p, 'process', { quad: p.quad ? qToArr(p.quad) : null, filter: f, rotate: p.rot || 0, maxSide: 420, dewarp: p.flat !== false });
    return b64toBlob(r.pages[0].image);
  }
  if (p.sw == null) await analyzePage(p);
  const r = await procW().call('render', { key: p.id, blob: p.src, quad: p.quad, filter: f, rot: p.rot, maxSide: 500, quality: 0.7, dewarp: p.flat !== false });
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
  const pages = [];
  for (const f of files) pages.push(await addPage(f, { filter: S.filter }));
  await scanReveal(pages, from, pages.length === 1 ? 'single' : 'batch');
}

/* ================= SHARE TARGET (photos shared from other apps) ================= */
async function nativeShared() {
  try {
    const r = await Scanner.getShared();
    if (!r.paths || !r.paths.length) return;
    const files = [];
    for (const path of r.paths) files.push(new File([b64toBlob((await Scanner.readFile({ path })).data)], 'shared.jpg', { type: 'image/jpeg' }));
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
  if (v === 'txt' || v === 'copy') return extractText(pages);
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
