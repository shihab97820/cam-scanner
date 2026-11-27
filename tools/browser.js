// Finds an installed Chromium browser (Chrome or Edge) for the dev tools.
'use strict';
const fs = require('fs');
exports.browserPath = function () {
  const c = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'
  ].filter(Boolean);
  for (const p of c) if (fs.existsSync(p)) return p;
  throw new Error('No Chrome/Edge found. Set CHROME_PATH.');
};
