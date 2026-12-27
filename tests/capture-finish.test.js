const assert = require('node:assert/strict');
const test = require('node:test');
const { loadCaptureFlow } = require('./background-helpers');

const DEFAULT_TITLE = 'ScrollSnap - แคปหน้าจอยาว';
const PAGE_CHANGED = 'หน้าเว็บเปลี่ยนไประหว่างแคป จึงหยุดแคป';

/** เปิดแท็บ Preview แล้ว Chrome ส่ง onActivated ของแท็บใหม่ทันที (ก่อนการแคปปิดงานเสร็จ) */
function activatePreviewOnCreate(flow) {
  const create = flow.chrome.tabs.create;
  flow.chrome.tabs.create = async (o) => {
    await create(o);
    await flow.listeners.events['tabs.onActivated']({ tabId: 99, windowId: 1 });
  };
}

test('A10: opening the Preview tab after a finished capture does not show the pause badge', async () => {
  const flow = loadCaptureFlow();
  activatePreviewOnCreate(flow);

  const result = await flow.run();

  assert.equal(result.ok, true);
  assert.ok(!flow.log.badgeText.includes('⏸'));
  assert.equal(flow.log.badgeText.at(-1), '100%');
  assert.ok(!flow.log.titles.some((t) => t.includes('หยุดชั่วคราว')));
});

test('A10: a partial Preview does not show the pause badge either', async () => {
  const flow = loadCaptureFlow({
    info: { totalHeight: 4000 },
    script: { SCROLL_TO() { throw new Error('boom'); } }
  });
  flow.context.console = { warn() {}, error() {}, log() {} };
  activatePreviewOnCreate(flow);

  const result = await flow.run();

  assert.equal(result.partial, true);
  assert.ok(!flow.log.badgeText.includes('⏸'));
  assert.equal(flow.log.titles.at(-1), DEFAULT_TITLE);
});

test('A10: stopping while paused on another tab clears the pause tooltip', async () => {
  let visible = true;
  const flow = loadCaptureFlow({
    info: { totalHeight: 4000 },
    script: {
      SCROLL_TO(_msg, _state, info) {
        visible = false;
        return { ok: true, metrics: { ...info, scrollTop: 800 } };
      }
    }
  });
  let polls = 0;
  flow.chrome.tabs.get = async () => {
    if (!visible && ++polls > 2) flow.call('currentSession.stopRequested = true');
    return { id: 1, windowId: 1, active: visible, url: 'https://example.com/' };
  };

  const result = await flow.run();

  assert.equal(result.ok, true);
  assert.ok(flow.log.badgeText.includes('⏸'));
  assert.equal(flow.log.titles.at(-1), DEFAULT_TITLE);
});

for (const [name, scrollError, pingError] of [
  [
    'page moved into the back/forward cache',
    'The page keeping the extension port is moved into back/forward cache, so the message channel is closed.',
    'Could not establish connection. Receiving end does not exist.'
  ],
  [
    'page replaced without the back/forward cache',
    'A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received',
    'Could not establish connection. Receiving end does not exist.'
  ],
  [
    'page already replaced when the scroll command is sent',
    'Could not establish connection. Receiving end does not exist.',
    'Could not establish connection. Receiving end does not exist.'
  ]
]) {
  test(`B5: ${name} during SCROLL_TO is reported as "page changed"`, async () => {
    let navigated = false;
    const flow = loadCaptureFlow({
      info: { totalHeight: 4000 },
      script: {
        SCROLL_TO() {
          navigated = true;
          throw new Error(scrollError);
        },
        PING() {
          if (navigated) throw new Error(pingError);
          return { ok: true };
        }
      }
    });
    flow.context.console = { warn() {}, error() {}, log() {} };

    const result = await flow.run();

    assert.equal(result.partial, true);
    assert.equal(result.error, PAGE_CHANGED);
  });
}
