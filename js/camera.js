// Quét liên tục bằng camera: tự nhận mã, không cần bấm nút.
import { decode, initZXing } from "./zxing.js";

export class CameraScanner {
  /**
   * @param {{video:HTMLVideoElement, overlay:HTMLCanvasElement,
   *          onCodes:(codes:Array<{text,format}>)=>void, getFormats:()=>string[]}} o
   */
  constructor(o) {
    Object.assign(this, o);
    this.stream = null;
    this.running = false;
    this.starting = false;
    this.session = 0; // tăng mỗi lần start/stop: lần mở camera cũ đang chờ sẽ tự huỷ
    this.frame = 0;
    this.work = document.createElement("canvas");
    this.wctx = this.work.getContext("2d", { willReadFrequently: true });
    this.pending = new Map(); // mã cần xác nhận 2 lần (định dạng không có checksum)
  }

  get track() {
    return this.stream ? this.stream.getVideoTracks()[0] : null;
  }

  /**
   * Mở camera và bắt đầu quét. Trả về false nếu bị huỷ giữa chừng
   * (người dùng bấm Dừng, đổi camera, chuyển tab…).
   */
  async start(deviceId) {
    this.stop();
    const s = this.session;
    const stale = () => s !== this.session;
    this.starting = true;
    try {
      const z = initZXing(); // tải WASM song song với mở camera
      z.catch(() => {});
      const video = deviceId
        ? { deviceId: { exact: deviceId } }
        : { facingMode: { ideal: "environment" } };
      Object.assign(video, { width: { ideal: 1920 }, height: { ideal: 1080 } });
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
      } catch (e) {
        if (stale()) return false;
        throw e;
      }
      if (stale()) { stream.getTracks().forEach((t) => t.stop()); return false; }
      this.stream = stream;
      this.video.srcObject = stream;
      this.video.setAttribute("playsinline", "");
      this.video.muted = true;
      try {
        await this.video.play();
      } catch (e) {
        if (stale()) return false;
        throw e;
      }
      try {
        await z;
      } catch (e) {
        if (stale()) return false;
        console.error(e);
        this.stop();
        throw new Error("Không tải được bộ đọc mã vạch, hãy kiểm tra mạng rồi thử lại");
      }
      if (stale()) return false;
      // Lấy nét liên tục nếu có
      const caps = this.capabilities();
      if (caps.focusMode && caps.focusMode.includes("continuous")) {
        this.track.applyConstraints({ advanced: [{ focusMode: "continuous" }] }).catch(() => {});
      }
      this.pending.clear();
      this.running = true;
      this.loop(s);
      return true;
    } finally {
      if (!stale()) this.starting = false;
    }
  }

  stop() {
    this.session++;
    this.running = false;
    this.starting = false;
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
    const ctx = this.overlay.getContext("2d");
    ctx.clearRect(0, 0, this.overlay.width, this.overlay.height);
  }

  capabilities() {
    const t = this.track;
    return t && t.getCapabilities ? t.getCapabilities() : {};
  }

  async setTorch(on) {
    await this.track.applyConstraints({ advanced: [{ torch: on }] });
  }

  async setZoom(z) {
    await this.track.applyConstraints({ advanced: [{ zoom: z }] });
  }

  currentDeviceId() {
    const t = this.track;
    return t && t.getSettings ? t.getSettings().deviceId : null;
  }

  async loop(s) {
    let fails = 0;
    while (this.running && this.session === s) {
      const v = this.video;
      if (v.readyState >= 2 && v.videoWidth) {
        try {
          await this.scanFrame(v, s);
          fails = 0;
        } catch (e) {
          console.warn(e);
          // lỗi liên tục (ví dụ hết bộ nhớ): dừng và báo thay vì im lặng
          if (++fails >= 20 && this.session === s) {
            this.stop();
            if (this.onError) this.onError(e);
            return;
          }
        }
      }
      // nhường cho trình duyệt vẽ khung hình kế tiếp
      await new Promise((r) => requestAnimationFrame(r));
    }
  }

  async scanFrame(v, s) {
    const vw = v.videoWidth, vh = v.videoHeight;
    // Xen kẽ: khung đầy đủ (thu nhỏ) để bắt mã to/xa,
    // và vùng giữa ở độ phân giải gốc để bắt mã nhỏ.
    this.frame++;
    let sx = 0, sy = 0, sw = vw, sh = vh, scale;
    if (this.frame % 2 === 0) {
      scale = Math.min(1, 1280 / Math.max(vw, vh));
    } else {
      sw = Math.round(vw * 0.6); sh = Math.round(vh * 0.6);
      sx = Math.round((vw - sw) / 2); sy = Math.round((vh - sh) / 2);
      scale = Math.min(1, 1280 / Math.max(sw, sh));
    }
    const w = Math.round(sw * scale), h = Math.round(sh * scale);
    if (this.work.width !== w || this.work.height !== h) { this.work.width = w; this.work.height = h; }
    this.wctx.drawImage(v, sx, sy, sw, sh, 0, 0, w, h);
    const res = await decode(this.wctx.getImageData(0, 0, w, h), {
      formats: this.getFormats(), maxNumberOfSymbols: 8, tryDownscale: false,
    });
    if (s !== this.session) return; // đã dừng trong lúc đang giải mã
    this.draw(res, sx, sy, scale, vw, vh);
    if (!res.length) return;

    const accepted = [];
    const now = performance.now();
    for (const r of res) {
      if (["ITF", "Codabar", "Code39"].includes(r.format)) {
        // các loại mã dễ đọc nhầm: cần thấy 2 lần trong 1.5 giây
        const t = this.pending.get(r.text);
        this.pending.set(r.text, now);
        if (!t || now - t > 1500) continue;
      }
      accepted.push({ text: r.text, format: r.format });
    }
    if (accepted.length) this.onCodes(accepted);
  }

  draw(res, sx, sy, scale, vw, vh) {
    const o = this.overlay;
    if (o.width !== vw || o.height !== vh) { o.width = vw; o.height = vh; }
    const ctx = o.getContext("2d");
    ctx.clearRect(0, 0, vw, vh);
    ctx.lineWidth = Math.max(3, vw / 250);
    ctx.strokeStyle = "#22c55e";
    ctx.fillStyle = "rgba(34,197,94,.18)";
    for (const r of res) {
      const p = r.position;
      const pts = [p.topLeft, p.topRight, p.bottomRight, p.bottomLeft].map((q) => [sx + q.x / scale, sy + q.y / scale]);
      ctx.beginPath();
      pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
  }
}

export async function listCameras() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter((d) => d.kind === "videoinput");
}
