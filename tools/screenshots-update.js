// Screenshots of "Check for update": menu, quiet notice, dialog, download progress, install steps, Back.
// Needs: node tools/serve.js 8080, and apk/CamScanner.apk + apk/version.json in the repo folder (git-ignored).
'use strict';
const path = require('path');
const puppeteer = require('puppeteer-core');
const { browserPath } = require('./browser.js');
const OUT = path.join(__dirname, '..', 'previews');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const RELEASE = {
  tag_name: 'v1.0.12',
  html_url: 'https://github.com/shihab97820/cam-scanner/releases/tag/v1.0.12',
  body: '- Check for update in the menu\n- Fix: Back twice on Home exits the app\n- Fix: shutter button centred\n- Faster PDF export'
};

async function open(url, release) {
  const browser = await puppeteer.launch({ executablePath: browserPath(), headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error' && !/api\.github|Failed to load resource/.test(m.text())) errors.push(m.text()); });
  await page.setViewport({ width: 400, height: 860, deviceScaleFactor: 2, isMobile: true, hasTouch: false });
  await page.setRequestInterception(true);
  page.on('request', r => {
    if (r.url().startsWith('https://api.github.com/')) {
      return r.respond({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(release) });
    }
    r.continue();
  });
  await page.goto(url, { waitUntil: 'networkidle0' });
  return { browser, page, errors };
}
const shot = (page, n) => page.screenshot({ path: path.join(OUT, n + '.png') }).then(() => console.log('shot', n));

(async () => {
  // installed APK 1.0.8, newer release 1.0.12
  let { browser, page, errors } = await open('http://localhost:8080/?apk=8', RELEASE);
  await page.waitForSelector('#updNote:not(.hidden)', { timeout: 15000 });
  await sleep(300);
  await shot(page, '28-update-notice');
  await page.click('#homeMore');
  await page.waitForSelector('.menu-item');
  await sleep(300);
  await shot(page, '29-menu-check-update');
  await page.click('.menu-item');
  await page.waitForSelector('#sheet [data-v=go]', { timeout: 15000 });
  await sleep(300);
  await shot(page, '30-update-dialog');
  // slow network so the progress bar is visible
  const cdp = await page.createCDPSession();
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 40, downloadThroughput: 350 * 1024, uploadThroughput: 100 * 1024 });
  await page.$eval('#sheet [data-v=go]', b => b.click());
  await sleep(2500); console.log('errs', errors); console.log('status:', await page.evaluate(() => document.querySelector('#sheet').innerText));
  await sleep(1800);
  await shot(page, '31-update-downloading');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await page.waitForSelector('#sheet [data-v=again]', { timeout: 60000 });
  await sleep(300);
  await shot(page, '32-update-install-steps');
  // phone Back closes the dialog and stays in the app
  await page.goBack();
  await sleep(400);
  const state = await page.evaluate(() => ({ sheet: !document.querySelector('#sheetWrap').classList.contains('hidden'), screen: document.querySelector('.screen.active').id }));
  console.log('after Back:', state);
  // Back during a download cancels it
  await page.click('#homeMore'); await page.waitForSelector('.menu-item'); await page.click('.menu-item');
  await page.waitForSelector('#sheet [data-v=go]');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 40, downloadThroughput: 100 * 1024, uploadThroughput: 100 * 1024 });
  await page.$eval('#sheet [data-v=go]', b => b.click());
  await sleep(1200);
  await page.goBack();
  await sleep(500);
  console.log('Back during download:', await page.evaluate(() => ({ sheet: !document.querySelector('#sheetWrap').classList.contains('hidden'), screen: document.querySelector('.screen.active').id })));
  console.log('errors:', errors.length ? errors : 'none');
  await browser.close();

  // already up to date
  ({ browser, page, errors } = await open('http://localhost:8080/?apk=12', RELEASE));
  await sleep(3200);
  console.log('notice shown when up to date:', await page.evaluate(() => !document.querySelector('#updNote').classList.contains('hidden')));
  await page.click('#homeMore'); await page.waitForSelector('.menu-item'); await page.click('.menu-item');
  await page.waitForFunction(() => /up to date/.test(document.querySelector('#sheet').textContent), { timeout: 15000 });
  await sleep(300);
  await shot(page, '33-update-uptodate');
  await browser.close();

  // web version (not the APK)
  ({ browser, page, errors } = await open('http://localhost:8080/', RELEASE));
  await page.click('#homeMore'); await page.waitForSelector('.menu-item'); await page.click('.menu-item');
  await page.waitForFunction(() => /web version/.test(document.querySelector('#sheet').textContent), { timeout: 15000 });
  await sleep(300);
  await shot(page, '34-update-web-version');
  console.log('errors:', errors.length ? errors : 'none');
  await browser.close();
})().catch(e => { console.error('FAILED', e.message); process.exit(1); });
