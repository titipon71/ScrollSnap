// M3: การต่อเฟรมต้องไม่ขาด ไม่ซ้อน และไม่คลาดสะสม ที่ DPR ไม่เป็นจำนวนเต็ม
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const previewSource = fs.readFileSync(path.resolve(__dirname, '..', 'preview', 'preview.js'), 'utf8');

function loadPlanSegments() {
  const stubEl = () => ({ addEventListener() {}, classList: { add() {}, remove() {} }, style: {}, getContext: () => ({}) });
  const context = {
    document: { getElementById: stubEl, addEventListener() {}, createElement: stubEl },
    window: { addEventListener() {} },
    chrome: { storage: { local: { get: async () => ({}), remove() {} } } },
    console, Math, Number, String, Promise, Error
  };
  vm.runInNewContext(previewSource, context);
  return context.planSegments;
}

const planSegments = loadPlanSegments();
const plain = (v) => JSON.parse(JSON.stringify(v));
const frame = (scrollTop, crop) => ({ scrollTop, cropRect: crop });

/** แถวของหน้าเว็บ (pixel จริง) ที่แต่ละแถวของภาพผลลัพธ์มาจาก */
function sourceRows(plan, frames, scale) {
  const origin = Math.round(frames[0].scrollTop * scale);
  const rows = [];
  for (const s of plan.segments) {
    const f = frames[s.frameIndex];
    const top = Math.round(f.cropRect.y * scale);
    for (let k = 0; k < s.sh; k++) rows.push(Math.round(f.scrollTop * scale) - origin + (s.sy - top) + k);
  }
  return rows;
}

test('Chrome at DPR 1.25: frames that step by the real viewport join exactly', () => {
  // หน้า 8,000 px, viewport จริง 705.6 (882 pixel จริง), เฟรมสุดท้ายชนก้นหน้า
  const crop = { x: 0, y: 0, width: 984, height: 705.6 };
  const tops = Array.from({ length: 11 }, (_, i) => i * 705.6).concat(8000 - 705.6);
  const frames = tops.map((t) => frame(t, crop));

  const plan = planSegments(frames, 1.25, 1.25);

  assert.deepEqual(plain(plan.gaps), []);
  assert.equal(plan.width, 1230);
  assert.equal(plan.height, 10000);
  assert.deepEqual(sourceRows(plan, frames, 1.25), Array.from({ length: 10000 }, (_, i) => i));
});

test('positions are absolute: rounding does not accumulate over many frames', () => {
  // DPR 1.1: ระยะเลื่อน 704.5454 ปัดแล้วไม่ลงตัว ถ้าบวกความสูงที่ปัดต่อกันจะคลาดสะสม
  const crop = { x: 0, y: 0, width: 983, height: 704.5454545 };
  const step = 775 / 1.1;
  const frames = Array.from({ length: 40 }, (_, i) => frame(i * step, crop));

  const plan = planSegments(frames, 1.1, 1.1);

  assert.deepEqual(plain(plan.gaps), []);
  assert.equal(plan.height, 40 * 775);
  const rows = sourceRows(plan, frames, 1.1);
  assert.ok(rows.every((r, i) => r === i));
});

test('a scroll container crop rounds its edges like the browser and skips the bar above it', () => {
  const crop = { x: 200, y: 50, width: 784, height: 655.6 };
  const frames = [frame(0, crop), frame(655.2, crop), frame(1310.4, crop)];

  const plan = planSegments(frames, 1.25, 1.25);

  assert.equal(plan.segments[0].sy, 63); // 62.5 → 63 ไม่ใช่แถว 62 ของแถบด้านบน
  assert.equal(plan.segments[0].sx, 250);
  assert.equal(plan.width, 980);
  assert.deepEqual(plain(plan.gaps), []);
  assert.equal(plan.height, 3 * 819);
});

test('overlapping frames only contribute the rows that are new', () => {
  const crop = { x: 0, y: 0, width: 1000, height: 800 };
  const frames = [frame(0, crop), frame(500, crop), frame(500, crop), frame(1200, crop)];

  const plan = planSegments(frames, 1, 1);

  assert.deepEqual(plain(plan.segments.map((s) => [s.frameIndex, s.sy, s.sh, s.dy])), [
    [0, 0, 800, 0],
    [1, 300, 500, 800],
    [3, 100, 700, 1300]
  ]);
  assert.equal(plan.height, 2000);
});

test('a frame that scrolled past the visible area is reported as a gap', () => {
  // แบบที่เกิดก่อนแก้ M3: เลื่อน 706.4 แต่เห็นแค่ 705.6
  const crop = { x: 0, y: 0, width: 984, height: 705.6 };
  const plan = planSegments([frame(0, crop), frame(706.4, crop)], 1.25, 1.25);

  assert.deepEqual(plain(plan.gaps), [{ frameIndex: 1, at: 882, rows: 1 }]);
});

test('a crop edge that lands just below .5 because of float error still rounds like the browser', () => {
  // Brave ที่ DPR 1.25: viewport 711.2000122 ทำให้ scale = 889 / 711.2000122 = 1.24999998
  const scale = 889 / 711.2000122070312;
  const crop = { x: 200, y: 50, width: 784, height: 661.2000122070312 };
  const plan = planSegments([frame(0, crop)], scale, scale);
  assert.equal(plan.segments[0].sy, 63);
});
