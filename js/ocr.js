// OCR dòng số bằng Tesseract.js — chỉ tải khi cần (chế độ quét từ ảnh).
const TESS_URL = "https://cdn.jsdelivr.net/npm/tesseract.js@7.0.0/dist/tesseract.min.js";

let poolPromise = null;
let currentWhitelist = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (window.Tesseract) return resolve();
    const s = document.createElement("script");
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("Không tải được thư viện OCR. Kiểm tra kết nối mạng."));
    document.head.appendChild(s);
  });
}

async function createPool() {
  await loadScript(TESS_URL);
  const n = Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 2) - 1));
  const settled = await Promise.allSettled(
    Array.from({ length: n }, () => window.Tesseract.createWorker("eng", 1))
  );
  const workers = settled.filter((r) => r.status === "fulfilled").map((r) => r.value);
  if (!workers.length) {
    throw new Error("Không tải được dữ liệu OCR. Kiểm tra kết nối mạng.");
  }
  const free = [...workers];
  const waiting = [];
  return {
    workers,
    async run(fn) {
      const w = free.pop() || (await new Promise((r) => waiting.push(r)));
      try {
        return await fn(w);
      } finally {
        const next = waiting.shift();
        if (next) next(w);
        else free.push(w);
      }
    },
  };
}

let ready = false;
/** Đã tải xong OCR (lần dùng sau không phải chờ tải). */
export const isOCRReady = () => ready;

/** Khởi tạo (hoặc lấy lại) nhóm worker OCR với bộ ký tự cho phép. */
export async function getOCR(whitelist) {
  if (!poolPromise) poolPromise = createPool();
  let pool;
  try {
    pool = await poolPromise;
  } catch (e) {
    poolPromise = null; // cho phép thử lại lần sau
    throw e;
  }
  if (currentWhitelist !== whitelist) {
    await Promise.all(
      pool.workers.map((w) =>
        w.setParameters({
          tessedit_char_whitelist: whitelist,
          tessedit_pageseg_mode: "7", // một dòng chữ
          user_defined_dpi: "300",
        })
      )
    );
    currentWhitelist = whitelist;
  }
  ready = true;
  return pool;
}

/** Nhận dạng một canvas chứa đúng một dòng chữ. */
export async function recognizeLine(pool, canvas) {
  return pool.run(async (w) => {
    const { data } = await w.recognize(canvas);
    return { text: (data.text || "").replace(/\s+/g, ""), conf: data.confidence || 0 };
  });
}
