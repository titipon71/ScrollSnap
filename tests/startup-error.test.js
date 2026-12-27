const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { memoryStorage } = require('./background-helpers');

const projectRoot = path.resolve(__dirname, '..');
const backgroundSource = fs.readFileSync(path.join(projectRoot, 'background.js'), 'utf8');
const popupSource = fs.readFileSync(path.join(projectRoot, 'popup', 'popup.js'), 'utf8');

function runBackgroundWithActiveTab(activeTab) {
  let messageListener;
  const calls = {
    executeScript: 0,
    createPreview: 0,
    captureVisibleTab: 0
  };
  const chrome = {
    runtime: {
      onMessage: {
        addListener(listener) {
          messageListener = listener;
        }
      }
    },
    tabs: {
      query(_query, callback) {
        callback(activeTab ? [activeTab] : []);
      },
      create() {
        calls.createPreview += 1;
      },
      captureVisibleTab() {
        calls.captureVisibleTab += 1;
      }
    },
    storage: { local: memoryStorage() },
    scripting: {
      executeScript() {
        calls.executeScript += 1;
      }
    },

    commands: {
      onCommand: {
        addListener() {}
      }
    }
  };
  const context = { chrome, console, Error, Promise, Date, Math, setTimeout };

  vm.runInNewContext(backgroundSource, context);

  return {
    calls,
    context,
    sendStartCapture() {
      return new Promise((resolve) => {
        messageListener({ type: 'START_CAPTURE', options: {} }, {}, resolve);
      });
    }
  };
}

function createPopupHarness(response, { deferResponse = false, lastError } = {}) {
  let pendingCallback = null;
  const elements = new Map();
  const handlers = new Map();
  let closeCount = 0;

  function getElement(id) {
    if (!elements.has(id)) {
      const classes = new Set();
      elements.set(id, {
        checked: false,
        value: '20000',
        textContent: '',
        classList: {
          add(className) {
            classes.add(className);
          },
          remove(className) {
            classes.delete(className);
          },
          contains(className) {
            return classes.has(className);
          }
        },
        addEventListener(eventName, handler) {
          handlers.set(`${id}:${eventName}`, handler);
        }
      });
    }
    return elements.get(id);
  }

  const chrome = {
    storage: {
      local: {
        set() {}
      }
    },
    runtime: {
      get lastError() {
        return lastError;
      },
      sendMessage(_message, callback) {
        if (!callback) return;
        if (deferResponse) pendingCallback = callback;
        else callback(response);
      },
      onMessage: {
        addListener() {}
      }
    }
  };
  const context = {
    chrome,
    console: { warn() {}, log() {}, error() {} },
    document: {
      getElementById: getElement,
      addEventListener() {}
    },
    window: {
      close() {
        closeCount += 1;
      }
    }
  };

  vm.runInNewContext(popupSource, context);
  handlers.get('startBtn:click')();

  return {
    closeCount: () => closeCount,
    errorBox: getElement('errorBox'),
    startBtn: getElement('startBtn'),
    startBtnLabel: getElement('startBtnLabel'),
    respond: (res) => pendingCallback(res),
    click: () => handlers.get('startBtn:click')()
  };
}

test('restricted active tab returns an error without starting capture', async () => {
  const harness = runBackgroundWithActiveTab({
    id: 8,
    windowId: 1,
    url: 'chrome://extensions'
  });

  const response = await harness.sendStartCapture();

  assert.equal(response.ok, false);
  assert.match(response.error, /ไม่สามารถแคปหน้าระบบของเบราว์เซอร์/);
  assert.equal(vm.runInContext('currentSession.isCapturing', harness.context), false);
  assert.deepEqual(harness.calls, {
    executeScript: 0,
    createPreview: 0,
    captureVisibleTab: 0
  });
});

test('Popup keeps the error visible and stays open when startup fails', () => {
  const error = 'ไม่สามารถแคปหน้าระบบของเบราว์เซอร์';
  const popup = createPopupHarness({ ok: false, error });

  assert.equal(popup.errorBox.textContent, error);
  assert.equal(popup.errorBox.classList.contains('hidden'), false);
  assert.equal(popup.closeCount(), 0);
});

test('Popup still closes after a successful startup response', () => {
  const popup = createPopupHarness({ ok: true, started: true });

  assert.equal(popup.closeCount(), 1);
});

test('Popup shows "กำลังเริ่ม…" and disables the start button until the background answers', () => {
  const popup = createPopupHarness(null, { deferResponse: true });

  assert.equal(popup.startBtn.disabled, true);
  assert.equal(popup.startBtnLabel.textContent, 'กำลังเริ่ม…');

  popup.click(); // กดซ้ำต้องไม่ส่งข้อความซ้ำ/ไม่ error
  assert.equal(popup.closeCount(), 0);

  popup.respond({ ok: true, started: true });
  assert.equal(popup.closeCount(), 1);
});

test('Popup re-enables the button and shows the error when startup fails', () => {
  const popup = createPopupHarness(null, { deferResponse: true });

  popup.respond({ ok: false, error: 'ข้อผิดพลาดทดสอบ' });

  assert.equal(popup.startBtn.disabled, false);
  assert.equal(popup.startBtnLabel.textContent, 'แคปทั้งหน้าเว็บ (Full Page)');
  assert.equal(popup.errorBox.textContent, 'ข้อผิดพลาดทดสอบ');
  assert.equal(popup.closeCount(), 0);
});

test('Popup recovers with a Thai message when the service worker never answers', () => {
  const popup = createPopupHarness(undefined, { lastError: { message: 'The message port closed' } });

  assert.equal(popup.startBtn.disabled, false);
  assert.match(popup.errorBox.textContent, /ไม่สามารถเริ่มแคปได้ เพราะส่วนขยายไม่ตอบสนอง/);
  assert.doesNotMatch(popup.errorBox.textContent, /[A-Za-z]{4,}/);
});
