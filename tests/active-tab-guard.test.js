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
  assert.equal(flow.calls.saved[0].frames.length, 1);
  // เฟรมที่เก็บต้องเป็นภาพจากการแคปครั้งที่ 2 ไม่ใช่ครั้งที่ 1
  assert.match(flow.calls.saved[0].frames[0].dataUrl, /F2$/);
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
  // ผู้ใช้สั่งหยุดเองก่อนได้เฟรมแรก → จบเงียบๆ ไม่ใช่ error (ไม่มี badge "!" ค้าง ไม่เปิด Preview)
  assert.equal(result.ok, false);
  assert.equal(result.stopped, true);
  assert.equal(flow.log.badgeText.at(-1), '');
  assert.ok(!flow.log.badgeText.includes('!'));
  assert.equal(flow.sessionStore.pendingError, undefined);
  assert.doesNotMatch(flow.log.titles.at(-1), /หยุดชั่วคราว/);
  assert.equal(flow.calls.created.length, 0);
  assert.ok(polls < 10);
});

test('zero frames without a user stop is still reported as an error', async () => {
  // captureVisibleTab ล้มเหลวขณะแท็บยังแสดงอยู่ (ผู้ใช้ไม่ได้สั่งหยุด) → ยังต้องแจ้ง error ผ่าน badge "!"
  const flow = flowWith([{ active: true }]);
  flow.chrome.tabs.captureVisibleTab = (_w, _o, cb) => cb(undefined);
  const result = await flow.run();
  assert.equal(result.ok, false);
  assert.equal(result.stopped, undefined);
  assert.equal(flow.log.badgeText.at(-1), '!');
});

/* ---------- B2 regressions (manual test: abort ไม่สม่ำเสมอ) ---------- */
const { NO_RESPONSE } = require('./background-helpers');

test('B2: captureVisibleTab failing because the user just switched to a new tab pauses instead of aborting', async () => {
  const flow = flowWith([
    { active: true },  // ก่อนแคป #1
    { active: false }, // หลังแคปล้มเหลว: แท็บไม่ active แล้ว
    { active: false },
    { active: true },  // ก่อนแคป #2
    { active: true }   // หลังแคป #2
  ]);
  let call = 0;
  flow.chrome.tabs.captureVisibleTab = (_w, _o, cb) => {
    call += 1;
    flow.calls.captures += 1;
    if (call === 1) {
      flow.chrome.runtime.lastError = { message: 'Cannot access contents of url "chrome://newtab/".' };
      cb(undefined);
      flow.chrome.runtime.lastError = undefined;
      return;
    }
    cb('data:image/png;base64,OK');
  };

  const result = await flow.run();

  assert.equal(result.ok, true);
  assert.ok(flow.log.badgeText.includes('⏸'));
  assert.equal(flow.calls.saved[0].frames[0].dataUrl, 'data:image/png;base64,OK');
});

test('B2: aborts exactly 60 seconds after the tab first became inactive, not earlier', async () => {
  const flow = flowWith([{ active: false }]);
  const start = flow.clock.t;
  let abortedAt = null;

  const result = await flow.run();
  abortedAt = flow.clock.t;

  assert.equal(result.ok, false);
  assert.match(result.error, /เกิน 60 วินาที/);
  const pausedAt = flow.call('currentSession.inactiveSince');
  assert.equal(pausedAt - start, 350); // เริ่มนับหลัง sleep(350) ก่อนเฟรมแรก
  assert.equal(abortedAt - pausedAt, 60000);
});

test('B2: an inactive period of 59.5s then returning does not abort', async () => {
  // 119 รอบ × 500ms = 59.5s ไม่ active แล้วกลับมา
  const states = Array.from({ length: 120 }, () => ({ active: false }));
  states.push({ active: true }, { active: true }, { active: true });
  const flow = flowWith(states);

  const result = await flow.run();

  assert.equal(result.ok, true);
  assert.equal(flow.calls.captures, 1);
});

test('B2: timer starts at the onActivated event, so time spent mid-frame counts toward 60s', async () => {
  const flow = flowWith([{ active: false }]);
  // จำลองผู้ใช้สลับแท็บระหว่างที่ background กำลังทำงานอื่น 30 วินาทีก่อนถึง guard
  flow.chrome.tabs.get = (() => {
    const orig = flow.chrome.tabs.get;
    let first = true;
    return async (...a) => {
      if (first) {
        first = false;
        flow.listeners.events['tabs.onActivated']({ tabId: 99, windowId: 1 });
        await Promise.resolve();
        flow.clock.t += 30000;
      }
      return orig(...a);
    };
  })();
  const startClock = flow.clock.t;

  const result = await flow.run();

  assert.equal(result.ok, false);
  assert.match(result.error, /เกิน 60 วินาที/);
  // นับจากเวลาที่ event onActivated เกิด (ก่อนเดินเวลา 30 วินาที) ไม่ใช่ตอนที่ guard ตรวจพบ
  const pausedAt = flow.call('currentSession.inactiveSince');
  assert.equal(pausedAt - startClock, 350);
  assert.equal(flow.clock.t - pausedAt, 60000);
});

test('B2: onActivated / onFocusChanged show ⏸ immediately while capturing', async () => {
  const flow = flowWith([{ active: true }]);
  flow.call('currentSession.isCapturing = true; currentSession.tabId = 1; currentSession.windowId = 1;');

  flow.listeners.events['tabs.onActivated']({ tabId: 2, windowId: 1 });
  await new Promise((r) => setImmediate(r));
  assert.ok(flow.log.badgeText.includes('⏸'));

  flow.log.badgeText.length = 0;
  flow.call('currentSession.inactiveSince = null;');
  flow.listeners.events['windows.onFocusChanged'](-1);
  await new Promise((r) => setImmediate(r));
  assert.ok(flow.log.badgeText.includes('⏸'));
});

test('B2: unfocused window counts as not visible', async () => {
  const flow = flowWith([{ active: true }]);
  let n = 0;
  flow.chrome.windows = { get: async () => ({ id: 1, state: 'normal', focused: n++ >= 2 }) };
  const result = await flow.run();
  assert.equal(result.ok, true);
  assert.ok(flow.log.badgeText.includes('⏸'));
});

test('B2: SCROLL_TO that never answers (hidden tab) times out, waits for the tab, retries and finishes', async () => {
  let scrollCalls = 0;
  const flow = flowWith([{ active: true }], {
    info: { stepHeight: 800, totalHeight: 1600 },
    script: {
      SCROLL_TO(msg, state, info) {
        scrollCalls += 1;
        if (scrollCalls === 1) return NO_RESPONSE;
        return { ok: true, metrics: { ...info, scrollTop: 800, totalHeight: 1600 } };
      }
    }
  });

  const pending = flow.run();
  // รอจน background ส่ง SCROLL_TO ครั้งแรก (ที่ไม่ตอบ) แล้วยิง timer CONTENT_TIMEOUT ตัวล่าสุดเอง
  for (let i = 0; i < 200 && scrollCalls < 1; i++) {
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(scrollCalls, 1);
  const timer = flow.timers.filter((t) => t.ms === 10000).at(-1);
  assert.ok(timer, 'expected a CONTENT_TIMEOUT timer');
  timer.fn();

  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(scrollCalls, 2);
  assert.equal(flow.calls.saved[0].frames.length, 2);
});

/* ---------- ข้อ 4: pushState ใน origin เดิมไม่หยุดแคป, ย้ายหน้าจริงเก็บเฟรมที่ได้ ---------- */
const PAGE_CHANGED = /หน้าเว็บเปลี่ยนไประหว่างแคป/;

/** หน้า 2400px เลื่อนทีละ 800px → ต้องการ 3 เฟรม; ping(n) คืนผลของ PING ครั้งที่ n (เริ่ม 1) */
function threeFrameFlow(states, ping) {
  let pings = 0;
  return flowWith(states, {
    info: { stepHeight: 800, totalHeight: 2400, docToken: 'tok-1' },
    script: {
      SCROLL_TO(msg, state, info) {
        state.scrollTop = Math.min(msg.targetY, 1600);
        return { ok: true, metrics: { ...info, scrollTop: state.scrollTop } };
      },
      PING() {
        pings += 1;
        return ping ? ping(pings) : { ok: true, token: 'tok-1' };
      }
    }
  });
}

test('a same-origin URL change from history.pushState (path + query) does not stop the capture', async () => {
  const flow = threeFrameFlow([
    { active: true, url: URL_A },
    { active: true, url: 'https://example.com/article-2?page=2' }
  ]);
  const result = await flow.run();
  assert.equal(result.ok, true);
  assert.equal(result.partial, undefined);
  assert.equal(flow.calls.saved[0].frames.length, 3);
});

test('file:// pages still treat a different file path as a page change', async () => {
  const flow = flowWith([{ active: true, url: 'file:///C:/docs/b.html' }], { tab: { url: 'file:///C:/docs/a.html' } });
  const result = await flow.run();
  assert.equal(result.ok, false);
  assert.match(result.error, PAGE_CHANGED);
});

test('a real navigation (content script gone) after frame 1 keeps frame 1 and drops the new-page frame', async () => {
  const flow = threeFrameFlow([{ active: true }], (n) => {
    if (n >= 2) throw new Error('Could not establish connection. Receiving end does not exist.');
    return { ok: true, token: 'tok-1' };
  });
  const result = await flow.run();
  assert.equal(result.ok, true);
  assert.equal(result.partial, true);
  assert.match(result.error, PAGE_CHANGED);
  const saved = flow.calls.saved[0];
  assert.equal(saved.frames.length, 1);
  assert.match(saved.frames[0].dataUrl, /F1$/);
  assert.match(saved.truncatedReason, /บันทึกเท่าที่แคปได้ \(1 เฟรม\)/);
  assert.notEqual(flow.log.badgeText.at(-1), '!');
});

test('a PING answered by a different document token is treated as a page change', async () => {
  const flow = threeFrameFlow([{ active: true }], (n) => ({ ok: true, token: n >= 2 ? 'tok-other' : 'tok-1' }));
  const result = await flow.run();
  assert.equal(result.partial, true);
  assert.match(result.error, PAGE_CHANGED);
});

test('a PING that fails for another reason (e.g. port closed) is not proof of navigation', async () => {
  const flow = threeFrameFlow([{ active: true }], () => {
    throw new Error('The message port closed before a response was received.');
  });
  const result = await flow.run();
  assert.equal(result.ok, true);
  assert.equal(result.partial, undefined);
  assert.equal(flow.calls.saved[0].frames.length, 3);
});

test('the 60-second pause timeout after frame 1 opens the preview with that frame', async () => {
  // เฟรมแรกแคปได้ จากนั้นแท็บไม่แสดงอีกเลย
  const flow = threeFrameFlow([{ active: true }, { active: true }, { active: true }, { active: false }]);
  const result = await flow.run();
  assert.equal(result.partial, true);
  assert.match(result.error, /เกิน 60 วินาที/);
  assert.equal(flow.calls.saved[0].frames.length, 1);
  assert.equal(flow.calls.created.length, 1);
  // tooltip "หยุดชั่วคราว" ถูกคืนค่าเป็นชื่อปกติ
  assert.doesNotMatch(flow.log.titles.at(-1), /หยุดชั่วคราว/);
});

test('a PING reporting routeChanged (user navigated inside a SPA) stops the capture and keeps earlier frames', async () => {
  const flow = threeFrameFlow([{ active: true }], (n) => ({ ok: true, token: 'tok-1', routeChanged: n >= 2 }));
  const result = await flow.run();
  assert.equal(result.partial, true);
  assert.match(result.error, PAGE_CHANGED);
  assert.equal(flow.calls.saved[0].frames.length, 1);
});

test('SCROLL_TO reporting routeChanged stops with a warning instead of ending as if the page were complete', async () => {
  const flow = flowWith([{ active: true }], {
    info: { stepHeight: 800, totalHeight: 2400, docToken: 'tok-1' },
    script: {
      SCROLL_TO: () => ({ ok: true, routeChanged: true }),
      PING: () => ({ ok: true, token: 'tok-1' })
    }
  });
  const result = await flow.run();
  assert.equal(result.partial, true);
  assert.match(result.error, PAGE_CHANGED);
  assert.equal(flow.calls.saved[0].frames.length, 1);
});

test('a PING cut off because the page went into the back/forward cache is treated as a page change', async () => {
  const flow = threeFrameFlow([{ active: true }], (n) => {
    if (n >= 2) {
      throw new Error('The page keeping the extension port is moved into back/forward cache, so the message channel is closed.');
    }
    return { ok: true, token: 'tok-1' };
  });
  const result = await flow.run();
  assert.equal(result.partial, true);
  assert.match(result.error, PAGE_CHANGED);
  const saved = flow.calls.saved[0];
  assert.equal(saved.frames.length, 1);
  assert.match(saved.frames[0].dataUrl, /F1$/);
});
