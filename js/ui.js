/* Navigation (phone Back button), toast, dialogs, small helpers. */
export const $ = (s, r = document) => r.querySelector(s);
export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
export const icon = (name, cls = 'ic') => `<svg class="${cls}"><use href="#i-${name}"/></svg>`;
export const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function fmtSize(bytes) {
  if (bytes == null) return '-';
  if (bytes < 1024 * 1024) return Math.max(1, Math.round(bytes / 1024)) + ' KB';
  return (bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 2 : 1) + ' MB';
}
export function fmtDate(t) {
  const d = new Date(t);
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) + ' ' +
    d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

/* ---------- toast ---------- */
let toastTimer;
export function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

/* ---------- Back button ----------
 * Every inner screen / open panel pushes one history entry.
 * Phone Back (or our own back icons, which call Nav.back()) pops exactly one level.
 * On the Home screen, Back must be pressed twice within 2 s to exit.
 */
export const Nav = {
  stack: [],
  lastHomeBack: 0,
  init() {
    const st = history.state;
    if (st && typeof st.n === 'number') {
      // page was reloaded (e.g. after an update): reuse the existing entries, add none
      if (st.n > 0) history.go(-st.n);
      else if (st.n < 0) history.pushState({ n: 0 }, '');
    } else {
      history.replaceState({ n: -1 }, '');
      history.pushState({ n: 0 }, '');
    }
    window.addEventListener('popstate', (e) => {
      const d = e.state && typeof e.state.n === 'number' ? e.state.n : -1;
      // take the closed levels off first, so a handler may safely open a new level
      const closed = this.stack.splice(Math.max(0, d));
      for (let i = closed.length - 1; i >= 0; i--) { try { closed[i].onPop(); } catch (err) { console.error(err); } }
      if (d >= 0) { this.runAfter(); return; }
      // we went below the Home guard entry
      if (closed.length) { this.restoreGuard(); return; }
      // First Back on Home: warn, and leave no history for 2 s, so a second Back
      // is handled by Android itself and closes the app (a script cannot close it).
      toast('Press back again to exit', 2000);
      clearTimeout(this.exitTimer);
      this.exitTimer = setTimeout(() => this.restoreGuard(), 2000);
    });
  },
  exitTimer: 0,
  restoreGuard() {
    clearTimeout(this.exitTimer); this.exitTimer = 0;
    if (!history.state || history.state.n !== 0) history.pushState({ n: 0 }, '');
  },
  push(name, onPop) {
    if (this.exitTimer || !history.state || history.state.n < 0) this.restoreGuard();
    this.stack.push({ name, onPop });
    history.pushState({ n: this.stack.length }, '');
  },
  after: null,
  /* go back n levels; optional callback runs once the screens have closed */
  back(n = 1, after) {
    if (after) this.after = after;
    if (n === 1) history.back(); else history.go(-n);
  },
  runAfter() { if (this.after) { const f = this.after; this.after = null; setTimeout(f, 0); } },
  top() { return this.stack.length ? this.stack[this.stack.length - 1].name : 'home'; },
  /* swap what the current level does on Back, without touching history */
  replaceTop(name, onPop) {
    if (this.stack.length) this.stack[this.stack.length - 1] = { name, onPop };
    else this.push(name, onPop);
  }
};

/* ---------- screens ---------- */
export function showScreen(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.toggle('active', s.id === id));
}

/* ---------- bottom sheet / dialogs ---------- */
let sheetResolve = null, sheetValue = null;
function openSheet(html, center) {
  const wrap = $('#sheetWrap'), sh = $('#sheet');
  sh.innerHTML = html;
  wrap.classList.toggle('center', !!center);
  wrap.classList.remove('hidden');
  sheetValue = null;
  return new Promise(resolve => {
    sheetResolve = resolve;
    Nav.push('sheet', () => {
      wrap.classList.add('hidden'); sh.innerHTML = '';
      const r = sheetResolve, v = sheetValue; sheetResolve = null; sheetValue = null;
      if (r) setTimeout(() => r(v), 0);
    });
  });
}
function finishSheet(value) {
  if (!sheetResolve) return;
  sheetValue = value;
  Nav.back();
}
$('#sheetWrap') && $('#sheetWrap').addEventListener('click', e => { if (e.target.id === 'sheetWrap') finishSheet(null); });

export function confirmDlg(title, msg, okLabel = 'OK', danger = false) {
  const p = openSheet(`<h3>${esc(title)}</h3>${msg ? `<p>${esc(msg)}</p>` : ''}
    <div class="row"><button class="btn sec" data-v="0">Cancel</button><button class="btn ${danger ? 'dng' : 'pri'}" data-v="1">${esc(okLabel)}</button></div>`, true);
  $('#sheet').querySelectorAll('button[data-v]').forEach(b => b.onclick = () => finishSheet(b.dataset.v === '1'));
  return p.then(v => !!v);
}
export function promptDlg(title, value = '', placeholder = '', okLabel = 'Save', extra) {
  const p = openSheet(`<h3>${esc(title)}</h3>
    <input type="text" id="dlgInput" value="${esc(value)}" placeholder="${esc(placeholder)}" maxlength="80" autocomplete="off">
    <div class="row">${extra ? `<button class="btn sec" data-v="extra" style="margin-right:auto;color:var(--danger)">${esc(extra)}</button>` : ''}
    <button class="btn sec" data-v="cancel">Cancel</button><button class="btn pri" data-v="ok">${esc(okLabel)}</button></div>`, true);
  const inp = $('#dlgInput');
  setTimeout(() => { inp.focus(); inp.select(); }, 80);
  const ok = () => { const v = inp.value.trim(); if (!v) { inp.focus(); toast('Please type a name'); return; } finishSheet({ value: v }); };
  inp.addEventListener('keydown', e => { if (e.key === 'Enter') ok(); });
  $('#sheet').querySelectorAll('button[data-v]').forEach(b => b.onclick = () => {
    if (b.dataset.v === 'ok') ok(); else finishSheet(b.dataset.v === 'extra' ? { extra: true } : null);
  });
  return p;
}
export function menuDlg(items) {
  const p = openSheet(items.map((it, i) => `<button class="menu-item" data-i="${i}">${icon(it.icon)}<span>${esc(it.label)}</span></button>`).join(''));
  $('#sheet').querySelectorAll('.menu-item').forEach(b => b.onclick = () => finishSheet(items[+b.dataset.i].value ?? +b.dataset.i));
  return p;
}
export function infoDlg(title, html) {
  const p = openSheet(`<h3>${esc(title)}</h3>${html}<div class="row"><button class="btn pri" data-v="1">OK</button></div>`, true);
  $('#sheet').querySelector('button[data-v]').onclick = () => finishSheet(true);
  return p;
}
export function openCustomSheet(html) { const closed = openSheet(html, true); const sh = $("#sheet"); sh.closed = closed; return sh; }
export function isSheetOpen() { return !!sheetResolve; }
