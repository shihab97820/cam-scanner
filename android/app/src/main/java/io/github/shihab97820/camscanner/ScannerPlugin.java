package io.github.shihab97820.camscanner;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Base64;

import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.opencv.android.OpenCVLoader;
import org.opencv.core.Mat;
import org.opencv.core.MatOfByte;
import org.opencv.core.MatOfInt;
import org.opencv.imgcodecs.Imgcodecs;
import org.opencv.imgproc.Imgproc;
import org.opencv.core.Size;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Native side of Cam Scanner: camera, OpenCV scan engine, files, sharing, clipboard and APK updates. */
@CapacitorPlugin(name = "Scanner")
public class ScannerPlugin extends Plugin {
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final ExecutorService net = Executors.newSingleThreadExecutor();
    private boolean cvReady;
    private String cachedPath;
    private Mat cachedMat;
    private final List<String> shared = new ArrayList<>();

    @Override
    public void load() {
        cvReady = OpenCVLoader.initLocal();
        handleShare(getActivity().getIntent());
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        if (handleShare(intent)) notifyListeners("shared", new JSObject().put("count", shared.size()), true);
    }

    /* ---------- photos shared from other apps ---------- */
    private boolean handleShare(Intent intent) {
        if (intent == null) return false;
        String a = intent.getAction();
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(a)) { Uri u = intent.getParcelableExtra(Intent.EXTRA_STREAM); if (u != null) uris.add(u); }
        else if (Intent.ACTION_SEND_MULTIPLE.equals(a)) { ArrayList<Uri> l = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM); if (l != null) uris.addAll(l); }
        if (uris.isEmpty()) return false;
        File dir = new File(getContext().getCacheDir(), "shared");
        dir.mkdirs();
        int i = 0;
        for (Uri u : uris) {
            File f = new File(dir, "shared-" + System.currentTimeMillis() + "-" + (i++) + ".jpg");
            try (InputStream in = getContext().getContentResolver().openInputStream(u); OutputStream out = new FileOutputStream(f)) {
                copy(in, out);
                shared.add(f.getAbsolutePath());
            } catch (Exception ignored) { }
        }
        intent.setAction(null);
        return true;
    }
    @PluginMethod
    public void getShared(PluginCall call) {
        JSArray arr = new JSArray();
        for (String p : shared) arr.put(p);
        shared.clear();
        call.resolve(new JSObject().put("paths", arr));
    }

    /* ---------- camera ---------- */
    @PluginMethod
    public void capture(PluginCall call) {
        Intent i = new Intent(getContext(), CameraActivity.class);
        i.putExtra("multi", call.getBoolean("multi", false));
        i.putExtra("hint", call.getString("hint", "Tap the button to scan"));
        startActivityForResult(call, i, "onCaptured");
    }
    @ActivityCallback
    private void onCaptured(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent d = result.getData();
        ArrayList<String> paths = d != null ? d.getStringArrayListExtra("paths") : null;
        JSArray arr = new JSArray();
        if (paths != null) for (String p : paths) arr.put(p);
        JSObject r = new JSObject().put("paths", arr);
        if (d != null && d.getStringExtra("error") != null) r.put("error", d.getStringExtra("error"));
        call.resolve(r);
    }

    /* ---------- files ---------- */
    @PluginMethod
    public void writeTemp(PluginCall call) {
        worker.execute(() -> {
            try {
                byte[] b = Base64.decode(call.getString("data", ""), Base64.DEFAULT);
                File dir = new File(getContext().getCacheDir(), "imports");
                dir.mkdirs();
                File f = new File(dir, "img-" + System.currentTimeMillis() + "." + call.getString("ext", "jpg"));
                try (OutputStream o = new FileOutputStream(f)) { o.write(b); }
                call.resolve(new JSObject().put("path", f.getAbsolutePath()));
            } catch (Exception e) { call.reject("Could not save image: " + e.getMessage()); }
        });
    }
    @PluginMethod
    public void readFile(PluginCall call) {
        worker.execute(() -> {
            try {
                byte[] b = Files.readAllBytes(new File(call.getString("path")).toPath());
                call.resolve(new JSObject().put("data", Base64.encodeToString(b, Base64.NO_WRAP)));
            } catch (Exception e) { call.reject("Could not read file: " + e.getMessage()); }
        });
    }

    /* ---------- scan engine ---------- */
    private Mat load(String path) {
        if (path.equals(cachedPath) && cachedMat != null) return cachedMat;
        if (cachedMat != null) cachedMat.release();
        cachedMat = Imgcodecs.imread(path, Imgcodecs.IMREAD_COLOR); // applies EXIF rotation
        cachedPath = path;
        if (cachedMat.empty()) throw new RuntimeException("Image could not be read");
        // keep memory sane on huge photos
        int L = Math.max(cachedMat.cols(), cachedMat.rows());
        if (L > 5000) {
            Mat s = new Mat();
            double f = 5000.0 / L;
            Imgproc.resize(cachedMat, s, new Size(Math.round(cachedMat.cols() * f), Math.round(cachedMat.rows() * f)), 0, 0, Imgproc.INTER_AREA);
            cachedMat.release();
            cachedMat = s;
        }
        return cachedMat;
    }
    private static String jpeg(Mat m, int q) {
        MatOfByte buf = new MatOfByte();
        Imgcodecs.imencode(".jpg", m, buf, new MatOfInt(Imgcodecs.IMWRITE_JPEG_QUALITY, q));
        String s = Base64.encodeToString(buf.toArray(), Base64.NO_WRAP);
        buf.release();
        return s;
    }
    private static double[] quadArg(PluginCall call) {
        JSArray q = call.getArray("quad");
        if (q == null || q.length() != 8) return null;
        try { double[] a = new double[8]; for (int i = 0; i < 8; i++) a[i] = q.getDouble(i); return a; } catch (Exception e) { return null; }
    }
    private static JSArray toJs(double[] a) { JSArray r = new JSArray(); for (double v : a) { try { r.put(Math.round(v * 10) / 10.0); } catch (Exception ignored) { } } return r; }

    /** Photo preview for the processing animation: {data, width, height} */
    @PluginMethod
    public void preview(PluginCall call) {
        worker.execute(() -> {
            try {
                Mat m = load(call.getString("path"));
                int side = call.getInt("maxSide", 1600);
                double f = Math.min(1, (double) side / Math.max(m.cols(), m.rows()));
                Mat s = new Mat();
                Imgproc.resize(m, s, new Size(Math.round(m.cols() * f), Math.round(m.rows() * f)), 0, 0, Imgproc.INTER_AREA);
                JSObject r = new JSObject().put("data", jpeg(s, 85)).put("width", m.cols()).put("height", m.rows());
                s.release();
                call.resolve(r);
            } catch (Exception e) { call.reject(e.getMessage()); }
        });
    }

    /** Detect only: {quad, conf, source, width, height} */
    @PluginMethod
    public void detect(PluginCall call) {
        if (!cvReady) { call.reject("Scan engine failed to load"); return; }
        worker.execute(() -> {
            try {
                Mat m = load(call.getString("path"));
                ScanCore.Quad q = ScanCore.detectBest(m);
                call.resolve(new JSObject().put("quad", toJs(q.toArray())).put("conf", q.conf).put("source", q.source)
                        .put("width", m.cols()).put("height", m.rows()));
            } catch (Exception e) { call.reject(e.getMessage()); }
        });
    }

    /**
     * Full pipeline on the full-resolution photo.
     * in: path, quad? (8 numbers), filter, rotate (0..3), book (bool), maxSide, original (bool: also return the unfiltered page)
     * out: quad, conf, source, width, height, pages: [{image, original?}]
     */
    @PluginMethod
    public void process(PluginCall call) {
        if (!cvReady) { call.reject("Scan engine failed to load"); return; }
        worker.execute(() -> {
            try {
                Mat m = load(call.getString("path"));
                String filter = call.getString("filter", "magicpro");
                int rot = call.getInt("rotate", 0);
                boolean book = call.getBoolean("book", false), wantOrig = call.getBoolean("original", false);
                double maxSide = call.getDouble("maxSide", 3300.0);
                ScanCore.Result res = ScanCore.process(m, quadArg(call), "original", maxSide, call.getBoolean("dewarp", true));
                Mat[] parts = book ? ScanCore.splitBook(res.warped) : new Mat[]{res.warped};
                JSArray pages = new JSArray();
                for (Mat p : parts) {
                    Mat r0 = ScanCore.rotate(p, rot);
                    Mat out = ScanCore.enhance(r0, filter);
                    JSObject po = new JSObject().put("image", jpeg(out, 90)).put("width", out.cols()).put("height", out.rows());
                    if (wantOrig) po.put("original", jpeg(r0, 88));
                    pages.put(po);
                    out.release(); r0.release();
                    if (p != res.warped) p.release();
                }
                JSObject r = new JSObject().put("quad", toJs(res.quad.toArray())).put("conf", res.quad.conf).put("source", res.quad.source)
                        .put("width", m.cols()).put("height", m.rows()).put("pages", pages);
                res.release();
                call.resolve(r);
            } catch (Throwable e) { call.reject("Processing failed: " + e.getMessage()); }
        });
    }

    /* ---------- save / share / clipboard ---------- */
    @PluginMethod
    public void saveFile(PluginCall call) {
        worker.execute(() -> {
            try {
                byte[] b = Base64.decode(call.getString("data", ""), Base64.DEFAULT);
                String name = call.getString("name", "scan.jpg"), mime = call.getString("mime", "image/jpeg");
                boolean image = mime.startsWith("image/");
                Context c = getContext();
                if (Build.VERSION.SDK_INT >= 29) {
                    ContentValues v = new ContentValues();
                    v.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
                    v.put(MediaStore.MediaColumns.MIME_TYPE, mime);
                    v.put(MediaStore.MediaColumns.RELATIVE_PATH, (image ? Environment.DIRECTORY_PICTURES : Environment.DIRECTORY_DOWNLOADS) + "/Cam Scanner");
                    Uri col = image ? MediaStore.Images.Media.EXTERNAL_CONTENT_URI : MediaStore.Downloads.EXTERNAL_CONTENT_URI;
                    Uri u = c.getContentResolver().insert(col, v);
                    try (OutputStream o = c.getContentResolver().openOutputStream(u)) { o.write(b); }
                } else {
                    File dir = new File(Environment.getExternalStoragePublicDirectory(image ? Environment.DIRECTORY_PICTURES : Environment.DIRECTORY_DOWNLOADS), "Cam Scanner");
                    dir.mkdirs();
                    File f = new File(dir, name);
                    try (OutputStream o = new FileOutputStream(f)) { o.write(b); }
                    if (image) c.sendBroadcast(new Intent(Intent.ACTION_MEDIA_SCANNER_SCAN_FILE, Uri.fromFile(f)));
                }
                call.resolve(new JSObject().put("folder", (image ? "Pictures" : "Download") + "/Cam Scanner"));
            } catch (Exception e) { call.reject("Could not save: " + e.getMessage()); }
        });
    }
    @PluginMethod
    public void shareFiles(PluginCall call) {
        worker.execute(() -> {
            try {
                JSONArray files = call.getArray("files");
                File dir = new File(getContext().getCacheDir(), "share");
                dir.mkdirs();
                ArrayList<Uri> uris = new ArrayList<>();
                String mime = "*/*";
                for (int i = 0; i < files.length(); i++) {
                    org.json.JSONObject f = files.getJSONObject(i);
                    File out = new File(dir, f.getString("name"));
                    try (OutputStream o = new FileOutputStream(out)) { o.write(Base64.decode(f.getString("data"), Base64.DEFAULT)); }
                    uris.add(FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", out));
                    mime = f.optString("mime", "*/*");
                }
                Intent send = new Intent(uris.size() > 1 ? Intent.ACTION_SEND_MULTIPLE : Intent.ACTION_SEND);
                send.setType(mime);
                if (uris.size() > 1) send.putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris); else send.putExtra(Intent.EXTRA_STREAM, uris.get(0));
                String text = call.getString("text");
                if (text != null) send.putExtra(Intent.EXTRA_TEXT, text);
                send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                Intent chooser = Intent.createChooser(send, call.getString("title", "Share"));
                chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(chooser);
                call.resolve();
            } catch (Exception e) { call.reject("Could not share: " + e.getMessage()); }
        });
    }
    @PluginMethod
    public void shareText(PluginCall call) {
        Intent send = new Intent(Intent.ACTION_SEND);
        send.setType("text/plain");
        send.putExtra(Intent.EXTRA_TEXT, call.getString("text", ""));
        Intent chooser = Intent.createChooser(send, "Share text");
        chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(chooser);
        call.resolve();
    }
    /** Copies text; with html, apps like Word paste it formatted (e.g. in the Nikosh font). */
    @PluginMethod
    public void copy(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            ClipboardManager cm = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
            String text = call.getString("text", ""), html = call.getString("html");
            cm.setPrimaryClip(html != null ? ClipData.newHtmlText("Cam Scanner", text, html) : ClipData.newPlainText("Cam Scanner", text));
            call.resolve();
        });
    }

    /* ---------- updates ---------- */
    @PluginMethod
    public void appInfo(PluginCall call) {
        try {
            PackageInfo pi = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            long code = Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode;
            call.resolve(new JSObject().put("versionCode", code).put("versionName", pi.versionName));
        } catch (Exception e) { call.reject(e.getMessage()); }
    }
    @PluginMethod
    public void downloadApk(PluginCall call) {
        String url = call.getString("url");
        net.execute(() -> {
            HttpURLConnection c = null;
            try {
                File dir = new File(getContext().getCacheDir(), "updates");
                dir.mkdirs();
                File f = new File(dir, "CamScanner-update.apk");
                URL u = new URL(url);
                for (int hop = 0; hop < 5; hop++) { // follow GitHub's redirects
                    c = (HttpURLConnection) u.openConnection();
                    c.setInstanceFollowRedirects(false);
                    c.setConnectTimeout(15000); c.setReadTimeout(30000);
                    int code = c.getResponseCode();
                    if (code >= 300 && code < 400) { u = new URL(u, c.getHeaderField("Location")); c.disconnect(); continue; }
                    if (code != 200) throw new RuntimeException("HTTP " + code);
                    break;
                }
                long total = c.getContentLengthLong(), loaded = 0, last = 0;
                try (InputStream in = c.getInputStream(); OutputStream out = new FileOutputStream(f)) {
                    byte[] b = new byte[65536];
                    int n;
                    while ((n = in.read(b)) > 0) {
                        out.write(b, 0, n);
                        loaded += n;
                        long now = System.currentTimeMillis();
                        if (now - last > 150) { last = now; notifyListeners("downloadProgress", new JSObject().put("loaded", loaded).put("total", total)); }
                    }
                }
                notifyListeners("downloadProgress", new JSObject().put("loaded", loaded).put("total", total));
                call.resolve(new JSObject().put("path", f.getAbsolutePath()).put("size", loaded));
            } catch (Exception e) {
                call.reject("Download failed: " + e.getMessage());
            } finally { if (c != null) c.disconnect(); }
        });
    }
    /** Opens the Android installer. If "install unknown apps" is not allowed yet, opens that setting instead. */
    @PluginMethod
    public void installApk(PluginCall call) {
        Context c = getContext();
        if (Build.VERSION.SDK_INT >= 26 && !c.getPackageManager().canRequestPackageInstalls()) {
            Intent s = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + c.getPackageName()));
            s.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            c.startActivity(s);
            call.resolve(new JSObject().put("needsPermission", true));
            return;
        }
        File f = new File(call.getString("path"));
        Uri uri = FileProvider.getUriForFile(c, c.getPackageName() + ".fileprovider", f);
        Intent i = new Intent(Intent.ACTION_VIEW);
        i.setDataAndType(uri, "application/vnd.android.package-archive");
        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        c.startActivity(i);
        call.resolve(new JSObject().put("started", true));
    }

    private static void copy(InputStream in, OutputStream out) throws java.io.IOException {
        byte[] b = new byte[65536];
        int n;
        while ((n = in.read(b)) > 0) out.write(b, 0, n);
    }
}
