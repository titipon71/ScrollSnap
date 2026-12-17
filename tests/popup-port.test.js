// popup เปิด port 'popup' ให้ background รู้ว่า popup ยังเปิดอยู่
// ถ้าเชื่อมต่อไม่ได้ (service worker ไม่มี onConnect เช่นยังไม่ได้ reload ส่วนขยาย) Chrome จะตัด port พร้อม lastError
// popup ต้องอ่าน lastError ทุก callback ไม่งั้น Chrome จะบันทึก "Unchecked runtime.lastError" ในหน้า Errors
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const popupSource = fs.readFileSync(path.resolve(__dirname, '..', 'popup', 'popup.js'), 'utf8');
const NO_RECEIVER = 'Could not establish connection. Receiving end does not exist.';

function loadPopup({ status = { isCapturing: false } } = {}) {
  const els = new Map();
  const handlers = new Map();
  const el = (id) => {
    if (!els.has(id)) {
      els.set(id, {
        id, textContent: '', value: '', checked: true, style: {}, disabled: false,
        classList: { add() {}, remove() {}, contains: () => false },
        addEventListener: (type, fn) => handlers.set(`${id}:${type}`, fn)
      });
    }
    return els.get(id);
  };

  // จำลองกลไก "unchecked lastError" ของ Chrome: ตั้ง lastError ระหว่างเรียก callback แล้วจดว่ามีการอ่านหรือไม่
  let lastError;
  let lastErrorRead = false;
  const unchecked = [];
  const fireWithError = (message, fn, ...args) => {
    lastError = { message };
    lastErrorRead = false;
    fn(...args);
    if (!lastErrorRead) unchecked.push(message);
    lastError = undefined;
  };

  let disconnectListener;
  const connects = [];
  let onLoad;
  let closed = 0;
  const chrome = {
    storage: { local: { get: async () => ({}), set() {} } },
    runtime: {
      get lastError() {
        lastErrorRead = true;
        return lastError;
      },
      connect(info) {
        connects.push(info.name);
        return { onDisconnect: { addListener: (l) => { disconnectListener = l; } } };
      },
      sendMessage(msg, cb) {
        if (!cb) return;
        if (msg.type === 'GET_STATUS') cb(status);
        else fireWithError(NO_RECEIVER, cb, undefined);
      },
      onMessage: { addListener() {} }
    }
  };
  vm.runInNewContext(popupSource, {
    chrome, console,
    document: { getElementById: el, addEventListener: (_e, fn) => { onLoad = fn; } },
    window: { close: () => { closed += 1; } }
  });

  return {
    connects,
    unchecked,
    closed: () => closed,
    load: () => onLoad(),
    click: (id) => handlers.get(`${id}:click`)(),
    disconnectWithError: () => fireWithError(NO_RECEIVER, disconnectListener)
  };
}

test('the popup opens a "popup" port on load', () => {
  const p = loadPopup();
  assert.deepEqual(p.connects, ['popup']);
});

test('a port that cannot connect (no onConnect listener) does not leave an unchecked lastError', () => {
  const p = loadPopup();
  p.disconnectWithError();
  assert.deepEqual(p.unchecked, []);
});

test('the stop button reads lastError when the background does not answer', () => {
  const p = loadPopup();
  p.click('stopBtn');
  assert.deepEqual(p.unchecked, []);
  assert.equal(p.closed(), 1);
});

test('auto-stop on open (capture in progress) reads lastError when the background does not answer', async () => {
  const p = loadPopup({ status: { isCapturing: true } });
  await p.load();
  assert.deepEqual(p.unchecked, []);
  assert.equal(p.closed(), 1);
});
