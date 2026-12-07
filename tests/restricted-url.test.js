const assert = require('node:assert/strict');
const test = require('node:test');
const { loadBackground } = require('./background-helpers');

const bg = loadBackground();
const restricted = (url) => bg.call(`isRestrictedUrl(${JSON.stringify(url)})`);

test('browser-internal and special schemes are restricted', () => {
  for (const url of [
    'chrome://extensions',
    'edge://settings',
    'brave://settings',
    'opera://flags',
    'vivaldi://settings',
    'about:blank',
    'view-source:https://example.com/',
    'devtools://devtools/bundled/inspector.html',
    'chrome-extension://abc/popup.html',
    'chrome-untrusted://terminal',
    'chrome-search://local-ntp/',
    'data:text/html,hi',
    '',
    undefined,
    'not a url'
  ]) {
    assert.equal(restricted(url), true, String(url));
  }
});

test('Web Store pages are restricted', () => {
  for (const url of [
    'https://chromewebstore.google.com/detail/foo/abc',
    'https://chrome.google.com/webstore/detail/foo/abc',
    'https://microsoftedge.microsoft.com/addons/detail/foo/abc'
  ]) {
    assert.equal(restricted(url), true, url);
  }
});

test('ordinary pages are allowed, including look-alike query strings', () => {
  for (const url of [
    'https://example.com/',
    'http://localhost:3000/app',
    'https://example.com/?q=chrome.google.com/webstore',
    'https://example.com/chromewebstore.google.com',
    'https://chrome.google.com/other',
    'file:///home/user/page.html'
  ]) {
    assert.equal(restricted(url), false, url);
  }
});

test('friendlyError translates known Chrome errors to Thai and passes unknown ones through', () => {
  const f = (m) => bg.call(`friendlyError(new Error(${JSON.stringify(m)}))`);
  assert.match(f('Cannot access contents of url "file:///a.html". Extension manifest must request permission'), /Allow access to file URLs/);
  assert.match(f('Cannot access contents of the page. Extension manifest must request permission to access the respective host.'), /ไม่มีสิทธิ์เข้าถึงหน้านี้/);
  assert.match(f('The extensions gallery cannot be scripted.'), /Web Store/);
  assert.match(f('Could not establish connection. Receiving end does not exist.'), /รีเฟรชหน้าเว็บ/);
  assert.match(f('No tab with id: 12.'), /ถูกปิด/);
  assert.match(f('something odd'), /เกิดข้อผิดพลาดที่ไม่คาดคิด/);
  assert.equal(f('ข้อความไทยของเราเอง'), 'ข้อความไทยของเราเอง');
  assert.match(f('A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received'), /ไม่ตอบสนอง/);
  assert.match(f('CONTENT_TIMEOUT: SCROLL_TO'), /ไม่ตอบสนอง/);
  assert.match(f('Tabs cannot be edited right now (user may be dragging a tab).'), /ลาก/);
  assert.match(f('Cannot access contents of url "chrome://newtab/".'), /หน้าระบบของเบราว์เซอร์/);
});

test('keyboard shortcut on a restricted tab reports the error via badge and tooltip', async () => {
  const harness = loadBackground({
    tabs: {
      query: async () => [{ id: 3, windowId: 1, url: 'brave://settings' }],
      create: async () => {},
      sendMessage() {},
      captureVisibleTab() {}
    }
  });

  await harness.listeners.command('start-capture');
  await new Promise((r) => setImmediate(r));

  assert.ok(harness.log.badgeText.includes('!'));
  assert.ok(harness.log.titles.some((t) => /ไม่สามารถแคปหน้าระบบ/.test(t)));
  // badge ค้างไว้ (ไม่มี timer ล้างอัตโนมัติ ~8 วิ แล้ว) จนกว่าผู้ใช้จะกลับมาที่แท็บ 3 หรือคลิกไอคอน
  assert.ok(!harness.timers.some((t) => t.ms === 8000));
  assert.equal(harness.sessionStore.pendingError.tabId, 3);
  assert.equal(harness.log.badgeText.at(-1), '!');
});
