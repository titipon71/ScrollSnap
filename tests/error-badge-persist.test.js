// badge "!" + tooltip ต้องค้างไว้จนกว่าผู้ใช้จะกลับมาที่แท็บที่เกิดเหตุ (ไม่หายเองใน ~8 วิ)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { loadBackground, loadCaptureFlow } = require('./background-helpers');

// อ่านจาก manifest เพื่อให้เทสต์ล้มถ้า DEFAULT_ACTION_TITLE ใน background.js ไม่ตรงกับ default_title
const DEFAULT_TITLE = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '..', 'manifest.json'), 'utf8')
).action.default_title;

function setup({ tabs = {}, windows = {}, sessionStore } = {}) {
  const tabState = { 5: { id: 5, windowId: 1, active: false }, 6: { id: 6, windowId: 1, active: true }, ...tabs };
  const winState = { 1: { id: 1, state: 'normal', focused: true }, 2: { id: 2, state: 'normal', focused: false }, ...windows };
  const h = loadBackground({
    tabs: {
      query: async () => [],
      create: async () => {},
      sendMessage() {},
      captureVisibleTab() {},
      get: async (id) => {
        if (!tabState[id]) throw new Error(`No tab with id: ${id}.`);
        return tabState[id];
      }
    },
    windows: {
      get: async (id) => {
        if (!winState[id]) throw new Error(`No window with id: ${id}.`);
        return winState[id];
      }
    },
    __sessionStore: sessionStore
  });
  h.context.__clock = { t: 1_000_000 };
  h.call('now = () => __clock.t;');
  h.clock = h.context.__clock;
  h.tabState = tabState;
  h.winState = winState;
  h.badge = () => h.log.badgeText.at(-1);
  h.title = () => h.log.titles.at(-1);
  h.activate = async (tabId, windowId = 1) => h.listeners.events['tabs.onActivated']({ tabId, windowId });
  h.focus = async (windowId) => h.listeners.events['windows.onFocusChanged'](windowId);
  h.remove = async (tabId, windowId = 1) => h.listeners.events['tabs.onRemoved'](tabId, { windowId, isWindowClosing: false });
  h.showError = (msg, target) => {
    h.context.__msg = msg;
    h.context.__target = target;
    return h.call('showErrorFeedback(__msg, __target)');
  };
  return h;
}

test('error badge has no auto-clear timer and survives switching to other tabs', async () => {
  const h = setup();
  await h.showError('แท็บที่กำลังแคปไม่ได้แสดงอยู่เกิน 60 วินาที จึงหยุดแคป', { tabId: 5, windowId: 1, tabTitle: 'Docs' });
  assert.equal(h.badge(), '!');
  assert.match(h.title(), /60 วินาที/);
  assert.match(h.title(), /กลับไปที่แท็บ "Docs"/);
  assert.equal(h.timers.length, 0);

  h.clock.t += 120_000;
  await h.activate(6);
  await h.activate(7, 2);
  assert.equal(h.badge(), '!');
  assert.ok(h.sessionStore.pendingError);
});

test('activating the tab the capture was on clears the badge and tooltip', async () => {
  const h = setup();
  await h.showError('ข้อความ', { tabId: 5, windowId: 1 });
  h.clock.t += 5_000;
  await h.activate(5);
  assert.equal(h.badge(), '');
  assert.equal(h.title(), DEFAULT_TITLE);
  assert.equal(h.sessionStore.pendingError, undefined);
});

test('focusing the window where the capture tab is active clears the badge; other windows / WINDOW_ID_NONE do not', async () => {
  const h = setup();
  await h.showError('ข้อความ', { tabId: 5, windowId: 1 });
  h.clock.t += 5_000;
  h.tabState[5].active = true;
  await h.focus(-1);
  await h.focus(2);
  assert.equal(h.badge(), '!');
  await h.focus(1);
  assert.equal(h.badge(), '');
});

test('focusing the window while another tab is active there does not clear it', async () => {
  const h = setup();
  await h.showError('ข้อความ', { tabId: 5, windowId: 1 });
  h.clock.t += 5_000;
  await h.focus(1); // tab 5 ไม่ active
  assert.equal(h.badge(), '!');
});

test('closed tab: Chrome\'s automatic activation right after the close is ignored, the next activation in that window clears', async () => {
  const h = setup();
  await h.showError('แท็บที่กำลังแคปถูกปิด', { tabId: 5, windowId: 1, tabClosed: true, tabTitle: 'Gone' });
  assert.doesNotMatch(h.title(), /Gone/);
  h.clock.t += 200;
  await h.activate(6); // เบราว์เซอร์ activate แท็บข้างเคียงเอง
  assert.equal(h.badge(), '!');

  h.clock.t += 60_000;
  await h.activate(9, 2); // หน้าต่างอื่น ขณะหน้าต่างเดิมยังเปิดอยู่
  assert.equal(h.badge(), '!');
  await h.activate(6, 1);
  assert.equal(h.badge(), '');
});

test('closed tab whose window is gone too: any tab or window clears it', async () => {
  const h = setup();
  await h.showError('แท็บที่กำลังแคปถูกปิด', { tabId: 5, windowId: 3, tabClosed: true });
  h.clock.t += 5_000;
  await h.focus(2);
  assert.equal(h.badge(), '');
});

test('a pending tab closed later by the user switches to the "any tab in that window" rule', async () => {
  const h = setup();
  await h.showError('ข้อความ', { tabId: 5, windowId: 1 });
  h.clock.t += 5_000;
  await h.activate(6);
  assert.equal(h.badge(), '!');
  delete h.tabState[5];
  await h.remove(5, 1);
  assert.equal(h.sessionStore.pendingError.tabClosed, true);
  await h.activate(6);
  assert.equal(h.badge(), '');
});

test('opening the popup (GET_STATUS) returns the pending error once and clears the badge', async () => {
  const h = setup();
  await h.showError('ข้อความที่ยังไม่เห็น', { tabId: 5, windowId: 1 });
  const status = await new Promise((resolve) => h.listeners.message({ type: 'GET_STATUS' }, {}, resolve));
  assert.equal(status.lastError, 'ข้อความที่ยังไม่เห็น');
  await new Promise((r) => setImmediate(r));
  assert.equal(h.badge(), '');
  const again = await new Promise((resolve) => h.listeners.message({ type: 'GET_STATUS' }, {}, resolve));
  assert.equal(again.lastError, null);
});

test('state survives a service worker restart via chrome.storage.session', async () => {
  const sessionStore = {};
  const first = setup({ sessionStore });
  await first.showError('ข้อความ', { tabId: 5, windowId: 1 });

  const second = setup({ sessionStore }); // service worker ใหม่ ไม่มีค่าใน memory
  second.clock.t += 5_000;
  await second.activate(6);
  assert.equal(second.log.badgeText.length, 0); // แท็บอื่น: ไม่แตะ badge
  await second.activate(5);
  assert.equal(second.badge(), '');
  assert.equal(sessionStore.pendingError, undefined);
});

test('no pending error: tab events never touch the badge (does not wipe other state)', async () => {
  const h = setup();
  await h.activate(5);
  await h.focus(1);
  assert.equal(h.log.badgeText.length, 0);
});

test('starting a new capture clears a pending error', async () => {
  const flow = loadCaptureFlow({ info: { stepHeight: 800, totalHeight: 800 } });
  flow.context.__msg = 'เก่า';
  await vm.runInContext('showErrorFeedback(__msg, { tabId: 9, windowId: 1 })', flow.context);
  assert.ok(flow.sessionStore.pendingError);
  const result = await flow.run();
  assert.equal(result.ok, true);
  assert.equal(flow.sessionStore.pendingError, undefined);
  assert.ok(flow.log.titles.includes(DEFAULT_TITLE));
});

test('a mid-capture error (B2 timeout) is stored against the capture tab and window', async () => {
  const flow = loadCaptureFlow({
    info: { stepHeight: 800, totalHeight: 4000 },
    tab: { title: 'Long page' }
  });
  flow.chrome.tabs.get = async () => ({ id: 1, windowId: 1, active: false, url: 'https://example.com/' });
  const result = await flow.run();
  assert.equal(result.ok, false);
  assert.match(result.error, /60 วินาที/);
  const p = flow.sessionStore.pendingError;
  assert.equal(p.tabId, 1);
  assert.equal(p.windowId, 1);
  assert.equal(p.tabClosed, false);
  assert.match(flow.log.titles.at(-1), /Long page/);
  assert.equal(flow.log.badgeText.at(-1), '!');
});

test('closing the capture tab stores a tabClosed error', async () => {
  // ปิดแท็บก่อนได้เฟรมแรก → ไม่มีอะไรให้เปิด Preview จึงยังแจ้ง error ผ่าน badge
  // (ถ้าปิดหลังได้เฟรมแล้ว จะเปิด Preview แบบบางส่วนแทน — ดู tab-closed.test.js)
  const flow = loadCaptureFlow({ info: { stepHeight: 800, totalHeight: 4000 } });
  flow.chrome.tabs.get = async () => {
    throw new Error('No tab with id: 1.');
  };
  const result = await flow.run();
  assert.equal(result.ok, false);
  assert.equal(result.error, 'แท็บที่กำลังแคปถูกปิด');
  assert.equal(flow.sessionStore.pendingError.tabClosed, true);
  assert.equal(flow.calls.created.length, 0);
});

test('popup-started capture: a startup error is shown in the popup, not as a lingering badge', async () => {
  const flow = loadCaptureFlow({ script: { PREPARE_PAGE: () => ({ ok: false, error: 'เตรียมหน้าไม่ได้' }) } });
  flow.connectPopup(); // popup ยังเปิดอยู่ตลอดช่วงเริ่ม
  flow.context.__tab = flow.tab;
  const responses = [];
  flow.context.__cb = (r) => responses.push(r);
  const result = await vm.runInContext('startFullPageCapture(__tab, {}, __cb, { popup: true })', flow.context);
  assert.equal(result.ok, false);
  assert.equal(responses[0].error, 'เตรียมหน้าไม่ได้');
  assert.equal(flow.sessionStore.pendingError, undefined);
  assert.notEqual(flow.log.badgeText.at(-1), '!');
});

test('popup-started capture: if the popup closed during startup, the startup error falls back to the badge', async () => {
  const flow = loadCaptureFlow({ script: { PREPARE_PAGE: () => ({ ok: false, error: 'เตรียมหน้าไม่ได้' }) } });
  const closePopup = flow.connectPopup();
  closePopup(); // ผู้ใช้คลิกหน้าเว็บระหว่าง "กำลังเริ่ม…" จน popup ปิด
  flow.context.__tab = flow.tab;
  const result = await vm.runInContext('startFullPageCapture(__tab, {}, () => {}, { popup: true })', flow.context);
  assert.equal(result.ok, false);
  assert.equal(flow.sessionStore.pendingError.message, 'เตรียมหน้าไม่ได้');
  assert.equal(flow.log.badgeText.at(-1), '!');
});

test('popup-started capture with no popup port at all (popup never connected) also uses the badge', async () => {
  const flow = loadCaptureFlow({ script: { PREPARE_PAGE: () => ({ ok: false, error: 'เตรียมหน้าไม่ได้' }) } });
  flow.context.__tab = flow.tab;
  await vm.runInContext('startFullPageCapture(__tab, {}, () => {}, { popup: true })', flow.context);
  assert.equal(flow.log.badgeText.at(-1), '!');
});

test('popup shows a pending error from GET_STATUS when opened', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '..', 'popup', 'popup.js'), 'utf8');
  const els = new Map();
  const el = (id) => {
    if (!els.has(id)) {
      const classes = new Set(['hidden']);
      els.set(id, {
        id, textContent: '', value: '', checked: true, style: {}, disabled: false,
        classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
        addEventListener() {}
      });
    }
    return els.get(id);
  };
  let onLoad;
  const sent = [];
  const chrome = {
    storage: { local: { get: async () => ({}), set() {} } },
    runtime: {
      lastError: undefined,
      sendMessage(msg, cb) {
        sent.push(msg.type);
        if (msg.type === 'GET_STATUS') cb({ isCapturing: false, lastError: 'แท็บที่กำลังแคปถูกปิด' });
      },
      onMessage: { addListener() {} }
    }
  };
  vm.runInNewContext(src, {
    chrome, console,
    document: { getElementById: el, addEventListener: (_e, fn) => { onLoad = fn; } },
    window: { close() {} }
  });
  return onLoad().then(() => {
    assert.equal(el('errorBox').textContent, 'แท็บที่กำลังแคปถูกปิด');
    assert.equal(el('errorBox').classList.contains('hidden'), false);
    assert.deepEqual(sent, ['GET_STATUS']);
  });
});

test('returning to the tab while the failed capture is still restoring the page also clears the badge', async () => {
  const h = setup();
  await h.showError('ข้อความ', { tabId: 5, windowId: 1 });
  h.call('currentSession = { isCapturing: true, errorShown: true, tabId: 5, windowId: 1 }');
  h.clock.t += 5_000;
  await h.activate(5);
  assert.equal(h.badge(), '');
  // แต่ระหว่างแคปจริง (ยังไม่มี error) event ไม่ไปล้างอะไร
  await h.showError('ข้อความ', { tabId: 5, windowId: 1 });
  h.call('currentSession = { isCapturing: true, errorShown: false, tabId: 6, windowId: 1, progress: 10 }');
  h.clock.t += 5_000;
  await h.activate(5);
  assert.ok(h.sessionStore.pendingError);
});
