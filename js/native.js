/* Bridge to the Android app (Capacitor). In a normal browser everything falls back to web APIs. */
const Cap = window.Capacitor;
export const isNative = !!(Cap && Cap.isNativePlatform && Cap.isNativePlatform());
export const Scanner = isNative ? Cap.Plugins.Scanner : null;
export const AppPlugin = isNative ? Cap.Plugins.App : null;

export function b64toBlob(b64, type = 'image/jpeg') {
  const bin = atob(b64), n = bin.length, u = new Uint8Array(n);
  for (let i = 0; i < n; i++) u[i] = bin.charCodeAt(i);
  return new Blob([u], { type });
}
export function blobToB64(blob) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(String(fr.result).split(',')[1]);
    fr.onerror = () => rej(fr.error);
    fr.readAsDataURL(blob);
  });
}

/* Save a file: Android -> Pictures/Cam Scanner (images) or Download/Cam Scanner; browser -> download. */
export async function saveBlob(blob, name) {
  if (isNative) {
    const r = await Scanner.saveFile({ data: await blobToB64(blob), name, mime: blob.type || 'application/octet-stream' });
    return r.folder;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 60000);
  return 'Downloads';
}

/* files: [{blob, name}] */
export async function shareBlobs(files, title) {
  if (isNative) {
    const list = [];
    for (const f of files) list.push({ name: f.name, mime: f.blob.type || 'application/octet-stream', data: await blobToB64(f.blob) });
    await Scanner.shareFiles({ files: list, title });
    return true;
  }
  const fs = files.map(f => new File([f.blob], f.name, { type: f.blob.type }));
  if (!(navigator.canShare && navigator.canShare({ files: fs }))) throw new Error('Sharing files is not supported here');
  try { await navigator.share({ files: fs, title }); return true; } catch (e) { if (e.name === 'AbortError') return false; throw e; }
}

/* Copy text; html (optional) makes Word paste it formatted. */
export async function copyText(text, html) {
  if (isNative) { await Scanner.copy({ text, html }); return; }
  try {
    if (html && window.ClipboardItem) {
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([text], { type: 'text/plain' })
      })]);
      return;
    }
    await navigator.clipboard.writeText(text);
  } catch (e) {
    // old fallback: select a hidden element and copy
    const el = document.createElement(html ? 'div' : 'textarea');
    if (html) { el.contentEditable = 'true'; el.innerHTML = html; } else el.value = text;
    el.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(el);
    if (html) { const r = document.createRange(); r.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(r); } else el.select();
    document.execCommand('copy');
    el.remove();
  }
}
export async function shareText(text) {
  if (isNative) return Scanner.shareText({ text });
  if (navigator.share) return navigator.share({ text });
  throw new Error('Sharing is not supported here');
}
