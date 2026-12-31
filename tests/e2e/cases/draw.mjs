// I. เครื่องมือวาดบนภาพในหน้า Preview
// ตรวจจากพิกเซลจริง: เทียบภาพกับต้นฉบับแล้วต้องต่างเฉพาะตรงที่วาด
import assert from 'node:assert/strict';
import { sleep, until } from '../lib/browser.mjs';
import { HEADER_RGB } from '../lib/fixtures.mjs';
import { download } from './other.mjs';

const RED = [225, 29, 72];

class Drawing {
  static async open(ctx, path = '/strip?h=3000&text=1') {
    const page = await ctx.browser.open(ctx.server.url(path));
    await ctx.snap.start(page);
    const { page: pv, ...info } = await ctx.snap.preview();
    await ctx.browser.activate(pv);
    // เทียบสองภาพ คืนกล่องที่คลุมพิกเซลที่ต่างกัน (null = เหมือนกันทุกพิกเซล)
    await pv.eval(() => {
      window.__diff = (a, b) => {
        if (a.width !== b.width || a.height !== b.height) return 'ขนาดไม่เท่ากัน';
        const [p, q] = [a, b].map((c) => new Uint32Array(c.getContext('2d').getImageData(0, 0, c.width, c.height).data.buffer));
        let box = null;
        for (let i = 0; i < p.length; i++) {
          if (p[i] === q[i]) continue;
          const x = i % a.width;
          const y = (i - x) / a.width;
          box ??= { left: x, top: y, right: x, bottom: y };
          box.left = Math.min(box.left, x);
          box.right = Math.max(box.right, x);
          box.bottom = y;
        }
        return box;
      };
    });
    return Object.assign(new Drawing(), { ctx, page: pv, ...info });
  }

  /** พิกัดภาพเต็ม → พิกัดบนจอ */
  toScreen(p) {
    return this.page.eval((p) => {
      const r = canvas.getBoundingClientRect();
      const scale = r.width / canvas.width;
      return { x: r.left + (p.x - doc.view.x) * scale, y: r.top + (p.y - doc.view.y) * scale };
    }, p);
  }

  mouse(type, { x, y }, clickCount = 1) {
    return this.page.send('Input.dispatchMouseEvent', {
      type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount
    });
  }

  async clickScreen(at, clickCount) {
    await this.mouse('mousePressed', at, clickCount);
    await this.mouse('mouseReleased', at, clickCount);
  }

  /** พิกัดบนจอของจุดในภาพ ซึ่งต้องเห็นอยู่จริง ไม่ถูกแถบเครื่องมือบังหรืออยู่นอกจอ */
  async visiblePoint(p) {
    const at = await this.toScreen(p);
    const isOnImage = await this.page.eval(({ x, y }) => drawLayer.contains(document.elementFromPoint(x, y)) || document.elementFromPoint(x, y) === canvas, at);
    assert.ok(isOnImage, `เทสผิด: จุด ${JSON.stringify(p)} ไม่ได้อยู่บนภาพที่เห็น`);
    return at;
  }

  async click(p, clickCount) {
    await this.clickScreen(await this.visiblePoint(p), clickCount);
  }

  /** ลากจาก a ไป b (พิกัดภาพเต็ม) hold = ทำก่อนปล่อยเมาส์ */
  async drag(a, b, hold) {
    const [from, to] = [await this.visiblePoint(a), await this.visiblePoint(b)];
    await this.mouse('mousePressed', from);
    for (let i = 1; i <= 4; i++) {
      await this.mouse('mouseMoved', { x: from.x + ((to.x - from.x) * i) / 4, y: from.y + ((to.y - from.y) * i) / 4 });
    }
    await hold?.();
    await this.mouse('mouseReleased', to);
  }

  /** กดปุ่มด้วยเมาส์จริง ปุ่มต้องไม่ถูกอะไรบัง */
  async press(selector) {
    const at = await this.page.eval((selector) => {
      const el = document.querySelector(selector);
      const r = el.getBoundingClientRect();
      const [x, y] = [r.x + r.width / 2, r.y + r.height / 2];
      return { x, y, reachable: !el.disabled && el.contains(document.elementFromPoint(x, y)) };
    }, selector);
    assert.ok(at.reachable, `กด ${selector} ไม่ได้: ${JSON.stringify(at)}`);
    await this.clickScreen(at);
  }

  tool(id) {
    return this.press(`[data-tool=${id}]`);
  }

  async key(code, key, modifiers = 0) {
    const windowsVirtualKeyCode = { Escape: 27, Delete: 46, Enter: 13 }[code] || code.charCodeAt(3);
    for (const type of ['keyDown', 'keyUp']) {
      await this.page.send('Input.dispatchKeyEvent', { type, code, key, modifiers, windowsVirtualKeyCode });
    }
  }

  type(text) {
    return this.page.send('Input.insertText', { text });
  }

  shapes() {
    return this.page.eval('doc.shapes');
  }

  /** ส่วนที่ภาพผลลัพธ์ต่างจากต้นฉบับ (ใช้เมื่อยังไม่ได้ตัดภาพ) */
  changed() {
    return this.page.eval('__diff(canvas, originalFullCanvas)');
  }

  pixel(x, y, from = 'canvas') {
    return this.page.eval(`[...${from}.getContext('2d').getImageData(${Math.round(x)}, ${Math.round(y)}, 1, 1).data].slice(0, 3)`);
  }

  /** ไฟล์ PNG ที่บันทึกต้องเหมือนภาพที่เห็นทุกพิกเซล */
  async assertSavedAsSeen() {
    const { bytes } = await download(this.ctx, this, 'downloadPngBtn');
    const diff = await this.page.eval(async (data) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const copy = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height });
      copy.getContext('2d').drawImage(image, 0, 0);
      return __diff(copy, canvas);
    }, bytes.toString('base64'));
    assert.equal(diff, null, 'ไฟล์ PNG ไม่ตรงกับภาพบนจอ');
  }
}

const near = (actual, expected, tolerance, what) =>
  assert.ok(
    actual.every((v, i) => Math.abs(v - expected[i]) <= tolerance),
    `${what}: ได้ ${JSON.stringify(actual)} ควรเป็น ${JSON.stringify(expected)}`
  );
/** กล่องที่เปลี่ยนต้องตรงกับที่ลากไว้ คลาดได้เท่าความหนาเส้นและขอบ */
const assertChangedAround = (box, [left, top, right, bottom], tolerance = 14) =>
  near([box.left, box.top, box.right, box.bottom], [left, top, right, bottom], tolerance, 'พื้นที่ที่เปลี่ยน');

const wide = { width: 1400, height: 900 }; // ภาพกว้างกว่า 1,100px จึงถูกย่อบนจอ: พิกัดเมาส์กับพิกัดภาพไม่เท่ากัน

export default [
  {
    id: 'I0',
    title: 'ทุกปุ่มอยู่ในจอที่ความกว้างหน้าต่างต่างๆ และแถบเครื่องมือวาดไม่ทำให้ภาพขยับ',
    async run(ctx) {
      const d = await Drawing.open(ctx);
      const top = () => d.page.eval('canvas.getBoundingClientRect().top');
      const before = await top();
      await d.press('#drawToggleBtn');
      assert.equal(await top(), before);
      await d.page.send('Emulation.setDeviceMetricsOverride', { width: 960, height: 720, deviceScaleFactor: 1, mobile: false });
      const halfScreen = await top();
      await d.press('#cropToggleBtn');
      assert.equal(await top(), halfScreen, 'ภาพขยับตอนเปิดตัดภาพในหน้าต่างครึ่งจอ');
      await d.press('#drawToggleBtn');
      assert.equal(await top(), halfScreen);
      assert.equal(await d.page.eval('cropState.active'), false, 'เปิดเครื่องมือวาดแล้วการตัดภาพต้องปิด');

      await d.page.eval('resetCropBtn.classList.remove("hidden")'); // แถบบนตอนมีปุ่มครบที่สุด
      for (const width of [600, 945, 1024, 1280, 1920]) {
        await d.page.send('Emulation.setDeviceMetricsOverride', { width, height: 720, deviceScaleFactor: 1, mobile: false });
        const outside = await d.page.eval(() =>
          [...document.querySelectorAll('.topbar button, .topbar select, #drawToolbar button')].filter((b) => {
            const r = b.getBoundingClientRect();
            return r.left < 0 || r.right > document.documentElement.clientWidth || r.top < 0 || r.bottom > innerHeight;
          }).map((b) => b.id || b.title)
        );
        const heights = await d.page.eval('[document.querySelector(".topbar").offsetHeight, drawToolbar.offsetHeight]');
        ctx.note(`กว้าง ${width}: แถบบนสูง ${heights[0]} แถบเครื่องมือสูง ${heights[1]}`);
        await d.page.screenshot(ctx.shot(width));
        assert.deepEqual(outside, [], `ปุ่มหลุดจอที่ความกว้าง ${width}`);
      }
    }
  },
  {
    id: 'I1',
    title: 'ลูกศรและกรอบลงตรงที่ลาก ส่วนอื่นของภาพไม่เปลี่ยน และไฟล์ PNG ตรงกับที่เห็น',
    launch: wide,
    async run(ctx) {
      const d = await Drawing.open(ctx);
      await d.press('#drawToggleBtn');
      await d.drag({ x: 300, y: 300 }, { x: 600, y: 500 }, async () => {
        await d.page.screenshot(ctx.shot('dragging'));
        assert.equal(await d.changed(), null, 'ระหว่างลาก ภาพจริงต้องยังไม่ถูกแก้');
        const inkOnDraft = await d.page.eval(() =>
          draftCanvas.getContext('2d').getImageData(0, 0, draftCanvas.width, draftCanvas.height).data.some((v) => v)
        );
        assert.ok(inkOnDraft, 'ต้องเห็นลูกศรระหว่างลาก');
      });
      assertChangedAround(await d.changed(), [300, 300, 600, 500]);
      near(await d.pixel(450, 400), RED, 2, 'สีกลางลูกศร');

      await d.tool('rect');
      await d.drag({ x: 1000, y: 350 }, { x: 800, y: 250 }); // ลากย้อนขึ้นซ้ายก็ได้
      near(await d.pixel(900, 250), RED, 2, 'สีเส้นกรอบ');
      near(await d.pixel(900, 330), await d.pixel(900, 330, 'originalFullCanvas'), 0, 'ในกรอบต้องไม่เปลี่ยน');
      assertChangedAround(await d.changed(), [300, 250, 1000, 500]);
      await d.page.screenshot(ctx.shot());

      await d.drag({ x: 400, y: 600 }, { x: 700, y: 700 }, () => d.key('Escape', 'Escape'));
      assert.equal((await d.shapes()).length, 2, 'กด Esc ระหว่างลากต้องยกเลิก');
      await d.click({ x: 400, y: 600 });
      assert.equal((await d.shapes()).length, 2, 'คลิกเฉยๆ ต้องไม่ได้ชิ้นงาน');
      await d.assertSavedAsSeen();
    }
  },
  {
    id: 'I2',
    title: 'ข้อความ: ตำแหน่งตอนพิมพ์ตรงกับในภาพ แก้ภายหลังได้ และข้อความที่พิมพ์ค้างไม่หายตอนกดบันทึก',
    launch: wide,
    async run(ctx) {
      const d = await Drawing.open(ctx, '/strip?h=3000');
      await d.press('#drawToggleBtn');
      await d.tool('text');
      await d.click({ x: 300, y: 400 });
      await d.type('ปิดชื่อที่นี่ก่อนส่ง\nABC 123');
      // เทียบขอบเขตของสีแดงบนจอ ตอนอยู่ในกล่องพิมพ์กับตอนลงภาพแล้ว
      const redOnScreen = async (label) => {
        await d.page.eval(() => {
          for (const el of document.querySelectorAll('.draw-editor, #selectionBox')) {
            Object.assign(el.style, { caretColor: 'transparent', outline: 'none', boxShadow: 'none' });
          }
        });
        await d.page.screenshot(ctx.shot(label));
        const { data } = await d.page.send('Page.captureScreenshot', { format: 'png' });
        return d.page.eval(async (data) => {
          const image = new Image();
          image.src = `data:image/png;base64,${data}`;
          await image.decode();
          const c = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height });
          const x = c.getContext('2d');
          x.drawImage(image, 0, 0);
          const top = document.querySelector('.topbar').offsetHeight + 80;
          const area = x.getImageData(0, top, c.width, 500);
          const out = [1e9, 1e9, 0, 0];
          for (let i = 0; i < area.data.length; i += 4) {
            const [r, g, b] = area.data.subarray(i, i + 3);
            if (r < 180 || g > 110 || b > 130) continue;
            const [px, py] = [(i / 4) % c.width, Math.floor(i / 4 / c.width) + top];
            out[0] = Math.min(out[0], px); out[1] = Math.min(out[1], py);
            out[2] = Math.max(out[2], px); out[3] = Math.max(out[3], py);
          }
          return out;
        }, data);
      };
      const typing = await redOnScreen('typing');
      assert.equal(await d.changed(), null, 'ระหว่างพิมพ์ ภาพจริงต้องยังไม่ถูกแก้');
      await d.click({ x: 300, y: 650 }); // คลิกที่อื่น = พิมพ์เสร็จ และต้องไม่เปิดกล่องใหม่ทันที
      assert.equal(await d.page.eval('document.querySelectorAll(".draw-editor").length'), 0);
      const placed = await redOnScreen('placed');
      ctx.note(`ขอบเขตข้อความบนจอ ตอนพิมพ์ ${typing} ลงภาพแล้ว ${placed}`);
      near(placed, typing, 2, 'ตำแหน่งข้อความ');

      // ดับเบิลคลิกเพื่อแก้ข้อความเดิม แล้วกดบันทึกทั้งที่ยังพิมพ์ค้าง
      await d.tool('select');
      await d.click({ x: 330, y: 400 });
      await d.click({ x: 330, y: 400 }, 2);
      assert.equal(await d.page.eval('document.activeElement.value'), 'ปิดชื่อที่นี่ก่อนส่ง\nABC 123');
      await d.page.eval('document.activeElement.setSelectionRange(0, 99)');
      await d.type('แก้แล้ว');
      await d.assertSavedAsSeen();
      assert.deepEqual((await d.shapes()).map((s) => s.text), ['แก้แล้ว']);

      // ข้อความชิดขอบขวาต้องถูกเลื่อนกลับเข้ามาในภาพ
      await d.tool('text');
      await d.click({ x: d.width - 20, y: 550 });
      await d.type('ข้อความยาวชิดขอบขวาของภาพ');
      await d.key('Enter', 'Enter', 2); // Ctrl+Enter
      await d.page.screenshot(ctx.shot('edge'));
      const box = await d.page.eval('shapeBox(doc.shapes.at(-1))');
      assert.ok(box.x + box.w <= d.width + 1, `ล้นขอบขวา: ${JSON.stringify(box)}`);

      // กล่องว่างไม่ทิ้งอะไรไว้
      await d.click({ x: 300, y: 650 });
      await d.key('Escape', 'Escape');
      assert.equal((await d.shapes()).length, 2);
      assert.equal(await d.page.eval('isDrawing'), true, 'Esc ในกล่องข้อความต้องไม่ปิดเครื่องมือวาด');
    }
  },
  {
    id: 'I3',
    title: 'เบลอ: ข้อมูลเดิมไม่เหลือในภาพ ชิ้นอื่นที่พาดผ่านไม่ทำให้เปลี่ยน และย้อนกลับได้ครบทุกพิกเซล',
    launch: wide,
    async run(ctx) {
      const d = await Drawing.open(ctx);
      await d.press('#drawToggleBtn');
      await d.tool('blur');
      await d.drag({ x: 0, y: 300 }, { x: 960, y: 700 });
      await d.page.screenshot(ctx.shot());
      assertChangedAround(await d.changed(), [0, 300, 960, 700], 24); // ขอบขวาเป็นพื้นขาว อาจต่างจากเดิมทีละช่อง
      const colors = () => d.page.eval(() => {
        const read = (c) => new Uint32Array(c.getContext('2d').getImageData(2, 302, 950, 390).data.buffer);
        const [now, before] = [read(canvas), read(originalFullCanvas)];
        return { cells: new Set(now).size, before: new Set(before).size, same: now.filter((v, i) => v === before[i] && v !== 0xffffffff).length };
      });
      const { cells, before, same } = await colors();
      ctx.note(`สีในพื้นที่เบลอ: เดิม ${before} เหลือ ${cells} พิกเซลที่บังเอิญตรงกับของเดิม ${same}`);
      const { size, unit } = (await d.shapes())[0];
      const cell = await d.page.eval(`BLUR_CELL.${size} * ${unit}`);
      assert.ok(cell >= 20, `ช่องเล็กไป: ${cell}px`);
      assert.ok(cells <= Math.ceil(960 / cell + 1) * Math.ceil(400 / cell + 1), 'ต้องมีสีเดียวต่อช่อง');
      assert.ok(same < 950 * 390 * 0.001, 'ยังมีพิกเซลเดิมเหลืออยู่');

      // เริ่มเบลอใหม่จากในชิ้นเดิม ต้องไม่ลากชิ้นเดิมหนีจนเปิดข้อมูลที่ปิดไว้
      await d.drag({ x: 500, y: 500 }, { x: 980, y: 600 });
      assert.equal((await d.shapes()).length, 2);
      await d.key('KeyZ', 'ผ', 2);

      await d.page.eval(() => {
        window.__blurred = Object.assign(document.createElement('canvas'), { width: canvas.width, height: canvas.height });
        __blurred.getContext('2d').drawImage(canvas, 0, 0);
      });
      const sinceBlur = () => d.page.eval('__diff(canvas, __blurred)');
      await d.tool('arrow');
      await d.drag({ x: 100, y: 200 }, { x: 800, y: 720 });
      assertChangedAround(await sinceBlur(), [100, 200, 800, 720]);
      await d.key('KeyZ', 'ผ', 2); // Ctrl+Z ตอนแป้นพิมพ์เป็นภาษาไทย
      assert.equal(await sinceBlur(), null, 'ช่องเบลอต้องเหมือนเดิมหลังวาดทับแล้วย้อนกลับ');
      await d.key('KeyZ', 'ผ', 2);
      assert.equal(await d.changed(), null, 'ย้อนกลับหมดแล้วภาพต้องเหมือนต้นฉบับ');
      await d.key('KeyY', 'ั', 2);
      assert.equal(await sinceBlur(), null);
      await d.assertSavedAsSeen();
    }
  },
  {
    id: 'I4',
    title: 'ไฮไลต์: ตัวหนังสือเข้มยังเข้ม และบนพื้นมืดยังมองเห็น',
    async run(ctx) {
      const d = await Drawing.open(ctx, '/strip?h=3000&text=1&chrome=1');
      await d.press('#drawToggleBtn');
      await d.tool('highlight');
      await d.drag({ x: 690, y: 300 }, { x: 900, y: 380 });
      const darkest = await d.page.eval(() => {
        const min = (c) => c.getContext('2d').getImageData(700, 305, 190, 70).data.filter((_, i) => i % 4 === 0).reduce((m, v) => Math.min(m, v), 255);
        return [min(canvas), min(originalFullCanvas)];
      });
      ctx.note(`จุดเข้มสุดของตัวหนังสือ: ในไฮไลต์ ${darkest[0]} เดิม ${darkest[1]}`);
      assert.ok(darkest[0] <= darkest[1] + 5, 'ตัวหนังสือจางลงเพราะไฮไลต์');
      const [r, g, b] = await d.pixel(895, 375);
      assert.ok(r > 240 && g > 200 && b < 160, `พื้นขาวต้องเป็นสีเหลือง: ${[r, g, b]}`);

      // ไฮไลต์บรรทัดถัดไปโดยเริ่มที่มุมล่างซ้ายของชิ้นก่อน ต้องได้ชิ้นใหม่ ไม่ใช่ไปย้ายหรือยืดชิ้นเดิม
      const first = (await d.shapes())[0];
      await d.drag({ x: first.x, y: first.y + first.h }, { x: 880, y: 440 });
      assert.deepEqual([(await d.shapes()).length, (await d.shapes())[0]], [2, first]);

      await d.drag({ x: 300, y: 10 }, { x: 600, y: 50 }); // แถบ header สีเขียวเข้ม
      const onDark = await d.pixel(450, 30);
      await d.page.screenshot(ctx.shot());
      assert.ok(onDark[0] - HEADER_RGB[0] > 60, `มองไม่เห็นบนพื้นมืด: ${onDark}`);
      const disabled = await d.page.eval('[...document.querySelectorAll("[data-color]:disabled")].map((b) => b.title)');
      assert.deepEqual(disabled, ['ดำ', 'ขาว']);
    }
  },
  {
    id: 'I5',
    title: 'เลือก ย้าย ปรับขนาด เปลี่ยนสี ลบ ย้อนกลับ และทำซ้ำ (คีย์ลัดใช้ได้ตอนแป้นพิมพ์เป็นภาษาไทย)',
    launch: wide,
    async run(ctx) {
      const d = await Drawing.open(ctx);
      const box = async () => {
        const { x, y, w, h } = (await d.shapes())[0];
        return [x, y, w, h];
      };
      await d.press('#drawToggleBtn');
      await d.key('KeyR', 'พ');
      await d.drag({ x: 300, y: 300 }, { x: 500, y: 400 });
      await d.key('KeyV', 'อ');
      await d.click({ x: 700, y: 700 }); // เลิกเลือก
      assert.equal(await d.page.eval('selected'), null);
      await d.drag({ x: 400, y: 300 }, { x: 460, y: 380 }); // จับที่เส้นขอบบน
      near(await box(), [360, 380, 200, 100], 2, 'หลังย้าย');
      await d.page.screenshot(ctx.shot('selected'));

      const handle = await d.page.eval(() => {
        const r = document.querySelector('#selectionBox .handle-se').getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      await d.mouse('mousePressed', handle);
      const target = await d.toScreen({ x: 700, y: 600 });
      await d.mouse('mouseMoved', target);
      await d.mouse('mouseReleased', target);
      near(await box(), [360, 380, 340, 220], 3, 'หลังปรับขนาด');

      await d.press('[data-color="#2563eb"]');
      await d.press('[data-size=l]');
      const styled = (await d.shapes())[0];
      assert.deepEqual([styled.color, styled.size], ['#2563eb', 'l']);
      near(await d.pixel(500, styled.y), [37, 99, 235], 2, 'สีใหม่');
      const final = await d.changed();
      assertChangedAround(final, [360, 380, 700, 600], 18); // ไม่มีรอยของตำแหน่งเดิมเหลืออยู่

      await d.key('Delete', 'Delete');
      assert.equal(await d.changed(), null);
      for (let i = 0; i < 6; i++) await d.key('KeyZ', 'ผ', 2);
      assert.deepEqual([(await d.shapes()).length, await d.changed()], [0, null]);
      assert.equal(await d.page.eval('undoBtn.disabled && !redoBtn.disabled'), true);
      for (let i = 0; i < 5; i++) await d.press('#redoBtn');
      assert.deepEqual(await d.changed(), final, 'ทำซ้ำแล้วต้องได้ภาพเดิม');

      await d.key('Escape', 'Escape');
      assert.equal(await d.page.eval('isDrawing'), false);
      // ปิดเครื่องมือแล้วคลิกภาพยังสลับซูมได้เหมือนเดิม
      await d.click({ x: 200, y: 200 });
      assert.equal(await d.page.eval('isActualSize'), true);
    }
  },
  {
    id: 'I6',
    title: 'วาด → ตัดภาพ → วาดต่อ → คืนภาพเต็ม: ทุกชิ้นอยู่ตำแหน่งเดิมของหน้า',
    launch: wide,
    async run(ctx) {
      const d = await Drawing.open(ctx);
      await d.press('#drawToggleBtn');
      await d.tool('rect');
      await d.drag({ x: 300, y: 300 }, { x: 500, y: 400 });
      const first = await d.changed();
      await d.press('#cropToggleBtn');
      assert.equal(await d.page.eval('isDrawing'), false, 'เปิดตัดภาพแล้วเครื่องมือวาดต้องปิด');
      await d.page.eval('Object.assign(cropState, { x: 200, y: 200, w: 800, h: 500 }); renderCropBox()');
      await d.press('#applyCropBtn');
      await sleep(600); // เลื่อนกลับบนสุดแบบนุ่มนวล
      assert.deepEqual(await d.page.eval('[canvas.width, canvas.height]'), [800, 500]);
      near(await d.pixel(200, 100), RED, 2, 'เส้นกรอบในภาพที่ตัดแล้ว');

      await d.press('#drawToggleBtn');
      await d.drag({ x: 700, y: 450 }, { x: 900, y: 600 });
      near(await d.pixel(600, 250), RED, 2, 'กรอบที่วาดหลังตัด');
      await d.page.screenshot(ctx.shot('cropped'));
      await d.assertSavedAsSeen();

      await d.press('#resetCropBtn');
      await d.page.screenshot(ctx.shot('restored'));
      assertChangedAround(await d.changed(), [first.left, first.top, 900, 600]);
      near(await d.pixel(800, 450), RED, 2, 'กรอบที่สองในภาพเต็ม');

      const sizes = [];
      for (let i = 0; i < 4; i++) {
        await d.key('KeyZ', 'z', 2);
        sizes.push(await d.page.eval('[canvas.width, canvas.height, doc.shapes.length].join()'));
      }
      const full = `${d.width},${d.height}`;
      assert.deepEqual(sizes, ['800,500,2', '800,500,1', `${full},1`, `${full},0`]);
      assert.equal(await d.changed(), null);
    }
  },
  {
    id: 'I7',
    title: 'ซูม 100% บนจอ DPR 2: วาดยาวเกินจอได้ เริ่มวาดใกล้ขอบจอแล้วหน้าไม่เลื่อนหนี',
    launch: { dpr: 2 },
    async run(ctx) {
      const d = await Drawing.open(ctx);
      await d.press('#zoomToggleBtn');
      await d.press('#drawToggleBtn');
      await d.tool('rect');
      const scroll = () => d.page.eval('[scrollY, canvasWrapper.scrollLeft].map(Math.round)');
      await d.page.eval('scrollTo(0, 600)');
      const nearEdge = await d.page.eval(() => {
        const r = canvas.getBoundingClientRect();
        const y = document.querySelector('.topbar').getBoundingClientRect().bottom + 5;
        return { from: { x: r.left + 200, y }, to: { x: r.left + 330, y: y + 60 } };
      });
      await d.mouse('mousePressed', nearEdge.from);
      await d.mouse('mouseMoved', nearEdge.to);
      await sleep(400);
      await d.mouse('mouseReleased', nearEdge.to);
      assert.deepEqual(await scroll(), [600, 0], 'หน้าเลื่อนหนีตอนเริ่มวาดใกล้ขอบบน');
      assert.equal((await d.shapes()).length, 1);

      const start = { x: 700, y: 900 };
      const from = await d.visiblePoint(start);
      const corner = await d.page.eval('({ x: canvasWrapper.getBoundingClientRect().right - 5, y: innerHeight - 5 })');
      await d.mouse('mousePressed', from);
      await d.mouse('mouseMoved', corner);
      await until(() => d.page.eval('drag.after && drag.after.h > innerHeight * 3 && drag.after.x + drag.after.w >= canvas.width - 20'), {
        what: 'ลากจนยาวเกินจอและถึงขอบขวาของภาพ'
      });
      await d.page.screenshot(ctx.shot('dragging'));
      await d.mouse('mouseReleased', corner);
      const { x, y, w, h } = (await d.shapes()).at(-1);
      ctx.note(`กรอบ ${Math.round(w)} × ${Math.round(h)} px เลื่อนหน้าไป ${await scroll()}`);
      near([x, y], [700, 900], 2, 'จุดเริ่มต้องไม่ขยับตามการเลื่อน');
      near(await d.pixel(700, y + h / 2), RED, 2, 'เส้นซ้ายตรงกลาง');
      await d.page.screenshot(ctx.shot());
    }
  },
  {
    id: 'I8',
    title: 'ระหว่างสร้าง PDF วาดหรือย้อนกลับไม่ได้ และทุกหน้ามาจากภาพเดียวกัน',
    async run(ctx) {
      const d = await Drawing.open(ctx, '/strip?h=9000');
      await d.press('#drawToggleBtn');
      await d.tool('rect');
      await d.drag({ x: 300, y: 100 }, { x: 500, y: 200 });
      await d.tool('text');
      await d.click({ x: 300, y: 250 });
      await d.type('พิมพ์ค้างไว้');
      await d.page.eval(() => {
        // หยุดกลางทางหลังทำหน้าแรก จนกว่าเทสจะปล่อย
        const slice = sliceCanvasToJpegBytes;
        window.__slices = 0;
        sliceCanvasToJpegBytes = async (...args) => {
          const result = await slice(...args);
          if (++window.__slices === 1) await new Promise((r) => (window.__resume = r));
          return result;
        };
        document.getElementById('pdfModeSelect').value = 'a4';
        document.getElementById('downloadPdfBtn').click();
      });
      await until(() => d.page.eval('Boolean(window.__resume)'), { what: 'PDF หน้าแรก' });
      assert.equal((await d.shapes()).length, 2, 'ข้อความที่พิมพ์ค้างต้องลงภาพก่อนสร้าง PDF');
      await d.tool('rect');
      await d.drag({ x: 300, y: 320 }, { x: 500, y: 420 });
      await d.key('KeyZ', 'z', 2);
      assert.equal((await d.shapes()).length, 2);
      assert.match(await d.page.eval('statusBanner.textContent'), /กำลังสร้าง PDF/);
      await d.page.screenshot(ctx.shot());
      await d.page.eval('__resume()');
      await until(() => d.page.eval('!isExportingPdf'), { what: 'PDF เสร็จ' });
      await d.drag({ x: 300, y: 320 }, { x: 500, y: 420 });
      assert.equal((await d.shapes()).length, 3, 'PDF เสร็จแล้วต้องวาดต่อได้');
    }
  },
  {
    id: 'I9',
    title: 'รีเฟรชทั้งที่ยังไม่บันทึกสิ่งที่วาด เบราว์เซอร์ถามก่อน บันทึกแล้วไม่ถาม',
    async run(ctx) {
      const d = await Drawing.open(ctx);
      const dialogs = [];
      ctx.browser.on('Page.javascriptDialogOpening', (e, sid) => {
        dialogs.push(e.type);
        ctx.browser.send('Page.handleJavaScriptDialog', { accept: false }, sid);
      });
      await d.page.send('Page.enable');
      await d.press('#drawToggleBtn');
      await d.drag({ x: 300, y: 300 }, { x: 500, y: 400 });
      const reload = () => d.page.send('Page.reload').catch(() => {});
      reload();
      await until(() => dialogs.length === 1, { what: 'คำถามก่อนออกจากหน้า' });
      assert.deepEqual(dialogs, ['beforeunload']);
      assert.equal((await d.shapes()).length, 1, 'ตอบว่าอยู่ต่อแล้วสิ่งที่วาดต้องยังอยู่');

      await d.assertSavedAsSeen();
      reload();
      await until(() => d.page.eval('document.getElementById("pageTitle").textContent.includes("ไม่พบภาพ")').catch(() => false), { what: 'รีเฟรชสำเร็จ' });
      assert.equal(dialogs.length, 1, 'บันทึกแล้วต้องไม่ถามอีก');
    }
  }
];
