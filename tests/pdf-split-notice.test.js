const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const previewSource = fs.readFileSync(
  path.resolve(__dirname, '..', 'preview', 'preview.js'),
  'utf8'
);

function createPreviewHarness(height) {
  const elements = new Map();
  let downloadedFile = null;

  class Element {
    constructor(id = '') {
      this.id = id;
      this.textContent = '';
      this.disabled = false;
      this.value = 'single';
      this.style = {};
      this.classes = new Set();
      this.classList = {
        add: (className) => this.classes.add(className),
        remove: (className) => this.classes.delete(className),
        contains: (className) => this.classes.has(className)
      };
    }

    addEventListener() {}
    appendChild() {}
    click() {}
    remove() {}

    getContext() {
      return {
        fillRect() {},
        drawImage() {}
      };
    }

    toBlob(callback) {
      callback(new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: 'image/jpeg' }));
    }
  }

  const document = {
    body: new Element('body'),
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new Element(id));
      return elements.get(id);
    },
    createElement(tagName) {
      return new Element(tagName);
    },
    addEventListener() {}
  };
  const context = {
    document,
    window: { addEventListener() {}, scrollTo() {} },
    chrome: { storage: { local: { remove() {}, get() {} } } },
    Blob,
    TextEncoder,
    Uint8Array,
    File: class {
      constructor(parts, name, options) {
        this.parts = parts;
        this.name = name;
        this.type = options.type;
      }
    },
    URL: {
      createObjectURL(file) {
        downloadedFile = file;
        return 'blob:test';
      },
      revokeObjectURL() {}
    },
    setTimeout() {
      return 0;
    },
    clearTimeout,
    console,
    Promise,
    Math,
    Date,
    Error
  };

  vm.runInNewContext(previewSource, context);
  const canvas = document.getElementById('resultCanvas');
  canvas.width = 800;
  canvas.height = height;

  return {
    canvas,
    statusBanner: document.getElementById('statusBanner'),
    async export(mode = 'single') {
      await vm.runInContext(`exportToPdf(${JSON.stringify(mode)})`, context);
      return downloadedFile.parts[0].text();
    }
  };
}

test('single-mode export remains one page at the page-height limit', async () => {
  const preview = createPreviewHarness(14000);

  const pdf = await preview.export();

  assert.match(pdf, /\/Count 1/);
  assert.match(preview.statusBanner.textContent, /หน้าเดียวยาว \(1 หน้า\)/);
});

test('single-mode export reports automatic splitting above the page-height limit', async () => {
  const preview = createPreviewHarness(14001);

  const pdf = await preview.export();

  assert.match(pdf, /\/Count 2/);
  assert.match(preview.statusBanner.textContent, /แบ่งอัตโนมัติเป็น 2 หน้า/);
  assert.match(preview.statusBanner.textContent, /14,000 pt/);
});
