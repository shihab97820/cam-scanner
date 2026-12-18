// Final preview for v2: home/tabs, import -> scan line -> clean page, corner screen, Extract Text (Nikosh),
// update popup (Android bridge simulated), dark theme.  Needs: node tools/serve.js 8080
'use strict';
const path = require('path'), fs = require('fs');
const puppeteer = require('puppeteer-core');
const { browserPath } = require('./browser.js');
const OUT = path.join(__dirname, '..', 'previews', 'v2');
const T = path.join(__dirname, '..', 'references', 'tests');
const sleep = ms => new Promise(r => setTimeout(r, ms));
fs.mkdirSync(OUT, { recursive: true });

const LETTER = `<html><body style="margin:0;width:1240px;height:1754px;background:#fbfaf6;font-family:'Nirmala UI','Noto Sans Bengali',sans-serif;color:#1a1a1a">
<div style="padding:110px 120px">
<div style="text-align:center;font-size:44px;font-weight:700">গণপ্রজাতন্ত্রী বাংলাদেশ সরকার</div>
<div style="text-align:center;font-size:34px;margin-top:8px">জেলা প্রশাসকের কার্যালয়, ঢাকা</div>
<div style="display:flex;justify-content:space-between;font-size:30px;margin-top:60px"><span>স্মারক নং: ০৫.৪৪.২৬০০.০১০.১৮</span><span>তারিখ: ১৮/১২/২০২৬</span></div>
<div style="font-size:32px;margin-top:50px;font-weight:700">বিষয়: অফিস সময়সূচি পরিবর্তন প্রসঙ্গে।</div>
<p style="font-size:31px;line-height:1.75;margin-top:40px">উপর্যুক্ত বিষয়ের প্রেক্ষিতে জানানো যাচ্ছে যে, আগামী ১ জানুয়ারি ২০২৭ তারিখ থেকে এই কার্যালয়ের অফিস সময় সকাল ৯টা থেকে বিকাল ৫টা পর্যন্ত নির্ধারণ করা হয়েছে। সকল কর্মকর্তা ও কর্মচারীকে যথাসময়ে উপস্থিত থাকার জন্য অনুরোধ করা হলো।</p>
<p style="font-size:31px;line-height:1.75">Meeting room: Room 204, Level 2. Contact: admin@example.gov.bd, Phone 02-9555555.</p>
<p style="font-size:31px;line-height:1.75">এ বিষয়ে কোনো প্রশ্ন থাকলে প্রশাসনিক শাখায় যোগাযোগ করুন।</p>
<div style="margin-top:120px;margin-left:640px;font-size:30px;line-height:1.6">স্বাক্ষরিত<br>মোঃ রফিকুল ইসলাম<br>অতিরিক্ত জেলা প্রশাসক</div>
</div></body></html>`;

// a "photo" of the letter: dark table, tilt, perspective and a shadow (drawn in the page)
async function makeLetterPhoto(browser) {
  const p = await browser.newPage();
  await p.setViewport({ width: 1240, height: 1754 });
  await p.setContent(LETTER);
  const flat = await p.screenshot({ type: 'png' });
  await p.setViewport({ width: 1500, height: 2000 });
  await p.setContent('<canvas id="c" width="1500" height="2000"></canvas>');
  const b64 = await p.evaluate(async (src) => {
    const img = new Image(); img.src = 'data:image/png;base64,' + src; await img.decode();
    const c = document.getElementById('c'), x = c.getContext('2d');
    const g = x.createLinearGradient(0, 0, 1500, 2000); g.addColorStop(0, '#4a3528'); g.addColorStop(1, '#2c1e15');
    x.fillStyle = g; x.fillRect(0, 0, 1500, 2000);
    for (let i = 0; i < 90; i++) { x.strokeStyle = `rgba(0,0,0,${Math.random() * 0.25})`; x.lineWidth = 1 + Math.random() * 3; x.beginPath(); const y = Math.random() * 2000; x.moveTo(0, y); x.lineTo(1500, y + 60); x.stroke(); }
    x.save(); x.translate(760, 1010); x.rotate(-0.07); x.transform(1, 0.02, -0.03, 1, 0, 0);
    x.shadowColor = 'rgba(0,0,0,.5)'; x.shadowBlur = 30; x.drawImage(img, -600, -850, 1200, 1700); x.restore();
    const sh = x.createLinearGradient(0, 600, 1500, 1600); sh.addColorStop(0, 'rgba(0,0,0,0)'); sh.addColorStop(0.55, 'rgba(0,0,0,0)'); sh.addColorStop(0.6, 'rgba(0,0,0,.33)'); sh.addColorStop(1, 'rgba(0,0,0,.4)');
    x.fillStyle = sh; x.fillRect(0, 0, 1500, 2000);
    return c.toDataURL('image/jpeg', 0.9).split(',')[1];
  }, Buffer.from(flat).toString('base64'));
  await p.close();
  const f = path.join(T, 'letter-photo.jpg');
  fs.writeFileSync(f, Buffer.from(b64, 'base64'));
  return f;
}

(async () => {
  const browser = await puppeteer.launch({ executablePath: browserPath(), headless: true, protocolTimeout: 900000, args: ['--no-sandbox'] });
  const letter = await makeLetterPhoto(browser);
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error' && !/favicon|api\.github|Failed to load/.test(m.text())) errors.push(m.text()); });
  await page.setViewport({ width: 400, height: 860, deviceScaleFactor: 2, isMobile: true });
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  const shot = async n => { await sleep(350); await page.screenshot({ path: path.join(OUT, n + '.png') }); console.log('shot', n); };
  await page.goto('http://localhost:8080/', { waitUntil: 'networkidle0' });
  await page.evaluate(() => localStorage.setItem('camAsked', '1'));

  // ---- import the letter photo: scan line -> clean page ----
  const imp = async (file) => { const [ch] = await Promise.all([page.waitForFileChooser(), page.click('[data-act="import"]')]); await ch.accept([file]); };
  await imp(letter);
  await page.waitForSelector('#process.active', { timeout: 20000 });
  await sleep(900);
  await shot('03-scanning-line');
  await page.waitForFunction(() => document.querySelector('#procB').getAttribute('src'), { timeout: 90000 });
  await sleep(600);
  await shot('04-scanning-reveal');
  await page.waitForSelector('#page.active', { timeout: 60000 });
  await page.waitForFunction(() => document.querySelector('#pageBusy').classList.contains('hidden'), { timeout: 60000 });
  await page.waitForFunction(() => [...document.querySelectorAll('#filterBar img')].filter(i => i.src).length >= 6, { timeout: 90000 }).catch(() => {});
  await shot('05-result-filters');
  // save before/after of this scan
  const ba = await page.evaluate(async () => {
    const r = indexedDB.open('camscanner'); const db = await new Promise(res => { r.onsuccess = () => res(r.result); });
    const all = await new Promise(res => { const q = db.transaction('pages').objectStore('pages').getAll(); q.onsuccess = () => res(q.result); });
    const p = all[all.length - 1];
    const b64 = b => new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result.split(',')[1]); fr.readAsDataURL(b); });
    return { out: await b64(p.out), conf: p.conf, source: p.source };
  });
  fs.writeFileSync(path.join(OUT, 'letter-after.jpg'), Buffer.from(ba.out, 'base64'));
  console.log('letter detection', ba.conf, ba.source);

  // ---- Extract Text (offline, best models) ----
  const tOcr = Date.now();
  await page.click('#pageText');
  for (let i = 0; i < 40; i++) { await sleep(3000); const st = await page.evaluate(() => [document.querySelector('#ocrStatus').textContent, document.querySelector('#ocrText').classList.contains('hidden'), document.querySelector('.screen.active').id]); if (i % 3 === 0 || !st[1]) console.log('ocr status', st); if (!st[1] || /fail/i.test(st[0])) break; }
  console.log('OCR seconds', Math.round((Date.now() - tOcr) / 1000));
  await shot('06-extract-text');
  const text = await page.evaluate(() => document.querySelector('#ocrText').value);
  fs.writeFileSync(path.join(OUT, 'letter-ocr.txt'), text);
  console.log('OCR chars', text.length, '\n' + text.slice(0, 400));
  await page.goBack(); await sleep(300);
  await page.goBack(); await sleep(300);   // filters
  await page.goBack(); await sleep(300);   // page
  await page.goBack(); await sleep(500);   // doc -> name prompt
  if (await page.$('#dlgInput')) { await page.type('#dlgInput', 'Office notice'); await page.click('#sheet .btn.pri'); await sleep(500); }

  // ---- unsure photo: corner screen with best guess ----
  await imp(path.join(T, 'syn-white_wrinkle.png'));
  await page.waitForSelector('#crop.active', { timeout: 90000 });
  await sleep(1200);
  await shot('07-corner-adjust');
  await page.click('#cropOk');
  await page.waitForSelector('#page.active', { timeout: 60000 });
  await sleep(800);
  for (let i = 0; i < 4; i++) { await page.goBack(); await sleep(350); }
  if (await page.$('#dlgInput')) { await page.type('#dlgInput', 'Receipt'); await page.click('#sheet .btn.pri'); await sleep(500); }
  // a third document from the reference receipt
  await imp(path.join(T, 'c-14-25-18-12.png'));
  await page.waitForSelector('#page.active, #crop.active', { timeout: 90000 });
  await sleep(800);
  for (let i = 0; i < 4; i++) { await page.goBack(); await sleep(350); }
  if (await page.$('#dlgInput')) { await page.type('#dlgInput', 'Gate pass'); await page.click('#sheet .btn.pri'); await sleep(500); }
  await page.evaluate(async () => { // star one
    const b = document.querySelector('[data-star]'); if (b) b.click();
  });
  await sleep(800);
  await shot('01-home');
  await page.click('[data-tab="files"]'); await sleep(500); await shot('08-files');
  await page.click('#bnav [data-tab="tools"]'); await sleep(400); await shot('09-tools');
  await page.click('#bnav [data-tab="account"]'); await sleep(400); await shot('10-account');
  await page.goBack(); await sleep(400);
  console.log('Back from tab ->', await page.evaluate(() => document.querySelector('#tabHome').classList.contains('active') ? 'home' : 'other'));
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
  await sleep(400); await shot('02-home-dark');
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);

  // ---- update popup as in the Android app (bridge simulated) ----
  const p2 = await browser.newPage();
  await p2.setViewport({ width: 400, height: 860, deviceScaleFactor: 2, isMobile: true });
  await p2.setRequestInterception(true);
  p2.on('request', r => r.url().startsWith('https://api.github.com/')
    ? r.respond({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ tag_name: 'v1.0.21', body: '- New scan engine: finds the whole page, flattens curved pages\n- Scan line animation, Magic Pro filter\n- Extract Text in Bangla and English\n- New red home screen' }) })
    : r.continue());
  await p2.evaluateOnNewDocument(() => {
    const L = {}; const ok = v => Promise.resolve(v);
    window.Capacitor = { isNativePlatform: () => true, Plugins: {
      App: { addListener: () => ok({ remove() {} }), exitApp() {} },
      Scanner: { appInfo: () => ok({ versionCode: 12, versionName: '1.0.12' }), getShared: () => ok({ paths: [] }), addListener: (n, f) => { L[n] = f; return ok({ remove() {} }); },
        downloadApk: () => new Promise(res => { let x = 0; const t = setInterval(() => { x += 180000; L.downloadProgress && L.downloadProgress({ loaded: Math.min(x, 3100000), total: 3100000 }); if (x > 3100000) { clearInterval(t); res({ path: '/x.apk' }); } }, 100); }),
        installApk: () => ok({ needsPermission: true }) } } };
  });
  await p2.goto('http://localhost:8080/', { waitUntil: 'networkidle0' });
  await p2.waitForSelector('#sheet [data-v=go]', { timeout: 15000 });
  await sleep(400);
  await p2.screenshot({ path: path.join(OUT, '11-update-popup.png') }); console.log('shot 11-update-popup');
  await p2.$eval('#sheet [data-v=go]', b => b.click());
  await sleep(900);
  await p2.screenshot({ path: path.join(OUT, '12-update-downloading.png') }); console.log('shot 12-update-downloading');
  await sleep(1800);
  await p2.screenshot({ path: path.join(OUT, '13-update-permission.png') }); console.log('shot 13-update-permission');
  console.log('errors:', errors.length ? errors : 'none');
  await browser.close();
})().catch(e => { console.error('FAILED', e.message); process.exit(1); });
