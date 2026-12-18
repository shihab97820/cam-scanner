/* Promise wrapper around the image worker (js/worker.js). */
export class ImgWorker {
  constructor(name) {
    this.name = name;
    this.seq = 0;
    this.pending = new Map();
    this.failed = null;
    this.ready = new Promise((res, rej) => { this._res = res; this._rej = rej; });
    this.ready.catch(() => {});
    this.w = new Worker('js/filter-worker.js');
    this.w.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'ready') { this._res(); return; }
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.ok) p.res(m);
      else { const err = new Error(m.error || 'Image processing failed'); err.data = m; p.rej(err); }
    };
    this.w.onerror = (e) => {
      const err = new Error('Image engine failed to load' + (e.message ? ': ' + e.message : ''));
      this.failed = err;
      this._rej(err);
      this.pending.forEach(p => p.rej(err));
      this.pending.clear();
    };
  }
  call(type, data = {}, transfer = []) {
    if (this.failed) return Promise.reject(this.failed);
    const id = ++this.seq;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.w.postMessage(Object.assign({}, data, { type, id }), transfer);
    });
  }
}
