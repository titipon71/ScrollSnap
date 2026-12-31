/**
 * ชิ้นงานที่วาดบนภาพ: ขอบเขต การคลิกโดน การย้าย/ปรับขนาด และการลงสีบน canvas
 *
 * พิกัดเป็นพิกเซลของภาพเต็มก่อนตัด ชิ้นงานไม่ถูกแก้ในที่ ทุกการแก้คือ object ใหม่ (ย้อนกลับจึงแค่สลับรายการ)
 *   { type: 'arrow', x1, y1, x2, y2, ... }                     หัวลูกศรอยู่ที่ x2, y2
 *   { type: 'rect' | 'highlight' | 'blur', x, y, w, h, ... }
 *   { type: 'text', x, y, text, ... }
 * ทุกชิ้นมี color, size ('s' | 'm' | 'l') และ unit (พิกเซลของภาพต่อ 1 หน่วยของขนาดด้านล่าง)
 */
const STROKE_WIDTH = { s: 3, m: 5, l: 9 };
const FONT_SIZE = { s: 18, m: 28, l: 44 };
const BLUR_CELL = { s: 14, m: 22, l: 40 }; // ไม่เล็กกว่าความสูงของตัวหนังสือทั่วไป หนึ่งช่องจึงไม่เหลือรูปตัวอักษร
const BLUR_NOISE = 14; // สุ่มความสว่างของแต่ละช่อง กันการเดาข้อความเดิมด้วยการเทียบสีเฉลี่ย
const TEXT_FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans Thai", sans-serif';
const MIN_SHAPE_SIZE = 4;

/* ---------- กล่อง { x, y, w, h } ---------- */

function boxBetween(x1, y1, x2, y2) {
  return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
}

function growBox(b, by) {
  return { x: b.x - by, y: b.y - by, w: b.w + 2 * by, h: b.h + 2 * by };
}

function roundOutBox(b) {
  const x = Math.floor(b.x);
  const y = Math.floor(b.y);
  return { x, y, w: Math.ceil(b.x + b.w) - x, h: Math.ceil(b.y + b.h) - y };
}

/** ส่วนที่สองกล่องทับกัน หรือ null */
function intersectBoxes(a, b) {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.w, b.x + b.w) - x;
  const h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}

function isInBox(b, p) {
  return p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h;
}

/* ---------- รูปทรง ---------- */

const strokeWidth = (s) => STROKE_WIDTH[s.size] * s.unit;
const fontSize = (s) => FONT_SIZE[s.size] * s.unit;
const textFont = (s) => `600 ${fontSize(s)}px ${TEXT_FONT}`;

/** จุดรอบรูปลูกศร (หางเรียว หัวสามเหลี่ยม) ลูกศรที่สั้นกว่าหัวถูกย่อทั้งตัว */
function arrowOutline(s) {
  const length = Math.hypot(s.x2 - s.x1, s.y2 - s.y1) || 1;
  const ux = (s.x2 - s.x1) / length;
  const uy = (s.y2 - s.y1) / length;
  const w = Math.min(strokeWidth(s), length / 6);
  const at = (along, side) => ({ x: s.x1 + ux * along - uy * side, y: s.y1 + uy * along + ux * side });
  const neck = length - 4 * w;
  const barb = length - 4.6 * w;
  return [
    at(0, 0.3 * w), at(neck, 0.6 * w), at(barb, 2.3 * w), at(length, 0),
    at(barb, -2.3 * w), at(neck, -0.6 * w), at(0, -0.3 * w)
  ];
}

let measureCtx = null;
const textLayouts = new WeakMap(); // วัดครั้งเดียวต่อชิ้น

/** ตำแหน่งบรรทัดแบบเดียวกับที่เบราว์เซอร์วางใน textarea ที่ line-height เท่ากัน (ตอนพิมพ์กับตอนลงภาพจึงตรงกัน) */
function textLayout(s) {
  let layout = textLayouts.get(s);
  if (!layout) {
    measureCtx ||= document.createElement('canvas').getContext('2d');
    measureCtx.font = textFont(s);
    const lines = s.text.split('\n');
    const lineHeight = Math.round(fontSize(s) * 1.45); // เผื่อสระและวรรณยุกต์ไทยซ้อนกัน
    const { fontBoundingBoxAscent: ascent, fontBoundingBoxDescent: descent } = measureCtx.measureText('');
    layout = {
      lines,
      lineHeight,
      baseline: (lineHeight - ascent - descent) / 2 + ascent,
      width: Math.max(...lines.map((line) => measureCtx.measureText(line).width))
    };
    textLayouts.set(s, layout);
  }
  return layout;
}

/** กรอบของชิ้นงาน (ใช้กับกรอบเลือกและการคลิกโดน) */
function shapeBox(s) {
  if (s.type === 'arrow') {
    const points = arrowOutline(s);
    const xs = points.map((p) => p.x);
    const ys = points.map((p) => p.y);
    return boxBetween(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys));
  }
  if (s.type === 'text') {
    const { lines, lineHeight, width } = textLayout(s);
    return { x: s.x, y: s.y, w: width, h: lines.length * lineHeight };
  }
  return { x: s.x, y: s.y, w: s.w, h: s.h };
}

/** พื้นที่ทั้งหมดที่ชิ้นงานลงสี รวมขอบตัดสี เป็นพิกเซลเต็ม (ใช้วาดภาพใหม่เฉพาะส่วน) */
function inkBox(s) {
  const pad = { arrow: strokeWidth(s), rect: strokeWidth(s), text: fontSize(s) * 0.4 }[s.type] || 0;
  return roundOutBox(growBox(shapeBox(s), pad));
}

/** จุด p โดนชิ้นงานหรือไม่ (slack = ระยะเผื่อ) กรอบโดนเฉพาะที่เส้น */
function isOnShape(s, p, slack) {
  if (s.type === 'arrow') {
    const [dx, dy] = [s.x2 - s.x1, s.y2 - s.y1];
    const t = Math.max(0, Math.min(1, ((p.x - s.x1) * dx + (p.y - s.y1) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(p.x - s.x1 - t * dx, p.y - s.y1 - t * dy) <= strokeWidth(s) + slack;
  }
  const box = shapeBox(s);
  if (!isInBox(growBox(box, slack), p)) return false;
  if (s.type !== 'rect') return true;
  const inside = growBox(box, -(strokeWidth(s) / 2 + slack));
  return inside.w <= 0 || inside.h <= 0 || !isInBox(inside, p);
}

function moveShape(s, dx, dy) {
  return s.type === 'arrow'
    ? { ...s, x1: s.x1 + dx, y1: s.y1 + dy, x2: s.x2 + dx, y2: s.y2 + dy }
    : { ...s, x: s.x + dx, y: s.y + dy };
}

/** ลากจุดจับ handle ('start' | 'end' ของลูกศร หรือทิศของกรอบ เช่น 'nw') ไปที่ p ลากข้ามฝั่งได้ */
function resizeShape(s, handle, p) {
  if (handle === 'start') return { ...s, x1: p.x, y1: p.y };
  if (handle === 'end') return { ...s, x2: p.x, y2: p.y };
  const left = handle.includes('w') ? p.x : s.x;
  const right = handle.includes('e') ? p.x : s.x + s.w;
  const top = handle.includes('n') ? p.y : s.y;
  const bottom = handle.includes('s') ? p.y : s.y + s.h;
  const box = boxBetween(left, top, right, bottom);
  return { ...s, ...box, w: Math.max(MIN_SHAPE_SIZE, box.w), h: Math.max(MIN_SHAPE_SIZE, box.h) };
}

/* ---------- ลงสี ---------- */

/** ขอบตัดสีให้เห็นชัดบนพื้นทุกแบบ: สีอ่อนได้ขอบเข้ม สีอื่นได้ขอบขาว */
function outlineColor(color) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
  return 0.299 * r + 0.587 * g + 0.114 * b > 178 ? '#1e293b' : '#ffffff';
}

/** สีเฉลี่ย [r, g, b, r, g, b, ...] ของพื้นที่ area แบ่งเป็น cols × rows ช่อง อ่านช่องละ 16 จุด (ไม่ต้องอ่านทุกพิกเซลของภาพใหญ่) */
function averageColors(base, area, cols, rows) {
  const n = 4;
  const sample = document.createElement('canvas');
  sample.width = cols * n;
  sample.height = rows * n;
  const ctx = sample.getContext('2d');
  ctx.drawImage(base, area.x, area.y, area.w, area.h, 0, 0, sample.width, sample.height);
  const { data } = ctx.getImageData(0, 0, sample.width, sample.height);
  const colors = new Float64Array(cols * rows * 3);
  for (let i = 0; i < data.length / 4; i++) {
    const col = Math.floor((i % sample.width) / n);
    const row = Math.floor(i / sample.width / n);
    for (let c = 0; c < 3; c++) colors[(row * cols + col) * 3 + c] += data[i * 4 + c] / (n * n);
  }
  return colors;
}

const blurTiles = new WeakMap(); // ช่องสีสุ่มครั้งเดียวต่อชิ้น วาดซ้ำเฉพาะส่วนแล้วต้องเหมือนเดิม

/** ภาพเล็กที่มีหนึ่งพิกเซลต่อหนึ่งช่องของเบลอ สร้างจากสีเฉลี่ยเท่านั้น รายละเอียดเดิมจึงไม่อยู่ในไฟล์ */
function blurTile(s, base) {
  if (!blurTiles.has(s)) {
    const area = intersectBoxes(roundOutBox(s), { x: 0, y: 0, w: base.width, h: base.height });
    if (!area) return null;
    // ช่องกว้างเป็นพิกเซลเต็ม: วาดซ้ำเฉพาะส่วนแล้วรอยต่อระหว่างช่องไม่ขยับเพราะการปัดเศษ
    const cell = Math.round(BLUR_CELL[s.size] * s.unit);
    const cols = Math.ceil(area.w / cell);
    const rows = Math.ceil(area.h / cell);
    // อ่านสีให้เต็มช่องสุดท้ายด้วย แต่ไม่ออกนอกภาพ (นอกภาพไม่มีสี ช่องริมจะกลายเป็นดำ)
    const w = Math.min(cols * cell, base.width);
    const h = Math.min(rows * cell, base.height);
    const source = { x: Math.min(area.x, base.width - w), y: Math.min(area.y, base.height - h), w, h };
    const colors = averageColors(base, source, cols, rows);
    const tile = document.createElement('canvas');
    tile.width = cols;
    tile.height = rows;
    const ctx = tile.getContext('2d');
    const image = ctx.createImageData(cols, rows);
    for (let i = 0; i < cols * rows; i++) {
      const noise = (Math.random() * 2 - 1) * BLUR_NOISE;
      for (let c = 0; c < 3; c++) image.data[i * 4 + c] = colors[i * 3 + c] + noise;
      image.data[i * 4 + 3] = 255;
    }
    ctx.putImageData(image, 0, 0);
    blurTiles.set(s, { tile, area, cell });
  }
  return blurTiles.get(s);
}

/** พื้นหลังมืดหรือไม่ (หน้าเว็บโหมดมืด): ไฮไลต์แบบปากกาเน้นข้อความมองไม่เห็นบนพื้นมืด */
function isDarkArea(base, box) {
  const area = intersectBoxes(roundOutBox(box), { x: 0, y: 0, w: base.width, h: base.height });
  if (!area) return false;
  const colors = averageColors(base, area, 4, 4);
  return colors.reduce((sum, v) => sum + v, 0) / colors.length < 110;
}

/** วาดชิ้นงานลง ctx ที่ตั้งพิกัดเป็นพิกเซลของภาพเต็มไว้แล้ว, base = ภาพเต็มต้นฉบับ */
function drawShape(ctx, s, base) {
  ctx.save();
  ctx.lineJoin = 'round';
  if (s.type === 'arrow') {
    ctx.beginPath();
    arrowOutline(s).forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.closePath();
    ctx.strokeStyle = outlineColor(s.color);
    ctx.lineWidth = strokeWidth(s) * 0.7;
    ctx.stroke();
    ctx.fillStyle = s.color;
    ctx.fill();
  } else if (s.type === 'rect') {
    ctx.beginPath();
    ctx.roundRect(s.x, s.y, s.w, s.h, Math.min(strokeWidth(s), s.w / 2, s.h / 2));
    ctx.strokeStyle = outlineColor(s.color);
    ctx.lineWidth = strokeWidth(s) * 1.6;
    ctx.stroke();
    ctx.strokeStyle = s.color;
    ctx.lineWidth = strokeWidth(s);
    ctx.stroke();
  } else if (s.type === 'text') {
    const { lines, lineHeight, baseline } = textLayout(s);
    ctx.font = textFont(s);
    ctx.strokeStyle = outlineColor(s.color);
    ctx.lineWidth = fontSize(s) * 0.18;
    lines.forEach((line, i) => ctx.strokeText(line, s.x, s.y + baseline + i * lineHeight));
    ctx.fillStyle = s.color;
    lines.forEach((line, i) => ctx.fillText(line, s.x, s.y + baseline + i * lineHeight));
  } else if (s.type === 'highlight') {
    const dark = isDarkArea(base, s);
    ctx.globalCompositeOperation = dark ? 'source-over' : 'multiply'; // multiply: ตัวหนังสือเข้มยังเข้มเท่าเดิม
    ctx.globalAlpha = dark ? 0.35 : 0.6;
    ctx.fillStyle = s.color;
    ctx.fillRect(s.x, s.y, s.w, s.h);
  } else if (s.type === 'blur') {
    const blurred = blurTile(s, base);
    if (blurred) {
      const { tile, area, cell } = blurred;
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(tile, 0, 0, area.w / cell, area.h / cell, area.x, area.y, area.w, area.h);
    }
  }
  ctx.restore();
}
