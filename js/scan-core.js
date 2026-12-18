/* Cam Scanner - image processing core (OpenCV.js).
 * Shared by the Web Worker (js/worker.js) and the Node test scripts (tools/).
 * All functions take the OpenCV module `cv` as first argument.
 * Quads are always arrays of 4 {x,y} points ordered TL, TR, BR, BL.
 */
(function (G) {
  'use strict';
  const SC = {};
  // enhancement tuning (see tools/tune-enhance.js)
  SC.P = { work: 900, dil: 7, dilIter: 2, med: 15, s1div: 90 };

  /* ---------- small geometry helpers ---------- */
  function orderQuad(pts) {
    const cx = (pts[0].x + pts[1].x + pts[2].x + pts[3].x) / 4;
    const cy = (pts[0].y + pts[1].y + pts[2].y + pts[3].y) / 4;
    const s = pts.slice().sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
    let k = 0;
    for (let i = 1; i < 4; i++) if (s[i].x + s[i].y < s[k].x + s[k].y) k = i;
    return [0, 1, 2, 3].map(i => ({ x: s[(k + i) % 4].x, y: s[(k + i) % 4].y }));
  }
  function quadArea(q) {
    let a = 0;
    for (let i = 0; i < 4; i++) { const p = q[i], n = q[(i + 1) % 4]; a += p.x * n.y - n.x * p.y; }
    return Math.abs(a) / 2;
  }
  function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
  function isConvex(q) {
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
      const cr = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
      if (Math.abs(cr) < 1e-6) return false;
      const s = cr > 0 ? 1 : -1;
      if (!sign) sign = s; else if (s !== sign) return false;
    }
    return true;
  }
  function cornerAnglesOk(q) {
    for (let i = 0; i < 4; i++) {
      const p = q[(i + 3) % 4], c = q[i], n = q[(i + 1) % 4];
      const v1x = p.x - c.x, v1y = p.y - c.y, v2x = n.x - c.x, v2y = n.y - c.y;
      const cos = (v1x * v2x + v1y * v2y) / (Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y) + 1e-9);
      const ang = Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI;
      if (ang < 40 || ang > 140) return false;
    }
    // reject very thin shapes
    const w = Math.min(dist(q[0], q[1]), dist(q[3], q[2]));
    const h = Math.min(dist(q[0], q[3]), dist(q[1], q[2]));
    const r = Math.min(w, h) / Math.max(w, h);
    return r > 0.18;
  }
  function matToPts(m) {
    const p = [];
    for (let i = 0; i < m.rows; i++) p.push({ x: m.data32S[i * 2], y: m.data32S[i * 2 + 1] });
    return p;
  }
  // Largest-area quadrilateral using vertices of a (small) convex polygon.
  function maxAreaQuad(pts) {
    const n = pts.length;
    if (n < 4) return null;
    if (n === 4) return pts;
    let best = null, bestA = -1;
    for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++)
      for (let c = b + 1; c < n; c++) for (let d = c + 1; d < n; d++) {
        const q = [pts[a], pts[b], pts[c], pts[d]];
        const ar = quadArea(q);
        if (ar > bestA) { bestA = ar; best = q; }
      }
    return best;
  }

  /* ---------- edge support (how much of each side lies on an edge) ---------- */
  function sideSupport(edge, W, H, a, b) {
    const len = dist(a, b), n = Math.max(12, Math.min(80, Math.round(len / 4)));
    // a side lying on the image border counts as supported (paper goes out of frame)
    if (isBorderSide(a, b, W, H)) return 0.7;
    let hit = 0, tot = 0;
    const d = edge.data;
    for (let i = 0; i < n; i++) {
      const t = 0.06 + 0.88 * (i + 0.5) / n; // skip the very corners
      const x = Math.round(a.x + (b.x - a.x) * t), y = Math.round(a.y + (b.y - a.y) * t);
      if (x < 0 || y < 0 || x >= W || y >= H) continue;
      tot++;
      if (d[y * W + x]) hit++;
    }
    return tot ? hit / tot : 0;
  }
  function quadSupport(edge, W, H, q) {
    const s = [0, 1, 2, 3].map(i => sideSupport(edge, W, H, q[i], q[(i + 1) % 4]));
    const mean = (s[0] + s[1] + s[2] + s[3]) / 4, min = Math.min(...s);
    return { mean, min, score: 0.6 * mean + 0.4 * min };
  }
  function isBorderSide(a, b, W, H) {
    const m = 3;
    return (a.x < m && b.x < m) || (a.y < m && b.y < m) || (a.x > W - 1 - m && b.x > W - 1 - m) || (a.y > H - 1 - m && b.y > H - 1 - m);
  }
  /* Colour difference between just-inside and just-outside each side.
   * Real paper differs from the surface consistently on every side;
   * texture lines (wood grain, tiles) do not. */
  function quadContrast(lab, W, H, q) {
    const cx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4, cy = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
    const off = Math.max(3, Math.round(Math.hypot(W, H) * 0.012));
    const d = lab.data;
    const res = { min: 1e9, signs: 0, border: 0, sides: [] };
    let pos = 0, neg = 0;
    for (let s = 0; s < 4; s++) {
      const a = q[s], b = q[(s + 1) % 4];
      if (isBorderSide(a, b, W, H)) { res.border++; res.sides.push(-1); continue; }
      const len = dist(a, b), nx = -(b.y - a.y) / len, ny = (b.x - a.x) / len;
      // make the normal point outwards
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const sg = ((mx - cx) * nx + (my - cy) * ny) > 0 ? 1 : -1;
      let sum = 0, sumL = 0, n = 0;
      const vals = [];
      for (let i = 0; i < 24; i++) {
        const t = 0.1 + 0.8 * i / 23;
        const px = a.x + (b.x - a.x) * t, py = a.y + (b.y - a.y) * t;
        const ix = Math.round(px - nx * off * sg), iy = Math.round(py - ny * off * sg);
        const ox = Math.round(px + nx * off * sg), oy = Math.round(py + ny * off * sg);
        if (ox < 0 || oy < 0 || ox >= W || oy >= H || ix < 0 || iy < 0 || ix >= W || iy >= H) continue;
        const ii = (iy * W + ix) * 3, oi = (oy * W + ox) * 3;
        const dL = d[ii] - d[oi], dA = d[ii + 1] - d[oi + 1], dB = d[ii + 2] - d[oi + 2];
        const v = Math.sqrt(dL * dL + 2 * dA * dA + 2 * dB * dB);
        vals.push(v); sum += v;
        sumL += dL; n++;
      }
      const c = n ? sum / n : 0;
      // the difference must exist along (almost) the whole side, not just part of it
      const thr = Math.max(4, c * 0.35);
      const frac = n ? vals.filter(v => v > thr).length / n : 0;
      res.minFrac = Math.min(res.minFrac === undefined ? 1 : res.minFrac, frac);
      res.sides.push(c);
      res.min = Math.min(res.min, c);
      if (n) { if (sumL / n > 2) pos++; else if (sumL / n < -2) neg++; }
    }
    res.consistent = (pos === 0 || neg === 0);
    if (res.min === 1e9) res.min = 0;
    return res;
  }

  /* ---------- quad candidates from a binary image ---------- */
  function quadsFromBinary(cv, bin, minArea, maxArea, out) {
    const contours = new cv.MatVector(), hier = new cv.Mat();
    cv.findContours(bin, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
    const n = contours.size();
    for (let i = 0; i < n; i++) {
      const c = contours.get(i);
      const rect = cv.boundingRect(c);
      if (rect.width * rect.height < minArea) { c.delete(); continue; }
      const hull = new cv.Mat();
      cv.convexHull(c, hull, false, true);
      const ha = cv.contourArea(hull);
      if (ha < minArea || ha > maxArea * 1.02) { hull.delete(); c.delete(); continue; }
      const peri = cv.arcLength(hull, true);
      let quad = null;
      const approx = new cv.Mat();
      for (const eps of [0.015, 0.025, 0.04, 0.06]) {
        cv.approxPolyDP(hull, approx, eps * peri, true);
        if (approx.rows === 4) { quad = matToPts(approx); break; }
        if (approx.rows < 4) break;
      }
      if (!quad) {
        cv.approxPolyDP(hull, approx, 0.01 * peri, true);
        let pts = matToPts(approx);
        if (pts.length > 22) { cv.approxPolyDP(hull, approx, 0.02 * peri, true); pts = matToPts(approx); }
        quad = maxAreaQuad(pts);
      }
      approx.delete(); hull.delete(); c.delete();
      if (!quad) continue;
      quad = orderQuad(quad);
      const qa = quadArea(quad);
      if (qa < minArea || qa > maxArea) continue;
      if (!isConvex(quad) || !cornerAnglesOk(quad)) continue;
      out.push(quad);
    }
    contours.delete(); hier.delete();
  }

  /* ---------- main detector ----------
   * input: RGBA cv.Mat (any size). Works internally at ~`work` px long side.
   * returns { quad (input coords), conf (0..1) } or null
   */
  SC.detect = function (cv, rgba, opts) {
    opts = opts || {};
    const work = opts.work || 480;
    const W0 = rgba.cols, H0 = rgba.rows;
    const sc = Math.min(1, work / Math.max(W0, H0));
    const small = new cv.Mat();
    if (sc < 1) cv.resize(rgba, small, new cv.Size(Math.round(W0 * sc), Math.round(H0 * sc)), 0, 0, cv.INTER_AREA);
    else rgba.copyTo(small);
    const W = small.cols, H = small.rows, A = W * H;
    const mats = [];
    const M = () => { const m = new cv.Mat(); mats.push(m); return m; };

    const gray = M(), blur = M(), eq = M();
    cv.cvtColor(small, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);
    const clahe = new cv.CLAHE(2.5, new cv.Size(8, 8));
    clahe.apply(blur, eq);
    clahe.delete();

    // colour channel: saturation helps when paper and table have similar brightness
    const rgb = M(), hsv = M(), chans = new cv.MatVector();
    cv.cvtColor(small, rgb, cv.COLOR_RGBA2RGB);
    cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
    cv.split(hsv, chans);
    const sat = M();
    cv.GaussianBlur(chans.get(1), sat, new cv.Size(7, 7), 0);
    for (let i = 0; i < chans.size(); i++) chans.get(i).delete();
    chans.delete();

    const k3 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
    const k5 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));
    mats.push(k3, k5);

    const edgesHi = M(), edgesLo = M(), edgesSat = M(), support = M();
    cv.Canny(eq, edgesHi, 40, 120);
    cv.Canny(eq, edgesLo, 12, 36);
    cv.Canny(sat, edgesSat, 15, 45);
    cv.bitwise_or(edgesHi, edgesLo, support);
    cv.bitwise_or(support, edgesSat, support);
    cv.dilate(support, support, k3, new cv.Point(-1, -1), 2);

    const minArea = A * 0.08, maxArea = A * 0.985;
    const cands = [];
    const tmp = M();
    for (const e of [edgesHi, edgesLo, edgesSat]) {
      cv.dilate(e, tmp, k3, new cv.Point(-1, -1), 1);
      cv.morphologyEx(tmp, tmp, cv.MORPH_CLOSE, k5);
      quadsFromBinary(cv, tmp, minArea, maxArea, cands);
    }
    // brightness segmentation (paper is usually brighter than the surface)
    const th = M();
    cv.threshold(blur, th, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU);
    cv.morphologyEx(th, th, cv.MORPH_OPEN, k5);
    cv.morphologyEx(th, th, cv.MORPH_CLOSE, k5);
    quadsFromBinary(cv, th, minArea, maxArea, cands);

    const lab = M(), labBlur = M();
    cv.cvtColor(rgb, lab, cv.COLOR_RGB2Lab);
    cv.GaussianBlur(lab, labBlur, new cv.Size(5, 5), 0);
    let best = null;
    for (const q of cands) {
      const sup = quadSupport(support, W, H, q);
      if (sup.mean < 0.55 || sup.min < 0.3) continue;
      const con = quadContrast(labBlur, W, H, q);
      if (SC._debug) SC._debug.push({ q: q.map(p => [p.x, p.y]), af: +(quadArea(q) / A).toFixed(3), sup: [+sup.mean.toFixed(2), +sup.min.toFixed(2)], con: [+con.min.toFixed(1), con.minFrac, con.border, con.consistent] });
      if (con.border > 2 || !con.consistent) continue;
      if (con.min < 6 || con.minFrac < (con.min < 10 ? 0.8 : 0.65)) continue;
      const af = quadArea(q) / A;
      const cf = Math.min(1, con.min / 22) * (con.border === 0 ? 1 : con.border === 1 ? 0.8 : 0.6);
      const score = Math.sqrt(af) * (0.4 + sup.score) * (0.3 + cf);
      if (!best || score > best.score) best = { q, score, sup: sup.score * Math.min(1, 0.4 + cf), af };
    }
    mats.forEach(m => m.delete());
    small.delete();
    if (!best) return null;
    const inv = 1 / sc;
    return {
      quad: best.q.map(p => ({ x: p.x * inv, y: p.y * inv })),
      conf: Math.min(1, best.sup),
      area: best.af
    };
  };

  /* ---------- corner refinement: snap each side to the strongest nearby edge ---------- */
  SC.refine = function (cv, rgba, quad, opts) {
    opts = opts || {};
    const work = opts.work || 1400;
    const W0 = rgba.cols, H0 = rgba.rows;
    const sc = Math.min(1, work / Math.max(W0, H0));
    const small = new cv.Mat(), gray = new cv.Mat(), gx = new cv.Mat(), gy = new cv.Mat();
    if (sc < 1) cv.resize(rgba, small, new cv.Size(Math.round(W0 * sc), Math.round(H0 * sc)), 0, 0, cv.INTER_AREA);
    else rgba.copyTo(small);
    cv.cvtColor(small, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, gray, new cv.Size(5, 5), 0);
    cv.Sobel(gray, gx, cv.CV_16S, 1, 0, 3);
    cv.Sobel(gray, gy, cv.CV_16S, 0, 1, 3);
    const W = gray.cols, H = gray.rows, GX = gx.data16S, GY = gy.data16S;
    const q = quad.map(p => ({ x: p.x * sc, y: p.y * sc }));
    const diag = Math.hypot(W, H);
    const R = Math.max(4, Math.round(diag * (opts.radius || 0.012)));
    const lines = [];
    for (let s = 0; s < 4; s++) {
      const a = q[s], b = q[(s + 1) % 4];
      const len = dist(a, b);
      const dx = (b.x - a.x) / len, dy = (b.y - a.y) / len;
      const nx = -dy, ny = dx;
      const N = Math.max(20, Math.min(120, Math.round(len / 6)));
      const xs = [], ys = [];
      for (let i = 0; i < N; i++) {
        const t = 0.1 + 0.8 * i / (N - 1);
        const px = a.x + (b.x - a.x) * t, py = a.y + (b.y - a.y) * t;
        let bestV = 0, bx = 0, by = 0;
        for (let r = -R; r <= R; r++) {
          const x = Math.round(px + nx * r), y = Math.round(py + ny * r);
          if (x < 1 || y < 1 || x >= W - 1 || y >= H - 1) continue;
          const idx = y * W + x;
          const v = Math.abs(GX[idx] * nx + GY[idx] * ny) * (1 - 0.25 * Math.abs(r) / R);
          if (v > bestV) { bestV = v; bx = x; by = y; }
        }
        if (bestV > 60) { xs.push(bx); ys.push(by); }
      }
      if (xs.length < N * 0.35) { lines.push(null); continue; }
      const pts = cv.matFromArray(xs.length, 1, cv.CV_32FC2, xs.flatMap((x, i) => [x, ys[i]]));
      const line = new cv.Mat();
      cv.fitLine(pts, line, cv.DIST_HUBER, 0, 0.01, 0.01);
      const L = { vx: line.data32F[0], vy: line.data32F[1], x: line.data32F[2], y: line.data32F[3] };
      pts.delete(); line.delete();
      // reject if the fitted line is far off the original side
      const off = Math.abs((a.x - L.x) * -L.vy + (a.y - L.y) * L.vx) + Math.abs((b.x - L.x) * -L.vy + (b.y - L.y) * L.vx);
      lines.push(off / 2 > R * 1.6 ? null : L);
    }
    small.delete(); gray.delete(); gx.delete(); gy.delete();
    const out = [];
    for (let i = 0; i < 4; i++) {
      const L1 = lines[(i + 3) % 4], L2 = lines[i]; // corner i joins side i-1 and side i
      let p = q[i];
      if (L1 && L2) {
        const det = L1.vx * L2.vy - L1.vy * L2.vx;
        if (Math.abs(det) > 1e-3) {
          const t = ((L2.x - L1.x) * L2.vy - (L2.y - L1.y) * L2.vx) / det;
          const c = { x: L1.x + L1.vx * t, y: L1.y + L1.vy * t };
          if (dist(c, p) < R * 2.2) p = c;
        }
      }
      out.push({ x: Math.max(0, Math.min(W - 1, p.x)) / sc, y: Math.max(0, Math.min(H - 1, p.y)) / sc });
    }
    return isConvex(out) ? out : quad;
  };

  /* ---------- perspective warp ---------- */
  SC.outputSize = function (q, maxSide) {
    const w = Math.max(dist(q[0], q[1]), dist(q[3], q[2]));
    const h = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
    const s = Math.min(1, (maxSide || 3300) / Math.max(w, h));
    return { w: Math.max(8, Math.round(w * s)), h: Math.max(8, Math.round(h * s)) };
  };
  SC.warp = function (cv, rgba, q, maxSide) {
    const { w, h } = SC.outputSize(q, maxSide);
    const src = cv.matFromArray(4, 1, cv.CV_32FC2, [q[0].x, q[0].y, q[1].x, q[1].y, q[2].x, q[2].y, q[3].x, q[3].y]);
    // expand the target slightly so a thin sliver of the table at the edges is cut off
    const mx = w * 0.004, my = h * 0.004;
    const dst = cv.matFromArray(4, 1, cv.CV_32FC2, [-mx, -my, w - 1 + mx, -my, w - 1 + mx, h - 1 + my, -mx, h - 1 + my]);
    const M = cv.getPerspectiveTransform(src, dst);
    const out = new cv.Mat();
    cv.warpPerspective(rgba, out, M, new cv.Size(w, h), cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());
    src.delete(); dst.delete(); M.delete();
    return out;
  };

  /* ---------- enhancement ---------- */
  function makeLut(cv, lo, hi, gamma) {
    const lut = new cv.Mat(1, 256, cv.CV_8UC1);
    for (let v = 0; v < 256; v++) {
      const x = Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
      lut.data[v] = Math.round(255 * Math.pow(x, gamma));
    }
    return lut;
  }
  /* Estimate the paper background (illumination + shadows) from a small RGB copy.
   * Text is removed with a max-filter; photos / colour blocks are masked out and
   * filled from the surrounding paper (normalised convolution) so that dividing
   * by the background whitens the paper without blowing out pictures.
   * Returns a small 3-channel 8-bit Mat. */
  // Gaussian blur with a big sigma, done on a downscaled copy (much faster).
  function bigBlur(cv, src, dst, sigma) {
    if (sigma <= 6) { cv.GaussianBlur(src, dst, new cv.Size(0, 0), sigma); return; }
    const f = sigma / 4, t = new cv.Mat();
    cv.resize(src, t, new cv.Size(Math.max(2, Math.round(src.cols / f)), Math.max(2, Math.round(src.rows / f))), 0, 0, cv.INTER_AREA);
    cv.GaussianBlur(t, t, new cv.Size(0, 0), 4);
    cv.resize(t, dst, new cv.Size(src.cols, src.rows), 0, 0, cv.INTER_LINEAR);
    t.delete();
  }
  function estimateBackground(cv, rgbSmall) {
    const W = rgbSmall.cols, H = rgbSmall.rows, N = W * H, L = Math.max(W, H);
    const bg0 = new cv.Mat();
    const P = SC.P;
    const k = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(P.dil, P.dil));
    cv.dilate(rgbSmall, bg0, k, new cv.Point(-1, -1), P.dilIter);
    cv.medianBlur(bg0, bg0, P.med);
    k.delete();
    // brightness + saturation of the text-free image
    const g = new cv.Mat(H, W, cv.CV_8UC1), sat = new Uint8Array(N);
    const b = bg0.data, gd = g.data;
    for (let i = 0; i < N; i++) {
      const r = b[i * 3], gg = b[i * 3 + 1], bb = b[i * 3 + 2];
      const mx = Math.max(r, gg, bb), mn = Math.min(r, gg, bb);
      gd[i] = mx; sat[i] = mx - mn;
    }
    // large-scale local maximum = expected paper brightness nearby
    const lm = new cv.Mat();
    const kb = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size((Math.round(L / 6) | 1), (Math.round(L / 6) | 1)));
    cv.dilate(g, lm, kb);
    bigBlur(cv, lm, lm, L / 14);
    kb.delete();
    // photo / colour blobs measured on the ORIGINAL image (max-filter can fake pale colours)
    const bad = new cv.Mat(H, W, cv.CV_8UC1), bd = bad.data, od = rgbSmall.data, ld = lm.data;
    for (let i = 0; i < N; i++) {
      const r = od[i * 3], gg = od[i * 3 + 1], bb = od[i * 3 + 2];
      const mx = Math.max(r, gg, bb), mn = Math.min(r, gg, bb);
      bd[i] = (mx - mn > 55 || mx < 0.4 * ld[i]) ? 255 : 0;
    }
    const ko = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(7, 7));
    cv.morphologyEx(bad, bad, cv.MORPH_OPEN, ko); // drop text strokes and specks
    const kd = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(25, 25));
    cv.dilate(bad, bad, kd);
    ko.delete(); kd.delete();
    const mask = new cv.Mat(H, W, cv.CV_32FC1), md = mask.data32F;
    let paper = 0;
    for (let i = 0; i < N; i++) {
      const ok = !bd[i] && gd[i] > 0.42 * ld[i] && sat[i] < 50 + 0.12 * gd[i];
      md[i] = ok ? 1 : 0; if (ok) paper++;
    }
    bad.delete();
    let out;
    if (paper < N * 0.15) {           // almost no plain paper (e.g. full-page photo)
      out = bg0.clone();
      bigBlur(cv, out, out, 8);
    } else {
      const ke = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));
      cv.erode(mask, mask, ke); ke.delete();
      const f = new cv.Mat(); bg0.convertTo(f, cv.CV_32FC3);
      const ch = new cv.MatVector(); cv.split(f, ch);
      const den = new cv.Mat(), den2 = new cv.Mat();
      const s1 = Math.max(3, L / P.s1div), s2 = L / 8;
      bigBlur(cv, mask, den, s1);
      bigBlur(cv, mask, den2, s2);
      const res = new cv.Mat(H, W, cv.CV_8UC3), rd = res.data;
      const dd = den.data32F, dd2 = den2.data32F;
      for (let c = 0; c < 3; c++) {
        const m = new cv.Mat(), n1 = new cv.Mat(), n2 = new cv.Mat();
        cv.multiply(ch.get(c), mask, m);
        bigBlur(cv, m, n1, s1);
        bigBlur(cv, m, n2, s2);
        const a1 = n1.data32F, a2 = n2.data32F, orig = ch.get(c).data32F;
        for (let i = 0; i < N; i++) {
          // fine estimate where paper is close by, coarse estimate inside big photos
          let v = dd[i] > 0.05 ? a1[i] / dd[i] : (dd2[i] > 1e-3 ? a2[i] / dd2[i] : orig[i]);
          if (dd[i] > 0.05 && dd[i] < 0.3 && dd2[i] > 1e-3) { const t = (dd[i] - 0.05) / 0.25; v = v * t + (a2[i] / dd2[i]) * (1 - t); }
          rd[i * 3 + c] = v < 1 ? 1 : v > 255 ? 255 : v;
        }
        m.delete(); n1.delete(); n2.delete();
      }
      for (let c = 0; c < 3; c++) ch.get(c).delete();
      ch.delete(); f.delete(); den.delete(); den2.delete();
      out = res;
      cv.GaussianBlur(out, out, new cv.Size(0, 0), 3);
    }
    if (SC._dbgBg) SC._dbgBg({ bg0: bg0.clone(), mask: mask.clone(), out: out.clone(), paper: paper / N });
    bg0.delete(); g.delete(); lm.delete(); mask.delete();
    return out;
  }
  // Divide out the background. img: 3-ch RGB or 1-ch gray (full size); rgb: full size RGB.
  function flatten(cv, img, rgb) {
    const W = img.cols, H = img.rows, L = Math.max(W, H);
    const s = Math.min(1, SC.P.work / L);
    const small = new cv.Mat(), big = new cv.Mat(), out = new cv.Mat();
    cv.resize(rgb, small, new cv.Size(Math.max(8, Math.round(W * s)), Math.max(8, Math.round(H * s))), 0, 0, cv.INTER_AREA);
    let bg = estimateBackground(cv, small);
    if (img.channels() === 1) { const gb = new cv.Mat(); cv.cvtColor(bg, gb, cv.COLOR_RGB2GRAY); bg.delete(); bg = gb; }
    cv.resize(bg, big, new cv.Size(W, H), 0, 0, cv.INTER_LINEAR);
    cv.divide(img, big, out, 255);
    small.delete(); bg.delete(); big.delete();
    return out;
  }
  function unsharp(cv, img, sigma, amount) {
    const bl = new cv.Mat(), out = new cv.Mat();
    cv.GaussianBlur(img, bl, new cv.Size(0, 0), sigma);
    cv.addWeighted(img, 1 + amount, bl, -amount, 0, out);
    bl.delete();
    return out;
  }
  function toRGBA(cv, m) {
    const out = new cv.Mat();
    if (m.channels() === 1) cv.cvtColor(m, out, cv.COLOR_GRAY2RGBA);
    else if (m.channels() === 3) cv.cvtColor(m, out, cv.COLOR_RGB2RGBA);
    else m.copyTo(out);
    return out;
  }
  /* Filters: 'original' | 'lighten' | 'enhance' | 'magicpro' | 'noshadow' | 'bw' (+ old names 'magic', 'gray').
   * Each colour filter divides out the paper background (shadows, finger marks, uneven light), then
   * applies its own tone curve and sharpening. Returns a new RGBA Mat. */
  SC.FILTERS = ['original', 'lighten', 'enhance', 'magicpro', 'noshadow', 'bw'];
  const TONE = {          // lo, hi, gamma, sharpen amount, how much of the flattening to use
    lighten: [0, 245, 0.9, 0.3, 0.6],
    enhance: [12, 238, 1.2, 0.6, 1],
    magicpro: [18, 226, 1.4, 0.9, 1],
    noshadow: [4, 250, 1.0, 0.3, 1],
    magic: [24, 214, 1.55, 1.0, 1]
  };
  SC.enhance = function (cv, rgba, mode) {
    if (mode === 'original' || !mode) { const o = new cv.Mat(); rgba.copyTo(o); return o; }
    const long = Math.max(rgba.cols, rgba.rows);
    const sharpSigma = Math.max(0.8, long / 2600);
    if (TONE[mode]) {
      const [lo, hi, g, amt, mix] = TONE[mode];
      const rgb = new cv.Mat();
      cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB);
      let flat = flatten(cv, rgb, rgb);
      if (mix < 1) { const m = new cv.Mat(); cv.addWeighted(flat, mix, rgb, 1 - mix, 0, m); flat.delete(); flat = m; }
      const lut = makeLut(cv, lo, hi, g);
      cv.LUT(flat, lut, flat);
      const sh = unsharp(cv, flat, sharpSigma, amt);
      if (mode === 'magicpro' || mode === 'magic') cleanPaper(cv, sh);
      const out = toRGBA(cv, sh);
      rgb.delete(); flat.delete(); lut.delete(); sh.delete();
      return out;
    }
    const gray = new cv.Mat(), rgb = new cv.Mat();
    cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
    cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB);
    const flat = flatten(cv, gray, rgb);
    rgb.delete();
    let res;
    if (mode === 'gray') {
      const lut = makeLut(cv, 12, 235, 1.3);
      cv.LUT(flat, lut, flat);
      res = unsharp(cv, flat, sharpSigma, 0.6);
      lut.delete();
    } else { // bw
      const den = new cv.Mat();
      cv.GaussianBlur(flat, den, new cv.Size(3, 3), 0);
      res = new cv.Mat();
      let block = Math.round(long / 45) | 1; if (block < 15) block = 15;
      cv.adaptiveThreshold(den, res, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, block, 14);
      // keep clearly dark areas solid (thick strokes / filled shapes)
      const dark = new cv.Mat();
      cv.threshold(den, dark, 110, 255, cv.THRESH_BINARY);
      cv.bitwise_and(res, dark, res);
      cv.medianBlur(res, res, 3);
      den.delete(); dark.delete();
    }
    const out = toRGBA(cv, res);
    gray.delete(); flat.delete(); res.delete();
    return out;
  };

  // Magic Pro: near-white, colourless pixels become pure white (no grey speckle on the paper)
  function cleanPaper(cv, rgb) {
    const d = rgb.data;
    for (let i = 0; i < d.length; i += 3) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const mn = Math.min(r, g, b), mx = Math.max(r, g, b);
      if (mn > 206 && mx - mn < 30) { d[i] = d[i + 1] = d[i + 2] = 255; }
    }
  }

  /* ---------- paper as the largest bright, colourless region ----------
   * Finds the page when its edges are weak or run off the photo (crumpled paper filling the frame),
   * where edge-based detection tends to lock onto boxes printed on the page. */
  function paperScore(cv, rgbSmall) {
    const lab = new cv.Mat();
    cv.cvtColor(rgbSmall, lab, cv.COLOR_RGB2Lab);
    const W = lab.cols, H = lab.rows, d = lab.data;
    const s = new cv.Mat(H, W, cv.CV_8UC1), sd = s.data;
    for (let i = 0, n = W * H; i < n; i++) {
      const L = d[i * 3], a = d[i * 3 + 1] - 128, b = d[i * 3 + 2] - 128;
      const v = L - 1.6 * Math.sqrt(a * a + b * b);
      sd[i] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
    lab.delete();
    return s;
  }
  SC.segment = function (cv, rgba, opts) {
    const work = (opts && opts.work) || 480;
    const W0 = rgba.cols, H0 = rgba.rows, sc = Math.min(1, work / Math.max(W0, H0));
    const rgb = new cv.Mat(), small = new cv.Mat();
    cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB);
    cv.resize(rgb, small, new cv.Size(Math.round(W0 * sc), Math.round(H0 * sc)), 0, 0, cv.INTER_AREA);
    rgb.delete();
    const W = small.cols, H = small.rows, A = W * H;
    const s = paperScore(cv, small);
    small.delete();
    cv.GaussianBlur(s, s, new cv.Size(0, 0), 3);
    const bin = new cv.Mat();
    cv.threshold(s, bin, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU);
    s.delete();
    const k1 = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(15, 15));
    const k2 = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(9, 9));
    cv.morphologyEx(bin, bin, cv.MORPH_CLOSE, k1);
    cv.morphologyEx(bin, bin, cv.MORPH_OPEN, k2);
    k1.delete(); k2.delete();
    const cs = new cv.MatVector(), hi = new cv.Mat();
    cv.findContours(bin, cs, hi, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    bin.delete(); hi.delete();
    let best = -1, bestA = 0;
    for (let i = 0; i < cs.size(); i++) { const a = cv.contourArea(cs.get(i)); if (a > bestA) { bestA = a; best = i; } }
    let res = null;
    if (best >= 0 && bestA > A * 0.15 && bestA < A * 0.995) {
      const hull = new cv.Mat(), ap = new cv.Mat();
      cv.convexHull(cs.get(best), hull, false, true);
      const peri = cv.arcLength(hull, true);
      cv.approxPolyDP(hull, ap, 0.012 * peri, true);
      let pts = matToPts(ap);
      if (pts.length > 22) { cv.approxPolyDP(hull, ap, 0.025 * peri, true); pts = matToPts(ap); }
      const q = pts.length >= 4 ? orderQuad(maxAreaQuad(pts)) : null;
      if (q && isConvex(q)) {
        const qa = quadArea(q);
        res = { quad: q.map(p => ({ x: p.x / sc, y: p.y / sc })), fill: bestA / qa, area: qa / A, conf: Math.min(1, bestA / qa) * 0.8 };
      }
      hull.delete(); ap.delete();
    }
    cs.delete();
    return res;
  };

  /* Best page outline. Never null: edge detection, paper segmentation, or the whole photo. */
  SC.detectBest = function (cv, rgba, opts) {
    const e = SC.detect(cv, rgba, { work: (opts && opts.work) || 640 });
    const s = SC.segment(cv, rgba);
    const A = rgba.cols * rgba.rows;
    let pick;
    if (e && s) {
      const ea = quadArea(e.quad) / A, sa = s.area;
      // edge result much smaller than the paper blob = it found a box printed on the page
      pick = (sa > ea * 1.35 && s.fill > 0.8) ? { quad: s.quad, conf: s.conf, source: 'paper' } : { quad: e.quad, conf: e.conf, source: 'edges' };
    } else if (e) pick = { quad: e.quad, conf: e.conf, source: 'edges' };
    else if (s && s.fill > 0.7) pick = { quad: s.quad, conf: s.conf, source: 'paper' };
    if (!pick) {
      const m = 0.02, W = rgba.cols - 1, H = rgba.rows - 1;
      return { quad: [{ x: W * m, y: H * m }, { x: W * (1 - m), y: H * m }, { x: W * (1 - m), y: H * (1 - m) }, { x: W * m, y: H * (1 - m) }], conf: 0, source: 'full' };
    }
    pick.quad = SC.refine(cv, rgba, pick.quad);
    return pick;
  };

  /* ---------- flatten curved pages (books) ----------
   * After the perspective warp, a curved page shows bent top/bottom edges with background
   * peeking in. Fit those edges and stretch each column so both become straight. */
  SC.dewarp = function (cv, rgba) {
    const W = rgba.cols, H = rgba.rows;
    const sc = Math.min(1, 500 / Math.max(W, H));
    const rgb = new cv.Mat(), small = new cv.Mat();
    cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB);
    cv.resize(rgb, small, new cv.Size(Math.max(8, Math.round(W * sc)), Math.max(8, Math.round(H * sc))), 0, 0, cv.INTER_AREA);
    rgb.delete();
    const s = paperScore(cv, small), w = small.cols, h = small.rows;
    small.delete();
    cv.GaussianBlur(s, s, new cv.Size(0, 0), 2);
    const bin = new cv.Mat();
    cv.threshold(s, bin, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU);
    const k = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(11, 11));
    cv.morphologyEx(bin, bin, cv.MORPH_CLOSE, k); k.delete();
    s.delete();
    const bd = bin.data, band = Math.round(h * 0.14);
    const top = [], bot = [];
    for (let x = Math.round(w * 0.04); x < w * 0.96; x++) {
      let t = -1, b = -1;
      for (let y = 0; y < band; y++) if (bd[y * w + x] && bd[Math.min(h - 1, y + 2) * w + x]) { t = y; break; }
      for (let y = h - 1; y > h - band; y--) if (bd[y * w + x] && bd[Math.max(0, y - 2) * w + x]) { b = y; break; }
      if (t >= 0) top.push([x, t]); if (b >= 0) bot.push([x, b]);
    }
    bin.delete();
    const fit = (P) => { // least-squares quadratic y = a x^2 + b x + c
      if (P.length < w * 0.5) return null;
      let S = [0, 0, 0, 0, 0], T = [0, 0, 0];
      for (const [x0, y] of P) { const x = x0 / w; const xs = [1, x, x * x, x * x * x, x * x * x * x]; for (let i = 0; i < 5; i++) S[i] += xs[i]; T[0] += y; T[1] += y * x; T[2] += y * x * x; }
      const M = [[S[0], S[1], S[2]], [S[1], S[2], S[3]], [S[2], S[3], S[4]]];
      const det = m => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
      const D = det(M); if (Math.abs(D) < 1e-12) return null;
      const sol = [0, 1, 2].map(j => det(M.map((r, i) => r.map((v, c) => c === j ? T[i] : v))) / D);
      let err = 0; for (const [x0, y] of P) { const x = x0 / w; err += Math.abs(sol[0] + sol[1] * x + sol[2] * x * x - y); }
      return { c: sol, err: err / P.length };
    };
    const ft = fit(top), fb = fit(bot);
    const curve = f => { if (!f) return 0; const ys = [0, 0.25, 0.5, 0.75, 1].map(x => f.c[0] + f.c[1] * x + f.c[2] * x * x); return Math.max(...ys) - Math.min(...ys); };
    const okT = ft && ft.err < h * 0.012 && curve(ft) > h * 0.008, okB = fb && fb.err < h * 0.012 && curve(fb) > h * 0.008;
    if (!okT && !okB) { const o = new cv.Mat(); rgba.copyTo(o); return o; }
    const mapX = new cv.Mat(H, W, cv.CV_32FC1), mapY = new cv.Mat(H, W, cv.CV_32FC1);
    const mx = mapX.data32F, my = mapY.data32F;
    for (let x = 0; x < W; x++) {
      const u = x / (W - 1);
      const t = okT ? Math.max(0, (ft.c[0] + ft.c[1] * u + ft.c[2] * u * u) / sc) : 0;
      const b = okB ? Math.min(H - 1, (fb.c[0] + fb.c[1] * u + fb.c[2] * u * u) / sc) : H - 1;
      for (let y = 0; y < H; y++) { const i = y * W + x; mx[i] = x; my[i] = t + (b - t) * y / (H - 1); }
    }
    const out = new cv.Mat();
    cv.remap(rgba, out, mapX, mapY, cv.INTER_LINEAR, cv.BORDER_REPLICATE);
    mapX.delete(); mapY.delete();
    return out;
  };

  /* Whole pipeline for one photo: outline -> warp -> flatten curve -> filter. */
  SC.process = function (cv, rgba, opts) {
    opts = opts || {};
    const det = opts.quad ? { quad: opts.quad, conf: 1, source: 'manual' } : SC.detectBest(cv, rgba);
    const warped = SC.warp(cv, rgba, det.quad, opts.maxSide || 3300);
    const flat = opts.dewarp === false ? warped : SC.dewarp(cv, warped);
    if (flat !== warped) warped.delete();
    const out = SC.enhance(cv, flat, opts.filter || 'magicpro');
    flat.delete();
    return { quad: det.quad, conf: det.conf, source: det.source, out };
  };

  SC.rotate = function (cv, m, k) {
    k = ((k % 4) + 4) % 4;
    const o = new cv.Mat();
    if (k === 0) { m.copyTo(o); return o; }
    cv.rotate(m, o, k === 1 ? cv.ROTATE_90_CLOCKWISE : k === 2 ? cv.ROTATE_180 : cv.ROTATE_90_COUNTERCLOCKWISE);
    return o;
  };

  SC.orderQuad = orderQuad;
  SC.quadArea = quadArea;
  G.ScanCore = SC;
  if (typeof module === 'object' && module.exports) module.exports = SC;
})(typeof self !== 'undefined' ? self : globalThis);
