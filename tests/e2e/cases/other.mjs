// D. rate limit, F. service worker ถูกหยุด, G. ส่งออก, H. สิทธิ์
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sleep, until } from '../lib/browser.mjs';
import { assertRestored, assertSeamless, readStrip } from '../lib/scrollsnap.mjs';

/** สำเนาส่วนขยายที่เอาตัวหน่วงระหว่างเฟรมออก (ไม่แตะไฟล์จริง) */
function withoutThrottle(src, workDir) {
  const dest = path.join(workDir, 'extension');
  for (const f of ['manifest.json', 'background.js', 'content.js', 'popup', 'preview', 'icons']) {
    fs.cpSync(path.join(src, f), path.join(dest, f), { recursive: true });
  }
  const file = path.join(dest, 'background.js');
  const before = fs.readFileSync(file, 'utf8');
  const after = before
    .replace('const CAPTURE_INTERVAL_MS = 520;', 'const CAPTURE_INTERVAL_MS = 100;')
    .replace('Math.max(250, CAPTURE_INTERVAL_MS - elapsed)', 'Math.max(0, CAPTURE_INTERVAL_MS - elapsed)');
  assert.equal(after.length, before.length - 2, 'หาโค้ดตัวหน่วงใน background.js ไม่เจอ ต้องปรับ D1');
  fs.writeFileSync(file, after);
  return dest;
}

/** กดปุ่มใน Preview แล้วรอไฟล์ลงดิสก์ */
export async function download(ctx, pv, buttonId) {
  const dir = ctx.browser.downloadDir;
  const before = new Set(fs.readdirSync(dir));
  const clickedAt = Date.now();
  await pv.page.eval((id) => document.getElementById(id).click(), buttonId);
  const name = await until(
    // รอไฟล์ที่เขียนเสร็จแล้วเท่านั้น (ระหว่างดาวน์โหลด Chrome ใช้ชื่อชั่วคราวอย่าง "Unconfirmed 123.crdownload")
    () => fs.readdirSync(dir).find((f) => !before.has(f) && /\.(png|jpg|pdf)$/.test(f)),
    { timeout: 60000, what: `ไฟล์จาก ${buttonId}` }
  );
  const file = path.join(dir, name);
  await until(() => fs.statSync(file).size > 0, { what: 'เขียนไฟล์เสร็จ' });
  await sleep(300);
  assertLocalTimestamp(name, clickedAt);
  return { name, file, bytes: fs.readFileSync(file), toast: await pv.page.eval('document.getElementById("statusBanner").textContent') };
}

function jpegSize(b) {
  for (let i = 2; i < b.length; ) {
    const marker = b[i + 1];
    if (marker >= 0xc0 && marker <= 0xc2) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}

/** อ่านโครงสร้าง PDF และตรวจว่า xref ทุกตัวชี้ถูกที่ */
function readPdf(bytes) {
  const text = bytes.toString('latin1');
  assert.ok(text.startsWith('%PDF-'));
  const xref = Number(/startxref\n(\d+)\n%%EOF/.exec(text)[1]);
  assert.equal(text.slice(xref, xref + 4), 'xref');
  const offsets = [...text.slice(xref).matchAll(/^(\d{10}) 00000 n/gm)].map((m) => Number(m[1]));
  offsets.forEach((o, i) => assert.ok(text.startsWith(`${i + 1} 0 obj`, o), `xref ของ object ${i + 1} ผิด`));
  return {
    pages: [...text.matchAll(/\/MediaBox \[ 0 0 ([\d.]+) ([\d.]+) \]/g)].map((m) => [Number(m[1]), Number(m[2])]),
    imageHeight: [...text.matchAll(/\/Subtype \/Image \/Width \d+ \/Height (\d+)/g)].reduce((s, m) => s + Number(m[1]), 0)
  };
}

/** เวลาในชื่อไฟล์ต้องเป็นเวลาเครื่อง (ไม่ใช่ UTC) ตอนกดบันทึก */
function assertLocalTimestamp(name, clickedAt) {
  const m = /_(\d{4})-(\d\d)-(\d\d)-(\d\d)-(\d\d)-(\d\d)\.\w+$/.exec(name);
  assert.ok(m, `ชื่อไฟล์ไม่มีเวลาตามรูปแบบ: ${name}`);
  const [, y, mo, d, h, mi, s] = m.map(Number);
  const stamped = new Date(y, mo - 1, d, h, mi, s).getTime();
  assert.ok(Math.abs(stamped - clickedAt) <= 5000, `เวลาในชื่อไฟล์ ${name} ไม่ตรงกับเวลาเครื่อง ${new Date(clickedAt).toString()}`);
}

const FILE_NAME = (ext) => new RegExp(`^ส่งออก_a_b_100_\\d{4}-\\d\\d-\\d\\d-\\d\\d-\\d\\d-\\d\\d\\.${ext}$`);

async function captureForExport(ctx, height) {
  const page = await ctx.browser.open(
    ctx.server.url(`/strip?h=${height}&title=${encodeURIComponent('ส่งออก a/b? 100%')}`)
  );
  await ctx.snap.start(page);
  return ctx.snap.preview();
}

/** เปิด PDF ใน viewer ของเบราว์เซอร์เพื่อเก็บภาพหลักฐาน */
async function viewPdf(ctx, file, label) {
  const page = await ctx.browser.open(pathToFileURL(file).href, { wait: false });
  await sleep(3500);
  await page.screenshot(ctx.shot(label));
}

async function exportPdf(ctx, pv, mode) {
  await pv.page.eval((m) => (document.getElementById('pdfModeSelect').value = m), mode);
  const f = await download(ctx, pv, 'downloadPdfBtn');
  assert.match(f.name, FILE_NAME('pdf'));
  const pdf = readPdf(f.bytes);
  assert.equal(pdf.imageHeight, pv.height, 'ความสูงรวมของภาพใน PDF ต้องเท่าภาพต้นฉบับ');
  ctx.note(`${mode}: ${f.name}, ${pdf.pages.length} หน้า, toast: ${f.toast}`);
  return { ...f, ...pdf };
}

const SCROLL_Y = 900;

async function openScrolled({ browser, server }) {
  const page = await browser.open(server.url('/strip?h=9000&chrome=1&title=target'));
  await page.eval((y) => window.scrollTo(0, y), SCROLL_Y);
  return page;
}

/** หน้าเว็บต้องคืนสภาพเองภายใน 2 วิ โดยไม่มี background ช่วย */
async function waitRestored(ctx, page, since) {
  await until(() => page.eval('!document.getElementById("__scrollsnap_hide_scrollbars__")'), {
    timeout: 2000,
    what: 'หน้าเว็บคืนสภาพเอง'
  });
  ctx.note(`หน้าเว็บคืนสภาพใน ${Date.now() - since} ms`);
  await sleep(1000); // timer ของ SCROLL_TO ที่ค้างอยู่ต้องไม่กลับมาซ่อนอะไรอีก
  await assertRestored(page, SCROLL_Y);
}

/** แคปใหม่บนหน้าเดิมต้องได้ภาพครบ */
async function recapture({ browser, snap }, page) {
  await browser.activate(page);
  await snap.start(page);
  const pv = await snap.preview();
  assert.equal(pv.toast, '');
  assertSeamless(await readStrip(pv), 9000);
  await assertRestored(page, SCROLL_Y);
}

const workerStopCase = (id, title, before) => ({
  id,
  title,
  async run(ctx) {
    const { snap, browser, server } = ctx;
    const other = await browser.open(server.url('/strip?h=3000&tag=60&title=other'));
    const page = await openScrolled(ctx);
    await snap.start(page);
    await snap.waitFrames(4);
    await before(ctx, other);

    await snap.sw.eval('globalThis.__stopped = true'); // DevTools ใช้ targetId เดิมกับ worker ตัวใหม่ จึงแยกด้วยค่านี้
    const stopped = Date.now();
    await browser.send('Target.closeTarget', { targetId: snap.sw.targetId });
    await waitRestored(ctx, page, stopped);
    snap.sw = await until(
      async () => {
        const s = await snap.attachWorker().catch(() => null);
        return (await s?.eval('!globalThis.__stopped').catch(() => false)) && s;
      },
      { what: 'service worker ตัวใหม่' }
    );
    const b = await snap.waitBadge((x) => x.text === '!', { timeout: 3000 });
    ctx.note(`badge "!" tooltip: ${b.title.split('\n')[1]}`);
    assert.match(b.title, /ส่วนขยายหยุดทำงาน/);
    assert.equal(await snap.previewCount(), 0);

    await browser.activate(page);
    await sleep(700); // การกลับมาที่แท็บอาจล้าง "!" ให้แล้ว รอให้ล้างเสร็จก่อนตัดสินว่าต้องเปิด popup หรือไม่
    if ((await snap.badge()).text === '!') {
      const popup = await snap.openPopup(page);
      assert.match((await snap.popupState(popup)).error, /ส่วนขยายหยุดทำงาน/);
      await popup.eval(() => window.close()).catch(() => {});
    }
    await snap.waitBadge((x) => x.text === '', { timeout: 3000 });
    await recapture(ctx, page);
  }
});

export default [
  {
    id: 'D1',
    title: 'โดน rate limit แล้ว retry ผ่าน',
    extension: withoutThrottle,
    async run(ctx) {
      const { snap } = ctx;
      await snap.sw.eval(() => {
        globalThis.__captureErrors = [];
        const original = chrome.tabs.captureVisibleTab.bind(chrome.tabs);
        chrome.tabs.captureVisibleTab = (w, o, cb) =>
          original(w, o, (d) => {
            if (chrome.runtime.lastError) globalThis.__captureErrors.push(chrome.runtime.lastError.message);
            cb(d);
          });
      });
      const page = await ctx.browser.open(ctx.server.url('/strip?h=12000'));
      await snap.start(page);
      const pv = await snap.preview();
      const errors = await snap.sw.eval('globalThis.__captureErrors');
      ctx.note(`โดน rate limit ${errors.length} ครั้ง จาก ${pv.frames} เฟรม`);
      assert.ok(errors.length > 0, 'ไม่ได้กระตุ้น rate limit');
      assert.ok(errors.every((e) => /MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/.test(e)), errors.join());
      assert.equal(pv.toast, '');
      assertSeamless(await readStrip(pv), 12000);
    }
  },
  {
    id: 'D2',
    title: 'หน้า 50,000 element ที่มี sticky 3,000 ตัว เริ่มแคปได้เร็ว',
    async run(ctx) {
      const page = await ctx.browser.open(ctx.server.url('/many-sticky?n=3000'));
      await ctx.snap.sw.eval(() => {
        const send = sendToTab;
        globalThis.__times = {};
        sendToTab = async (id, msg, ...rest) => {
          const t = Date.now();
          try {
            return await send(id, msg, ...rest);
          } finally {
            __times[msg.type] = Math.max(__times[msg.type] || 0, Date.now() - t);
          }
        };
      });
      await ctx.snap.start(page);
      await ctx.snap.waitFrames(4);
      const times = await ctx.snap.sw.eval('__times');
      ctx.note(`เตรียมหน้า ${times.PREPARE_PAGE} ms, เลื่อนช้าสุด ${times.SCROLL_TO} ms`);
      assert.ok(times.PREPARE_PAGE < 5000 && times.SCROLL_TO < 5000, JSON.stringify(times)); // เดิมเกิน 10 วิ
      await ctx.snap.sw.eval('currentSession.stopRequested = true');
      await ctx.snap.preview();
    }
  },
  workerStopCase('F1a', 'service worker ถูกหยุดตอนกำลังเลื่อน', async () => {}),
  workerStopCase('F1b', 'service worker ถูกหยุดตอนรอ (⏸)', async ({ browser, snap }, other) => {
    await browser.activate(other);
    await snap.waitBadge((b) => b.text === '⏸');
    await sleep(1000);
  }),
  {
    id: 'F2',
    title: 'ส่วนขยายถูก reload กลางแคป',
    async run(ctx) {
      const { snap, browser } = ctx;
      const ext = await browser.open('chrome://extensions/');
      // ไม่เปิด Developer mode ส่วนขยาย unpacked จะถูกปิดหลัง reload
      await ext.eval(() => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));
      const page = await openScrolled(ctx);
      await snap.start(page);
      await snap.waitFrames(4);
      const stopped = Date.now();
      await ext.eval((id) => chrome.developerPrivate.reload(id, { failQuietly: true }), snap.id);
      await waitRestored(ctx, page, stopped);
      snap.sw = await snap.attachWorker();
      await recapture(ctx, page);
    }
  },
  {
    id: 'G1',
    title: 'PNG / JPG / Clipboard',
    async run(ctx) {
      const pv = await captureForExport(ctx, 4000);
      const png = await download(ctx, pv, 'downloadPngBtn');
      assert.match(png.name, FILE_NAME('png'));
      assert.equal(png.bytes.subarray(1, 4).toString(), 'PNG');
      assert.deepEqual([png.bytes.readUInt32BE(16), png.bytes.readUInt32BE(20)], [pv.width, pv.height]);
      const jpg = await download(ctx, pv, 'downloadJpgBtn');
      assert.match(jpg.name, FILE_NAME('jpg'));
      assert.deepEqual(jpegSize(jpg.bytes), [pv.width, pv.height]);
      ctx.note(`${png.name}, ${jpg.name}`);

      // clipboard ของ headless แยกจากของเครื่อง จึงไม่ทับสิ่งที่ผู้ใช้คัดลอกไว้
      await ctx.browser.send('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
      await ctx.browser.activate(pv.page);
      await pv.page.eval(() => document.getElementById('copyBtn').click());
      await until(() => pv.page.eval('/Clipboard/.test(document.getElementById("statusBanner").textContent)'), { what: 'toast คัดลอก' });
      assert.match(await pv.page.eval('document.getElementById("statusBanner").textContent'), /คัดลอกภาพไปยัง Clipboard เรียบร้อย/);
      const size = await pv.page.eval(async () => {
        const [item] = await navigator.clipboard.read();
        const bmp = await createImageBitmap(await item.getType('image/png'));
        return [bmp.width, bmp.height];
      });
      assert.deepEqual(size, [pv.width, pv.height]);
    }
  },
  {
    id: 'G2',
    title: 'PDF หน้าเดียวยาว ≤14,000 pt และ >14,000 pt',
    async run(ctx) {
      const short = await captureForExport(ctx, 4000);
      const one = await exportPdf(ctx, short, 'single');
      assert.equal(one.pages.length, 1);
      assert.match(one.toast, /หน้าเดียวยาว \(1 หน้า\)/);
      await ctx.browser.send('Target.closeTarget', { targetId: short.page.targetId });

      const long = await captureForExport(ctx, 19000);
      const split = await exportPdf(ctx, long, 'single');
      assert.equal(split.pages.length, 2);
      assert.ok(split.pages.every(([, h]) => h <= 14000));
      assert.match(split.toast, /เกินข้อจำกัด 14,000 pt จึงแบ่งอัตโนมัติเป็น 2 หน้า/);
      await viewPdf(ctx, split.file, 'viewer');
    }
  },
  {
    id: 'G3',
    title: 'PDF A4',
    async run(ctx) {
      const pv = await captureForExport(ctx, 4000);
      const a4 = await exportPdf(ctx, pv, 'a4');
      assert.equal(a4.pages.length, Math.ceil(pv.height / Math.floor(pv.width * (841.89 / 595.28))));
      assert.ok(a4.pages.every(([w, h]) => w === 595.28 && h === 841.89));
      await viewPdf(ctx, a4.file, 'viewer');
    }
  },
  {
    id: 'H1',
    title: 'สิทธิ์ที่แสดงใน chrome://extensions',
    async run(ctx) {
      const page = await ctx.browser.open('chrome://extensions/');
      const info = await page.eval(
        (id) =>
          chrome.developerPrivate.getExtensionInfo(id).then((i) => ({
            warnings: i.permissions.simplePermissions.map((p) => p.message),
            hosts: (i.permissions.runtimeHostPermissions?.hosts ?? []).map((h) => h.host),
            allHosts: Boolean(i.permissions.runtimeHostPermissions?.hasAllHosts),
            errors: [...(i.manifestErrors || []), ...(i.runtimeErrors || [])].map((e) => e.message)
          })),
        ctx.snap.id
      );
      ctx.note(`คำเตือนสิทธิ์: ${JSON.stringify(info.warnings)}, host: ${JSON.stringify(info.hosts)}`);
      assert.deepEqual(info, { warnings: [], hosts: [], allHosts: false, errors: [] });
      const { permissions } = await ctx.snap.sw.eval('chrome.permissions.getAll()');
      assert.deepEqual(permissions.sort(), ['activeTab', 'scripting', 'storage', 'unlimitedStorage']);
    }
  }
];
