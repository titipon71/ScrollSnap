const assert = require('node:assert/strict');
const test = require('node:test');
const { loadCaptureFlow } = require('./background-helpers');

const URL_A = 'https://example.com/';

/**
 * สร้าง tabs.get/windows.get ที่ตอบตาม script ของสถานะ ลำดับต่อการเรียก
 * states: [{ active, url, windowState }] ใช้ตัวสุดท้ายซ้ำเมื่อหมด
 */
function scriptedTabState(states) {
  let i = 0;
  let current = states[0];
  return {
    tabs: {
      get: async () => {
        current = states[Math.min(i, states.length - 1)];
        i += 1;
        if (current.closed) throw new Error('No tab with id: 1.');
        return { id: 1, windowId: 1, active: current.active, url: current.url ?? URL_A };
      }
    },
    windows: { get: async () => ({ id: 1, state: current.windowState || 'normal' }) },
    count: () => i
  };
}

function flowWith(states, extra = {}) {
  const s = scriptedTabState(states);
  const flow = loadCaptureFlow({ ...extra });
  // ใส่ mock tabs.get/windows.get ทับลงใน chrome ที่โหลดไว้แล้ว
  flow.chrome.tabs.get = s.tabs.get;
  flow.chrome.windows = s.windows;
  flow.statesCount = s.count;
  return flow;
}

test('pauses while the target tab is inactive and captures only after it is active again', async () => {
  const flow = flowWith([
    { active: false }, { active: false }, { active: true }, // ก่อนแคป: รอ 2 รอบ
    { active: true }                                          // หลังแคป: ยังอยู่
  ]);

  const result = await flow.run();

  assert.equal(result.ok, true);
  assert.equal(flow.calls.captures, 1);
  assert.ok(flow.log.badgeText.includes('⏸'));
  assert.ok(flow.log.titles.some((t) => /หยุดชั่วคราว/.test(t)));
  assert.equal(flow.calls.sleeps.filter((ms) => ms === 500).length, 2);
});

test('discards a frame when the user switches tabs during capture and re-captures', async () => {
  const flow = flowWith([
    { active: true },   // ก่อนแคป #1
    { active: false },  // หลังแคป #1 → ทิ้ง
    { active: true },   // ก่อนแคป #2
    { active: true }    // หลังแคป #2 → รับ
  ]);

  const result = await flow.run();

  assert.equal(result.ok, true);
  assert.equal(flow.calls.captures, 2);
  assert.equal(flow.calls.stored[0].latestCaptureData.frames.length, 1);
  // เฟรมที่เก็บต้องเป็นภาพจากการแคปครั้งที่ 2 ไม่ใช่ครั้งที่ 1
  assert.match(flow.calls.stored[0].latestCaptureData.frames[0].dataUrl, /F2$/);
});

test('treats a minimized window as not visible', async () => {
  const flow = flowWith([
    { active: true, windowState: 'minimized' },
    { active: true, windowState: 'normal' },
    { active: true, windowState: 'normal' }
  ]);

  const result = await flow.run();

  assert.equal(result.ok, true);
  assert.equal(flow.calls.captures, 1);
  assert.ok(flow.log.badgeText.includes('⏸'));
});

test('aborts after 60 seconds of the tab staying hidden, without capturing anything', async () => {
  const flow = flowWith([{ active: false }]);

  const result = await flow.run();

  assert.equal(result.ok, false);
  assert.match(result.error, /เกิน 60 วินาที/);
  assert.equal(flow.calls.captures, 0);
  assert.equal(flow.calls.created.length, 0);
  assert.equal(flow.call('currentSession.isCapturing'), false);
  // 60,000 / 500 = 120 รอบ
  assert.equal(flow.calls.sleeps.filter((ms) => ms === 500).length, 120);
  assert.ok(flow.log.badgeText.includes('!'));
});

test('aborts when the page URL changes (hash-only change is ignored)', async () => {
  const hashOnly = flowWith([{ active: true, url: `${URL_A}#section` }, { active: true, url: `${URL_A}#section` }]);
  assert.equal((await hashOnly.run()).ok, true);

  const navigated = flowWith([{ active: true, url: 'https://other.example/' }]);
  const result = await navigated.run();
  assert.equal(result.ok, false);
  assert.match(result.error, /หน้าเว็บเปลี่ยนไป/);
  assert.equal(navigated.calls.captures, 0);
});

test('closing the target tab reports a Thai error', async () => {
  const flow = flowWith([{ closed: true }]);
  const result = await flow.run();
  assert.equal(result.ok, false);
  assert.match(result.error, /แท็บที่กำลังแคปถูกปิด/);
});

test('user stop while paused ends the capture without hanging', async () => {
  const flow = flowWith([{ active: false }]);
  let polls = 0;
  const realGet = flow.chrome.tabs.get;
  flow.chrome.tabs.get = async (...a) => {
    polls += 1;
    if (polls === 3) flow.call('currentSession.stopRequested = true');
    return realGet(...a);
  };

  const result = await flow.run();

  assert.equal(flow.calls.captures, 0);
  assert.equal(result.ok, false); // ไม่มีเฟรมเลย → error "ไม่มีเฟรมภาพ"
  assert.ok(polls < 10);
});
