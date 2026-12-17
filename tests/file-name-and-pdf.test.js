// ชื่อไฟล์ใช้เวลาเครื่อง และการแคปหน้า PDF ต้องเตือนว่าได้แค่ส่วนที่เห็น
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { loadCaptureFlow } = require('./background-helpers');

const previewSource = fs.readFileSync(path.resolve(__dirname, '..', 'preview', 'preview.js'), 'utf8');

function loadPreview() {
  const stubEl = () => ({ addEventListener() {}, classList: { add() {}, remove() {} }, style: {}, getContext: () => ({}) });
  const context = {
    document: { getElementById: stubEl, addEventListener() {}, createElement: stubEl },
    window: { addEventListener() {} },
    chrome: { storage: { local: { get: async () => ({}), remove() {} } } },
    console, Math, Number, String, Promise, Error, Date
  };
  vm.runInNewContext(previewSource, context);
  return context;
}

const { formatLocalTimestamp } = loadPreview();

test('file names use the local time, padded to two digits', () => {
  assert.equal(formatLocalTimestamp(new Date(2026, 0, 2, 3, 4, 5)), '2026-01-02-03-04-05');
  assert.equal(formatLocalTimestamp(new Date(2026, 11, 17, 10, 50, 59)), '2026-12-17-10-50-59');
});

test('file names keep the local date when it differs from the UTC date', () => {
  // ในไทย 1 ม.ค. 05:00 ยังเป็น 31 ธ.ค. ตาม UTC: เดิมได้ชื่อไฟล์เป็นวันก่อนหน้า
  assert.equal(formatLocalTimestamp(new Date(2027, 0, 1, 5, 0, 0)), '2027-01-01-05-00-00');
});

const PDF_WARNING = /หน้า PDF แคปได้เฉพาะส่วนที่เห็นบนจอ/;

test('capturing the browser PDF viewer warns that only the visible part was captured', async () => {
  const flow = loadCaptureFlow({ info: { isPdfViewer: true } });

  const result = await flow.run();

  assert.equal(result.ok, true);
  assert.match(flow.calls.stored[0].latestCaptureData.truncatedReason, PDF_WARNING);
});

test('normal pages get no PDF warning', async () => {
  const flow = loadCaptureFlow();
  await flow.run();
  assert.equal(flow.calls.stored[0].latestCaptureData.truncatedReason, null);
});
