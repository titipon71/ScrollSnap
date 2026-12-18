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
    this._computed = { overflowY: 'visible', position: 'static', display: 'block', visibility: 'visible', ...computed };
    const props = new Map();
    this.style = {
      setProperty: (k, v, p) => props.set(k, { v, p }),
      getPropertyValue: (k) => props.get(k)?.v || '',
      getPropertyPriority: (k) => props.get(k)?.p || '',
      removeProperty: (k) => props.delete(k)
    };
  }
  getBoundingClientRect() {
    const r = this._rect;
    return { ...r, bottom: r.top + r.height, right: r.left + r.width };
  }
  closest() { return null; }
  contains(other) { return other === this; }
  getAttribute() { return null; }
  remove() { this.removed = true; }
}

function loadContent({ viewport = { w: 1000, h: 800 }, visualViewport, dpr = 1, docScrollHeight, bodyComputed = {}, htmlComputed = {}, bodyProps = {}, elements = [], raf = (fn) => setTimeout(fn, 0) }) {
  const html = new FakeEl({ tag: 'HTML', scrollHeight: docScrollHeight, clientHeight: viewport.h, computed: htmlComputed });
  const body = new FakeEl({ tag: 'BODY', scrollHeight: docScrollHeight, clientHeight: viewport.h, computed: bodyComputed, ...bodyProps });
  const head = { children: [], appendChild(el) { this.children.push(el); } };
  const all = [html, body, ...elements];
  let messageListener;
  const listeners = new Map();

  const window = {
    innerWidth: viewport.w,
    innerHeight: viewport.h,
    devicePixelRatio: dpr,
    visualViewport,
    scrollY: 0,
    scrollX: 0,
    location: { href: 'file:///tiny.html' },
    scrollTo({ top }) { window.scrollY = Math.max(0, Math.min(top, docScrollHeight - viewport.h)); },
    getComputedStyle: (el) => el._computed,
    addEventListener: (t, fn) => listeners.set(t, fn),
    removeEventListener: (t) => listeners.delete(t)
  };
  const document = {
    documentElement: html,
    scrollingElement: html,
    body,
    head,
    hidden: false,
    title: 'tiny',
    querySelectorAll: () => all,
    contains: (el) => all.includes(el),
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
    setTimeout, clearTimeout
  };
  vm.runInNewContext(contentSource, context);

  return {
    head,
    window,
    listeners,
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
  return { closest: (sel) => (sel === 'a[href]' ? link : null) };
}

async function spaPage(url = 'https://app.example.com/feed') {
  const page = loadContent({ docScrollHeight: 3000 });
  page.window.location.href = url;
  await page.send({ type: 'PREPARE_PAGE', hideFixed: false });
  const click = (target, extra = {}) =>
    page.listeners.get('click')({ isTrusted: true, button: 0, target, ...extra });
  const ping = () => page.send({ type: 'PING' });
  return { page, click, ping };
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

test('SPA: in-page #anchor links, javascript: links, new-tab and modified clicks do not arm the check', async () => {
  const { page, click, ping } = await spaPage();
  click(fakeLink('#comments'));
  click(fakeLink('javascript:void 0'));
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

test('SPA: the navigation listeners are removed when the page is restored', async () => {
  const { page } = await spaPage();
  assert.equal(page.listeners.has('click'), true);
  assert.equal(page.listeners.has('popstate'), true);
  await page.send({ type: 'RESTORE_PAGE' });
  assert.equal(page.listeners.has('click'), false);
  assert.equal(page.listeners.has('popstate'), false);
});
