const assert = require('node:assert/strict');
const test = require('node:test');
const { loadCaptureFlow } = require('./background-helpers');

const CHANNEL_CLOSED =
  'A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received';

function multiFrameFlow(onScroll) {
  return loadCaptureFlow({
    info: { stepHeight: 800, totalHeight: 4000 },
    script: { SCROLL_TO: onScroll }
  });
}

test('B6: closing the tab during SCROLL_TO shows the Thai "tab closed" message, not the raw channel error', async () => {
  let closed = false;
  const flow = multiFrameFlow(() => {
    closed = true;
    throw new Error(CHANNEL_CLOSED);
  });
  flow.chrome.tabs.get = async () => {
    if (closed) throw new Error('No tab with id: 1.');
    return { id: 1, windowId: 1, active: true, url: 'https://example.com/' };
  };

  const result = await flow.run();

  // ได้เฟรมแรกแล้วก่อนแท็บถูกปิด → เปิด Preview ด้วยส่วนที่แคปได้ พร้อมสาเหตุเป็นภาษาไทย
  assert.equal(result.ok, true);
  assert.equal(result.partial, true);
  assert.equal(result.error, 'แท็บที่กำลังแคปถูกปิด');
  assert.equal(flow.calls.created.length, 1);
  const saved = flow.calls.stored[0].latestCaptureData;
  assert.equal(saved.frames.length, 1);
  assert.match(saved.truncatedReason, /^แท็บที่กำลังแคปถูกปิด — บันทึกเท่าที่แคปได้ \(1 เฟรม\)$/);
  assert.ok(!flow.log.titles.some((t) => t.includes('listener indicated')));
  assert.notEqual(flow.log.badgeText.at(-1), '!');
});

test('B6: tabs.onRemoved marks the session so any later error maps to "tab closed"', async () => {
  const flow = multiFrameFlow(() => {
    flow.listeners.events['tabs.onRemoved'](1);
    throw new Error(CHANNEL_CLOSED);
  });
  // tabs.get ยังตอบได้ (จำลอง race) แต่ onRemoved มาก่อน
  const result = await flow.run();

  assert.equal(result.partial, true);
  assert.equal(result.error, 'แท็บที่กำลังแคปถูกปิด');
});

test('channel-closed error while the tab still exists maps to a Thai "page not responding" message', async () => {
  const flow = multiFrameFlow(() => {
    throw new Error(CHANNEL_CLOSED);
  });

  const result = await flow.run();

  assert.equal(result.partial, true);
  assert.match(result.error, /ไม่ตอบสนอง/);
  assert.doesNotMatch(result.error, /listener/);
  assert.match(flow.calls.stored[0].latestCaptureData.truncatedReason, /ไม่ตอบสนอง/);
});

test('unknown English errors never reach the user', async () => {
  const flow = loadCaptureFlow({
    script: {
      PREPARE_PAGE() {
        throw new Error('Some brand new Chrome error text');
      }
    }
  });
  flow.context.console = { warn() {}, error() {}, log() {} };

  const result = await flow.run();

  assert.equal(result.ok, false);
  assert.match(result.error, /เกิดข้อผิดพลาดที่ไม่คาดคิด/);
});
