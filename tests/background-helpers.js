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

module.exports = { loadBackground };
