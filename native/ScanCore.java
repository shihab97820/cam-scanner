package io.github.shihab97820.camscanner;

import org.opencv.core.*;
import org.opencv.imgproc.CLAHE;
import org.opencv.imgproc.Imgproc;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * Cam Scanner native scan engine (OpenCV). Java port of js/scan-core.js.
 * Works on BGR images (as Imgcodecs.imread gives them). No Android imports, so the same file
 * also runs on a PC for testing (tools/java).
 */
public final class ScanCore {
    private ScanCore() {}

    public static final class Quad {
        public final Point[] p; // TL, TR, BR, BL
        public double conf;
        public String source = "edges";
        Quad(Point[] p, double conf) { this.p = p; this.conf = conf; }
        public double[] toArray() { double[] a = new double[8]; for (int i = 0; i < 4; i++) { a[i * 2] = p[i].x; a[i * 2 + 1] = p[i].y; } return a; }
        public static Quad of(double[] a) { Point[] q = new Point[4]; for (int i = 0; i < 4; i++) q[i] = new Point(a[i * 2], a[i * 2 + 1]); return new Quad(q, 1); }
    }

    /* ---------- geometry ---------- */
    static Point[] orderQuad(Point[] pts) {
        double cx = 0, cy = 0;
        for (Point p : pts) { cx += p.x / 4; cy += p.y / 4; }
        final double fx = cx, fy = cy;
        Point[] s = pts.clone();
        Arrays.sort(s, (a, b) -> Double.compare(Math.atan2(a.y - fy, a.x - fx), Math.atan2(b.y - fy, b.x - fx)));
        int k = 0;
        for (int i = 1; i < 4; i++) if (s[i].x + s[i].y < s[k].x + s[k].y) k = i;
        Point[] o = new Point[4];
        for (int i = 0; i < 4; i++) o[i] = new Point(s[(k + i) % 4].x, s[(k + i) % 4].y);
        return o;
    }
    static double quadArea(Point[] q) {
        double a = 0;
        for (int i = 0; i < 4; i++) { Point p = q[i], n = q[(i + 1) % 4]; a += p.x * n.y - n.x * p.y; }
        return Math.abs(a) / 2;
    }
    static double dist(Point a, Point b) { return Math.hypot(a.x - b.x, a.y - b.y); }
    static boolean isConvex(Point[] q) {
        int sign = 0;
        for (int i = 0; i < 4; i++) {
            Point a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
            double cr = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
            if (Math.abs(cr) < 1e-6) return false;
            int s = cr > 0 ? 1 : -1;
            if (sign == 0) sign = s; else if (s != sign) return false;
        }
        return true;
    }
    static boolean cornerAnglesOk(Point[] q) {
        for (int i = 0; i < 4; i++) {
            Point p = q[(i + 3) % 4], c = q[i], n = q[(i + 1) % 4];
            double v1x = p.x - c.x, v1y = p.y - c.y, v2x = n.x - c.x, v2y = n.y - c.y;
            double cos = (v1x * v2x + v1y * v2y) / (Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y) + 1e-9);
            double ang = Math.toDegrees(Math.acos(Math.max(-1, Math.min(1, cos))));
            if (ang < 40 || ang > 140) return false;
        }
        double w = Math.min(dist(q[0], q[1]), dist(q[3], q[2])), h = Math.min(dist(q[0], q[3]), dist(q[1], q[2]));
        return Math.min(w, h) / Math.max(w, h) > 0.18;
    }
    static Point[] maxAreaQuad(Point[] pts) {
        int n = pts.length;
        if (n < 4) return null;
        if (n == 4) return pts;
        Point[] best = null; double bestA = -1;
        for (int a = 0; a < n; a++) for (int b = a + 1; b < n; b++) for (int c = b + 1; c < n; c++) for (int d = c + 1; d < n; d++) {
            Point[] q = {pts[a], pts[b], pts[c], pts[d]};
            double ar = quadArea(q);
            if (ar > bestA) { bestA = ar; best = q; }
        }
        return best;
    }
    static byte[] bytes(Mat m) { byte[] b = new byte[(int) (m.total() * m.channels())]; m.get(0, 0, b); return b; }
    static Mat resizeMax(Mat src, double work, double[] scaleOut) {
        double sc = Math.min(1, work / Math.max(src.cols(), src.rows()));
        scaleOut[0] = sc;
        Mat o = new Mat();
        if (sc < 1) Imgproc.resize(src, o, new Size(Math.round(src.cols() * sc), Math.round(src.rows() * sc)), 0, 0, Imgproc.INTER_AREA);
        else src.copyTo(o);
        return o;
    }

    /* ---------- edge support / contrast ---------- */
    static boolean isBorderSide(Point a, Point b, int W, int H) {
        double m = 3;
        return (a.x < m && b.x < m) || (a.y < m && b.y < m) || (a.x > W - 1 - m && b.x > W - 1 - m) || (a.y > H - 1 - m && b.y > H - 1 - m);
    }
    static double sideSupport(byte[] edge, int W, int H, Point a, Point b) {
        double len = dist(a, b);
        int n = (int) Math.max(12, Math.min(80, Math.round(len / 4)));
        if (isBorderSide(a, b, W, H)) return 0.7;
        int hit = 0, tot = 0;
        for (int i = 0; i < n; i++) {
            double t = 0.06 + 0.88 * (i + 0.5) / n;
            int x = (int) Math.round(a.x + (b.x - a.x) * t), y = (int) Math.round(a.y + (b.y - a.y) * t);
            if (x < 0 || y < 0 || x >= W || y >= H) continue;
            tot++;
            if (edge[y * W + x] != 0) hit++;
        }
        return tot > 0 ? (double) hit / tot : 0;
    }
    static double[] quadSupport(byte[] edge, int W, int H, Point[] q) {
        double[] s = new double[4];
        for (int i = 0; i < 4; i++) s[i] = sideSupport(edge, W, H, q[i], q[(i + 1) % 4]);
        double mean = (s[0] + s[1] + s[2] + s[3]) / 4, min = Math.min(Math.min(s[0], s[1]), Math.min(s[2], s[3]));
        return new double[]{mean, min, 0.6 * mean + 0.4 * min};
    }
    /** returns {min contrast, minFrac, borderSides, consistent(1/0)} */
    static double[] quadContrast(byte[] lab, int W, int H, Point[] q) {
        double cx = 0, cy = 0;
        for (Point p : q) { cx += p.x / 4; cy += p.y / 4; }
        double off = Math.max(3, Math.round(Math.hypot(W, H) * 0.012));
        double min = 1e9, minFrac = 1; int border = 0, pos = 0, neg = 0;
        for (int s = 0; s < 4; s++) {
            Point a = q[s], b = q[(s + 1) % 4];
            if (isBorderSide(a, b, W, H)) { border++; continue; }
            double len = dist(a, b), nx = -(b.y - a.y) / len, ny = (b.x - a.x) / len;
            double mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
            int sg = ((mx - cx) * nx + (my - cy) * ny) > 0 ? 1 : -1;
            double sum = 0, sumL = 0; int n = 0;
            double[] vals = new double[24];
            for (int i = 0; i < 24; i++) {
                double t = 0.1 + 0.8 * i / 23;
                double px = a.x + (b.x - a.x) * t, py = a.y + (b.y - a.y) * t;
                int ix = (int) Math.round(px - nx * off * sg), iy = (int) Math.round(py - ny * off * sg);
                int ox = (int) Math.round(px + nx * off * sg), oy = (int) Math.round(py + ny * off * sg);
                if (ox < 0 || oy < 0 || ox >= W || oy >= H || ix < 0 || iy < 0 || ix >= W || iy >= H) continue;
                int ii = (iy * W + ix) * 3, oi = (oy * W + ox) * 3;
                double dL = (lab[ii] & 255) - (lab[oi] & 255), dA = (lab[ii + 1] & 255) - (lab[oi + 1] & 255), dB = (lab[ii + 2] & 255) - (lab[oi + 2] & 255);
                double v = Math.sqrt(dL * dL + 2 * dA * dA + 2 * dB * dB);
                vals[n] = v; sum += v; sumL += dL; n++;
            }
            double c = n > 0 ? sum / n : 0;
            double thr = Math.max(4, c * 0.35);
            int cnt = 0; for (int i = 0; i < n; i++) if (vals[i] > thr) cnt++;
            minFrac = Math.min(minFrac, n > 0 ? (double) cnt / n : 0);
            min = Math.min(min, c);
            if (n > 0) { if (sumL / n > 2) pos++; else if (sumL / n < -2) neg++; }
        }
        if (min == 1e9) min = 0;
        return new double[]{min, minFrac, border, (pos == 0 || neg == 0) ? 1 : 0};
    }
    static List<Point> hullPoints(MatOfPoint c) {
        MatOfInt idx = new MatOfInt();
        Imgproc.convexHull(c, idx, true);
        Point[] all = c.toArray();
        List<Point> out = new ArrayList<>();
        for (int i : idx.toArray()) out.add(all[i]);
        idx.release();
        return out;
    }
    static Point[] approx(List<Point> hull, double eps) {
        MatOfPoint2f h = new MatOfPoint2f(hull.toArray(new Point[0])), ap = new MatOfPoint2f();
        Imgproc.approxPolyDP(h, ap, eps, true);
        Point[] r = ap.toArray();
        h.release(); ap.release();
        return r;
    }
    static double perimeter(List<Point> hull) {
        MatOfPoint2f h = new MatOfPoint2f(hull.toArray(new Point[0]));
        double p = Imgproc.arcLength(h, true);
        h.release();
        return p;
    }
    static void quadsFromBinary(Mat bin, double minArea, double maxArea, List<Point[]> out) {
        List<MatOfPoint> cs = new ArrayList<>();
        Mat hier = new Mat();
        Imgproc.findContours(bin, cs, hier, Imgproc.RETR_LIST, Imgproc.CHAIN_APPROX_SIMPLE);
        hier.release();
        for (MatOfPoint c : cs) {
            Rect r = Imgproc.boundingRect(c);
            if ((double) r.width * r.height < minArea) { c.release(); continue; }
            List<Point> hull = hullPoints(c);
            c.release();
            if (hull.size() < 4) continue;
            double ha = polyArea(hull);
            if (ha < minArea || ha > maxArea * 1.02) continue;
            double peri = perimeter(hull);
            Point[] quad = null;
            for (double eps : new double[]{0.015, 0.025, 0.04, 0.06}) {
                Point[] ap = approx(hull, eps * peri);
                if (ap.length == 4) { quad = ap; break; }
                if (ap.length < 4) break;
            }
            if (quad == null) {
                Point[] ap = approx(hull, 0.01 * peri);
                if (ap.length > 22) ap = approx(hull, 0.02 * peri);
                quad = maxAreaQuad(ap);
            }
            if (quad == null) continue;
            quad = orderQuad(quad);
            double qa = quadArea(quad);
            if (qa < minArea || qa > maxArea) continue;
            if (!isConvex(quad) || !cornerAnglesOk(quad)) continue;
            out.add(quad);
        }
    }
    static double polyArea(List<Point> p) {
        double a = 0;
        for (int i = 0; i < p.size(); i++) { Point u = p.get(i), v = p.get((i + 1) % p.size()); a += u.x * v.y - v.x * u.y; }
        return Math.abs(a) / 2;
    }

    /* ---------- edge-based detector ---------- */
    public static Quad detect(Mat bgr, double work) {
        double[] scA = new double[1];
        Mat small = resizeMax(bgr, work, scA);
        double sc = scA[0];
        int W = small.cols(), H = small.rows();
        double A = (double) W * H;
        Mat gray = new Mat(), blur = new Mat(), eq = new Mat();
        Imgproc.cvtColor(small, gray, Imgproc.COLOR_BGR2GRAY);
        Imgproc.GaussianBlur(gray, blur, new Size(5, 5), 0);
        CLAHE clahe = Imgproc.createCLAHE(2.5, new Size(8, 8));
        clahe.apply(blur, eq);
        Mat hsv = new Mat(), sat = new Mat();
        Imgproc.cvtColor(small, hsv, Imgproc.COLOR_BGR2HSV);
        List<Mat> ch = new ArrayList<>();
        Core.split(hsv, ch);
        Imgproc.GaussianBlur(ch.get(1), sat, new Size(7, 7), 0);
        for (Mat m : ch) m.release();
        Mat k3 = Imgproc.getStructuringElement(Imgproc.MORPH_RECT, new Size(3, 3));
        Mat k5 = Imgproc.getStructuringElement(Imgproc.MORPH_RECT, new Size(5, 5));
        Mat eHi = new Mat(), eLo = new Mat(), eSat = new Mat(), support = new Mat();
        Imgproc.Canny(eq, eHi, 40, 120);
        Imgproc.Canny(eq, eLo, 12, 36);
        Imgproc.Canny(sat, eSat, 15, 45);
        Core.bitwise_or(eHi, eLo, support);
        Core.bitwise_or(support, eSat, support);
        Imgproc.dilate(support, support, k3, new Point(-1, -1), 2);
        double minArea = A * 0.08, maxArea = A * 0.985;
        List<Point[]> cands = new ArrayList<>();
        Mat tmp = new Mat();
        for (Mat e : new Mat[]{eHi, eLo, eSat}) {
            Imgproc.dilate(e, tmp, k3, new Point(-1, -1), 1);
            Imgproc.morphologyEx(tmp, tmp, Imgproc.MORPH_CLOSE, k5);
            quadsFromBinary(tmp, minArea, maxArea, cands);
        }
        Mat th = new Mat();
        Imgproc.threshold(blur, th, 0, 255, Imgproc.THRESH_BINARY | Imgproc.THRESH_OTSU);
        Imgproc.morphologyEx(th, th, Imgproc.MORPH_OPEN, k5);
        Imgproc.morphologyEx(th, th, Imgproc.MORPH_CLOSE, k5);
        quadsFromBinary(th, minArea, maxArea, cands);
        Mat lab = new Mat(), labBlur = new Mat();
        Imgproc.cvtColor(small, lab, Imgproc.COLOR_BGR2Lab);
        Imgproc.GaussianBlur(lab, labBlur, new Size(5, 5), 0);
        byte[] sup = bytes(support), lb = bytes(labBlur);
        Point[] best = null; double bestScore = -1, bestSup = 0;
        for (Point[] q : cands) {
            double[] s = quadSupport(sup, W, H, q);
            if (s[0] < 0.55 || s[1] < 0.3) continue;
            double[] con = quadContrast(lb, W, H, q);
            if (con[2] > 2 || con[3] == 0) continue;
            if (con[0] < 6 || con[1] < (con[0] < 10 ? 0.8 : 0.65)) continue;
            double af = quadArea(q) / A;
            double cf = Math.min(1, con[0] / 22) * (con[2] == 0 ? 1 : con[2] == 1 ? 0.8 : 0.6);
            double score = Math.sqrt(af) * (0.4 + s[2]) * (0.3 + cf);
            if (score > bestScore) { bestScore = score; best = q; bestSup = s[2] * Math.min(1, 0.4 + cf); }
        }
        for (Mat m : new Mat[]{small, gray, blur, eq, hsv, sat, k3, k5, eHi, eLo, eSat, support, tmp, th, lab, labBlur}) m.release();
        if (best == null) return null;
        Point[] o = new Point[4];
        for (int i = 0; i < 4; i++) o[i] = new Point(best[i].x / sc, best[i].y / sc);
        return new Quad(o, Math.min(1, bestSup));
    }

    /* ---------- paper as the largest bright, colourless region ---------- */
    static Mat paperScore(Mat bgrSmall) {
        Mat lab = new Mat();
        Imgproc.cvtColor(bgrSmall, lab, Imgproc.COLOR_BGR2Lab);
        int W = lab.cols(), H = lab.rows();
        byte[] d = bytes(lab);
        byte[] s = new byte[W * H];
        for (int i = 0; i < W * H; i++) {
            double L = d[i * 3] & 255, a = (d[i * 3 + 1] & 255) - 128, b = (d[i * 3 + 2] & 255) - 128;
            double v = L - 1.6 * Math.sqrt(a * a + b * b);
            s[i] = (byte) (v < 0 ? 0 : v > 255 ? 255 : (int) v);
        }
        lab.release();
        Mat m = new Mat(H, W, CvType.CV_8UC1);
        m.put(0, 0, s);
        return m;
    }
    static class Seg { Point[] quad; double fill, area, conf; }
    public static Seg segment(Mat bgr) {
        double[] scA = new double[1];
        Mat small = resizeMax(bgr, 480, scA);
        double sc = scA[0];
        double A = (double) small.cols() * small.rows();
        Mat s = paperScore(small);
        small.release();
        Imgproc.GaussianBlur(s, s, new Size(0, 0), 3);
        Mat bin = new Mat();
        Imgproc.threshold(s, bin, 0, 255, Imgproc.THRESH_BINARY | Imgproc.THRESH_OTSU);
        s.release();
        Mat k1 = Imgproc.getStructuringElement(Imgproc.MORPH_ELLIPSE, new Size(15, 15));
        Mat k2 = Imgproc.getStructuringElement(Imgproc.MORPH_ELLIPSE, new Size(9, 9));
        Imgproc.morphologyEx(bin, bin, Imgproc.MORPH_CLOSE, k1);
        Imgproc.morphologyEx(bin, bin, Imgproc.MORPH_OPEN, k2);
        k1.release(); k2.release();
        List<MatOfPoint> cs = new ArrayList<>();
        Mat hi = new Mat();
        Imgproc.findContours(bin, cs, hi, Imgproc.RETR_EXTERNAL, Imgproc.CHAIN_APPROX_SIMPLE);
        bin.release(); hi.release();
        MatOfPoint best = null; double bestA = 0;
        for (MatOfPoint c : cs) { double a = Imgproc.contourArea(c); if (a > bestA) { bestA = a; best = c; } }
        Seg res = null;
        if (best != null && bestA > A * 0.15 && bestA < A * 0.995) {
            List<Point> hull = hullPoints(best);
            double peri = perimeter(hull);
            Point[] pts = approx(hull, 0.012 * peri);
            if (pts.length > 22) pts = approx(hull, 0.025 * peri);
            Point[] q = pts.length >= 4 ? orderQuad(maxAreaQuad(pts)) : null;
            if (q != null && isConvex(q)) {
                double qa = quadArea(q);
                res = new Seg();
                res.quad = new Point[4];
                for (int i = 0; i < 4; i++) res.quad[i] = new Point(q[i].x / sc, q[i].y / sc);
                res.fill = bestA / qa; res.area = qa / A; res.conf = Math.min(1, bestA / qa) * 0.8;
            }
        }
        for (MatOfPoint c : cs) c.release();
        return res;
    }

    /** Best page outline. Never null: edges, paper segmentation, or the whole photo. */
    public static Quad detectBest(Mat bgr) {
        Quad e = detect(bgr, 640);
        Seg s = segment(bgr);
        double A = (double) bgr.cols() * bgr.rows();
        Quad pick = null;
        if (e != null && s != null) {
            double ea = quadArea(e.p) / A;
            if (s.area > ea * 1.35 && s.fill > 0.8) { pick = new Quad(s.quad, s.conf); pick.source = "paper"; }
            else pick = e;
        } else if (e != null) pick = e;
        else if (s != null && s.fill > 0.7) { pick = new Quad(s.quad, s.conf); pick.source = "paper"; }
        if (pick == null) {
            double m = 0.02, W = bgr.cols() - 1, H = bgr.rows() - 1;
            Quad f = new Quad(new Point[]{new Point(W * m, H * m), new Point(W * (1 - m), H * m), new Point(W * (1 - m), H * (1 - m)), new Point(W * m, H * (1 - m))}, 0);
            f.source = "full";
            return f;
        }
        Point[] r = refine(bgr, pick.p, 0.012);
        Quad out = new Quad(r, pick.conf);
        out.source = pick.source;
        return out;
    }

    /* ---------- corner refinement ---------- */
    public static Point[] refine(Mat bgr, Point[] quad, double radius) {
        double[] scA = new double[1];
        Mat small = resizeMax(bgr, 1400, scA);
        double sc = scA[0];
        Mat gray = new Mat(), gx = new Mat(), gy = new Mat();
        Imgproc.cvtColor(small, gray, Imgproc.COLOR_BGR2GRAY);
        Imgproc.GaussianBlur(gray, gray, new Size(5, 5), 0);
        Imgproc.Sobel(gray, gx, CvType.CV_16S, 1, 0, 3);
        Imgproc.Sobel(gray, gy, CvType.CV_16S, 0, 1, 3);
        int W = gray.cols(), H = gray.rows();
        short[] GX = new short[W * H], GY = new short[W * H];
        gx.get(0, 0, GX); gy.get(0, 0, GY);
        small.release(); gray.release(); gx.release(); gy.release();
        Point[] q = new Point[4];
        for (int i = 0; i < 4; i++) q[i] = new Point(quad[i].x * sc, quad[i].y * sc);
        double R = Math.max(4, Math.round(Math.hypot(W, H) * radius));
        double[][] lines = new double[4][];
        for (int s = 0; s < 4; s++) {
            Point a = q[s], b = q[(s + 1) % 4];
            double len = dist(a, b), dx = (b.x - a.x) / len, dy = (b.y - a.y) / len, nx = -dy, ny = dx;
            int N = (int) Math.max(20, Math.min(120, Math.round(len / 6)));
            List<Point> pts = new ArrayList<>();
            for (int i = 0; i < N; i++) {
                double t = 0.1 + 0.8 * i / (N - 1);
                double px = a.x + (b.x - a.x) * t, py = a.y + (b.y - a.y) * t;
                double bestV = 0; int bx = 0, by = 0;
                for (int r = (int) -R; r <= R; r++) {
                    int x = (int) Math.round(px + nx * r), y = (int) Math.round(py + ny * r);
                    if (x < 1 || y < 1 || x >= W - 1 || y >= H - 1) continue;
                    int idx = y * W + x;
                    double v = Math.abs(GX[idx] * nx + GY[idx] * ny) * (1 - 0.25 * Math.abs(r) / R);
                    if (v > bestV) { bestV = v; bx = x; by = y; }
                }
                if (bestV > 60) pts.add(new Point(bx, by));
            }
            if (pts.size() < N * 0.35) continue;
            MatOfPoint2f mp = new MatOfPoint2f(pts.toArray(new Point[0]));
            Mat line = new Mat();
            Imgproc.fitLine(mp, line, Imgproc.DIST_HUBER, 0, 0.01, 0.01);
            float[] L = new float[4];
            line.get(0, 0, L);
            mp.release(); line.release();
            double off = (Math.abs((a.x - L[2]) * -L[1] + (a.y - L[3]) * L[0]) + Math.abs((b.x - L[2]) * -L[1] + (b.y - L[3]) * L[0])) / 2;
            if (off <= R * 1.6) lines[s] = new double[]{L[0], L[1], L[2], L[3]};
        }
        Point[] out = new Point[4];
        for (int i = 0; i < 4; i++) {
            double[] L1 = lines[(i + 3) % 4], L2 = lines[i];
            Point p = q[i];
            if (L1 != null && L2 != null) {
                double det = L1[0] * L2[1] - L1[1] * L2[0];
                if (Math.abs(det) > 1e-3) {
                    double t = ((L2[2] - L1[2]) * L2[1] - (L2[3] - L1[3]) * L2[0]) / det;
                    Point c = new Point(L1[2] + L1[0] * t, L1[3] + L1[1] * t);
                    if (dist(c, p) < R * 2.2) p = c;
                }
            }
            out[i] = new Point(Math.max(0, Math.min(W - 1, p.x)) / sc, Math.max(0, Math.min(H - 1, p.y)) / sc);
        }
        return isConvex(out) ? out : quad;
    }

    /* ---------- perspective warp ---------- */
    public static Mat warp(Mat bgr, Point[] q, double maxSide) {
        double w = Math.max(dist(q[0], q[1]), dist(q[3], q[2])), h = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
        double s = Math.min(1, maxSide / Math.max(w, h));
        int W = (int) Math.max(8, Math.round(w * s)), H = (int) Math.max(8, Math.round(h * s));
        double mx = W * 0.004, my = H * 0.004;
        MatOfPoint2f src = new MatOfPoint2f(q[0], q[1], q[2], q[3]);
        MatOfPoint2f dst = new MatOfPoint2f(new Point(-mx, -my), new Point(W - 1 + mx, -my), new Point(W - 1 + mx, H - 1 + my), new Point(-mx, H - 1 + my));
        Mat M = Imgproc.getPerspectiveTransform(src, dst);
        Mat out = new Mat();
        Imgproc.warpPerspective(bgr, out, M, new Size(W, H), Imgproc.INTER_CUBIC, Core.BORDER_REPLICATE);
        src.release(); dst.release(); M.release();
        return out;
    }

    /* ---------- curved pages ---------- */
    public static Mat dewarp(Mat bgr) {
        int W = bgr.cols(), H = bgr.rows();
        double[] scA = new double[1];
        Mat small = resizeMax(bgr, 500, scA);
        double sc = scA[0];
        Mat s = paperScore(small);
        int w = small.cols(), h = small.rows();
        small.release();
        Imgproc.GaussianBlur(s, s, new Size(0, 0), 2);
        Mat bin = new Mat();
        Imgproc.threshold(s, bin, 0, 255, Imgproc.THRESH_BINARY | Imgproc.THRESH_OTSU);
        Mat k = Imgproc.getStructuringElement(Imgproc.MORPH_ELLIPSE, new Size(11, 11));
        Imgproc.morphologyEx(bin, bin, Imgproc.MORPH_CLOSE, k);
        k.release(); s.release();
        byte[] bd = bytes(bin);
        bin.release();
        int band = (int) Math.round(h * 0.14);
        List<double[]> top = new ArrayList<>(), bot = new ArrayList<>();
        for (int x = (int) Math.round(w * 0.04); x < w * 0.96; x++) {
            int t = -1, b = -1;
            for (int y = 0; y < band; y++) if (bd[y * w + x] != 0 && bd[Math.min(h - 1, y + 2) * w + x] != 0) { t = y; break; }
            for (int y = h - 1; y > h - band; y--) if (bd[y * w + x] != 0 && bd[Math.max(0, y - 2) * w + x] != 0) { b = y; break; }
            if (t >= 0) top.add(new double[]{x, t});
            if (b >= 0) bot.add(new double[]{x, b});
        }
        double[] ft = fitQuadratic(top, w), fb = fitQuadratic(bot, w);
        boolean okT = ft != null && ft[3] < h * 0.012 && curve(ft) > h * 0.008;
        boolean okB = fb != null && fb[3] < h * 0.012 && curve(fb) > h * 0.008;
        if (!okT && !okB) { Mat o = new Mat(); bgr.copyTo(o); return o; }
        float[] mx = new float[W * H], my = new float[W * H];
        for (int x = 0; x < W; x++) {
            double u = (double) x / (W - 1);
            double t = okT ? Math.max(0, (ft[0] + ft[1] * u + ft[2] * u * u) / sc) : 0;
            double b = okB ? Math.min(H - 1, (fb[0] + fb[1] * u + fb[2] * u * u) / sc) : H - 1;
            for (int y = 0; y < H; y++) { int i = y * W + x; mx[i] = x; my[i] = (float) (t + (b - t) * y / (H - 1)); }
        }
        Mat mapX = new Mat(H, W, CvType.CV_32FC1), mapY = new Mat(H, W, CvType.CV_32FC1);
        mapX.put(0, 0, mx); mapY.put(0, 0, my);
        Mat out = new Mat();
        Imgproc.remap(bgr, out, mapX, mapY, Imgproc.INTER_LINEAR, Core.BORDER_REPLICATE);
        mapX.release(); mapY.release();
        return out;
    }
    static double curve(double[] f) {
        double mn = 1e9, mx = -1e9;
        for (double x : new double[]{0, 0.25, 0.5, 0.75, 1}) { double y = f[0] + f[1] * x + f[2] * x * x; mn = Math.min(mn, y); mx = Math.max(mx, y); }
        return mx - mn;
    }
    /** least-squares y = c0 + c1 x + c2 x^2 (x normalised by w); returns {c0,c1,c2,meanErr} */
    static double[] fitQuadratic(List<double[]> P, int w) {
        if (P.size() < w * 0.5) return null;
        double[] S = new double[5], T = new double[3];
        for (double[] p : P) {
            double x = p[0] / w, y = p[1], xx = 1;
            for (int i = 0; i < 5; i++) { S[i] += xx; xx *= x; }
            T[0] += y; T[1] += y * x; T[2] += y * x * x;
        }
        double[][] M = {{S[0], S[1], S[2]}, {S[1], S[2], S[3]}, {S[2], S[3], S[4]}};
        double D = det3(M);
        if (Math.abs(D) < 1e-12) return null;
        double[] sol = new double[3];
        for (int j = 0; j < 3; j++) {
            double[][] Mj = new double[3][3];
            for (int i = 0; i < 3; i++) for (int c = 0; c < 3; c++) Mj[i][c] = c == j ? T[i] : M[i][c];
            sol[j] = det3(Mj) / D;
        }
        double err = 0;
        for (double[] p : P) { double x = p[0] / w; err += Math.abs(sol[0] + sol[1] * x + sol[2] * x * x - p[1]); }
        return new double[]{sol[0], sol[1], sol[2], err / P.size()};
    }
    static double det3(double[][] m) {
        return m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    }

    /* ---------- background estimation (shadows, uneven light) ---------- */
    static void bigBlur(Mat src, Mat dst, double sigma) {
        if (sigma <= 6) { Imgproc.GaussianBlur(src, dst, new Size(0, 0), sigma); return; }
        double f = sigma / 4;
        Mat t = new Mat();
        Imgproc.resize(src, t, new Size(Math.max(2, Math.round(src.cols() / f)), Math.max(2, Math.round(src.rows() / f))), 0, 0, Imgproc.INTER_AREA);
        Imgproc.GaussianBlur(t, t, new Size(0, 0), 4);
        Imgproc.resize(t, dst, new Size(src.cols(), src.rows()), 0, 0, Imgproc.INTER_LINEAR);
        t.release();
    }
    static Mat estimateBackground(Mat bgrSmall) {
        int W = bgrSmall.cols(), H = bgrSmall.rows(), N = W * H, L = Math.max(W, H);
        Mat bg0 = new Mat();
        Mat k = Imgproc.getStructuringElement(Imgproc.MORPH_ELLIPSE, new Size(7, 7));
        Imgproc.dilate(bgrSmall, bg0, k, new Point(-1, -1), 2);
        Imgproc.medianBlur(bg0, bg0, 15);
        k.release();
        byte[] b = bytes(bg0), od = bytes(bgrSmall);
        byte[] gd = new byte[N]; int[] sat = new int[N];
        for (int i = 0; i < N; i++) {
            int r = b[i * 3] & 255, g = b[i * 3 + 1] & 255, bb = b[i * 3 + 2] & 255;
            int mx = Math.max(r, Math.max(g, bb)), mn = Math.min(r, Math.min(g, bb));
            gd[i] = (byte) mx; sat[i] = mx - mn;
        }
        Mat g = new Mat(H, W, CvType.CV_8UC1); g.put(0, 0, gd);
        Mat lm = new Mat();
        int kb = (int) Math.round(L / 6.0) | 1;
        Mat kbm = Imgproc.getStructuringElement(Imgproc.MORPH_RECT, new Size(kb, kb));
        Imgproc.dilate(g, lm, kbm);
        kbm.release();
        bigBlur(lm, lm, L / 14.0);
        byte[] ld = bytes(lm);
        byte[] bad = new byte[N];
        for (int i = 0; i < N; i++) {
            int r = od[i * 3] & 255, gg = od[i * 3 + 1] & 255, bb = od[i * 3 + 2] & 255;
            int mx = Math.max(r, Math.max(gg, bb)), mn = Math.min(r, Math.min(gg, bb));
            bad[i] = (byte) ((mx - mn > 55 || mx < 0.4 * (ld[i] & 255)) ? 255 : 0);
        }
        Mat badM = new Mat(H, W, CvType.CV_8UC1); badM.put(0, 0, bad);
        Mat ko = Imgproc.getStructuringElement(Imgproc.MORPH_RECT, new Size(7, 7));
        Imgproc.morphologyEx(badM, badM, Imgproc.MORPH_OPEN, ko);
        Mat kd = Imgproc.getStructuringElement(Imgproc.MORPH_ELLIPSE, new Size(25, 25));
        Imgproc.dilate(badM, badM, kd);
        ko.release(); kd.release();
        bad = bytes(badM); badM.release();
        float[] md = new float[N];
        int paper = 0;
        for (int i = 0; i < N; i++) {
            int gv = gd[i] & 255;
            boolean ok = bad[i] == 0 && gv > 0.42 * (ld[i] & 255) && sat[i] < 50 + 0.12 * gv;
            md[i] = ok ? 1 : 0; if (ok) paper++;
        }
        Mat out;
        if (paper < N * 0.15) {
            out = bg0.clone();
            bigBlur(out, out, 8);
        } else {
            Mat mask = new Mat(H, W, CvType.CV_32FC1); mask.put(0, 0, md);
            Mat ke = Imgproc.getStructuringElement(Imgproc.MORPH_RECT, new Size(5, 5));
            Imgproc.erode(mask, mask, ke); ke.release();
            Mat f = new Mat(); bg0.convertTo(f, CvType.CV_32FC3);
            List<Mat> chs = new ArrayList<>(); Core.split(f, chs);
            Mat den = new Mat(), den2 = new Mat();
            double s1 = Math.max(3, L / 90.0), s2 = L / 8.0;
            bigBlur(mask, den, s1); bigBlur(mask, den2, s2);
            float[] dd = new float[N], dd2 = new float[N];
            den.get(0, 0, dd); den2.get(0, 0, dd2);
            byte[] rd = new byte[N * 3];
            for (int c = 0; c < 3; c++) {
                Mat m = new Mat(), n1 = new Mat(), n2 = new Mat();
                Core.multiply(chs.get(c), mask, m);
                bigBlur(m, n1, s1); bigBlur(m, n2, s2);
                float[] a1 = new float[N], a2 = new float[N], orig = new float[N];
                n1.get(0, 0, a1); n2.get(0, 0, a2); chs.get(c).get(0, 0, orig);
                for (int i = 0; i < N; i++) {
                    double v = dd[i] > 0.05 ? a1[i] / dd[i] : (dd2[i] > 1e-3 ? a2[i] / dd2[i] : orig[i]);
                    if (dd[i] > 0.05 && dd[i] < 0.3 && dd2[i] > 1e-3) { double t = (dd[i] - 0.05) / 0.25; v = v * t + (a2[i] / dd2[i]) * (1 - t); }
                    rd[i * 3 + c] = (byte) (v < 1 ? 1 : v > 255 ? 255 : (int) v);
                }
                m.release(); n1.release(); n2.release();
            }
            for (Mat c : chs) c.release();
            f.release(); den.release(); den2.release(); mask.release();
            out = new Mat(H, W, CvType.CV_8UC3); out.put(0, 0, rd);
            Imgproc.GaussianBlur(out, out, new Size(0, 0), 3);
        }
        bg0.release(); g.release(); lm.release();
        return out;
    }
    /** img: 3-ch or 1-ch full size; bgr: full size colour */
    static Mat flatten(Mat img, Mat bgr) {
        int W = img.cols(), H = img.rows(), L = Math.max(W, H);
        double s = Math.min(1, 900.0 / L);
        Mat small = new Mat(), big = new Mat(), out = new Mat();
        Imgproc.resize(bgr, small, new Size(Math.max(8, Math.round(W * s)), Math.max(8, Math.round(H * s))), 0, 0, Imgproc.INTER_AREA);
        Mat bg = estimateBackground(small);
        if (img.channels() == 1) { Mat gb = new Mat(); Imgproc.cvtColor(bg, gb, Imgproc.COLOR_BGR2GRAY); bg.release(); bg = gb; }
        Imgproc.resize(bg, big, new Size(W, H), 0, 0, Imgproc.INTER_LINEAR);
        Core.divide(img, big, out, 255);
        small.release(); bg.release(); big.release();
        return out;
    }
    static Mat makeLut(double lo, double hi, double gamma) {
        Mat lut = new Mat(1, 256, CvType.CV_8UC1);
        byte[] d = new byte[256];
        for (int v = 0; v < 256; v++) { double x = Math.max(0, Math.min(1, (v - lo) / (hi - lo))); d[v] = (byte) Math.round(255 * Math.pow(x, gamma)); }
        lut.put(0, 0, d);
        return lut;
    }
    static Mat unsharp(Mat img, double sigma, double amount) {
        Mat bl = new Mat(), out = new Mat();
        Imgproc.GaussianBlur(img, bl, new Size(0, 0), sigma);
        Core.addWeighted(img, 1 + amount, bl, -amount, 0, out);
        bl.release();
        return out;
    }
    static void cleanPaper(Mat bgr) {
        byte[] d = bytes(bgr);
        for (int i = 0; i < d.length; i += 3) {
            int r = d[i] & 255, g = d[i + 1] & 255, b = d[i + 2] & 255;
            int mn = Math.min(r, Math.min(g, b)), mx = Math.max(r, Math.max(g, b));
            if (mn > 206 && mx - mn < 30) { d[i] = d[i + 1] = d[i + 2] = (byte) 255; }
        }
        bgr.put(0, 0, d);
    }

    public static final String[] FILTERS = {"original", "lighten", "enhance", "magicpro", "noshadow", "bw"};
    static double[] tone(String mode) {
        switch (mode) {
            case "lighten": return new double[]{0, 245, 0.9, 0.3, 0.6};
            case "enhance": return new double[]{12, 238, 1.2, 0.6, 1};
            case "magic":
            case "magicpro": return new double[]{18, 226, 1.4, 0.9, 1};
            case "noshadow": return new double[]{4, 250, 1.0, 0.3, 1};
            default: return null;
        }
    }
    /** Filters a warped BGR page. Returns a new BGR (or gray for B&W converted to BGR) Mat. */
    public static Mat enhance(Mat bgr, String mode) {
        if (mode == null || mode.equals("original")) { Mat o = new Mat(); bgr.copyTo(o); return o; }
        int long_ = Math.max(bgr.cols(), bgr.rows());
        double sharpSigma = Math.max(0.8, long_ / 2600.0);
        double[] t = tone(mode);
        if (t != null) {
            Mat flat = flatten(bgr, bgr);
            if (t[4] < 1) { Mat m = new Mat(); Core.addWeighted(flat, t[4], bgr, 1 - t[4], 0, m); flat.release(); flat = m; }
            Mat lut = makeLut(t[0], t[1], t[2]);
            Core.LUT(flat, lut, flat);
            Mat sh = unsharp(flat, sharpSigma, t[3]);
            if (mode.equals("magicpro") || mode.equals("magic")) cleanPaper(sh);
            flat.release(); lut.release();
            return sh;
        }
        // B&W (and old 'gray')
        Mat gray = new Mat();
        Imgproc.cvtColor(bgr, gray, Imgproc.COLOR_BGR2GRAY);
        Mat flat = flatten(gray, bgr);
        Mat res;
        if (mode.equals("gray")) {
            Mat lut = makeLut(12, 235, 1.3);
            Core.LUT(flat, lut, flat);
            res = unsharp(flat, sharpSigma, 0.6);
            lut.release();
        } else {
            Mat den = new Mat();
            Imgproc.GaussianBlur(flat, den, new Size(3, 3), 0);
            res = new Mat();
            int block = (int) Math.round(long_ / 45.0) | 1; if (block < 15) block = 15;
            Imgproc.adaptiveThreshold(den, res, 255, Imgproc.ADAPTIVE_THRESH_GAUSSIAN_C, Imgproc.THRESH_BINARY, block, 14);
            Mat dark = new Mat();
            Imgproc.threshold(den, dark, 110, 255, Imgproc.THRESH_BINARY);
            Core.bitwise_and(res, dark, res);
            Imgproc.medianBlur(res, res, 3);
            den.release(); dark.release();
        }
        Mat out = new Mat();
        Imgproc.cvtColor(res, out, Imgproc.COLOR_GRAY2BGR);
        gray.release(); flat.release(); res.release();
        return out;
    }

    public static Mat rotate(Mat m, int k) {
        k = ((k % 4) + 4) % 4;
        Mat o = new Mat();
        if (k == 0) { m.copyTo(o); return o; }
        Core.rotate(m, o, k == 1 ? Core.ROTATE_90_CLOCKWISE : k == 2 ? Core.ROTATE_180 : Core.ROTATE_90_COUNTERCLOCKWISE);
        return o;
    }

    /** Open book: split a straightened spread at the spine (darkest column near the middle). */
    public static Mat[] splitBook(Mat page) {
        Mat p = page;
        boolean rotated = false;
        if (page.rows() > page.cols()) { p = rotate(page, 3); rotated = true; }
        Mat g = new Mat();
        Imgproc.cvtColor(p, g, Imgproc.COLOR_BGR2GRAY);
        int W = g.cols(), H = g.rows();
        byte[] gd = bytes(g); g.release();
        double[] col = new double[W];
        for (int y = (int) Math.round(H * 0.1); y < H * 0.9; y++) for (int x = 0; x < W; x++) col[x] += gd[y * W + x] & 255;
        int win = Math.max(3, Math.round(W * 0.01f)), best = W / 2;
        double bv = Double.MAX_VALUE;
        for (int x = (int) Math.round(W * 0.38); x < W * 0.62; x++) {
            double s = 0;
            for (int k = -win; k <= win; k++) s += col[Math.min(W - 1, Math.max(0, x + k))];
            s *= 1 + 0.4 * Math.abs(x - W / 2.0) / W;
            if (s < bv) { bv = s; best = x; }
        }
        Mat left = new Mat(p, new Rect(0, 0, best, H)).clone();
        Mat right = new Mat(p, new Rect(best, 0, W - best, H)).clone();
        if (rotated) p.release();
        return new Mat[]{left, right};
    }

    /** Result of the whole pipeline. */
    public static final class Result {
        public Quad quad;
        public Mat warped;   // straightened page, no filter (for Original / Compare)
        public Mat out;      // filtered page
        public void release() { if (warped != null) warped.release(); if (out != null) out.release(); }
    }
    /** photo (BGR) -> outline -> warp -> flatten curve -> filter */
    public static Result process(Mat bgr, double[] quadOrNull, String filter, double maxSide, boolean dewarp) {
        Result r = new Result();
        r.quad = quadOrNull != null ? Quad.of(quadOrNull) : detectBest(bgr);
        if (quadOrNull != null) r.quad.source = "manual";
        Mat w = warp(bgr, r.quad.p, maxSide);
        if (dewarp) { Mat d = dewarp(w); w.release(); w = d; }
        r.warped = w;
        r.out = enhance(w, filter == null ? "magicpro" : filter);
        return r;
    }
}
