/* Check for a newer APK (GitHub Release) and download it with a progress bar.
 * The installed APK tells us its version through its start URL (?apk=<versionCode>, set by the build).
 * The APK file itself is downloaded from this site's own copy in /apk/ (same address as the app),
 * because GitHub's download links do not allow a web page to read them.
 */
const REPO = 'shihab97820/cam-scanner';
const PKG = 'io.github.shihab97820.camscanner';
export const RELEASE_PAGE = `https://github.com/${REPO}/releases/latest`;
export const DIRECT_APK = `https://github.com/${REPO}/releases/latest/download/CamScanner.apk`;

const ls = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }
};

/* Call once at start-up, before anything rewrites the URL. */
export function readLaunchVersion() {
  const m = location.search.match(/[?&]apk=(\d+)/);
  if (m) {
    ls.set('apkVersion', m[1]);
    const clean = location.search.replace(/([?&])apk=\d+&?/, '$1').replace(/[?&]$/, '');
    history.replaceState(history.state, '', location.pathname + clean + location.hash);
  }
}
export function installedVersion() { const v = +ls.get('apkVersion'); return v > 0 ? v : 0; }
export function inApp() {
  return installedVersion() > 0 || (document.referrer || '').startsWith('android-app://' + PKG);
}
const codeFromTag = t => { const m = String(t || '').match(/(\d+)\s*$/); return m ? +m[1] : 0; };

/* Latest release: { code, name, notes, page } — from GitHub, falling back to this site's copy. */
export async function latestRelease() {
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { cache: 'no-store', headers: { Accept: 'application/vnd.github+json' } });
    if (r.ok) {
      const j = await r.json();
      return { code: codeFromTag(j.tag_name), name: String(j.tag_name || '').replace(/^v/, ''), notes: j.body || '', page: j.html_url || RELEASE_PAGE };
    }
  } catch (e) { /* try the mirror */ }
  const r2 = await fetch('apk/version.json', { cache: 'no-store' });
  if (!r2.ok) throw new Error('offline');
  const j = await r2.json();
  return { code: j.versionCode, name: j.versionName, notes: j.notes || '', page: RELEASE_PAGE };
}

/* Download the newest APK with progress. onProgress(loaded, total). Returns a File. */
export async function downloadApk(expectCode, onProgress, signal) {
  const meta = await fetch('apk/version.json', { cache: 'no-store', signal }).then(r => r.ok ? r.json() : null).catch(() => null);
  if (!meta || meta.versionCode < expectCode) throw new Error('not-ready');
  const res = await fetch('apk/CamScanner.apk', { cache: 'no-store', signal });
  if (!res.ok || !res.body) throw new Error('not-ready');
  const total = +res.headers.get('content-length') || +meta.size || 0;
  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress(loaded, total);
  }
  return new File(chunks, `CamScanner-${meta.versionName}.apk`, { type: 'application/vnd.android.package-archive' });
}

/* Quiet check once per app start; resolves with the release if it is newer, else null. */
export async function quietCheck() {
  if (!inApp() || !navigator.onLine) return null;
  try {
    const rel = await latestRelease();
    return rel.code > installedVersion() ? rel : null;
  } catch (e) { return null; }
}
