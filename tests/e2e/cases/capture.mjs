// A. การแคปพื้นฐาน และ E. sticky / step / frame cap
import assert from 'node:assert/strict';
import { sleep, until } from '../lib/browser.mjs';
import { FLOAT_RGB, HEADER_RGB } from '../lib/fixtures.mjs';
import { assertRestored, assertSeamless, readStrip } from '../lib/scrollsnap.mjs';

const viewport = (page) => page.eval(() => ({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio }));

/** แคปหน้าที่มีแถบรหัสแล้วตรวจว่าครบและต่อสนิท */
async function captureAndCheck({ snap, shot, note }, page, height, { dpr = 1, start } = {}) {
  await snap.start(page, start);
  const pv = await snap.preview();
  await pv.page.screenshot(shot());
  const strip = await readStrip(pv, { dpr });
  note(`ภาพ ${pv.width}×${pv.height} px, ${pv.frames} เฟรม`);
  assertSeamless(strip, height);
  assert.equal(pv.toast, '', 'ไม่ควรมี toast เตือน');
  return { pv, strip };
}

/** แคปที่ DPR ใดๆ แล้วตรวจว่าต่อสนิททุก pixel จริงและกว้างเท่าพื้นที่ที่เห็นจริง */
async function captureAtDpr(ctx, url, height, dpr, { sidebar = 0, lastRowsUnreachable = 0 } = {}) {
  const page = await ctx.browser.open(ctx.server.url(url));
  // วัดแบบเดียวกับตอนแคป: ส่วนขยายซ่อน scrollbar ระหว่างแคป
  const vp = await page.eval(() => {
    const style = document.createElement('style');
    style.textContent = '*{scrollbar-width:none!important}*::-webkit-scrollbar{display:none!important}';
    document.head.appendChild(style);
    const size = { w: visualViewport.width, h: visualViewport.height, ih: innerHeight, dpr: devicePixelRatio };
    style.remove();
    return size;
  });
  assert.ok(Math.abs(vp.dpr - dpr) < 1e-6, `DPR ${vp.dpr}`);
  await ctx.snap.start(page);
  const pv = await ctx.snap.preview();
  await pv.page.screenshot(ctx.shot());
  const strip = await readStrip(pv, { dpr });
  ctx.note(`viewport ${vp.h} (innerHeight ${vp.ih}) → ภาพ ${pv.width}×${pv.height}, ${pv.frames} เฟรม, รอยต่อเพี้ยน ${strip.seams.length}${strip.seams.length ? ` ${JSON.stringify(strip.seams.slice(0, 3))}` : ''}`);
  assertSeamless(strip, height - lastRowsUnreachable);
  assert.ok(strip.maxDrift <= 1, `ตำแหน่งคลาดสะสม ${strip.maxDrift} px`);
  assert.ok(Math.abs(pv.width - (vp.w - sidebar) * dpr) <= 1, 'ความกว้างต้องเท่าพื้นที่ที่เห็นจริง × DPR');
  assert.ok(Math.abs(pv.height - height * dpr) <= 1 + lastRowsUnreachable * dpr, `ความสูงภาพ ${pv.height} ต้องเป็น ${height * dpr}`);
}

export default [
  {
    id: 'A1',
    title: 'หน้า static สั้น (1 เฟรม)',
    async run(ctx) {
      const page = await ctx.browser.open(ctx.server.url('/short'));
      const vp = await viewport(page);
      await ctx.snap.start(page);
      const pv = await ctx.snap.preview();
      await pv.page.screenshot(ctx.shot());
      assert.equal(pv.frames, 1);
      assert.deepEqual([pv.width, pv.height], [vp.w, vp.h]);
      assert.equal(await ctx.snap.previewCount(), 1);
    }
  },
  {
    id: 'A2',
    title: 'หน้ายาว 15,000 px + header sticky และปุ่มลอย',
    async run(ctx) {
      const { browser, snap, server, note } = ctx;
      const page = await browser.open(server.url('/strip?h=15000&chrome=1&title=A2'));
      await page.eval(() => window.scrollTo(0, 1234));
      await snap.recordBadge();
      const { pv } = await captureAndCheck(ctx, page, 15000);
      const seen = (await snap.badgeLog()).map(([, text]) => text);
      assert.ok(seen.includes('100%'), `badge ไม่ถึง 100%: ${seen}`);

      const deco = await pv.page.eval(
        (header, float) => {
          const c = document.getElementById('resultCanvas');
          const d = c.getContext('2d').getImageData(c.width - 100, 0, 1, c.height).data;
          const rows = { header: [], float: 0 };
          for (let i = 0; i < c.height; i++) {
            const is = (rgb) => rgb.every((v, k) => d[i * 4 + k] === v);
            if (is(header)) rows.header.push(i);
            if (is(float)) rows.float++;
          }
          return rows;
        },
        HEADER_RGB,
        FLOAT_RGB
      );
      assert.equal(deco.header.length, 60, 'header ต้องปรากฏครั้งเดียว สูง 60px');
      assert.equal(deco.header.at(-1), 59, 'header ต้องอยู่บนสุดเท่านั้น');
      assert.equal(deco.float, 0, 'ปุ่มลอยต้องไม่ติดมาในภาพ');
      await assertRestored(page, 1234);
      note('header ปรากฏครั้งเดียว ปุ่มลอยไม่ติด หน้าเว็บกลับไปตำแหน่งเลื่อนเดิม');
    }
  },
  {
    id: 'A3',
    title: 'DPR 2',
    launch: { dpr: 2 },
    async run(ctx) {
      await captureAtDpr(ctx, '/strip?h=8000', 8000, 2);
    }
  },
  // A4: DPR ไม่เป็นจำนวนเต็ม (Windows scale 110%–225%) กับหน้าต่างที่ทำให้ innerHeight ถูกปัดขึ้นและลง
  ...[1.1, 1.25, 1.5, 1.75, 2.25].flatMap((dpr) =>
    [800, 801].map((height) => ({
      id: `A4-${dpr}-${height}`,
      title: `DPR ${dpr} หน้าต่างสูง ${height}`,
      launch: { dpr, height },
      run: (ctx) => captureAtDpr(ctx, '/strip?h=8000', 8000, dpr)
    }))
  ),
  {
    id: 'A4-1.25-inner',
    title: 'DPR 1.25 scroll container ใน <div>',
    launch: { dpr: 1.25 },
    // Chrome ปัด clientHeight (655.6 → 656) จึงเลื่อน <div> ได้สุดแค่ 4,344: แถวครึ่ง px สุดท้ายไม่เคยแสดงบนจอ
    run: (ctx) => captureAtDpr(ctx, '/inner', 5000, 1.25, { sidebar: 200, lastRowsUnreachable: 1 })
  },
  {
    id: 'A5',
    title: 'Inner scroll container (หน้าจำลอง)',
    async run(ctx) {
      const page = await ctx.browser.open(ctx.server.url('/inner'));
      const vp = await viewport(page);
      const { pv } = await captureAndCheck(ctx, page, 5000);
      assert.equal(pv.width, vp.w - 200, 'ต้องได้เฉพาะพื้นที่เลื่อน ไม่รวม sidebar');
    }
  },
  {
    id: 'A6',
    title: 'กด Esc กลางทาง',
    async run(ctx) {
      const page = await ctx.browser.open(ctx.server.url('/strip?h=15000&chrome=1'));
      await ctx.snap.start(page);
      await ctx.snap.waitFrames(4);
      for (const type of ['keyDown', 'keyUp']) {
        await page.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      }
      const pv = await ctx.snap.preview();
      ctx.note(`หยุดที่ ${pv.frames} เฟรม`);
      assert.ok(pv.frames >= 4 && pv.frames <= 6);
      assertSeamless(await readStrip(pv));
      await assertRestored(page);
    }
  },
  {
    id: 'A7',
    title: 'คลิกไอคอนซ้ำระหว่างแคป',
    async run(ctx) {
      const page = await ctx.browser.open(ctx.server.url('/strip?h=15000&chrome=1'));
      await ctx.snap.start(page);
      await ctx.snap.waitFrames(4);
      await ctx.snap.clickIcon(page);
      const pv = await ctx.snap.preview();
      ctx.note(`หยุดที่ ${pv.frames} เฟรม`);
      assert.ok(pv.frames >= 4 && pv.frames <= 7);
      assertSeamless(await readStrip(pv));
      await assertRestored(page);
      assert.equal(await ctx.snap.popupOpen(), false, 'popup ต้องปิดเอง');
    }
  },
  {
    id: 'A8',
    title: '<body> เป็นตัวเลื่อน',
    async run(ctx) {
      const page = await ctx.browser.open(ctx.server.url('/body-scroller'));
      const { pv } = await captureAndCheck(ctx, page, 5000);
      assert.ok(pv.frames > 1);
    }
  },
  {
    id: 'A10',
    title: 'badge/tooltip กลับเป็นปกติหลังแคปเสร็จ',
    async run(ctx) {
      const page = await ctx.browser.open(ctx.server.url('/strip?h=2000'));
      await ctx.snap.recordBadge();
      await ctx.snap.start(page);
      await ctx.snap.preview();
      await sleep(4000); // badge "100%" ถูกล้างหลังเปิด Preview 1.5 วิ
      const texts = (await ctx.snap.badgeLog()).map(([, text]) => text);
      ctx.note(`ลำดับ badge: ${texts.map((t) => t || '(ล้าง)').join(' → ')}`);
      const b = await ctx.snap.badge();
      ctx.note(`4 วิหลังเปิด Preview: badge="${b.text}" tooltip=${JSON.stringify(b.title)}`);
      assert.equal(b.text, '');
      assert.ok(!texts.includes('⏸'), 'badge ขึ้น ⏸ ทั้งที่ผู้ใช้ไม่ได้สลับแท็บ');
      assert.equal(b.title, 'ScrollSnap - แคปหน้าจอยาว', 'tooltip ค้างหลังแคปเสร็จ');
    }
  },
  {
    id: 'A11',
    title: 'เริ่มแคปจากกลางหน้า บนหน้าที่วาดใหม่ช้าหลังเลื่อน (500 ms)',
    async run(ctx) {
      const page = await ctx.browser.open(ctx.server.url('/strip?h=4000&slow=500'));
      await page.eval(() => window.scrollTo(0, 1500));
      await sleep(1500);
      await captureAndCheck(ctx, page, 4000);
    }
  },
  {
    id: 'E1a',
    title: 'tiny: div เลื่อนได้สูง 40px ในหน้าที่เลื่อนได้',
    async run(ctx) {
      await captureAndCheck(ctx, await ctx.browser.open(ctx.server.url('/tiny')), 2000);
    }
  },
  {
    id: 'E1b',
    title: 'scroll container หลักโผล่ในจอไม่ถึง 50px',
    async run(ctx) {
      const page = await ctx.browser.open(ctx.server.url('/mostly-hidden'));
      const { state } = await ctx.snap.startExpectingError(page);
      ctx.note(`popup: ${state.error}`);
      assert.match(state.error, /เล็กเกินไป/);
      assert.equal(state.disabled, false);
      await assertRestored(page);
      assert.equal(await ctx.snap.previewCount(), 0);
    }
  },
  {
    id: 'E2a',
    title: 'หน้ายาว 40,000 px เพดาน 30,000 px',
    async run(ctx) {
      const page = await ctx.browser.open(ctx.server.url('/strip?h=40000'));
      await captureAndCheck(ctx, page, 30000, { start: { maxHeight: 30000 } });
    }
  },
  {
    id: 'E2b',
    title: 'จอเตี้ยมากจนถึงเพดาน 300 เฟรม',
    async run(ctx) {
      const page = await ctx.browser.open(ctx.server.url('/strip?h=40000'));
      // ความสูงหน้าต่างจริงย่อได้ไม่ถึง 100px จึงย่อ viewport ผ่าน DevTools
      await page.send('Emulation.setDeviceMetricsOverride', { width: 600, height: 90, deviceScaleFactor: 1, mobile: false });
      await until(async () => (await viewport(page)).h === 90, { what: 'viewport 90px' });
      await ctx.snap.start(page, { maxHeight: 30000 });
      const pv = await ctx.snap.preview({ timeout: 400000 });
      ctx.note(`${pv.frames} เฟรม, toast: ${pv.toast}`);
      assert.equal(pv.frames, 300);
      assert.match(pv.toast, /ถึงเพดาน 300 เฟรม/);
    }
  }
];
