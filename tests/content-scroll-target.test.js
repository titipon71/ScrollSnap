const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const contentSource = fs.readFileSync(path.resolve(__dirname, '..', 'content.js'), 'utf8');

/** DOM จำลองขั้นต่ำสำหรับ content.js */
class FakeEl {
  constructor({ tag = 'DIV', rect = { top: 0, left: 0, width: 0, height: 0 }, scrollHeight = 0, clientHeight = 0, computed = {} } = {}) {
    this.tagName = tag;
    this._rect = rect;
    this.scrollHeight = scrollHeight;
    this.clientHeight = clientHeight;
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this._computed = { overflowX: 'visible', overflowY: 'visible', position: 'static', display: 'block', visibility: 'visible', ...computed };
    this.isConnected = true;
    this.childNodes = [];
    this.offsetTop = rect.top;
    this.offsetParent = null;
    this.parentElement = null;
    const props = new Map();
    this.style = {
      setProperty: (k, v, p) => { FakeEl.log.push('write'); props.set(k, { v, p }); },
      getPropertyValue: (k) => props.get(k)?.v || '',
      getPropertyPriority: (k) => props.get(k)?.p || '',
      removeProperty: (k) => props.delete(k)
    };
  }
  getClientRects() { return this.isConnected ? [this._rect] : []; }
  getBoundingClientRect() {
    FakeEl.log.push('read');
    const r = this._rect;
    return { ...r, bottom: r.top + r.height, right: r.left + r.width };
  }
  closest() { return null; }
  contains(other) { return other === this; }
  getAttribute() { return null; }
  remove() { this.removed = true; }
}
FakeEl.log = []; // ลำดับการอ่าน layout และการเขียน style

function loadContent({ viewport = { w: 1000, h: 800 }, visualViewport, dpr = 1, docScrollHeight, bodyComputed = {}, htmlComputed = {}, bodyProps = {}, elements = [], raf = (fn) => setTimeout(fn, 0) }) {
  const html = new FakeEl({ tag: 'HTML', scrollHeight: docScrollHeight, clientHeight: viewport.h, computed: htmlComputed });
  const body = new FakeEl({ tag: 'BODY', scrollHeight: docScrollHeight, clientHeight: viewport.h, computed: bodyComputed, ...bodyProps });
  const head = { children: [], appendChild(el) { this.children.push(el); } };
  const all = [html, body, ...elements];
  let messageListener;
  // type → ฟังก์ชันที่เรียก listener ทุกตัวของ type นั้น (window และ navigation ใช้ร่วมกัน ชื่อ event ไม่ซ้ำกัน)
  const listeners = new Map();
  const events = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) {
        const fns = new Set();
        listeners.set(type, Object.assign((e) => { for (const f of [...fns]) f(e); }, { fns }));
      }
      listeners.get(type).fns.add(fn);
    },
    removeEventListener(type, fn) {
      const entry = listeners.get(type);
      if (entry?.fns.delete(fn) && !entry.fns.size) listeners.delete(type);
    }
  };
  const clock = { skipped: 0 };
  const seen = { at: null }; // สิ่งที่เห็นบนจอ ณ จุดหนึ่ง (elementsFromPoint)
  const observers = [];
  class MutationObserver {
    constructor(callback) { observers.push(Object.assign(this, { callback, active: false })); }
    observe() { this.active = true; }
    disconnect() { this.active = false; }
  }

  const window = {
    innerWidth: viewport.w,
    innerHeight: viewport.h,
    devicePixelRatio: dpr,
    visualViewport,
    scrollY: 0,
    scrollX: 0,
    location: { href: 'file:///tiny.html' },
    scrollTo({ top }) { window.scrollY = Math.max(0, Math.min(top, docScrollHeight - viewport.h)); },
    getComputedStyle: (el) => el._computed ?? {},
    navigation: { ...events },
    ...events
  };
  const document = {
    documentElement: html,
    scrollingElement: html,
    body,
    head,
    hidden: false,
    title: 'tiny',
    querySelectorAll: () => all,
    elementsFromPoint: (x, y) => (seen.at ? seen.at(x, y) : []),
    createElement: (tag) => new FakeEl({ tag: tag.toUpperCase() })
  };
  const ports = [];
  const sent = [];
  const chrome = {
    runtime: {
      onMessage: { addListener: (l) => { messageListener = l; } },
      sendMessage: (m) => { sent.push(m.type); return Promise.resolve(); },
      connect: ({ name }) => {
        const port = { name, closed: false, disconnect() { this.closed = true; } };
        port.onDisconnect = { addListener: (l) => { port.drop = l; } }; // drop() = background หยุดทำงาน
        ports.push(port);
        return port;
      }
    }
  };
  const context = {
    window, document, chrome, console, Math, Error, Number, Set, Map, String, URL,
    requestAnimationFrame: raf,
    setTimeout, clearTimeout, MutationObserver,
    Node: { TEXT_NODE: 3 },
    Date: { now: () => Date.now() + clock.skipped }
  };
  vm.runInNewContext(contentSource, context);

  return {
    head,
    window,
    listeners,
    clock,
    seen,
    setHeight: (h) => { html.scrollHeight = h; body.scrollHeight = h; },
    /** หน้าเว็บเพิ่ม/ลบลูกของ target */
    mutate: (target) => observers.filter((o) => o.active).forEach((o) => o.callback([{ target }])),
    ports,
    sent,
    send: (msg) => new Promise((resolve) => messageListener(msg, {}, resolve))
  };
}

const scroller = (visibleHeight, { top } = {}) =>
  new FakeEl({
    rect: { top: top ?? 800 - visibleHeight, left: 0, width: 1000, height: 600 },
    scrollHeight: 5000,
    clientHeight: 600,
    computed: { overflowY: 'auto' }
  });

test('E1 (tiny.html): a 40px overflow div does not block capture when the document itself scrolls', async () => {
  const tinyDiv = new FakeEl({
    rect: { top: 0, left: 0, width: 1000, height: 40 },
    scrollHeight: 3000,
    clientHeight: 40,
    computed: { overflowY: 'auto' }
  });
  // เหมือน tiny.html: body overflow:hidden (html ไม่ได้ hidden) และ body สูง 2040px
  const page = loadContent({ docScrollHeight: 2040, bodyComputed: { overflowY: 'hidden' }, elements: [tinyDiv] });

  const res = await page.send({ type: 'PREPARE_PAGE', hideFixed: false });

  assert.equal(res.ok, true);
  assert.equal(res.info.targetType, 'window');
  assert.equal(res.info.stepHeight, 800);
});

test('N7/E1: a chosen scroll container with <50px visible height is rejected with "เล็กเกินไป" and the page is restored', async () => {
  // เอกสารไม่เลื่อน มีเพียง scroll container ใหญ่ที่เลื่อนจนเหลือมองเห็นแค่ 30px ล่างจอ
  const page = loadContent({ docScrollHeight: 800, elements: [scroller(30)] });

  const res = await page.send({ type: 'PREPARE_PAGE', hideFixed: false });

  assert.equal(res.ok, false);
  assert.match(res.error, /เล็กเกินไป/);
  assert.match(res.error, /× 30 px/);
  // cleanupPage ถูกเรียก: style ที่ซ่อน scrollbar ถูกลบ และ Esc listener ถูกถอด
  assert.equal(page.head.children.length, 1);
  assert.equal(page.head.children[0].removed, true);
  assert.equal(page.listeners.has('keydown'), false);
});

test('N7: exactly 50px visible is accepted, 49px is rejected', async () => {
  const ok = await loadContent({ docScrollHeight: 800, elements: [scroller(50)] }).send({ type: 'PREPARE_PAGE', hideFixed: false });
  assert.equal(ok.ok, true);
  assert.equal(ok.info.targetType, 'element');
  assert.equal(ok.info.stepHeight, 50);

  const bad = await loadContent({ docScrollHeight: 800, elements: [scroller(49)] }).send({ type: 'PREPARE_PAGE', hideFixed: false });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /เล็กเกินไป/);
});

test('a normally visible inner scroll container is captured as an element target', async () => {
  const page = loadContent({ docScrollHeight: 800, elements: [scroller(600, { top: 100 })] });
  const res = await page.send({ type: 'PREPARE_PAGE', hideFixed: false });
  assert.equal(res.ok, true);
  assert.equal(res.info.targetType, 'element');
  assert.equal(res.info.stepHeight, 600);
});

test('body as the scroll container (html overflow hidden, body overflow auto) is captured as an element target', async () => {
  // html{overflow:hidden;height:100%} body{height:100%;overflow-y:auto} ที่มีเนื้อหา 5000px
  const page = loadContent({
    docScrollHeight: 800,
    htmlComputed: { overflowY: 'hidden' },
    bodyComputed: { overflowY: 'auto' },
    bodyProps: { scrollHeight: 5000, rect: { top: 0, left: 0, width: 1000, height: 800 } }
  });
  const res = await page.send({ type: 'PREPARE_PAGE', hideFixed: false });
  assert.equal(res.ok, true);
  assert.equal(res.info.targetType, 'element');
  assert.equal(res.info.totalHeight, 5000);
  assert.equal(res.info.stepHeight, 800);
});

test('a normal page whose body is overflow: visible still uses the window target', async () => {
  const page = loadContent({
    docScrollHeight: 3000,
    bodyProps: { rect: { top: 0, left: 0, width: 1000, height: 3000 } }
  });
  const res = await page.send({ type: 'PREPARE_PAGE', hideFixed: false });
  assert.equal(res.ok, true);
  assert.equal(res.info.targetType, 'window');
});

test('A11: PREPARE_PAGE answers only after the page has painted at the top', async () => {
  const frames = [];
  const page = loadContent({ docScrollHeight: 3000, raf: (fn) => frames.push(fn) });
  page.window.scrollY = 1500;
  let res = null;
  const done = page.send({ type: 'PREPARE_PAGE', hideFixed: false }).then((r) => { res = r; });

  // หน้าวาดช้า: เกิน 120 ms (เวลาสำรองของการเลื่อนปกติ) แล้วยังไม่มีเฟรม → ต้องยังไม่ตอบ
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(page.window.scrollY, 0);
  assert.equal(res, null);

  frames.shift()(); // เฟรมที่กำลังจะวาด
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(res, null);
  frames.shift()(); // เฟรมถัดไป = เฟรมก่อนหน้าถูกวาดแล้ว
  await done;
  assert.equal(res.ok, true);
});

test('B5d: leaving the page mid-capture restores it before it enters the back/forward cache', async () => {
  const floating = new FakeEl({ rect: { top: 700, left: 900, width: 80, height: 80 }, computed: { position: 'fixed' } });
  const page = loadContent({ docScrollHeight: 3000, elements: [floating] });
  page.window.scrollY = 1500;
  const { info } = await page.send({ type: 'PREPARE_PAGE', hideFixed: true });
  assert.equal(floating.style.getPropertyValue('visibility'), 'hidden');

  // ย้ายหน้าระหว่างที่ SCROLL_TO ยังรออยู่: timer ที่ค้างจะทำงานต่อเมื่อกด Back กลับมา
  page.send({ type: 'SCROLL_TO', targetY: 800, hideFixed: true });
  page.listeners.get('pagehide')();
  await new Promise((r) => setTimeout(r, 400));

  assert.equal(page.head.children[0].removed, true);
  assert.equal(floating.style.getPropertyValue('visibility'), '');
  assert.equal(page.window.scrollY, 1500);
  assert.equal(page.listeners.has('keydown'), false);
  assert.equal(page.listeners.has('pagehide'), false);
  const ping = await page.send({ type: 'PING' });
  assert.notEqual(ping.token, info.docToken);
});

test('F1: the page restores itself and wakes the background when the service worker stops mid-capture', async () => {
  const floating = new FakeEl({ rect: { top: 700, left: 900, width: 80, height: 80 }, computed: { position: 'fixed' } });
  const page = loadContent({ docScrollHeight: 3000, elements: [floating] });
  page.window.scrollY = 1500;
  await page.send({ type: 'PREPARE_PAGE', hideFixed: true });
  page.send({ type: 'SCROLL_TO', targetY: 800, hideFixed: true }); // ค้างอยู่ตอน service worker หยุด

  page.ports[0].drop();
  await new Promise((r) => setTimeout(r, 400));

  assert.equal(page.head.children[0].removed, true);
  assert.equal(floating.style.getPropertyValue('visibility'), '');
  assert.equal(page.window.scrollY, 1500);
  assert.equal(page.listeners.has('keydown'), false);
  assert.deepEqual(page.sent, ['CAPTURE_INTERRUPTED']);
});

test('F1: a finished capture closes its port, and a late disconnect of an old port does not stop a new capture', async () => {
  const page = loadContent({ docScrollHeight: 3000 });
  await page.send({ type: 'PREPARE_PAGE', hideFixed: false });
  await page.send({ type: 'RESTORE_PAGE' });
  assert.equal(page.ports[0].closed, true);

  const { info } = await page.send({ type: 'PREPARE_PAGE', hideFixed: false });
  page.ports[0].drop();

  assert.equal(page.ports[1].closed, false);
  assert.equal((await page.send({ type: 'PING' })).token, info.docToken);
  assert.deepEqual(page.sent, []);
});

test('M3: at a fractional DPR the step is the real visible height, not the rounded innerHeight', async () => {
  // Chrome ที่ DPR 1.25 หน้าต่างสูง 800: innerHeight ปัดขึ้นเป็น 706 แต่เห็นจริง 705.6 (882 pixel จริง)
  const page = loadContent({
    viewport: { w: 984, h: 706 },
    visualViewport: { width: 984, height: 705.5999755859375, scale: 1 },
    dpr: 1.25,
    docScrollHeight: 8000
  });
  const { info } = await page.send({ type: 'PREPARE_PAGE', hideFixed: false });
  assert.equal(info.stepHeight * 1.25, 882);
  assert.equal(info.cropRect.height, 705.5999755859375);
  assert.equal(info.viewportHeight, 705.5999755859375);
});

test('M3: a scroll container steps by the device pixels it actually covers', async () => {
  const box = new FakeEl({
    rect: { top: 50, left: 200, width: 784, height: 655.6 },
    scrollHeight: 5000,
    clientHeight: 656,
    computed: { overflowY: 'auto' }
  });
  const page = loadContent({
    viewport: { w: 984, h: 706 },
    visualViewport: { width: 984, height: 705.6, scale: 1 },
    dpr: 1.25,
    docScrollHeight: 706,
    elements: [box]
  });
  const { info } = await page.send({ type: 'PREPARE_PAGE', hideFixed: false });
  assert.equal(info.targetType, 'element');
  assert.equal(Math.round(info.stepHeight * 1.25), 882 - 63); // ขอบบน 62.5 → 63, ขอบล่าง 882
});

test('M3: while pinch-zoomed the rounded innerHeight is used as before', async () => {
  const page = loadContent({
    visualViewport: { width: 500, height: 400, scale: 2 },
    docScrollHeight: 3000
  });
  const { info } = await page.send({ type: 'PREPARE_PAGE', hideFixed: false });
  assert.equal(info.stepHeight, 800);
});

/* ---------- การย้ายหน้าในเว็บ SPA ที่ผู้ใช้ทำเองระหว่างแคป ---------- */

/** ลิงก์จำลอง: คลิกที่ลูกของลิงก์ก็หา <a> เจอผ่าน closest() */
function fakeLink(href, attrs = {}) {
  const all = { href, ...attrs };
  const link = {
    getAttribute: (k) => (k in all ? all[k] : null),
    hasAttribute: (k) => k in all
  };
  return { closest: (sel) => (sel.split(', ').includes('a[href]') ? link : null) };
}

async function spaPage(url = 'https://app.example.com/feed') {
  const page = loadContent({ docScrollHeight: 3000 });
  page.window.location.href = url;
  await page.send({ type: 'PREPARE_PAGE', hideFixed: false });
  const click = (target, extra = {}) =>
    page.listeners.get('click')({ isTrusted: true, button: 0, target, ...extra });
  const ping = () => page.send({ type: 'PING' });
  /** URL เปลี่ยนโดยไม่โหลดเอกสารใหม่ พร้อม event ที่เบราว์เซอร์ยิงทันที */
  const go = (path, navigationType = 'push') => {
    page.window.location.href = new URL(path, page.window.location.href).href;
    page.listeners.get('currententrychange')({ navigationType });
  };
  /** ผ่านไป ms (อย่างน้อยจบ task ของการคลิก) */
  const wait = async (ms = 0) => {
    await new Promise((r) => setTimeout(r, 5));
    page.clock.skipped += ms;
  };
  return { page, click, ping, go, wait };
}

const button = { closest: (sel) => (sel.split(', ').includes('button') ? button : null) };
/** <div onClick> ที่บอกว่ากดได้ด้วย cursor เท่านั้น */
const pointerDiv = { closest: () => null, _computed: { cursor: 'pointer' } };
/** ที่ว่างหรือข้อความธรรมดา */
const blankArea = { closest: () => null };

/** ข้อความ n บรรทัดที่เห็นบนจอ */
function showText(page, n = 6, prefix = 'บรรทัด') {
  const lines = Array.from({ length: n }, (_, i) => {
    const el = new FakeEl({ tag: 'P', rect: { top: i * 100, left: 0, width: 1000, height: 100 } });
    el.childNodes = [{ nodeType: 3, data: `${prefix} ${i}` }];
    return el;
  });
  page.seen.at = (_x, y) => [lines[Math.min(n - 1, Math.floor((y / 800) * n))]];
  return lines;
}

test('SPA: clicking a link that the router turns into a new route is reported as a page change', async () => {
  const { page, click, ping } = await spaPage();
  click(fakeLink('/settings'));
  assert.equal((await ping()).routeChanged, false, 'URL ยังไม่เปลี่ยน = ยังไม่ถือว่าย้ายหน้า');
  page.window.location.href = 'https://app.example.com/settings'; // router เรียก pushState หลังคลิก
  assert.equal((await ping()).routeChanged, true);
});

test('SPA: history.pushState while scrolling (no click) is not a page change', async () => {
  const { page, ping } = await spaPage();
  page.window.location.href = 'https://app.example.com/feed/page-2?y=800';
  assert.equal((await ping()).routeChanged, false);
  page.window.location.href = 'https://app.example.com/feed/page-3?y=1600';
  assert.equal((await ping()).routeChanged, false);
});

test('SPA: in-page #anchor links, new-tab, download and modified clicks do not arm the check', async () => {
  const { page, click, ping } = await spaPage();
  click(fakeLink('#comments'));
  click(fakeLink('/other', { target: '_blank' }));
  click(fakeLink('/other', { download: '' }));
  click(fakeLink('/other'), { ctrlKey: true });
  click(fakeLink('/other'), { button: 1 });
  click(fakeLink('/other'), { isTrusted: false });
  page.window.location.href = 'https://app.example.com/feed/page-2'; // pushState ตอนเลื่อน
  assert.equal((await ping()).routeChanged, false);
});

test('SPA: Back/Forward (popstate) to another URL is a page change, but going back over a #hash is not', async () => {
  const hashOnly = await spaPage();
  hashOnly.page.window.location.href = 'https://app.example.com/feed#top';
  hashOnly.page.listeners.get('popstate')();
  assert.equal((await hashOnly.ping()).routeChanged, false);

  const route = await spaPage();
  route.page.window.location.href = 'https://app.example.com/inbox';
  route.page.listeners.get('popstate')();
  // กลับมา URL เดิมทีหลังก็ยังนับว่าย้ายหน้าไปแล้ว (เฟรมช่วงนั้นเป็นอีกหน้า)
  route.page.window.location.href = 'https://app.example.com/feed';
  assert.equal((await route.ping()).routeChanged, true);
});

test('SPA: a button, a "#" or javascript: link, or Enter that changes the URL is a page change', async () => {
  const inputs = {
    button: ({ click }) => click(button),
    'div ที่ cursor เป็น pointer': ({ click }) => click(pointerDiv),
    'href="#"': ({ click }) => click(fakeLink('#')),
    'href="javascript:"': ({ click }) => click(fakeLink('javascript:void 0')),
    'Enter ในช่องค้นหา': ({ page }) => page.listeners.get('keydown')({ isTrusted: true, key: 'Enter', target: button })
  };
  for (const [name, input] of Object.entries(inputs)) {
    const sync = await spaPage();
    input(sync);
    sync.go('/settings');
    await sync.wait(5000); // PING มาถึงช้ากว่าเวลาที่ URL เปลี่ยนได้
    assert.equal((await sync.ping()).routeChanged, true, `${name}: เปลี่ยน URL ทันที`);

    const loading = await spaPage();
    input(loading);
    await loading.wait(700);
    loading.go('/settings');
    assert.equal((await loading.ping()).routeChanged, true, `${name}: router โหลดข้อมูลก่อนเปลี่ยน URL`);
  }
});

test('SPA: a click that does not navigate does not turn later scroll URL updates into a page change', async () => {
  for (const target of [fakeLink('/menu'), button, blankArea]) {
    // เว็บที่ยังไม่เคยเปลี่ยน URL เอง: การคลิกหมดผลหลัง 1 วินาที
    const first = await spaPage();
    first.click(target);
    await first.wait(1100);
    first.go('/feed/page-2');
    assert.equal((await first.ping()).routeChanged, false);

    // เว็บที่เปลี่ยน URL เองอยู่แล้ว: การเลื่อนที่เกิดหลังคลิกทันทีก็ไม่นับ
    const updating = await spaPage();
    updating.go('/feed/page-2');
    updating.click(target);
    await updating.wait(100);
    updating.go('/feed/page-3');
    assert.equal((await updating.ping()).routeChanged, false);
  }
});

test('SPA: real navigation is still caught on a page that also updates its URL while scrolling', async () => {
  const sync = await spaPage();
  sync.go('/feed/page-2');
  await sync.wait(100);
  sync.click(button);
  sync.go('/settings');
  assert.equal((await sync.ping()).routeChanged, true, 'ปุ่มที่เปลี่ยน URL ทันที');

  const slowLink = await spaPage();
  slowLink.go('/feed/page-2');
  slowLink.click(fakeLink('/settings'));
  await slowLink.wait(1500);
  slowLink.click(blankArea); // คลิกที่อื่นระหว่างรอ ต้องไม่ลืมลิงก์ที่คลิกไว้
  await slowLink.wait(1500);
  slowLink.go('/settings');
  assert.equal((await slowLink.ping()).routeChanged, true, 'ลิงก์ที่ router โหลดช้า');
});

test('SPA: Back/Forward is a page change even though currententrychange fires before popstate', async () => {
  const { page, ping, go } = await spaPage();
  go('/feed/page-2');
  go('/feed', 'traverse');
  page.listeners.get('popstate')();
  assert.equal((await ping()).routeChanged, true);
});

test('SPA: SCROLL_TO reports the page change instead of measuring the new view', async () => {
  const { page, click, go } = await spaPage();
  click(button);
  go('/settings');
  const res = await page.send({ type: 'SCROLL_TO', targetY: 800, hideFixed: false });
  assert.equal(res.routeChanged, true);
  assert.equal(res.metrics, undefined);
});

test('SPA: a link whose router lands on another URL (redirect) is caught by the replaced content', async () => {
  const { page, click, ping, go, wait } = await spaPage();
  go('/feed/page-2'); // เว็บนี้เปลี่ยน URL เองตอนเลื่อน จึงดูจากเวลาอย่างเดียวไม่ได้
  const lines = showText(page);

  click(fakeLink('/me'));
  await wait(1500);
  go('/users/alice'); // ถูกพาไป URL อื่นต่อ
  assert.equal((await ping()).routeChanged, false, 'router เปลี่ยน URL แล้วแต่ยังไม่วาดหน้าใหม่: เฟรมนี้ยังเป็นหน้าเดิม');

  lines.forEach((el) => { el.isConnected = false; });
  assert.equal((await ping()).routeChanged, true);
});

test('SPA: a page that reuses its elements for the new view is caught by the changed text', async () => {
  const { page, click, ping, go, wait } = await spaPage('https://shop.example.com/product/1');
  const lines = showText(page);
  click(button);
  await wait(3000);
  go('/product/2');
  assert.equal((await ping()).routeChanged, false);
  lines.forEach((el, i) => { el.childNodes = [{ nodeType: 3, data: `สินค้าใหม่ ${i}` }]; });
  assert.equal((await ping()).routeChanged, true);
});

test('SPA: a trailing slash added by the router is the same page, or the clicked link', async () => {
  const same = await spaPage();
  same.click(button);
  same.go('/feed/');
  assert.equal((await same.ping()).routeChanged, false);

  const link = await spaPage();
  link.go('/feed/page-2');
  link.click(fakeLink('/settings'));
  await link.wait(300);
  link.go('/settings/');
  assert.equal((await link.ping()).routeChanged, true);
});

test('SPA: clicking an empty area never counts, even when the first scroll URL update follows at once', async () => {
  const { page, click, ping, go, wait } = await spaPage();
  showText(page);
  click(blankArea);
  await wait(100);
  go('/feed/page-2');
  assert.equal((await ping()).routeChanged, false);
});

test('SPA: a button that only opens something keeps the capture going when the page then updates its URL', async () => {
  const { page, click, ping, go, wait } = await spaPage();
  const lines = showText(page);
  click(button);
  await wait(100);
  go('/feed/page-2');
  lines[0].isConnected = false; // เนื้อหาส่วนน้อยเปลี่ยน เช่น เมนูที่ปิดไป
  assert.equal((await ping()).routeChanged, false);
});

test('SPA: content that is unmounted after scrolling away is not mistaken for a page change', async () => {
  const { page, click, ping, go } = await spaPage();
  const old = showText(page);
  click(button);
  const next = showText(page, 6, 'หน้าจอถัดไป'); // เลื่อนไปเฟรมใหม่ เห็นเนื้อหาชุดใหม่
  await page.send({ type: 'SCROLL_TO', targetY: 800, hideFixed: false });
  old.forEach((el) => { el.isConnected = false; }); // เว็บถอดเนื้อหาที่เลื่อนพ้นจอแล้ว
  go('/feed/page-2');
  assert.equal((await ping()).routeChanged, false);
  next.forEach((el) => { el.isConnected = false; });
  assert.equal((await ping()).routeChanged, true, 'แต่ถ้าสิ่งที่เห็นล่าสุดหายไปด้วย = ย้ายหน้า');
});

test('SPA: the navigation listeners are removed when the page is restored', async () => {
  const { page } = await spaPage();
  const types = ['click', 'keydown', 'popstate', 'currententrychange'];
  assert.deepEqual(types.filter((t) => page.listeners.has(t)), types);
  await page.send({ type: 'RESTORE_PAGE' });
  assert.deepEqual(types.filter((t) => page.listeners.has(t)), []);
});

/* ---------- ส่วนที่ลอยตามจอ (fixed / sticky) ---------- */

const at = (top, height, computed, extra = {}) =>
  Object.assign(new FakeEl({ rect: { top, left: 0, width: 1000, height }, computed }), extra);
const value = (el, prop) => el.style.getPropertyValue(prop);

async function scrolledOnce(elements, options = {}) {
  const page = loadContent({ docScrollHeight: 5000, elements, ...options });
  await page.send({ type: 'PREPARE_PAGE', hideFixed: true });
  const res = await page.send({ type: 'SCROLL_TO', targetY: 800, hideFixed: true });
  return { page, res };
}

test('sticky elements stay visible at their normal position instead of being hidden', async () => {
  const header = at(0, 60, { position: 'sticky' });
  const pinnedColumn = at(400, 30, { position: 'sticky' });
  const { page } = await scrolledOnce([header, pinnedColumn]);
  for (const el of [header, pinnedColumn]) {
    assert.equal(value(el, 'visibility'), '');
    assert.equal(value(el, 'top'), 'auto');
    assert.equal(value(el, 'bottom'), 'auto');
    assert.equal(value(el, 'left'), '', 'การเกาะซ้ายของคอลัมน์ต้องไม่ถูกแตะ');
  }
  await page.send({ type: 'RESTORE_PAGE' });
  assert.equal(value(header, 'top'), '');
});

test('a sticky header of a small scroller inside the page is left as the user sees it', async () => {
  const smallScroller = at(300, 300, { overflowY: 'auto' });
  const head = at(300, 30, { position: 'sticky' }, { parentElement: smallScroller });
  await scrolledOnce([smallScroller, head]);
  assert.equal(value(head, 'top'), '');
  assert.equal(value(head, 'visibility'), '');
});

test('fixed elements: the top bar stays in the first frame only, floating widgets are hidden from the start', async () => {
  const bar = at(0, 60, { position: 'fixed' });
  const chat = at(700, 80, { position: 'fixed' });
  const page = loadContent({ docScrollHeight: 5000, elements: [bar, chat] });
  await page.send({ type: 'PREPARE_PAGE', hideFixed: true });
  assert.equal(value(bar, 'visibility'), '');
  assert.equal(value(chat, 'visibility'), 'hidden');

  await page.send({ type: 'SCROLL_TO', targetY: 0, hideFixed: true }); // วัดเฟรมแรกซ้ำ
  assert.equal(value(bar, 'visibility'), '', 'วัดเฟรมแรกซ้ำต้องยังเห็นแถบบน');
  assert.equal(page.window.scrollY, 0);

  await page.send({ type: 'SCROLL_TO', targetY: 800, hideFixed: true });
  assert.equal(value(bar, 'visibility'), 'hidden');
});

test('an inline style that the page had before is put back exactly', async () => {
  const bar = at(0, 60, { position: 'fixed' });
  bar.style.setProperty('opacity', '0.9', 'important');
  const { page } = await scrolledOnce([bar]);
  assert.equal(value(bar, 'opacity'), '0');
  await page.send({ type: 'RESTORE_PAGE' });
  assert.equal(value(bar, 'opacity'), '0.9');
  assert.equal(bar.style.getPropertyPriority('opacity'), 'important');
  assert.equal(value(bar, 'visibility'), '');
});

test('layout is read for every element before any style is written (thousands of sticky cells must not relayout each time)', async () => {
  const cells = Array.from({ length: 50 }, (_, i) => at(i * 15, 15, { position: i % 2 ? 'sticky' : 'fixed' }));
  const page = loadContent({ docScrollHeight: 5000, elements: cells });
  await page.send({ type: 'PREPARE_PAGE', hideFixed: true });
  FakeEl.log.length = 0;
  cells.forEach((el) => el.style.removeProperty('visibility') || el.style.removeProperty('top'));
  await page.send({ type: 'SCROLL_TO', targetY: 800, hideFixed: true });
  const writes = FakeEl.log.lastIndexOf('write') - FakeEl.log.indexOf('write') + 1;
  assert.ok(writes >= 50);
  assert.equal(FakeEl.log.slice(FakeEl.log.indexOf('write'), FakeEl.log.lastIndexOf('write')).includes('read'), false);
});

test('an article <header> that happens to sit at the top of a frame is not hidden, one moved by script is', async () => {
  const inFlow = at(810, 100, {}, { tagName: 'HEADER' });
  const followsScroll = at(0, 60, {}, { tagName: 'NAV' });
  const page = loadContent({ docScrollHeight: 5000, elements: [inFlow, followsScroll] });
  await page.send({ type: 'PREPARE_PAGE', hideFixed: true });
  inFlow._rect = { ...inFlow._rect, top: 10 }; // เลื่อน 800 แล้วขึ้นมาอยู่ขอบบนพอดี
  await page.send({ type: 'SCROLL_TO', targetY: 800, hideFixed: true });
  assert.equal(value(inFlow, 'visibility'), '');
  assert.equal(value(followsScroll, 'visibility'), 'hidden');
});

/* ---------- รอยต่อระหว่างเฟรม ---------- */

test('scroll snapping is turned off while capturing', async () => {
  const page = loadContent({ docScrollHeight: 3000 });
  await page.send({ type: 'PREPARE_PAGE', hideFixed: false });
  assert.match(page.head.children[0].textContent, /scroll-snap-type: none !important/);
});

test('the border of a scroll container is not part of the captured area', async () => {
  const box = scroller(600, { top: 100 });
  Object.assign(box._computed, { borderTopWidth: '10px', borderBottomWidth: '6px', borderLeftWidth: '4px', borderRightWidth: '2px' });
  const page = loadContent({ docScrollHeight: 800, elements: [box] });
  const { info } = await page.send({ type: 'PREPARE_PAGE', hideFixed: false });
  assert.equal(info.stepHeight, 584);
  assert.deepEqual({ ...info.cropRect }, { x: 4, y: 110, width: 994, height: 584 });
});

/** หน้าที่มีเนื้อหา 5 ส่วนให้ใช้อ้างอิง; change() = สิ่งที่หน้าเปลี่ยนตอนเริ่มเลื่อน */
async function scrollTopAfter(change, { height = 5000 } = {}) {
  const sections = Array.from({ length: 5 }, (_, i) => at(300 + i * 150, 140, {}, { tagName: 'SECTION' }));
  const page = loadContent({ docScrollHeight: height, elements: sections });
  await page.send({ type: 'PREPARE_PAGE', hideFixed: false });
  change(sections, page);
  const { metrics } = await page.send({ type: 'SCROLL_TO', targetY: 800, hideFixed: false });
  return { logical: metrics.scrollTop, raw: page.window.scrollY };
}
const moveUp = (el, by) => { el.offsetTop -= by; };

test('a navbar that leaves the flow shifts every section: the scroll is corrected by the same amount', async () => {
  assert.deepEqual(await scrollTopAfter((s) => s.forEach((el) => moveUp(el, 65))), { logical: 800, raw: 735 });
});

test('one section moving on its own is not a collapsed navbar', async () => {
  assert.deepEqual(await scrollTopAfter((s) => moveUp(s[0], 100)), { logical: 800, raw: 800 });
});

test('a card that slides up with a transform does not move the layout', async () => {
  const slide = (sections) => sections.forEach((el) => { el._rect = { ...el._rect, top: el._rect.top - 100 }; });
  assert.deepEqual(await scrollTopAfter(slide), { logical: 800, raw: 800 });
});

test('a page that gets shorter below the content is not a collapsed navbar', async () => {
  const shrink = (_s, page) => { page.setHeight(4880); };
  assert.deepEqual(await scrollTopAfter(shrink), { logical: 800, raw: 800 });
});

test('without any reference element left, a shorter page still counts as a collapsed navbar', async () => {
  const rebuild = (sections, page) => { sections.forEach((el) => { el.isConnected = false; }); page.setHeight(4935); };
  assert.deepEqual(await scrollTopAfter(rebuild), { logical: 800, raw: 735 });
});

/* ---------- infinite scroll ---------- */

test('MEASURE: a page that did nothing after scrolling is finished after a second, one that reacted gets three', async () => {
  // ลำดับ: เลื่อนถึงท้าย → หน้าแสดงวงกลมหมุน → เลื่อนต่ออีกนิดเพราะหน้ายาวขึ้น → เนื้อหาจริงมาทีหลัง
  const page = loadContent({ docScrollHeight: 3000 });
  await page.send({ type: 'PREPARE_PAGE', hideFixed: false });
  const mayGrow = async () => (await page.send({ type: 'MEASURE' })).mayStillGrow;

  await page.send({ type: 'SCROLL_TO', targetY: 2200, hideFixed: false });
  assert.equal(await mayGrow(), true);
  page.clock.skipped += 1000;
  assert.equal(await mayGrow(), false);

  await page.send({ type: 'SCROLL_TO', targetY: 2200, hideFixed: false });
  page.mutate(at(-500, 100)); // โฆษณาที่อยู่นอกจอเปลี่ยน ไม่เกี่ยวกับการโหลดเพิ่ม
  page.clock.skipped += 1000;
  assert.equal(await mayGrow(), false);

  await page.send({ type: 'SCROLL_TO', targetY: 2200, hideFixed: false });
  page.mutate(at(700, 50)); // วงกลมหมุนท้ายหน้า
  page.clock.skipped += 500;
  await page.send({ type: 'SCROLL_TO', targetY: 2250, hideFixed: false });
  page.clock.skipped += 1500;
  assert.equal(await mayGrow(), true);
  page.clock.skipped += 1500;
  assert.equal(await mayGrow(), false);
});

test('PING reports the window size so the background can tell a resize', async () => {
  const page = loadContent({ docScrollHeight: 3000 });
  await page.send({ type: 'PREPARE_PAGE', hideFixed: false });
  page.window.innerHeight = 700;
  assert.deepEqual({ ...(await page.send({ type: 'PING' })).windowSize }, { width: 1000, height: 700, dpr: 1 });
});
