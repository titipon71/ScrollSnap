const assert = require('node:assert/strict');
const test = require('node:test');
const { loadCaptureFlow } = require('./background-helpers');

/** content script จำลอง: เลื่อนทีละ step ตามที่สั่ง ความสูงรวมกำหนดได้ */
function scrollingScript(total, step) {
  return {
    SCROLL_TO(msg, state, info) {
      state.scrollTop = Math.min(msg.targetY, total - step);
      return { ok: true, metrics: { ...info, scrollTop: state.scrollTop, totalHeight: total, stepHeight: step } };
    }
  };
}

test('N7: refuses a scroll area smaller than 50px at startup', async () => {
  const flow = loadCaptureFlow({ info: { stepHeight: 20, totalHeight: 5000 } });
  const result = await flow.run();
  assert.equal(result.ok, false);
  assert.match(result.error, /เล็กเกินไป \(20 px\)/);
  assert.equal(flow.calls.captures, 0);
});

test('N7: stops if the visible step shrinks below 50px mid-capture, keeping the frames already captured', async () => {
  const flow = loadCaptureFlow({
    info: { stepHeight: 800, totalHeight: 5000 },
    script: {
      SCROLL_TO(msg, state, info) {
        return { ok: true, metrics: { ...info, scrollTop: msg.targetY, stepHeight: 10 } };
      }
    }
  });
  const result = await flow.run();
  assert.equal(result.partial, true);
  assert.match(result.error, /เล็กเกินไป/);
  assert.equal(flow.calls.stored[0].latestCaptureData.frames.length, 1);
  assert.match(flow.calls.stored[0].latestCaptureData.truncatedReason, /เล็กเกินไป/);
});

test('frame cap: stops at 300 frames, keeps them and records truncatedReason', async () => {
  // 100px ต่อเฟรม บนหน้า 100,000px → ต้องการ 1000 เฟรม แต่ถูกตัดที่ 300
  const flow = loadCaptureFlow({
    info: { stepHeight: 100, totalHeight: 100000, cropRect: { x: 0, y: 0, width: 1000, height: 100 } },
    script: scrollingScript(100000, 100)
  });

  const result = await flow.run({ maxHeight: 100000 });

  assert.equal(result.ok, true);
  const data = flow.calls.stored[0].latestCaptureData;
  assert.equal(data.frames.length, 300);
  assert.match(data.truncatedReason, /300 เฟรม/);
  assert.equal(flow.calls.captures, 300);
});

test('a normal short capture has no truncatedReason', async () => {
  const flow = loadCaptureFlow();
  await flow.run();
  assert.equal(flow.calls.stored[0].latestCaptureData.truncatedReason, null);
});
