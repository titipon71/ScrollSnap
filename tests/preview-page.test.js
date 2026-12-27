// หน้า Preview: ข้อความเตือน, ปุ่มที่ใช้ได้เมื่อมีภาพ, การลบข้อมูล และการแก้ภาพระหว่างสร้าง PDF
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { memoryStorage } = require('./background-helpers');

const previewSource = fs.readFileSync(path.resolve(__dirname, '..', 'preview', 'preview.js'), 'utf8');
const TOOLS = ['zoomToggleBtn', 'cropToggleBtn', 'copyBtn', 'pdfModeSelect', 'downloadPdfBtn', 'downloadJpgBtn', 'downloadPngBtn'];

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
    getContext() { return { fillRect() {}, drawImage: (...args) => drawn.push(args) }; }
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
  vm.runInNewContext(previewSource, context);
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
