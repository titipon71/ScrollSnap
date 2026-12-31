// รัน E2E บนเบราว์เซอร์จริงแบบ headless
//   node tests/e2e/run.mjs [--browser=chrome,brave] [--only=A,B2,C1] [--jobs=2]
// ผลอยู่ที่ tests/e2e/results/ (results.json และภาพหลักฐาน)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Browser, findBrowser } from './lib/browser.mjs';
import { startServer } from './lib/fixtures.mjs';
import { ScrollSnap } from './lib/scrollsnap.mjs';
import captureCases from './cases/capture.mjs';
import guardCases from './cases/guard.mjs';
import errorCases from './cases/errors.mjs';
import otherCases from './cases/other.mjs';
import previewCases from './cases/preview.mjs';
import drawCases from './cases/draw.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.resolve(here, '../..');
const arg = (name, fallback) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;

const browsers = arg('browser', 'chrome,brave').split(',');
const only = arg('only', '').split(',').filter(Boolean);
const jobs = Number(arg('jobs', '2'));
// "A" = ทั้งกลุ่ม, "B2" = B2a B2b ... (แต่ไม่รวม B20)
const matches = (id, o) => id.startsWith(o) && !(/\d$/.test(o) && /\d/.test(id[o.length] || ''));

const cases = [...captureCases, ...guardCases, ...errorCases, ...otherCases, ...previewCases, ...drawCases].filter(
  (c) => !only.length || only.some((o) => matches(c.id, o))
);

const outDir = path.join(here, 'results');
fs.mkdirSync(outDir, { recursive: true });
const server = await startServer();
const results = [];
let failed = 0;

// เคสที่ต้องทำ action ในช่วง ~350 ms ก่อนได้เฟรมแรก อาจพลาดจังหวะเมื่อเครื่องมีงานมาก: รันใหม่ได้ไม่เกิน 2 ครั้ง
// (เฉพาะเมื่อตัวทดสอบเองรายงานว่าช้าไป ไม่ใช่เมื่อส่วนขยายทำงานผิด)
const TOO_SLOW = 'ตัวทดสอบช้าไป';

async function runCase(name, exe, c, attempt = 1) {
  const started = Date.now();
  const r = { browser: name, id: c.id, title: c.title, status: 'pass', notes: [] };
  const shot = (label = '') => path.join(outDir, `${name}-${c.id}${label && `-${label}`}.png`);
  let browser;
  let snap;
  try {
    browser = await Browser.launch({ exe, ...c.launch });
    r.version = browser.version;
    const dir = c.extension ? c.extension(extDir, browser.workDir) : extDir;
    snap = await ScrollSnap.install(browser, dir);
    const ctx = { browser, snap, server, name, shot, note: (t) => r.notes.push(t), record: () => (r.status = 'record') };
    await c.run(ctx);
  } catch (err) {
    r.status = 'FAIL';
    r.error = err.message;
    r.stack = err.stack;
    r.workerLogs = snap?.logs;
  } finally {
    await browser?.close();
  }
  r.seconds = Math.round((Date.now() - started) / 100) / 10;
  if (r.status === 'FAIL' && r.error.startsWith(TOO_SLOW) && attempt < 3) {
    console.log(`   ↻ ${name} ${c.id}: ${r.error} — รันใหม่ครั้งที่ ${attempt + 1}`);
    return runCase(name, exe, c, attempt + 1);
  }
  if (attempt > 1) r.notes.push(`ผ่านในการรันครั้งที่ ${attempt} (ครั้งก่อนตัวทดสอบช้าไป)`);
  results.push(r);
  if (r.status === 'FAIL') failed++;
  const mark = { pass: '✅', FAIL: '❌', record: '📝' }[r.status];
  console.log(`${mark} ${name} ${c.id} ${c.title} (${r.seconds}s)`);
  for (const n of r.notes) console.log(`     · ${n}`);
  if (r.error) console.log(`     ${r.error.split('\n').slice(0, 12).join('\n     ')}`);
  for (const l of r.workerLogs || []) console.log(`     [background] ${l}`);
}

try {
  for (const name of browsers) {
    const exe = findBrowser(name);
    if (!exe) {
      console.log(`⚠️  ไม่พบ ${name} ในเครื่อง (ระบุเองด้วย SCROLLSNAP_${name.toUpperCase()})`);
      failed++;
      continue;
    }
    const queue = cases.filter((c) => !c.browsers || c.browsers.includes(name));
    await Promise.all(
      Array.from({ length: jobs }, async () => {
        for (let c; (c = queue.shift()); ) await runCase(name, exe, c);
      })
    );
  }
} finally {
  server.close();
}

results.sort((a, b) => a.browser.localeCompare(b.browser) || a.id.localeCompare(b.id));
fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(results, null, 2));
const count = (s) => results.filter((r) => r.status === s).length;
console.log(`\nผ่าน ${count('pass')} · ไม่ผ่าน ${count('FAIL')} · บันทึกพฤติกรรม ${count('record')}`);
process.exitCode = failed ? 1 : 0;
