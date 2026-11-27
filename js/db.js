/* IndexedDB storage. Everything stays on the phone.
 * docs:  { id, name, created, updated, pages: [pageId, ...] }
 * pages: { id, docId, src: Blob (original photo), quad, filter, rot, out: Blob, thumb: Blob, w, h }
 */
const DB_NAME = 'camscanner', VERSION = 2;
let dbp = null;

function open() {
  if (!dbp) {
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open(DB_NAME, VERSION);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('docs')) d.createObjectStore('docs', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('pages')) d.createObjectStore('pages', { keyPath: 'id' }).createIndex('docId', 'docId');
        if (!d.objectStoreNames.contains('signs')) d.createObjectStore('signs', { keyPath: 'id' });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  }
  return dbp;
}
function req(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
async function store(name, mode) { return (await open()).transaction(name, mode).objectStore(name); }

export const DB = {
  async allDocs() {
    const docs = await req((await store('docs', 'readonly')).getAll());
    return docs.sort((a, b) => b.updated - a.updated);
  },
  async getDoc(id) { return req((await store('docs', 'readonly')).get(id)); },
  async putDoc(doc) { doc.updated = Date.now(); return req((await store('docs', 'readwrite')).put(doc)); },
  async getPage(id) { return req((await store('pages', 'readonly')).get(id)); },
  async putPage(p) { return req((await store('pages', 'readwrite')).put(p)); },
  async deletePage(id) { return req((await store('pages', 'readwrite')).delete(id)); },
  async allSigns() { const l = await req((await store('signs', 'readonly')).getAll()); return l.sort((a, b) => b.created - a.created); },
  async putSign(s) { return req((await store('signs', 'readwrite')).put(s)); },
  async deleteSign(id) { return req((await store('signs', 'readwrite')).delete(id)); },
  async deleteDoc(doc) {
    const d = await open();
    const tx = d.transaction(['docs', 'pages'], 'readwrite');
    tx.objectStore('docs').delete(doc.id);
    const ps = tx.objectStore('pages');
    const keys = await req(ps.index('docId').getAllKeys(doc.id));
    keys.forEach(k => ps.delete(k));
    return new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  }
};
