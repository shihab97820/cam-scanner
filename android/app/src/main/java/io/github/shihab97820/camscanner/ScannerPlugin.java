package io.github.shihab97820.camscanner;

import android.app.Activity;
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

import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.IntentSenderRequest;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import androidx.credentials.Credential;
import androidx.credentials.CredentialManager;
import androidx.credentials.CredentialManagerCallback;
import androidx.credentials.CustomCredential;
import androidx.credentials.GetCredentialRequest;
import androidx.credentials.GetCredentialResponse;
import androidx.credentials.exceptions.GetCredentialException;
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption;
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.mlkit.vision.documentscanner.GmsDocumentScanner;
import com.google.mlkit.vision.documentscanner.GmsDocumentScannerOptions;
import com.google.mlkit.vision.documentscanner.GmsDocumentScanning;
import com.google.mlkit.vision.documentscanner.GmsDocumentScanningResult;

import org.json.JSONArray;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Native side of Cam Scanner: ML Kit document scanner, files, sharing, clipboard and APK updates. */
@CapacitorPlugin(name = "Scanner")
public class ScannerPlugin extends Plugin {
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final ExecutorService net = Executors.newSingleThreadExecutor();
    private final List<String> shared = new ArrayList<>();
    private ActivityResultLauncher<IntentSenderRequest> scanLauncher;
    private PluginCall scanCall;

    @Override
    public void load() {
        scanLauncher = getActivity().registerForActivityResult(new ActivityResultContracts.StartIntentSenderForResult(), res -> {
            PluginCall call = scanCall;
            scanCall = null;
            if (call == null) return;
            if (res.getResultCode() != Activity.RESULT_OK || res.getData() == null) { call.resolve(new JSObject().put("pages", new JSArray())); return; }
            GmsDocumentScanningResult r = GmsDocumentScanningResult.fromActivityResultIntent(res.getData());
            worker.execute(() -> {
                try {
                    JSArray pages = new JSArray();
                    if (r != null && r.getPages() != null) for (GmsDocumentScanningResult.Page p : r.getPages()) pages.put(readB64(p.getImageUri()));
                    JSObject out = new JSObject().put("pages", pages);
                    if (r != null && r.getPdf() != null) out.put("pdfPages", r.getPdf().getPageCount());
                    call.resolve(out);
                } catch (Exception e) { call.reject("Could not read the scan: " + e.getMessage()); }
            });
        });
        handleShare(getActivity().getIntent());
    }

    /* ---------- Google sign-in (for Saved Text sync). in: clientId (web client id). out: idToken, email ---------- */
    @PluginMethod
    public void googleSignIn(PluginCall call) {
        String cid = call.getString("clientId", "");
        if (cid == null || cid.isEmpty()) { call.reject("Google sign-in is not set up"); return; }
        GetSignInWithGoogleOption opt = new GetSignInWithGoogleOption.Builder(cid).build();
        GetCredentialRequest req = new GetCredentialRequest.Builder().addCredentialOption(opt).build();
        CredentialManager cm = CredentialManager.create(getContext());
        cm.getCredentialAsync(getActivity(), req, null, ContextCompat.getMainExecutor(getContext()),
            new CredentialManagerCallback<GetCredentialResponse, GetCredentialException>() {
                @Override public void onResult(GetCredentialResponse r) {
                    Credential c = r.getCredential();
                    if (c instanceof CustomCredential && GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL.equals(c.getType())) {
                        try {
                            GoogleIdTokenCredential g = GoogleIdTokenCredential.createFrom(c.getData());
                            call.resolve(new JSObject().put("idToken", g.getIdToken()).put("email", g.getId()));
                        } catch (Exception e) { call.reject("Sign-in failed: " + e.getMessage()); }
                    } else call.reject("Sign-in failed: unexpected answer");
                }
                @Override public void onError(GetCredentialException e) { call.reject("Sign-in cancelled or failed: " + e.getMessage()); }
            });
    }

    /* ---------- ML Kit document scanner ---------- */
    /** in: pageLimit (1..50), gallery (bool). out: pages = [base64 JPEG, ...] */
    @PluginMethod
    public void scan(PluginCall call) {
        int limit = Math.max(1, Math.min(50, call.getInt("pageLimit", 50)));
        GmsDocumentScannerOptions opts = new GmsDocumentScannerOptions.Builder()
                .setScannerMode(GmsDocumentScannerOptions.SCANNER_MODE_FULL)
                .setGalleryImportAllowed(call.getBoolean("gallery", true))
                .setPageLimit(limit)
                .setResultFormats(GmsDocumentScannerOptions.RESULT_FORMAT_JPEG, GmsDocumentScannerOptions.RESULT_FORMAT_PDF)
                .build();
        GmsDocumentScanner scanner = GmsDocumentScanning.getClient(opts);
        scanner.getStartScanIntent(getActivity())
                .addOnSuccessListener(sender -> {
                    scanCall = call;
                    scanLauncher.launch(new IntentSenderRequest.Builder(sender).build());
                })
                .addOnFailureListener(e -> call.reject("The scanner could not start: " + e.getMessage()));
    }

    private String readB64(Uri u) throws Exception {
        try (InputStream in = getContext().getContentResolver().openInputStream(u)) {
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            copy(in, bo);
            return Base64.encodeToString(bo.toByteArray(), Base64.NO_WRAP);
        }
    }

    /* ---------- photos shared from other apps ---------- */
    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        if (handleShare(intent)) notifyListeners("shared", new JSObject().put("count", shared.size()), true);
    }
    private boolean handleShare(Intent intent) {
        if (intent == null) return false;
        String a = intent.getAction();
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(a)) { Uri u = intent.getParcelableExtra(Intent.EXTRA_STREAM); if (u != null) uris.add(u); }
        else if (Intent.ACTION_SEND_MULTIPLE.equals(a)) { ArrayList<Uri> l = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM); if (l != null) uris.addAll(l); }
        if (uris.isEmpty()) return false;
        for (Uri u : uris) { try { shared.add(readB64(u)); } catch (Exception ignored) { } }
        intent.setAction(null);
        return true;
    }
    /** out: images = [base64, ...] (and clears them) */
    @PluginMethod
    public void getShared(PluginCall call) {
        JSArray arr = new JSArray();
        for (String p : shared) arr.put(p);
        shared.clear();
        call.resolve(new JSObject().put("images", arr));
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
