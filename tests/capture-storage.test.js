// ภาพหน้าจอที่ส่งให้หน้า Preview: แยกตามการแคป และไม่ค้างอยู่ในเครื่อง
const assert = require('node:assert/strict');
const test = require('node:test');
const { loadBackground, loadCaptureFlow, memoryStorage } = require('./background-helpers');

const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const keys = (h) => Object.keys(h.chrome.storage.local.data).filter((k) => k.startsWith('capture:'));

/** แท็บที่เปิดอยู่ในเบราว์เซอร์จำลอง รวมแท็บ Preview ที่ส่วนขยายเปิด */
function withTabs(h, open = []) {
  h.chrome.tabs.create = async ({ url }) => { open.push({ id: 100 + open.length, url: '', pendingUrl: url }); };
  h.chrome.tabs.query = async () => open;
  return {
    open,
    async close(id) {
      open.splice(open.findIndex((t) => t.id === id), 1);
      h.listeners.events['tabs.onRemoved'](id, { windowId: 1 });
      await settle();
    }
  };
}

test('two captures are stored under their own keys, so one preview cannot delete the other', async () => {
  const flow = loadCaptureFlow();
  const tabs = withTabs(flow);
  await flow.run();
  await flow.run();
  assert.equal(keys(flow).length, 2);
  const ids = tabs.open.map((t) => new URL(t.pendingUrl).searchParams.get('capture'));
  assert.deepEqual(ids.map((id) => `capture:${id}`), keys(flow));
});

test('closing a preview before it finished deletes its screenshots, and only its own', async () => {
  const flow = loadCaptureFlow();
  const tabs = withTabs(flow, [{ id: 1, url: 'https://example.com/' }]);
  await flow.run();
  await flow.run();
  const [first, second] = keys(flow);

  await tabs.close(1); // แท็บทั่วไป
  assert.deepEqual(keys(flow), [first, second]);
  await tabs.close(101);
  assert.deepEqual(keys(flow), [second]);
  await tabs.close(102);
  assert.deepEqual(keys(flow), []);
  assert.equal(flow.chrome.storage.local.data.captureKeys.length, 0);
});

test('screenshots left behind by a browser that was closed are deleted when the worker starts', async () => {
  const local = memoryStorage(undefined, {
    captureKeys: ['capture:old', 'capture:restored'],
    'capture:old': { frames: [] },
    'capture:restored': { frames: [] },
    latestCaptureData: { frames: [] }, // จากเวอร์ชันก่อน
    captureSettings: { hideSticky: true }
  });
  const h = loadBackground({
    storage: { local },
    tabs: { query: async () => [{ id: 7, url: 'chrome-extension://test/preview/preview.html?capture=restored' }] }
  });
  await settle();
  assert.deepEqual(keys(h), ['capture:restored'], 'แท็บ Preview ที่เบราว์เซอร์เปิดคืนให้ยังต้องใช้ข้อมูล');
  assert.equal('latestCaptureData' in local.data, false);
  assert.ok(local.data.captureSettings);
});

test('a preview tab that cannot be opened leaves nothing in storage', async () => {
  const flow = loadCaptureFlow();
  flow.context.console = { warn() {}, error() {}, log() {} };
  flow.chrome.tabs.create = async () => { throw new Error('boom'); };
  const result = await flow.run();
  assert.equal(result.ok, false);
  assert.deepEqual(keys(flow), []);
});

test('clicking the icon while the page is being restored after an error shows the error and keeps no "..." badge', async () => {
  let finishRestore;
  const flow = loadCaptureFlow({ script: { PREPARE_PAGE: () => ({ ok: false, error: 'เตรียมหน้าไม่ได้' }) } });
  const send = flow.chrome.tabs.sendMessage;
  flow.chrome.tabs.sendMessage = (id, msg, cb) => {
    if (msg.type === 'RESTORE_PAGE') finishRestore = () => send(id, msg, cb); // หน้าค้าง ยังไม่ตอบ
    else send(id, msg, cb);
  };
  const run = flow.run();
  while (!finishRestore) await settle();
  assert.equal(flow.log.badgeText.at(-1), '!');

  const ask = (type) => new Promise((resolve) => flow.listeners.message({ type }, {}, resolve));
  const status = await ask('GET_STATUS');
  assert.equal(status.isCapturing, false);
  assert.equal(status.lastError, 'เตรียมหน้าไม่ได้');
  await ask('USER_STOP_CAPTURE');
  await flow.listeners.command('start-capture');
  await settle();
  assert.equal(flow.log.badgeText.includes('...'), false);
  assert.equal(flow.log.badgeText.at(-1), '');

  finishRestore();
  await run;
});
