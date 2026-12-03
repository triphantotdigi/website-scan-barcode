// Nhóm Web Worker cho bộ giải mã mã vạch mờ: tận dụng nhiều nhân CPU.
// Nếu trình duyệt không hỗ trợ module worker thì chạy trên luồng chính.
import { deblurDecode } from "./deblur.js";

const SIZE = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 2) - 1));
let workers = null;
let broken = false;
let nextId = 1;
const queue = [];
const jobs = new Map();

function spawn() {
  if (workers || broken) return;
  try {
    workers = Array.from({ length: SIZE }, () => {
      const w = new Worker(new URL("./deblur-worker.js", import.meta.url), { type: "module" });
      w.busy = false;
      w.onmessage = (e) => {
        const { id, result, error } = e.data;
        const job = jobs.get(id);
        jobs.delete(id);
        w.busy = false;
        if (job) error ? job.reject(new Error(error)) : job.resolve(result);
        pump();
      };
      w.onerror = (e) => {
        // worker hỏng (vd. không hỗ trợ module worker): chuyển sang luồng chính
        e.preventDefault();
        broken = true;
        for (const [id, job] of jobs) { jobs.delete(id); runLocal(job); }
        while (queue.length) runLocal(queue.shift());
      };
      return w;
    });
  } catch {
    broken = true;
    workers = null;
  }
}

function runLocal(job) {
  try {
    job.resolve(deblurDecode(job.profile, job.candidates, job.opts));
  } catch (e) {
    job.reject(e);
  }
}

function pump() {
  if (broken) { while (queue.length) runLocal(queue.shift()); return; }
  for (const w of workers) {
    if (!queue.length) return;
    if (w.busy) continue;
    const job = queue.shift();
    w.busy = true;
    jobs.set(job.id, job);
    w.postMessage({ id: job.id, profile: job.profile, candidates: job.candidates, opts: job.opts });
  }
}

/** Giải mã bất đồng bộ (song song khi có worker). */
export function decodeBlur(profile, candidates, opts = {}) {
  if (!profile || !candidates.length) return Promise.resolve(null);
  spawn();
  return new Promise((resolve, reject) => {
    const job = { id: nextId++, profile, candidates, opts, resolve, reject };
    if (broken) { setTimeout(() => runLocal(job)); return; }
    queue.push(job);
    pump();
  });
}
