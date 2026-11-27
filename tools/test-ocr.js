// Checks offline Bangla + English OCR inside the real app (headless Chrome).
'use strict';
const puppeteer = require('puppeteer-core');
const { browserPath } = require('./browser.js');
(async () => {
  const b = await puppeteer.launch({ executablePath: browserPath(), headless: true, args: ['--no-sandbox'] });
  const p = await b.newPage();
  await p.goto(process.env.APP_URL || 'http://localhost:8080/', { waitUntil: 'networkidle0' });
  const r = await p.evaluate(async () => {
    const c = new OffscreenCanvas(1400, 700), x = c.getContext('2d');
    x.fillStyle = '#fff'; x.fillRect(0, 0, 1400, 700); x.fillStyle = '#111';
    x.font = '44px "Nirmala UI", "Noto Sans Bengali", sans-serif';
    ['আমার সোনার বাংলা, আমি তোমায় ভালোবাসি।', 'বাংলাদেশ ব্যাংক, ঢাকা - ১০০০', 'Invoice No: 2025-118  Total: 4,500 Taka', 'তারিখ: ২৮/১১/২০২৬'].forEach((t, i) => x.fillText(t, 60, 120 + i * 140));
    const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.95 });
    const { ocrPages } = await import('./js/export.js');
    const t0 = performance.now();
    const text = await ocrPages([{ out: blob }]);
    return { text, ms: Math.round(performance.now() - t0) };
  });
  console.log(r.ms + ' ms\n' + r.text);
  await b.close();
})();
