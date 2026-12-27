const assert = require('node:assert/strict');
const test = require('node:test');
const { loadCaptureFlow } = require('./background-helpers');

test('N4: frames are saved and preview opens even if RESTORE_PAGE fails after the last frame', async () => {
  const flow = loadCaptureFlow({
    script: {
      RESTORE_PAGE() {
        throw new Error('No tab with id: 1.');
      }
    }
  });

  const result = await flow.run();

  assert.equal(result.ok, true);
  assert.equal(flow.calls.saved.length, 1);
  assert.equal(flow.calls.saved[0].frames.length, 1);
  assert.equal(flow.calls.created.length, 1);
  assert.match(flow.calls.created[0], /^chrome-extension:\/\/test\/preview\/preview\.html\?capture=\w+$/);
  assert.equal(flow.call('currentSession.isCapturing'), false);
});

test('normal single-frame capture restores the page once and opens preview', async () => {
  const flow = loadCaptureFlow();
  const result = await flow.run();

  assert.equal(result.ok, true);
  assert.equal(flow.calls.messages.filter((m) => m === 'RESTORE_PAGE').length, 1);
  assert.equal(flow.calls.created.length, 1);
});
