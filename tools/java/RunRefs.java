import io.github.shihab97820.camscanner.ScanCore;
import org.opencv.core.*;
import org.opencv.imgcodecs.Imgcodecs;
import org.opencv.imgproc.Imgproc;

import java.io.File;
import java.util.ArrayList;
import java.util.List;

/** Runs the native Java engine on photos. Usage: java RunRefs <inDir> <outDir> [filter] [prefix] */
public class RunRefs {
    public static void main(String[] a) {
        nu.pattern.OpenCV.loadLocally();
        File in = new File(a[0]), out = new File(a[1]);
        out.mkdirs();
        String filter = a.length > 2 ? a[2] : "magicpro";
        String prefix = a.length > 3 ? a[3] : "";
        List<Mat> tiles = new ArrayList<>();
        File[] files = in.listFiles((d, n) -> n.startsWith(prefix) && n.matches(".*\\.(png|jpg|jpeg)$"));
        java.util.Arrays.sort(files);
        for (File f : files) {
            Mat img = Imgcodecs.imread(f.getPath());
            long t0 = System.currentTimeMillis();
            ScanCore.Result r = ScanCore.process(img, null, filter, 3300, true);
            long ms = System.currentTimeMillis() - t0;
            System.out.printf("%-26s %-6s conf %.2f  %dms  %dx%d%n", f.getName(), r.quad.source, r.quad.conf, ms, r.out.cols(), r.out.rows());
            Imgcodecs.imwrite(new File(out, f.getName().replaceAll("\\.\\w+$", "") + "-" + filter + ".jpg").getPath(), r.out, new MatOfInt(Imgcodecs.IMWRITE_JPEG_QUALITY, 90));
            Mat vis = img.clone();
            Point[] q = r.quad.p;
            int th = Math.max(3, img.cols() / 200);
            for (int i = 0; i < 4; i++) Imgproc.line(vis, q[i], q[(i + 1) % 4], new Scalar(40, 40, 255), th);
            int H = 520;
            Mat x = new Mat(), y = new Mat();
            Imgproc.resize(vis, x, new Size(Math.round(vis.cols() * (double) H / vis.rows()), H));
            Imgproc.resize(r.out, y, new Size(Math.round(r.out.cols() * (double) H / r.out.rows()), H));
            tiles.add(x); tiles.add(y);
            r.release(); img.release(); vis.release();
        }
        Mat sheet = new Mat();
        Core.hconcat(tiles, sheet);
        Imgcodecs.imwrite(new File(out, "sheet-" + filter + ".jpg").getPath(), sheet, new MatOfInt(Imgcodecs.IMWRITE_JPEG_QUALITY, 80));
        System.out.println("done");
    }
}
