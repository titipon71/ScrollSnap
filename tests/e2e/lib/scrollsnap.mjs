// คำสั่งระดับผู้ใช้ของส่วนขยาย: คลิกไอคอน, กดแคป, อ่าน badge, อ่านผลใน Preview
import assert from 'node:assert/strict';
import { sleep, until } from './browser.mjs';
import { TARGET_TAG } from './fixtures.mjs';

export class ScrollSnap {
  static async install(browser, dir) {
    const s = new ScrollSnap();
    s.browser = browser;
    s.logs = [];
    s.id = (await browser.send('Extensions.loadUnpacked', { path: dir })).id;
    s.sw = await s.attachWorker();
    return s;
  }

  async attachWorker() {
    const sw = await until(
      async () => {
        const t = (await this.browser.targets()).find((x) => x.type === 'service_worker' && x.url.includes(this.id));
        if (!t) return null;
        const session = await this.browser.attach(t.targetId).catch(() => null);
        const ready = await session?.eval('typeof chrome === "object" && typeof currentSession === "object"').catch(() => false);
        return ready && session;
      },
      { what: 'service worker' }
    );
    // เก็บ console ของ background ไว้ช่วยหาสาเหตุเมื่อไม่ผ่าน (มีข้อความ error ดิบของ Chrome)
    this.browser.on('Runtime.consoleAPICalled', (e, sid) => {
      if (sid === sw.sessionId) this.logs.push(e.args.map((x) => x.value ?? x.description ?? '').join(' '));
    });
    await sw.send('Runtime.enable');
    return sw;
  }

  async #extensionPages(file) {
    return (await this.browser.targets()).filter(
      (t) => t.url.startsWith(`chrome-extension://${this.id}/${file}`) && t.type !== 'tab'
    );
  }

  /** คลิกไอคอนบนแท็บนี้ (ให้สิทธิ์ activeTab และเปิด popup เหมือนผู้ใช้คลิก) */
  async clickIcon(page) {
    const all = await this.browser.targets();
    const url = all.find((t) => t.targetId === page.targetId)?.url;
    const tabs = all.filter((t) => t.type === 'tab' && t.url === url);
    // target ชนิด tab ไม่ได้บอกว่าคู่กับ page ใด จึงห้ามให้มีสอง tab ที่ URL เดียวกัน
    assert.equal(tabs.length, 1, `ต้องมีแท็บ ${url} แท็บเดียว`);
    await this.browser.send('Extensions.triggerAction', { id: this.id, targetId: tabs[0].targetId });
  }

  async openPopup(page) {
    await this.clickIcon(page);
    // target ของ popup ตัวแรกอาจถูกแทนที่ระหว่างโหลด จึงต้องเกาะใหม่จนได้หน้าที่พร้อมใช้จริง
    return until(
      async () => {
        const [t] = await this.#extensionPages('popup/popup.html');
        if (!t) return null;
        try {
          const popup = await this.browser.attach(t.targetId);
          const ready = () =>
            popup.eval('location.href.includes("popup.html") && document.readyState === "complete" && Boolean(document.getElementById("startBtn"))');
          if (!(await ready())) return null;
          await sleep(200); // รอ DOMContentLoaded handler อ่าน settings และ GET_STATUS
          return (await ready()) && popup;
        } catch (_) {
          return null;
        }
      },
      { what: 'popup' }
    );
  }

  async popupOpen() {
    return (await this.#extensionPages('popup/popup.html')).length > 0;
  }

  popupState(popup) {
    return popup.eval(() => ({
      disabled: document.getElementById('startBtn').disabled,
      label: document.getElementById('startBtnLabel').textContent,
      error: document.getElementById('errorBox').classList.contains('hidden')
        ? null
        : document.getElementById('errorBox').textContent
    }));
  }

  /** คลิกไอคอน → กดปุ่มแคป → รอ popup ปิดเอง (= เริ่มสำเร็จ) */
  async start(page, { maxHeight } = {}) {
    const popup = await this.openPopup(page);
    await popup
      .eval((h) => {
        if (h) document.getElementById('maxHeightSelect').value = String(h);
        document.getElementById('startBtn').click();
      }, maxHeight)
      .catch((err) => {
        // เริ่มเร็วมากจน popup ปิดก่อน DevTools ตอบ = สำเร็จ
        if (!/target closed/.test(err.message)) throw err;
      });
    try {
      await until(async () => !(await this.popupOpen()), { what: 'popup ปิดหลังเริ่มแคป' });
    } catch (err) {
      const state = await this.popupState(popup).catch((e) => e.message);
      throw new Error(`${err.message}; popup=${JSON.stringify(state)} badge=${JSON.stringify(await this.badge())}`);
    }
  }

  /** กดแคปบนหน้าที่เริ่มไม่ได้ คืนสถานะ popup หลังได้คำตอบ */
  async startExpectingError(page) {
    const popup = await this.openPopup(page);
    await popup.eval(() => document.getElementById('startBtn').click());
    await until(async () => (await this.popupState(popup)).error, { what: 'ข้อความ error ใน popup' });
    return { popup, state: await this.popupState(popup), badge: await this.badge() };
  }

  badge() {
    return this.sw.eval(async () => ({
      text: await chrome.action.getBadgeText({}),
      title: await chrome.action.getTitle({})
    }));
  }

  /** บันทึกทุกครั้งที่ส่วนขยายตั้ง badge (การสุ่มอ่านอาจพลาดค่าที่อยู่แค่ไม่กี่ ms) */
  recordBadge() {
    return this.sw.eval(() => {
      const original = chrome.action.setBadgeText.bind(chrome.action);
      globalThis.__badgeLog = [];
      chrome.action.setBadgeText = (d) => {
        globalThis.__badgeLog.push([Date.now(), d.text]);
        return original(d);
      };
    });
  }

  badgeLog() {
    return this.sw.eval('globalThis.__badgeLog');
  }

  frameCount() {
    return this.sw.eval('currentSession.isCapturing ? currentSession.frameCount : -1');
  }

  waitFrames(n) {
    return until(async () => (await this.frameCount()) >= n, { what: `แคปได้ ${n} เฟรม`, every: 20 });
  }

  waitBadge(test, opts = {}) {
    return until(
      async () => {
        const b = await this.badge();
        return test(b) && b;
      },
      { what: 'badge', ...opts }
    );
  }

  async previewCount() {
    return (await this.#extensionPages('preview/preview.html')).length;
  }

  /** รอหน้า Preview ต่อภาพเสร็จ */
  async preview({ timeout = 60000 } = {}) {
    const [t] = await until(
      async () => {
        const p = await this.#extensionPages('preview/preview.html');
        return p.length && p;
      },
      { timeout, what: 'แท็บ Preview' }
    );
    const page = await this.browser.attach(t.targetId);
    await until(() => page.eval('document.getElementById("imageMeta")?.textContent.startsWith("ขนาดภาพ")'), {
      timeout: 60000,
      what: 'Preview ต่อภาพเสร็จ'
    });
    const info = await page.eval(() => ({
      width: document.getElementById('resultCanvas').width,
      height: document.getElementById('resultCanvas').height,
      frames: totalFrameCount,
      toast: document.getElementById('statusBanner').textContent,
      meta: document.getElementById('imageMeta').textContent
    }));
    return { page, ...info };
  }
}

/** ถอดแถบรหัสในภาพผลลัพธ์ คืนรายการจุดที่ซ้ำ/ขาด/ปนแท็บอื่น */
export function readStrip(preview, { dpr = 1, x = 10, tag = TARGET_TAG } = {}) {
  return preview.page.eval(
    (dpr, x, tag) => {
      const c = document.getElementById('resultCanvas');
      const d = c.getContext('2d').getImageData(Math.round(x * dpr), 0, 1, c.height).data;
      const out = { rows: c.height, foreign: 0, firstForeign: null, seams: [], maxDrift: 0, first: null, last: null };
      let prev = null;
      let run = 0;
      for (let i = 0; i < c.height; i++) {
        const [r, g, b] = [d[i * 4], d[i * 4 + 1], d[i * 4 + 2]];
        if (b !== tag) {
          out.foreign++;
          out.firstForeign ??= [i, r, g, b];
          continue;
        }
        const y = g * 256 + r;
        out.first ??= y;
        out.last = y;
        out.maxDrift = Math.max(out.maxDrift, Math.abs(y - Math.floor((i + 0.5) / dpr)));
        if (prev !== null) {
          run = y === prev ? run + 1 : 1;
          // แต่ละ logical px กินพื้นที่ได้ไม่เกิน ceil(dpr) แถว และต้องไม่กระโดด/ย้อน
          if (y - prev > 1 || y < prev || run > Math.ceil(dpr)) out.seams.push([i, prev, y]);
        } else run = 1;
        prev = y;
      }
      return out;
    },
    dpr,
    x,
    tag
  );
}

/** ภาพต้องต่อสนิททุกพิกเซล ตั้งแต่ y=0 ถึง height และไม่มีแถวจากแท็บอื่น */
export function assertSeamless(strip, height) {
  assert.equal(strip.foreign, 0, `มีแถวที่ไม่ใช่ของหน้าเป้าหมาย: ${JSON.stringify(strip.firstForeign)}`);
  assert.deepEqual(strip.seams, [], 'มีรอยซ้ำ/ขาด [แถวในภาพ, y ก่อนหน้า, y]');
  assert.equal(strip.first, 0);
  if (height) assert.equal(strip.last, height - 1);
}

/** หน้าเว็บต้องกลับสู่สภาพก่อนแคป */
export async function assertRestored(page, scrollY = 0) {
  const s = await page.eval(() => ({
    style: Boolean(document.getElementById('__scrollsnap_hide_scrollbars__')),
    hidden: ['header', 'float'].filter((id) => {
      const el = document.getElementById(id);
      return el && getComputedStyle(el).visibility !== 'visible';
    }),
    y: Math.round(window.scrollY)
  }));
  assert.deepEqual(s, { style: false, hidden: [], y: scrollY }, 'หน้าเว็บไม่คืนสภาพเดิม');
}
