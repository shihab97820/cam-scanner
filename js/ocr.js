/* Extract Text: Bangla + English.
 * Online (when a Gemini key is set and internet works): Google Gemini reads the cleaned page.
 * Offline / fallback: Tesseract with the best-quality ben + eng models (downloaded once, then cached).
 */
import { $, esc, toast, Nav, showScreen } from './ui.js';
import { copyText, shareText, saveBlob } from './native.js';

const KEY = 'geminiKey';
export function getGeminiKey() { try { return localStorage.getItem(KEY) || ''; } catch (e) { return ''; } }
export function setGeminiKey(k) { try { if (k) localStorage.setItem(KEY, k.trim()); else localStorage.removeItem(KEY); } catch (e) { /* ignore */ } }

/* ---------- image prep ---------- */
async function toJpeg(blob, width, quality) {
  const bmp = await createImageBitmap(blob);
  const s = Math.min(1, width / bmp.width);
  const c = new OffscreenCanvas(Math.round(bmp.width * s), Math.round(bmp.height * s));
  const x = c.getContext('2d');
  x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
  x.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  return c.convertToBlob({ type: 'image/jpeg', quality });
}
function b64(blob) {
  return new Promise((res, rej) => { const f = new FileReader(); f.onload = () => res(String(f.result).split(',')[1]); f.onerror = rej; f.readAsDataURL(blob); });
}

/* ---------- online: Gemini ---------- */
const PROMPT = 'This is a scanned document page in Bangla and/or English. Transcribe ALL text exactly as written, ' +
  'in proper Unicode (Bangla in Bengali script with correct conjuncts and vowel signs). Keep the original line breaks ' +
  'and paragraphs, and keep table rows on their own lines. Do not translate, summarise, explain or add anything. ' +
  'Output only the text.';
async function geminiOcr(blob, key, signal) {
  const img = await toJpeg(blob, 1600, 0.85); // smaller upload, saves mobile data
  const body = { contents: [{ parts: [{ text: PROMPT }, { inline_data: { mime_type: 'image/jpeg', data: await b64(img) } }] }],
    generationConfig: { temperature: 0 } };
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent', {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body)
  });
  if (!r.ok) {
    let msg = 'HTTP ' + r.status;
    try { const j = await r.json(); msg = (j.error && j.error.message) || msg; } catch (e) { /* ignore */ }
    throw new Error(msg);
  }
  const j = await r.json();
  const parts = (((j.candidates || [])[0] || {}).content || {}).parts || [];
  const text = parts.map(p => p.text || '').join('');
  if (!text.trim()) throw new Error('No text returned');
  return text.replace(/^```[a-z]*\n?|```$/g, '');
}

/* ---------- offline: Tesseract (best models) ---------- */
let tessP = null, tessLog = null;
function loadScript(src) {
  return new Promise((res, rej) => {
    if (window.Tesseract) return res();
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = () => rej(new Error('Text engine missing'));
    document.head.appendChild(s);
  });
}
async function tesseract() {
  if (!tessP) {
    tessP = (async () => {
      await loadScript('lib/tesseract/tesseract.min.js');
      const base = new URL('lib/tesseract/', location.href).href;
      const w = await window.Tesseract.createWorker(['ben', 'eng'], 1, {
        workerPath: base + 'worker.min.js', corePath: base, langPath: base + 'best', gzip: true,
        workerBlobURL: false, cacheMethod: 'write', logger: m => { if (tessLog) tessLog(m); }
      });
      await w.setParameters({ preserve_interword_spaces: '1' });
      return w;
    })();
    tessP.catch(() => { tessP = null; });
  }
  return tessP;
}
async function rotateBlob(blob, deg) {
  const bmp = await createImageBitmap(blob);
  const sw = deg % 180 !== 0;
  const c = new OffscreenCanvas(sw ? bmp.height : bmp.width, sw ? bmp.width : bmp.height);
  const x = c.getContext('2d');
  x.translate(c.width / 2, c.height / 2); x.rotate(deg * Math.PI / 180); x.drawImage(bmp, -bmp.width / 2, -bmp.height / 2);
  bmp.close();
  return c.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
}
async function tesseractOcr(blob, onProgress) {
  tessLog = m => {
    if (!onProgress) return;
    if (m.status === 'recognizing text') onProgress(m.progress || 0, 'Reading text…');
    else if (/load|download/i.test(m.status)) onProgress(m.progress || 0, 'Getting the text engine ready (first time only)…');
  };
  const w = await tesseract();
  const img = await toJpeg(blob, 2400, 0.92);
  let r = await w.recognize(img);
  if (r.data.confidence < 65) { // page sideways or upside down?
    for (const deg of [180, 90, 270]) {
      const r2 = await w.recognize(await rotateBlob(img, deg));
      if (r2.data.confidence > r.data.confidence + 8) r = r2;
      if (r.data.confidence >= 75) break;
    }
  }
  tessLog = null;
  return r.data.text;
}

/* ---------- clean-up of common OCR mistakes ---------- */
export function tidy(text) {
  let t = String(text || '').normalize('NFC').replace(/\r/g, '');
  t = t.replace(/[\u200B\uFEFF]/g, '');
  // spaces inside Bangla words: before vowel signs, hasanta, chandrabindu, anusvara, visarga, nukta
  t = t.replace(/ +([\u0981-\u0983\u09BC\u09BE-\u09CD\u09D7])/g, '$1');
  // after a hasanta (conjunct) there must be no space
  t = t.replace(/\u09CD +/g, '\u09CD');
  // dari / punctuation spacing
  t = t.replace(/ +([।,;:!?)])/g, '$1').replace(/([(]) +/g, '$1');
  // word broken at the end of a line with a hyphen: join it
  t = t.replace(/([A-Za-z\u0980-\u09FF])-\n([a-z\u0980-\u09FF])/g, '$1$2');
  // tidy spaces, keep line breaks and paragraphs
  t = t.split('\n').map(l => l.replace(/[ \t]{2,}/g, ' ').trim()).join('\n');
  t = t.replace(/\n{3,}/g, '\n\n').trim();
  return t;
}
function wordHtml(text) {
  const paras = text.split(/\n{2,}/).map(p => `<p style="font-family:Nikosh;font-size:14pt;margin:0 0 10pt">${p.split('\n').map(esc).join('<br>')}</p>`);
  return `<html><body><div style="font-family:Nikosh;font-size:14pt">${paras.join('')}</div></body></html>`;
}

/* ---------- screen ----------
 * opts: pages (array of page objects), getClean(page) -> Blob (Magic Pro image), name, onSaved(page, text)
 */
export async function openOcr(opts) {
  const pages = opts.pages;
  const prev = document.querySelector('.screen.active').id;
  const ta = $('#ocrText'), st = $('#ocrStatus'), bar = $('#ocrProg i'), badge = $('#ocrMode');
  ta.value = ''; ta.classList.add('hidden');
  $('#ocrProg').classList.remove('hidden');
  badge.textContent = ''; badge.className = 'ocr-badge';
  bar.style.width = '0%';
  st.textContent = 'Reading text…';
  document.querySelectorAll('#ocrBar button').forEach(b => { b.disabled = true; });
  showScreen('ocr');
  const ctrl = new AbortController();
  let closed = false;
  Nav.push('ocr', () => { closed = true; ctrl.abort(); showScreen(prev); });

  const key = getGeminiKey();
  let mode = key && navigator.onLine ? 'online' : 'offline';
  const out = [];
  for (let i = 0; i < pages.length; i++) {
    if (closed) return;
    const label = pages.length > 1 ? ` (page ${i + 1} of ${pages.length})` : '';
    st.textContent = 'Cleaning the page…' + label;
    let text = '';
    try {
      const img = await opts.getClean(pages[i]);
      if (mode === 'online') {
        st.textContent = 'Reading text online…' + label;
        try { text = await geminiOcr(img, key, ctrl.signal); } catch (e) {
          if (closed) return;
          toast('Online reading failed (' + e.message.slice(0, 60) + '). Using offline.', 3500);
          mode = 'offline';
        }
      }
      if (mode === 'offline') {
        text = await tesseractOcr(img, (f, msg) => { st.textContent = msg + label; bar.style.width = Math.round(((i + f) / pages.length) * 100) + '%'; });
      }
    } catch (e) {
      if (closed) return;
      st.textContent = 'Text reading failed: ' + e.message;
      return;
    }
    text = tidy(text);
    out.push(text);
    if (opts.onSaved) opts.onSaved(pages[i], text);
    bar.style.width = Math.round(((i + 1) / pages.length) * 100) + '%';
  }
  if (closed) return;
  const all = out.length > 1 ? out.map((t, i) => `— Page ${i + 1} —\n${t}`).join('\n\n') : (out[0] || '');
  $('#ocrProg').classList.add('hidden');
  badge.textContent = mode === 'online' ? 'Online (accurate)' : 'Offline';
  badge.className = 'ocr-badge ' + mode;
  st.textContent = all.trim() ? 'Tap the text to correct it. Long-press to select part of it.' : 'No text found on this page.';
  if (!key) st.textContent += ' Tip: add a Gemini key in Account for the most accurate Bangla.';
  ta.value = all;
  ta.classList.remove('hidden');
  document.querySelectorAll('#ocrBar button').forEach(b => { b.disabled = false; });
}

export function initOcrScreen(getName) {
  $('#ocrBack').onclick = () => Nav.back();
  const sel = () => { const ta = $('#ocrText'); const s = ta.value.slice(ta.selectionStart, ta.selectionEnd); return s || ta.value; };
  $('#ocrCopy').onclick = async () => { try { await copyText(sel()); toast('Copied'); } catch (e) { toast(e.message); } };
  $('#ocrWord').onclick = async () => { const t = sel(); try { await copyText(t, wordHtml(t)); toast('Copied for Word (Nikosh)'); } catch (e) { toast(e.message); } };
  $('#ocrShare').onclick = async () => { try { await shareText($('#ocrText').value); } catch (e) { toast(e.message); } };
  $('#ocrSave').onclick = async () => {
    const name = (getName() || 'Scan').replace(/[\\/:*?"<>|]+/g, ' ').trim() + '.txt';
    try { const where = await saveBlob(new Blob(['\uFEFF' + $('#ocrText').value], { type: 'text/plain' }), name); toast('Saved to ' + where + ': ' + name, 3000); }
    catch (e) { toast(e.message); }
  };
}
