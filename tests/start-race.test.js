// กันการเริ่มแคปซ้อน: ช่วงระหว่าง "ตรวจ isCapturing" กับ "ตั้ง isCapturing = true" มี await อยู่
// คำขอที่สองที่เข้ามาในช่วงนั้นต้องได้ "กำลังแคปหน้าจออยู่แล้ว" และต้อง inject content.js เพียงครั้งเดียว
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { loadCaptureFlow } = require('./background-helpers');

function countInjections(flow) {
  const counter = { n: 0 };
  flow.chrome.scripting.executeScript = async () => { counter.n += 1; };
  return counter;
}

test('two starts in the same tick: the second is rejected as busy and only one capture runs', async () => {
  const flow = loadCaptureFlow();
  const injections = countInjections(flow);
  flow.context.__tab = flow.tab;
  const responses = [];
  flow.context.__cb = (r) => responses.push(r);

  const first = vm.runInContext('startFullPageCapture(__tab, {}, __cb)', flow.context);
  const second = vm.runInContext('startFullPageCapture(__tab, {}, __cb)', flow.context);
  const [r1, r2] = await Promise.all([first, second]);

  assert.equal(r1.ok, true);
  assert.equal(r2.ok, false);
  assert.match(r2.error, /กำลังแคปหน้าจออยู่แล้ว/);
  assert.equal(injections.n, 1);
  assert.equal(flow.calls.created.length, 1);
  assert.equal(flow.call('startInFlight'), false);
});

test('shortcut pressed twice while the first press is still looking up the tab starts only one capture', async () => {
  const flow = loadCaptureFlow();
  const injections = countInjections(flow);
  let releaseQuery;
  const queryGate = new Promise((resolve) => { releaseQuery = resolve; });
  let queries = 0;
  flow.chrome.tabs.query = async () => {
    queries += 1;
    await queryGate;
    return [{ id: 1, windowId: 1, url: 'https://example.com/', title: 'T' }];
  };

  const press1 = flow.listeners.command('start-capture');
  const press2 = flow.listeners.command('start-capture');
  releaseQuery();
  await Promise.all([press1, press2]);

  assert.equal(queries, 1); // กดครั้งที่สองถูกเมินตั้งแต่ต้น
  assert.equal(injections.n, 1);
  assert.equal(flow.calls.created.length, 1);
  assert.equal(flow.call('startInFlight'), false);
});

test('a popup start while a shortcut start is in flight is rejected as busy', async () => {
  const flow = loadCaptureFlow();
  const injections = countInjections(flow);
  let releaseQuery;
  const queryGate = new Promise((resolve) => { releaseQuery = resolve; });
  flow.chrome.tabs.query = async () => {
    await queryGate;
    return [{ id: 1, windowId: 1, url: 'https://example.com/', title: 'T' }];
  };

  const press = flow.listeners.command('start-capture');
  flow.context.__tab = flow.tab;
  const popupResult = await vm.runInContext('startFullPageCapture(__tab, {}, () => {}, { popup: true })', flow.context);
  releaseQuery();
  await press;

  assert.equal(popupResult.ok, false);
  assert.match(popupResult.error, /กำลังแคปหน้าจออยู่แล้ว/);
  assert.equal(injections.n, 1);
});

test('the start lock is released when startup is blocked (restricted page)', async () => {
  const flow = loadCaptureFlow({ tab: { url: 'chrome://settings/' } });
  const result = await flow.run();
  assert.equal(result.ok, false);
  assert.equal(flow.call('startInFlight'), false);
  // เริ่มใหม่บนหน้าปกติได้ทันที
  flow.tab.url = 'https://example.com/';
  assert.equal((await flow.run()).ok, true);
});
