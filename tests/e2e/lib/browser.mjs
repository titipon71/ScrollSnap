// ตัวควบคุมเบราว์เซอร์จริงผ่าน Chrome DevTools Protocol (--remote-debugging-pipe) โดยไม่ใช้ dependency
// ใช้โปรไฟล์ชั่วคราวเสมอ ไม่แตะโปรไฟล์ของผู้ใช้
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const env = process.env;
const CANDIDATES = {
  chrome: [
    env.SCROLLSNAP_CHROME,
    env.ProgramFiles && `${env.ProgramFiles}/Google/Chrome/Application/chrome.exe`,
    env['ProgramFiles(x86)'] && `${env['ProgramFiles(x86)']}/Google/Chrome/Application/chrome.exe`,
    env.LOCALAPPDATA && `${env.LOCALAPPDATA}/Google/Chrome/Application/chrome.exe`,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome'
  ],
  brave: [
    env.SCROLLSNAP_BRAVE,
    env.ProgramFiles && `${env.ProgramFiles}/BraveSoftware/Brave-Browser/Application/brave.exe`,
    env.LOCALAPPDATA && `${env.LOCALAPPDATA}/BraveSoftware/Brave-Browser/Application/brave.exe`,
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/usr/bin/brave-browser'
  ],
  edge: [
    env.SCROLLSNAP_EDGE,
    env['ProgramFiles(x86)'] && `${env['ProgramFiles(x86)']}/Microsoft/Edge/Application/msedge.exe`,
    env.ProgramFiles && `${env.ProgramFiles}/Microsoft/Edge/Application/msedge.exe`,
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/microsoft-edge'
  ]
};

export function findBrowser(name) {
  return (CANDIDATES[name] || []).find((p) => p && fs.existsSync(p)) || null;
}

export class Session {
  constructor(browser, sessionId, targetId) {
    Object.assign(this, { browser, sessionId, targetId });
  }
  send(method, params) {
    return this.browser.send(method, params, this.sessionId);
  }
  /** รัน expression หรือ function (พร้อม argument ที่แปลงเป็น JSON ได้) ในหน้านั้น */
  async eval(fn, ...args) {
    const expression =
      typeof fn === 'function' ? `(${fn})(...${JSON.stringify(args)})` : fn;
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true
    });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    }
    return r.result.value;
  }
  async screenshot(file) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
  }
  detach() {
    return this.browser.send('Target.detachFromTarget', { sessionId: this.sessionId }).catch(() => {});
  }
}

export class Browser {
  static async launch({ exe, args = [], width = 1000, height = 800, dpr = 1 }) {
    const b = new Browser();
    b.workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrollsnap-e2e-'));
    b.downloadDir = path.join(b.workDir, 'downloads');
    fs.mkdirSync(b.downloadDir);
    b.seq = 0;
    b.pending = new Map();
    b.listeners = new Map();
    b.sessions = new Map();
    b.proc = spawn(
      exe,
      [
        '--headless=new',
        '--remote-debugging-pipe',
        '--enable-unsafe-extension-debugging',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--force-color-profile=srgb',
        `--force-device-scale-factor=${dpr}`,
        `--window-size=${width},${height}`,
        `--user-data-dir=${path.join(b.workDir, 'profile')}`,
        ...args,
        'about:blank'
      ],
      { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] }
    );
    b.exited = new Promise((r) => b.proc.once('exit', r));
    b.proc.stdio[3].on('error', () => {});
    let buf = [];
    b.proc.stdio[4].on('data', (chunk) => {
      let start = 0;
      for (let i; (i = chunk.indexOf(0, start)) >= 0; start = i + 1) {
        buf.push(chunk.subarray(start, i));
        b.#receive(JSON.parse(Buffer.concat(buf).toString('utf8')));
        buf = [];
      }
      buf.push(chunk.subarray(start));
    });
    try {
      b.version = (await b.send('Browser.getVersion')).product;
      await b.send('Browser.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: b.downloadDir,
        eventsEnabled: true
      });
    } catch (err) {
      await b.close();
      throw err;
    }
    return b;
  }

  #receive(msg) {
    if (msg.id) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method === 'Target.detachedFromTarget') {
      const sid = msg.params.sessionId;
      for (const [id, p] of this.pending) {
        if (p.sessionId !== sid) continue;
        this.pending.delete(id);
        clearTimeout(p.timer);
        p.reject(new Error(`${p.method}: target closed`));
      }
    }
    for (const l of this.listeners.get(msg.method) || []) l(msg.params, msg.sessionId);
  }

  on(method, listener) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(listener);
  }

  send(method, params = {}, sessionId, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no reply in ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method, sessionId });
      this.proc.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  }

  async targets() {
    return (await this.send('Target.getTargets', { filter: [{}] })).targetInfos;
  }

  async attach(targetId) {
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    return new Session(this, sessionId, targetId);
  }

  /** เปิดแท็บใหม่ (อยู่หน้าสุดเสมอ เว้นแต่ background: true) แล้วรอโหลดเสร็จ */
  async open(url, { background = false, wait = true } = {}) {
    const { targetId } = await this.send('Target.createTarget', { url, background });
    const page = await this.attach(targetId);
    if (wait) {
      await until(() => page.eval('document.readyState === "complete" && location.href !== "about:blank"').catch(() => false), {
        what: `load ${url}`
      });
    }
    return page;
  }

  activate(page) {
    return this.send('Target.activateTarget', { targetId: page.targetId });
  }

  async close() {
    await this.send('Browser.close', {}, undefined, 3000).catch(() => {});
    const done = await Promise.race([this.exited.then(() => true), sleep(5000)]);
    if (!done) this.proc.kill();
    for (const p of this.pending.values()) clearTimeout(p.timer);
    for (let i = 0; i < 10; i++) {
      try {
        fs.rmSync(this.workDir, { recursive: true, force: true });
        break;
      } catch (_) {
        await sleep(300); // Windows: ไฟล์โปรไฟล์ยังถูกล็อกอยู่ชั่วครู่หลังปิด
      }
    }
  }
}

/** รอจนเงื่อนไขเป็นจริง คืนค่าที่ได้ */
export async function until(fn, { timeout = 15000, every = 50, what = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timeout ${timeout} ms: ${what}`);
    await sleep(every);
  }
}
