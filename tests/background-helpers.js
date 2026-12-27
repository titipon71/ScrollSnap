// Helper สำหรับโหลด background.js ใน vm พร้อม mock chrome API ที่บันทึกการเรียกไว้
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const backgroundSource = fs.readFileSync(path.resolve(__dirname, '..', 'background.js'), 'utf8');

/** chrome.storage.local จำลอง: onSave ถูกเรียกพร้อมข้อมูลการแคปทุกครั้งที่บันทึกให้หน้า Preview (key capture:<id>) */
function memoryStorage(onSave = () => {}, data = {}) {
  return {
    data,
    get: async (keys) => Object.fromEntries([].concat(keys).filter((k) => k in data).map((k) => [k, data[k]])),
    set: async (items) => {
      Object.assign(data, items);
      for (const [key, value] of Object.entries(items)) if (key.startsWith('capture:')) onSave(value, key);
    },
    remove: async (keys) => { for (const k of [].concat(keys)) delete data[k]; }
  };
}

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
    storage: { local: memoryStorage() },
    scripting: { executeScript: async () => {} },
    tabs: {
      query: (q, cb) => (cb ? cb([]) : Promise.resolve([])),
      create: async () => {},
      sendMessage(tabId, payload, cb) { log.sent.push(payload.type); cb({ ok: true }); },
      captureVisibleTab(_w, _o, cb) { log.captures += 1; cb('data:image/png;base64,AAAA'); },
      get: async () => ({ id: 1, active: true, url: 'https://example.com/' })
    },
    windows: { get: async () => ({ id: 1, state: 'normal', focused: true }) },
    extension: { isAllowedFileSchemeAccess: (cb) => cb(true) },
    ...overrides
  };
  // event ของ tabs/windows ที่ background ใช้ ต้องมีเสมอแม้ test จะแทนที่ tabs/windows ทั้งก้อน
  const events = (listeners.events = {});
  const ensureEvent = (ns, name) => {
    if (!chrome[ns]) chrome[ns] = {};
    if (!chrome[ns][name]) {
      chrome[ns][name] = { addListener(l) { events[`${ns}.${name}`] = l; } };
    }
  };
  ensureEvent('tabs', 'onActivated');
  ensureEvent('tabs', 'onRemoved');
  ensureEvent('windows', 'onFocusChanged');
  ensureEvent('runtime', 'onConnect');
  // chrome.storage.session (จำลอง) — ส่ง sessionStore เดิมเข้า loadBackground ครั้งใหม่เพื่อจำลอง service worker เริ่มใหม่
  const sessionStore = overrides.__sessionStore || {};
  delete chrome.__sessionStore;
  if (!chrome.storage) chrome.storage = {};
  if (!chrome.storage.session) {
    chrome.storage.session = {
      get: async (key) => (key in sessionStore ? { [key]: JSON.parse(JSON.stringify(sessionStore[key])) } : {}),
      set: async (obj) => { for (const [k, v] of Object.entries(obj)) sessionStore[k] = JSON.parse(JSON.stringify(v)); },
      remove: async (key) => { delete sessionStore[key]; }
    };
  }

  // setTimeout แบบไม่รอจริง เพื่อให้ test เร็วและไม่ค้าง timer
  const timers = [];
  const context = {
    chrome, console, Error, Promise, Date, Math, URL, Number, Set, String, RegExp,
    clearTimeout: () => {},
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }
  };
  vm.runInNewContext(backgroundSource, context);

  // จำลอง popup ที่เปิดอยู่ (port 'popup') คืนฟังก์ชันปิด popup
  const connectPopup = () => {
    let onDisconnect;
    events['runtime.onConnect']({ name: 'popup', onDisconnect: { addListener(l) { onDisconnect = l; } } });
    return () => onDisconnect && onDisconnect();
  };

  return {
    context, chrome, log, listeners, timers, sessionStore, connectPopup,
    call: (code) => vm.runInContext(code, context)
  };
}

/**
 * Harness สำหรับทดสอบ startFullPageCapture ทั้ง flow โดยจำลอง content script
 * script: { prepare, scrollTo(msg, state), restore } ปรับพฤติกรรมได้
 */
const NO_RESPONSE = Symbol('no-response');

function loadCaptureFlow({ info = {}, script = {}, tab = {}, chromeOverrides = {} } = {}) {
  const calls = { messages: [], saved: [], created: [], captures: 0 };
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
        if (res === NO_RESPONSE) return; // จำลองหน้าเว็บไม่ตอบ (เช่น แท็บถูกซ่อนจน rAF ไม่ทำงาน)
        harness.chrome.runtime.lastError = err ? { message: err.message } : undefined;
        cb(err ? undefined : res);
        harness.chrome.runtime.lastError = undefined;
      },
      captureVisibleTab(_w, _o, cb) { calls.captures += 1; cb(`data:image/png;base64,F${calls.captures}`); },
      get: async () => ({ id: 1, active: true, url: 'https://example.com/' })
    },
    storage: { local: memoryStorage((capture) => calls.saved.push(capture)) },
    ...chromeOverrides
  };
  harness = loadBackground(chrome);
  const vm = require('node:vm');
  // นาฬิกาจำลอง: sleep ไม่รอจริงแต่เดินเวลาไปตาม ms เพื่อทดสอบ timeout 60 วินาทีได้แม่นยำ
  harness.context.__sleeps = calls.sleeps = [];
  harness.context.__clock = { t: 1_000_000 };
  vm.runInContext(
    'sleep = (ms) => { __sleeps.push(ms); __clock.t += ms; return Promise.resolve(); };' +
      'now = () => __clock.t;',
    harness.context
  );
  harness.clock = harness.context.__clock;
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

module.exports = { loadBackground, loadCaptureFlow, memoryStorage, NO_RESPONSE };
