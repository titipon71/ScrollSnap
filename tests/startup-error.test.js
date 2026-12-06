const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const projectRoot = path.resolve(__dirname, '..');
const backgroundSource = fs.readFileSync(path.join(projectRoot, 'background.js'), 'utf8');
const popupSource = fs.readFileSync(path.join(projectRoot, 'popup', 'popup.js'), 'utf8');

function runBackgroundWithActiveTab(activeTab) {
  let messageListener;
  const calls = {
    executeScript: 0,
    createPreview: 0,
    getStreamId: 0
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
      }
    },
    scripting: {
      executeScript() {
        calls.executeScript += 1;
      }
    },
    tabCapture: {
      getMediaStreamId() {
        calls.getStreamId += 1;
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

function createPopupHarness(response) {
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
      sendMessage(_message, callback) {
        if (callback) callback(response);
      },
      onMessage: {
        addListener() {}
      }
    }
  };
  const context = {
    chrome,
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
    errorBox: getElement('errorBox')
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
    getStreamId: 0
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
