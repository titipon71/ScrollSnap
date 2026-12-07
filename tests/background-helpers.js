// Helper สำหรับโหลด background.js ใน vm พร้อม mock chrome API ที่บันทึกการเรียกไว้
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const backgroundSource = fs.readFileSync(path.resolve(__dirname, '..', 'background.js'), 'utf8');

function loadBackground(overrides = {}) {
  const log = { badgeText: [], titles: [], sent: [], captures: 0 };
  const listeners = {};

  const chrome = {
    runtime: {
      lastError: undefined,
      onMessage: { addListener(l) { listeners.message = l; } },
      sendMessage() { return Promise.resolve(); },
      getURL: (p) => `chrome-extension://test/${p}`
    },
    action: {
      setBadgeBackgroundColor: async () => {},
      setBadgeText: async ({ text }) => { log.badgeText.push(text); },
      setTitle: async ({ title }) => { log.titles.push(title); }
    },
    commands: { onCommand: { addListener(l) { listeners.command = l; } } },
    storage: { local: { get: async () => ({}), set: async () => {} } },
    scripting: { executeScript: async () => {} },
    tabs: {
      query: (q, cb) => (cb ? cb([]) : Promise.resolve([])),
      create: async () => {},
      sendMessage(tabId, payload, cb) { log.sent.push(payload.type); cb({ ok: true }); },
      captureVisibleTab(_w, _o, cb) { log.captures += 1; cb('data:image/png;base64,AAAA'); },
      get: async () => ({ id: 1, active: true, url: 'https://example.com/' })
    },
    windows: { get: async () => ({ id: 1, state: 'normal' }) },
    ...overrides
  };

  // setTimeout แบบไม่รอจริง เพื่อให้ test เร็วและไม่ค้าง timer
  const timers = [];
  const context = {
    chrome, console, Error, Promise, Date, Math, URL, Number, Set, String, RegExp,
    clearTimeout: () => {},
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }
  };
  vm.runInNewContext(backgroundSource, context);

  return {
    context, chrome, log, listeners, timers,
    call: (code) => vm.runInContext(code, context)
  };
}

/**
 * Harness สำหรับทดสอบ startFullPageCapture ทั้ง flow โดยจำลอง content script
 * script: { prepare, scrollTo(msg, state), restore } ปรับพฤติกรรมได้
 */
function loadCaptureFlow({ info = {}, script = {}, tab = {}, chromeOverrides = {} } = {}) {
  const calls = { messages: [], stored: [], created: [], captures: 0 };
  const state = { scrollTop: 0 };
  const baseInfo = {
    targetType: 'window', rawScrollTop: 0, scrollTop: 0, collapseOffset: 0,
    totalHeight: 800, stepHeight: 800, viewportWidth: 1000, viewportHeight: 800, dpr: 1,
    cropRect: { x: 0, y: 0, width: 1000, height: 800 },
    pageTitle: 'T', pageUrl: 'https://example.com/', ...info
  };
  let harness;
  const chrome = {
    tabs: {
      query: async () => [],
      create: async (o) => { calls.created.push(o.url); },
      sendMessage(_id, payload, cb) {
        calls.messages.push(payload.type);
        const fn = script[payload.type];
        let res = { ok: true };
        let err;
        if (payload.type === 'PREPARE_PAGE') res = { ok: true, info: baseInfo };
        if (fn) {
          try { res = fn(payload, state, baseInfo); } catch (e) { err = e; }
        }
        harness.chrome.runtime.lastError = err ? { message: err.message } : undefined;
        cb(err ? undefined : res);
        harness.chrome.runtime.lastError = undefined;
      },
      captureVisibleTab(_w, _o, cb) { calls.captures += 1; cb(`data:image/png;base64,F${calls.captures}`); },
      get: async () => ({ id: 1, active: true, url: 'https://example.com/' })
    },
    storage: { local: { get: async () => ({}), set: async (o) => { calls.stored.push(o); } } },
    ...chromeOverrides
  };
  harness = loadBackground(chrome);
  const vm = require('node:vm');
  harness.context.__sleeps = calls.sleeps = [];
  vm.runInContext('sleep = (ms) => { __sleeps.push(ms); return Promise.resolve(); }', harness.context);
  harness.calls = calls;
  harness.state = state;
  harness.tab = { id: 1, windowId: 1, url: 'https://example.com/', ...tab };
  harness.run = (options = {}) => {
    harness.context.__tab = harness.tab;
    harness.context.__options = options;
    return vm.runInContext('startFullPageCapture(__tab, __options, () => {})', harness.context);
  };
  return harness;
}

module.exports = { loadBackground, loadCaptureFlow };
