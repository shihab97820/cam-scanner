// Runs the scan pipeline on real photos (references/tests/c-*.png) and writes a contact sheet:
// photo with detected outline | Magic Pro result.   Usage: node tools/run-refs.js [outPng]
'use strict';
const fs = require('fs'), path = require('path');
const { PNG } = require('pngjs');
const SC = require('../js/scan-core.js');
const DIR = path.join(__dirname, '..', 'references', 'tests');

(async () => {
  let cv = require('../lib/opencv.js');
  if (typeof cv.then === 'function') cv = await new Promise(r => cv.then(m => { delete m.then; r(m); }));
  const files = fs.readdirSync(DIR).filter(f => /^c-.*\.png$/.test(f));
  const tiles = [];
  for (const f of files) {
    const png = PNG.sync.read(fs.readFileSync(path.join(DIR, f)));
    const img = cv.matFromImageData({ data: png.data, width: png.width, height: png.height });
    const t0 = Date.now();
    const r = SC.process(cv, img, { filter: process.env.FILTER || 'magicpro' });
    const ms = Date.now() - t0;
    console.log(f.padEnd(22), `conf ${r.conf.toFixed(2)} src ${r.source}  ${ms}ms  out ${r.out.cols}x${r.out.rows}`);
    const vis = img.clone();
    const q = r.quad;
    for (let i = 0; i < 4; i++) cv.line(vis, new cv.Point(q[i].x, q[i].y), new cv.Point(q[(i + 1) % 4].x, q[(i + 1) % 4].y), new cv.Scalar(255, 40, 40, 255), 4);
    const H = 520;
    const a = new cv.Mat(), b = new cv.Mat();
    cv.resize(vis, a, new cv.Size(Math.round(vis.cols * H / vis.rows), H));
    cv.resize(r.out, b, new cv.Size(Math.round(r.out.cols * H / r.out.rows), H));
    tiles.push(a, b);
    img.delete(); vis.delete(); r.out.delete();
  }
  const W = tiles.reduce((s, t) => s + t.cols + 8, 0), H = 520;
  const out = new PNG({ width: W, height: H }); out.data.fill(60);
  let x = 0;
  for (const t of tiles) {
    const rgba = new cv.Mat(); if (t.channels() === 4) t.copyTo(rgba); else cv.cvtColor(t, rgba, cv.COLOR_RGB2RGBA);
    const p = { width: rgba.cols, height: rgba.rows, data: Buffer.from(rgba.data) };
    PNG.bitblt(p, out, 0, 0, p.width, p.height, x, 0);
    x += t.cols + 8; rgba.delete(); t.delete();
  }
  const dst = process.argv[2] || path.join(__dirname, '..', 'references', 'results.png');
  fs.writeFileSync(dst, PNG.sync.write(out));
  console.log('wrote', dst);
})();
