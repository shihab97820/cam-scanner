/* Save / share: multi-page PDF (own tiny PDF writer), JPG images, OCR text (Tesseract, offline). */
import { pageBlob } from './compose.js';

/* ---------- re-encode pages (compression) ---------- */
export async function encodePage(blob, maxSide, quality) {
  const bmp = await createImageBitmap(blob);
  const s = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * s)), h = Math.max(1, Math.round(bmp.height * s));
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  const out = await c.convertToBlob({ type: 'image/jpeg', quality });
  return { blob: out, w, h };
}

/* Encode all pages; if `limit` (bytes) is given, step quality / resolution down until it fits. */
export async function encodeAll(pages, { quality = 0.85, limit = 0, onStep } = {}) {
  const blobs = pages.map(pageBlob);
  const ladder = [];
  const q0 = Math.max(0.1, Math.min(1, quality));
  if (!limit) ladder.push([3300, q0]);
  else {
    for (const side of [3300, 2480, 2000, 1700, 1400, 1200, 1000, 850]) {
      for (const q of [q0, 0.7, 0.55, 0.42, 0.32]) if (q <= q0 + 1e-6) ladder.push([side, q]);
    }
  }
  let best = null;
  // skip ladder steps quickly: estimate from the first page, then verify with all pages
  for (let i = 0; i < ladder.length; i++) {
    const [side, q] = ladder[i];
    if (limit && pages.length > 1 && i < ladder.length - 1) {
      const one = await encodePage(blobs[0], side, q);
      if (one.blob.size * pages.length > limit * 1.08) { if (onStep) onStep(i / ladder.length); continue; }
    }
    const enc = [];
    let total = 0;
    for (const b of blobs) { const e = await encodePage(b, side, q); enc.push(e); total += e.blob.size; }
    best = { enc, total, side, q };
    if (!limit || total <= limit) break;
    if (onStep) onStep(i / ladder.length);
  }
  return best;
}

/* ---------- minimal PDF writer (JPEG pages) ---------- */
const PAGE_SIZES = { a4: [595.28, 841.89], letter: [612, 792] };
export async function makePdf(enc, size = 'a4', title = '') {
  const te = new TextEncoder();
  const chunks = []; let len = 0; const offs = [];
  const put = (x) => { const b = typeof x === 'string' ? te.encode(x) : x; chunks.push(b); len += b.length; };
  const obj = (n, body) => { offs[n] = len; put(`${n} 0 obj\n`); body(); put('\nendobj\n'); };
  put('%PDF-1.4\n'); put(new Uint8Array([37, 226, 227, 207, 211, 10]));
  const n = enc.length;
  // objects: 1 catalog, 2 pages, 3 info, then per page: page, content, image
  const kids = [];
  for (let i = 0; i < n; i++) kids.push(`${4 + i * 3} 0 R`);
  obj(1, () => put('<< /Type /Catalog /Pages 2 0 R >>'));
  obj(2, () => put(`<< /Type /Pages /Count ${n} /Kids [${kids.join(' ')}] >>`));
  const esc = s => String(s).replace(/[\\()]/g, m => '\\' + m).replace(/[^\x20-\x7e]/g, '?');
  obj(3, () => put(`<< /Producer (Cam Scanner) /Title (${esc(title)}) >>`));
  for (let i = 0; i < n; i++) {
    const { blob, w, h } = enc[i];
    const data = new Uint8Array(await blob.arrayBuffer());
    let PW, PH;
    if (size === 'fit') { PW = w * 72 / 200; PH = h * 72 / 200; } // 200 dpi
    else { [PW, PH] = PAGE_SIZES[size] || PAGE_SIZES.a4; if (w > h) [PW, PH] = [PH, PW]; }
    const s = Math.min(PW / w, PH / h);
    const dw = w * s, dh = h * s, dx = (PW - dw) / 2, dy = (PH - dh) / 2;
    const pn = 4 + i * 3, cn = pn + 1, im = pn + 2;
    obj(pn, () => put(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW.toFixed(2)} ${PH.toFixed(2)}] /Resources << /XObject << /Im${i} ${im} 0 R >> >> /Contents ${cn} 0 R >>`));
    const content = `q ${dw.toFixed(2)} 0 0 ${dh.toFixed(2)} ${dx.toFixed(2)} ${dy.toFixed(2)} cm /Im${i} Do Q`;
    obj(cn, () => put(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`));
    obj(im, () => {
      put(`<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${data.length} >>\nstream\n`);
      put(data);
      put('\nendstream');
    });
  }
  const total = 4 + n * 3;
  const xref = len;
  let x = `xref\n0 ${total}\n0000000000 65535 f \n`;
  for (let i = 1; i < total; i++) x += String(offs[i]).padStart(10, '0') + ' 00000 n \n';
  put(x);
  put(`trailer\n<< /Size ${total} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(chunks, { type: 'application/pdf' });
}

/* ---------- save / share ---------- */
export function safeName(name) {
  return (String(name || 'Scan').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Scan').slice(0, 80);
}
export function download(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 60000);
}
export function canShareFiles(files) {
  try { return !!(navigator.canShare && navigator.canShare({ files })); } catch (e) { return false; }
}
export async function shareFiles(files, title) {
  if (!canShareFiles(files)) throw new Error('Sharing files is not supported on this device');
  try { await navigator.share({ files, title }); return true; } catch (e) { if (e.name === 'AbortError') return false; throw e; }
}

/* ---------- OCR (Tesseract.js, all files local) ---------- */
let ocrWorkerP = null;
function loadScript(src) {
  return new Promise((res, rej) => {
    if (window.Tesseract) return res();
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = () => rej(new Error('OCR engine missing'));
    document.head.appendChild(s);
  });
}
let ocrLogger = null;
async function ocrWorker() {
  if (!ocrWorkerP) {
    ocrWorkerP = (async () => {
      await loadScript('lib/tesseract/tesseract.min.js');
      const base = new URL('lib/tesseract/', location.href).href;
      return window.Tesseract.createWorker(['ben', 'eng'], 1, {
        workerPath: base + 'worker.min.js',
        corePath: base,
        langPath: base + 'lang',
        gzip: true,
        workerBlobURL: false,
        logger: m => { if (ocrLogger) ocrLogger(m); }
      });
    })();
    ocrWorkerP.catch(() => { ocrWorkerP = null; });
  }
  return ocrWorkerP;
}
async function rotateBlob(blob, deg) {
  const bmp = await createImageBitmap(blob);
  const sw = deg % 180 !== 0;
  const c = new OffscreenCanvas(sw ? bmp.height : bmp.width, sw ? bmp.width : bmp.height);
  const ctx = c.getContext('2d');
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate(deg * Math.PI / 180);
  ctx.drawImage(bmp, -bmp.width / 2, -bmp.height / 2);
  bmp.close();
  return c.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
}
/* pages -> text, onProgress(0..1, label) */
export async function ocrPages(pages, onProgress) {
  const n = pages.length;
  let cur = 0;
  ocrLogger = m => {
    if (!onProgress) return;
    if (m.status === 'recognizing text') onProgress((cur + (m.progress || 0)) / n, `Reading page ${cur + 1} of ${n}`);
    else onProgress(cur / n, 'Loading text engine…');
  };
  const w = await ocrWorker();
  const out = [];
  for (cur = 0; cur < n; cur++) {
    // a moderate size is faster and just as accurate for OCR
    const { blob } = await encodePage(pageBlob(pages[cur]), 2200, 0.92);
    let r = await w.recognize(blob);
    // page upside down or sideways? try the other orientations when the result looks poor
    if (r.data.confidence < 70) {
      for (const deg of [180, 90, 270]) {
        if (onProgress) onProgress(cur / n, 'Checking page direction…');
        const r2 = await w.recognize(await rotateBlob(blob, deg));
        if (r2.data.confidence > r.data.confidence + 8) r = r2;
        if (r.data.confidence >= 75) break;
      }
    }
    out.push(r.data.text.trim());
  }
  ocrLogger = null;
  return out.length > 1 ? out.map((t, i) => `--- Page ${i + 1} ---\n${t}`).join('\n\n') : (out[0] || '');
}
