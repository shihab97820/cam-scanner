/* Rear camera: highest useful preview + full-resolution still photos. */
export class Camera {
  constructor(video) {
    this.video = video;
    this.stream = null;
    this.track = null;
    this.ic = null;
    this.torch = false;
    this.hasTorch = false;
    this.fill = [];
  }

  async start() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      const e = new Error('This browser cannot use the camera.'); e.name = 'NotSupportedError'; throw e;
    }
    const tries = [
      { audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1440 }, aspectRatio: { ideal: 4 / 3 } } },
      { audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } },
      { audio: false, video: { facingMode: 'environment' } },
      { audio: false, video: true }
    ];
    let lastErr = null;
    for (const c of tries) {
      try { this.stream = await navigator.mediaDevices.getUserMedia(c); break; } catch (e) {
        lastErr = e;
        if (e.name === 'NotAllowedError' || e.name === 'SecurityError' || e.name === 'NotFoundError') throw e;
      }
    }
    if (!this.stream) throw lastErr || new Error('Camera not available');
    this.track = this.stream.getVideoTracks()[0];
    const v = this.video;
    v.srcObject = this.stream;
    await v.play().catch(() => {});
    if (v.readyState < 2 || !v.videoWidth) await new Promise(r => { v.onloadeddata = r; setTimeout(r, 3000); });

    const caps = this.track.getCapabilities ? this.track.getCapabilities() : {};
    this.caps = caps;
    this.hasTorch = !!caps.torch;
    if (caps.focusMode && caps.focusMode.includes('continuous')) {
      this.track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
    }
    this.ic = null;
    if ('ImageCapture' in window) {
      try {
        this.ic = new ImageCapture(this.track);
        const pc = await this.ic.getPhotoCapabilities();
        this.photoW = pc.imageWidth && pc.imageWidth.max;
        this.photoH = pc.imageHeight && pc.imageHeight.max;
        this.fill = pc.fillLightMode || [];
      } catch (e) { /* keep ic, use default settings */ }
    }
    this.torch = false;
  }

  get canFlash() { return this.hasTorch || this.fill.includes('flash'); }

  async setTorch(on) {
    this.torch = on;
    if (this.hasTorch) {
      try { await this.track.applyConstraints({ advanced: [{ torch: on }] }); } catch (e) { /* ignore */ }
    }
  }

  /* Full-resolution photo (ImageCapture.takePhoto). Falls back to a video frame. */
  async takePhoto() {
    if (this.ic && this.track && this.track.readyState === 'live') {
      const settings = {};
      if (this.photoW && this.photoH) { settings.imageWidth = this.photoW; settings.imageHeight = this.photoH; }
      if (!this.hasTorch && this.fill.length) settings.fillLightMode = this.torch && this.fill.includes('flash') ? 'flash' : 'off';
      try {
        const b = await this.ic.takePhoto(settings);
        if (b && b.size > 20000) { this._restoreTorch(); return { blob: b, full: true }; }
      } catch (e) {
        try {
          const b = await this.ic.takePhoto();
          if (b && b.size > 20000) { this._restoreTorch(); return { blob: b, full: true }; }
        } catch (e2) { /* fall through */ }
      }
    }
    const v = this.video;
    const c = document.createElement('canvas');
    c.width = v.videoWidth; c.height = v.videoHeight;
    c.getContext('2d').drawImage(v, 0, 0);
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.95));
    return { blob, full: false };
  }
  _restoreTorch() {
    // some phones switch the torch off after a photo
    if (this.hasTorch && this.torch) setTimeout(() => this.setTorch(true), 300);
  }

  stop() {
    if (this.stream) this.stream.getTracks().forEach(t => t.stop());
    this.stream = null; this.track = null; this.ic = null;
    this.video.srcObject = null;
    this.torch = false;
  }
}
