// ชิ้นงานที่วาดบนภาพ (preview/shapes.js): ขอบเขต การคลิกโดน การปรับขนาด และช่องสีของเบลอ
// การลงสีจริงบน canvas ตรวจใน tests/e2e/cases/draw.mjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.resolve(__dirname, '..', 'preview', 'shapes.js'), 'utf8');

/** canvas จำลอง: ภาพต้นฉบับทุกจุดสลับดำ/ขาว ข้อความกว้าง 10px ต่อตัวอักษร */
function loadShapes() {
  const canvases = [];
  const context = {
    document: {
      createElement: () => {
        const canvas = {
          getContext: () => ({
            drawImage: (...args) => (canvas.source = args),
            measureText: (text) => ({ width: text.length * 10, fontBoundingBoxAscent: 20, fontBoundingBoxDescent: 6 }),
            getImageData: (x, y, w, h) => ({ data: Uint8ClampedArray.from({ length: w * h * 4 }, (_, i) => ((i >> 2) % 2 ? 255 : 0)) }),
            createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
            putImageData: (image) => (canvas.pixels = image.data)
          })
        };
        canvases.push(canvas);
        return canvas;
      }
    }
  };
  vm.runInNewContext(source, context);
  return Object.assign(context, { canvases });
}

const lib = loadShapes();
const style = { color: '#e11d48', size: 'm', unit: 1 };
const arrow = (x1, y1, x2, y2) => ({ type: 'arrow', ...style, x1, y1, x2, y2 });
const box = (type, x, y, w, h, extra) => ({ type, ...style, x, y, w, h, ...extra });
const plain = (v) => JSON.parse(JSON.stringify(v));

test('an arrow ends exactly at its tip and stays inside its box, however short it is', () => {
  for (const [x2, y2] of [[400, 100], [100, 400], [-200, -50], [103, 101], [100, 100]]) {
    const s = arrow(100, 100, x2, y2);
    const points = lib.arrowOutline(s);
    assert.ok(points.some((p) => Math.hypot(p.x - x2, p.y - y2) < 1e-6 || x2 === 100 && y2 === 100), `ปลาย ${x2},${y2}`);
    const length = Math.hypot(x2 - 100, y2 - 100) || 1;
    for (const p of points) {
      assert.ok(Math.hypot(p.x - 100, p.y - 100) <= length + 1e-6, 'หัวลูกศรต้องไม่เลยจุดเริ่มหรือจุดปลาย');
      assert.ok(lib.isInBox(lib.inkBox(s), p));
    }
  }
});

test('clicking hits the line of an arrow or a frame, and anywhere on a filled shape', () => {
  const hit = (s, x, y) => lib.isOnShape(s, { x, y }, 6);
  assert.equal(hit(arrow(100, 100, 300, 300), 205, 198), true);
  assert.equal(hit(arrow(100, 100, 300, 300), 250, 150), false);
  assert.equal(hit(arrow(100, 100, 300, 300), 330, 330), false); // เลยปลายออกไป
  assert.equal(hit(box('rect', 100, 100, 200, 100), 200, 103), true);
  assert.equal(hit(box('rect', 100, 100, 200, 100), 200, 150), false); // กลางกรอบเปล่า
  assert.equal(hit(box('rect', 100, 100, 10, 10), 105, 105), true); // เล็กจนไม่มีที่ว่างตรงกลาง
  for (const type of ['highlight', 'blur']) assert.equal(hit(box(type, 100, 100, 200, 100), 200, 150), true);
  assert.equal(hit({ type: 'text', ...style, x: 100, y: 100, text: 'ยาวสิบตัวนะ' }, 150, 120), true);
});

test('a handle can be dragged past the opposite side, and a shape never becomes too small to grab', () => {
  const s = box('rect', 100, 100, 200, 80);
  const size = ({ x, y, w, h }) => [x, y, w, h];
  assert.deepEqual(size(lib.resizeShape(s, 'se', { x: 350, y: 300 })), [100, 100, 250, 200]);
  assert.deepEqual(size(lib.resizeShape(s, 'nw', { x: 400, y: 250 })), [300, 180, 100, 70]);
  assert.deepEqual(size(lib.resizeShape(s, 'e', { x: 150, y: 999 })), [100, 100, 50, 80]);
  assert.deepEqual(size(lib.resizeShape(s, 'n', { x: 999, y: 180 })), [100, 180, 200, 4]);
  assert.deepEqual(plain(lib.resizeShape(arrow(1, 2, 3, 4), 'start', { x: 9, y: 8 })), arrow(9, 8, 3, 4));
  assert.deepEqual(plain(lib.resizeShape(arrow(1, 2, 3, 4), 'end', { x: 9, y: 8 })), arrow(1, 2, 9, 8));
});

test('moving returns a new shape and leaves the original alone, so undo can bring it back', () => {
  const [a, r] = [arrow(1, 2, 3, 4), box('rect', 1, 2, 3, 4)].map(Object.freeze);
  assert.deepEqual(plain(lib.moveShape(a, 10, 20)), arrow(11, 22, 13, 24));
  assert.deepEqual(plain(lib.moveShape(r, 10, 20)), box('rect', 11, 22, 3, 4));
});

test('text is measured over its widest line, and an empty text still has one line', () => {
  const text = (value) => plain(lib.shapeBox({ type: 'text', ...style, x: 5, y: 6, text: value }));
  assert.deepEqual(text('abc\nabcde\n'), { x: 5, y: 6, w: 50, h: 3 * 41 });
  assert.deepEqual(text(''), { x: 5, y: 6, w: 0, h: 41 });
});

test('light colours get a dark outline and the others a white one', () => {
  assert.deepEqual(['#ffffff', '#facc15'].map(lib.outlineColor), ['#1e293b', '#1e293b']);
  assert.deepEqual(['#e11d48', '#111827', '#2563eb', '#22c55e'].map(lib.outlineColor), Array(4).fill('#ffffff'));
});

test('a blur keeps only one averaged colour per cell, and cells are at least as tall as normal text', () => {
  const base = { width: 1000, height: 2000 };
  const s = box('blur', 100.4, 200.4, 220, 66, { size: 's' });
  const { tile, area, cell } = lib.blurTile(s, base);
  assert.deepEqual(plain(area), { x: 100, y: 200, w: 221, h: 67 }); // ขยายออกให้เต็มพิกเซล ไม่เหลือขอบจาง
  assert.ok(Number.isInteger(cell) && cell >= 14, `ช่องกว้าง ${cell}`);
  assert.deepEqual([tile.width, tile.height], [Math.ceil(221 / cell), Math.ceil(67 / cell)]);
  // ต้นฉบับมีแต่ 0 กับ 255: ทุกช่องต้องเป็นค่าเฉลี่ย ไม่ใช่สีของจุดใดจุดหนึ่ง
  for (let i = 0; i < tile.pixels.length; i += 4) {
    assert.ok(tile.pixels[i] > 105 && tile.pixels[i] < 150, `ช่องที่ ${i / 4}: ${tile.pixels[i]}`);
    assert.equal(tile.pixels[i + 3], 255);
  }
});

test('a blur keeps the same random cells each time it is repainted, and different cells for another shape', () => {
  const base = { width: 1000, height: 2000 };
  const s = box('blur', 0, 0, 300, 300);
  const first = lib.blurTile(s, base).tile.pixels;
  assert.equal(lib.blurTile(s, base).tile.pixels, first);
  assert.notDeepEqual([...lib.blurTile({ ...s }, base).tile.pixels], [...first]);
});

test('a blur moved partly outside the image only covers the part inside', () => {
  const base = { width: 1000, height: 2000 };
  assert.deepEqual(plain(lib.blurTile(box('blur', -50, 1950, 100, 100), base).area), { x: 0, y: 1950, w: 50, h: 50 });
  // สีต้องอ่านจากในภาพเท่านั้น แม้ช่องสุดท้ายจะยื่นเลยขอบ
  for (const s of [box('blur', 940, 1950, 60, 50), box('blur', 0, 0, 1000, 2000), box('blur', 999, 1999, 4, 4)]) {
    const before = lib.canvases.length;
    lib.blurTile(s, base);
    const [, x, y, w, h] = lib.canvases.slice(before).find((c) => c.source).source;
    assert.ok(x >= 0 && y >= 0 && x + w <= 1000 && y + h <= 2000, [x, y, w, h].join());
  }
  assert.equal(lib.blurTile(box('blur', 1000, 0, 4, 4), base), null);
});
