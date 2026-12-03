// Bộ đọc mã vạch ZXing-C++ (WebAssembly), đặt sẵn trong thư mục vendor để không phụ thuộc CDN.
import { readBarcodes, prepareZXingModule, purgeZXingModule } from "../vendor/zxing-wasm/es/reader/index.js";

const WASM_URL = new URL("../vendor/zxing-wasm/reader/zxing_reader.wasm", import.meta.url).href;

let ready = null;
let lastFail = 0;
/** Tải WASM một lần. Nếu lỗi (mạng chập chờn) thì lần gọi sau sẽ tải lại. */
export function initZXing() {
  if (!ready) {
    if (Date.now() - lastFail < 3000) return Promise.reject(new Error("Chưa tải được bộ đọc mã vạch"));
    ready = prepareZXingModule({
      overrides: {
        locateFile: (path, prefix) => (path.endsWith(".wasm") ? WASM_URL : prefix + path),
      },
      fireImmediately: true,
    }).catch((e) => {
      ready = null;
      lastFail = Date.now();
      try { purgeZXingModule(); } catch {}
      throw e;
    });
  }
  return ready;
}

/** Đổi lựa chọn trong cài đặt thành danh sách định dạng cho ZXing. */
export function formatsFor(setting) {
  if (setting === "linear") return ["Linear-Codes"];
  if (setting === "matrix") return ["Matrix-Codes"];
  return []; // tất cả
}

export async function decode(imageData, opts = {}) {
  await initZXing();
  const res = await readBarcodes(imageData, {
    tryHarder: true,
    tryRotate: true,
    tryInvert: false,
    tryDownscale: true,
    maxNumberOfSymbols: 32,
    ...opts,
  });
  return res.filter((r) => r.isValid && r.text);
}

/** Khung chữ nhật bao quanh vị trí trả về của ZXing. */
export function positionBox(p) {
  const xs = [p.topLeft.x, p.topRight.x, p.bottomLeft.x, p.bottomRight.x];
  const ys = [p.topLeft.y, p.topRight.y, p.bottomLeft.y, p.bottomRight.y];
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}
