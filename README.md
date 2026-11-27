# Cam Scanner

Personal offline document scanner (PWA). Live app: **https://shihab97820.github.io/cam-scanner/**

- Works 100% offline after the first open. OpenCV.js (edge detection, perspective, enhancement) and Tesseract.js (Bangla + English OCR) are bundled in `lib/`. No server, no CDN; images never leave the phone.
- Every push to `main` publishes the site to GitHub Pages and builds a signed APK (GitHub Actions → *Deploy app and build APK* → Artifacts).
- The service worker is stamped with the commit id on every deploy and loads app files network-first, so the installed app always picks up the newest version (no stale cache).

## বাংলায় সংক্ষেপে

### ফোনে টেস্ট করবেন যেভাবে (ব্রাউজারে)
1. ফোনে Chrome খুলে যান: `https://shihab97820.github.io/cam-scanner/`
2. একবার পুরো লোড হতে দিন (প্রথমবার ~২০ MB ডাউনলোড হয়: OpenCV + বাংলা/ইংরেজি OCR)। এরপর ইন্টারনেট ছাড়াই চলবে।
3. সবুজ ক্যামেরা বাটন → কাগজের দিকে ধরুন → সবুজ ফ্রেম দেখা যাবে → ১ সেকেন্ড স্থির রাখলে নিজে থেকেই ছবি উঠবে।
4. পরীক্ষা করুন: কালো টেবিল, সাদা টেবিল, ভাঁজ করা কাগজ, কম আলো।

### APK ইন্সটল (GitHub Actions থেকে — সবচেয়ে সহজ)
1. যান: https://github.com/shihab97820/cam-scanner/actions
2. সবচেয়ে উপরের সবুজ ✓ রান-এ ক্লিক করুন → নিচে **Artifacts** → `CamScanner-APK-1.0.x` ডাউনলোড করুন (zip)।
3. zip খুলে `.apk` ফাইল ফোনে নিন → ইন্সটল করুন ("Unknown apps" অনুমতি চাইলে দিন)।
4. পরে কোড আপডেট হলে অ্যাপ নিজে থেকেই নতুন ভার্সন পাবে — নতুন APK লাগবে না। (শুধু manifest/আইকন বদলালে নতুন APK লাগে।)

### PWABuilder দিয়ে APK (বিকল্প)
1. https://www.pwabuilder.com খুলুন → লিংক দিন `https://shihab97820.github.io/cam-scanner/` → **Start**।
2. **Package for stores** → **Android** → **Generate Package**।
3. Options-এ: Package ID `io.github.shihab97820.camscanner` দিন। **Signing key → Use mine** বেছে `D:\Camscanner-signing\android.keystore` দিন, alias `android`, পাসওয়ার্ড `D:\Camscanner-signing\KEYSTORE-PASSWORD.txt` থেকে।
   (একই key দিলে অ্যাপ ফুল-স্ক্রিন খুলবে, উপরে ব্রাউজারের ঠিকানা-বার আসবে না।)
4. ডাউনলোড হওয়া zip থেকে `.apk` ফোনে ইন্সটল করুন।

### জরুরি: সাইনিং কী ব্যাকআপ রাখুন
`D:\Camscanner-signing\` ফোল্ডারটি (keystore + পাসওয়ার্ড) Google Drive/পেনড্রাইভে কপি করে রাখুন। এটা হারালে একই অ্যাপের আপডেট APK আর বানানো যাবে না। এটা GitHub-এ পাবলিক নেই; শুধু এনক্রিপ্টেড Secret হিসেবে আছে।

## Features
- **Scan**: rear camera at max resolution, full-res still (`ImageCapture.takePhoto`), live green outline, auto-capture when steady ~1 s (toggle), flash/torch, manual shutter.
- **Auto crop + perspective correction**, corner refinement to sub-pixel edges; **manual corners** with magnifier loupe and edge-snap.
- **Filters**: Original, Magic (shadow removal, white paper, darker text, photos kept), Gray, B&W (adaptive threshold).
- **Modes**: Single, Batch, ID card (front + back on one A4 at real size), Book (split an open book into 2 pages), Import from gallery, Share target (share photos from Gallery into the app).
- **Pages**: thumbnails, long-press drag to reorder, rotate, delete (asks first), add a page or place an image on top, info (i) with file sizes.
- **Edit**: Crop, Rotate, Filter, Adjust (brightness/contrast), Text (Bangla/English, colour, size, drag), Date, Sign (draw or import a photo with background removed; saved for reuse), Erase, Draw, Marker, Undo/Redo.
- **Save**: PDF (A4/Letter/Original, size limit 2 MB…200 KB, quality slider, before/after size), JPG images, Text (.txt via offline OCR), Copy text, Rename, Share.
- **Back button**: each Back closes one panel/screen; on Home press Back twice to exit.

## Project layout
| Path | What |
|---|---|
| `index.html`, `css/app.css` | UI |
| `js/app.js` | screens and flows |
| `js/scan-core.js` | OpenCV detection / warp / enhancement (also used by tests) |
| `js/worker.js` | Web Worker that runs OpenCV off the main thread |
| `js/camera.js`, `js/crop.js`, `js/editor.js`, `js/compose.js`, `js/export.js` | camera, corner editor, edit tools, edit rendering, PDF/OCR/share |
| `sw.js`, `manifest.webmanifest` | offline cache, install, share target |
| `android/twa-manifest.json` | APK settings (Bubblewrap, same engine PWABuilder uses) |
| `tools/` | dev-only: detection benchmark, screenshot walkthroughs |
| `previews/` | screenshots of every screen + before/after sample |

## Dev
```
cd tools && npm install
node tools/serve.js 8080              # local server
node tools/test-detect.js             # edge detection benchmark (synthetic hard cases)
node tools/make-fixture.js            # fake camera video for screenshots
node tools/screenshots.js             # walkthrough 1 -> previews/
node tools/screenshots2.js            # walkthrough 2 -> previews/
node tools/test-ocr.js                # Bangla + English OCR check
```
