// Xử lý ảnh thuần JS (không phụ thuộc thư viện): tìm vùng mã vạch, làm phẳng nền, tìm dòng chữ.

/** Chuyển ImageData RGBA sang mảng xám Uint8. */
export function toGray(img) {
  const { data, width, height } = img;
  const g = new Uint8ClampedArray(width * height);
  for (let i = 0, j = 0; j < g.length; i += 4, j++) {
    g[j] = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
  }
  return g;
}

/** Ghi mảng xám vào một canvas mới. */
export function grayToCanvas(g, W, H) {
  const c = makeCanvas(W, H);
  const ctx = c.getContext("2d");
  const img = ctx.createImageData(W, H);
  for (let i = 0, j = 0; j < g.length; i += 4, j++) {
    img.data[i] = img.data[i + 1] = img.data[i + 2] = g[j];
    img.data[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

export function makeCanvas(w, h) {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

/** Trả bộ nhớ canvas ngay (Safari iOS giới hạn tổng bộ nhớ canvas của trang). */
export function release(c) {
  if (c && c.width) { c.width = 0; c.height = 0; }
}

/**
 * Cắt vùng (sx,sy,sw,sh) của src, phóng theo scale, xoay rot (0/90/180/270, chiều kim đồng hồ).
 * Phần nằm ngoài ảnh được tô trắng.
 */
export function cropCanvas(src, sx, sy, sw, sh, scale = 1, rot = 0) {
  const dw = Math.max(1, Math.round(sw * scale));
  const dh = Math.max(1, Math.round(sh * scale));
  const swap = rot === 90 || rot === 270;
  const c = makeCanvas(swap ? dh : dw, swap ? dw : dh);
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate((rot * Math.PI) / 180);
  ctx.translate(-dw / 2, -dh / 2);
  // Tự cắt phần ngoài biên để mọi trình duyệt cho kết quả giống nhau.
  const x0 = Math.max(0, sx), y0 = Math.max(0, sy);
  const x1 = Math.min(src.width, sx + sw), y1 = Math.min(src.height, sy + sh);
  if (x1 > x0 && y1 > y0) {
    ctx.drawImage(src, x0, y0, x1 - x0, y1 - y0,
      (x0 - sx) * scale, (y0 - sy) * scale, (x1 - x0) * scale, (y1 - y0) * scale);
  }
  return c;
}

export function canvasGray(c) {
  return toGray(c.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, c.width, c.height));
}

/* ---------------- Tìm vùng mã vạch ---------------- */

/**
 * Tìm các vùng có nhiều vạch song song (đặc trưng của mã vạch 1D).
 * Trả về [{x,y,w,h,vertical}] — vertical=true nghĩa là các vạch đứng (đọc theo chiều ngang).
 */
export function locateBarcodes(gray, W, H) {
  const out = [];
  const S = Math.max(W, H);
  const E = new Float32Array(W * H);
  for (const vertical of [true, false]) {
    E.fill(0);
    for (let y = 1; y < H - 1; y++) {
      for (let x = 1; x < W - 1; x++) {
        const i = y * W + x;
        const gx = gray[i + 1] - gray[i - 1];
        const gy = gray[i + W] - gray[i - W];
        const d = vertical ? Math.abs(gx) - Math.abs(gy) : Math.abs(gy) - Math.abs(gx);
        E[i] = d > 0 ? d : 0;
      }
    }
    const rx = Math.max(2, Math.round(S / 250));
    const ry = Math.max(1, Math.round(S / 600));
    const B = boxBlur(E, W, H, vertical ? rx : ry, vertical ? ry : rx);
    let sum = 0, sq = 0;
    for (let i = 0; i < B.length; i++) { sum += B[i]; sq += B[i] * B[i]; }
    const mean = sum / B.length;
    const sd = Math.sqrt(Math.max(0, sq / B.length - mean * mean));
    const thr = Math.max(mean + 1.5 * sd, 4);
    const M = new Uint8Array(W * H);
    for (let i = 0; i < B.length; i++) M[i] = B[i] > thr ? 1 : 0;
    // Mảnh ứng viên (lỏng), rồi gộp các mảnh cùng hàng nằm sát nhau: một khoảng trắng rộng
    // trong mã vạch có thể làm một mã bị tách thành hai mảnh.
    const parts = [];
    for (const c of components(M, W, H)) {
      const w = c.x1 - c.x0 + 1, h = c.y1 - c.y0 + 1;
      if ((vertical ? h : w) < S / 400) continue;
      if (c.n / (w * h) < 0.3) continue;
      parts.push(c);
    }
    for (const c of mergeCollinear(parts, vertical)) {
      const w = c.x1 - c.x0 + 1, h = c.y1 - c.y0 + 1;
      const along = vertical ? w : h;
      const across = vertical ? h : w;
      if (along < S / 120) continue;
      if (c.n / (w * h) < 0.3) continue;
      const ar = along / across;
      if (ar < 1.2 || ar > 12) continue;
      out.push({ x: c.x0, y: c.y0, w, h, vertical });
    }
  }
  return filterBoxes(out);
}

/** Gộp các mảnh nằm trên cùng một hàng (theo hướng đọc), cách nhau ít, chiều cao tương đương. */
function mergeCollinear(parts, vertical) {
  const list = parts.map((c) => ({ ...c }));
  // quy về hệ toạ độ: a = hướng đọc, c = hướng vạch
  const A0 = (b) => (vertical ? b.x0 : b.y0), A1 = (b) => (vertical ? b.x1 : b.y1);
  const C0 = (b) => (vertical ? b.y0 : b.x0), C1 = (b) => (vertical ? b.y1 : b.x1);
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < list.length && !merged; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const p = list[i], q = list[j];
        const hp = C1(p) - C0(p) + 1, hq = C1(q) - C0(q) + 1;
        if (Math.max(hp, hq) / Math.min(hp, hq) > 1.6) continue;
        const overlap = Math.min(C1(p), C1(q)) - Math.max(C0(p), C0(q)) + 1;
        if (overlap < 0.6 * Math.min(hp, hq)) continue;
        const gap = Math.max(A0(p), A0(q)) - Math.min(A1(p), A1(q)) - 1;
        if (gap > 0.8 * Math.max(hp, hq)) continue;
        list[i] = {
          x0: Math.min(p.x0, q.x0), y0: Math.min(p.y0, q.y0),
          x1: Math.max(p.x1, q.x1), y1: Math.max(p.y1, q.y1), n: p.n + q.n,
        };
        list.splice(j, 1);
        merged = true;
        break;
      }
    }
  }
  return list;
}

function filterBoxes(boxes) {
  if (!boxes.length) return boxes;
  const areas = boxes.map((b) => b.w * b.h).sort((a, b) => b - a);
  const ref = areas[Math.min(areas.length - 1, Math.floor(areas.length * 0.2))];
  let bs = boxes.filter((b) => b.w * b.h >= ref * 0.25);
  const across = (b) => (b.vertical ? b.h : b.w);
  // Bỏ các vùng là dòng chữ nằm sát một mã vạch lớn hơn.
  bs = bs.filter((a) => !bs.some((b) => b !== a && b.vertical === a.vertical &&
    across(b) > 1.3 * across(a) && near(a, b)));
  // Bỏ vùng trùng hướng ngược (một mã bị phát hiện ở cả hai hướng).
  bs = bs.filter((a) => !bs.some((b) => b !== a && b.vertical !== a.vertical &&
    b.w * b.h > a.w * a.h && iou(a, b) > 0.3));
  return bs;
}

function near(a, b) {
  const g = Math.max(b.h, b.w) * 0.6;
  return a.x < b.x + b.w + g && a.x + a.w > b.x - g && a.y < b.y + b.h + g && a.y + a.h > b.y - g;
}

export function iou(a, b) {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const inter = ix * iy;
  return inter / (a.w * a.h + b.w * b.h - inter || 1);
}

/** Tỉ lệ diện tích của a nằm trong b. */
export function overlapRatio(a, b) {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return (ix * iy) / (a.w * a.h || 1);
}

function boxBlur(src, W, H, rx, ry) {
  const tmp = new Float32Array(W * H), dst = new Float32Array(W * H);
  const nx = 2 * rx + 1, ny = 2 * ry + 1;
  for (let y = 0; y < H; y++) {
    let acc = 0;
    const row = y * W;
    for (let x = -rx; x < W; x++) {
      if (x + rx < W) acc += src[row + x + rx];
      if (x - rx - 1 >= 0) acc -= src[row + x - rx - 1];
      if (x >= 0) tmp[row + x] = acc / nx;
    }
  }
  for (let x = 0; x < W; x++) {
    let acc = 0;
    for (let y = -ry; y < H; y++) {
      if (y + ry < H) acc += tmp[(y + ry) * W + x];
      if (y - ry - 1 >= 0) acc -= tmp[(y - ry - 1) * W + x];
      if (y >= 0) dst[y * W + x] = acc / ny;
    }
  }
  return dst;
}

function components(M, W, H) {
  const lab = new Uint8Array(W * H);
  const comps = [];
  const st = [];
  for (let i = 0; i < W * H; i++) {
    if (!M[i] || lab[i]) continue;
    const c = { x0: W, y0: H, x1: 0, y1: 0, n: 0 };
    lab[i] = 1;
    st.push(i);
    while (st.length) {
      const j = st.pop();
      const x = j % W, y = (j - x) / W;
      c.n++;
      if (x < c.x0) c.x0 = x;
      if (x > c.x1) c.x1 = x;
      if (y < c.y0) c.y0 = y;
      if (y > c.y1) c.y1 = y;
      if (x > 0 && M[j - 1] && !lab[j - 1]) { lab[j - 1] = 1; st.push(j - 1); }
      if (x < W - 1 && M[j + 1] && !lab[j + 1]) { lab[j + 1] = 1; st.push(j + 1); }
      if (y > 0 && M[j - W] && !lab[j - W]) { lab[j - W] = 1; st.push(j - W); }
      if (y < H - 1 && M[j + W] && !lab[j + W]) { lab[j + W] = 1; st.push(j + W); }
    }
    comps.push(c);
  }
  return comps;
}

/* ---------------- Làm rõ chữ ---------------- */

/** Chia cho nền (ước lượng bằng làm mờ lớn) để khử bóng/loang màu. Nền -> ~255, chữ -> tối. */
export function flatten(g, W, H, r) {
  let bg = Float32Array.from(g);
  for (let k = 0; k < 3; k++) bg = boxBlurClamp(bg, W, H, r);
  const out = new Uint8ClampedArray(W * H);
  for (let i = 0; i < W * H; i++) out[i] = (255 * g[i]) / Math.max(1, bg[i]);
  return out;
}

function boxBlurClamp(src, W, H, r) {
  const tmp = new Float32Array(W * H), dst = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    let acc = 0, cnt = 0;
    const row = y * W;
    for (let x = -r; x < W; x++) {
      if (x + r < W) { acc += src[row + x + r]; cnt++; }
      if (x - r - 1 >= 0) { acc -= src[row + x - r - 1]; cnt--; }
      if (x >= 0) tmp[row + x] = acc / cnt;
    }
  }
  for (let x = 0; x < W; x++) {
    let acc = 0, cnt = 0;
    for (let y = -r; y < H; y++) {
      if (y + r < H) { acc += tmp[(y + r) * W + x]; cnt++; }
      if (y - r - 1 >= 0) { acc -= tmp[(y - r - 1) * W + x]; cnt--; }
      if (y >= 0) dst[y * W + x] = acc / cnt;
    }
  }
  return dst;
}

/** Kéo giãn tương phản: điểm tối (phân vị lo) -> 0, nền (phân vị hi) -> 255. */
export function stretch(g, lo = 0.01, hi = 0.6) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < g.length; i++) hist[g[i]]++;
  const pick = (p) => {
    let acc = 0;
    const target = p * g.length;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= target) return v; }
    return 255;
  };
  const a = pick(lo), b = Math.max(a + 1, pick(hi));
  const out = new Uint8ClampedArray(g.length);
  for (let i = 0; i < g.length; i++) out[i] = ((g[i] - a) * 255) / (b - a);
  return out;
}

export function otsu(g) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < g.length; i++) hist[g[i]]++;
  const n = g.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sB = 0, wB = 0, best = 0, thr = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = n - wB;
    if (!wF) break;
    sB += t * hist[t];
    const mB = sB / wB, mF = (sum - sB) / wF;
    const v = wB * wF * (mB - mF) ** 2;
    if (v > best) { best = v; thr = t; }
  }
  return thr;
}

/**
 * Trong ảnh đã làm phẳng, tìm dòng chữ (dải ngang đậm nhất).
 * xHint: [x0,x1] vùng ngang ưu tiên (dưới/trên mã vạch).
 * Trả về {x,y,w,h,ink} hoặc null.
 */
export function findTextBand(f, W, H, xHint) {
  const thr = Math.min(otsu(f), 190);
  const dark = (i) => f[i] < thr;
  const rows = new Float32Array(H);
  for (let y = 0; y < H; y++) {
    let n = 0;
    for (let x = 0; x < W; x++) if (dark(y * W + x)) n++;
    rows[y] = n;
  }
  const minRow = Math.max(2, W * 0.03);
  let best = null;
  for (let y = 0; y < H; ) {
    if (rows[y] < minRow) { y++; continue; }
    let y1 = y, s = 0;
    while (y1 < H && rows[y1] >= minRow) s += rows[y1++];
    if (!best || s > best.s) best = { y0: y, y1, s };
    y = y1;
  }
  if (!best || best.y1 - best.y0 < 4) return null;
  const bh = best.y1 - best.y0;
  // Độ đậm liên tục theo cột (không cắt ngưỡng cứng) để không bỏ sót chữ số in nhạt.
  const prof = new Float32Array(W);
  for (let x = 0; x < W; x++) {
    let s = 0;
    for (let y = best.y0; y < best.y1; y++) s += 255 - f[y * W + x];
    prof[x] = s / 255;
  }
  const r = Math.max(1, Math.round(bh / 6));
  const sm = new Float32Array(W);
  for (let x = 0; x < W; x++) {
    let s = 0, n = 0;
    for (let k = -r; k <= r; k++) if (x + k >= 0 && x + k < W) { s += prof[x + k]; n++; }
    sm[x] = s / n;
  }
  const sorted = Float32Array.from(sm).sort();
  const peak = sorted[Math.floor(W * 0.97)] || 1;
  const on = peak * 0.12;
  // Gom các cụm cột, cho phép khoảng trống <= 0.8·bh (khoảng cách giữa các chữ số)
  const clusters = [];
  let cur = null, gap = 0;
  for (let x = 0; x < W; x++) {
    if (sm[x] >= on) {
      if (!cur) cur = { x0: x, x1: x, s: 0 };
      cur.x1 = x; cur.s += sm[x]; gap = 0;
    } else if (cur && ++gap > bh * 0.8) { clusters.push(cur); cur = null; gap = 0; }
  }
  if (cur) clusters.push(cur);
  if (!clusters.length) return null;
  const [hx0, hx1] = xHint || [0, W];
  const score = (c) => c.s * (Math.min(c.x1, hx1) > Math.max(c.x0, hx0) ? 1 : 0.2);
  const c = clusters.reduce((a, b) => (score(b) > score(a) ? b : a));
  if (c.x1 - c.x0 < bh * 1.5) return null; // quá ngắn để là một dãy số
  return { x: c.x0, y: best.y0, w: c.x1 - c.x0 + 1, h: bh, ink: c.s };
}

/**
 * Đo chiều cao thật của mã vạch (dải vạch) trong ảnh xám đã cắt quanh mã.
 * Quét từ hàng giữa ra hai phía, giữ các hàng có năng lượng gradient ngang cao.
 */
export function barExtent(g, W, H, x0, x1, yc) {
  const e = new Float32Array(H);
  for (let y = 0; y < H; y++) {
    let s = 0;
    const row = y * W;
    for (let x = Math.max(1, x0); x < Math.min(W - 1, x1); x++) s += Math.abs(g[row + x + 1] - g[row + x - 1]);
    e[y] = s;
  }
  // làm mượt
  const sm = new Float32Array(H);
  for (let y = 0; y < H; y++) {
    let s = 0, n = 0;
    for (let k = -2; k <= 2; k++) if (y + k >= 0 && y + k < H) { s += e[y + k]; n++; }
    sm[y] = s / n;
  }
  let peak = 0, py = yc;
  for (let y = Math.max(0, yc - 3); y < Math.min(H, yc + 4); y++) if (sm[y] > peak) { peak = sm[y]; py = y; }
  const lim = peak * 0.4;
  let top = py, bot = py;
  while (top > 0 && sm[top - 1] > lim) top--;
  while (bot < H - 1 && sm[bot + 1] > lim) bot++;
  return { top, bot };
}
