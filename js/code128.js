// Bộ mã hoá Code 128 (chỉ dùng để dựng lại mẫu vạch, đối chiếu với ảnh mờ).

// Độ rộng vạch/khoảng trắng của từng ký hiệu 0..106 (106 = Stop, 7 phần tử).
export const PATTERNS = (
  "212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 " +
  "221312 231212 112232 122132 122231 113222 123122 123221 223211 221132 " +
  "221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 " +
  "212123 212321 232121 111323 131123 131321 112313 132113 132311 211313 " +
  "231113 231311 112133 112331 132131 113123 113321 133121 313121 211331 " +
  "231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 " +
  "314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 " +
  "112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 " +
  "111242 121142 121241 114212 124112 124211 411212 421112 421211 212141 " +
  "214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 " +
  "114131 311141 411131 211412 211214 211232 2331112"
).split(" ");

const START_A = 103, START_B = 104, START_C = 105, STOP = 106;
const CODE_C = 99, CODE_B = 100, CODE_A = 101;

function valueB(ch) {
  const c = ch.charCodeAt(0);
  if (c < 32 || c > 127) throw new Error("ký tự ngoài bảng B");
  return c - 32;
}

/** Thêm checksum + stop, trả về danh sách ký hiệu. */
function finish(vals) {
  let sum = vals[0];
  for (let i = 1; i < vals.length; i++) sum += i * vals[i];
  return [...vals, sum % 103, STOP];
}

/**
 * Các cách mã hoá hợp lệ phổ biến của một chuỗi (máy in khác nhau chọn cách khác nhau).
 * @returns {number[][]} mỗi phần tử là dãy giá trị ký hiệu (đã có checksum + stop)
 */
export function encodings(text) {
  const out = [];
  const digits = /^\d+$/.test(text);
  // Toàn bộ bảng B
  try { out.push(finish([START_B, ...[...text].map(valueB)])); } catch { return out; }
  if (digits && text.length >= 2) {
    const pairs = (s) => s.match(/../g).map(Number);
    if (text.length % 2 === 0) {
      out.push(finish([START_C, ...pairs(text)]));
    } else {
      // C cho phần chẵn đầu, chuyển B/A cho chữ số cuối
      const head = pairs(text.slice(0, -1)), last = valueB(text.slice(-1));
      out.push(finish([START_C, ...head, CODE_B, last]));
      out.push(finish([START_C, ...head, CODE_A, last]));
      // B cho chữ số đầu, chuyển C cho phần còn lại
      out.push(finish([START_B, valueB(text[0]), CODE_C, ...pairs(text.slice(1))]));
      out.push(finish([START_A, valueB(text[0]), CODE_C, ...pairs(text.slice(1))]));
    }
  }
  return out;
}

/** Chuỗi module 0/1 (1 = vạch đen), không gồm vùng trắng hai bên. */
export function modules(symbols) {
  const m = [];
  for (const v of symbols) {
    const w = PATTERNS[v];
    for (let i = 0; i < w.length; i++) {
      const bar = i % 2 === 0 ? 1 : 0;
      for (let k = 0; k < +w[i]; k++) m.push(bar);
    }
  }
  return m;
}
