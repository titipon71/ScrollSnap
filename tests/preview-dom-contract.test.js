// ล็อก DOM contract ของหน้า Preview ก่อน refactor markup ตาม PREVIEW_UI_UX_PLAN.md
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const previewDir = path.resolve(__dirname, '..', 'preview');
const html = fs.readFileSync(path.join(previewDir, 'preview.html'), 'utf8');
const scripts = ['preview.js', 'draw.js'].map((file) => ({
  file,
  source: fs.readFileSync(path.join(previewDir, file), 'utf8')
}));

function literals(source, method) {
  const values = [];
  const pattern = new RegExp(`\\b${method}(?:\\?\\.)?\\(\\s*(['\"])(.*?)\\1`, 'g');
  for (const match of source.matchAll(pattern)) values.push(match[2]);
  return values;
}

function hasSelector(selector) {
  if (selector.startsWith('#')) {
    const id = selector.slice(1);
    return new RegExp(`\\bid=["']${id}["']`).test(html);
  }
  if (selector.startsWith('.')) {
    const className = selector.slice(1);
    return [...html.matchAll(/\bclass=["']([^"']*)["']/g)]
      .some((match) => match[1].split(/\s+/).includes(className));
  }
  if (/^\[[\w-]+\]$/.test(selector)) {
    return new RegExp(`\\s${selector.slice(1, -1)}(?:=|\\s|>)`).test(html);
  }
  if (/^[a-z][\w-]*$/i.test(selector)) {
    return new RegExp(`<${selector}(?:\\s|>)`, 'i').test(html);
  }
  throw new Error(`เพิ่มตัวตรวจ selector รูปแบบใหม่ก่อนใช้ใน Preview contract: ${selector}`);
}

test('every Preview ID referenced by JavaScript exists exactly once in the markup', () => {
  const references = scripts.flatMap(({ file, source }) =>
    literals(source, 'getElementById').map((id) => ({ file, id }))
  );

  assert.ok(references.length > 0, 'ต้องพบ getElementById ใน Preview scripts');
  for (const { file, id } of references) {
    const count = [...html.matchAll(new RegExp(`\\bid=["']${id}["']`, 'g'))].length;
    assert.equal(count, 1, `${file} อ้างถึง #${id} แต่ preview.html มี ${count} จุด`);
  }
});

test('Preview markup has no duplicate IDs', () => {
  const ids = [...html.matchAll(/\bid=["']([^"']+)["']/g)].map((match) => match[1]);
  const duplicates = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
  assert.deepEqual(duplicates, []);
});

test('every literal querySelector and closest selector used by Preview scripts matches the markup', () => {
  const methods = ['querySelector', 'querySelectorAll', 'closest'];
  const references = scripts.flatMap(({ file, source }) =>
    methods.flatMap((method) => literals(source, method).map((selector) => ({ file, method, selector })))
  );

  assert.ok(references.length > 0, 'ต้องพบ selector ใน Preview scripts');
  for (const { file, method, selector } of references) {
    assert.ok(hasSelector(selector), `${file}: ${method}('${selector}') ไม่พบ element ที่ตรงกันใน preview.html`);
  }
});
