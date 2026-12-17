const assert = require('node:assert/strict');
const test = require('node:test');
const { loadBackground } = require('./background-helpers');

function harness({ fileAccess, tab, queryThrows = false, promiseApi = false }) {
  const calls = { executeScript: 0 };
  const h = loadBackground({
    extension: {
      isAllowedFileSchemeAccess: promiseApi
        ? () => Promise.resolve(fileAccess)
        : (cb) => cb(fileAccess)
    },
    scripting: { executeScript: async () => { calls.executeScript += 1; } },
    tabs: {
      query: (q, cb) => {
        if (queryThrows) throw new Error('boom: query failed');
        return cb ? cb([tab]) : Promise.resolve([tab]);
      },
      create: async () => {},
      sendMessage() {},
      captureVisibleTab() {},
      get: async () => tab
    }
  });
  h.calls = calls;
  h.start = () =>
    new Promise((resolve) => h.listeners.message({ type: 'START_CAPTURE', options: {} }, {}, resolve));
  return h;
}

const settle = () => new Promise((r) => setImmediate(r));

test('C6 popup: file:// page with file access off asks to enable "Allow access to file URLs"', async () => {
  const h = harness({ fileAccess: false, tab: { id: 1, windowId: 1, url: 'file:///home/u/page.html' } });
  const res = await h.start();
  assert.equal(res.ok, false);
  assert.match(res.error, /Allow access to file URLs/);
  assert.doesNotMatch(res.error, /หน้าระบบของเบราว์เซอร์ \(chrome:\/\/, brave/);
  assert.equal(h.calls.executeScript, 0);
});

test('C6 popup: hidden URL (Chrome hides file:// URLs without file access) also points to the file access setting', async () => {
  const h = harness({ fileAccess: false, tab: { id: 1, windowId: 1 } });
  const res = await h.start();
  assert.equal(res.ok, false);
  assert.match(res.error, /Allow access to file URLs/);
});

test('C6: works with the Promise form of isAllowedFileSchemeAccess', async () => {
  const h = harness({ fileAccess: false, promiseApi: true, tab: { id: 1, windowId: 1, url: 'file:///a.html' } });
  const res = await h.start();
  assert.match(res.error, /Allow access to file URLs/);
});

test('C6: file:// with file access on is allowed to start', async () => {
  const h = harness({ fileAccess: true, tab: { id: 1, windowId: 1, url: 'file:///a.html' } });
  h.listeners.message({ type: 'START_CAPTURE', options: {} }, {}, () => {});
  for (let i = 0; i < 20 && h.calls.executeScript === 0; i++) await settle();
  assert.equal(h.calls.executeScript, 1);
});

test('C6 shortcut: file access off gives badge ! and the file-access tooltip', async () => {
  const h = harness({ fileAccess: false, tab: { id: 1, windowId: 1, url: 'file:///a.html' } });
  await h.listeners.command('start-capture');
  await settle();
  assert.ok(h.log.badgeText.includes('!'));
  assert.ok(h.log.titles.some((t) => /Allow access to file URLs/.test(t)));
});

test('shortcut: an exception before startup still gives feedback (badge ! + Thai tooltip)', async () => {
  const h = harness({ fileAccess: true, tab: null, queryThrows: true });
  h.context.console = { warn() {}, error() {}, log() {} };
  await h.listeners.command('start-capture');
  await settle();
  assert.ok(h.log.badgeText.includes('!'));
  assert.ok(h.log.titles.some((t) => /เกิดข้อผิดพลาดที่ไม่คาดคิด/.test(t)));
});

test('shortcut: no active tab gives feedback', async () => {
  const h = harness({ fileAccess: true, tab: undefined });
  h.chrome.tabs.query = async () => [];
  await h.listeners.command('start-capture');
  await settle();
  assert.ok(h.log.titles.some((t) => /ไม่พบแท็บ/.test(t)));
});

test('chrome:// with known URL still shows the restricted-page message even when file access is off', async () => {
  const h = harness({ fileAccess: false, tab: { id: 1, windowId: 1, url: 'chrome://extensions' } });
  const res = await h.start();
  assert.match(res.error, /หน้าระบบของเบราว์เซอร์/);
  assert.doesNotMatch(res.error, /Allow access to file URLs/);
});

test('shortcut: a startup error after injection is reported exactly once (no duplicate pendingError writes)', async () => {
  const { loadCaptureFlow } = require('./background-helpers');
  const flow = loadCaptureFlow({ script: { PREPARE_PAGE: () => ({ ok: false, error: 'เตรียมหน้าไม่ได้' }) } });
  flow.chrome.tabs.query = async () => [{ id: 1, windowId: 1, url: 'https://example.com/', title: 'T' }];
  let writes = 0;
  const realSet = flow.chrome.storage.session.set;
  flow.chrome.storage.session.set = async (obj) => {
    if ('pendingError' in obj) writes += 1;
    return realSet(obj);
  };
  await flow.listeners.command('start-capture');
  assert.equal(writes, 1);
  assert.equal(flow.sessionStore.pendingError.message, 'เตรียมหน้าไม่ได้');
  assert.equal(flow.log.badgeText.at(-1), '!');
});

test('shortcut: a restricted page is reported exactly once via the badge', async () => {
  const { loadCaptureFlow } = require('./background-helpers');
  const flow = loadCaptureFlow();
  flow.chrome.tabs.query = async () => [{ id: 1, windowId: 1, url: 'chrome://settings/', title: 'Settings' }];
  let writes = 0;
  const realSet = flow.chrome.storage.session.set;
  flow.chrome.storage.session.set = async (obj) => {
    if ('pendingError' in obj) writes += 1;
    return realSet(obj);
  };
  await flow.listeners.command('start-capture');
  assert.equal(writes, 1);
  assert.match(flow.sessionStore.pendingError.message, /ไม่สามารถแคปหน้าระบบ/);
  assert.equal(flow.sessionStore.pendingError.tabId, 1);
});
