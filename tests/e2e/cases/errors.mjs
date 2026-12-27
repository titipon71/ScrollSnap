// C. หน้าที่แคปไม่ได้ และ error ตอนเริ่ม (ฝั่ง popup)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sleep, until } from '../lib/browser.mjs';
import { renderPage } from '../lib/fixtures.mjs';
import { assertRestored, assertSeamless, readStrip } from '../lib/scrollsnap.mjs';

const restricted = (id, title, url, extra = {}) => ({
  id,
  title,
  ...extra,
  async run(ctx) {
    const page = await ctx.browser.open(typeof url === 'function' ? url(ctx) : url, { wait: false });
    await sleep(2500);
    const { popup, state, badge } = await ctx.snap.startExpectingError(page);
    await popup.screenshot(ctx.shot()).catch(() => {});
    ctx.note(`popup: ${state.error}`);
    assert.match(state.error, /หน้าระบบของเบราว์เซอร์/);
    assert.equal(state.disabled, false, 'ปุ่มต้องกลับมากดได้');
    assert.equal(state.label, 'แคปทั้งหน้าเว็บ (Full Page)');
    assert.equal(badge.text, '', 'error ที่แสดงใน popup แล้วไม่ต้องตั้ง badge');
    await sleep(1000);
    assert.ok(await ctx.snap.popupOpen(), 'popup ต้องไม่ปิดเอง');
    assert.equal(await ctx.snap.previewCount(), 0);
  }
});

/** เปิด/ปิด "Allow access to file URLs" ผ่านหน้า chrome://extensions ของโปรไฟล์ทดสอบ */
async function setFileAccess(ctx, fileAccess) {
  const page = await ctx.browser.open('chrome://extensions/');
  // โปรไฟล์ใหม่ปิด Developer mode อยู่ ถ้าไม่เปิด ส่วนขยาย unpacked จะถูกปิดเมื่อโหลดใหม่
  await page.eval(() => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));
  await page.eval(
    (extensionId, fileAccess) =>
      chrome.developerPrivate.updateExtensionConfiguration({ extensionId, fileAccess }),
    ctx.snap.id,
    fileAccess
  );
  await sleep(1500); // การสลับสิทธิ์ทำให้ส่วนขยายถูกโหลดใหม่
  const actual = await page.eval(
    (id) => chrome.developerPrivate.getExtensionInfo(id).then((i) => i.fileAccess.isActive),
    ctx.snap.id
  );
  assert.equal(actual, fileAccess);
  ctx.snap.sw = await ctx.snap.attachWorker();
}

const openFile = (ctx) => {
  const file = path.join(ctx.browser.workDir, 'local.html');
  fs.writeFileSync(file, renderPage('/strip', 'h=3000'));
  return ctx.browser.open(pathToFileURL(file).href);
};

export default [
  restricted('C1', 'chrome://extensions', 'chrome://extensions/'),
  restricted('C2', 'brave://settings', 'brave://settings/', { browsers: ['brave'] }),
  restricted('C3', 'view-source:', ({ server }) => `view-source:${server.url('/short')}`),
  restricted('C4', 'Chrome Web Store', 'https://chromewebstore.google.com/'),
  {
    id: 'C5',
    title: 'PDF viewer ของเบราว์เซอร์: แคปส่วนที่เห็นและเตือน',
    async run(ctx) {
      const page = await ctx.browser.open(ctx.server.url('/sample.pdf'), { wait: false });
      await sleep(3000);
      await ctx.snap.start(page);
      const pv = await ctx.snap.preview();
      await pv.page.screenshot(ctx.shot());
      ctx.note(`PDF 6 หน้า → ภาพ ${pv.width}×${pv.height} px, ${pv.frames} เฟรม, toast: ${pv.toast}`);
      assert.equal(pv.frames, 1);
      assert.match(pv.toast, /หน้า PDF แคปได้เฉพาะส่วนที่เห็นบนจอ/);
    }
  },
  {
    id: 'C6',
    title: 'file:// ปิดสิทธิ์เข้าถึงไฟล์',
    async run(ctx) {
      await setFileAccess(ctx, false);
      const page = await openFile(ctx);
      const { state } = await ctx.snap.startExpectingError(page);
      ctx.note(`popup: ${state.error}`);
      assert.match(state.error, /Allow access to file URLs/);
      assert.equal(state.disabled, false);
    }
  },
  {
    id: 'C7',
    title: 'file:// เปิดสิทธิ์เข้าถึงไฟล์',
    async run(ctx) {
      await setFileAccess(ctx, true);
      const page = await openFile(ctx);
      await ctx.snap.start(page);
      assertSeamless(await readStrip(await ctx.snap.preview()), 3000);
    }
  },
  {
    id: 'C8',
    title: 'URL ที่มี ?q=chrome.google.com/webstore',
    async run(ctx) {
      const page = await ctx.browser.open(ctx.server.url('/strip?h=2000&q=chrome.google.com/webstore'));
      await ctx.snap.start(page);
      assertSeamless(await readStrip(await ctx.snap.preview()), 2000);
    }
  },
  {
    id: 'C9',
    title: 'สถานะ "กำลังเริ่ม…" และการกดรัว',
    async run(ctx) {
      const page = await ctx.browser.open(ctx.server.url('/hang'));
      const popup = await ctx.snap.openPopup(page);
      await page.eval(() => window.hang(2500, 1)); // ทำให้ช่วงเริ่มยาวพอจะสังเกต
      await sleep(400);
      popup
        .eval(() => {
          for (let i = 0; i < 6; i++) document.getElementById('startBtn').click();
        })
        .catch(() => {});
      await sleep(500);
      const state = await ctx.snap.popupState(popup);
      await popup.screenshot(ctx.shot()).catch(() => {});
      assert.deepEqual(state, { disabled: true, label: 'กำลังเริ่ม…', error: null });
      const pv = await ctx.snap.preview();
      assert.equal(await ctx.snap.popupOpen(), false);
      assertSeamless(await readStrip(pv), 3000);
      assert.equal(await ctx.snap.previewCount(), 1);
    }
  },
  {
    id: 'C10',
    title: 'popup ปิดระหว่าง "กำลังเริ่ม…" แล้วเริ่มไม่สำเร็จ',
    async run(ctx) {
      const page = await ctx.browser.open(ctx.server.url('/hang'));
      const popup = await ctx.snap.openPopup(page);
      // ค้างทีละ 12 วิ เว้นช่องให้ inject ผ่าน แต่ PREPARE_PAGE (timeout 10 วิ) ไม่ทัน
      await page.eval(() => window.hang(12000, 3));
      await sleep(600); // กดแคปหลังหน้าเริ่มค้างแล้ว
      popup.eval(() => document.getElementById('startBtn').click()).catch(() => {});
      await sleep(500);
      assert.equal((await ctx.snap.popupState(popup)).label, 'กำลังเริ่ม…');
      popup.eval(() => window.close()).catch(() => {}); // = ผู้ใช้คลิกหน้าเว็บจน popup ปิด
      const t = Date.now();
      const b = await ctx.snap.waitBadge((x) => x.text === '!', { timeout: 60000 });
      ctx.note(`badge "!" หลัง ${((Date.now() - t) / 1000).toFixed(1)} วิ: ${b.title.split('\n')[1]}`);
      assert.match(b.title, /หน้าเว็บไม่ตอบสนอง/);
      await until(() => page.eval('true').catch(() => false), { timeout: 60000, what: 'หน้าเลิกค้าง' });
      await sleep(14000);
      const again = await ctx.snap.openPopup(page);
      const shown = await until(async () => (await ctx.snap.popupState(again)).error, { what: 'ข้อความเดิมใน popup' });
      assert.match(shown, /หน้าเว็บไม่ตอบสนอง/);
      await ctx.snap.waitBadge((x) => x.text === '', { timeout: 3000 });
      await assertRestored(page);
    }
  },
  {
    id: 'C11',
    title: 'คลิกไอคอนทันทีที่ขึ้น "!" ขณะหน้ายังค้าง: เห็นข้อความ และ badge ไม่ค้างที่ "..."',
    async run(ctx) {
      const page = await ctx.browser.open(ctx.server.url('/hang'));
      const popup = await ctx.snap.openPopup(page);
      await page.eval(() => window.hang(12000, 3));
      await sleep(600);
      popup.eval(() => document.getElementById('startBtn').click()).catch(() => {});
      await sleep(500);
      popup.eval(() => window.close()).catch(() => {});
      await ctx.snap.waitBadge((x) => x.text === '!', { timeout: 60000 });
      assert.equal(await ctx.snap.sw.eval('currentSession.isCapturing'), true, 'ต้องยังรอคืนสภาพหน้าอยู่');
      const again = await ctx.snap.openPopup(page);
      const shown = await until(async () => (await ctx.snap.popupState(again)).error, { what: 'ข้อความใน popup' });
      assert.match(shown, /หน้าเว็บไม่ตอบสนอง/);
      await until(async () => !(await ctx.snap.sw.eval('currentSession.isCapturing')), { timeout: 40000, what: 'ปิดงานเสร็จ' });
      assert.equal((await ctx.snap.badge()).text, '');
    }
  }
];
