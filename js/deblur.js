// Giải mã Code 128 bị nhoè bằng cách "dựng lại và so khớp":
//  - lấy cấu hình độ sáng dọc theo mã vạch trong ảnh (profile 1 chiều);
//  - dựng mẫu vạch lý tưởng của một chuỗi, làm nhoè theo Gauss, so tương quan với profile;
//  - tối ưu từng ký hiệu (coordinate descent), rồi kiểm tra checksum của Code 128.
// Khi checksum khớp, kết quả đáng tin cậy dù mã vạch quá mờ để máy quét thường đọc được.
import { encodings, modules, PATTERNS } from "./code128.js";

const START_A = 103, START_B = 104, START_C = 105, STOP = 106, CODE_C = 99, CODE_B = 100, CODE_A = 101;

/**
 * Lấy profile độ sáng dọc theo mã vạch từ ảnh xám đã xoay cho vạch đứng (R).
 * Tự bù độ nghiêng của vạch, rồi thu về độ phân giải gốc (chia cho `scale`).
 * @param {Uint8ClampedArray} g ảnh xám R, RW×RH
 * @param {number} bx0 @param {number} bx1 vị trí ngang ước lượng của mã trong R
 * @param {number} top @param {number} bot chiều cao vạch trong R
 * @param {number} scale số pixel R ứng với 1 pixel ảnh gốc
 */
export function extractProfile(g, RW, RH, bx0, bx1, top, bot, scale) {
  const bw = bx1 - bx0, bh = bot - top;
  if (bw < 10 || bh < 6) return null;
  const x0 = Math.max(0, Math.floor(bx0 - 0.5 * bw)), x1 = Math.min(RW - 1, Math.ceil(bx1 + 0.5 * bw));
  const y0 = Math.round(top + 0.12 * bh), y1 = Math.round(bot - 0.12 * bh);
  const yc = (y0 + y1) / 2;
  const at = (x, y) => {
    if (x <= 0) return g[y * RW];
    if (x >= RW - 1) return g[y * RW + RW - 1];
    const xi = Math.floor(x), fx = x - xi;
    return g[y * RW + xi] * (1 - fx) + g[y * RW + xi + 1] * fx;
  };
  const rowsProfile = (ya, yb, slope) => {
    const p = new Float32Array(x1 - x0);
    for (let x = x0; x < x1; x++) {
      let s = 0;
      for (let y = ya; y < yb; y++) s += at(x + slope * (y - yc), y);
      p[x - x0] = s / Math.max(1, yb - ya);
    }
    return p;
  };
  // Độ nghiêng: so dịch chuyển giữa nửa trên và nửa dưới dải vạch.
  const ym = Math.round(yc);
  const pu = rowsProfile(y0, ym, 0), pl = rowsProfile(ym, y1, 0);
  let bestS = 0, bestC = -Infinity;
  const lim = Math.max(1, 0.15 * bh);
  for (let sft = -lim; sft <= lim; sft += 0.25) {
    let c = 0;
    for (let i = 0; i < pu.length; i++) {
      const j = i + sft;
      if (j < 0 || j >= pl.length - 1) continue;
      const ji = Math.floor(j), f = j - ji;
      c += (pu[i] - 128) * ((pl[ji] * (1 - f) + pl[ji + 1] * f) - 128);
    }
    if (c > bestC) { bestC = c; bestS = sft; }
  }
  const slope = bestS / Math.max(1, (y1 - y0) / 2);
  const p = rowsProfile(y0, y1, slope);
  // Thu về độ phân giải gốc
  const k = Math.max(1, scale);
  const n = Math.floor(p.length / k);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = i * k, b = a + k;
    let s = 0, w = 0;
    for (let j = Math.floor(a); j < Math.ceil(b) && j < p.length; j++) {
      const ww = Math.min(b, j + 1) - Math.max(a, j);
      s += p[j] * ww; w += ww;
    }
    out[i] = s / (w || 1);
  }
  return out;
}

/* ---------- dựng mẫu và so khớp ---------- */

const kernels = new Map();
function kernel(sigma) {
  const key = Math.round(sigma * 100);
  let k = kernels.get(key);
  if (!k) {
    const r = Math.max(1, Math.ceil(sigma * 3));
    k = new Float32Array(2 * r + 1);
    let s = 0;
    for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma)); s += k[i + r]; }
    for (let i = 0; i < k.length; i++) k[i] /= s;
    kernels.set(key, k);
  }
  return k;
}

class Fitter {
  constructor(profile) {
    this.p = profile;
    const n = (this.n = profile.length);
    this.cov = new Float32Array(n);
    this.out = new Float32Array(n);
    // Vùng mã vạch: quanh tâm, dừng khi gặp vùng phẳng (vùng yên tĩnh hai bên mã).
    const act = new Float32Array(n);
    for (let i = 1; i < n; i++) act[i] = Math.abs(profile[i] - profile[i - 1]);
    const sm = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0, c = 0;
      for (let k = -1; k <= 1; k++) if (i + k >= 0 && i + k < n) { s += act[i + k]; c++; }
      sm[i] = s / c;
    }
    const c0 = Math.floor(n * 0.3), c1 = Math.ceil(n * 0.7);
    let amax = 0;
    for (let i = c0; i < c1; i++) if (sm[i] > amax) amax = sm[i];
    const thr = amax * 0.15, quiet = Math.max(4, Math.round(n * 0.035));
    const walk = (from, dir) => {
      let run = 0, i = from, edge = from;
      for (; i >= 0 && i < n; i += dir) {
        if (sm[i] < thr) { if (++run >= quiet) break; }
        else { run = 0; edge = i; }
      }
      return edge;
    };
    const mid = Math.floor(n / 2);
    const L = walk(mid, -1), Rr = walk(mid, 1);
    let mn = Infinity, mx = -Infinity;
    for (let i = L; i <= Rr; i++) { if (profile[i] < mn) mn = profile[i]; if (profile[i] > mx) mx = profile[i]; }
    const t = (mn + mx) / 2;
    let l = L, r = Rr;
    while (l < Rr && profile[l] >= t) l++;
    while (r > L && profile[r] >= t) r--;
    this.l = l;
    this.r = r;
    this.i0 = Math.max(0, Math.floor(l - 4));
    this.i1 = Math.min(n, Math.ceil(r + 5));
    this.contrast = mx - mn;
  }

  /** Tương quan (đảo dấu: vạch tối) giữa profile và mẫu dựng từ mods. */
  corr(mods, o, wm, sigma) {
    const { n, cov, out, p, i0, i1 } = this;
    cov.fill(0);
    for (let k = 0; k < mods.length; k++) {
      if (!mods[k]) continue;
      const a = o + k * wm, b = a + wm;
      const xa = Math.max(0, Math.floor(a)), xb = Math.min(n, Math.ceil(b));
      for (let x = xa; x < xb; x++) cov[x] += Math.min(b, x + 1) - Math.max(a, x);
    }
    const ker = kernel(sigma), r = (ker.length - 1) >> 1;
    for (let x = i0; x < i1; x++) {
      let s = 0;
      for (let i = -r; i <= r; i++) { const xx = x + i; if (xx >= 0 && xx < n) s += cov[xx] * ker[i + r]; }
      out[x] = s;
    }
    let ma = 0, mb = 0;
    const m = i1 - i0;
    for (let i = i0; i < i1; i++) { ma += p[i]; mb += out[i]; }
    ma /= m; mb /= m;
    let sab = 0, saa = 0, sbb = 0;
    for (let i = i0; i < i1; i++) {
      const x = p[i] - ma, y = out[i] - mb;
      sab += x * y; saa += x * x; sbb += y * y;
    }
    return -sab / Math.sqrt(saa * sbb || 1);
  }

  /** Dựng mẫu đã làm nhoè (0..1) trên đoạn [i0, i1). */
  render(mods, o, wm, sigma) {
    this.corr(mods, o, wm, sigma);
    return this.out;
  }

  /** Tìm hình học (offset, độ rộng module, độ nhoè) tốt nhất cho mẫu. */
  fit(mods, around = null, fine = false) {
    const M = mods.length;
    let best = { c: -2 };
    const tryG = (o, wm, sigma) => {
      const c = this.corr(mods, o, wm, sigma);
      if (c > best.c) best = { c, o, wm, sigma };
    };
    if (around && fine) {
      // tinh chỉnh quanh nghiệm hiện có
      for (const dw of [-0.01, -0.005, 0, 0.005, 0.01]) {
        for (const d of [-0.5, -0.25, 0, 0.25, 0.5]) {
          for (const s of [0.85, 1, 1.18]) tryG(around.o + d * around.wm, around.wm * (1 + dw), around.sigma * s);
        }
      }
      return best;
    }
    // Dò thô. Vạch đầu/cuối mờ có thể làm biên đo được hụt vào trong, nên thử
    // cả neo theo biên trái lẫn biên phải, với độ dài mã từ 97% đến 112% độ dài đo được.
    const span0 = this.r - this.l + 1;
    for (let k = 0.97; k <= 1.121; k += 0.01) {
      const wm = (span0 * k) / M;
      for (const s of [0.8, 1.2, 1.7, 2.4]) {
        const sigma = s * wm;
        for (const d of [-1.5, -1, -0.5, 0, 0.5, 1, 1.5]) {
          tryG(this.l + d, wm, sigma);               // neo trái
          tryG(this.r + 1 + d - M * wm, wm, sigma);  // neo phải
        }
      }
    }
    return best;
  }
}

/* ---------- cấu trúc mã hoá ---------- */

/** Mô tả các vị trí ký hiệu thay đổi được, theo kiểu mã hoá của một chuỗi số. */
function familyOf(symbols) {
  if (symbols[0] === START_C) return "C";
  return symbols.includes(CODE_C) ? "BC" : "B";
}

function layoutOf(symbols) {
  // các ô cố định: start, ký hiệu chuyển bảng, stop. Ô dữ liệu: giá trị trong miền tương ứng.
  const slots = [];
  let set = symbols[0] === START_C ? "C" : "B";
  for (let i = 1; i < symbols.length - 2; i++) {
    const v = symbols[i];
    if (v === CODE_C && set !== "C") { set = "C"; continue; }
    if ((v === CODE_B || v === CODE_A) && set === "C") { set = "B"; continue; }
    slots.push({ i, kind: set === "C" ? "pair" : "digit" });
  }
  slots.push({ i: symbols.length - 2, kind: "check" });
  return slots;
}

const DOMAIN = {
  pair: Array.from({ length: 100 }, (_, i) => i),
  digit: Array.from({ length: 10 }, (_, i) => 16 + i),
  check: Array.from({ length: 103 }, (_, i) => i),
};

function checksum(symbols) {
  let s = symbols[0];
  for (let i = 1; i < symbols.length - 2; i++) s += i * symbols[i];
  return s % 103;
}

function textOf(symbols, slots) {
  let t = "";
  for (const s of slots) {
    if (s.kind === "pair") t += String(symbols[s.i]).padStart(2, "0");
    else if (s.kind === "digit") t += String(symbols[s.i] - 16);
  }
  return t;
}

/**
 * Giải mã mã vạch mờ, dùng các chuỗi ứng viên (từ OCR) làm mẫu khởi đầu để dò hình học.
 * @param {Float32Array} profile
 * @param {string[]} candidates các chuỗi số ứng viên, tốt nhất trước
 * @param {{thorough?:boolean}} opt thorough: dò lưới hình học (chậm hơn, cho mã khó)
 * @returns {null | {text:string, corr:number, freeOk:boolean}}
 */
export function deblurDecode(profile, candidates, { thorough = false } = {}) {
  if (!profile || !candidates.length) return null;
  const fwd = new Fitter(profile);
  if (fwd.contrast < 12 || fwd.r - fwd.l < 30) return null;
  const rev = new Fitter(Float32Array.from(profile).reverse());

  // A) Dò hình học cho từng (hướng đọc × kiểu mã hoá) bằng các ứng viên đầu.
  const trials = [];
  for (const t of candidates.slice(0, 3)) {
    for (const f of [fwd, rev]) {
      encodings(t).forEach((syms, enc) => trials.push({ f, enc, syms, g: f.fit(modules(syms)) }));
    }
  }
  trials.sort((a, b) => b.g.c - a.g.c);
  const structs = [];
  const seen = new Set();
  for (const tr of trials) {
    // Họ cấu trúc: toàn B / C trước / B trước. Ký hiệu start A/B và chuyển bảng A/B
    // do Viterbi tự chọn nên không cần tách riêng.
    const key = (tr.f === fwd) + "|" + familyOf(tr.syms);
    if (!seen.has(key)) { seen.add(key); structs.push(tr); }
    if (structs.length >= (thorough ? 3 : 2)) break;
  }

  const results = [];
  const finish = (f, syms, g) => {
    // tinh chỉnh hình học + giải mã có ràng buộc checksum, lặp tới khi ổn định
    for (let it = 0; it < 3; it++) {
      g = f.fit(modules(syms), g, true);
      const r = decodeAt(f, syms, g, true);
      if (!r) return null;
      const same = r.syms.every((v, i) => v === syms[i]);
      syms = r.syms;
      if (same && it > 0) {
        return { text: textOf(syms, layoutOf(syms)), corr: f.corr(modules(syms), g.o, g.wm, g.sigma), freeOk: r.freeOk };
      }
    }
    const r = decodeAt(f, syms, g, true);
    return r && { text: textOf(r.syms, layoutOf(r.syms)), corr: f.corr(modules(r.syms), g.o, g.wm, g.sigma), freeOk: r.freeOk };
  };

  // B) Đường nhanh: hình học dò từ ứng viên tốt nhất.
  for (const tr of structs) {
    const r = finish(tr.f, tr.syms, tr.g);
    if (r) results.push(r);
    if (r && r.freeOk && r.corr >= 0.96) return r;
  }

  // C) Đường kỹ: thử cả lưới hình học, mỗi điểm giải mã nhanh (không ràng buộc), giữ vài điểm tốt nhất.
  if (thorough) {
    for (const tr of structs) {
      const { f, syms } = tr;
      const M = modules(syms).length;
      const span0 = f.r - f.l + 1;
      const sig = tr.g.sigma / tr.g.wm;
      const grid = [];
      for (let k = 0.96; k <= 1.121; k += 0.012) {
        const wm = (span0 * k) / M;
        for (const sr of [sig * 0.8, sig, sig * 1.25]) {
          for (const d of [-1.5, -1, -0.5, 0, 0.5, 1, 1.5]) {
            for (const o of [f.l + d, f.r + 1 + d - M * wm]) {
              const g = { o, wm, sigma: sr * wm };
              const r = decodeAt(f, syms, g, false, 1);
              if (r) grid.push({ g, syms: r.syms, c: f.corr(modules(r.syms), o, wm, g.sigma) });
            }
          }
        }
      }
      grid.sort((a, b) => b.c - a.c);
      for (const cand of grid.slice(0, 3)) {
        const r = finish(f, cand.syms, cand.g);
        if (r) results.push(r);
      }
    }
  }
  results.sort((a, b) => (b.freeOk - a.freeOk) || (b.corr - a.corr));
  return results[0] || null;
}

const SYM_BITS = PATTERNS.map((w) => {
  const bits = [];
  for (let i = 0; i < w.length; i++) for (let k = 0; k < +w[i]; k++) bits.push(i % 2 === 0 ? 1 : 0);
  return bits;
});

/**
 * Giải mã tại một hình học cố định: ước lượng mô hình độ sáng từ mẫu hiện có,
 * giải mã, ước lượng lại độ sáng từ kết quả, giải mã lần nữa.
 */
function decodeAt(f, seedSyms, g, constrained, passes = 2) {
  let syms = seedSyms;
  let out = null;
  for (let pass = 0; pass < passes; pass++) {
    const inten = intensity(f, syms, g);
    if (!inten) return out;
    const pc = pairCosts(f, seedSyms, g, inten);
    const free = viterbiFree(pc);
    if (!constrained) { out = { syms: free, freeOk: false }; syms = free; continue; }
    const cons = viterbiChecksum(pc);
    if (!cons) return out;
    out = { syms: cons, freeOk: free.every((v, i) => v === cons[i]) };
    syms = cons;
  }
  return out;
}

/** Mô hình độ sáng p(x) = a + c·(x - xm) - b·m(x), bình phương tối thiểu theo mẫu syms. */
function intensity(f, syms, g) {
  const p = f.p, i0 = f.i0, i1 = f.i1;
  const m = f.render(modules(syms), g.o, g.wm, g.sigma);
  const xm = (i0 + i1) / 2;
  let s11 = 0, s12 = 0, s13 = 0, s22 = 0, s23 = 0, s33 = 0, t1 = 0, t2 = 0, t3 = 0;
  for (let x = i0; x < i1; x++) {
    const u = x - xm, w = -m[x];
    s11 += 1; s12 += u; s13 += w; s22 += u * u; s23 += u * w; s33 += w * w;
    t1 += p[x]; t2 += u * p[x]; t3 += w * p[x];
  }
  const sol = solve3([[s11, s12, s13], [s12, s22, s23], [s13, s23, s33]], [t1, t2, t3]);
  if (!sol || !(sol[2] > 0)) return null;
  return { a: sol[0], c: sol[1], b: sol[2], xm };
}

/**
 * Chi phí sai số theo từng cặp ký hiệu kề nhau (i, i+1), tính trên các điểm ảnh từ tâm
 * ký hiệu i tới tâm ký hiệu i+1. Độ nhoè nhỏ hơn nửa ký hiệu nên mỗi điểm ảnh chỉ phụ thuộc
 * hai ký hiệu kề nhau -> tổng sai số tách được, giải chính xác bằng Viterbi.
 */
function pairCosts(f, layoutSyms, g, inten) {
  const { o, wm, sigma } = g;
  const { a, b, c, xm } = inten;
  const S = layoutSyms.length;
  const slots = layoutOf(layoutSyms);
  const kindAt = new Map(slots.map((s) => [s.i, s.kind]));
  const domains = layoutSyms.map((v, i) => {
    if (kindAt.has(i)) return DOMAIN[kindAt.get(i)];
    if (i === 0 && (v === START_A || v === START_B)) return [START_A, START_B];
    if (v === CODE_A || v === CODE_B) return [CODE_A, CODE_B];
    return [v];
  });
  const p = f.p, i0 = f.i0, i1 = f.i1;
  const mstart = [];
  let acc = 0;
  for (let i = 0; i < S; i++) { mstart.push(acc); acc += SYM_BITS[layoutSyms[i]].length; }
  const centerPx = (i) => o + (mstart[i] + SYM_BITS[layoutSyms[i]].length / 2) * wm;
  const ker = kernel(sigma), kr = (ker.length - 1) >> 1;

  const resp = (k, xs) => {
    const a0 = o + k * wm, a1 = a0 + wm;
    const out = new Float32Array(xs.length);
    for (let t = Math.floor(a0); t < Math.ceil(a1); t++) {
      const cov = Math.min(a1, t + 1) - Math.max(a0, t);
      if (cov <= 0) continue;
      for (let q = 0; q < xs.length; q++) {
        const d = xs[q] - t;
        if (d >= -kr && d <= kr) out[q] += cov * ker[d + kr];
      }
    }
    return out;
  };

  const pair = [];
  for (let i = 0; i < S - 1; i++) {
    const xa = Math.max(i0, Math.ceil(centerPx(i) - 0.5));
    const xb = Math.min(i1, Math.ceil(centerPx(i + 1) - 0.5));
    const xs = [];
    for (let x = xa; x < xb; x++) xs.push(x);
    const n = xs.length;
    const r = xs.map((x) => p[x] - a - c * (x - xm));
    const respOf = (sym) => {
      const arr = [];
      for (let k = 0; k < SYM_BITS[layoutSyms[sym]].length; k++) arr.push(resp(mstart[sym] + k, xs));
      return arr;
    };
    const RA = respOf(i), RB = respOf(i + 1);
    const contrib = (R, v) => {
      const bits = SYM_BITS[v], out = new Float32Array(n);
      for (let k = 0; k < bits.length && k < R.length; k++) {
        if (!bits[k]) continue;
        const Rk = R[k];
        for (let q = 0; q < n; q++) out[q] += Rk[q];
      }
      for (let q = 0; q < n; q++) out[q] *= b;
      return out;
    };
    const DA = domains[i], DB = domains[i + 1];
    const Ru = DA.map((u) => { const cu = contrib(RA, u); for (let q = 0; q < n; q++) cu[q] += r[q]; return cu; });
    const Qv = DB.map((v) => contrib(RB, v));
    const nu = Ru.map((v) => dot(v, v)), nv = Qv.map((v) => dot(v, v));
    const cost = new Float64Array(DA.length * DB.length);
    for (let ui = 0; ui < DA.length; ui++) {
      for (let vi = 0; vi < DB.length; vi++) cost[ui * DB.length + vi] = nu[ui] + nv[vi] + 2 * dot(Ru[ui], Qv[vi]);
    }
    pair.push(cost);
  }
  return { pair, domains, S };
}

/** Viterbi có ràng buộc checksum: trạng thái (giá trị, tổng mod 103). */
function viterbiChecksum({ pair, domains, S }) {
  const checkIdx = S - 2;
  const weight = (i, v) => (i === 0 ? v : i * v);
  let cur = new Float64Array(domains[0].length * 103).fill(Infinity);
  const back = [];
  domains[0].forEach((v, vi) => { cur[vi * 103 + (weight(0, v) % 103)] = 0; });
  for (let i = 0; i < S - 1; i++) {
    const DA = domains[i], DB = domains[i + 1], cost = pair[i];
    const nxt = new Float64Array(DB.length * 103).fill(Infinity);
    const bp = new Int32Array(DB.length * 103).fill(-1);
    for (let ui = 0; ui < DA.length; ui++) {
      for (let s = 0; s < 103; s++) {
        const c0 = cur[ui * 103 + s];
        if (c0 === Infinity) continue;
        for (let vi = 0; vi < DB.length; vi++) {
          const v = DB[vi];
          let s2 = s;
          if (i + 1 === checkIdx) { if (v !== s) continue; }
          else if (i + 1 < checkIdx) s2 = (s + weight(i + 1, v)) % 103;
          const c1 = c0 + cost[ui * DB.length + vi];
          const k = vi * 103 + s2;
          if (c1 < nxt[k]) { nxt[k] = c1; bp[k] = ui * 103 + s; }
        }
      }
    }
    back.push(bp);
    cur = nxt;
  }
  let bestK = -1, bestC = Infinity;
  for (let k = 0; k < cur.length; k++) if (cur[k] < bestC) { bestC = cur[k]; bestK = k; }
  if (bestK < 0) return null;
  const syms = new Array(S);
  let k = bestK;
  for (let i = S - 1; i >= 0; i--) {
    syms[i] = domains[i][Math.floor(k / 103)];
    if (i > 0) k = back[i - 1][k];
  }
  return syms;
}

/** Viterbi không ràng buộc (nhanh). */
function viterbiFree({ pair, domains, S }) {
  let fc = new Float64Array(domains[0].length).fill(0);
  const fback = [];
  for (let i = 0; i < S - 1; i++) {
    const DA = domains[i], DB = domains[i + 1], cost = pair[i];
    const nxt = new Float64Array(DB.length).fill(Infinity), bp = new Int32Array(DB.length);
    for (let ui = 0; ui < DA.length; ui++) {
      for (let vi = 0; vi < DB.length; vi++) {
        const c1 = fc[ui] + cost[ui * DB.length + vi];
        if (c1 < nxt[vi]) { nxt[vi] = c1; bp[vi] = ui; }
      }
    }
    fback.push(bp);
    fc = nxt;
  }
  let fk = 0;
  for (let q = 1; q < fc.length; q++) if (fc[q] < fc[fk]) fk = q;
  const out = new Array(S);
  for (let i = S - 1; i >= 0; i--) { out[i] = domains[i][fk]; if (i > 0) fk = fback[i - 1][fk]; }
  return out;
}

function solve3(A, y) {
  const M = A.map((row, i) => [...row, y[i]]);
  for (let col = 0; col < 3; col++) {
    let piv = col;
    for (let r = col + 1; r < 3; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-9) return null;
    [M[col], M[piv]] = [M[piv], M[col]];
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const fct = M[r][col] / M[col][col];
      for (let q = col; q < 4; q++) M[r][q] -= fct * M[col][q];
    }
  }
  return [M[0][3] / M[0][0], M[1][3] / M[1][1], M[2][3] / M[2][2]];
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}
