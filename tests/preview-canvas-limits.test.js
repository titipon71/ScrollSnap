// ขนาด canvas ของหน้า Preview ต้องไม่เกินทั้ง 32,700 px ต่อด้าน และพื้นที่รวม ~268M พิกเซลของ Chrome
// (เกินพื้นที่รวม canvas จะว่างเปล่าและ toBlob คืน null — ปุ่ม PNG/JPG/คัดลอกใช้ไม่ได้)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const previewSource = fs.readFileSync(path.resolve(__dirname, '..', 'preview', 'preview.js'), 'utf8');

function loadPreview() {
  const stubEl = () => ({
    addEventListener() {},
    classList: { add() {}, remove() {}, contains: () => false },
    style: {},
    getContext: () => ({})
  });
  const els = new Map();
  const document = {
    getElementById: (id) => {
      if (!els.has(id)) els.set(id, stubEl());
      return els.get(id);
    },
    addEventListener() {},
    createElement: stubEl
  };
  const context = {
    document,
    window: { addEventListener() {} },
    chrome: { storage: { local: { get: async () => ({}), remove() {} } } },
    console, Math, Number, String, Promise, Error
  };
  vm.runInNewContext(previewSource, context);
  return context;
}

const AREA_LIMIT = 268_435_456; // 16384²

test('normal captures are not scaled down', () => {
  const { computeOutputScale } = loadPreview();
  assert.equal(computeOutputScale(1920, 20000), 1);
  assert.equal(computeOutputScale(3840, 32700), 1); // 125.6M px ยังไม่เกิน
});

test('a side longer than 32,700 px is scaled to fit', () => {
  const { computeOutputScale } = loadPreview();
  const s = computeOutputScale(2000, 60000);
  assert.ok(Math.floor(60000 * s) <= 32700);
});

test('a very wide high-DPR capture is scaled so the total area stays under the browser limit', () => {
  const { computeOutputScale } = loadPreview();
  // จอกว้าง 5120 css px × DPR 2 = 10240 px, หน้าสูง 16,500 css px = 33,000 px
  // เดิมย่อตามด้านยาวอย่างเดียว (× 0.991) ได้ 10147 × 32700 ≈ 332M px เกินขีดจำกัดพื้นที่
  const w = 10240;
  const h = 33000;
  const oldScale = Math.min(1, 32700 / w, 32700 / h);
  assert.ok(Math.floor(w * oldScale) * Math.floor(h * oldScale) > AREA_LIMIT); // ยืนยันว่ากรณีนี้เคยพังจริง
  const s = computeOutputScale(w, h);
  const outW = Math.floor(w * s);
  const outH = Math.floor(h * s);
  assert.ok(outW * outH < AREA_LIMIT, `${outW} × ${outH} = ${outW * outH}`);
  assert.ok(outH <= 32700);
  assert.ok(outW <= 32700);
});
