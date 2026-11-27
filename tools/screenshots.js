// Drives the real app in headless Chrome (phone size, fake camera) and saves screenshots to previews/.
// Usage: node tools/serve.js 8080 &  then  node tools/screenshots.js
'use strict';
const path = require('path'), fs = require('fs');
const puppeteer = require('puppeteer-core');
const { browserPath } = require('./browser.js');

const URL0 = process.env.APP_URL || 'http://localhost:8080/';
const OUT = path.join(__dirname, '..', 'previews');
const FIX = path.join(__dirname, 'fixtures');
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({
    executablePath: browserPath(), headless: true,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
      `--use-file-for-fake-video-capture=${path.join(FIX, 'camera.y4m')}`, '--no-sandbox']
  });
  const page = await browser.newPage(); global.__page = page;
  const errors = []; global.__errs = errors;
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e)));
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  await page.setViewport({ width: 400, height: 860, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const shot = async (name) => { await sleep(350); await page.screenshot({ path: path.join(OUT, name + '.png') }); console.log('shot', name); };
  const click = async (sel) => { await page.waitForSelector(sel, { visible: true, timeout: 20000 }); await page.click(sel); };
  const waitFor = (fn, t = 60000, ...args) => page.waitForFunction(fn, { timeout: t, polling: 200 }, ...args);

  await page.goto(URL0, { waitUntil: 'networkidle0' });
  await shot('01-home-empty');

  // --- scan with the camera (batch, auto-capture) ---
  await click('#homeScan');
  await page.waitForSelector('#sheetWrap:not(.hidden)');
  await shot('02-camera-permission');
  await click('#sheet .btn.pri');
  await waitFor(() => document.querySelector('#camHint').textContent.match(/found|steady/i));
  await sleep(150);
  await shot('03-camera-edge-detect');
  await waitFor(() => +document.querySelector('#camThumb .badge').textContent >= 1, 30000);
  console.log('auto-capture fired');
  await sleep(1200);
  await click('#camShutter'); // a second page with the manual shutter
  await waitFor(() => +document.querySelector('#camThumb .badge').textContent >= 2, 30000);
  await sleep(300);
  await shot('04-camera-after-capture');
  await click('#camDone');
  await page.waitForSelector('#doc.active');
  await waitFor(() => !document.querySelector('#docGrid .wait'), 90000);
  await shot('05-doc-pages');

  // --- page view, filters, info ---
  await click('#docGrid .pg');
  await page.waitForSelector('#page.active');
  await waitFor(() => document.querySelector('#pageBusy').classList.contains('hidden'));
  await shot('06-page-view-magic');
  await click('#pageFilter');
  await waitFor(() => [...document.querySelectorAll('#filterBar img')].every(i => i.src), 60000);
  await shot('07-filters');
  await click('#filterBar button[data-f="original"]');
  await waitFor(() => document.querySelector('#pageBusy').classList.contains('hidden'));
  await sleep(300);
  // save before/after images of this page
  const imgs = await page.evaluate(async () => {
    const r = indexedDB.open('camscanner');
    const db = await new Promise(res => { r.onsuccess = () => res(r.result); });
    const all = await new Promise(res => { const q = db.transaction('pages').objectStore('pages').getAll(); q.onsuccess = () => res(q.result); });
    const p = all[0];
    const b64 = b => new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result.split(',')[1]); fr.readAsDataURL(b); });
    return { src: await b64(p.src), w: p.w, h: p.h, sw: p.sw, sh: p.sh, srcSize: p.src.size, outSize: p.out.size };
  });
  fs.writeFileSync(path.join(OUT, 'sample-before.jpg'), Buffer.from(imgs.src, 'base64'));
  console.log('sizes', imgs);
  await click('#filterBar button[data-f="magic"]');
  await waitFor(() => document.querySelector('#pageBusy').classList.contains('hidden'));
  const outImg = await page.evaluate(async () => {
    const r = indexedDB.open('camscanner');
    const db = await new Promise(res => { r.onsuccess = () => res(r.result); });
    const all = await new Promise(res => { const q = db.transaction('pages').objectStore('pages').getAll(); q.onsuccess = () => res(q.result); });
    const b64 = b => new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result.split(',')[1]); fr.readAsDataURL(b); });
    return b64(all[0].out);
  });
  fs.writeFileSync(path.join(OUT, 'sample-after-magic.jpg'), Buffer.from(outImg, 'base64'));
  await page.goBack(); // phone Back closes the filter bar
  await sleep(300);
  await click('#pageInfo');
  await shot('08-page-info');
  await page.goBack();

  // --- crop / corner adjust with loupe ---
  await click('#pageCrop');
  await page.waitForSelector('#crop.active');
  await sleep(1500);
  await shot('09-crop-adjust');
  const box = await page.evaluate(() => {
    const c = document.querySelector('#cropCanvas').getBoundingClientRect();
    return { x: c.left, y: c.top, w: c.width, h: c.height };
  });
  // drag the top-left corner a bit and capture the loupe mid-drag
  const corner = await page.evaluate(() => {
    const st = document.querySelector('#cropStage').getBoundingClientRect();
    return { x: st.left, y: st.top };
  });
  const q = await page.evaluate(() => window.__cropQuad && window.__cropQuad());
  if (q) {
    await page.mouse.move(corner.x + q[0].x, corner.y + q[0].y);
    await page.mouse.down();
    await page.mouse.move(corner.x + q[0].x + 12, corner.y + q[0].y + 10, { steps: 5 });
    await shot('10-crop-loupe');
    await page.mouse.up();
  }
  await page.goBack(); // Back leaves crop without changes
  await sleep(300);
  await page.goBack(); // back to pages
  await page.waitForSelector('#doc.active');

  // --- save with a name ---
  await click('#docSave');
  await page.waitForSelector('#dlgInput');
  await page.type('#dlgInput', 'Bank statement');
  await shot('11-save-name');
  await click('#sheet .btn.pri');
  await page.waitForSelector('#home.active');
  await sleep(600);
  await shot('12-home-list');

  // --- back button on home: needs two presses ---
  await page.goBack();
  await sleep(300);
  await shot('13-home-back-once');

  // dark mode look
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
  await sleep(300);
  await shot('14-home-dark');

  console.log('console errors:', errors.length ? errors : 'none');
  await browser.close();
})().catch(async e => { console.error('FAILED', e.message, global.__errs); try { const p = global.__page; console.error(await p.evaluate(() => ({ hint: document.querySelector('#camHint').textContent, badge: document.querySelector('#camThumb .badge').textContent, mode: localStorage.mode, active: document.querySelector('.screen.active').id }))); await p.screenshot({ path: 'C:/Users/USER/AppData/Local/Temp/fail.png' }); } catch (x) { console.error(x.message); } process.exit(1); });
