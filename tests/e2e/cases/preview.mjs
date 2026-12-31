// G5–G8 หน้า Preview: ข้อความเตือน, ตัดภาพ, ปุ่มเมื่อไม่มีภาพ, ข้อมูลที่ค้างในเครื่อง
import assert from 'node:assert/strict';
import { sleep, until } from '../lib/browser.mjs';
import { OTHER_TAG, TARGET_TAG } from '../lib/fixtures.mjs';
import { assertSeamless, readStrip } from '../lib/scrollsnap.mjs';

const mouse = (page, type, x, y) =>
  page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
async function clickAt(page, x, y) {
  await mouse(page, 'mousePressed', x, y);
  await mouse(page, 'mouseReleased', x, y);
}
/** กลาง element ในจอ และสิ่งที่อยู่บนสุดตรงนั้นจริง */
const centerOf = (page, selector) =>
  page.eval((selector) => {
    const el = document.querySelector(selector);
    const r = el.getBoundingClientRect();
    const [x, y] = [r.x + r.width / 2, r.y + r.height / 2];
    return { x, y, reachable: el.contains(document.elementFromPoint(x, y)) };
  }, selector);
const click = async (page, selector) => {
  const at = await centerOf(page, selector);
  assert.ok(at.reachable, `กด ${selector} ไม่ได้: ${JSON.stringify(at)}`);
  await clickAt(page, at.x, at.y);
};
const storedCaptures = (snap) =>
  snap.sw.eval(() => chrome.storage.local.get(null).then((all) => Object.values(all).filter((v) => v && v.frames).length));

export default [
  {
    id: 'G5',
    title: 'ข้อความใน Preview เห็นได้แม้เลื่อนลงมา และไม่ทำให้ภาพขยับ',
    async run(ctx) {
      const page = await ctx.browser.open(ctx.server.url('/strip?h=9000'));
      await ctx.snap.start(page);
      const pv = await ctx.snap.preview();
      await ctx.browser.activate(pv.page);
      await pv.page.eval(() => scrollTo(0, 3000));
      const top = () => pv.page.eval('document.getElementById("resultCanvas").getBoundingClientRect().top');
      const before = await top();
      await click(pv.page, '#downloadPngBtn');
      const box = await until(
        () => pv.page.eval(() => {
          const el = document.getElementById('statusBanner');
          const r = el.getBoundingClientRect();
          return el.textContent.includes('PNG') && { top: r.top, bottom: r.bottom, height: innerHeight, hidden: el.classList.contains('hidden') };
        }),
        { what: 'ข้อความบันทึก PNG' }
      );
      await pv.page.screenshot(ctx.shot());
      assert.ok(!box.hidden && box.top > 0 && box.bottom < box.height, JSON.stringify(box));
      assert.equal(await top(), before, 'ภาพขยับเพราะข้อความ');
    }
  },
  {
    id: 'G6',
    title: 'ตัดภาพที่ซูม 100% เมื่อภาพกว้างกว่าหน้าต่าง',
    launch: { dpr: 2 },
    async run(ctx) {
      const page = await ctx.browser.open(ctx.server.url('/strip?h=3000'));
      await ctx.snap.start(page);
      const pv = await ctx.snap.preview();
      await ctx.browser.activate(pv.page);
      await click(pv.page, '#zoomToggleBtn');
      await click(pv.page, '#cropToggleBtn');
      await pv.page.screenshot(ctx.shot());
      const crop = () => pv.page.eval('({ right: cropState.x + cropState.w, width: canvas.width })');
      assert.ok((await crop()).right < pv.width / 2, 'กรอบเริ่มต้นต้องอยู่ในส่วนที่เห็น');

      // ลากขอบขวาไปชิดขอบหน้าต่างค้างไว้: ภาพเลื่อนตามจนเลือกถึงขอบขวาสุดได้
      const handle = await centerOf(pv.page, '#cropBox .handle-e');
      await mouse(pv.page, 'mousePressed', handle.x, handle.y);
      const edge = await pv.page.eval('canvasWrapper.getBoundingClientRect().right + 4');
      await mouse(pv.page, 'mouseMoved', edge, handle.y);
      await until(async () => (await crop()).right === pv.width, { what: 'ลากไปถึงขอบขวาของภาพ' });
      await mouse(pv.page, 'mouseReleased', edge, handle.y);
      await pv.page.screenshot(ctx.shot('right'));

      const left = await pv.page.eval('Math.round(cropState.x)');
      await click(pv.page, '#applyCropBtn');
      assert.equal(await pv.page.eval('canvas.width'), pv.width - left);
    }
  },
  {
    id: 'G7',
    title: 'ไม่มีภาพ: ปุ่มส่งออกกดไม่ได้ / ตัดภาพระหว่างสร้าง PDF ไม่ได้',
    async run(ctx) {
      const empty = await ctx.browser.open(`chrome-extension://${ctx.snap.id}/preview/preview.html`);
      await until(() => empty.eval('document.getElementById("pageTitle").textContent.includes("ไม่พบภาพ")'), { what: 'ข้อความไม่พบภาพ' });
      await empty.screenshot(ctx.shot('empty'));
      const enabled = await empty.eval(() => [...document.querySelectorAll('.topbar-actions button:not(.hidden), .topbar-actions select')].filter((b) => !b.disabled).map((b) => b.id));
      assert.deepEqual(enabled, []);
      await ctx.browser.send('Target.closeTarget', { targetId: empty.targetId });

      const page = await ctx.browser.open(ctx.server.url('/strip?h=15000'));
      await ctx.snap.start(page);
      const pv = await ctx.snap.preview();
      const widths = await pv.page.eval(async () => {
        const build = buildPdfBlobFromSlices;
        let slices;
        buildPdfBlobFromSlices = (s) => build((slices = s));
        document.getElementById('cropToggleBtn').click();
        const done = exportToPdf('a4');
        document.getElementById('applyCropBtn').click();
        await done;
        return [...new Set(slices.map((s) => s.widthPx))];
      });
      assert.deepEqual(widths, [pv.width], 'ทุกหน้าของ PDF ต้องมาจากภาพเดียวกัน');
    }
  },
  {
    id: 'G8',
    title: 'แคปสองครั้งติดกันได้ครบทั้งสองภาพ และปิด Preview เร็วแล้วไม่มีภาพค้างในเครื่อง',
    async run(ctx) {
      const { browser, snap, server } = ctx;
      const long = await browser.open(server.url('/strip?h=9000&title=long'));
      const short = await browser.open(server.url(`/strip?h=600&tag=${OTHER_TAG}&title=short`));
      await browser.activate(long);
      await snap.start(long);
      const first = await until(async () => (await browser.targets()).find((t) => t.type === 'page' && t.url.includes('preview.html')), { timeout: 60000, every: 10, what: 'Preview แรก' });
      await until(async () => !(await snap.sw.eval('currentSession.isCapturing')), { every: 10, what: 'แคปครั้งแรกปิดงาน' });
      await browser.activate(short);
      await snap.start(short);
      const second = await until(
        async () => (await browser.targets()).find((t) => t.type === 'page' && t.url.includes('preview.html') && t.targetId !== first.targetId),
        { timeout: 60000, what: 'Preview ที่สอง' }
      );
      for (const [target, tag, height] of [[first, TARGET_TAG, 9000], [second, OTHER_TAG, null]]) {
        const preview = await browser.attach(target.targetId);
        await until(() => preview.eval('document.getElementById("imageMeta")?.textContent.startsWith("ขนาดภาพ")'), { timeout: 30000, what: 'ต่อภาพเสร็จ' });
        assertSeamless(await readStrip({ page: preview }, { tag }).then((s) => (height ? s : { ...s, foreign: 0 })), height);
      }
      await until(async () => (await storedCaptures(snap)) === 0, { what: 'ข้อมูลถูกลบหลังต่อภาพเสร็จ' });

      // ปิด Preview ทันทีที่เปิด ก่อนต่อภาพเสร็จ
      const seen = new Set((await browser.targets()).map((t) => t.targetId));
      await browser.activate(long);
      await snap.start(long);
      const third = await until(async () => (await browser.targets()).find((t) => t.type === 'page' && t.url.includes('preview.html') && !seen.has(t.targetId)), { timeout: 60000, every: 5, what: 'Preview ที่สาม' });
      await browser.send('Target.closeTarget', { targetId: third.targetId });
      await sleep(1000);
      assert.equal(await storedCaptures(snap), 0, 'ภาพหน้าจอค้างอยู่ใน chrome.storage.local');
    }
  }
];
