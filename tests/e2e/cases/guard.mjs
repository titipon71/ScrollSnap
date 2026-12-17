// B. Active-tab guard: สลับแท็บ / ปิดแท็บ / ย้ายหน้า ระหว่างแคป
import assert from 'node:assert/strict';
import { sleep, until } from '../lib/browser.mjs';
import { OTHER_TAG } from '../lib/fixtures.mjs';
import { assertRestored, assertSeamless, readStrip } from '../lib/scrollsnap.mjs';

const THAI_ONLY = /^[^A-Za-z]*$/;
const otherUrl = (server, n = 1) => server.url(`/strip?h=6000&tag=${OTHER_TAG}&title=other${n}`);

/** เปิดแท็บอื่นไว้ก่อน แล้วเปิดแท็บเป้าหมายเป็นแท็บที่แสดงอยู่ */
async function openPair({ browser, server }, query = 'h=9000&chrome=1&title=target') {
  const other = await browser.open(otherUrl(server));
  const page = await browser.open(server.url(`/strip?${query}`));
  return { other, page };
}

/** เริ่มแคปแล้วทำ action ทันทีหลัง popup ปิด ก่อนได้เฟรมแรก (มีเวลา ~350 ms) */
async function startThenBeforeFirstFrame(snap, page, action) {
  const popup = await snap.openPopup(page);
  popup.eval(() => document.getElementById('startBtn').click()).catch(() => {});
  // popup ปิด = เตรียมหน้าเสร็จแล้ว (ถ้าเกิด error ก่อนหน้านั้น ข้อความจะแสดงใน popup ไม่ใช่ badge)
  await until(async () => !(await snap.popupOpen()), { every: 5, what: 'popup ปิดหลังเริ่มแคป' });
  await action();
  const n = await snap.frameCount();
  assert.ok(n <= 0, `ตัวทดสอบช้าไป: ได้ ${n} เฟรมก่อนทำ action`);
}

const isPaused = (b) => b.text === '⏸' && b.title.includes('หยุดชั่วคราว');

/** เหตุการณ์ที่หยุดแคปหลังได้เฟรมแล้ว → Preview บางส่วน + toast และไม่มี badge "!" */
async function expectPartial(ctx, reason, { timeout } = {}) {
  const pv = await ctx.snap.preview({ timeout });
  await pv.page.screenshot(ctx.shot());
  ctx.note(`Preview ${pv.frames} เฟรม, toast: ${pv.toast}`);
  assert.match(pv.toast, reason);
  assert.ok(pv.toast.includes(`บันทึกเท่าที่แคปได้ (${pv.frames} เฟรม)`));
  assert.match(pv.toast, THAI_ONLY, 'ต้องไม่มีข้อความอังกฤษ');
  assertSeamless(await readStrip(pv));
  assert.equal(await ctx.snap.previewCount(), 1);
  assert.notEqual((await ctx.snap.badge()).text, '!');
  return pv;
}

/** เหตุการณ์ที่หยุดแคปก่อนได้เฟรม → badge "!" ค้าง ไม่มี Preview */
async function expectStickyBadge(ctx, reason, { timeout = 15000 } = {}) {
  const b = await ctx.snap.waitBadge((x) => x.text === '!', { timeout });
  ctx.note(`badge "!" tooltip: ${b.title.split('\n')[1]}`);
  assert.match(b.title, reason);
  assert.match(b.title.replace(/^ScrollSnap|".*?"/g, ''), THAI_ONLY, 'ต้องไม่มีข้อความอังกฤษ');
  await sleep(3000);
  assert.equal((await ctx.snap.badge()).text, '!', 'badge "!" หายเอง');
  assert.equal(await ctx.snap.previewCount(), 0);
}

const timeoutCase = (id, title, leave) => ({
  id,
  title,
  async run(ctx) {
    const { snap, browser } = ctx;
    const { other, page } = await openPair(ctx);
    await page.eval(() => window.scrollTo(0, 700));
    await snap.start(page);
    await snap.waitFrames(3);
    await sleep(60); // ให้ตกในช่วงที่หน้ากำลังเลื่อน
    const left = Date.now();
    await leave(ctx, other);
    await snap.waitBadge(isPaused, { timeout: 3000, every: 20 });
    const pausedAfter = Date.now() - left;
    await until(async () => (await snap.previewCount()) > 0, { timeout: 70000, what: 'Preview หลังครบ 60 วิ' });
    const stoppedAfter = Date.now() - left;
    ctx.note(`ขึ้น ⏸ หลังสลับ ${pausedAfter} ms, หยุดที่ ${(stoppedAfter / 1000).toFixed(1)} วิ`);
    assert.ok(pausedAfter <= 1000, '⏸ ช้ากว่า 1 วิ');
    assert.ok(stoppedAfter >= 59000 && stoppedAfter <= 61500, `หยุดที่ ${stoppedAfter} ms`);
    await expectPartial(ctx, /ไม่ได้แสดงอยู่เกิน 60 วินาที/);
    await browser.activate(page);
    await assertRestored(page, 700);
  }
});

const navigateCase = (id, title, go, query) => ({
  id,
  title,
  async run(ctx) {
    const { page } = await openPair(ctx, query);
    await ctx.snap.start(page);
    await ctx.snap.waitFrames(4);
    await page.eval(go, ctx.server.url('').replace('127.0.0.1', 'localhost'));
    await expectPartial(ctx, /หน้าเว็บเปลี่ยนไประหว่างแคป/);
  }
});

export default [
  {
    id: 'B1',
    title: 'สลับแท็บแล้วกลับมาภายใน 60 วิ',
    async run(ctx) {
      const { snap, browser } = ctx;
      const { other, page } = await openPair(ctx);
      await snap.start(page);
      await snap.waitFrames(4);
      await browser.activate(other);
      const left = Date.now();
      await snap.waitBadge(isPaused, { timeout: 3000, every: 20 });
      ctx.note(`ขึ้น ⏸ หลังสลับ ${Date.now() - left} ms`);
      await sleep(7000);
      assert.ok(isPaused(await snap.badge()), 'ต้องยังเป็น ⏸ ระหว่างอยู่แท็บอื่น');
      // H2: activeTab ต้องยังอ่าน URL ของแท็บที่ไม่ active ได้
      const url = await snap.sw.eval('chrome.tabs.get(currentSession.tabId).then((t) => t.url || "")');
      assert.match(url, /title=target/, 'tabs.get().url อ่านไม่ได้ขณะแท็บไม่ active');
      await browser.activate(page);
      const pv = await snap.preview();
      await pv.page.screenshot(ctx.shot());
      assert.equal(pv.toast, '');
      assertSeamless(await readStrip(pv), 9000);
      await assertRestored(page);
    }
  },
  timeoutCase('B2a', 'ไม่กลับมา: สลับไปแท็บที่มีอยู่', ({ browser }, other) => browser.activate(other)),
  timeoutCase('B2b', 'ไม่กลับมา: เปิดแท็บใหม่', ({ browser }) => browser.open('chrome://newtab/', { wait: false })),
  {
    id: 'B2d',
    title: 'ไม่กลับมา ก่อนได้เฟรมแรก: badge "!" ค้าง',
    async run(ctx) {
      const { snap, browser, server } = ctx;
      const third = await browser.open(otherUrl(server, 3));
      const { other, page } = await openPair(ctx);
      await startThenBeforeFirstFrame(snap, page, () => browser.activate(other));
      await expectStickyBadge(ctx, /ไม่ได้แสดงอยู่เกิน 60 วินาที/, { timeout: 65000 });
      await browser.activate(third);
      await sleep(500);
      assert.equal((await snap.badge()).text, '!', 'ไปแท็บอื่นแล้ว badge ต้องยังค้าง');
      await browser.activate(page);
      await snap.waitBadge((b) => b.text === '' && b.title === 'ScrollSnap - แคปหน้าจอยาว', { timeout: 3000 });
      await assertRestored(page);
    }
  },
  {
    id: 'B3',
    title: 'สลับแท็บไปมาเร็วๆ ระหว่างแคป',
    async run(ctx) {
      const { snap, browser } = ctx;
      const { other, page } = await openPair(ctx);
      await snap.start(page);
      await snap.waitFrames(1);
      let flips = 0;
      const end = Date.now() + 12000;
      while (Date.now() < end && (await snap.previewCount()) === 0) {
        await browser.activate(other);
        await sleep(20 + ((flips * 37) % 160));
        await browser.activate(page);
        await sleep(40 + ((flips * 53) % 700));
        flips++;
      }
      const pv = await snap.preview();
      ctx.note(`สลับ ${flips} รอบ, ${pv.frames} เฟรม`);
      assert.ok(flips >= 10);
      assert.equal(pv.toast, '');
      assertSeamless(await readStrip(pv), 9000);
    }
  },
  navigateCase('B5a', 'ย้ายหน้ากลางทาง: โดเมนเดิม', () => document.getElementById('same').click()),
  navigateCase('B5b', 'ย้ายหน้ากลางทาง: ต่างโดเมน', (base) => {
    location.href = `${base}/strip?h=3000&tag=60`;
  }),
  {
    id: 'B5c',
    title: 'ย้ายหน้าก่อนได้เฟรมแรก: badge "!" ค้าง',
    async run(ctx) {
      const { page } = await openPair(ctx);
      await startThenBeforeFirstFrame(ctx.snap, page, () => page.eval(() => document.getElementById('same').click()));
      await expectStickyBadge(ctx, /หน้าเว็บเปลี่ยนไประหว่างแคป/);
    }
  },
  navigateCase(
    'B5e',
    'ย้ายหน้ากลางทาง: หน้าที่ไม่เข้า back/forward cache',
    () => document.getElementById('same').click(),
    'h=9000&nostore=1&title=target'
  ),
  {
    id: 'B5d',
    title: 'ย้ายหน้ากลางทางแล้วกด Back: หน้าเดิมคืนสภาพ',
    async run(ctx) {
      const { page } = await openPair(ctx);
      await page.eval(() => (window.__sameDocument = true));
      await ctx.snap.start(page);
      await ctx.snap.waitFrames(4);
      await page.eval(() => document.getElementById('same').click());
      await ctx.snap.preview();
      await ctx.browser.activate(page);
      await page.eval(() => history.back()).catch(() => {});
      await until(() => page.eval('location.search.includes("title=target") && document.readyState === "complete"').catch(() => false), {
        what: 'กลับหน้าเดิม'
      });
      await sleep(1000);
      ctx.note(`หน้าเดิมกลับมาจาก bfcache: ${await page.eval('Boolean(window.__sameDocument)')}`);
      await assertRestored(page);
    }
  },
  {
    id: 'B6a',
    title: 'ปิดแท็บตอนกำลังเลื่อน',
    async run(ctx) {
      const { page } = await openPair(ctx);
      await ctx.snap.start(page);
      await ctx.snap.waitFrames(4);
      await ctx.browser.send('Target.closeTarget', { targetId: page.targetId });
      await expectPartial(ctx, /แท็บที่กำลังแคปถูกปิด/);
    }
  },
  {
    id: 'B6b',
    title: 'ปิดแท็บตอนหยุดรอ (⏸)',
    async run(ctx) {
      const { other, page } = await openPair(ctx);
      await ctx.snap.start(page);
      await ctx.snap.waitFrames(4);
      await ctx.browser.activate(other);
      await ctx.snap.waitBadge(isPaused);
      await sleep(1500);
      await ctx.browser.send('Target.closeTarget', { targetId: page.targetId });
      await expectPartial(ctx, /แท็บที่กำลังแคปถูกปิด/);
    }
  },
  {
    id: 'B6c',
    title: 'ปิดแท็บก่อนได้เฟรมแรก: badge "!" ค้าง',
    async run(ctx) {
      const { snap, browser, server } = ctx;
      const third = await browser.open(otherUrl(server, 3));
      const { page } = await openPair(ctx);
      await startThenBeforeFirstFrame(snap, page, () =>
        browser.send('Target.closeTarget', { targetId: page.targetId })
      );
      await expectStickyBadge(ctx, /แท็บที่กำลังแคปถูกปิด/);
      await browser.activate(third);
      await snap.waitBadge((b) => b.text === '', { timeout: 3000 });
    }
  },
  {
    id: 'B7',
    title: 'pushState ตอนเลื่อน',
    async run(ctx) {
      const { page } = await openPair(ctx, 'h=9000&push=1&title=target');
      await ctx.snap.start(page);
      const pv = await ctx.snap.preview();
      assert.match(await page.eval('location.pathname'), /^\/pushed\//, 'หน้าทดสอบต้องเปลี่ยน path จริง');
      assert.equal(pv.toast, '');
      assertSeamless(await readStrip(pv), 9000);
    }
  }
];
