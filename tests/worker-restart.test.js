// F1/M1: service worker หยุดกลางแคป แล้วตัวใหม่เริ่มทำงานโดยไม่มีอะไรในหน่วยความจำ
const assert = require('node:assert/strict');
const test = require('node:test');
const { loadBackground, loadCaptureFlow } = require('./background-helpers');

const INTERRUPTED = /ส่วนขยายหยุดทำงาน/;
const leftover = () => ({ activeCapture: { tabId: 1, windowId: 1, tabTitle: 'หน้ายาว' } });
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const getStatus = (h) => new Promise((resolve) => h.listeners.message({ type: 'GET_STATUS' }, {}, resolve));

test('a new worker reports a capture the previous worker never finished', async () => {
  const sessionStore = leftover();
  const h = loadBackground({ __sessionStore: sessionStore });
  await settle();

  assert.equal(h.log.badgeText.at(-1), '!');
  assert.match(h.log.titles.at(-1), INTERRUPTED);
  assert.match(h.log.titles.at(-1), /กลับไปที่แท็บ "หน้ายาว"/);
  assert.equal(sessionStore.activeCapture, undefined);
  assert.equal(sessionStore.pendingError.tabId, 1);
});

test('a worker that starts normally shows nothing', async () => {
  const h = loadBackground();
  await settle();
  assert.deepEqual(h.log.badgeText, []);
});

test('a worker woken by the popup gives it the interrupted message, then clears the badge', async () => {
  const h = loadBackground({ __sessionStore: leftover() });

  const status = await getStatus(h); // มาถึงก่อนการกู้เสร็จ

  assert.equal(status.isCapturing, false);
  assert.match(status.lastError, INTERRUPTED);
  await settle();
  assert.equal(h.log.badgeText.at(-1), '');
  assert.equal((await getStatus(h)).lastError, null);
});

test('a capture records itself while running and leaves nothing behind when it ends', async () => {
  const outcomes = {
    finished: {},
    failed: { script: { PREPARE_PAGE() { throw new Error('boom'); } } },
    partial: { info: { totalHeight: 4000 }, script: { SCROLL_TO() { throw new Error('boom'); } } },
    stopped: { script: { PREPARE_PAGE(_m, _s, info) { stop(); return { ok: true, info }; } } }
  };
  let stop;
  for (const [name, options] of Object.entries(outcomes)) {
    const flow = loadCaptureFlow(options);
    flow.context.console = { warn() {}, error() {}, log() {} };
    stop = () => flow.call('currentSession.stopRequested = true');
    let during;
    flow.chrome.scripting.executeScript = async () => { during = flow.sessionStore.activeCapture; };

    await flow.run();

    assert.equal(during?.tabId, 1, name);
    assert.equal(flow.sessionStore.activeCapture, undefined, name);
  }
});

test('starting a new capture right after the restart is not disturbed by the recovery', async () => {
  const flow = loadCaptureFlow({ chromeOverrides: { __sessionStore: leftover() } });

  const result = await flow.run();

  assert.equal(result.ok, true);
  assert.equal(flow.log.badgeText.at(-1), '100%');
  assert.equal(flow.sessionStore.pendingError, undefined);
  assert.equal(flow.sessionStore.activeCapture, undefined);
});
