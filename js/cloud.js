/* Saved Text: Google sign-in + Firebase Firestore, live sync between the phone app and the web page (PC).
 * Offline: a save is kept on this device and sent automatically when the internet returns. */
import { firebaseConfig } from './firebase-config.js';
import { isNative, Scanner } from './native.js';

const CDN = 'https://www.gstatic.com/firebasejs/10.14.1/';
const PEND = 'pendingTexts';
let fb = null, user = null, unsub = null, cloudItems = [], ready = null, flushing = false, authKnown = false;
const listeners = new Set();

export const cloudSetUp = () => !!(firebaseConfig && firebaseConfig.apiKey && firebaseConfig.projectId);
function pending() { try { return JSON.parse(localStorage.getItem(PEND) || '[]'); } catch (e) { return []; } }
function setPending(a) { try { localStorage.setItem(PEND, JSON.stringify(a)); } catch (e) { /* ignore */ } }
function emit() {
  const ids = new Set(cloudItems.map(x => x.id));
  const items = [...pending().filter(p => !ids.has(p.id)).map(p => ({ ...p, pending: true })), ...cloudItems].sort((a, b) => b.at - a.at);
  const state = { user: user && { email: user.email, name: user.displayName }, setUp: cloudSetUp(), authKnown };
  listeners.forEach(f => f(items, state));
}

function init() {
  if (ready) return ready;
  ready = (async () => {
    if (!cloudSetUp()) return null;
    const [A, U, F] = await Promise.all([import(CDN + 'firebase-app.js'), import(CDN + 'firebase-auth.js'), import(CDN + 'firebase-firestore.js')]);
    const app = A.initializeApp(firebaseConfig);
    const auth = isNative
      ? U.initializeAuth(app, { persistence: [U.indexedDBLocalPersistence] })
      : U.initializeAuth(app, { persistence: [U.indexedDBLocalPersistence, U.browserLocalPersistence], popupRedirectResolver: U.browserPopupRedirectResolver });
    let db, persistent = true;
    try { db = F.initializeFirestore(app, { localCache: F.persistentLocalCache({ tabManager: F.persistentMultipleTabManager() }) }); }
    catch (e) { db = F.getFirestore(app); persistent = false; }
    fb = { U, F, auth, db, persistent };
    U.onAuthStateChanged(auth, u => { user = u; authKnown = true; watch(); flush(); emit(); });
    return fb;
  })().catch(e => { ready = null; console.warn('cloud', e); return null; });
  return ready;
}
const col = () => fb.F.collection(fb.db, 'users', user.uid, 'texts');
function watch() {
  if (unsub) { unsub(); unsub = null; }
  cloudItems = [];
  if (!user) return;
  unsub = fb.F.onSnapshot(fb.F.query(col(), fb.F.orderBy('at', 'desc')), { includeMetadataChanges: true }, s => {
    cloudItems = s.docs.map(d => ({ id: d.id, text: d.data().text || '', at: d.data().at || 0, pending: d.metadata.hasPendingWrites }));
    emit();
  }, e => console.warn('cloud', e));
}
/* send saves made while signed out or offline */
async function flush() {
  if (!fb || !user || flushing) return;
  flushing = true;
  try {
    for (const p of pending()) {
      const w = fb.F.setDoc(fb.F.doc(col(), p.id), { text: p.text, at: p.at }); // same id: safe to repeat
      if (fb.persistent) w.catch(() => {}); else await w; // with the offline cache the write is already kept safely
      setPending(pending().filter(x => x.id !== p.id));
    }
  } catch (e) { /* try again later */ } finally { flushing = false; emit(); }
}
window.addEventListener('online', () => { init().then(flush); });

/** Save text with date and time. Returns 'cloud' (synced or queued in the cloud cache) or 'local' (kept here until sign-in). */
export async function saveText(text) {
  text = String(text || '').trim();
  if (!text) throw new Error('Nothing to save');
  const item = { id: 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7), text, at: Date.now() };
  setPending([...pending(), item]);
  emit();
  await init();
  if (fb && user) { flush(); return 'cloud'; }
  return 'local';
}
export async function deleteText(item) {
  setPending(pending().filter(p => p.id !== item.id));
  cloudItems = cloudItems.filter(x => x.id !== item.id);
  emit();
  if (fb && user) fb.F.deleteDoc(fb.F.doc(col(), item.id)).catch(() => {});
}
export function onTexts(fn) { listeners.add(fn); emit(); init().then(emit); return () => listeners.delete(fn); }
export async function signIn() {
  const f = await init();
  if (!f) throw new Error('Saved Text sync is not set up yet');
  if (isNative) {
    const r = await Scanner.googleSignIn({ clientId: firebaseConfig.webClientId || '' });
    await f.U.signInWithCredential(f.auth, f.U.GoogleAuthProvider.credential(r.idToken));
  } else await f.U.signInWithPopup(f.auth, new f.U.GoogleAuthProvider());
}
export async function signOut() { if (fb) await fb.U.signOut(fb.auth); }

/* ---------- list UI (used by the app screen and saved.html) ---------- */
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
const when = t => { const d = new Date(t); return `${pad(d.getDate())}-${pad(d.getMonth() + 1)}-${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };

/** opts: copy(text) -> Promise, toast(msg), confirm(msg) -> Promise<bool> */
export function mountSaved(root, opts) {
  let items = [];
  root.onclick = async e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.act === 'signin') { b.disabled = true; try { await signIn(); } catch (err) { opts.toast(err.message); } b.disabled = false; return; }
    if (b.dataset.act === 'signout') { await signOut(); return; }
    const it = items.find(x => x.id === b.closest('[data-id]').dataset.id); if (!it) return;
    if (b.dataset.act === 'copy') { try { await opts.copy(it.text); opts.toast('Copied'); } catch (err) { opts.toast(err.message); } }
    if (b.dataset.act === 'del' && await opts.confirm('Delete this saved text?')) deleteText(it);
  };
  return onTexts((list, st) => {
    items = list;
    let head;
    if (!st.setUp) head = `<div class="sv-acc">Sync is not set up yet. Texts are kept on this device.</div>`;
    else if (st.user) head = `<div class="sv-acc">Signed in as <b>${esc(st.user.email || st.user.name || 'Google')}</b><button class="sv-link" data-act="signout">Sign out</button></div>`;
    else if (st.authKnown) head = `<div class="sv-acc">Sign in to sync with your other devices.<button class="sv-btn pri" data-act="signin">Sign in with Google</button></div>`;
    else head = `<div class="sv-acc">Connecting…</div>`;
    const body = list.length ? list.map(it => `<div class="sv-item" data-id="${esc(it.id)}">
      <div class="sv-meta">${when(it.at)}${it.pending ? ' · <span class="sv-wait">waiting to sync</span>' : ''}</div>
      <div class="sv-text txt-font">${esc(it.text)}</div>
      <div class="sv-acts"><button class="sv-btn pri" data-act="copy">Copy</button><button class="sv-btn" data-act="del">Delete</button></div></div>`).join('')
      : `<div class="sv-empty">No saved text yet. In Extract Text, tap Save.</div>`;
    root.innerHTML = head + body;
  });
}
