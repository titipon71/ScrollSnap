/**
 * เครื่องมือวาดบนภาพ: ลูกศร กรอบ ข้อความ ไฮไลต์ เบลอ พร้อมเลือก/ย้าย/ปรับขนาด/ย้อนกลับ
 *
 * ชิ้นที่กำลังลากแสดงบน draftCanvas (เล็กเท่าส่วนที่เห็นในจอ) แล้วลงภาพจริงครั้งเดียวตอนปล่อยเมาส์
 * เพราะแก้ canvas ของภาพยาวทีละเฟรมช้ามาก (ภาพ 1900 × 20000 px ใช้ราว 110 ms ต่อเฟรม)
 * ภาพจริงจึงมีแต่ชิ้นงานที่วาดเสร็จแล้วเสมอ แม้มีการส่งออกระหว่างลาก
 */

const topbar = document.querySelector('.topbar');
const drawLayer = document.getElementById('drawLayer');
const draftCanvas = document.getElementById('draftCanvas');
const selectionBox = document.getElementById('selectionBox');
const arrowEnds = [...drawLayer.querySelectorAll('.arrow-end')];
const drawToolbar = document.getElementById('drawToolbar');
const toolButtons = [...drawToolbar.querySelectorAll('[data-tool]')];
const colorButtons = [...drawToolbar.querySelectorAll('[data-color]')];
const sizeButtons = [...drawToolbar.querySelectorAll('[data-size]')];
const undoBtn = document.getElementById('undoBtn');
const redoBtn = document.getElementById('redoBtn');
const deleteShapeBtn = document.getElementById('deleteShapeBtn');
const drawDoneBtn = document.getElementById('drawDoneBtn');

const TOOL_KEYS = { KeyV: 'select', KeyA: 'arrow', KeyR: 'rect', KeyT: 'text', KeyH: 'highlight', KeyB: 'blur' };
const TEXT_PLACEHOLDER = 'พิมพ์ข้อความ';
const CLICK_SLOP = 4; // ลากไม่ถึงกี่ css px ถือว่าคลิก
const NOT_FOR_HIGHLIGHT = ['#111827', '#ffffff']; // ดำบังข้อความ ขาวมองไม่เห็น

let isDrawing = false;
let tool = 'arrow';
// สีและขนาดล่าสุดของแต่ละเครื่องมือ
const toolStyle = {
  arrow: { color: '#e11d48', size: 'm' },
  rect: { color: '#e11d48', size: 'm' },
  text: { color: '#e11d48', size: 'm' },
  highlight: { color: '#facc15', size: 'm' },
  blur: { color: '#111827', size: 'm' }
};
let selected = null; // ชิ้นงานใน doc.shapes ที่เลือกอยู่
let drag = null; // { pointerId, before, after, make, from, lastClientX, lastClientY }
let editor = null; // { el, shape, existing } กล่องข้อความที่กำลังพิมพ์

/* ---------- พิกัด ---------- */

/** จำนวนพิกเซลของภาพต่อ 1 css px บนจอ */
const imagePerScreenPx = () => canvas.width / Math.max(1, canvas.getBoundingClientRect().width);

function toImagePoint(clientX, clientY) {
  const p = clientToCanvasCoords(clientX, clientY);
  return { x: p.x + doc.view.x, y: p.y + doc.view.y };
}

/** ชิ้นบนสุดที่จุด p (คลิกกลางกรอบเปล่าถือว่าเลือกกรอบนั้น ถ้าไม่มีชิ้นอื่นอยู่ตรงนั้น) */
function shapeAt(p, shapes = doc.shapes) {
  const slack = 6 * imagePerScreenPx();
  return (
    shapes.findLast((s) => isOnShape(s, p, slack)) ||
    shapes.findLast((s) => s.type === 'rect' && isInBox(shapeBox(s), p)) ||
    null
  );
}

const textAt = (p) => shapeAt(p, doc.shapes.filter((s) => s.type === 'text'));

/**
 * ชิ้นที่จะถูกย้ายถ้าเริ่มลากที่จุด p: เครื่องมือวาดไม่ย้ายชิ้นที่เพิ่งวาด (ยกเว้นข้อความ)
 * จึงวาดหรือเบลอต่อกันได้แม้เริ่มทับหรือชิดชิ้นเดิม
 */
function movableAt(p) {
  if (tool === 'select') {
    const isOnSelected = selected && isOnShape(selected, p, 6 * imagePerScreenPx());
    return isOnSelected ? selected : shapeAt(p);
  }
  return selected?.type === 'text' && isInBox(shapeBox(selected), p) ? selected : null;
}

function newShape(type, start, p) {
  // ภาพที่กว้างมากมักถูกดูแบบย่อ เส้นจึงหนาตามความกว้างภาพด้วย
  const style = { ...toolStyle[type], unit: Math.max(pageScale, doc.view.w / 1400) };
  if (type === 'arrow') return { type, ...style, x1: start.x, y1: start.y, x2: p.x, y2: p.y };
  if (type === 'text') return { type, ...style, x: start.x, y: start.y, text: '' };
  return resizeShape({ type, ...style, x: start.x, y: start.y, w: 0, h: 0 }, 'se', p);
}

/* ---------- การแสดงผลระหว่างแก้ ---------- */

/** แสดงชิ้นที่กำลังแก้: ปิดของเดิม (before) ด้วยภาพที่อยู่ข้างใต้ แล้ววาดของใหม่ (after) */
function renderDraft(before, after) {
  const stage = canvas.getBoundingClientRect();
  const frame = canvasWrapper.getBoundingClientRect();
  const left = Math.max(0, frame.left);
  const seen = intersectBoxes(
    { x: stage.left, y: stage.top, w: stage.width, h: stage.height },
    { x: left, y: 0, w: Math.min(window.innerWidth, frame.right) - left, h: window.innerHeight }
  );
  if (!seen) return clearDraft();

  const ratio = window.devicePixelRatio;
  const width = Math.ceil(seen.w * ratio);
  const height = Math.ceil(seen.h * ratio);
  draftCanvas.classList.remove('hidden');
  draftCanvas.style.left = `${seen.x - stage.left}px`;
  draftCanvas.style.top = `${seen.y - stage.top}px`;
  draftCanvas.style.width = `${width / ratio}px`;
  draftCanvas.style.height = `${height / ratio}px`;
  if (draftCanvas.width !== width) draftCanvas.width = width;
  if (draftCanvas.height !== height) draftCanvas.height = height;

  const perPixel = imagePerScreenPx();
  const scale = ratio / perPixel;
  const area = {
    x: doc.view.x + (seen.x - stage.left) * perPixel,
    y: doc.view.y + (seen.y - stage.top) * perPixel,
    w: width / scale,
    h: height / scale
  };
  const ctx = draftCanvas.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.setTransform(scale, 0, 0, scale, -area.x * scale, -area.y * scale);
  const others = doc.shapes.filter((s) => s !== before);
  const cover = (s, shapes) => {
    const rect = intersectBoxes(inkBox(s), area);
    if (rect) paintArea(ctx, rect, shapes);
  };
  if (before) cover(before, others);
  if (after?.type === 'highlight') cover(after, [...others, after]); // สีไฮไลต์ต้องผสมกับภาพข้างใต้
  else if (after) drawShape(ctx, after, originalFullCanvas);
}

function clearDraft() {
  draftCanvas.classList.add('hidden');
}

/** วางกรอบเลือกเป็น % ของภาพ จึงตรงตำแหน่งเสมอแม้สลับซูมหรือปรับขนาดหน้าต่าง */
function placeSelection(shape) {
  const { view } = doc;
  const isArrow = shape?.type === 'arrow';
  const at = (el, p) => {
    el.style.left = `${((p.x - view.x) / view.w) * 100}%`;
    el.style.top = `${((p.y - view.y) / view.h) * 100}%`;
  };
  selectionBox.classList.toggle('hidden', !shape || isArrow);
  // ไฮไลต์มักวาดทีละบรรทัดติดกัน จุดจับจึงแสดงเฉพาะตอนใช้เครื่องมือเลือก ไม่ให้ขวางบรรทัดถัดไป
  const noResize = shape?.type === 'text' || (shape?.type === 'highlight' && tool !== 'select');
  selectionBox.classList.toggle('no-resize', noResize);
  for (const end of arrowEnds) end.classList.toggle('hidden', !isArrow);
  if (isArrow) {
    at(arrowEnds[0], { x: shape.x1, y: shape.y1 });
    at(arrowEnds[1], { x: shape.x2, y: shape.y2 });
  } else if (shape) {
    const box = shapeBox(shape);
    at(selectionBox, box);
    selectionBox.style.width = `${(box.w / view.w) * 100}%`;
    selectionBox.style.height = `${(box.h / view.h) * 100}%`;
  }
}

function refreshDrawUi() {
  if (selected && !doc.shapes.includes(selected)) selected = null; // ถูกย้อนกลับหรือลบไปแล้ว
  placeSelection(editor ? null : selected);

  const type = editor ? 'text' : selected?.type || tool;
  const style = editor?.shape || selected || toolStyle[tool];
  for (const b of toolButtons) b.setAttribute('aria-pressed', b.dataset.tool === tool);
  for (const b of colorButtons) {
    b.disabled =
      !style || type === 'blur' || (type === 'highlight' && NOT_FOR_HIGHLIGHT.includes(b.dataset.color));
    b.setAttribute('aria-pressed', !b.disabled && b.dataset.color === style.color);
  }
  for (const b of sizeButtons) {
    b.disabled = !style || type === 'highlight';
    b.setAttribute('aria-pressed', !b.disabled && b.dataset.size === style.size);
  }
  undoBtn.disabled = !undoStack.length;
  redoBtn.disabled = !redoStack.length;
  deleteShapeBtn.disabled = !selected;
}
onDocChange = refreshDrawUi;

/* ---------- การแก้เอกสาร ---------- */

function select(shape) {
  selected = shape;
  refreshDrawUi();
}

/** แทน before ด้วย after ในลำดับชั้นเดิม (before = null คือเพิ่มใหม่, after = null คือลบ) แล้วเลือก after */
function replaceShape(before, after) {
  const shapes = before
    ? doc.shapes.flatMap((s) => (s !== before ? [s] : after ? [after] : []))
    : [...doc.shapes, after];
  if (editDoc({ shapes })) select(after);
}

function setStyle(change) {
  const type = editor ? 'text' : selected?.type || tool;
  Object.assign(toolStyle[type], change);
  if (editor) {
    editor.shape = { ...editor.shape, ...change };
    placeEditor();
  } else if (selected && Object.keys(change).some((key) => selected[key] !== change[key])) {
    replaceShape(selected, { ...selected, ...change });
  }
  refreshDrawUi();
}

function setTool(next) {
  finishText();
  tool = next;
  drawLayer.style.cursor = toolCursor();
  select(tool === 'select' ? selected : null);
}

const toolCursor = () => ({ select: 'default', text: 'text' })[tool] || 'crosshair';

/* ---------- เมาส์และนิ้ว ---------- */

drawLayer.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || drag || e.target === editor?.el) return;
  if (editor) {
    finishText(); // คลิกนอกกล่องข้อความ = พิมพ์เสร็จ
    return;
  }
  if (isCanvasBusy()) return;

  const start = toImagePoint(e.clientX, e.clientY);
  const { handle } = e.target.dataset;
  if (!handle) select(movableAt(start));

  const before = selected;
  let make = null; // สร้างชิ้นงานตามตำแหน่งเมาส์
  if (handle) make = (p) => resizeShape(before, handle, p);
  else if (before) make = (p) => moveShape(before, p.x - start.x, p.y - start.y);
  else if (tool !== 'select' && tool !== 'text') make = (p) => newShape(tool, start, p);

  drag = {
    pointerId: e.pointerId,
    before,
    after: null,
    make,
    from: { x: e.clientX, y: e.clientY },
    lastClientX: e.clientX,
    lastClientY: e.clientY
  };
  drawLayer.setPointerCapture(e.pointerId);
  if (make) startAutoScrollLoop(drag, updateDrag, drag.from);
});

function updateDrag() {
  if (!drag?.make) return;
  const { lastClientX: x, lastClientY: y, from } = drag;
  if (!drag.after && Math.hypot(x - from.x, y - from.y) < CLICK_SLOP) return;
  drag.after = drag.make(toImagePoint(x, y));
  renderDraft(drag.before, drag.after);
  placeSelection(drag.before && drag.after);
}

function stopDrag() {
  stopAutoScrollLoop();
  drag = null;
  clearDraft();
  refreshDrawUi();
}

drawLayer.addEventListener('pointermove', (e) => {
  if (drag) {
    if (e.pointerId !== drag.pointerId) return;
    drag.lastClientX = e.clientX;
    drag.lastClientY = e.clientY;
    updateDrag();
    return;
  }
  if (editor) return;
  drawLayer.style.cursor = movableAt(toImagePoint(e.clientX, e.clientY)) ? 'move' : toolCursor();
});

drawLayer.addEventListener('pointerup', (e) => {
  if (!drag || e.pointerId !== drag.pointerId) return;
  drag.lastClientX = e.clientX;
  drag.lastClientY = e.clientY;
  updateDrag();
  const { before, after } = drag;
  stopDrag();
  if (after) {
    replaceShape(before, after);
  } else if (tool === 'text') {
    const p = toImagePoint(e.clientX, e.clientY);
    openEditor(textAt(p), p);
  }
});

// ลากค้างแล้วหลุดกลางทาง (เบราว์เซอร์แย่งนิ้วไปเลื่อนหน้า, มีหน้าต่างอื่นแทรก): ยกเลิก ภาพจริงยังไม่ถูกแก้
drawLayer.addEventListener('lostpointercapture', (e) => {
  if (e.pointerId === drag?.pointerId) stopDrag();
});

drawLayer.addEventListener('dblclick', (e) => {
  if (editor || isCanvasBusy()) return;
  const text = textAt(toImagePoint(e.clientX, e.clientY));
  if (text) openEditor(text);
});

// เลื่อนหน้าด้วยล้อเมาส์ระหว่างลาก: เนื้อหาใต้เมาส์เปลี่ยน แม้เมาส์อยู่ที่เดิม
window.addEventListener('scroll', () => {
  if (drag) updateDrag();
  else if (editor?.existing) renderDraft(editor.existing, null);
}, true);

/* ---------- ข้อความ ---------- */

/** เปิดกล่องพิมพ์: แก้ข้อความเดิม (existing) หรือเริ่มข้อความใหม่ที่จุด p */
function openEditor(existing, p) {
  let shape = existing;
  if (!shape) {
    shape = newShape('text', p);
    shape = moveShape(shape, 0, -textLayout(shape).lineHeight / 2); // กลางบรรทัดอยู่ตรงที่คลิก
  }
  const el = document.createElement('textarea');
  el.className = 'draw-editor';
  el.spellcheck = false;
  el.placeholder = TEXT_PLACEHOLDER;
  el.setAttribute('aria-label', 'ข้อความบนภาพ');
  el.value = shape.text;
  editor = { el, shape, existing };
  el.addEventListener('input', () => {
    editor.shape = { ...editor.shape, text: el.value.replaceAll('\t', '    ') };
    placeEditor();
  });
  el.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
      e.preventDefault();
      e.stopPropagation(); // Esc ที่จบการพิมพ์ต้องไม่ปิดเครื่องมือวาดไปด้วย
      finishText();
    }
  });
  if (existing) renderDraft(existing, null);
  drawLayer.append(el);
  placeEditor();
  refreshDrawUi();
  el.focus({ preventScroll: true });
}

/** จัดกล่องพิมพ์ให้ตรงกับตำแหน่งที่ข้อความจะลงภาพ ข้อความที่จะล้นขอบภาพถูกเลื่อนกลับเข้ามา */
function placeEditor() {
  const { el } = editor;
  const { view } = doc;
  const box = shapeBox(editor.shape);
  const hint = shapeBox({ ...editor.shape, text: TEXT_PLACEHOLDER });
  const shift = (at, length, from, room) => Math.max(from, Math.min(at, from + room - length)) - at;
  const dx = shift(box.x, box.w, view.x, view.w);
  const dy = shift(box.y, box.h, view.y, view.h);
  if (dx || dy) editor.shape = moveShape(editor.shape, dx, dy);

  const { shape } = editor;
  const screenPerImage = 1 / imagePerScreenPx();
  const outline = outlineColor(shape.color);
  const r = fontSize(shape) * 0.07;
  Object.assign(el.style, {
    left: `${(shape.x - view.x) * screenPerImage}px`,
    top: `${(shape.y - view.y) * screenPerImage}px`,
    width: `${Math.max(shape.text ? 0 : hint.w, box.w) + fontSize(shape) * 0.3}px`,
    height: `${box.h}px`,
    transform: `scale(${screenPerImage})`,
    font: textFont(shape),
    lineHeight: `${textLayout(shape).lineHeight}px`,
    color: shape.color,
    outlineWidth: `${2 / screenPerImage}px`,
    textShadow: [[1, 0], [-1, 0], [0, 1], [0, -1], [0.7, 0.7], [-0.7, 0.7], [0.7, -0.7], [-0.7, -0.7]]
      .map(([x, y]) => `${x * r}px ${y * r}px 0 ${outline}`)
      .join(',')
  });
}

/** จบการพิมพ์และลงข้อความในภาพ (ข้อความว่าง = ไม่เพิ่ม หรือลบข้อความเดิม) */
function finishText() {
  if (!editor) return;
  const { el, shape, existing } = editor;
  editor = null;
  el.remove();
  clearDraft();
  if (!shape.text.trim()) {
    if (existing) replaceShape(existing, null);
  } else if (shape !== existing) {
    replaceShape(existing, shape);
  }
  refreshDrawUi();
}

window.addEventListener('resize', () => {
  if (!editor) return;
  placeEditor();
  if (editor.existing) renderDraft(editor.existing, null);
});

/* ---------- เปิด/ปิด แถบเครื่องมือ และคีย์ลัด ---------- */

function enterDrawMode() {
  if (cropState.active) exitCropMode();
  isDrawing = true;
  drawLayer.classList.remove('hidden');
  drawToolbar.classList.remove('hidden');
  drawToggleBtn.classList.add('active-tool');
  setTool(tool);
  showToast('💡 เลือกเครื่องมือจากแถบด้านล่าง แล้วลากบนภาพ • กด Esc เพื่อปิดเครื่องมือ', 3500);
}

function exitDrawMode() {
  if (!isDrawing) return;
  finishText();
  stopDrag();
  select(null);
  isDrawing = false;
  drawLayer.classList.add('hidden');
  drawToolbar.classList.add('hidden');
  drawToggleBtn.classList.remove('active-tool');
}

drawToggleBtn.addEventListener('click', () => (isDrawing ? exitDrawMode() : enterDrawMode()));
drawDoneBtn.addEventListener('click', exitDrawMode);

// กดปุ่มในแถบเครื่องมือแล้วกล่องข้อความยัง focus อยู่ จึงเปลี่ยนสี/ขนาดระหว่างพิมพ์ได้
drawToolbar.addEventListener('mousedown', (e) => e.preventDefault());
for (const b of toolButtons) b.addEventListener('click', () => setTool(b.dataset.tool));
for (const b of colorButtons) b.addEventListener('click', () => setStyle({ color: b.dataset.color }));
for (const b of sizeButtons) b.addEventListener('click', () => setStyle({ size: b.dataset.size }));
undoBtn.addEventListener('click', () => {
  finishText();
  undo();
});
redoBtn.addEventListener('click', () => {
  finishText();
  redo();
});
deleteShapeBtn.addEventListener('click', deleteSelected);

function deleteSelected() {
  if (selected) replaceShape(selected, null);
}

// ปุ่มในแถบบนใช้ภาพจริง (บันทึก คัดลอก ตัด): ข้อความที่พิมพ์ค้างต้องลงภาพก่อนปุ่มนั้นทำงาน
topbar.addEventListener('click', (e) => {
  finishText();
  if (e.target.closest('#cropToggleBtn')) exitDrawMode();
}, true);

document.addEventListener('pointerdown', (e) => {
  if (editor && !drawLayer.contains(e.target) && !drawToolbar.contains(e.target)) finishText();
});

window.addEventListener('keydown', (e) => {
  if (cropState.active || editor) return;
  if (drag) {
    if (e.key === 'Escape') stopDrag();
    return;
  }
  // ใช้ code (ตำแหน่งปุ่ม) เพราะ key เป็นอักษรไทยเมื่อแป้นพิมพ์เป็นภาษาไทย
  if (e.ctrlKey || e.metaKey) {
    if (e.code === 'KeyZ' || e.code === 'KeyY') {
      e.preventDefault();
      if (e.code === 'KeyY' || e.shiftKey) redo();
      else undo();
    }
    return;
  }
  if (!isDrawing || e.altKey || e.target.closest?.('select')) return;
  if (e.key === 'Escape') {
    if (selected) select(null);
    else exitDrawMode();
  } else if (e.key === 'Delete' || e.key === 'Backspace') {
    deleteSelected();
  } else if (TOOL_KEYS[e.code]) {
    setTool(TOOL_KEYS[e.code]);
  }
});

// ปิดหรือรีเฟรชแท็บแล้วภาพและสิ่งที่วาดหายหมด: ให้เบราว์เซอร์ถามก่อนถ้ายังไม่ได้บันทึกหรือคัดลอก
window.addEventListener('beforeunload', (e) => {
  if (editor?.shape.text.trim() || (doc.shapes.length && doc !== savedDoc)) {
    e.preventDefault();
    e.returnValue = true; // Chrome ก่อน 119
  }
});
