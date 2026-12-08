const assert = require('node:assert/strict');
const test = require('node:test');
const { loadBackground } = require('./background-helpers');

async function run(results) {
  let call = 0;
  const sleeps = [];
  const harness = loadBackground({
    tabs: {
      captureVisibleTab(_w, _o, cb) {
        const r = results[Math.min(call, results.length - 1)];
        call += 1;
        harness.chrome.runtime.lastError = r.error ? { message: r.error } : undefined;
        cb(r.error ? undefined : r.dataUrl);
        harness.chrome.runtime.lastError = undefined;
      }
    }
  });
  harness.context.__sleeps = sleeps;
  require('node:vm').runInContext('sleep = (ms) => { __sleeps.push(ms); return Promise.resolve(); }', harness.context);
  let outcome;
  try {
    outcome = { value: await harness.call('captureWithRetry(1)') };
  } catch (e) {
    outcome = { error: e.message };
  }
  return { ...outcome, calls: call, sleeps };
}

const RATE = 'This request exceeds the MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND quota.';

test('retries after a rate-limit error and then succeeds with backoff', async () => {
  const r = await run([{ error: RATE }, { dataUrl: 'data:ok' }]);
  assert.equal(r.value, 'data:ok');
  assert.equal(r.calls, 2);
  assert.deepEqual(r.sleeps, [600]);
});

test('uses exponential backoff and gives up after 3 attempts', async () => {
  const r = await run([{ error: RATE }]);
  assert.equal(r.error, RATE);
  assert.equal(r.calls, 3);
  assert.deepEqual(r.sleeps, [600, 1200]);
});

test('does not retry non-retryable errors', async () => {
  const r = await run([{ error: 'No tab with id: 5.' }]);
  assert.equal(r.error, 'No tab with id: 5.');
  assert.equal(r.calls, 1);
  assert.deepEqual(r.sleeps, []);
});
