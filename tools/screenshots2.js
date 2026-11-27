// Second walkthrough: import, Edit tools, signature, PDF (+compression), OCR text, ID card, Book mode.
// Usage: node tools/serve.js 8080 &  then  node tools/screenshots2.js
'use strict';
const path = require('path'), fs = require('fs'), os = require('os');
const puppeteer = require('puppeteer-core');
const { browserPath } = require('./browser.js');

const URL0 = process.env.APP_URL || 'http://localhost:8080/';
const OUT = path.join(__dirname, '..', 'previews');
const FIX = path.join(__dirname, 'fixtures');
const DL = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-dl-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function start(video) {
  const browser = await puppeteer.launch({
    executablePath: browserPath(), headless: true,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
      `--use-file-for-fake-video-capture=${path.join(FIX, video)}`, '--no-sandbox']
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e)));
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  await page.setViewport({ width: 400, height: 860, deviceScaleFactor: 2, isMobile: true, hasTouch: false });
  const cdp = await page.createCDPSession();
  await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DL });
  await page.goto(URL0, { waitUntil: 'networkidle0' });
  await page.evaluate(() => localStorage.setItem('camAsked', '1'));
  const h = {
    browser, page, errors,
    shot: async (name) => { await sleep(400); await page.screenshot({ path: path.join(OUT, name + '.png') }); console.log('shot', name); },
    click: async (sel) => { await page.waitForSelector(sel, { visible: true, timeout: 30000 }); await page.click(sel); },
    waitFor: (fn, t = 60000) => page.waitForFunction(fn, { timeout: t, polling: 250 }),
    drag: async (sel, pts) => {
      const b = await page.evaluate(s => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; }, sel);
      await page.mouse.move(b.x + pts[0][0] * b.w, b.y + pts[0][1] * b.h);
      await page.mouse.down();
      for (const p of pts.slice(1)) await page.mouse.move(b.x + p[0] * b.w, b.y + p[1] * b.h, { steps: 6 });
      await page.mouse.up();
    },
    notBusy: () => page.waitForFunction(() => document.querySelector('#pageBusy').classList.contains('hidden'), { timeout: 90000, polling: 250 })
  };
  return h;
}

(async () => {
  let h = await start('camera.y4m');
  const { page, shot, click, waitFor, drag, notBusy } = h;

  // ---------- import a photo from the gallery ----------
  const [chooser] = await Promise.all([page.waitForFileChooser(), page.click('#homeImport')]);
  await chooser.accept([path.join(FIX, 'scene.png')]);
  await page.waitForSelector('#crop.active');
  await sleep(2500);
  await shot('15-import-crop');
  await click('#cropOk');
  await page.waitForSelector('#page.active');
  await notBusy();

  // ---------- Edit ----------
  await click('#pageEdit');
  await page.waitForSelector('#edit.active');
  await sleep(800);
  await shot('16-edit-toolbar');
  await click('[data-tool=text]');
  await page.waitForSelector('#dlgInput');
  await page.type('#dlgInput', 'যাচাই করা হয়েছে - Verified');
  await click('#sheet .btn.pri');
  await sleep(600);
  await shot('17-edit-text');
  await drag('#edCanvas', [[0.5, 0.5], [0.5, 0.18]]); // move text to the top
  await click('[data-tool=date]');
  await sleep(300);
  await drag('#edCanvas', [[0.5, 0.5], [0.78, 0.93]]); // date to bottom right
  await click('[data-tool=hl]');
  await drag('#edCanvas', [[0.1, 0.36], [0.6, 0.36]]);
  await click('[data-tool=pen]');
  await drag('#edCanvas', [[0.1, 0.42], [0.3, 0.45], [0.5, 0.42]]);
  await click('[data-tool=erase]');
  await drag('#edCanvas', [[0.6, 0.7], [0.9, 0.72]]);
  await click('[data-tool=erase]'); // tool off
  // signature drawn with the finger
  await click('[data-tool=sign]');
  await click('#sgDraw');
  await page.waitForSelector('#signPad:not(.hidden)');
  await sleep(300);
  await drag('#signCanvas', [[0.15, 0.6], [0.25, 0.4], [0.3, 0.62], [0.4, 0.38], [0.48, 0.62], [0.6, 0.45], [0.7, 0.58], [0.85, 0.5]]);
  await shot('18-sign-pad');
  await click('#signSave');
  await sleep(800);
  await drag('#edCanvas', [[0.5, 0.6], [0.3, 0.82]]); // move signature
  await shot('19-edit-sign-placed');
  await click('#edUndo'); await sleep(200); await click('#edRedo');
  await click('[data-tool=adjust]');
  await sleep(300);
  await shot('20-edit-adjust');
  await click('#edDone');
  await page.waitForSelector('#page.active');
  await notBusy();
  await sleep(800);
  await shot('21-page-edited');

  // ---------- PDF with compression ----------
  await page.goBack();
  await page.waitForSelector('#doc.active');
  await click('#docPdf');
  await page.waitForSelector('#dlgInput');
  await page.type('#dlgInput', 'Edited letter');
  await click('#sheet .btn.pri');
  await page.waitForSelector('#pAfter');
  await waitFor(() => !/calc|…/.test(document.querySelector('#pAfter').textContent), 120000);
  await page.evaluate(() => [...document.querySelectorAll('#pLimit button')].find(b => b.textContent === '200 KB').click());
  await sleep(500);
  await waitFor(() => !/calc|…/.test(document.querySelector('#pAfter').textContent), 120000);
  await shot('22-pdf-compress');
  console.log('pdf sizes:', await page.evaluate(() => document.querySelector('#pInfo').textContent));
  await click('#sheet [data-v=save]');
  await sleep(2500);
  const pdfs = fs.readdirSync(DL).filter(f => f.endsWith('.pdf'));
  for (const f of pdfs) {
    const b = fs.readFileSync(path.join(DL, f));
    console.log('downloaded', f, b.length, 'bytes, header', b.slice(0, 8).toString(), 'pages', (b.toString('latin1').match(/\/Type \/Page\b/g) || []).length);
    fs.copyFileSync(path.join(DL, f), path.join(OUT, 'sample.pdf'));
  }
  await page.goBack();
  await sleep(400);

  // ---------- OCR (offline Bangla + English) ----------
  await click('#docMore');
  await page.waitForSelector('.menu-item');
  await page.evaluate(() => [...document.querySelectorAll('.menu-item')].find(b => b.textContent.includes('Save as Text')).click());
  await page.waitForSelector('#tText:not(.hidden)', { timeout: 240000 });
  await shot('23-ocr-text');
  const text = await page.evaluate(() => document.querySelector('#tText').value);
  console.log('OCR chars:', text.length, '| sample:', JSON.stringify(text.slice(0, 160)));
  fs.writeFileSync(path.join(OUT, 'sample-ocr.txt'), text);
  await page.goBack();
  await sleep(300);
  await page.goBack(); // doc -> home
  await sleep(600);

  // ---------- ID card ----------
  await click('#homeId');
  await page.waitForSelector('#camera.active');
  await waitFor(() => /found|steady|Looking|BACK/i.test(document.querySelector('#camHint').textContent));
  await sleep(1500);
  await click('#camShutter');
  await waitFor(() => /BACK/.test(document.querySelector('#camHint').textContent), 30000);
  await shot('24-id-front-done');
  await sleep(1300);
  await click('#camShutter');
  await waitFor(() => +document.querySelector('#camThumb .badge').textContent >= 1, 60000);
  await click('#camDone');
  await page.waitForSelector('#doc.active');
  await waitFor(() => !document.querySelector('#docGrid .wait'), 90000);
  await click('#docGrid .pg');
  await notBusy();
  await shot('25-id-card-page');
  console.log('errors (part 1):', h.errors.length ? h.errors : 'none');
  await h.browser.close();

  // ---------- Book mode ----------
  h = await start('camera-book.y4m');
  await h.click('#homeBook');
  await h.page.waitForSelector('#camera.active');
  await h.waitFor(() => /found|steady/i.test(document.querySelector('#camHint').textContent), 60000);
  await sleep(300);
  await h.shot('26-book-detect');
  await h.waitFor(() => +document.querySelector('#camThumb .badge').textContent >= 2, 60000);
  await h.click('#camDone');
  await h.page.waitForSelector('#doc.active');
  await h.waitFor(() => !document.querySelector('#docGrid .wait'), 90000);
  await h.shot('27-book-two-pages');
  console.log('errors (book):', h.errors.length ? h.errors : 'none');
  await h.browser.close();
})().catch(e => { console.error('FAILED', e.message); process.exit(1); });
