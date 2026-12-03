import { CameraScanner, listCameras } from "./camera.js";
import { formatsFor, initZXing } from "./zxing.js";
import { loadImage, analyze, isHeicName } from "./photo.js";
import { buildXlsx } from "./xlsx.js";

const $ = (id) => document.getElementById(id);
const LS_ITEMS = "barcode-scanner.items.v1";
const LS_SETTINGS = "barcode-scanner.settings.v1";

/* ================= Trạng thái ================= */
const defaults = { formats: "all", minLen: "", maxLen: "", beep: true, vibrate: true, dup: false, ocr: true, ocrChars: "digits" };
const settings = { ...defaults, ...readJSON(LS_SETTINGS, {}) };
/** @type {{code:string, format:string, source:string, time:string}[]} */
let items = readItems();
const codeSet = new Set(items.map((i) => i.code));

function readJSON(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
const lsDel = (k) => { try { localStorage.removeItem(k); } catch {} };
function readItems() {
  const v = readJSON(LS_ITEMS, []);
  return Array.isArray(v) ? v.filter((i) => i && typeof i.code === "string") : [];
}
function saveItems() {
  try { localStorage.setItem(LS_ITEMS, JSON.stringify(items)); } catch {}
}
function saveSettings() {
  try { localStorage.setItem(LS_SETTINGS, JSON.stringify(settings)); } catch {}
}

// Mở trang ở 2 tab (hoặc app + trình duyệt): luôn lấy danh sách mới nhất, không ghi đè lên nhau
window.addEventListener("storage", (e) => {
  if (e.key === LS_ITEMS || e.key === null) {
    items = readItems();
    codeSet.clear();
    for (const i of items) codeSet.add(i.code);
    renderList();
  }
  if (e.key === LS_SETTINGS || e.key === null) {
    Object.assign(settings, defaults, readJSON(LS_SETTINGS, {}));
    syncSettingsForm();
  }
});

const SOURCE_LABEL = { camera: "Camera", barcode: "Ảnh · mã vạch", deblur: "Ảnh · mã vạch mờ", ocr: "Ảnh · OCR", manual: "Nhập tay" };

function lengthOk(code) {
  const min = parseInt(settings.minLen, 10), max = parseInt(settings.maxLen, 10);
  if (min && code.length < min) return false;
  if (max && code.length > max) return false;
  return true;
}

/** Thêm mã. Trả về "added" | "dup" | "skip". */
function addCode(code, format, source) {
  code = String(code).trim();
  if (!code) return "skip";
  if (!settings.dup && codeSet.has(code)) return "dup";
  const it = { code, format: format || "", source, time: new Date().toISOString() };
  items.push(it);
  codeSet.add(code);
  return "added";
}

/* ================= Danh sách ================= */
const listEl = $("list");
function renderList(highlightLast = 0) {
  const n = items.length;
  $("count").textContent = $("countTop").textContent = $("countBar").textContent = n;
  $("emptyMsg").hidden = n > 0;
  // mới nhất ở trên
  const frag = document.createDocumentFragment();
  for (let i = n - 1; i >= 0; i--) {
    const it = items[i];
    const li = document.createElement("li");
    if (i >= n - highlightLast) li.className = "new";
    li.innerHTML = `<span class="idx">${i + 1}</span><span class="code"></span><span class="src"></span><button class="del" title="Xoá" data-i="${i}">×</button>`;
    li.querySelector(".code").textContent = it.code;
    li.querySelector(".src").textContent = SOURCE_LABEL[it.source] || it.source;
    frag.appendChild(li);
  }
  listEl.replaceChildren(frag);
}
listEl.addEventListener("click", (e) => {
  const b = e.target.closest(".del");
  if (!b) return;
  const i = +b.dataset.i;
  const [removed] = items.splice(i, 1);
  if (removed && !items.some((x) => x.code === removed.code)) codeSet.delete(removed.code);
  saveItems();
  renderList();
});
$("btnClear").onclick = () => {
  if (!items.length) return;
  if (!confirm(`Xoá toàn bộ ${items.length} mã trong danh sách?`)) return;
  items = [];
  codeSet.clear();
  saveItems();
  renderList();
};
$("manualForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const inp = $("manualInput");
  // cho phép dán nhiều mã (mỗi dòng một mã)
  const codes = inp.value.split(/[\r\n\t,;]+/).map((s) => s.trim()).filter(Boolean);
  let added = 0, dup = 0;
  for (const c of codes) {
    const r = addCode(c, "", "manual");
    if (r === "added") added++; else if (r === "dup") dup++;
  }
  if (added) { saveItems(); renderList(added); feedback("ok"); }
  if (dup) { toast(`${dup} mã đã có trong danh sách`, true); if (!added) feedback("dup"); }
  inp.value = "";
  inp.focus();
});

/* ================= Copy / Excel ================= */
$("btnCopy").onclick = async () => {
  if (!items.length) return toast("Danh sách đang trống", true);
  const text = items.map((i) => i.code).join("\n");
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    try { ok = document.execCommand("copy"); } catch {}
    ta.remove();
  }
  toast(ok ? `Đã copy ${items.length} mã` : "Không copy được, hãy dùng Xuất Excel", !ok);
};

$("btnExcel").onclick = () => {
  if (!items.length) return toast("Danh sách đang trống", true);
  const rows = [["STT", "Mã", "Loại mã", "Nguồn", "Thời gian"]];
  items.forEach((it, i) => rows.push([
    String(i + 1), it.code, it.format, SOURCE_LABEL[it.source] || it.source, fmtTime(it.time),
  ]));
  const blob = buildXlsx(rows, [6, 24, 14, 16, 20]);
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  download(blob, `ma-vach-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.xlsx`);
  toast(`Đã xuất ${items.length} mã ra Excel`);
};

function fmtTime(iso) {
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function download(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

/* ================= Phản hồi: tiếng, rung, toast ================= */
let audioCtx = null;
function unlockAudio() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) audioCtx = new AC();
  }
  if (audioCtx && audioCtx.state === "suspended") audioCtx.resume();
}
function beep(freq, ms) {
  if (!settings.beep || !audioCtx) return;
  const o = audioCtx.createOscillator(), g = audioCtx.createGain();
  o.type = "square";
  o.frequency.value = freq;
  g.gain.value = 0.06;
  o.connect(g).connect(audioCtx.destination);
  const t = audioCtx.currentTime;
  g.gain.setValueAtTime(0.06, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + ms / 1000);
  o.start(t);
  o.stop(t + ms / 1000);
}
function feedback(kind) {
  const f = $("flash");
  f.className = "flash";
  void f.offsetWidth;
  f.className = "flash " + kind;
  if (kind === "ok") {
    beep(1800, 90);
    if (settings.vibrate && navigator.vibrate) navigator.vibrate(60);
  } else {
    beep(500, 120);
  }
}
let toastTimer;
function toast(msg, warn = false) {
  const t = $("toast");
  t.textContent = msg;
  t.className = "toast show" + (warn ? " warn" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = "toast"), 1800);
}
document.addEventListener("pointerdown", unlockAudio, { once: false, passive: true });

/* ================= Tabs ================= */
document.querySelectorAll(".tab").forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x === b));
    document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === "tab-" + b.dataset.tab));
    if (b.dataset.tab !== "camera" && (scanner.running || scanner.starting)) stopCamera();
  };
});

/* ================= Camera ================= */
const recent = new Map(); // mã -> thời điểm thấy gần nhất (tránh báo trùng liên tục)
const scanner = new CameraScanner({
  video: $("video"),
  overlay: $("overlay"),
  getFormats: () => formatsFor(settings.formats),
  onError() {
    stopCamera();
    toast("Camera gặp lỗi khi quét, hãy bật lại", true);
  },
  onCodes(codes) {
    const now = performance.now();
    let added = 0, dupShown = false;
    for (const { text, format } of codes) {
      const last = recent.get(text);
      recent.set(text, now);
      if (last && now - last < 2500) continue; // vẫn đang để mã trước camera
      if (!lengthOk(text)) continue;
      const r = addCode(text, format, "camera");
      if (r === "added") { added++; showLast(text); }
      else if (r === "dup" && !dupShown) {
        dupShown = true;
        feedback("dup");
        toast(`Đã có: ${text}`, true);
      }
    }
    if (added) {
      saveItems();
      renderList(added);
      feedback("ok");
      if (added > 1) toast(`Đã thêm ${added} mã`);
    }
  },
});

function showLast(code) {
  $("lastBox").hidden = false;
  $("lastCode").textContent = code;
}

const LS_CAM = "barcode-scanner.cam";
const cameraVisible = () => $("tab-camera").classList.contains("active") && !document.hidden;
let camReq = 0;
async function startCamera(deviceId) {
  unlockAudio();
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast("Trình duyệt không hỗ trợ camera (cần mở bằng https)", true);
    return;
  }
  const req = ++camReq;
  $("btnStart").disabled = true;
  $("btnStart").textContent = "Đang mở camera…";
  $("camSelect").disabled = true;
  try {
    let ok;
    try {
      ok = await scanner.start(deviceId);
    } catch (e) {
      // camera đã chọn không mở được (rút webcam, camera hồng ngoại, đổi mã thiết bị…):
      // quên lựa chọn đó và dùng camera sau mặc định
      if (deviceId && !(e && e.name === "NotAllowedError")) {
        lsDel(LS_CAM);
        toast("Không mở được camera đã chọn, chuyển sang camera mặc định", true);
        ok = await scanner.start(undefined);
      } else throw e;
    }
    if (!ok) return; // đã bị huỷ (bấm Dừng, đổi camera, chuyển tab…)
    if (!cameraVisible()) { stopCamera(); return; }
    // chỉ ghi nhớ camera người dùng chọn khi đã mở được
    if (deviceId && deviceId === pickedCam) lsSet(LS_CAM, scanner.currentDeviceId() || deviceId);
    torchOn = false;
    $("viewerEmpty").hidden = true;
    $("camControls").hidden = false;
    await setupCamControls();
  } catch (e) {
    if (req !== camReq) return;
    console.error(e);
    stopCamera();
    const msg = e && e.name === "NotAllowedError"
      ? "Bạn chưa cho phép dùng camera. Hãy cấp quyền trong cài đặt trình duyệt."
      : e && e.name === "NotReadableError"
        ? "Camera đang được ứng dụng khác dùng. Hãy đóng ứng dụng đó rồi thử lại."
        : "Không mở được camera: " + ((e && e.message) || e);
    toast(msg, true);
  } finally {
    if (req === camReq) {
      $("btnStart").disabled = false;
      $("btnStart").textContent = "Bật camera để quét";
      $("camSelect").disabled = false;
    }
  }
}
function stopCamera() {
  scanner.stop();
  torchOn = false;
  $("viewerEmpty").hidden = false;
  $("camControls").hidden = true;
}
let torchOn = false;
async function setupCamControls() {
  const caps = scanner.capabilities();
  $("btnTorch").hidden = !caps.torch;
  $("btnTorch").textContent = "🔦 Đèn";
  const zw = $("zoomWrap"), z = $("zoom");
  if (caps.zoom && caps.zoom.max > caps.zoom.min) {
    zw.hidden = false;
    z.min = caps.zoom.min;
    z.max = caps.zoom.max;
    z.step = caps.zoom.step || 0.1;
    z.value = scanner.track.getSettings().zoom || caps.zoom.min;
  } else zw.hidden = true;
  const cams = await listCameras().catch(() => []);
  const sel = $("camSelect");
  sel.hidden = cams.length < 2;
  const cur = scanner.currentDeviceId();
  sel.replaceChildren(...cams.map((c, i) => {
    const o = document.createElement("option");
    o.value = c.deviceId;
    o.textContent = c.label || `Camera ${i + 1}`;
    o.selected = c.deviceId === cur;
    return o;
  }));
}
$("btnStart").onclick = () => startCamera(lsGet(LS_CAM) || undefined);
$("btnStop").onclick = stopCamera;
$("btnTorch").onclick = async () => {
  if (!scanner.track) return;
  const next = !torchOn;
  try {
    await scanner.setTorch(next);
    torchOn = next;
    $("btnTorch").textContent = next ? "🔦 Tắt đèn" : "🔦 Đèn";
  } catch { toast("Không bật được đèn", true); }
};
$("zoom").oninput = (e) => { if (scanner.track) scanner.setZoom(+e.target.value).catch(() => {}); };
let pickedCam = null;
$("camSelect").onchange = (e) => {
  pickedCam = e.target.value;
  startCamera(e.target.value);
};
document.addEventListener("visibilitychange", () => {
  if (document.hidden && (scanner.running || scanner.starting)) stopCamera();
});

/* ================= Quét từ ảnh ================= */
let reviewItems = [];
let previewSrc = null;
let focusIdx = -1;

$("dropzone").addEventListener("click", (e) => {
  if (e.target.id !== "fileInput") { e.preventDefault(); $("fileInput").click(); }
});
$("fileInput").onchange = (e) => {
  const files = [...e.target.files];
  e.target.value = "";
  if (files.length) handleFiles(files);
};
const dz = $("dropzone");
dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("drag"); });
dz.addEventListener("dragleave", () => dz.classList.remove("drag"));
dz.addEventListener("drop", (e) => {
  e.preventDefault();
  dz.classList.remove("drag");
  const files = [...e.dataTransfer.files].filter(isImageFile);
  if (files.length) handleFiles(files);
});
// dán ảnh bằng Ctrl+V
document.addEventListener("paste", (e) => {
  if (!$("tab-photo").classList.contains("active")) return;
  const files = [...(e.clipboardData?.files || [])].filter(isImageFile);
  if (files.length) handleFiles(files);
});

// Trên Windows, file .HEIC thường có type rỗng nên xét thêm theo đuôi file
function isImageFile(f) {
  return f.type.startsWith("image/") || isHeicName(f);
}

let busy = false;
async function handleFiles(files) {
  if (busy) return toast("Đang xử lý ảnh trước, vui lòng chờ", true);
  busy = true;
  $("review").hidden = true;
  document.body.classList.remove("reviewing");
  $("progress").hidden = false;
  const all = [];
  const failed = [];
  let lastCanvas = null, lastError = null, ocrFailed = false;
  try {
    for (let f = 0; f < files.length; f++) {
      const prefix = files.length > 1 ? `Ảnh ${f + 1}/${files.length}: ` : "";
      setProgress(prefix + "Đang mở ảnh…", f / files.length);
      try {
        const src = await loadImage(files[f], (msg) => setProgress(prefix + msg, f / files.length));
        const opt = {
          formats: formatsFor(settings.formats),
          ocr: settings.ocr,
          whitelist: settings.ocrChars === "alnum" ? "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ" : "0123456789",
          minLen: Math.max(4, parseInt(settings.minLen, 10) || 4),
          fixedLen: fixedLength(),
          onProgress: (msg, frac) => setProgress(prefix + msg, (f + frac) / files.length),
        };
        const found = await analyze(src, opt);
        if (opt.ocrFailed) ocrFailed = true;
        for (const it of found) {
          if (!all.some((a) => a.text === it.text)) all.push({ ...it, file: f });
        }
        lastCanvas = src;
      } catch (e) {
        console.error(e);
        lastError = e;
        failed.push(files.length > 1 ? `${f + 1} (${files[f].name})` : files[f].name);
      }
    }
    if (failed.length === files.length) {
      toast("Lỗi khi xử lý ảnh: " + ((lastError && lastError.message) || lastError), true);
    } else {
      showReview(all, files.length === 1 ? lastCanvas : null);
      if (failed.length) toast("Không xử lý được ảnh " + failed.join(", "), true);
      else if (ocrFailed) toast("Không tải được bộ đọc chữ số (kiểm tra mạng): mã có viền vàng cần kiểm tra lại", true);
    }
  } finally {
    busy = false;
    $("progress").hidden = true;
  }
}
/** Độ dài cố định khi cài đặt "từ" = "đến" (ví dụ tem 9 số). */
function fixedLength() {
  const min = parseInt(settings.minLen, 10), max = parseInt(settings.maxLen, 10);
  return min && min === max ? min : 0;
}
function setProgress(msg, frac) {
  $("progressText").textContent = msg;
  $("progressBar").style.width = Math.round(frac * 100) + "%";
}

function needsCheck(it) {
  if (it.source === "barcode") return false;
  if (it.source === "deblur") return !it.verified || !!it.lengthMismatch || !!it.unchecked;
  return true; // chỉ có OCR: luôn nên nhìn lại
}

function showReview(found, canvas) {
  reviewItems = found.map((it) => ({
    ...it,
    include: lengthOk(it.text) && !(!settings.dup && codeSet.has(it.text)),
    already: codeSet.has(it.text),
  }));
  previewSrc = canvas;
  focusIdx = -1;
  $("review").hidden = false;
  document.body.classList.add("reviewing");
  const n = reviewItems.length;
  const nCheck = reviewItems.filter(needsCheck).length;
  $("reviewTitle").textContent = n ? `Tìm thấy ${n} mã` : "Không tìm thấy mã nào";
  $("reviewHint").textContent = n
    ? (nCheck
      ? `${nCheck} mã chưa chắc chắn (viền vàng): so với ảnh nhỏ và sửa nếu sai.`
      : "Kiểm tra nhanh rồi bấm “Thêm vào danh sách”.")
    : "Hãy chụp gần hơn, đủ sáng và giữ máy thẳng.";
  $("preview").parentElement.hidden = !canvas;
  // Chỉ hiện mã cần kiểm tra: mặc định bật khi phần lớn đã chắc chắn
  $("onlyCheckWrap").hidden = !nCheck || nCheck === n;
  $("onlyCheck").checked = nCheck > 0 && nCheck < n;
  $("onlyCheckLabel").textContent = `Chỉ hiện ${nCheck} mã cần kiểm tra (ẩn ${n - nCheck} mã đã chắc chắn)`;
  renderReview();
  drawPreview();
  $("review").scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderReview() {
  const ol = $("reviewList");
  ol.replaceChildren(...reviewItems.map((it, i) => {
    const li = document.createElement("li");
    li.className = "rv" + (needsCheck(it) ? " warn" : "") + (it.include ? "" : " off") + (i === focusIdx ? " focus" : "");
    li.hidden = $("onlyCheck").checked && !needsCheck(it);
    li.dataset.i = i;
    let badge;
    if (it.source === "barcode") badge = `<span class="badge ok">Mã vạch ✓</span>`;
    else if (it.source === "deblur" && !needsCheck(it)) badge = `<span class="badge ok" title="Giải mã từ mã vạch mờ, đã khớp checksum">Mã vạch mờ ✓</span>`;
    else if (it.source === "deblur" && it.verified && it.unchecked) badge = `<span class="badge warn" title="Không có OCR để đối chiếu dãy số">Mã vạch mờ · kiểm tra</span>`;
    else if (it.source === "deblur") badge = `<span class="badge warn">Ước lượng · kiểm tra</span>`;
    else badge = `<span class="badge warn">Chỉ OCR · kiểm tra</span>`;
    li.innerHTML = `
      <span class="num">#${i + 1}</span><input type="text" class="input" inputmode="text" spellcheck="false">
      <img alt="Ảnh mã #${i + 1}">
      <div class="meta"><label><input type="checkbox"> Thêm</label>${badge}</div>`;
    if (it.thumb) li.querySelector("img").src = it.thumb;
    const inp = li.querySelector("input[type=text]");
    inp.value = it.text;
    inp.oninput = () => { it.text = inp.value.trim(); it.edited = true; updateAddBtn(); };
    inp.onfocus = () => setFocus(i);
    const cb = li.querySelector("input[type=checkbox]");
    cb.checked = it.include;
    cb.onchange = () => { it.include = cb.checked; li.classList.toggle("off", !cb.checked); drawPreview(); updateAddBtn(); };
    li.querySelector("img").onclick = () => setFocus(i, true);
    if (it.already) li.querySelector(".meta").insertAdjacentHTML("beforeend", `<span class="badge warn">đã có</span>`);
    return li;
  }));
  updateAddBtn();
}
function updateAddBtn() {
  const n = reviewItems.filter((it) => it.include && it.text).length;
  $("btnAddAll").textContent = n ? `Thêm ${n} mã vào danh sách` : "Chưa chọn mã nào";
  $("btnAddAll").disabled = !n;
}
function setFocus(i, scroll) {
  focusIdx = i;
  document.querySelectorAll(".rv").forEach((el) => el.classList.toggle("focus", +el.dataset.i === i));
  drawPreview();
  if (scroll && previewSrc) $("preview").scrollIntoView({ behavior: "smooth", block: "center" });
}

function drawPreview() {
  const c = $("preview");
  if (!previewSrc) return;
  const k = Math.min(1, 1600 / Math.max(previewSrc.width, previewSrc.height));
  c.width = Math.round(previewSrc.width * k);
  c.height = Math.round(previewSrc.height * k);
  const ctx = c.getContext("2d");
  ctx.drawImage(previewSrc, 0, 0, c.width, c.height);
  const fs = Math.max(14, Math.round(c.width / 55));
  ctx.font = `700 ${fs}px system-ui, sans-serif`;
  ctx.textBaseline = "top";
  reviewItems.forEach((it, i) => {
    const b = it.box;
    const x = b.x * k, y = b.y * k, w = b.w * k, h = b.h * k;
    const color = !it.include ? "#94a3b8" : needsCheck(it) ? "#f59e0b" : "#16a34a";
    ctx.lineWidth = i === focusIdx ? 5 : 3;
    ctx.strokeStyle = i === focusIdx ? "#2563eb" : color;
    ctx.strokeRect(x - 3, y - 3, w + 6, h + 6);
    const label = String(i + 1);
    const tw = ctx.measureText(label).width + 8;
    ctx.fillStyle = ctx.strokeStyle;
    ctx.fillRect(x - 3, y - 3 - fs - 4, tw, fs + 4);
    ctx.fillStyle = "#fff";
    ctx.fillText(label, x + 1, y - 3 - fs - 2);
  });
}
$("preview").addEventListener("click", (e) => {
  if (!previewSrc) return;
  const c = $("preview");
  const r = c.getBoundingClientRect();
  const k = Math.min(1, 1600 / Math.max(previewSrc.width, previewSrc.height));
  const px = ((e.clientX - r.left) * c.width) / r.width / k;
  const py = ((e.clientY - r.top) * c.height) / r.height / k;
  const pick = (margin) => {
    let best = -1, bestD = Infinity;
    reviewItems.forEach((it, j) => {
      const b = it.box, m = margin(b);
      if (px < b.x - m || px > b.x + b.w + m || py < b.y - m || py > b.y + b.h + m) return;
      const d = Math.hypot(px - (b.x + b.w / 2), py - (b.y + b.h / 2));
      if (d < bestD) { bestD = d; best = j; }
    });
    return best;
  };
  let i = pick(() => 4 / k);
  if (i < 0) i = pick((b) => Math.max(b.w, b.h) * 0.3);
  if (i < 0) return;
  focusIdx = i;
  if ($("onlyCheck").checked && !needsCheck(reviewItems[i])) $("onlyCheck").checked = false;
  renderReview();
  drawPreview();
  const el = document.querySelector(`.rv[data-i="${i}"]`);
  if (el) {
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.querySelector("input[type=text]").focus({ preventScroll: true });
  }
});

$("onlyCheck").onchange = () => renderReview();

$("btnAddAll").onclick = () => {
  let added = 0, dup = 0;
  for (const it of reviewItems) {
    if (!it.include || !it.text) continue;
    const r = addCode(it.text, it.format, it.source);
    if (r === "added") added++; else if (r === "dup") dup++;
  }
  saveItems();
  renderList(added);
  toast(`Đã thêm ${added} mã` + (dup ? ` (bỏ qua ${dup} mã trùng)` : ""));
  $("review").hidden = true;
  document.body.classList.remove("reviewing");
  reviewItems = [];
  document.querySelector(".results").scrollIntoView({ behavior: "smooth" });
};
$("btnDiscard").onclick = () => {
  $("review").hidden = true;
  document.body.classList.remove("reviewing");
  reviewItems = [];
};

/* ================= Cài đặt ================= */
const bound = [];
const bind = (id, key, type = "value") => {
  const el = $(id);
  el[type] = settings[key];
  el.onchange = () => { settings[key] = el[type]; saveSettings(); };
  bound.push([el, key, type]);
};
function syncSettingsForm() {
  for (const [el, key, type] of bound) el[type] = settings[key];
}
bind("setFormats", "formats");
bind("setMinLen", "minLen");
bind("setMaxLen", "maxLen");
bind("setBeep", "beep", "checked");
bind("setVibrate", "vibrate", "checked");
bind("setDup", "dup", "checked");
bind("setOcr", "ocr", "checked");
bind("setOcrChars", "ocrChars");

/* ================= Khởi động ================= */
renderList();
initZXing().catch((e) => console.warn("ZXing", e));
