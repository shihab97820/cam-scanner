// Renders the app icons (PNG) from an inline SVG using the installed Edge/Chrome.
// Usage: node tools/make-icons.js
'use strict';
const path = require('path');
const puppeteer = require('puppeteer-core');
const { browserPath } = require('./browser.js');

const svg = (maskable, fg) => `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f0443a"/><stop offset="1" stop-color="#b3141b"/></linearGradient></defs>
  ${fg ? '' : maskable ? '<rect width="512" height="512" fill="url(#g)"/>' : '<rect x="16" y="16" width="480" height="480" rx="108" fill="url(#g)"/>'}
  <g transform="${maskable || fg ? 'translate(256 256) scale(' + (fg ? '.62' : '.78') + ') translate(-256 -256)' : ''}">
    <rect x="166" y="120" width="180" height="236" rx="16" fill="#fff"/>
    <path d="M196 176h120M196 212h120M196 248h84" stroke="#d32f2f" stroke-width="16" stroke-linecap="round"/>
    <path d="M110 170v-46a30 30 0 0 1 30-30h46M326 94h46a30 30 0 0 1 30 30v46M402 322v46a30 30 0 0 1-30 30h-46M186 398h-46a30 30 0 0 1-30-30v-46"
      fill="none" stroke="#fff" stroke-width="22" stroke-linecap="round"/>
    <path d="M118 300h276" stroke="#ffd2cf" stroke-width="12" stroke-linecap="round" opacity=".9"/>
  </g>
</svg>`;

(async () => {
  const browser = await puppeteer.launch({ executablePath: browserPath(), headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  const out = path.join(__dirname, '..', 'icons');
  for (const [file, size, mask] of [['icon-192.png', 192, false], ['icon-512.png', 512, false], ['maskable-512.png', 512, true]]) {
    await page.setViewport({ width: size, height: size, deviceScaleFactor: 1 });
    await page.setContent(`<html><body style="margin:0;background:transparent">${svg(mask).replace('width="512" height="512"', `width="${size}" height="${size}"`)}</body></html>`);
    await page.screenshot({ path: path.join(out, file), omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
    console.log('wrote', file);
  }
  const res = path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'res');
  for (const [d, l, f] of [['mdpi', 48, 108], ['hdpi', 72, 162], ['xhdpi', 96, 216], ['xxhdpi', 144, 324], ['xxxhdpi', 192, 432]]) {
    for (const [file, size, mode] of [['ic_launcher.png', l, 0], ['ic_launcher_round.png', l, 0], ['ic_launcher_foreground.png', f, 1]]) {
      await page.setViewport({ width: size, height: size, deviceScaleFactor: 1 });
      await page.setContent('<html><body style="margin:0;background:transparent">' + svg(false, mode === 1).replace('width="512" height="512"', 'width="' + size + '" height="' + size + '"') + '</body></html>');
      await page.screenshot({ path: path.join(res, 'mipmap-' + d, file), omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
    }
  }
  await browser.close();
})();
