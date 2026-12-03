// Worker: chạy bộ giải mã mã vạch mờ ngoài luồng giao diện.
import { deblurDecode } from "./deblur.js";

self.onmessage = (e) => {
  const { id, profile, candidates, opts } = e.data;
  let result = null, error = null;
  try {
    result = deblurDecode(profile, candidates, opts);
  } catch (err) {
    error = String(err && err.message || err);
  }
  self.postMessage({ id, result, error });
};
