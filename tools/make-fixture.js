// Builds test fixtures from a synthetic document photo:
//   tools/fixtures/scene.jpg  (the "photo")   tools/fixtures/camera.y4m (fake camera video for Chrome)
// Usage: node tools/make-fixture.js [kind] [seed]
'use strict';
const fs = require('fs'), path = require('path');
const { makeScene } = require('./synth.js');

async function loadCV() {
  let cv = require('../lib/opencv.js');
  if (cv instanceof Promise) cv = await cv;
  else if (typeof cv.then === 'function') cv = await new Promise(r => cv.then(m => { delete m.then; r(m); }));
  return cv;
}
(async () => {
  const cv = await loadCV();
  const kind = process.argv[2] || 'wood+wrinkle+shadow', seed = +(process.argv[3] || 1);
  const out = path.join(__dirname, 'fixtures');
  fs.mkdirSync(out, { recursive: true });
  // portrait phone photo 1440x1920
  const book = process.argv[4] === 'book';
  const { img } = makeScene(cv, kind, seed, { W: 1920, H: 1440, fill: 0.8, book, ang: book ? null : -Math.PI / 2 });
  const rot = new cv.Mat();
  if (book) img.copyTo(rot); else cv.rotate(img, rot, cv.ROTATE_90_CLOCKWISE);
  const tag = book ? '-book' : '';
  const W = rot.cols, H = rot.rows;
  // JPEG via the browser-free route: write PPM then let the screenshot tool convert? Keep it simple: PNG.
  const { PNG } = require('pngjs');
  const png = new PNG({ width: W, height: H });
  Buffer.from(rot.data).copy(png.data);
  fs.writeFileSync(path.join(out, 'scene' + tag + '.png'), PNG.sync.write(png));
  // y4m (YUV 4:2:0) for --use-file-for-fake-video-capture
  const vw = book ? 1280 : 960, vh = book ? 960 : 1280;
  const small = new cv.Mat();
  cv.resize(rot, small, new cv.Size(vw, vh), 0, 0, cv.INTER_AREA);
  const d = small.data;
  const Y = Buffer.alloc(vw * vh), U = Buffer.alloc(vw * vh / 4), V = Buffer.alloc(vw * vh / 4);
  for (let y = 0; y < vh; y++) for (let x = 0; x < vw; x++) {
    const i = (y * vw + x) * 4, r = d[i], g = d[i + 1], b = d[i + 2];
    Y[y * vw + x] = Math.max(0, Math.min(255, Math.round(0.299 * r + 0.587 * g + 0.114 * b)));
    if (!(x & 1) && !(y & 1)) {
      const j = (y >> 1) * (vw >> 1) + (x >> 1);
      U[j] = Math.max(0, Math.min(255, Math.round(-0.169 * r - 0.331 * g + 0.5 * b + 128)));
      V[j] = Math.max(0, Math.min(255, Math.round(0.5 * r - 0.419 * g - 0.081 * b + 128)));
    }
  }
  const frames = [];
  frames.push(Buffer.from(`YUV4MPEG2 W${vw} H${vh} F30:1 Ip A1:1 C420jpeg\n`));
  for (let f = 0; f < 30; f++) frames.push(Buffer.from('FRAME\n'), Y, U, V);
  fs.writeFileSync(path.join(out, 'camera' + tag + '.y4m'), Buffer.concat(frames));
  console.log('fixtures written', W, H);
})();
