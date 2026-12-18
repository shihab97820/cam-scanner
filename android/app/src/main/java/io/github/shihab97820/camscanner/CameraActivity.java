package io.github.shihab97820.camscanner;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.camera.core.Camera;
import androidx.camera.core.CameraSelector;
import androidx.camera.core.FocusMeteringAction;
import androidx.camera.core.ImageCapture;
import androidx.camera.core.ImageCaptureException;
import androidx.camera.core.MeteringPoint;
import androidx.camera.core.Preview;
import androidx.camera.core.resolutionselector.AspectRatioStrategy;
import androidx.camera.core.resolutionselector.ResolutionSelector;
import androidx.camera.core.resolutionselector.ResolutionStrategy;
import androidx.camera.lifecycle.ProcessCameraProvider;
import androidx.camera.view.PreviewView;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.google.common.util.concurrent.ListenableFuture;

import java.io.File;
import java.util.ArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Full-resolution document camera (CameraX). Manual shutter only, flash, tap to focus.
 * extras: "multi" (keep shooting until Done), "hint" (short text at the top).
 * result: "paths" = ArrayList of JPEG files in the cache folder.
 */
public class CameraActivity extends AppCompatActivity {
    private static final int REQ_CAMERA = 41;
    private PreviewView previewView;
    private ImageCapture imageCapture;
    private Camera camera;
    private final ArrayList<String> paths = new ArrayList<>();
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private boolean multi, busy;
    private int flashMode = ImageCapture.FLASH_MODE_OFF;
    private TextView flashBtn, countBadge, hintView;
    private ImageView thumb;
    private View flashFx;

    private int dp(float v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        multi = getIntent().getBooleanExtra("multi", false);
        String hint = getIntent().getStringExtra("hint");
        getWindow().setStatusBarColor(Color.BLACK);
        getWindow().setNavigationBarColor(Color.BLACK);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        previewView = new PreviewView(this);
        previewView.setScaleType(PreviewView.ScaleType.FIT_CENTER);
        root.addView(previewView, new FrameLayout.LayoutParams(-1, -1));
        flashFx = new View(this);
        flashFx.setBackgroundColor(Color.WHITE);
        flashFx.setAlpha(0f);
        root.addView(flashFx, new FrameLayout.LayoutParams(-1, -1));

        // top bar: close + flash
        LinearLayout top = new LinearLayout(this);
        top.setGravity(Gravity.CENTER_VERTICAL);
        top.setPadding(dp(8), dp(28), dp(8), dp(8));
        top.setBackgroundColor(0x66000000);
        TextView close = label("✕", 24);
        close.setOnClickListener(v -> finishWithResult());
        top.addView(close, new LinearLayout.LayoutParams(dp(52), dp(52)));
        View spacer = new View(this);
        top.addView(spacer, new LinearLayout.LayoutParams(0, 1, 1));
        flashBtn = label("⚡ Off", 15);
        flashBtn.setOnClickListener(v -> cycleFlash());
        top.addView(flashBtn, new LinearLayout.LayoutParams(-2, dp(52)));
        root.addView(top, new FrameLayout.LayoutParams(-1, -2, Gravity.TOP));

        hintView = label(hint != null ? hint : "Tap the button to scan", 14);
        hintView.setBackground(round(0x88000000, dp(16)));
        hintView.setPadding(dp(14), dp(6), dp(14), dp(6));
        FrameLayout.LayoutParams hp = new FrameLayout.LayoutParams(-2, -2, Gravity.TOP | Gravity.CENTER_HORIZONTAL);
        hp.topMargin = dp(100);
        root.addView(hintView, hp);

        // bottom bar: last shot + count, shutter, done
        LinearLayout bottom = new LinearLayout(this);
        bottom.setGravity(Gravity.CENTER_VERTICAL);
        bottom.setPadding(dp(20), dp(14), dp(20), dp(26));
        bottom.setBackgroundColor(0x99000000);
        FrameLayout thumbBox = new FrameLayout(this);
        thumb = new ImageView(this);
        thumb.setScaleType(ImageView.ScaleType.CENTER_CROP);
        thumb.setBackground(round(0xFF222222, dp(8)));
        thumb.setClipToOutline(true);
        thumbBox.addView(thumb, new FrameLayout.LayoutParams(dp(52), dp(52), Gravity.CENTER));
        countBadge = label("", 12);
        countBadge.setBackground(round(0xFFD32F2F, dp(10)));
        countBadge.setVisibility(View.GONE);
        thumbBox.addView(countBadge, new FrameLayout.LayoutParams(dp(22), dp(22), Gravity.TOP | Gravity.END));
        thumbBox.setOnClickListener(v -> { if (!paths.isEmpty()) finishWithResult(); });
        bottom.addView(thumbBox, new LinearLayout.LayoutParams(dp(64), dp(64)));
        bottom.addView(new View(this), new LinearLayout.LayoutParams(0, 1, 1));
        View shutter = new View(this);
        GradientDrawable sd = new GradientDrawable();
        sd.setShape(GradientDrawable.OVAL);
        sd.setColor(Color.WHITE);
        sd.setStroke(dp(6), 0xFFD32F2F);
        shutter.setBackground(sd);
        shutter.setOnClickListener(v -> takePhoto(v));
        bottom.addView(shutter, new LinearLayout.LayoutParams(dp(78), dp(78)));
        bottom.addView(new View(this), new LinearLayout.LayoutParams(0, 1, 1));
        TextView done = label(multi ? "✓\nDone" : "", 13);
        done.setOnClickListener(v -> finishWithResult());
        bottom.addView(done, new LinearLayout.LayoutParams(dp(64), dp(64)));
        root.addView(bottom, new FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM));

        setContentView(root);
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) startCamera();
        else ActivityCompat.requestPermissions(this, new String[]{Manifest.permission.CAMERA}, REQ_CAMERA);
    }

    private TextView label(String t, int sp) {
        TextView v = new TextView(this);
        v.setText(t);
        v.setTextColor(Color.WHITE);
        v.setTextSize(sp);
        v.setGravity(Gravity.CENTER);
        return v;
    }
    private GradientDrawable round(int color, int r) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(r);
        return d;
    }

    @Override
    public void onRequestPermissionsResult(int code, @NonNull String[] p, @NonNull int[] res) {
        super.onRequestPermissionsResult(code, p, res);
        if (code == REQ_CAMERA && res.length > 0 && res[0] == PackageManager.PERMISSION_GRANTED) startCamera();
        else {
            Toast.makeText(this, "Camera permission is needed to scan. Allow it in Settings › Apps › Cam Scanner.", Toast.LENGTH_LONG).show();
            setResult(RESULT_CANCELED, new Intent().putExtra("error", "permission"));
            finish();
        }
    }

    @SuppressLint("ClickableViewAccessibility")
    private void startCamera() {
        ListenableFuture<ProcessCameraProvider> f = ProcessCameraProvider.getInstance(this);
        f.addListener(() -> {
            try {
                ProcessCameraProvider provider = f.get();
                ResolutionSelector rs = new ResolutionSelector.Builder()
                        .setAspectRatioStrategy(AspectRatioStrategy.RATIO_4_3_FALLBACK_AUTO_STRATEGY)
                        .setResolutionStrategy(ResolutionStrategy.HIGHEST_AVAILABLE_STRATEGY)
                        .build();
                Preview preview = new Preview.Builder()
                        .setResolutionSelector(new ResolutionSelector.Builder()
                                .setAspectRatioStrategy(AspectRatioStrategy.RATIO_4_3_FALLBACK_AUTO_STRATEGY).build())
                        .build();
                preview.setSurfaceProvider(previewView.getSurfaceProvider());
                imageCapture = new ImageCapture.Builder()
                        .setCaptureMode(ImageCapture.CAPTURE_MODE_MAXIMIZE_QUALITY)
                        .setResolutionSelector(rs)
                        .setFlashMode(flashMode)
                        .setJpegQuality(95)
                        .build();
                provider.unbindAll();
                camera = provider.bindToLifecycle(this, CameraSelector.DEFAULT_BACK_CAMERA, preview, imageCapture);
                previewView.setOnTouchListener((v, e) -> {
                    if (e.getAction() == MotionEvent.ACTION_UP && camera != null) {
                        MeteringPoint pt = previewView.getMeteringPointFactory().createPoint(e.getX(), e.getY());
                        camera.getCameraControl().startFocusAndMetering(new FocusMeteringAction.Builder(pt).build());
                    }
                    return true;
                });
            } catch (Exception ex) {
                Toast.makeText(this, "The camera could not start: " + ex.getMessage(), Toast.LENGTH_LONG).show();
                setResult(RESULT_CANCELED, new Intent().putExtra("error", "camera"));
                finish();
            }
        }, ContextCompat.getMainExecutor(this));
    }

    private void cycleFlash() {
        flashMode = flashMode == ImageCapture.FLASH_MODE_OFF ? ImageCapture.FLASH_MODE_AUTO
                : flashMode == ImageCapture.FLASH_MODE_AUTO ? ImageCapture.FLASH_MODE_ON : ImageCapture.FLASH_MODE_OFF;
        flashBtn.setText(flashMode == ImageCapture.FLASH_MODE_OFF ? "⚡ Off" : flashMode == ImageCapture.FLASH_MODE_AUTO ? "⚡ Auto" : "⚡ On");
        if (imageCapture != null) imageCapture.setFlashMode(flashMode);
    }

    private void takePhoto(View v) {
        if (imageCapture == null || busy) return;
        busy = true;
        v.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
        flashFx.setAlpha(0.7f);
        flashFx.animate().alpha(0f).setDuration(250).start();
        File dir = new File(getCacheDir(), "shots");
        dir.mkdirs();
        File file = new File(dir, "shot-" + System.currentTimeMillis() + ".jpg");
        ImageCapture.OutputFileOptions opts = new ImageCapture.OutputFileOptions.Builder(file).build();
        imageCapture.takePicture(opts, io, new ImageCapture.OnImageSavedCallback() {
            @Override public void onImageSaved(@NonNull ImageCapture.OutputFileResults r) {
                runOnUiThread(() -> {
                    busy = false;
                    paths.add(file.getAbsolutePath());
                    if (!multi) { finishWithResult(); return; }
                    countBadge.setText(String.valueOf(paths.size()));
                    countBadge.setVisibility(View.VISIBLE);
                    hintView.setText("Page " + paths.size() + " captured");
                    io.execute(() -> {
                        BitmapFactory.Options o = new BitmapFactory.Options();
                        o.inSampleSize = 16;
                        Bitmap bm = BitmapFactory.decodeFile(file.getAbsolutePath(), o);
                        runOnUiThread(() -> thumb.setImageBitmap(bm));
                    });
                });
            }
            @Override public void onError(@NonNull ImageCaptureException e) {
                runOnUiThread(() -> {
                    busy = false;
                    Toast.makeText(CameraActivity.this, "Capture failed: " + e.getMessage(), Toast.LENGTH_SHORT).show();
                });
            }
        });
    }

    private void finishWithResult() {
        Intent data = new Intent();
        data.putStringArrayListExtra("paths", paths);
        setResult(paths.isEmpty() ? RESULT_CANCELED : RESULT_OK, data);
        finish();
    }

    @Override
    public void onBackPressed() { finishWithResult(); }

    @Override
    protected void onDestroy() { super.onDestroy(); io.shutdown(); }
}
