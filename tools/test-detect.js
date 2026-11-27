// Detection accuracy test on synthetic hard cases.
// Usage: node tools/test-detect.js [outDir]   (outDir: optional, saves PNG previews)
'use strict';
const path = require('path');
const fs = require('fs');
const SC = require('../js/scan-core.js');
const { makeScene } = require('./synth.js');

async function loadCV() {
  let cv = require('../lib/opencv.js');
  if (cv instanceof Promise) cv = await cv;
  else if (typeof cv.then === 'function') cv = await new Promise(r => cv.then(m => { delete m.then; r(m); }));
  else if (!cv.Mat) await new Promise(r => { cv.onRuntimeInitialized = r; });
  return cv;
}

function savePNG(cv, mat, file) {
  const { PNG } = require('pngjs');
  const rgba = new cv.Mat();
  if (mat.channels() === 4) mat.copyTo(rgba); else cv.cvtColor(mat, rgba, mat.channels() === 3 ? cv.COLOR_RGB2RGBA : cv.COLOR_GRAY2RGBA);
  const png = new PNG({ width: rgba.cols, height: rgba.rows });
  Buffer.from(rgba.data).copy(png.data);
  fs.writeFileSync(file, PNG.sync.write(png));
  rgba.delete();
}
function drawQuad(cv, img, q, color, t) {
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4];
    cv.line(img, new cv.Point(Math.round(a.x), Math.round(a.y)), new cv.Point(Math.round(b.x), Math.round(b.y)), color, t, cv.LINE_AA);
  }
}

process.on('uncaughtException',e=>{console.error('ERR',String(e&&e.message||e).slice(0,300));process.exit(1)});
(async () => {
  const cv = await loadCV();
  const outDir = process.argv[2];
  if (outDir) fs.mkdirSync(outDir, { recursive: true });
  const kinds = ['dark', 'white', 'gray', 'wood', 'dark+wrinkle', 'white+wrinkle', 'dark+shadow', 'white+shadow',
    'dark+lowlight', 'white+lowlight', 'wood+wrinkle+shadow', 'gray+blur', 'white+lowlight+wrinkle'];
  const seeds = +(process.env.SEEDS || 4);
  let total = 0, okLive = 0, okFull = 0;
  const rows = [];
  for (const k of kinds) {
    let kl = 0, kf = 0, errs = [];
    for (let s = 1; s <= seeds; s++) {
      const sc0 = makeScene(cv, k, s), img = sc0.img, quad = SC.orderQuad(sc0.quad);
      const diag = Math.hypot(img.cols, img.rows);
      const t0 = Date.now();
      const live = SC.detect(cv, img, { work: +(process.env.LIVE || 560) });
      const t1 = Date.now();
      let full = SC.detect(cv, img, { work: 640 });
      if (full) full = { quad: SC.refine(cv, img, full.quad) };
      const t2 = Date.now();
      const err = d => d ? Math.max(...d.quad.map((p, i) => Math.hypot(p.x - quad[i].x, p.y - quad[i].y))) / diag : 1;
      const el = err(live), ef = err(full);
      total++;
      if (el < 0.02) { okLive++; kl++; }
      if (ef < 0.006) { okFull++; kf++; }
      errs.push(`${(ef * 100).toFixed(2)}%`);
      if (outDir && s <= 2) {
        const vis = img.clone();
        drawQuad(cv, vis, quad, new cv.Scalar(0, 0, 255, 255), 3);
        if (full) drawQuad(cv, vis, full.quad, new cv.Scalar(0, 220, 0, 255), 3);
        const small = new cv.Mat(); cv.resize(vis, small, new cv.Size(800, 600), 0, 0, cv.INTER_AREA);
        savePNG(cv, small, path.join(outDir, `${k.replace(/\+/g, '_')}_${s}.png`));
        if (full && s === 1) {
          const w = SC.warp(cv, img, full.quad, 1600);
          const e = SC.enhance(cv, w, 'magic');
          const ws = new cv.Mat(); cv.resize(e, ws, new cv.Size(Math.round(e.cols / 2), Math.round(e.rows / 2)), 0, 0, cv.INTER_AREA);
          savePNG(cv, ws, path.join(outDir, `${k.replace(/\+/g, '_')}_${s}_magic.png`));
          w.delete(); e.delete(); ws.delete();
        }
        vis.delete(); small.delete();
      }
      img.delete();
      if (s === 1) rows.push(`  ${k.padEnd(24)} live ${t1 - t0}ms  full ${t2 - t1}ms`);
    }
    console.log(`${k.padEnd(24)} live ${kl}/${seeds}  full ${kf}/${seeds}   err: ${errs.join(' ')}`);
  }
  console.log(`\nTOTAL live ${okLive}/${total}  full(refined) ${okFull}/${total}`);
  console.log(rows.join('\n'));
})();
