// Compare enhancement parameter sets on a photo: node tools/tune-enhance.js photo.png outDir
'use strict';
const fs = require('fs'), path = require('path');
const { PNG } = require('pngjs');
const SC = require('../js/scan-core.js');
(async () => {
  let cv = require('../lib/opencv.js');
  if (typeof cv.then === 'function') cv = await new Promise(r => cv.then(m => { delete m.then; r(m); }));
  const png = PNG.sync.read(fs.readFileSync(process.argv[2]));
  const img = cv.matFromImageData({ data: png.data, width: png.width, height: png.height });
  const d = SC.detect(cv, img, { work: 640 });
  const q = SC.refine(cv, img, d.quad);
  const w = SC.warp(cv, img, q, 3300);
  const sets = {

    B: { work: 900, dil: 7, dilIter: 2, med: 15, s1div: 90 },

  };
  const outDir = process.argv[3]; fs.mkdirSync(outDir, { recursive: true });
  const row = new cv.MatVector();
  for (const [k, p] of Object.entries(sets)) {
    SC.P = p;
    const t = Date.now();
    const e = SC.enhance(cv, w, 'magic');
    console.log(k, Date.now() - t, 'ms');
    const r = new cv.Mat(); cv.resize(e, r, new cv.Size(500, Math.round(e.rows * 500 / e.cols)), 0, 0, cv.INTER_AREA); row.push_back(r);
    // full-res crop of the title for detail
    const crop = e.roi(new cv.Rect(0, 0, Math.min(700, e.cols), Math.min(500, e.rows))).clone(); row.push_back(crop);
    e.delete();
  }
  const save = (m, f) => { const o = new PNG({ width: m.cols, height: m.rows }); Buffer.from(m.data).copy(o.data); fs.writeFileSync(f, PNG.sync.write(o)); };
  for (let i = 0; i < row.size(); i++) save(row.get(i), path.join(outDir, `tune_${Object.keys(sets)[i >> 1]}_${i & 1 ? 'detail' : 'page'}.png`));
})();
