// Synthetic "phone photo of a document" generator for testing detection.
// makeScene(cv, kind, seed) -> { img: RGBA Mat, quad: ground truth TL,TR,BR,BL }
'use strict';

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

function addNoise(m, R, sd, mean) {
  const d = m.data;
  for (let i = 0; i < d.length; i++) {
    const g = (R() + R() + R() - 1.5) * 2 * sd; // approx gaussian
    d[i] = Math.max(0, Math.min(255, d[i] + g + mean));
  }
}

function makePaper(cv, R, W, H, withPhoto) {
  const p = new cv.Mat(H, W, cv.CV_8UC3, new cv.Scalar(244, 243, 238));
  const words = ['Invoice', 'Total', 'Amount', 'Date', 'Payment', 'Customer', 'Account', 'Number', 'Address', 'Dhaka', 'Bank', 'Receipt', 'Signature'];
  cv.putText(p, 'OFFICIAL DOCUMENT', new cv.Point(70, 120), cv.FONT_HERSHEY_DUPLEX, 2.0, new cv.Scalar(25, 25, 30), 3, cv.LINE_AA);
  let y = 200;
  while (y < H - 80) {
    if (withPhoto && y > 380 && y < 700) {
      // colour photo block
      cv.rectangle(p, new cv.Point(70, 400), new cv.Point(520, 680), new cv.Scalar(60, 120, 190), -1);
      cv.circle(p, new cv.Point(300, 520), 90, new cv.Scalar(220, 180, 60), -1);
      cv.rectangle(p, new cv.Point(560, 400), new cv.Point(W - 70, 680), new cv.Scalar(30, 30, 30), 2);
      y = 730; continue;
    }
    let x = 70, line = '';
    while (x < W - 200) { const w = words[Math.floor(R() * words.length)]; line += w + ' '; x += w.length * 19 + 15; }
    cv.putText(p, line, new cv.Point(70, y), cv.FONT_HERSHEY_SIMPLEX, 0.95, new cv.Scalar(35, 35, 40), 2, cv.LINE_AA);
    y += 44;
  }
  cv.putText(p, 'Stamp', new cv.Point(W - 300, H - 120), cv.FONT_HERSHEY_TRIPLEX, 1.4, new cv.Scalar(180, 40, 40), 2, cv.LINE_AA);
  return p;
}

function makeBackground(cv, R, kind, W, H) {
  const bg = new cv.Mat(H, W, cv.CV_8UC3);
  const noise = new cv.Mat(H, W, cv.CV_8UC3);
  let base;
  if (kind === 'dark') base = [70, 48, 32];
  else if (kind === 'white') base = [214, 214, 209];
  else if (kind === 'gray') base = [120, 122, 125];
  else base = [150, 110, 75];
  bg.setTo(new cv.Scalar(base[0], base[1], base[2]));
  // wood grain / texture stripes
  for (let i = 0; i < 70; i++) {
    const y = Math.floor(R() * H), t = 1 + Math.floor(R() * 4), d = (R() - 0.5) * (kind === 'white' ? 14 : 40);
    cv.line(bg, new cv.Point(0, y), new cv.Point(W, y + (R() - 0.5) * 120), new cv.Scalar(base[0] + d, base[1] + d, base[2] + d), t, cv.LINE_AA);
  }
  addNoise(bg, R, 6, 0);
  cv.GaussianBlur(bg, bg, new cv.Size(3, 3), 0);
  noise.delete();
  return bg;
}

function makeScene(cv, kind, seed, opts) {
  opts = opts || {};
  const R = rng(seed * 7919 + 13);
  const W = opts.W || 2000, H = opts.H || 1500; // landscape sensor, like a phone
  const surface = kind.split('+')[0];
  const fx = kind.split('+').slice(1);
  const bg = makeBackground(cv, R, surface, W, H);
  let PW = 1240, PH = 1754;
  let paper = makePaper(cv, R, PW, PH, true);
  if (opts.book) {
    const p2 = makePaper(cv, R, PW, PH, false), v = new cv.MatVector(); v.push_back(paper); v.push_back(p2);
    const both = new cv.Mat(); cv.hconcat(v, both); paper.delete(); p2.delete(); v.delete(); paper = both; PW *= 2;
    const d = paper.data; // spine shadow
    for (let y = 0; y < PH; y++) for (let x = PW / 2 - 90; x < PW / 2 + 90; x++) { const g = 1 - 0.55 * Math.exp(-Math.pow((x - PW / 2) / 35, 2)); const i = (y * PW + x) * 3; d[i] *= g; d[i + 1] *= g; d[i + 2] *= g; }
  }

  // random perspective placement (portrait page in landscape frame -> rotate ~90 sometimes)
  const cx = W / 2 + (R() - 0.5) * W * 0.15, cy = H / 2 + (R() - 0.5) * H * 0.12;
  const scale = (opts.fill || (0.62 + R() * 0.25)) * Math.min(H / PH, W / PW);
  const ang = opts.ang != null ? opts.ang + (R() - 0.5) * 0.25 : opts.book ? (R() - 0.5) * 0.15 : (R() - 0.5) * 0.5 + (R() < 0.3 ? Math.PI / 2 : 0);
  const hw = PW * scale / 2, hh = PH * scale / 2;
  const base = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([x, y]) => ({
    x: cx + x * Math.cos(ang) - y * Math.sin(ang), y: cy + x * Math.sin(ang) + y * Math.cos(ang)
  }));
  const persp = hh * 0.25;
  const q = base.map(p => ({ x: p.x + (R() - 0.5) * persp, y: p.y + (R() - 0.5) * persp }));

  let warpedPaper = paper;
  if (fx.includes('wrinkle')) {
    const mx = new cv.Mat(PH, PW, cv.CV_32FC1), my = new cv.Mat(PH, PW, cv.CV_32FC1);
    const sh = new cv.Mat(PH, PW, cv.CV_32FC1);
    const f1 = 0.006 + R() * 0.006, f2 = 0.01 + R() * 0.01, ph = R() * 6;
    for (let y = 0; y < PH; y++) for (let x = 0; x < PW; x++) {
      const i = y * PW + x;
      const w = Math.sin(x * f1 + y * f2 * 0.7 + ph) + 0.6 * Math.sin(y * f2 - x * 0.004 + ph * 2);
      mx.data32F[i] = x + 6 * w; my.data32F[i] = y + 4 * Math.cos(x * f2 + ph);
      sh.data32F[i] = 0.82 + 0.18 * (0.5 + 0.5 * Math.sin(x * f1 * 2.3 + y * f2 * 1.7 + ph));
    }
    const wp = new cv.Mat();
    cv.remap(paper, wp, mx, my, cv.INTER_LINEAR, cv.BORDER_REPLICATE);
    const f = new cv.Mat(); wp.convertTo(f, cv.CV_32FC3);
    const sh3 = new cv.Mat(); const v = new cv.MatVector(); v.push_back(sh); v.push_back(sh); v.push_back(sh); cv.merge(v, sh3);
    cv.multiply(f, sh3, f); f.convertTo(wp, cv.CV_8UC3);
    warpedPaper = wp;
    [mx, my, sh, f, sh3, v].forEach(m => m.delete());
  }

  const src = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, PW, 0, PW, PH, 0, PH]);
  const dst = cv.matFromArray(4, 1, cv.CV_32FC2, q.flatMap(p => [p.x, p.y]));
  const M = cv.getPerspectiveTransform(src, dst);
  const pw = new cv.Mat(), mask = new cv.Mat(), white = new cv.Mat(PH, PW, cv.CV_8UC1, new cv.Scalar(255));
  cv.warpPerspective(warpedPaper, pw, M, new cv.Size(W, H), cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar());
  cv.warpPerspective(white, mask, M, new cv.Size(W, H), cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar());
  // soft drop shadow under the paper
  const shadow = new cv.Mat();
  cv.GaussianBlur(mask, shadow, new cv.Size(0, 0), 10);
  const img = bg.clone();
  const id = img.data, sd = shadow.data, md = mask.data, pd = pw.data;
  for (let i = 0, n = W * H; i < n; i++) {
    const a = md[i] / 255, s = 1 - 0.35 * (sd[i] / 255) * (1 - a);
    for (let c = 0; c < 3; c++) id[i * 3 + c] = Math.round((id[i * 3 + c] * s) * (1 - a) + pd[i * 3 + c] * a);
  }
  // lighting: hand/phone shadow gradient across the frame
  if (fx.includes('shadow') || fx.includes('lowlight')) {
    const ang2 = R() * Math.PI * 2, dx = Math.cos(ang2), dy = Math.sin(ang2);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const t = ((x - W / 2) * dx + (y - H / 2) * dy) / (W / 2);
      const g = fx.includes('shadow') ? (t > 0.1 ? 0.55 : t > -0.1 ? 0.55 + (0.1 - t) * 2.25 : 1) : 1;
      const i = (y * W + x) * 3;
      for (let c = 0; c < 3; c++) id[i + c] = Math.round(id[i + c] * g);
    }
  }
  if (fx.includes('lowlight')) {
    const f = new cv.Mat(); img.convertTo(f, -1, 0.28, 0);
    addNoise(f, R, 7, 8); f.copyTo(img); f.delete();
  }
  if (fx.includes('blur')) cv.GaussianBlur(img, img, new cv.Size(0, 0), 2.2);
  const rgba = new cv.Mat();
  cv.cvtColor(img, rgba, cv.COLOR_RGB2RGBA);
  [bg, paper, src, dst, M, pw, mask, white, shadow, img].forEach(m => m.delete());
  if (warpedPaper !== paper) warpedPaper.delete();
  return { img: rgba, quad: q };
}

module.exports = { makeScene };
