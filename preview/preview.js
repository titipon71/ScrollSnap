/**
 * ScrollSnap Preview, Canvas Stitcher, Interactive Cropper & Native PDF Generator
 * นำเฟรมภาพทั้งหมดมาต่อกันอย่างแม่นยำ พร้อมเครื่องมือ Crop 8 ทิศทาง (Auto-scroll + Undo)
 * และรองรับการส่งออก PNG, JPG, Clipboard และ PDF (ทั้งแบบหน้าเดียวยาว และแบ่งหน้า A4)
 * เครื่องมือวาดบนภาพอยู่ใน draw.js และการลงสีของแต่ละชิ้นอยู่ใน shapes.js
 */

const pageTitleEl = document.getElementById('pageTitle');
const imageMetaEl = document.getElementById('imageMeta');
const canvas = document.getElementById('resultCanvas');
const canvasWrapper = document.getElementById('canvasWrapper');
const statusBanner = document.getElementById('statusBanner');
const zoomToggleBtn = document.getElementById('zoomToggleBtn');
const drawToggleBtn = document.getElementById('drawToggleBtn');
const cropToggleBtn = document.getElementById('cropToggleBtn');
const resetCropBtn = document.getElementById('resetCropBtn');
const copyBtn = document.getElementById('copyBtn');
const pdfModeSelect = document.getElementById('pdfModeSelect');
const downloadPdfBtn = document.getElementById('downloadPdfBtn');
const downloadJpgBtn = document.getElementById('downloadJpgBtn');
const downloadPngBtn = document.getElementById('downloadPngBtn');

// Crop UI elements
const cropOverlay = document.getElementById('cropOverlay');
const cropBox = document.getElementById('cropBox');
const cropSizeBadge = document.getElementById('cropSizeBadge');
const applyCropBtn = document.getElementById('applyCropBtn');
const cancelCropBtn = document.getElementById('cancelCropBtn');

let captureMeta = null;
let isActualSize = false;
let originalFullCanvas = null; // ภาพเต็มต้นฉบับ ไม่ถูกแก้เลย: การตัดและการวาดสร้างภาพใน canvas ใหม่จากใบนี้เสมอ
let pageScale = 1; // จำนวนพิกเซลของภาพต่อ 1 css px ของหน้าเว็บ
let totalFrameCount = 0;
let resolutionReducedFrom = null;
let isExportingPdf = false;
let toastTimer = null;

// สถานะของเครื่องมือ Crop (เก็บค่าในหน่วยพิกเซลจริงของ Canvas เพื่อให้แม่นยำแม้สลับซูมหรือย่อหน้าต่าง)
let cropState = {
  active: false,
  x: 0,
  y: 0,
  w: 0,
  h: 0,
  dragMode: null, // 'create' | 'move' | 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'
  startCanvasX: 0,
  startCanvasY: 0,
  initialRect: null,
  lastClientX: 0,
  lastClientY: 0
};

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(err);
    img.src = dataUrl;
  });
}

function showToast(text, duration = 2600) {
  clearTimeout(toastTimer); // ตัวจับเวลาของข้อความก่อนหน้าต้องไม่มาซ่อนข้อความนี้ก่อนเวลา
  statusBanner.textContent = text;
  statusBanner.classList.remove('hidden');
  toastTimer = setTimeout(() => {
    statusBanner.classList.add('hidden');
  }, duration);
}

/** ปุ่มดู/แก้/ส่งออกใช้ได้เมื่อมีภาพแล้วเท่านั้น (ก่อนหน้านั้น canvas ว่าง จะได้ไฟล์เปล่า) */
function setToolsEnabled(enabled) {
  for (const el of [zoomToggleBtn, drawToggleBtn, cropToggleBtn, copyBtn, pdfModeSelect, downloadPdfBtn, downloadJpgBtn, downloadPngBtn]) {
    el.disabled = !enabled;
  }
}

function updateImageMetaText(suffix = '') {
  const details = [];
  if (resolutionReducedFrom) {
    details.push(`ลดความละเอียดจาก ${resolutionReducedFrom} px`);
  }
  if (suffix) details.push(suffix);
  const extra = details.length ? ` • ${details.join(' • ')}` : '';
  imageMetaEl.textContent = `ขนาดภาพ: ${canvas.width.toLocaleString()} × ${canvas.height.toLocaleString()} px (${totalFrameCount} เฟรม${extra})`;
}

/**
 * เวลาเครื่องของผู้ใช้ในรูปแบบ YYYY-MM-DD-HH-mm-ss (ไม่ใช่ UTC ซึ่งในไทยช้ากว่าจริง 7 ชั่วโมง)
 */
function formatLocalTimestamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds())
  ].join('-');
}

/**
 * สร้างชื่อไฟล์ที่สะอาดและปลอดภัยสำหรับบันทึก
 */
function buildFileName(ext) {
  const rawTitle = (captureMeta && captureMeta.pageTitle) || 'scrollsnap';
  const cleanTitle =
    rawTitle
      .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200D\uFEFF]/g, '')
      .replace(/[\\/:*?"<>|#%&{}$!'`@+=]/g, '_')
      .replace(/\s+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 60) || 'scrollsnap';
  const dateStr = formatLocalTimestamp(new Date());
  return `${cleanTitle}_${dateStr}.${ext}`;
}

/**
 * ฟังก์ชันดาวน์โหลดไฟล์ที่เข้ากันได้กับทั้ง Chrome, Brave และ Edge
 * ป้องกันบั๊กของ Brave PDF Viewer ที่เปลี่ยนชื่อไฟล์จาก blob: URL เป็นรหัส UUID
 */
function triggerBlobDownload(blob, fileName) {
  // ใช้ application/octet-stream เพื่อบังคับให้เบราว์เซอร์ดาวน์โหลดไฟล์โดยตรงตามชื่อ fileName
  // ไม่ให้ Built-in PDF Handler ของ Brave เข้ามาแทรกแซงและตัดชื่อไฟล์ทิ้งเป็น UUID
  const safeFile = new File([blob], fileName, { type: 'application/octet-stream' });
  const url = URL.createObjectURL(safeFile);
  const a = document.createElement('a');
  a.style.display = 'none';
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 60000);
}

const MAX_CANVAS_DIMENSION = 32700;
// Chrome จำกัดพื้นที่ canvas ไว้ ~268M พิกเซล (16384²) เกินนี้ canvas จะว่างเปล่าและ toBlob คืน null
// เผื่อไว้เล็กน้อยต่ำกว่าขีดจำกัดจริง
const MAX_CANVAS_AREA = 268_000_000;

/**
 * อัตราย่อภาพ (≤ 1) ให้ canvas ไม่เกินทั้งความยาวต่อด้านและพื้นที่รวมที่เบราว์เซอร์รองรับ
 */
function computeOutputScale(width, height) {
  return Math.min(
    1,
    MAX_CANVAS_DIMENSION / width,
    MAX_CANVAS_DIMENSION / height,
    Math.sqrt(MAX_CANVAS_AREA / (width * height))
  );
}

/**
 * วางแผนว่าแต่ละเฟรมให้แถวใดของภาพผลลัพธ์ คิดเป็น pixel จริงในพิกัดของหน้าเว็บ:
 * เฟรมที่เลื่อนไป scrollTop มีแถวบนสุดอยู่ที่ round(scrollTop × scale) และใช้เฉพาะแถวที่เฟรมก่อนหน้ายังไม่มี
 * (ไม่บวกความสูงที่ปัดเศษแล้วต่อกัน ซึ่งทำให้คลาดสะสมที่ DPR ไม่เป็นจำนวนเต็ม)
 * ขอบของพื้นที่ crop ปัดเศษแบบเดียวกับที่เบราว์เซอร์วางขอบ element ลง pixel จริง
 * คืน { segments, width, height, gaps } — gaps คือช่วงที่ไม่มีเฟรมใดครอบ (ไม่ควรเกิด)
 */
function planSegments(frames, scaleX, scaleY) {
  // เผื่อค่าทศนิยมที่คลาดเล็กน้อย (เช่น 50 × 1.2499999 = 62.4999 ต้องได้ 63 แบบเดียวกับเบราว์เซอร์)
  const x = (v) => Math.round(v * scaleX + 1e-3);
  const y = (v) => Math.round(v * scaleY + 1e-3);
  const first = frames[0].cropRect;
  const width = x(first.x + first.width) - x(first.x);
  const origin = y(frames[0].scrollTop);
  const segments = [];
  const gaps = [];
  let end = 0;

  frames.forEach((f, frameIndex) => {
    const crop = f.cropRect;
    const top = y(crop.y);
    const rows = y(crop.y + crop.height) - top;
    const at = y(f.scrollTop) - origin; // แถวในภาพผลลัพธ์ของขอบบนเฟรมนี้
    if (at > end) gaps.push({ frameIndex, at: end, rows: at - end });
    const from = Math.max(at, end);
    const sh = at + rows - from;
    if (sh <= 0) return;
    segments.push({ frameIndex, sx: x(crop.x), sy: top + (from - at), sw: width, sh, dy: from });
    end = from + sh;
  });

  return { segments, width, height: end, gaps };
}

/**
 * นำชุดเฟรมภาพมาคำนวณระยะเลื่อนจริงและต่อกันลงบน HTML5 Canvas
 */
async function stitchFrames(data) {
  const frames = data.frames || [];
  if (frames.length === 0) {
    pageTitleEl.textContent = 'ไม่พบข้อมูลภาพที่แคป';
    return;
  }

  captureMeta = data;
  totalFrameCount = frames.length;
  pageTitleEl.textContent = data.pageTitle || 'ScrollSnap';

  const firstImg = await loadImage(frames[0].dataUrl);
  // ใช้ DPR ที่วัดจากหน้าเว็บตรงๆ เมื่อขนาดภาพสอดคล้องกับ DPR (ค่าหารจากขนาดภาพมีทศนิยมคลาดเล็กน้อย)
  const toScale = (ratio) => (data.dpr && Math.abs(ratio - data.dpr) < 0.01 ? data.dpr : ratio);
  const scaleX = toScale(firstImg.naturalWidth / (data.viewportWidth || firstImg.naturalWidth));
  const scaleY = toScale(firstImg.naturalHeight / (data.viewportHeight || firstImg.naturalHeight));

  const { segments, width: outputWidth, height: totalOutputHeight, gaps } = planSegments(frames, scaleX, scaleY);
  const missingRows = gaps.reduce((sum, gap) => sum + gap.rows, 0);
  if (missingRows) {
    console.warn('ScrollSnap: บางช่วงของหน้าไม่มีเฟรมใดแคปไว้', gaps);
  }

  const outputScale = computeOutputScale(outputWidth, totalOutputHeight);
  const outputWidthPx = Math.max(1, Math.floor(outputWidth * outputScale));
  const outputHeightPx = Math.max(1, Math.floor(totalOutputHeight * outputScale));

  canvas.width = outputWidthPx;
  canvas.height = outputHeightPx;

  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  for (const seg of segments) {
    if (seg.dy >= totalOutputHeight) break;
    const img = seg.frameIndex === 0 ? firstImg : await loadImage(frames[seg.frameIndex].dataUrl);
    const sourceHeight = Math.min(seg.sh, totalOutputHeight - seg.dy);
    const destY = Math.min(canvas.height, Math.round(seg.dy * outputScale));
    const destBottom = Math.min(
      canvas.height,
      Math.round((seg.dy + sourceHeight) * outputScale)
    );
    const destHeight = destBottom - destY;
    if (destHeight <= 0) continue;

    ctx.drawImage(
      img,
      seg.sx,
      seg.sy,
      seg.sw,
      sourceHeight,
      0,
      destY,
      canvas.width,
      destHeight
    );
  }

  // สำรองภาพต้นฉบับไว้ใน Offscreen Canvas สำหรับการตัด การวาด และการย้อนกลับ
  originalFullCanvas = document.createElement('canvas');
  originalFullCanvas.width = canvas.width;
  originalFullCanvas.height = canvas.height;
  originalFullCanvas.getContext('2d').drawImage(canvas, 0, 0);
  pageScale = scaleX * outputScale;
  doc = { view: fullView(), shapes: [] };

  resolutionReducedFrom = outputScale < 1
    ? `${outputWidth.toLocaleString()} × ${totalOutputHeight.toLocaleString()}`
    : null;
  updateImageMetaText();

  // รวมทุกคำเตือนไว้ในข้อความเดียว มิฉะนั้นอันหลังจะทับอันแรกทันที
  const warnings = [];
  if (data.truncatedReason) warnings.push(data.truncatedReason);
  if (missingRows > 2) {
    warnings.push(`บางช่วงของหน้าไม่ถูกแคป (${missingRows.toLocaleString()} แถว) จะเห็นเป็นแถบขาวในภาพ`);
  }
  if (resolutionReducedFrom) {
    const actualDimensions = `${canvas.width.toLocaleString()} × ${canvas.height.toLocaleString()}`;
    warnings.push(`ย่อภาพจาก ${resolutionReducedFrom} px เป็น ${actualDimensions} px ให้อยู่ในขนาดที่เบราว์เซอร์รองรับ`);
  }
  if (warnings.length) {
    showToast(warnings.map((text) => `⚠️ ${text}`).join('\n'), 3500 + 2500 * warnings.length);
  }
}

/* =========================================================
   สิ่งที่แก้บนภาพ: ส่วนที่ตัดไว้และชิ้นงานที่วาด พร้อมย้อนกลับ/ทำซ้ำ
   canvas คือผลลัพธ์จริงเสมอ ทุกการส่งออกอ่านจาก canvas นี้ จึงได้ภาพตรงกับที่เห็น
   ========================================================= */

// view = ส่วนของภาพเต็มที่แสดงอยู่, shapes = ชิ้นงานเรียงจากล่างขึ้นบน (ดู shapes.js) ทั้งคู่ไม่ถูกแก้ในที่
let doc = { view: null, shapes: [] };
let undoStack = [];
let redoStack = [];
let savedDoc = null; // สถานะล่าสุดที่บันทึกหรือคัดลอกออกไปแล้ว
let onDocChange = () => {}; // draw.js ใช้อัปเดตกรอบเลือกและแถบเครื่องมือ

function fullView() {
  return { x: 0, y: 0, w: originalFullCanvas.width, h: originalFullCanvas.height };
}

/** วาดพื้นที่ rect ลง ctx (พิกัดภาพเต็ม): ภาพต้นฉบับ แล้วทับด้วยชิ้นงานที่พาดผ่าน */
function paintArea(ctx, rect, shapes) {
  ctx.drawImage(originalFullCanvas, rect.x, rect.y, rect.w, rect.h, rect.x, rect.y, rect.w, rect.h);
  const inside = shapes.filter((s) => intersectBoxes(inkBox(s), rect));
  if (!inside.length) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.w, rect.h);
  ctx.clip();
  for (const s of inside) drawShape(ctx, s, originalFullCanvas);
  ctx.restore();
}

function repaint(area) {
  const rect = intersectBoxes(area, doc.view);
  if (!rect) return;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, -doc.view.x, -doc.view.y);
  paintArea(ctx, rect, doc.shapes);
}

/** แสดงสถานะ next โดยวาดใหม่เฉพาะส่วนที่ต่างจากเดิม (วาดภาพยาวใหม่ทั้งใบช้า) */
function showDoc(next) {
  const previous = doc;
  doc = next;
  if (next.view !== previous.view) {
    canvas.width = next.view.w;
    canvas.height = next.view.h;
    repaint(next.view);
    const isCropped = next.view.w < originalFullCanvas.width || next.view.h < originalFullCanvas.height;
    if (isCropped) resetCropBtn.classList.remove('hidden');
    else resetCropBtn.classList.add('hidden');
    updateImageMetaText(isCropped ? 'ตัดภาพแล้ว' : '');
  } else {
    const removed = previous.shapes.filter((s) => !next.shapes.includes(s));
    const added = next.shapes.filter((s) => !previous.shapes.includes(s));
    for (const s of [...removed, ...added]) repaint(inkBox(s));
  }
  onDocChange();
}

/** แก้เอกสาร (change = view และ/หรือ shapes ชุดใหม่) คืน false ถ้ายังแก้ไม่ได้ */
function editDoc(change) {
  if (isCanvasBusy()) return false;
  undoStack.push(doc);
  redoStack = [];
  showDoc({ ...doc, ...change });
  return true;
}

function undo() {
  if (!undoStack.length || isCanvasBusy()) return;
  redoStack.push(doc);
  showDoc(undoStack.pop());
}

function redo() {
  if (!redoStack.length || isCanvasBusy()) return;
  undoStack.push(doc);
  showDoc(redoStack.pop());
}

/* =========================================================
   ระบบ Interactive Image Cropper (8 ทิศทาง + Auto-Scroll + Undo)
   ========================================================= */

function getCanvasScale() {
  const rect = canvas.getBoundingClientRect();
  return {
    rect,
    scaleX: canvas.width / Math.max(1, rect.width),
    scaleY: canvas.height / Math.max(1, rect.height)
  };
}

function clientToCanvasCoords(clientX, clientY) {
  const { rect, scaleX, scaleY } = getCanvasScale();
  const rawX = (clientX - rect.left) * scaleX;
  const rawY = (clientY - rect.top) * scaleY;
  return {
    x: Math.max(0, Math.min(canvas.width, rawX)),
    y: Math.max(0, Math.min(canvas.height, rawY))
  };
}

function renderCropBox() {
  if (!cropState.active) return;
  const { rect, scaleX, scaleY } = getCanvasScale();
  if (!rect.width || !rect.height) return;

  const cssLeft = cropState.x / scaleX;
  const cssTop = cropState.y / scaleY;
  const cssWidth = cropState.w / scaleX;
  const cssHeight = cropState.h / scaleY;

  cropBox.style.left = `${cssLeft}px`;
  cropBox.style.top = `${cssTop}px`;
  cropBox.style.width = `${cssWidth}px`;
  cropBox.style.height = `${cssHeight}px`;

  const wPx = Math.max(1, Math.round(cropState.w));
  const hPx = Math.max(1, Math.round(cropState.h));
  cropSizeBadge.textContent = `${wPx.toLocaleString()} × ${hPx.toLocaleString()} px`;
}

function enterCropMode() {
  if (!canvas.width || !canvas.height) return;
  cropState.active = true;
  cropOverlay.classList.remove('hidden');
  cropToggleBtn.classList.add('active-tool');
  cropToggleBtn.textContent = '✂️ กำลังเลือกพื้นที่...';

  // สร้างกรอบเริ่มต้นครอบบริเวณที่ผู้ใช้กำลังมองเห็นอยู่ในหน้าจอปัจจุบัน (Viewport)
  const { rect, scaleX, scaleY } = getCanvasScale();
  const topbarHeight = 64;
  const visibleTopCss = Math.max(0, topbarHeight - rect.top);
  const visibleBottomCss = Math.min(rect.height, window.innerHeight - rect.top);
  const visibleHeightCss = Math.max(120, visibleBottomCss - visibleTopCss);
  // ซูม 100%: ภาพอาจกว้างกว่ากรอบที่เห็น ให้กรอบเริ่มต้น (และปุ่มตัดภาพ) อยู่ในส่วนที่เห็น
  const wrapperRect = canvasWrapper.getBoundingClientRect();
  const visibleLeft = Math.max(0, wrapperRect.left - rect.left) * scaleX;
  const visibleRight = Math.min(rect.width, wrapperRect.right - rect.left) * scaleX;

  const marginX = Math.round((visibleRight - visibleLeft) * 0.06);
  const startY = Math.round(visibleTopCss * scaleY + visibleHeightCss * scaleY * 0.08);
  const startH = Math.round(visibleHeightCss * scaleY * 0.82);

  cropState.x = Math.round(visibleLeft) + marginX;
  cropState.y = Math.max(0, Math.min(canvas.height - 60, startY));
  cropState.w = Math.max(60, Math.round(visibleRight - visibleLeft) - marginX * 2);
  cropState.h = Math.max(60, Math.min(canvas.height - cropState.y, startH));

  renderCropBox();
  showToast('💡 ลากมุม/ขอบเพื่อปรับขนาด หรือคลิก-ลากพื้นที่ใหม่ แล้วกด Enter เพื่อตัดภาพ', 3500);
}

function exitCropMode() {
  stopAutoScrollLoop();
  cropState.active = false;
  cropState.dragMode = null;
  cropOverlay.classList.add('hidden');
  cropToggleBtn.classList.remove('active-tool');
  cropToggleBtn.textContent = '✂️ ตัดภาพ (Crop)';
}

/** การสร้าง PDF อ่านภาพจาก canvas ทีละหน้า ถ้าภาพเปลี่ยนกลางทางไฟล์จะเสีย */
function isCanvasBusy() {
  if (isExportingPdf) showToast('⏳ กำลังสร้าง PDF กรุณารอให้เสร็จก่อนแก้ไขภาพ');
  return isExportingPdf;
}

function applyCrop() {
  if (!cropState.active || isCanvasBusy()) return;

  const sx = Math.max(0, Math.round(cropState.x));
  const sy = Math.max(0, Math.round(cropState.y));
  const sw = Math.min(canvas.width - sx, Math.round(cropState.w));
  const sh = Math.min(canvas.height - sy, Math.round(cropState.h));

  if (sw < 20 || sh < 20) {
    showToast('⚠️ กรอบขนาดเล็กเกินไป กรุณาลากเลือกพื้นที่ให้ใหญ่ขึ้น');
    return;
  }

  editDoc({ view: { x: doc.view.x + sx, y: doc.view.y + sy, w: sw, h: sh } });
  exitCropMode();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  showToast(`✂️ ตัดภาพขนาด ${sw.toLocaleString()} × ${sh.toLocaleString()} px เรียบร้อยแล้ว`);
}

function resetToOriginalImage() {
  if (!originalFullCanvas || isCanvasBusy()) return;
  exitCropMode();
  editDoc({ view: fullView() });
  showToast(
    doc.shapes.length
      ? '↩️ คืนภาพเต็มก่อนตัดแล้ว (สิ่งที่วาดไว้ยังอยู่ครบ)'
      : '↩️ คืนค่าภาพเต็มต้นฉบับเรียบร้อยแล้ว'
  );
}

function updateCropDragFromPointer(clientX, clientY) {
  if (!cropState.dragMode) return;
  const pt = clientToCanvasCoords(clientX, clientY);
  const dx = pt.x - cropState.startCanvasX;
  const dy = pt.y - cropState.startCanvasY;
  const init = cropState.initialRect;
  const minSize = 30;

  if (cropState.dragMode === 'create') {
    const x1 = Math.min(cropState.startCanvasX, pt.x);
    const y1 = Math.min(cropState.startCanvasY, pt.y);
    const x2 = Math.max(cropState.startCanvasX, pt.x);
    const y2 = Math.max(cropState.startCanvasY, pt.y);
    cropState.x = x1;
    cropState.y = y1;
    cropState.w = Math.max(minSize, x2 - x1);
    cropState.h = Math.max(minSize, y2 - y1);
  } else if (cropState.dragMode === 'move') {
    cropState.x = Math.max(0, Math.min(canvas.width - init.w, init.x + dx));
    cropState.y = Math.max(0, Math.min(canvas.height - init.h, init.y + dy));
  } else {
    let left = init.x;
    let top = init.y;
    let right = init.x + init.w;
    let bottom = init.y + init.h;
    const dir = cropState.dragMode;

    if (dir.includes('w')) {
      left = Math.max(0, Math.min(right - minSize, init.x + dx));
    }
    if (dir.includes('e')) {
      right = Math.min(canvas.width, Math.max(left + minSize, init.x + init.w + dx));
    }
    if (dir.includes('n')) {
      top = Math.max(0, Math.min(bottom - minSize, init.y + dy));
    }
    if (dir.includes('s')) {
      bottom = Math.min(canvas.height, Math.max(top + minSize, init.y + init.h + dy));
    }

    cropState.x = left;
    cropState.y = top;
    cropState.w = right - left;
    cropState.h = bottom - top;
  }

  renderCropBox();
}

let autoScrollRaf = null;

/**
 * เลื่อนหน้าให้เองขณะลากชิดขอบจอ จนกว่าจะเรียก stopAutoScrollLoop
 * pointer: object ที่มี lastClientX/lastClientY ล่าสุดของเมาส์, onScroll: เรียกหลังเลื่อนแต่ละครั้ง
 * from: จุดเริ่มลาก ถ้าระบุจะเลื่อนเฉพาะทิศที่ลากออกไปจริง (เริ่มวาดใกล้ขอบจอแล้วหน้าต้องไม่เลื่อนหนี)
 */
function startAutoScrollLoop(pointer, onScroll, from = null) {
  if (autoScrollRaf) return;
  const isHeading = (delta, moved) => !from || Math.sign(delta) * moved > 10;

  function step() {
    const edgeThreshold = 65;
    const maxSpeed = 22;
    const y = pointer.lastClientY;
    const vh = window.innerHeight;
    let scrollDelta = 0;

    if (y > vh - edgeThreshold) {
      const ratio = Math.min(1, (y - (vh - edgeThreshold)) / edgeThreshold);
      scrollDelta = Math.ceil(ratio * maxSpeed);
    } else if (y < edgeThreshold + 55) {
      const ratio = Math.min(1, (edgeThreshold + 55 - y) / (edgeThreshold + 55));
      scrollDelta = -Math.ceil(ratio * maxSpeed);
    }

    // ซูม 100%: ภาพที่กว้างกว่าหน้าต่างเลื่อนแนวนอนอยู่ใน canvasWrapper
    const view = canvasWrapper.getBoundingClientRect();
    const x = pointer.lastClientX;
    let sideDelta = 0;
    if (x > view.right - edgeThreshold) {
      sideDelta = Math.ceil(Math.min(1, (x - (view.right - edgeThreshold)) / edgeThreshold) * maxSpeed);
    } else if (x < view.left + edgeThreshold) {
      sideDelta = -Math.ceil(Math.min(1, (view.left + edgeThreshold - x) / edgeThreshold) * maxSpeed);
    }

    if (!isHeading(scrollDelta, y - from?.y)) scrollDelta = 0;
    if (!isHeading(sideDelta, x - from?.x)) sideDelta = 0;

    if (scrollDelta !== 0 || sideDelta !== 0) {
      window.scrollBy(0, scrollDelta);
      canvasWrapper.scrollLeft += sideDelta;
      onScroll();
    }

    autoScrollRaf = requestAnimationFrame(step);
  }

  autoScrollRaf = requestAnimationFrame(step);
}

function stopAutoScrollLoop() {
  if (autoScrollRaf) {
    cancelAnimationFrame(autoScrollRaf);
    autoScrollRaf = null;
  }
}

cropOverlay.addEventListener('mousedown', (e) => {
  if (!cropState.active || e.button !== 0) return;
  if (e.target.closest('#cropFloatingBar')) return;

  e.preventDefault();
  const pt = clientToCanvasCoords(e.clientX, e.clientY);
  cropState.startCanvasX = pt.x;
  cropState.startCanvasY = pt.y;
  cropState.lastClientX = e.clientX;
  cropState.lastClientY = e.clientY;
  cropState.initialRect = {
    x: cropState.x,
    y: cropState.y,
    w: cropState.w,
    h: cropState.h
  };

  const handle = e.target.closest('.crop-handle');
  if (handle && handle.dataset.dir) {
    cropState.dragMode = handle.dataset.dir;
  } else if (e.target.closest('#cropBox')) {
    cropState.dragMode = 'move';
  } else {
    cropState.dragMode = 'create';
    cropState.x = pt.x;
    cropState.y = pt.y;
    cropState.w = 1;
    cropState.h = 1;
    renderCropBox();
  }

  startAutoScrollLoop(cropState, () => updateCropDragFromPointer(cropState.lastClientX, cropState.lastClientY));
});

window.addEventListener('mousemove', (e) => {
  if (!cropState.active || !cropState.dragMode) return;
  cropState.lastClientX = e.clientX;
  cropState.lastClientY = e.clientY;
  updateCropDragFromPointer(e.clientX, e.clientY);
});

window.addEventListener('mouseup', () => {
  if (!cropState.dragMode) return;
  cropState.dragMode = null;
  stopAutoScrollLoop();
});

window.addEventListener('resize', () => {
  if (cropState.active) {
    renderCropBox();
  }
});

// ดักคีย์ลัด Enter (ยืนยันการตัด) และ Esc (ยกเลิกโหมด Crop)
window.addEventListener('keydown', (e) => {
  if (!cropState.active) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    applyCrop();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    exitCropMode();
  }
});

cropToggleBtn.addEventListener('click', () => {
  if (cropState.active) {
    exitCropMode();
  } else {
    enterCropMode();
  }
});

applyCropBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  applyCrop();
});

cancelCropBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  exitCropMode();
});

resetCropBtn.addEventListener('click', resetToOriginalImage);

/* =========================================================
   ระบบสร้างไฟล์ PDF มาตรฐาน (Single Long Page & Multi-page A4)
   ========================================================= */

function sliceCanvasToJpegBytes(sourceCanvas, sy, sh) {
  return new Promise((resolve, reject) => {
    const tempCanvas = document.createElement('canvas');
    tempCanvas.width = sourceCanvas.width;
    tempCanvas.height = sh;
    const ctx = tempCanvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, tempCanvas.width, tempCanvas.height);
    ctx.drawImage(
      sourceCanvas,
      0,
      sy,
      sourceCanvas.width,
      sh,
      0,
      0,
      sourceCanvas.width,
      sh
    );

    tempCanvas.toBlob(
      async (blob) => {
        if (!blob) {
          reject(new Error('ไม่สามารถแปลงภาพเป็น JPEG สำหรับ PDF ได้'));
          return;
        }
        const arrayBuf = await blob.arrayBuffer();
        resolve({
          bytes: new Uint8Array(arrayBuf),
          widthPx: tempCanvas.width,
          heightPx: tempCanvas.height
        });
      },
      'image/jpeg',
      0.92
    );
  });
}

function buildPdfBlobFromSlices(pageSlices) {
  const encoder = new TextEncoder();
  const chunks = [];
  let byteOffset = 0;

  function writeStr(str) {
    const bytes = encoder.encode(str);
    chunks.push(bytes);
    byteOffset += bytes.length;
  }

  function writeBytes(bytes) {
    chunks.push(bytes);
    byteOffset += bytes.length;
  }

  const totalObjects = 2 + pageSlices.length * 3;
  const xrefOffsets = new Array(totalObjects + 1).fill(0);

  writeStr('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n');

  xrefOffsets[1] = byteOffset;
  writeStr('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  const kidsRefs = pageSlices.map((_, i) => `${3 + i * 3} 0 R`).join(' ');
  xrefOffsets[2] = byteOffset;
  writeStr(`2 0 obj\n<< /Type /Pages /Kids [ ${kidsRefs} ] /Count ${pageSlices.length} >>\nendobj\n`);

  for (let i = 0; i < pageSlices.length; i++) {
    const slice = pageSlices[i];
    const pageObjId = 3 + i * 3;
    const contentObjId = 4 + i * 3;
    const imageObjId = 5 + i * 3;
    const imgName = `/Im${i + 1}`;

    const pw = slice.pageWidthPt.toFixed(2);
    const ph = slice.pageHeightPt.toFixed(2);
    const dw = slice.drawWidthPt.toFixed(2);
    const dh = slice.drawHeightPt.toFixed(2);
    const dy = slice.drawYPt.toFixed(2);

    const contentStream = `q\n${dw} 0 0 ${dh} 0 ${dy} cm\n${imgName} Do\nQ\n`;
    const contentBytes = encoder.encode(contentStream);

    xrefOffsets[pageObjId] = byteOffset;
    writeStr(
      `${pageObjId} 0 obj\n` +
        `<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 ${pw} ${ph} ] ` +
        `/Resources << /XObject << ${imgName} ${imageObjId} 0 R >> >> ` +
        `/Contents ${contentObjId} 0 R >>\n` +
        `endobj\n`
    );

    xrefOffsets[contentObjId] = byteOffset;
    writeStr(`${contentObjId} 0 obj\n<< /Length ${contentBytes.length} >>\nstream\n`);
    writeBytes(contentBytes);
    writeStr('\nendstream\nendobj\n');

    xrefOffsets[imageObjId] = byteOffset;
    writeStr(
      `${imageObjId} 0 obj\n` +
        `<< /Type /XObject /Subtype /Image /Width ${slice.widthPx} /Height ${slice.heightPx} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${slice.bytes.length} >>\n` +
        `stream\n`
    );
    writeBytes(slice.bytes);
    writeStr('\nendstream\nendobj\n');
  }

  const startXref = byteOffset;
  writeStr(`xref\n0 ${totalObjects + 1}\n`);
  writeStr('0000000000 65535 f \n');
  for (let objId = 1; objId <= totalObjects; objId++) {
    const offsetStr = String(xrefOffsets[objId]).padStart(10, '0');
    writeStr(`${offsetStr} 00000 n \n`);
  }

  writeStr(
    `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${startXref}\n%%EOF\n`
  );

  return new Blob(chunks, { type: 'application/pdf' });
}

async function exportToPdf(mode = 'single') {
  if (!canvas.width || !canvas.height || isExportingPdf) return;

  isExportingPdf = true;
  downloadPdfBtn.disabled = true;
  const originalText = downloadPdfBtn.textContent;
  downloadPdfBtn.textContent = '⏳ กำลังสร้าง PDF...';

  try {
    const pageSlices = [];
    const totalW = canvas.width;
    const totalH = canvas.height;

    if (mode === 'a4') {
      const a4WidthPt = 595.28;
      const a4HeightPt = 841.89;
      const sliceHeightPx = Math.max(100, Math.floor(totalW * (a4HeightPt / a4WidthPt)));

      for (let sy = 0; sy < totalH; sy += sliceHeightPx) {
        const sh = Math.min(sliceHeightPx, totalH - sy);
        const jpegSlice = await sliceCanvasToJpegBytes(canvas, sy, sh);
        const drawHeightPt = (sh / totalW) * a4WidthPt;
        const drawYPt = a4HeightPt - drawHeightPt;

        pageSlices.push({
          ...jpegSlice,
          pageWidthPt: a4WidthPt,
          pageHeightPt: a4HeightPt,
          drawWidthPt: a4WidthPt,
          drawHeightPt,
          drawYPt
        });
      }
    } else {
      const pageWidthPt = 800;
      const maxPageHeightPt = 14000;
      const maxSliceHeightPx = Math.floor(totalW * (maxPageHeightPt / pageWidthPt));

      for (let sy = 0; sy < totalH; sy += maxSliceHeightPx) {
        const sh = Math.min(maxSliceHeightPx, totalH - sy);
        const jpegSlice = await sliceCanvasToJpegBytes(canvas, sy, sh);
        const pageHeightPt = (sh / totalW) * pageWidthPt;

        pageSlices.push({
          ...jpegSlice,
          pageWidthPt,
          pageHeightPt,
          drawWidthPt: pageWidthPt,
          drawHeightPt: pageHeightPt,
          drawYPt: 0
        });
      }
    }

    const pdfBlob = buildPdfBlobFromSlices(pageSlices);
    triggerBlobDownload(pdfBlob, buildFileName('pdf'));
    savedDoc = doc;

    const modeLabel = mode === 'a4'
      ? `แบ่งหน้า A4 (${pageSlices.length} หน้า)`
      : pageSlices.length > 1
        ? `หน้าเดียวยาวเกินข้อจำกัด 14,000 pt จึงแบ่งอัตโนมัติเป็น ${pageSlices.length} หน้า`
        : 'หน้าเดียวยาว (1 หน้า)';
    showToast(`✅ บันทึกไฟล์ PDF (${modeLabel}) เรียบร้อยแล้ว`);
  } catch (err) {
    showToast('❌ เกิดข้อผิดพลาดในการสร้าง PDF: ' + err.message);
  } finally {
    isExportingPdf = false;
    downloadPdfBtn.disabled = false;
    downloadPdfBtn.textContent = originalText;
  }
}

// สลับโหมดซูม (พอดีหน้าจอ <-> ขนาดจริง 100%)
function toggleZoom() {
  if (cropState.active) return; // ขณะอยู่ในโหมด Crop ไม่ให้คลิกรูปสลับซูมโดยไม่ตั้งใจ
  isActualSize = !isActualSize;
  if (isActualSize) {
    canvasWrapper.classList.remove('fit-width');
    canvasWrapper.classList.add('actual-size');
    zoomToggleBtn.textContent = '📐 พอดีหน้าจอ';
  } else {
    canvasWrapper.classList.remove('actual-size');
    canvasWrapper.classList.add('fit-width');
    zoomToggleBtn.textContent = '🔍 ซูม 100%';
  }
}

zoomToggleBtn.addEventListener('click', () => {
  isActualSize = !isActualSize;
  if (isActualSize) {
    canvasWrapper.classList.remove('fit-width');
    canvasWrapper.classList.add('actual-size');
    zoomToggleBtn.textContent = '📐 พอดีหน้าจอ';
  } else {
    canvasWrapper.classList.remove('actual-size');
    canvasWrapper.classList.add('fit-width');
    zoomToggleBtn.textContent = '🔍 ซูม 100%';
  }
  if (cropState.active) {
    setTimeout(renderCropBox, 20);
  }
});

canvas.addEventListener('click', toggleZoom);

downloadPdfBtn.addEventListener('click', () => {
  const mode = pdfModeSelect ? pdfModeSelect.value : 'single';
  exportToPdf(mode);
});

// toBlob คืน null เมื่อ canvas ใหญ่เกินไปหรือหน่วยความจำไม่พอ — ต้องบอกผู้ใช้ ไม่ใช่เงียบ
const BLOB_FAILED_MESSAGE =
  '❌ ไม่สามารถสร้างไฟล์ภาพได้ (ภาพอาจใหญ่เกินไปหรือหน่วยความจำไม่พอ) ลองตัดภาพ (Crop) ให้เล็กลงแล้วลองใหม่';

downloadPngBtn.addEventListener('click', () => {
  const exported = doc;
  canvas.toBlob((blob) => {
    if (!blob) {
      showToast(BLOB_FAILED_MESSAGE, 6000);
      return;
    }
    triggerBlobDownload(blob, buildFileName('png'));
    savedDoc = exported;
    showToast('✅ บันทึกไฟล์ PNG เรียบร้อยแล้ว');
  }, 'image/png');
});

downloadJpgBtn.addEventListener('click', () => {
  const exported = doc;
  canvas.toBlob((blob) => {
    if (!blob) {
      showToast(BLOB_FAILED_MESSAGE, 6000);
      return;
    }
    triggerBlobDownload(blob, buildFileName('jpg'));
    savedDoc = exported;
    showToast('✅ บันทึกไฟล์ JPG เรียบร้อยแล้ว');
  }, 'image/jpeg', 0.92);
});

copyBtn.addEventListener('click', () => {
  const exported = doc;
  canvas.toBlob(async (blob) => {
    if (!blob) {
      showToast(BLOB_FAILED_MESSAGE, 6000);
      return;
    }
    try {
      await navigator.clipboard.write([
        new ClipboardItem({ 'image/png': blob })
      ]);
      savedDoc = exported;
      showToast('📋 คัดลอกภาพไปยัง Clipboard เรียบร้อยแล้ว!');
    } catch (err) {
      showToast('❌ ไม่สามารถคัดลอกลง Clipboard ได้: ' + err.message);
    }
  }, 'image/png');
});

document.addEventListener('DOMContentLoaded', async () => {
  // แต่ละการแคปมี key ของตัวเอง (background.js: saveAndOpenPreview)
  const captureKey = `capture:${new URLSearchParams(window.location.search).get('capture') || ''}`;
  const stored = await chrome.storage.local.get(captureKey);
  const data = stored && stored[captureKey];
  if (!data) {
    pageTitleEl.textContent = 'ไม่พบภาพที่แคปไว้ล่าสุด';
    imageMetaEl.textContent = 'กรุณากดแคปหน้าจอใหม่จากไอคอน Extension';
    return;
  }

  try {
    await stitchFrames(data);
    setToolsEnabled(canvas.width > 0 && totalFrameCount > 0);
  } catch (err) {
    pageTitleEl.textContent = 'เกิดข้อผิดพลาดในการรวมภาพ';
    imageMetaEl.textContent = err.message;
  } finally {
    chrome.storage.local.remove(captureKey); // ไม่ทิ้งภาพหน้าจอไว้ในเครื่อง ไม่ว่าต่อภาพสำเร็จหรือไม่
  }
});
