// Quét nhiều mã trong một ảnh chụp:
//  1) ZXing đọc trực tiếp mã vạch trên toàn ảnh;
//  2) tự dò vị trí từng mã vạch, thử đọc lại trên vùng phóng to;
//  3) mã quá nhỏ/mờ: OCR dãy số in cạnh mã để có ứng viên, rồi giải mã lại chính
//     mã vạch mờ (dựng mẫu + so khớp + checksum Code 128) để xác nhận/sửa kết quả OCR.
import { decode, positionBox } from "./zxing.js";
import { getOCR, recognizeLine, isOCRReady } from "./ocr.js";
import { extractProfile } from "./deblur.js";
import { decodeBlur } from "./deblur-pool.js";
import * as P from "./imgproc.js";

const MAX_DIM = 4000;      // giới hạn kích thước ảnh xử lý
const LOCATE_DIM = 2000;   // kích thước dùng để dò vị trí mã
const BAR_PX = 90;         // chiều cao vạch sau khi phóng to vùng cắt
const TEXT_HEIGHTS = [34, 44, 56]; // các mức phóng chữ để OCR rồi bỏ phiếu

/** Ảnh HEIC/HEIF (iPhone): xét theo tên/kiểu file hoặc theo nội dung (hộp "ftyp"). */
export function isHeicName(file) {
  return /\.(heic|heif)$/i.test(file.name || "") || /^image\/hei[cf]/i.test(file.type || "");
}
async function sniffHeic(file) {
  try {
    const b = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    const s = String.fromCharCode(...b);
    return s.slice(4, 8) === "ftyp" && ["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"].includes(s.slice(8, 12));
  } catch {
    return false;
  }
}
/** Giải mã HEIC bằng libheif (WebAssembly), chỉ tải thư viện khi thật sự cần. */
async function decodeHeic(file) {
  const { heicTo } = await import("../vendor/heic-to/heic-to.js");
  return heicTo({ blob: file, type: "bitmap" });
}

export async function loadImage(file, onStatus = () => {}) {
  let bmp;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    try {
      bmp = await new Promise((resolve, reject) => {
        const img = new Image();
        const url = URL.createObjectURL(file);
        img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Không đọc được ảnh (định dạng không hỗ trợ?)")); };
        img.src = url;
      });
    } catch (e) {
      // Chrome/Edge/Firefox chưa tự đọc được HEIC (ảnh iPhone gửi qua AirDrop/cáp): tự chuyển đổi
      if (!isHeicName(file) && !(await sniffHeic(file))) throw e;
      onStatus("Đang chuyển ảnh HEIC (lần đầu tải bộ giải mã ~3 MB)…");
      try {
        bmp = await decodeHeic(file);
      } catch (e2) {
        console.error(e2);
        throw new Error("Không đọc được ảnh HEIC. Hãy chụp lại ở chế độ \u201cTương thích nhất\u201d (Cài đặt > Camera > Định dạng) hoặc gửi ảnh JPG");
      }
    }
  }
  const w0 = bmp.width, h0 = bmp.height;
  const s = Math.min(1, MAX_DIM / Math.max(w0, h0));
  const c = P.makeCanvas(w0 * s, h0 * s);
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  if (bmp.close) bmp.close();
  return c;
}

/**
 * @param {HTMLCanvasElement} src
 * @param {{formats:string[], ocr:boolean, whitelist:string, minLen:number,
 *          onProgress:(msg:string, frac:number)=>void}} opt
 * @returns {Promise<Array<{text,format,source,conf,box,thumb}>>}
 */
export async function analyze(src, opt) {
  // thanh tiến trình chỉ tiến, không lùi
  let lastFrac = 0;
  const report = opt.onProgress || (() => {});
  const progress = (msg, frac) => { lastFrac = Math.max(lastFrac, frac); report(msg, lastFrac); };
  const W = src.width, H = src.height;
  const ctx = src.getContext("2d", { willReadFrequently: true });
  const items = [];

  // 1) Đọc mã vạch trên toàn ảnh
  progress("Đang đọc mã vạch trên toàn ảnh…", 0.03);
  const imgData = ctx.getImageData(0, 0, W, H);
  const full = await decode(imgData, { formats: opt.formats, maxNumberOfSymbols: 255, tryInvert: true });
  for (const r of full) {
    items.push({ text: r.text, format: r.format, source: "barcode", conf: 100, box: positionBox(r.position) });
  }

  // 2) Dò vị trí các mã vạch
  progress("Đang dò vị trí các mã…", 0.1);
  await tick();
  const wantLinear = !opt.formats || !opt.formats.length || opt.formats.includes("Linear-Codes");
  let boxes = [];
  if (wantLinear) {
    const ls = Math.min(1, LOCATE_DIM / Math.max(W, H));
    const small = P.cropCanvas(src, 0, 0, W, H, ls);
    boxes = P.locateBarcodes(P.canvasGray(small), small.width, small.height).map((b) => ({
      x: b.x / ls, y: b.y / ls, w: b.w / ls, h: b.h / ls, vertical: b.vertical,
    }));
    P.release(small);
  }
  const todo = boxes.filter((b) => !items.some((it) => P.overlapRatio(b, it.box) > 0.3 || P.overlapRatio(it.box, b) > 0.3));

  // 3) Chuẩn bị từng vùng: cắt, thử ZXing trên vùng phóng to, lấy profile mã vạch.
  const digitsOnly = opt.whitelist === "0123456789";
  const calib = { minCorr: 0.95 };
  const recs = [];
  for (let k = 0; k < todo.length; k++) {
    if (k % 4 === 0) {
      progress(`Đang đọc mã vạch ${k + 1}/${todo.length}…`, 0.12 + 0.18 * (k / todo.length));
      await tick();
    }
    recs.push(await prepRegion(src, todo[k], opt, digitsOnly).catch((e) => { console.warn(e); return null; }));
  }
  const sureTexts = () => [...items, ...recs.filter((r) => r && r.verified)].map((i) => i.text);
  const pending = () => recs.filter((r) => r && !r.verified);

  let pool = null;
  const needPool = async () => {
    if (!pool && opt.ocr) {
      progress(isOCRReady() ? "Đang đọc dãy số…" : "Đang tải bộ nhận dạng chữ số (lần đầu hơi lâu)…", 0.32);
      try {
        pool = await getOCR(opt.whitelist);
      } catch (e) {
        // mất mạng / CDN bị chặn: bỏ qua OCR, vẫn giữ các mã đã đọc được
        console.warn(e);
        opt.ocr = false;
        opt.ocrFailed = true;
      }
    }
    return pool;
  };
  const safe = (fn) => async (r) => {
    try { await fn(r); } catch (e) { console.warn(e); } // lỗi một vùng không làm hỏng cả ảnh
  };

  // 4) Mã Code 128 mờ: biết độ dài mã là giải được thẳng từ mã vạch, không cần OCR.
  //    Độ dài lấy từ các mã đã đọc được; nếu chưa có, OCR vài vùng đầu để học.
  if (digitsOnly) {
    let L = modeLength(sureTexts(), 3);
    const hasProfiles = pending().some((r) => r.profile);
    if (!L && hasProfiles && (await needPool())) {
      const sample = pending().filter((r) => r.profile).slice(0, 4);
      await Promise.all(sample.map(safe((r) => ocrRegion(r, pool, opt, calib))));
      calibrate(recs, calib);
      L = modeLength([...sureTexts(), ...sample.filter((r) => r.text).map((r) => r.text)], 2);
    }
    if (opt.fixedLen) L = opt.fixedLen; // độ dài đặt trong cài đặt (từ = đến) luôn được ưu tiên
    if (!L && hasProfiles) {
      // Không có OCR (tắt trong cài đặt hoặc mất mạng): thử các độ dài thường gặp trên vài mã mẫu
      progress("Đang dò độ dài mã…", 0.33);
      L = await guessLength(pending().filter((r) => r.profile).slice(0, 4), calib);
    }
    if (L) {
      const list = pending().filter((r) => r.profile);
      let done = 0;
      progress(`Đang giải mã mã vạch mờ 0/${list.length}…`, 0.35);
      await Promise.all(list.map(safe(async (r) => {
        // ứng viên: kết quả OCR (nếu đã có) + dãy số 0 đúng độ dài
        const cands = [...candidatesFrom(r.reads || []).filter((t) => t.length === L), "0".repeat(L)];
        try {
          applyDeblur(r, await decodeBlur(r.profile, cands), calib, { seedless: !(r.reads && r.reads.length) });
        } finally { done++; }
        progress(`Đang giải mã mã vạch mờ ${done}/${list.length}…`, 0.35 + 0.35 * (done / list.length));
      })));
    }
  }

  // 5) Những vùng còn lại: OCR dãy số, rồi dùng kết quả OCR để giải mã mã vạch lần nữa.
  const rest = pending().filter((r) => !r.reads);
  if (rest.length && (await needPool())) {
    let done = 0;
    await mapLimit(rest, 8, safe(async (r) => {
      try { await ocrRegion(r, pool, opt, calib); } finally { done++; }
      progress(`Đang đọc dãy số ${done}/${rest.length}…`, 0.72 + 0.16 * (done / rest.length));
    }));
  }

  calibrate(recs, calib);
  // 6) Mã khó: dò kỹ theo độ dài phổ biến nhất. Bỏ qua vùng nằm sát một mã đã xác nhận
  //    (thường là dòng chữ bị dò nhầm thành mã vạch).
  if (digitsOnly) {
    const sure = [...items, ...recs.filter((r) => r && r.verified)];
    const L = opt.fixedLen || modeLength(sure.map((i) => i.text), 3);
    const fits = sizeFilter(recs.filter((r) => r && r.verified));
    const hard = L ? pending().filter((r) => r.profile && fits(r.box) && !sure.some((v) => isNear(v.box, r.box))) : [];
    let done = 0;
    if (hard.length) progress(`Đang giải mã kỹ mã khó 0/${hard.length}…`, 0.9);
    await Promise.all(hard.map(safe(async (r) => {
      try { await retryWithLength(r, L, calib); } finally { done++; }
      progress(`Đang giải mã kỹ mã khó ${done}/${hard.length}…`, 0.9 + 0.09 * (done / hard.length));
    })));
  }
  for (const r of recs) {
    if (!r) continue;
    delete r.ctx;
    // Không có OCR để đối chiếu dãy số in dưới mã: vẫn hiện kết quả nhưng nhắc kiểm tra lại
    if (r.source === "deblur" && !opt.ocr && !(r.reads && r.reads.length)) r.unchecked = true;
  }
  for (const r of recs) if (r && r.text) items.push(r);

  // 7) Gộp trùng, đánh dấu, sắp xếp theo thứ tự đọc (theo cột, trên→dưới)
  const merged = dedupe(items);
  harmonizeLength(merged);
  sortReadingOrder(merged);
  for (const it of merged) {
    if (it.thumb) continue;
    try { it.thumb = thumbnail(src, it.box); } catch (e) { console.warn(e); it.thumb = ""; }
  }
  if (window.__DEBUG_RESULTS) window.__DEBUG_RESULTS.push(...merged.map(({ thumb, profile, ctx: _c, ...rest }) => ({ ...rest, profile: window.__DEBUG_PROFILE && profile ? Array.from(profile) : undefined })));
  progress(`Xong: tìm thấy ${merged.length} mã`, 1);
  return merged;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

/** Chạy fn cho từng phần tử, tối đa n việc cùng lúc. */
async function mapLimit(arr, n, fn) {
  let next = 0;
  const worker = async () => {
    while (next < arr.length) {
      const i = next++;
      await fn(arr[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, arr.length) }, worker));
}

/** Chuẩn bị một vùng mã vạch: cắt + xoay cho vạch đứng, thử ZXing, lấy profile. */
async function prepRegion(src, b, opt, digitsOnly) {
  const along = b.vertical ? b.w : b.h;   // chiều dài mã (theo hướng đọc)
  const across = b.vertical ? b.h : b.w;  // chiều cao vạch
  const mx = 0.8 * along, my = 2.6 * across;
  const rect = b.vertical
    ? { x: b.x - mx, y: b.y - my, w: b.w + 2 * mx, h: b.h + 2 * my }
    : { x: b.x - my, y: b.y - mx, w: b.w + 2 * my, h: b.h + 2 * mx };
  const scale = Math.min(6, Math.max(0.5, BAR_PX / across));
  const R = P.cropCanvas(src, rect.x, rect.y, rect.w, rect.h, scale, b.vertical ? 0 : 90);
  const RW = R.width, RH = R.height;

  // Thử đọc lại mã vạch trên vùng đã phóng to.
  const rctx = R.getContext("2d", { willReadFrequently: true });
  const dec = await decode(rctx.getImageData(0, 0, RW, RH), { formats: opt.formats, maxNumberOfSymbols: 4 });
  if (dec.length) {
    P.release(R);
    return { text: dec[0].text, format: dec[0].format, source: "barcode", conf: 100, verified: true, box: b };
  }
  const g = P.canvasGray(R);
  P.release(R);
  const bx0 = Math.round((mx / (along + 2 * mx)) * RW);
  const bx1 = Math.round(((mx + along) / (along + 2 * mx)) * RW);
  const { top, bot } = P.barExtent(g, RW, RH, bx0, bx1, Math.round(RH / 2));
  const rec = { box: b, source: "ocr", format: "OCR", ctx: { g, RW, RH, bx0, bx1, top, bot } };
  if (digitsOnly) rec.profile = extractProfile(g, RW, RH, bx0, bx1, top, bot, scale);
  return rec;
}

/** OCR dãy số in trên/dưới mã, rồi dùng kết quả để giải mã mã vạch mờ. */
async function ocrRegion(rec, pool, opt, calib) {
  const { g, RW, RH, bx0, bx1, top, bot } = rec.ctx;
  const R = P.grayToCanvas(g, RW, RH);
  const barH = Math.max(bot - top, BAR_PX * 0.5);
  const barW = bx1 - bx0;
  // Hai dải ứng viên: dưới mã (chữ xuôi) và trên mã (tem lộn ngược -> xoay 180°)
  const sx0 = bx0 - 0.7 * barW, sw = barW * 2.4;
  const strips = [
    { side: "below", c: P.cropCanvas(R, sx0, bot + 0.04 * barH, sw, 1.5 * barH, 1, 0) },
    { side: "above", c: P.cropCanvas(R, sx0, top - 1.54 * barH, sw, 1.5 * barH, 1, 180) },
  ];
  P.release(R);
  for (const s of strips) {
    s.w = s.c.width;
    s.h = s.c.height;
    s.flat = P.flatten(P.canvasGray(s.c), s.w, s.h, Math.max(8, Math.round(s.h / 2)));
    P.release(s.c);
    s.band = P.findTextBand(s.flat, s.w, s.h, [0.7 * barW, 1.7 * barW]);
  }
  strips.sort((a, b2) => (b2.band ? b2.band.ink : 0) - (a.band ? a.band.ink : 0));

  let reads = [];
  try {
    for (const s of strips) {
      if (!s.band) continue;
      reads = await ocrBand(pool, s, opt);
      if (reads.length) break;
    }
  } catch (e) {
    console.warn(e);
  }
  rec.reads = reads;
  if (reads.length) {
    const v = vote(reads);
    Object.assign(rec, { text: v.text, conf: v.conf, agree: v.agree, source: "ocr", format: "OCR", verified: false });
  }
  const cands = candidatesFrom(reads);
  if (rec.profile && cands.length) applyDeblur(rec, await decodeBlur(rec.profile, cands), calib);
}

/** Các chuỗi ứng viên từ những lần OCR, xếp theo số phiếu. */
function candidatesFrom(reads) {
  const m = new Map();
  for (const r of reads) {
    if (!/^\d{4,}$/.test(r.text)) continue;
    m.set(r.text, (m.get(r.text) || 0) + 1 + r.conf / 100);
  }
  return [...m].sort((a, b) => b[1] - a[1]).map(([t]) => t).slice(0, 6);
}

/** Cập nhật kết quả từ bộ giải mã mã vạch mờ. */
function applyDeblur(rec, d, calib, { seedless = false } = {}) {
  if (!d) return false;
  rec.deblur = { text: d.text, corr: +d.corr.toFixed(3), freeOk: d.freeOk };
  const reads = rec.reads || [];
  const ocrAgrees = reads.some((r) => r.text === d.text);
  // OCR chỉ đủ tư cách phản bác khi nó đúng độ dài và nhất quán (≥2 lần đọc trùng nhau).
  const v = reads.length ? vote(reads) : null;
  const solidRead = v && v.text.length === d.text.length && v.agree * reads.length >= 2 ? v.text : "";
  const ocrClose = !solidRead || editDistance(solidRead, d.text) <= 3;
  // Chắc chắn khi dữ liệu tự khớp checksum Code 128 và:
  //  - OCR đọc ra đúng chuỗi đó (hai nguồn độc lập đồng ý), hoặc
  //  - mẫu dựng lại khớp ảnh ngang mức các mã đã xác nhận trong cùng ảnh, và không trái với OCR.
  const strong = d.freeOk && (ocrAgrees ? d.corr >= 0.88 : d.corr >= calib.minCorr && ocrClose);
  if (seedless && !strong) return false; // chưa chắc: để bước OCR xử lý tiếp
  // Ước lượng: hợp lệ checksum nhưng chưa chắc; chỉ nhận nếu không lệch quá xa OCR.
  const fair = !strong && d.corr >= (solidRead ? 0.93 : 0.9) && ocrClose;
  if (!strong && !fair) return false;
  if (strong) delete rec.ctx; // giải phóng bộ nhớ
  rec.text = d.text;
  rec.format = "Code128";
  rec.source = "deblur";
  rec.verified = strong;
  rec.ocrAgrees = ocrAgrees;
  rec.conf = strong ? (ocrAgrees ? 99 : 95) : (ocrAgrees ? 80 : 60);
  return true;
}

/**
 * Ngưỡng tương quan cho kết quả không có OCR xác nhận: gần mức tương quan điển hình của
 * các mã đã được OCR + checksum cùng xác nhận trong ảnh này (cùng độ nhoè, cùng máy in).
 */
function calibrate(recs, calib) {
  const cs = recs.filter((r) => r && r.verified && r.ocrAgrees && r.deblur).map((r) => r.deblur.corr).sort((a, b) => a - b);
  if (cs.length >= 2) calib.minCorr = Math.min(0.97, Math.max(0.93, cs[Math.floor(cs.length / 2)] - 0.025));
}

/**
 * Đoán độ dài mã (chỉ chữ số) khi không có OCR: độ dài nào cho ít nhất 2 mã mẫu
 * giải ra hợp lệ checksum với độ khớp cao thì chọn.
 */
async function guessLength(sample, calib) {
  const score = new Map();
  await Promise.all(sample.flatMap((r) => GUESS_LENGTHS.map(async (L) => {
    const d = await decodeBlur(r.profile, ["0".repeat(L)]).catch(() => null);
    if (d && d.freeOk && d.text.length === L && d.corr >= calib.minCorr) score.set(L, (score.get(L) || 0) + 1);
  })));
  const best = [...score].sort((a, b) => b[1] - a[1])[0];
  return best && best[1] >= Math.min(2, sample.length) ? best[0] : 0;
}
const GUESS_LENGTHS = [6, 7, 8, 9, 10, 11, 12, 13, 14];

/** Lượt 2 (chậm, chỉ cho mã khó): ứng viên đúng độ dài L, dò lưới hình học. */
async function retryWithLength(rec, L, calib) {
  const cands = new Set();
  for (const t of candidatesFrom(rec.reads || [])) {
    if (t.length === L) cands.add(t);
    else if (t.length === L - 1) for (let i = 0; i <= t.length; i++) cands.add(t.slice(0, i) + "0" + t.slice(i));
    else if (t.length === L + 1) for (let i = 0; i < t.length; i++) cands.add(t.slice(0, i) + t.slice(i + 1));
  }
  cands.add("0".repeat(L));
  applyDeblur(rec, await decodeBlur(rec.profile, [...cands].slice(0, 12), { thorough: true }), calib);
}

/**
 * Kích thước điển hình của mã đã xác nhận trong ảnh; vùng lệch hẳn (mảng nhựa, chấm nhỏ…)
 * không phải mã vạch cùng loại nên không đáng tốn công giải mã kỹ.
 */
function sizeFilter(sureRecs) {
  const dims = (b) => (b.vertical === false ? [b.h, b.w] : [b.w, b.h]);
  if (sureRecs.length < 3) return () => true;
  const med = (a) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)];
  const mAlong = med(sureRecs.map((r) => dims(r.box)[0]));
  const mAcross = med(sureRecs.map((r) => dims(r.box)[1]));
  return (b) => {
    const [al, ac] = dims(b);
    return al >= 0.5 * mAlong && al <= 1.8 * mAlong && ac >= 0.5 * mAcross && ac <= 2 * mAcross && al / ac >= 1.5;
  };
}

function isNear(a, b) {
  const d = Math.hypot(a.x + a.w / 2 - (b.x + b.w / 2), a.y + a.h / 2 - (b.y + b.h / 2));
  return d < 0.8 * Math.max(a.w, a.h, b.w, b.h);
}

function editDistance(a, b) {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}

function modeLength(texts, minCount = 3) {
  const m = new Map();
  for (const t of texts) if (/^\d+$/.test(t)) m.set(t.length, (m.get(t.length) || 0) + 1);
  const best = [...m].sort((a, b) => b[1] - a[1])[0];
  return best && best[1] >= minCount ? best[0] : 0;
}

/** OCR một dải chữ ở nhiều mức phóng; trả về mọi lần đọc hợp lệ. */
async function ocrBand(pool, s, opt) {
  const { band } = s;
  const W = s.w, H = s.h;
  const pad = Math.round(band.h * 0.35);
  const x = Math.max(0, band.x - pad), y = Math.max(0, band.y - pad);
  const w = Math.min(W, band.x + band.w + pad) - x, h = Math.min(H, band.y + band.h + pad) - y;
  const flatCanvas = P.grayToCanvas(s.flat, W, H);
  const re = new RegExp(`^[${opt.whitelist}]{${opt.minLen || 4},}$`);

  const reads = [];
  for (const th of TEXT_HEIGHTS) {
    const c = P.cropCanvas(flatCanvas, x, y, w, h, th / band.h, 0);
    const st = P.stretch(P.canvasGray(c), 0.01, 0.55);
    const m = 24; // lề trắng
    const out = P.makeCanvas(c.width + 2 * m, c.height + 2 * m);
    const octx = out.getContext("2d");
    octx.fillStyle = "#fff";
    octx.fillRect(0, 0, out.width, out.height);
    const gc = P.grayToCanvas(st, c.width, c.height);
    octx.drawImage(gc, m, m);
    P.release(gc);
    P.release(c);
    let r;
    try {
      r = await recognizeLine(pool, out);
    } finally {
      P.release(out);
    }
    if (re.test(r.text)) reads.push(r);
  }
  P.release(flatCanvas);
  return reads;
}

/** Bỏ phiếu: ưu tiên chuỗi xuất hiện nhiều nhất, hoà thì chọn độ tin cậy cao hơn. */
function vote(reads) {
  const counts = new Map();
  for (const r of reads) {
    const c = counts.get(r.text) || { n: 0, conf: 0 };
    c.n++;
    c.conf += r.conf;
    counts.set(r.text, c);
  }
  const [text, c] = [...counts].sort((a, b) => b[1].n - a[1].n || b[1].conf - a[1].conf)[0];
  const agree = c.n / reads.length;
  // OCR một mình không bao giờ được coi là chắc chắn tuyệt đối
  const conf = Math.min(80, Math.round((c.conf / c.n) * 0.5 + agree * 35));
  return { text, conf, agree };
}

const RANK = { barcode: 3, deblur: 2, ocr: 1 };
function strength(it) {
  return (RANK[it.source] || 0) * 1000 + (it.conf || 0);
}

/** Gộp trùng: cùng nội dung, hoặc hai kết quả quá gần nhau (một mã bị dò hai lần). */
function dedupe(items) {
  const sorted = [...items].sort((a, b) => strength(b) - strength(a));
  const out = [];
  const center = (b) => [b.x + b.w / 2, b.y + b.h / 2];
  for (const it of sorted) {
    const [cx, cy] = center(it.box);
    const clash = out.some((o) => {
      if (o.text === it.text) return true;
      const [ox, oy] = center(o.box);
      const along = Math.max(o.box.w, o.box.h, it.box.w, it.box.h);
      return Math.hypot(cx - ox, cy - oy) < 0.8 * along;
    });
    if (!clash) out.push(it);
  }
  return out;
}

/** Nếu đa số mã cùng một độ dài, hạ độ tin cậy các kết quả OCR lệch độ dài. */
function harmonizeLength(items) {
  const L = modeLength(items.map((i) => i.text));
  if (!L) return;
  for (const it of items) {
    if (it.source !== "barcode" && it.text.length !== L) {
      it.conf = Math.min(it.conf, 40);
      it.lengthMismatch = L;
    }
  }
}

function sortReadingOrder(items) {
  if (!items.length) return;
  // Gom theo cột: các mã có tâm x gần nhau thuộc cùng cột, rồi xếp trên→dưới.
  const cx = (it) => it.box.x + it.box.w / 2;
  const cy = (it) => it.box.y + it.box.h / 2;
  const sorted = [...items].sort((a, b) => cx(a) - cx(b));
  const cols = [];
  for (const it of sorted) {
    const col = cols.find((c) => Math.abs(c.x - cx(it)) < Math.max(c.w, it.box.w) * 0.6);
    if (col) { col.items.push(it); col.x = (col.x * (col.items.length - 1) + cx(it)) / col.items.length; }
    else cols.push({ x: cx(it), w: it.box.w, items: [it] });
  }
  cols.sort((a, b) => a.x - b.x);
  items.length = 0;
  for (const c of cols) items.push(...c.items.sort((a, b) => cy(a) - cy(b)));
}

function thumbnail(src, r) {
  // Nới khung để thấy cả dãy số in trên/dưới mã.
  const vertical = r.vertical ?? r.w >= r.h;
  const along = vertical ? r.w : r.h, across = Math.min(vertical ? r.h : r.w, along / 2);
  const ma = along * 0.3, mc = across * 1.9;
  const m = vertical
    ? { x: r.x - ma, y: r.y - mc, w: r.w + 2 * ma, h: r.h + 2 * mc }
    : { x: r.x - mc, y: r.y - ma, w: r.w + 2 * mc, h: r.h + 2 * ma };
  const k = Math.min(320 / m.w, 200 / m.h);
  const c = P.cropCanvas(src, m.x, m.y, m.w, m.h, k, 0);
  const url = c.toDataURL("image/jpeg", 0.85);
  P.release(c);
  return url;
}
