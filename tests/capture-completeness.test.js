// ภาพต้องครบ หรือไม่ก็ต้องบอกผู้ใช้ว่าไม่ครบเพราะอะไร: เพดานความสูง, infinite scroll, ปรับขนาดหน้าต่าง, สลับแท็บเร็ว
const assert = require('node:assert/strict');
const test = require('node:test');
const { loadCaptureFlow } = require('./background-helpers');

const STEP = 800;
const windowSize = (height = STEP, width = 1000, dpr = 1) => ({ width, height, dpr });

/** หน้าที่เลื่อนทีละ 800px; page.total / page.size เปลี่ยนได้ระหว่างแคป */
function pageFlow(page, script = {}) {
  const metrics = (info, scrollTop) => ({
    ...info,
    scrollTop,
    totalHeight: page.total,
    stepHeight: page.size.height,
    viewportHeight: page.size.height,
    windowSize: { ...page.size },
    cropRect: { x: 0, y: 0, width: 1000, height: page.size.height }
  });
  const flow = loadCaptureFlow({
    info: { totalHeight: page.total, windowSize: { ...page.size } },
    script: {
      SCROLL_TO(msg, _state, info) {
        page.scrolls = [...(page.scrolls || []), msg.targetY];
        page.scrollTop = Math.min(msg.targetY, page.total - page.size.height);
        return { ok: true, metrics: metrics(info, page.scrollTop) };
      },
      PING: () => ({ ok: true, windowSize: { ...page.size } }),
      ...script
    }
  });
  return flow;
}
const frames = (flow) => [...flow.calls.saved[0].frames]; // array จาก vm เทียบ deepEqual ตรงๆ ไม่ได้
const savedTops = (flow) => frames(flow).map((f) => f.scrollTop);

test('a page taller than the height limit says so', async () => {
  const flow = pageFlow({ total: 5000, size: windowSize() });
  await flow.run({ maxHeight: 2400 });
  assert.deepEqual(savedTops(flow), [0, 800, 1600]);
  assert.match(flow.calls.saved[0].truncatedReason, /ยาวกว่าเพดานความสูง 2,400 px ที่ตั้งไว้ ภาพจึงไม่ครบทั้งหน้า/);
});

test('a page exactly as tall as the limit is complete', async () => {
  const flow = pageFlow({ total: 2400, size: windowSize() });
  await flow.run({ maxHeight: 2400 });
  assert.equal(savedTops(flow).length, 3);
  assert.equal(flow.calls.saved[0].truncatedReason, null);
});

test('infinite scroll: content that loads at the bottom is captured, and the last frame is taken again', async () => {
  const page = { total: 1600, size: windowSize() };
  let asked = 0;
  const flow = pageFlow(page, {
    MEASURE() {
      asked += 1;
      if (page.total === 1600 && asked === 3) page.total = 3200; // โหลดเสร็จหลังรอ 2 รอบ
      return { ok: true, totalHeight: page.total, mayStillGrow: asked < 3 };
    }
  });

  await flow.run();

  assert.deepEqual(savedTops(flow), [0, 800, 1600, 2400]);
  // เฟรมที่ 800 ต้องเป็นภาพที่แคปใหม่หลังโหลดเสร็จ (F3) ไม่ใช่ภาพที่ยังมีวงกลมหมุน (F2)
  assert.deepEqual(frames(flow).map((f) => f.dataUrl.slice(-2)), ['F1', 'F3', 'F4', 'F5']);
  assert.equal(flow.calls.saved[0].truncatedReason, null);
});

test('infinite scroll stops at the height limit and says so', async () => {
  const page = { total: 1600, size: windowSize() };
  const flow = pageFlow(page, {
    MEASURE() {
      page.total += 1600;
      return { ok: true, totalHeight: page.total, mayStillGrow: true };
    }
  });
  await flow.run({ maxHeight: 7200 });
  assert.equal(savedTops(flow).length, 9);
  assert.match(flow.calls.saved[0].truncatedReason, /เพดานความสูง 7,200 px/);
});

test('a page that keeps growing but cannot be scrolled does not loop forever', async () => {
  const page = { total: 1600, size: windowSize() };
  const flow = pageFlow(page, {
    SCROLL_TO: (_msg, _state, info) => ({ ok: true, metrics: { ...info, scrollTop: 0, totalHeight: page.total } }),
    MEASURE() {
      page.total += 1000;
      return { ok: true, totalHeight: page.total, mayStillGrow: true };
    }
  });
  const result = await flow.run();
  assert.equal(result.ok, true);
  assert.equal(savedTops(flow).length, 1);
});

test('stopping while waiting for more content keeps the frames and shows no warning', async () => {
  const flow = pageFlow({ total: 1600, size: windowSize() }, {
    MEASURE() {
      flow.call('currentSession.stopRequested = true');
      return { ok: true, totalHeight: 1600, mayStillGrow: true };
    }
  });
  await flow.run();
  assert.equal(savedTops(flow).length, 2);
  assert.equal(flow.calls.saved[0].truncatedReason, null);
});

test('window height changed mid-capture: the frame is measured and taken again, the scale stays that of frame 1', async () => {
  const page = { total: 3200, size: windowSize(800) };
  let pings = 0;
  const flow = pageFlow(page, {
    PING() {
      pings += 1;
      if (pings === 2) page.size = windowSize(600); // แถบข้อมูลโผล่ขึ้นมาก่อนแคปเฟรมที่ 2
      return { ok: true, windowSize: { ...page.size } };
    }
  });

  await flow.run();

  const saved = flow.calls.saved[0];
  assert.deepEqual(savedTops(flow), [0, 800, 1400, 2000, 2600]);
  assert.deepEqual(frames(flow).map((f) => f.cropRect.height), [800, 600, 600, 600, 600]);
  assert.equal(saved.viewportHeight, 800, 'หน้า Preview หาอัตราส่วนจากภาพเฟรมแรก');
  assert.equal(saved.truncatedReason, null);
});

test('window height changed before the first frame is measured again at the very top', async () => {
  const page = { total: 1600, size: windowSize(800) };
  let pings = 0;
  const flow = pageFlow(page, {
    PING() {
      pings += 1;
      if (pings === 1) page.size = windowSize(700);
      return { ok: true, windowSize: { ...page.size } };
    }
  });
  await flow.run();
  assert.equal(page.scrolls[0], 0);
  assert.deepEqual(savedTops(flow), [0, 700, 900]);
  assert.equal(flow.calls.saved[0].viewportHeight, 700);
});

for (const [name, size] of [['width', windowSize(800, 900)], ['zoom', windowSize(800, 1000, 1.25)]]) {
  test(`changing the window ${name} mid-capture stops with the reason, because the page reflows`, async () => {
    const page = { total: 3200, size: windowSize() };
    let pings = 0;
    const flow = pageFlow(page, {
      PING() {
        pings += 1;
        if (pings === 3) page.size = size;
        return { ok: true, windowSize: { ...page.size } };
      }
    });
    const result = await flow.run();
    assert.equal(result.partial, true);
    assert.deepEqual(savedTops(flow), [0, 800]);
    assert.match(flow.calls.saved[0].truncatedReason, /ขนาดหน้าต่างหรือการซูมเปลี่ยนไประหว่างแคป.*บันทึกเท่าที่แคปได้ \(2 เฟรม\)/);
  });
}

test('a window that never stops changing height ends with the reason instead of looping', async () => {
  const page = { total: 3200, size: windowSize() };
  const flow = pageFlow(page, {
    PING() {
      page.size = windowSize(page.size.height === 800 ? 700 : 800);
      return { ok: true, windowSize: { ...page.size } };
    }
  });
  const result = await flow.run();
  assert.equal(result.ok, false);
  assert.match(result.error, /ขนาดหน้าต่าง/);
});

test('switching to another tab and back within one screenshot drops that screenshot', async () => {
  const flow = pageFlow({ total: 800, size: windowSize() });
  flow.chrome.tabs.get = async () => ({ id: 1, windowId: 1, active: true, url: 'https://example.com/' });
  const capture = flow.chrome.tabs.captureVisibleTab;
  flow.chrome.tabs.captureVisibleTab = (w, o, cb) => {
    if (flow.calls.captures === 0) {
      flow.listeners.events['tabs.onActivated']({ tabId: 2, windowId: 1 });
      flow.listeners.events['tabs.onActivated']({ tabId: 1, windowId: 1 });
    }
    capture(w, o, cb);
  };
  await flow.run();
  assert.deepEqual(frames(flow).map((f) => f.dataUrl.slice(-2)), ['F2']);
});
