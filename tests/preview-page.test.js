// หน้า Preview: ข้อความเตือน, ปุ่มที่ใช้ได้เมื่อมีภาพ, การลบข้อมูล, การแก้ภาพระหว่างสร้าง PDF และการย้อนกลับ
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { memoryStorage } = require('./background-helpers');

const [shapesSource, previewSource] = ['shapes.js', 'preview.js'].map((f) =>
  fs.readFileSync(path.resolve(__dirname, '..', 'preview', f), 'utf8')
);
const TOOLS = ['zoomToggleBtn', 'drawToggleBtn', 'cropToggleBtn', 'copyBtn', 'pdfModeSelect', 'downloadPdfBtn', 'downloadJpgBtn', 'downloadPngBtn'];

const frame = (scrollTop, { width = 1000, height = 800 } = {}) => ({
  dataUrl: `${width}x${height}`,
  scrollTop,
  cropRect: { x: 0, y: 0, width, height }
});
const capture = (frames, extra = {}) => ({
  pageTitle: 'หน้าทดสอบ', viewportWidth: 1000, viewportHeight: 800, dpr: 1, truncatedReason: null, frames, ...extra
});

function loadPreview({ search = '?capture=one', stored = {} } = {}) {
  const elements = new Map();
  const drawn = [];
  class Element {
    constructor() {
      const classes = new Set(['hidden']);
      Object.assign(this, { textContent: '', disabled: true, value: 'single', style: {}, handlers: {} });
      this.classList = { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) };
    }
    addEventListener(type, fn) { this.handlers[type] = fn; }
    appendChild() {}
    click() {}
    remove() {}
    getBoundingClientRect() { return { left: 0, top: 0, right: this.width || 0, width: this.width || 0, height: this.height || 0 }; }
    getContext() {
      const known = { drawImage: (...args) => drawn.push(args) };
      return new Proxy(known, { get: (ctx, name) => (name in ctx ? ctx[name] : () => {}) });
    }
    toBlob(cb) { setImmediate(() => cb(new Blob([new Uint8Array([0xff])]))); }
  }
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const timers = new Map();
  let timerId = 0;
  let onLoad;
  const local = memoryStorage(undefined, stored);
  const context = {
    document: {
      body: new Element(), getElementById: byId, createElement: () => new Element(),
      addEventListener: (_type, fn) => { onLoad = fn; }
    },
    window: { addEventListener() {}, scrollTo() {}, innerHeight: 800, location: { search } },
    chrome: { storage: { local } },
    Image: class {
      set src(url) {
        const size = /^(\d+)x(\d+)$/.exec(url);
        if (!size) return void setImmediate(() => this.onerror({ type: 'error' }));
        [this.naturalWidth, this.naturalHeight] = [Number(size[1]), Number(size[2])];
        setImmediate(() => this.onload());
      }
    },
    setTimeout: (fn, ms) => { timers.set(++timerId, { fn, ms }); return timerId; },
    clearTimeout: (id) => timers.delete(id),
    URLSearchParams, Blob, TextEncoder, Uint8Array, File: class {}, Promise, Math, Date, Error, console: { warn() {} },
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} }
  };
  vm.runInNewContext(shapesSource, context);
  vm.runInContext(previewSource, context);
  return {
    byId, local, timers, drawn,
    load: () => onLoad(),
    call: (code) => vm.runInContext(code, context),
    toast: () => (byId('statusBanner').classList.contains('hidden') ? null : byId('statusBanner').textContent),
    disabled: () => TOOLS.filter((id) => byId(id).disabled)
  };
}

test('the preview reads the capture named in its URL and deletes only that one', async () => {
  const p = loadPreview({ stored: { 'capture:one': capture([frame(0), frame(800)]), 'capture:two': capture([frame(0)]) } });
  assert.deepEqual(p.disabled(), TOOLS);
  await p.load();
  assert.equal(p.byId('resultCanvas').height, 1600);
  assert.deepEqual(Object.keys(p.local.data), ['capture:two']);
  assert.deepEqual(p.disabled(), []);
  assert.equal(p.toast(), null);
});

test('without a capture the export buttons stay off, so no empty file can be saved', async () => {
  for (const search of ['', '?capture=gone']) {
    const p = loadPreview({ search });
    await p.load();
    assert.match(p.byId('pageTitle').textContent, /ไม่พบภาพที่แคปไว้/);
    assert.deepEqual(p.disabled(), TOOLS);
  }
});

test('a capture that cannot be stitched is deleted too, and the buttons stay off', async () => {
  const p = loadPreview({ stored: { 'capture:one': capture([{ ...frame(0), dataUrl: 'broken' }]) } });
  await p.load();
  assert.match(p.byId('pageTitle').textContent, /เกิดข้อผิดพลาดในการรวมภาพ/);
  assert.deepEqual(Object.keys(p.local.data), []);
  assert.deepEqual(p.disabled(), TOOLS);
});

test('all warnings are shown together in one message', async () => {
  const tall = Array.from({ length: 5 }, (_, i) => frame(i * 10000, { height: 10000 }));
  tall.splice(2, 1); // ช่วง 20,000–30,000 ไม่มีเฟรม
  const p = loadPreview({ stored: { 'capture:one': capture(tall, { viewportHeight: 10000, truncatedReason: 'แท็บที่กำลังแคปถูกปิด' }) } });
  await p.load();
  const lines = p.toast().split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /แท็บที่กำลังแคปถูกปิด/);
  assert.match(lines[1], /บางช่วงของหน้าไม่ถูกแคป \(10,000 แถว\)/);
  assert.match(lines[2], /ย่อภาพจาก 1,000 × 50,000 px/);
});

test('an earlier message does not hide a newer one before its time', () => {
  const p = loadPreview();
  p.call('showToast("เก่า", 2600)');
  p.call('showToast("ใหม่", 6000)');
  assert.deepEqual([...p.timers.values()].map((t) => t.ms), [6000]);
  assert.equal(p.toast(), 'ใหม่');
  [...p.timers.values()][0].fn();
  assert.equal(p.toast(), null);
});

test('cropping or undoing while the PDF is being made is refused until it is done', async () => {
  const p = loadPreview({ stored: { 'capture:one': capture([frame(0), frame(800), frame(1600)]) } });
  await p.load();
  const canvas = p.byId('resultCanvas');
  p.byId('pdfModeSelect').value = 'a4';

  const done = p.call('enterCropMode(); exportToPdf("a4")');
  p.call('applyCrop(); resetToOriginalImage()');
  assert.deepEqual([canvas.width, canvas.height], [1000, 2400]);
  assert.match(p.toast(), /กำลังสร้าง PDF/);

  await done;
  p.call('applyCrop()');
  assert.notEqual(canvas.width, 1000);
});

test('the crop box starts inside the visible part of an image wider than the window', async () => {
  const p = loadPreview({ stored: { 'capture:one': capture([frame(0)]) } });
  await p.load();
  p.byId('canvasWrapper').getBoundingClientRect = () => ({ left: 0, right: 400, width: 400, height: 800 });
  p.call('enterCropMode()');
  const box = { x: p.call('cropState.x'), right: p.call('cropState.x + cropState.w') };
  assert.ok(box.x >= 0 && box.right <= 400, JSON.stringify(box));
});

const FRAME_SHAPE = "{ type: 'rect', x: 100, y: 200, w: 300, h: 50, color: '#e11d48', size: 'm', unit: 1 }";
const state = (p) => ({
  size: [p.byId('resultCanvas').width, p.byId('resultCanvas').height],
  shapes: p.call('doc.shapes.length'),
  resetHidden: p.byId('resetCropBtn').classList.contains('hidden')
});

test('drawing and cropping are undone and redone in the order they were made', async () => {
  const p = loadPreview({ stored: { 'capture:one': capture([frame(0), frame(800)]) } });
  await p.load();
  const untouched = state(p);
  p.call(`editDoc({ shapes: [${FRAME_SHAPE}] })`);
  const drawn = state(p);
  p.call('cropState = { ...cropState, active: true, x: 50, y: 150, w: 600, h: 400 }; applyCrop()');
  const cropped = state(p);
  assert.deepEqual(untouched, { size: [1000, 1600], shapes: 0, resetHidden: true });
  assert.deepEqual(drawn, { size: [1000, 1600], shapes: 1, resetHidden: true });
  assert.deepEqual(cropped, { size: [600, 400], shapes: 1, resetHidden: false });

  p.call('undo()');
  assert.deepEqual(state(p), drawn);
  p.call('undo()');
  assert.deepEqual(state(p), untouched);
  p.call('undo()'); // ไม่มีอะไรให้ย้อนแล้ว
  assert.deepEqual(state(p), untouched);
  p.call('redo(); redo(); redo()');
  assert.deepEqual(state(p), cropped);

  p.call('undo(); editDoc({ shapes: [] }); redo()'); // แก้ใหม่หลังย้อน = ทำซ้ำของเก่าไม่ได้แล้ว
  assert.deepEqual(state(p), untouched);
});

test('a second crop is measured from the first, and restoring the full image keeps the drawings', async () => {
  const p = loadPreview({ stored: { 'capture:one': capture([frame(0), frame(800)]) } });
  await p.load();
  p.call(`editDoc({ shapes: [${FRAME_SHAPE}] })`);
  for (const box of ['x: 100, y: 200, w: 500, h: 600', 'x: 10, y: 20, w: 200, h: 300']) {
    p.call(`cropState = { ...cropState, active: true, ${box} }; applyCrop()`);
  }
  assert.deepEqual({ ...p.call('doc.view') }, { x: 110, y: 220, w: 200, h: 300 });
  p.call('resetToOriginalImage()');
  assert.deepEqual(state(p), { size: [1000, 1600], shapes: 1, resetHidden: true });
  assert.match(p.toast(), /สิ่งที่วาดไว้ยังอยู่ครบ/);
});

test('adding a shape repaints only the area around it', async () => {
  const p = loadPreview({ stored: { 'capture:one': capture([frame(0), frame(800)]) } });
  await p.load();
  p.drawn.length = 0;
  p.call(`editDoc({ shapes: [${FRAME_SHAPE}] })`);
  assert.equal(p.drawn.length, 1);
  const [, x, y, w, h] = p.drawn[0];
  assert.ok(x <= 100 && y <= 200 && x + w >= 400 && y + h >= 250, 'ต้องคลุมทั้งชิ้น');
  assert.ok(w < 330 && h < 80, `วาดใหม่กว้างเกินจำเป็น: ${w} × ${h}`);
});

test('nothing can be drawn or undone while the PDF is being made', async () => {
  const p = loadPreview({ stored: { 'capture:one': capture([frame(0), frame(800)]) } });
  await p.load();
  p.call(`editDoc({ shapes: [${FRAME_SHAPE}] })`);
  const done = p.call('exportToPdf("a4")');
  assert.equal(p.call('editDoc({ shapes: [] })'), false);
  p.call('undo()');
  assert.equal(p.call('doc.shapes.length'), 1);
  assert.match(p.toast(), /กำลังสร้าง PDF/);
  await done;
  p.call('undo()');
  assert.equal(p.call('doc.shapes.length'), 0);
});
