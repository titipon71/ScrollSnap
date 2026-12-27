/**
 * ScrollSnap Background Service Worker
 * ประสานงานระหว่าง Popup, Content Script และหน้า Preview
 */

let currentSession = {
  isCapturing: false,
  stopRequested: false,
  tabId: null,
  windowId: null,
  progress: 0,
  frameCount: 0,
  inactiveSince: null,
  tabRemoved: false
};

// true ระหว่างช่วงเริ่มแคป (ก่อน currentSession.isCapturing เป็น true) เพื่อกันการเริ่มซ้อน
let startInFlight = false;

const CAPTURE_INTERVAL_MS = 520;
const MAX_FRAMES = 300; // เพดานจำนวนเฟรมต่อการแคป ป้องกัน loop ยาว/หน่วยความจำบวม
const MIN_STEP_HEIGHT = 50; // px ต่ำสุดของความสูงต่อเฟรม
const MIN_GROWTH = 50; // px ที่หน้าต้องยาวขึ้นจึงนับว่าเว็บโหลดเนื้อหาเพิ่ม (ไม่ใช่แค่ขยับเล็กน้อย)
const GROWTH_POLL_MS = 200;
const MAX_STALLS = 5; // จำนวนครั้งติดกันที่ยอมให้หน้ายาวขึ้นหรือเปลี่ยนขนาดโดยยังเลื่อนไปเฟรมใหม่ไม่ได้

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * อัปเดตข้อความ Badge บนไอคอน Extension
 */
async function updateBadge(text, color = '#4F46E5') {
  try {
    await chrome.action.setBadgeBackgroundColor({ color });
    await chrome.action.setBadgeText({ text: text || '' });
  } catch (_) {}
}

/**
 * ส่งข้อความหา Content Script ในแท็บเป้าหมาย
 */
function sendToTab(tabId, payload, timeoutMs = 0) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`CONTENT_TIMEOUT: ${payload.type}`));
      }, timeoutMs);
    }
    chrome.tabs.sendMessage(tabId, payload, (response) => {
      const err = chrome.runtime.lastError;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        reject(new Error(err.message));
      } else {
        resolve(response);
      }
    });
  });
}

/**
 * แคปหน้าจอส่วนที่มองเห็นอยู่ในปัจจุบัน (Visible Tab)
 */
function captureTabImage(windowId) {
  return new Promise((resolve, reject) => {
    chrome.tabs.captureVisibleTab(windowId, { format: 'png' }, (dataUrl) => {
      const err = chrome.runtime.lastError;
      if (err || !dataUrl) {
        reject(new Error(err?.message || 'ไม่สามารถแคปหน้าจอได้'));
      } else {
        resolve(dataUrl);
      }
    });
  });
}

const DEFAULT_ACTION_TITLE = 'ScrollSnap - แคปหน้าจอยาว';
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'file:']);
const STORE_HOSTS = new Set([
  'chromewebstore.google.com',
  'microsoftedge.microsoft.com'
]);

const CAPTURE_MAX_ATTEMPTS = 3;
const CAPTURE_RETRY_BASE_MS = 600;

function isRetryableCaptureError(err) {
  return /MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND|image readback failed/i.test((err && err.message) || '');
}

/**
 * แคปพร้อม retry + exponential backoff เมื่อโดน rate limit ของ captureVisibleTab
 * (หรือ readback ล้มเหลวชั่วคราว) แทนที่จะทิ้งทุกเฟรมเพราะ error ครั้งเดียว
 */
async function captureWithRetry(windowId) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await captureTabImage(windowId);
    } catch (err) {
      if (!isRetryableCaptureError(err) || attempt >= CAPTURE_MAX_ATTEMPTS) {
        throw err;
      }
      await sleep(CAPTURE_RETRY_BASE_MS * 2 ** (attempt - 1));
    }
  }
}

const TAB_WAIT_TIMEOUT_MS = 60000;
const TAB_POLL_MS = 500;
const TAB_RESUME_SETTLE_MS = 300;
const CONTENT_TIMEOUT_MS = 10000;
const TAB_CLOSED_MESSAGE = 'แท็บที่กำลังแคปถูกปิด';
const TAB_TIMEOUT_MESSAGE = 'แท็บที่กำลังแคปไม่ได้แสดงอยู่เกิน 60 วินาที จึงหยุดแคป';

/** นาฬิกาที่ใช้จับเวลาหยุดรอ (แยกเป็นฟังก์ชันเพื่อให้ test แทนที่ได้) */
function now() {
  return Date.now();
}

/**
 * ตัด hash ออกก่อนเทียบ URL (การเปลี่ยน #anchor ไม่ถือว่าเป็นการเปลี่ยนหน้า)
 */
function urlWithoutHash(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.href;
  } catch (_) {
    return url || '';
  }
}

const PAGE_CHANGED_MESSAGE = 'หน้าเว็บเปลี่ยนไประหว่างแคป จึงหยุดแคป';
const WINDOW_CHANGED_MESSAGE = 'ขนาดหน้าต่างหรือการซูมเปลี่ยนไประหว่างแคป จึงหยุดแคป';
const PDF_VIEWER_MESSAGE =
  'หน้า PDF แคปได้เฉพาะส่วนที่เห็นบนจอ หากต้องการทั้งไฟล์ ให้ใช้ปุ่มดาวน์โหลดหรือพิมพ์ของตัวแสดง PDF';
const PING_TIMEOUT_MS = 2000;

/**
 * URL ระหว่างแคปยังเป็น "หน้าเดิม" หรือไม่
 * - http(s): เทียบแค่ origin เพราะหลายเว็บเปลี่ยน path/query ด้วย history.pushState ระหว่างเลื่อน
 *   (การย้ายหน้าจริงภายใน origin เดียวกันตรวจด้วย PING + docToken ใน assertSameDocument แทน
 *   ส่วนการย้ายหน้าในเว็บ SPA ที่ผู้ใช้ทำเอง content.js ตอบมาใน PING และ SCROLL_TO เป็น routeChanged)
 * - scheme อื่น เช่น file: (origin เป็น "null" ทุกไฟล์): เทียบ URL เต็มโดยไม่นับ #hash เหมือนเดิม
 */
function isSameDocumentUrl(current, start) {
  try {
    const a = new URL(current);
    const b = new URL(start);
    if ((a.protocol === 'http:' || a.protocol === 'https:') && a.protocol === b.protocol) {
      return a.origin === b.origin;
    }
  } catch (_) {}
  return urlWithoutHash(current) === urlWithoutHash(start);
}

/**
 * ตรวจว่า content script ที่เตรียมหน้าไว้ยังอยู่ (ยังเป็นเอกสารเดิม)
 * ถ้าหน้าถูกโหลดใหม่/ย้ายหน้า content script จะหายไป → "Receiving end does not exist"
 * timeout หรือ error อื่นไม่ถือเป็นหลักฐานว่าย้ายหน้า (หน้าอาจแค่ช้า) จึงปล่อยผ่าน
 * คืนคำตอบของ PING (undefined ถ้าไม่ได้คำตอบ)
 */
async function assertSameDocument(tabId, expectedToken) {
  let res;
  try {
    res = await sendToTab(tabId, { type: 'PING' }, PING_TIMEOUT_MS);
  } catch (err) {
    // "back/forward cache": หน้าเดิมถูกย้ายเข้า bfcache ระหว่างรอคำตอบ = ผู้ใช้ย้ายไปหน้าอื่นแล้ว
    if (/Receiving end does not exist|Could not establish connection|back\/forward cache/i.test((err && err.message) || '')) {
      throw new Error(PAGE_CHANGED_MESSAGE);
    }
    return undefined;
  }
  // routeChanged: ผู้ใช้ย้ายหน้าในเว็บ SPA (เอกสารเดิม token เดิม แต่เนื้อหาเป็นอีกหน้า) — ดู content.js: watchUserNavigation
  if (res && res.ok && (res.token !== expectedToken || res.routeChanged)) {
    throw new Error(PAGE_CHANGED_MESSAGE);
  }
  return res;
}

/** ความกว้างหรือ DPR เปลี่ยน = หน้าเว็บจัดหน้าใหม่ เนื้อหาไม่อยู่ตำแหน่งเดียวกับเฟรมก่อนหน้าแล้ว */
function isReflowed(size, startSize) {
  return Boolean(size && startSize) && (size.width !== startSize.width || size.dpr !== startSize.dpr);
}

/** error ชั่วคราวระหว่างผู้ใช้ลากแท็บ/สร้างหน้าต่างใหม่ — ถือว่า "ยังไม่พร้อม" ไม่ใช่ error ร้ายแรง */
function isTransientTabError(err) {
  return /Tabs cannot be edited right now|user may be dragging|No window with id/i.test((err && err.message) || '');
}

/**
 * อ่านสถานะแท็บเป้าหมาย: คืน { tab, visible }
 * visible = แท็บ active ในหน้าต่างของมัน และหน้าต่างนั้น focus อยู่และไม่ถูก minimize
 * ถ้าแท็บถูกปิดจะ throw ด้วยข้อความภาษาไทย TAB_CLOSED_MESSAGE
 */
async function getTargetTabState(tabId) {
  if (currentSession.tabRemoved) throw new Error(TAB_CLOSED_MESSAGE);

  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (err) {
    if (isTransientTabError(err)) return { tab: null, visible: false };
    throw new Error(TAB_CLOSED_MESSAGE);
  }

  let win;
  try {
    win = await chrome.windows.get(tab.windowId);
  } catch (err) {
    return { tab, visible: false };
  }

  currentSession.windowId = tab.windowId; // ติดตามกรณีลากแท็บไปหน้าต่างใหม่
  const visible = Boolean(tab.active) && win.state !== 'minimized' && win.focused !== false;
  return { tab, visible };
}

/**
 * เริ่มนับเวลาหยุดรอ (ครั้งแรกที่ตรวจพบว่าแท็บไม่แสดง) และแสดง ⏸
 * เรียกได้จากหลายที่ (guard, capture ล้มเหลว, event onActivated/onFocusChanged) — นับจากครั้งแรกเท่านั้น
 */
async function markPaused() {
  if (!currentSession.isCapturing) return;
  if (currentSession.inactiveSince == null) {
    currentSession.inactiveSince = now();
  }
  await updateBadge('⏸', '#F59E0B');
  try {
    await chrome.action.setTitle({
      title: `${DEFAULT_ACTION_TITLE}\n⏸ หยุดชั่วคราว: กลับมาที่แท็บนี้เพื่อแคปต่อ (หยุดอัตโนมัติหลัง 60 วินาที)`
    });
  } catch (_) {}
}

async function markResumed() {
  if (currentSession.inactiveSince == null) return false;
  currentSession.inactiveSince = null;
  await updateBadge(`${currentSession.progress}%`, '#4F46E5');
  try {
    await chrome.action.setTitle({ title: DEFAULT_ACTION_TITLE });
  } catch (_) {}
  return true;
}

/**
 * captureVisibleTab จับ "แท็บที่ active" ของหน้าต่าง ไม่ใช่ tab.id ที่เราคุมอยู่
 * จึงต้องแน่ใจก่อนแคปทุกเฟรมว่าแท็บเป้าหมายกำลังแสดงอยู่ มิฉะนั้นภาพจะปนจากแท็บอื่น
 *
 * - แท็บไม่ active / หน้าต่างไม่ focus / ถูก minimize: หยุดรอ (badge ⏸ + tooltip)
 *   นับเวลาจาก currentSession.inactiveSince (ครั้งแรกที่ตรวจพบ) และหยุดแคปเมื่อครบ 60 วินาทีพอดี
 * - URL เปลี่ยน (ไม่นับ hash): throw เพราะเฟรมที่เหลือจะเป็นคนละหน้า
 * - แท็บถูกปิด: throw TAB_CLOSED_MESSAGE
 * - ผู้ใช้สั่งหยุด: คืน null
 * คืน tab object ล่าสุดเมื่อพร้อมแคป
 */
async function ensureTargetTabActive(tabId, startUrl) {
  while (!currentSession.stopRequested) {
    const { tab, visible } = await getTargetTabState(tabId);

    if (tab && !isSameDocumentUrl(tab.url, startUrl)) {
      throw new Error(PAGE_CHANGED_MESSAGE);
    }

    if (visible) {
      if (await markResumed()) {
        // รอให้แท็บวาดภาพใหม่หลังสลับกลับมาก่อนแคป
        await sleep(TAB_RESUME_SETTLE_MS);
        continue; // ตรวจซ้ำหลังรอ เผื่อผู้ใช้สลับออกไปอีก
      }
      return tab;
    }

    await markPaused();
    const remaining = TAB_WAIT_TIMEOUT_MS - (now() - currentSession.inactiveSince);
    if (remaining <= 0) {
      throw new Error(TAB_TIMEOUT_MESSAGE);
    }
    await sleep(Math.min(TAB_POLL_MS, remaining));
  }
  return null;
}

/**
 * แคป 1 เฟรมโดยรับประกันว่ามาจากแท็บเป้าหมาย: ตรวจก่อนแคป และตรวจซ้ำหลังแคป
 * - ถ้าระหว่างแคปผู้ใช้สลับแท็บ จะทิ้งภาพนั้นแล้วเข้าสู่โหมดหยุดรอ (รวมถึงสลับไปแล้วกลับมาทันก่อนแคปเสร็จ:
 *   onActivated/onFocusChanged ตั้ง inactiveSince ไว้ และจะถูกล้างใน ensureTargetTabActive เท่านั้น)
 * - ถ้า captureVisibleTab ล้มเหลวเพราะแท็บเพิ่งถูกสลับ (เช่น แท็บใหม่เป็นหน้า chrome://newtab
 *   ที่แคปไม่ได้) ให้ถือเป็นการหยุดรอ ไม่ใช่ error ร้ายแรง
 * คืน { dataUrl, windowSize } (windowSize = ขนาดหน้าต่างตอนแคป) หรือ null เมื่อผู้ใช้สั่งหยุด
 */
async function captureFrameFromTargetTab(tabId, startUrl, docToken) {
  while (!currentSession.stopRequested) {
    const tab = await ensureTargetTabActive(tabId, startUrl);
    if (!tab) return null;

    let dataUrl;
    try {
      dataUrl = await captureWithRetry(tab.windowId);
    } catch (err) {
      const state = await getTargetTabState(tabId);
      if (!state.visible) {
        await markPaused();
        continue;
      }
      throw err;
    }

    const after = await getTargetTabState(tabId);
    if (!after.visible || !after.tab || after.tab.windowId !== tab.windowId) {
      // สลับแท็บ/ย้ายหน้าต่างระหว่างแคป → ทิ้งเฟรมนี้ แล้วหยุดรอ
      await markPaused();
      continue;
    }
    // ภาพนี้ต้องมาจากเอกสารเดิม (ไม่ใช่หน้าใหม่ใน origin เดียวกันที่โหลดมาแทน) มิฉะนั้นทิ้งเฟรมนี้
    const page = await assertSameDocument(tabId, docToken);
    if (currentSession.inactiveSince != null) continue; // สลับไปแล้วกลับมา: ภาพอาจเป็นของแท็บอื่น
    return { dataUrl, windowSize: page && page.windowSize };
  }
  return null;
}

/**
 * ส่ง SCROLL_TO พร้อม timeout: ถ้าหน้าเว็บไม่ตอบ (เช่น แท็บถูกซ่อนจน requestAnimationFrame ไม่ทำงาน)
 * ให้รอแท็บกลับมาแสดงแล้วลองใหม่ 1 ครั้ง แทนที่จะค้างตลอดไป
 * คืน null เมื่อผู้ใช้สั่งหยุดระหว่างรอ
 */
async function scrollTargetTab(tabId, startUrl, docToken, payload) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await sendToTab(tabId, payload, CONTENT_TIMEOUT_MS);
    } catch (err) {
      if (!(await tabExists(tabId))) throw new Error(TAB_CLOSED_MESSAGE);
      if (/CONTENT_TIMEOUT/.test(err.message) && attempt === 0) {
        const tab = await ensureTargetTabActive(tabId, startUrl);
        if (!tab) return null;
        continue;
      }
      // หน้าถูกแทนที่ก่อนส่งหรือระหว่างรอคำตอบ → แจ้งว่า "หน้าเว็บเปลี่ยนไป" แทน "ไม่ตอบสนอง"
      if (/message (port|channel) closed|Receiving end does not exist/i.test(err.message)) {
        await assertSameDocument(tabId, docToken);
      }
      throw err;
    }
  }
}

async function tabExists(tabId) {
  if (currentSession.tabRemoved) return false;
  try {
    await chrome.tabs.get(tabId);
    return true;
  } catch (err) {
    return !/No tab with id/i.test((err && err.message) || '');
  }
}

// ตรวจจับการสลับแท็บ/หน้าต่าง/ปิดแท็บทันที (ไม่ต้องรอถึงเฟรมถัดไป) เพื่อให้ badge ⏸ แสดงทันที
// (listener เดียวกันใช้ล้าง badge "!" ที่ค้างอยู่เมื่อผู้ใช้กลับมาที่แท็บที่เกิดเหตุ — ดู showErrorFeedback)
chrome.tabs.onActivated?.addListener(({ tabId, windowId }) => {
  if (captureInProgress()) {
    if (windowId === currentSession.windowId && tabId !== currentSession.tabId) markPaused();
    return;
  }
  return maybeClearPendingError({ tabId, windowId });
});

chrome.windows?.onFocusChanged?.addListener((windowId) => {
  if (captureInProgress()) {
    if (windowId !== currentSession.windowId) markPaused();
    return;
  }
  if (windowId == null || windowId < 0) return; // WINDOW_ID_NONE = ไปแอปอื่น
  return maybeClearPendingError({ windowId });
});

chrome.tabs.onRemoved?.addListener((tabId, removeInfo) => {
  pruneCaptures(tabId); // อาจเป็นแท็บ Preview ที่ถูกปิดก่อนต่อภาพเสร็จ
  if (currentSession.isCapturing && tabId === currentSession.tabId) {
    currentSession.tabRemoved = true;
    return;
  }
  return markPendingErrorTabClosed(tabId, removeInfo && removeInfo.windowId);
});

/**
 * ตรวจสอบว่า URL ของแท็บสามารถรัน Content Script ได้หรือไม่
 * ใช้ allowlist ของ protocol (http/https/file) จึงครอบคลุม chrome://, edge://, brave://,
 * view-source:, devtools://, chrome-extension://, chrome-untrusted://, about:, data: ฯลฯ โดยอัตโนมัติ
 * และ parse ด้วย URL เพื่อไม่ให้ query string ที่บังเอิญมีชื่อ Web Store ถูกตีว่า restricted
 */
function isRestrictedUrl(url = '') {
  if (!url) return true;

  let parsed;
  try {
    parsed = new URL(url);
  } catch (_) {
    return true;
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) return true;
  if (parsed.protocol === 'file:') return false;

  const host = parsed.hostname.toLowerCase();
  if (STORE_HOSTS.has(host)) return true;
  if (host === 'chrome.google.com' && parsed.pathname.startsWith('/webstore')) return true;
  if (host === 'microsoftedge.microsoft.com' && parsed.pathname.startsWith('/addons')) return true;
  return false;
}

const FILE_ACCESS_MESSAGE =
  'ส่วนขยายยังไม่ได้รับสิทธิ์เข้าถึงไฟล์ในเครื่อง (file://) กรุณาเปิด "Allow access to file URLs" (อนุญาตให้เข้าถึง URL ของไฟล์) ที่หน้ารายละเอียดส่วนขยายใน chrome://extensions แล้วรีเฟรชหน้านี้';

const FILE_ACCESS_UNKNOWN_URL_MESSAGE =
  'ไม่สามารถอ่านที่อยู่ของหน้านี้ได้ ถ้าเป็นไฟล์ในเครื่อง (file://) กรุณาเปิด "Allow access to file URLs" (อนุญาตให้เข้าถึง URL ของไฟล์) ที่หน้ารายละเอียดส่วนขยายใน chrome://extensions แล้วรีเฟรชหน้านี้ — ถ้าเป็นหน้าระบบของเบราว์เซอร์ (chrome://, brave:// ฯลฯ) จะไม่สามารถแคปได้';

/**
 * ตรวจสิทธิ์ "Allow access to file URLs" (ค่าเริ่มต้นปิด) รองรับทั้งแบบ callback และ Promise
 * ถ้า API ไม่มี (เช่นใน test) ถือว่าอนุญาต
 */
function isFileSchemeAccessAllowed() {
  return new Promise((resolve) => {
    try {
      if (!chrome.extension || typeof chrome.extension.isAllowedFileSchemeAccess !== 'function') {
        resolve(true);
        return;
      }
      const maybePromise = chrome.extension.isAllowedFileSchemeAccess((allowed) => resolve(Boolean(allowed)));
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then((allowed) => resolve(Boolean(allowed)), () => resolve(true));
      }
    } catch (_) {
      resolve(true);
    }
  });
}

/**
 * ตรวจก่อนเริ่มแคปว่าหน้านี้แคปได้หรือไม่ คืนข้อความ error ภาษาไทย หรือ null ถ้าแคปได้
 * หมายเหตุ: เมื่อปิด "Allow access to file URLs" Chrome ไม่เปิดเผย tab.url ของหน้า file://
 * ให้ส่วนขยาย (activeTab ไม่ครอบคลุม file scheme) เดิมจึงเห็น URL ว่างแล้วตอบว่าเป็นหน้า restricted
 */
async function getStartupBlocker(tab) {
  const url = tab.url || '';
  if (!url || url.startsWith('file:')) {
    const allowed = await isFileSchemeAccessAllowed();
    if (!allowed) {
      return url ? FILE_ACCESS_MESSAGE : FILE_ACCESS_UNKNOWN_URL_MESSAGE;
    }
  }
  if (isRestrictedUrl(url)) return RESTRICTED_PAGE_MESSAGE;
  return null;
}

const RESTRICTED_PAGE_MESSAGE =
  'ไม่สามารถแคปหน้าระบบของเบราว์เซอร์ (chrome://, brave://, view-source: ฯลฯ) หรือหน้า Web Store ได้ กรุณาลองบนหน้าเว็บทั่วไป';

const GENERIC_ERROR_MESSAGE = 'เกิดข้อผิดพลาดที่ไม่คาดคิดระหว่างแคปหน้าจอ กรุณารีเฟรชหน้าเว็บแล้วลองอีกครั้ง';
const THAI_TEXT = /[\u0E00-\u0E7F]/;

/**
 * แปลข้อความ error ภาษาอังกฤษของ Chrome เป็นข้อความภาษาไทยที่ผู้ใช้เข้าใจ
 * - ข้อความที่เป็นภาษาไทยอยู่แล้ว (ข้อความของเราเอง) ส่งต่อตามเดิม
 * - ข้อความภาษาอังกฤษที่ไม่รู้จัก → ข้อความไทยทั่วไป (ข้อความดิบเขียนลง console เพื่อ debug)
 */
function friendlyError(err) {
  const raw = (err && err.message) || String(err || '');

  if (!raw) return GENERIC_ERROR_MESSAGE;
  if (THAI_TEXT.test(raw)) return raw;

  if (/file:\/\/\/?.*(permission|access)|Cannot access contents of url "file:/i.test(raw)) {
    return FILE_ACCESS_MESSAGE;
  }
  if (/extensions gallery cannot be scripted|cannot access a chrome(-extension)?:\/\/|Cannot access contents of url "(chrome|edge|brave|about|devtools|view-source|chrome-extension|chrome-untrusted)/i.test(raw)) {
    return RESTRICTED_PAGE_MESSAGE;
  }
  if (/Cannot access contents of (the )?(page|url)|activeTab|Missing host permission/i.test(raw)) {
    return 'ไม่มีสิทธิ์เข้าถึงหน้านี้ กรุณาคลิกไอคอนส่วนขยายบนแท็บนี้อีกครั้ง หรือรีเฟรชหน้าเว็บแล้วลองใหม่';
  }
  if (/No tab with id|tab was closed/i.test(raw)) {
    return TAB_CLOSED_MESSAGE;
  }
  if (/Tabs cannot be edited right now|user may be dragging/i.test(raw)) {
    return 'กำลังลากหรือย้ายแท็บอยู่ กรุณาลองใหม่อีกครั้ง';
  }
  // ผู้ใช้ย้ายไปหน้าอื่นระหว่างรอคำตอบ: Chrome เก็บหน้าเดิมไว้ใน bfcache แล้วตัดช่องสื่อสาร
  if (/back\/forward cache/i.test(raw)) {
    return PAGE_CHANGED_MESSAGE;
  }
  if (/CONTENT_TIMEOUT/.test(raw)) {
    return 'หน้าเว็บไม่ตอบสนอง กรุณารีเฟรชหน้าเว็บแล้วลองอีกครั้ง';
  }
  if (/Receiving end does not exist|Could not establish connection|message port closed|message channel closed before a response/i.test(raw)) {
    // ถ้าแท็บถูกปิดจริง startFullPageCapture จะเปลี่ยนเป็น TAB_CLOSED_MESSAGE ก่อนถึงตรงนี้
    return 'หน้าเว็บถูกโหลดใหม่หรือไม่ตอบสนอง กรุณารีเฟรชหน้าเว็บแล้วลองอีกครั้ง';
  }
  if (/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/i.test(raw)) {
    return 'แคปภาพถี่เกินข้อจำกัดของเบราว์เซอร์ กรุณาลองใหม่อีกครั้ง';
  }
  if (/No window with id|window was closed/i.test(raw)) {
    return 'หน้าต่างเบราว์เซอร์ที่กำลังแคปถูกปิด';
  }

  console.warn('ScrollSnap: unmapped error', raw);
  return GENERIC_ERROR_MESSAGE;
}

/**
 * ข้อความ error สุดท้ายที่แสดงให้ผู้ใช้: ถ้าแท็บเป้าหมายหายไปแล้ว (onRemoved หรือ tabs.get ไม่เจอ)
 * ให้ตอบว่าแท็บถูกปิดเสมอ ไม่ว่า error ดิบจะเป็นอะไร (เช่น "message channel closed...")
 */
async function describeCaptureError(err, tabId) {
  if (tabId != null && (currentSession.tabRemoved || !(await tabExists(tabId)))) {
    return TAB_CLOSED_MESSAGE;
  }
  return friendlyError(err);
}

// ---------------------------------------------------------------------------
// การแจ้ง error ผ่าน badge "!" + tooltip ที่ "ค้างไว้จนกว่าผู้ใช้จะเห็น"
//
// badge ทั้งหมดของ ScrollSnap เป็นแบบ global (setBadgeText/setTitle ไม่ระบุ tabId) จึงเห็นได้จากทุกแท็บ
// และไม่มีค่า per-tab มาทับ — การล้างจึงล้างที่ global อย่างเดียว (ไม่ตั้งค่า per-tab เพราะค่า '' ของแท็บ
// จะไปบัง badge global ของแท็บนั้นในครั้งถัดไป)
//
// ล้าง badge เมื่อ:
//   1. ผู้ใช้กลับไปที่แท็บที่เกิดเหตุ (tabs.onActivated ของแท็บนั้น หรือ focus หน้าต่างที่แท็บนั้น active อยู่)
//   2. ถ้าแท็บนั้นถูกปิดไปแล้ว: เมื่อผู้ใช้ activate แท็บใดก็ได้ / focus ในหน้าต่างเดิม
//      (ถ้าหน้าต่างเดิมถูกปิดด้วย: แท็บหรือหน้าต่างใดก็ได้)
//   3. ผู้ใช้คลิกไอคอน (popup เปิด → GET_STATUS ส่งข้อความไปแสดงใน popup แล้วล้าง)
//   4. เริ่มแคปครั้งใหม่
// เหตุการณ์ภายใน ERROR_CLEAR_GRACE_MS หลังแสดง error จะไม่นับ เพราะ Chrome activate แท็บข้างเคียง
// เองทันทีตอนปิดแท็บ (อาจมาถึงหลังเราตั้ง error) ซึ่งไม่ได้แปลว่าผู้ใช้เห็นแล้ว
// สถานะเก็บใน chrome.storage.session เพื่อให้ยังล้างได้ถูกต้องหลัง service worker ถูกปลุกใหม่
// (ตัว badge/tooltip เองเบราว์เซอร์เก็บไว้ให้อยู่แล้วแม้ service worker จะหยุด)
// ---------------------------------------------------------------------------
const PENDING_ERROR_KEY = 'pendingError';

/**
 * กำลังแคปเฟรมอยู่จริง — ไม่นับช่วงหลังจบลูป (บันทึกเฟรม/เปิดแท็บ Preview: finishing)
 * และช่วงเก็บกวาดหลังแสดง error แล้ว (errorShown) เพราะการสลับแท็บช่วงนั้นไม่ใช่การ "หยุดรอ"
 */
function captureInProgress() {
  return currentSession.isCapturing && !currentSession.errorShown && !currentSession.finishing;
}
const ERROR_CLEAR_GRACE_MS = 1000;
let pendingErrorCache; // undefined = ยังไม่ได้โหลดจาก storage (เช่น หลัง service worker เริ่มใหม่)

async function loadPendingError() {
  if (pendingErrorCache !== undefined) return pendingErrorCache;
  await recovery; // อาจตั้ง error ของการแคปที่ถูกขัดจังหวะ (service worker เพิ่งเริ่มใหม่)
  if (pendingErrorCache !== undefined) return pendingErrorCache;
  try {
    const stored = await chrome.storage.session?.get(PENDING_ERROR_KEY);
    pendingErrorCache = (stored && stored[PENDING_ERROR_KEY]) || null;
  } catch (_) {
    pendingErrorCache = null;
  }
  return pendingErrorCache;
}

async function savePendingError(value) {
  pendingErrorCache = value || null;
  try {
    if (value) {
      await chrome.storage.session?.set({ [PENDING_ERROR_KEY]: value });
    } else {
      await chrome.storage.session?.remove(PENDING_ERROR_KEY);
    }
  } catch (_) {}
}

function errorTooltip(message, tabTitle) {
  const where = tabTitle ? `กลับไปที่แท็บ "${tabTitle}"` : 'กลับไปที่แท็บเดิม';
  return `${DEFAULT_ACTION_TITLE}\n⚠️ ${message}\n(${where} หรือคลิกไอคอนเพื่อปิดการแจ้งเตือนนี้)`;
}

/**
 * แสดงข้อผิดพลาดแบบไม่ต้องพึ่ง popup: badge "!" + tooltip ของไอคอน (ใช้กับคีย์ลัดและข้อผิดพลาดกลางทาง)
 * target: { tabId, windowId, tabClosed, tabTitle } = แท็บที่ผู้ใช้ต้องกลับไปดู
 */
async function showErrorFeedback(message, target = {}) {
  await savePendingError({
    message,
    tabId: target.tabId ?? null,
    windowId: target.windowId ?? null,
    tabClosed: Boolean(target.tabClosed),
    tabTitle: target.tabClosed ? '' : target.tabTitle || '',
    shownAt: now()
  });
  await updateBadge('!', '#EF4444');
  try {
    await chrome.action.setTitle({ title: errorTooltip(message, target.tabClosed ? '' : target.tabTitle) });
  } catch (_) {}
}

/** ล้าง badge "!" + tooltip (ไม่ทำอะไรถ้าไม่มี error ค้าง เพื่อไม่ไปลบ badge ความคืบหน้า) */
async function clearErrorFeedback() {
  const pending = await loadPendingError();
  if (!pending) return false;
  await savePendingError(null);
  if (captureInProgress()) return true; // badge ตอนนี้เป็นของการแคปใหม่
  await updateBadge('');
  try {
    await chrome.action.setTitle({ title: DEFAULT_ACTION_TITLE });
  } catch (_) {}
  return true;
}

/** ผู้ใช้ "เห็น" error แล้วหรือยัง จากเหตุการณ์ { tabId } (onActivated) หรือ { windowId } (onFocusChanged) */
async function isPendingErrorSeen(pending, { tabId = null, windowId = null }) {
  if (pending.tabId != null && !pending.tabClosed) {
    if (tabId != null) return tabId === pending.tabId;
    try {
      const tab = await chrome.tabs.get(pending.tabId);
      return Boolean(tab.active) && tab.windowId === windowId;
    } catch (_) {
      // แท็บหายไปแล้ว → ใช้กฎของแท็บที่ถูกปิดด้านล่าง
    }
  }
  if (pending.windowId == null || windowId === pending.windowId) return true;
  try {
    await chrome.windows.get(pending.windowId);
    return false; // หน้าต่างเดิมยังอยู่ รอให้ผู้ใช้กลับไปที่หน้าต่างนั้น
  } catch (_) {
    return true; // หน้าต่างเดิมถูกปิด → แท็บ/หน้าต่างใดก็ได้
  }
}

// ---------------------------------------------------------------------------
// การแคปที่ถูกขัดจังหวะเพราะ service worker หยุดกลางทาง
//
// currentSession และเฟรมอยู่ในหน่วยความจำ จึงหายไปพร้อม service worker ส่วนหน้าเว็บคืนสภาพเองเมื่อ port หลุด
// (content.js: watchBackground) เหลือแค่ badge ที่ค้างอยู่ที่ % เดิม จึงจดไว้ใน chrome.storage.session ว่ากำลังแคป
// service worker ตัวถัดไปที่เจอบันทึกนี้ตอนเริ่มทำงาน = ตัวก่อนหยุดไปก่อนแคปจบ
// ---------------------------------------------------------------------------
const ACTIVE_CAPTURE_KEY = 'activeCapture';
const INTERRUPTED_MESSAGE = 'การแคปหยุดกลางทางเพราะส่วนขยายหยุดทำงาน กรุณาแคปใหม่อีกครั้ง';
let recovery = Promise.resolve();

async function saveActiveCapture(value) {
  try {
    if (value) {
      await chrome.storage.session?.set({ [ACTIVE_CAPTURE_KEY]: value });
    } else {
      await chrome.storage.session?.remove(ACTIVE_CAPTURE_KEY);
    }
  } catch (_) {}
}

/** เรียกครั้งเดียวตอน service worker เริ่มทำงาน (ท้ายไฟล์) */
async function recoverInterruptedCapture() {
  let interrupted;
  try {
    const stored = await chrome.storage.session?.get(ACTIVE_CAPTURE_KEY);
    interrupted = stored && stored[ACTIVE_CAPTURE_KEY];
  } catch (_) {}
  if (!interrupted) return;
  await saveActiveCapture(null);
  await showErrorFeedback(INTERRUPTED_MESSAGE, interrupted);
}

async function maybeClearPendingError(event) {
  const pending = await loadPendingError();
  if (!pending || captureInProgress()) return false;
  if (now() - (pending.shownAt || 0) < ERROR_CLEAR_GRACE_MS) return false;
  if (!(await isPendingErrorSeen(pending, event))) return false;
  return clearErrorFeedback();
}

async function markPendingErrorTabClosed(tabId, windowId) {
  const pending = await loadPendingError();
  if (!pending || pending.tabId !== tabId || pending.tabClosed) return;
  await savePendingError({
    ...pending,
    tabClosed: true,
    windowId: windowId ?? pending.windowId
  });
}

/**
 * กระบวนการหลักในการแคปหน้าจอยาวทีละเฟรม
 */
/**
 * meta.popup = true เมื่อเริ่มจาก popup: error ตอนเริ่มจะแสดงใน popup ที่เปิดรออยู่แล้ว จึงไม่ตั้ง badge ค้าง
 */
async function startFullPageCapture(tab, options = {}, onStarted = () => {}, meta = {}) {
  // ตรวจแบบ synchronous ก่อน await ใดๆ: กันการเริ่มซ้อน (กดคีย์ลัดรัว / popup + คีย์ลัด)
  if (currentSession.isCapturing || (startInFlight && !meta.lockHeld)) {
    const response = { ok: false, error: 'กำลังแคปหน้าจออยู่แล้ว' };
    onStarted(response);
    return response;
  }

  startInFlight = true;
  try {
    const blocker = await getStartupBlocker(tab);
    if (blocker) {
      const response = { ok: false, error: blocker };
      onStarted(response);
      // ไม่ได้เริ่มจาก popup (คีย์ลัด) → ไม่มีที่แสดงข้อความ จึงแจ้งผ่าน badge "!" ที่นี่ที่เดียว
      // (error ระหว่างเริ่มหลังจากนี้ runCaptureSession แจ้งเองใน catch)
      if (!meta.popup) {
        await showErrorFeedback(blocker, { tabId: tab.id, windowId: tab.windowId, tabTitle: tab.title });
      }
      return response;
    }

    // เริ่มแคปใหม่ = ล้าง error เก่าที่ค้างอยู่ (ทำก่อนตั้ง isCapturing เพื่อให้ badge/tooltip ถูกล้างจริง)
    await clearErrorFeedback();

    currentSession = {
      isCapturing: true,
      stopRequested: false,
      tabId: tab.id,
      windowId: tab.windowId,
      progress: 0,
      frameCount: 0,
      inactiveSince: null,
      tabRemoved: false,
      errorShown: false,
      finishing: false
    };
  } finally {
    // ปลดล็อกเมื่อ isCapturing = true แล้ว (ล็อกนั้นกันต่อเอง) หรือเมื่อ return ก่อนเวลา
    startInFlight = false;
  }

  await saveActiveCapture({ tabId: tab.id, windowId: tab.windowId, tabTitle: tab.title });
  return runCaptureSession(tab, options, onStarted, meta);
}

// ---------------------------------------------------------------------------
// ข้อมูลเฟรมที่ส่งให้หน้า Preview
//
// แต่ละการแคปมี key ของตัวเอง (capture:<id>) และส่ง id ไปใน URL ของแท็บ Preview: Preview ของครั้งก่อนที่ยังต่อภาพ
// ไม่เสร็จจึงไม่ไปอ่านหรือลบข้อมูลของครั้งใหม่ หน้า Preview ลบ key ของตัวเองเมื่อต่อภาพจบ
// ถ้าแท็บถูกปิดก่อนหน้านั้น (หรือเบราว์เซอร์ปิด) pruneCaptures จะลบให้ ภาพหน้าจอจึงไม่ค้างอยู่ในเครื่อง
// ---------------------------------------------------------------------------
const CAPTURE_KEY_PREFIX = 'capture:'; // ต้องตรงกับ preview.js
const CAPTURE_INDEX_KEY = 'captureKeys'; // รายชื่อ key ที่อาจยังอยู่ (อ่านทั้ง storage เพื่อหาเองจะโหลดภาพทั้งหมดเข้าหน่วยความจำ)
const LEGACY_CAPTURE_KEY = 'latestCaptureData'; // key เดียวที่เวอร์ชันก่อนใช้
let captureStoreQueue = Promise.resolve();

/** งานที่แก้รายชื่อ key ต้องทำทีละงาน มิฉะนั้นจะเขียนทับกัน */
function queueCaptureStore(task) {
  const run = captureStoreQueue.then(task);
  captureStoreQueue = run.catch(() => {});
  return run;
}

async function readCaptureKeys() {
  const stored = await chrome.storage.local.get(CAPTURE_INDEX_KEY);
  return (stored && stored[CAPTURE_INDEX_KEY]) || [];
}

/** ลบข้อมูลการแคปที่ไม่มีแท็บ Preview เปิดอยู่แล้ว (closedTabId = แท็บที่เพิ่งถูกปิด) */
function pruneCaptures(closedTabId = null) {
  return queueCaptureStore(async () => {
    const keys = await readCaptureKeys();
    if (keys.length === 0) return;
    const tabs = await chrome.tabs.query({});
    const openUrls = tabs.filter((tab) => tab.id !== closedTabId).map((tab) => tab.url || tab.pendingUrl || '');
    const isOpen = (key) => openUrls.some((url) => url === previewUrl(key));
    const unused = keys.filter((key) => !isOpen(key));
    if (unused.length === 0) return;
    await chrome.storage.local.remove(unused);
    await chrome.storage.local.set({ [CAPTURE_INDEX_KEY]: keys.filter(isOpen) });
  }).catch((err) => console.warn('ไม่สามารถล้างข้อมูลการแคปเก่าได้', err));
}

function previewUrl(key) {
  return chrome.runtime.getURL(`preview/preview.html?capture=${key.slice(CAPTURE_KEY_PREFIX.length)}`);
}

/**
 * บันทึกเฟรมลง chrome.storage.local แล้วเปิดแท็บ Preview (ใช้ทั้งตอนแคปครบและตอนล้มกลางทาง)
 * metrics = ค่าที่วัดตอนแคปเฟรมแรก (หน้า Preview หาอัตราส่วนภาพต่อหน้าเว็บจากเฟรมแรก)
 */
async function saveAndOpenPreview({ pageTitle, pageUrl, metrics, truncatedReason, frames }) {
  const key = `${CAPTURE_KEY_PREFIX}${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  await queueCaptureStore(async () => {
    const keys = await readCaptureKeys();
    await chrome.storage.local.set({
      [CAPTURE_INDEX_KEY]: [...keys, key],
      [key]: {
        createdAt: Date.now(),
        pageTitle,
        pageUrl,
        targetType: metrics.targetType,
        viewportWidth: metrics.viewportWidth,
        viewportHeight: metrics.viewportHeight,
        dpr: metrics.dpr,
        truncatedReason,
        frames
      }
    });
    try {
      await chrome.tabs.create({ url: previewUrl(key) });
    } catch (err) {
      await chrome.storage.local.remove(key);
      throw err;
    }
  });

  setTimeout(async () => {
    if (!currentSession.isCapturing && !(await loadPendingError())) updateBadge('');
  }, 1500);
}

/**
 * ถึงท้ายหน้าแล้ว: เว็บแบบ infinite scroll อาจกำลังโหลดเนื้อหาเพิ่ม รอดูว่าหน้ายาวขึ้นหรือไม่
 * (content.js เป็นคนบอกว่าควรรอต่อไหม: หน้าที่ไม่มีปฏิกิริยาใดหลังเลื่อนจะรอไม่เกิน ~1 วินาที)
 */
async function hasMoreContent(tabId, totalHeight) {
  while (!currentSession.stopRequested) {
    let res;
    try {
      res = await sendToTab(tabId, { type: 'MEASURE' }, PING_TIMEOUT_MS);
    } catch (_) {
      return false; // แท็บถูกปิด/ย้ายหน้า/ไม่ตอบ: ได้ภาพครบเท่าที่หน้าเคยมีแล้ว
    }
    if (!res || !res.ok) return false;
    if (res.totalHeight >= totalHeight + MIN_GROWTH) return true;
    if (!res.mayStillGrow) return false;
    await sleep(GROWTH_POLL_MS);
  }
  return false;
}

/**
 * ลูปแคปจริง เรียกหลัง startFullPageCapture ตั้ง currentSession แล้วเท่านั้น
 */
async function runCaptureSession(tab, options, onStarted, meta) {
  const hideSticky = options.hideSticky !== false;
  const maxHeightLimit = Number(options.maxHeight) || 20000;

  let startupResponseSent = false;
  let pagePrepared = false;
  // อยู่นอก try เพื่อให้ catch ใช้เฟรมที่แคปได้แล้วเปิด Preview ได้เมื่อแคปล้มกลางทาง
  const frames = [];
  let metrics = null;
  let firstFrameMetrics = null;
  let pageTitle = '';
  let pageUrl = '';
  try {
    await updateBadge('0%', '#4F46E5');

    // 1. Inject content.js ลงในแท็บ
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content.js']
    });

    // 2. สั่งเตรียมหน้าเว็บและเลื่อนไปบนสุด
    pagePrepared = true;
    const prepRes = await sendToTab(tab.id, { type: 'PREPARE_PAGE', hideFixed: hideSticky }, CONTENT_TIMEOUT_MS);
    if (!prepRes || !prepRes.ok) {
      throw new Error(prepRes?.error || 'ไม่สามารถเตรียมหน้าเว็บสำหรับการแคปได้');
    }

    onStarted({ ok: true, started: true });
    startupResponseSent = true;

    metrics = prepRes.info;
    pageTitle = metrics.pageTitle;
    pageUrl = metrics.pageUrl;
    const docToken = metrics.docToken;
    let truncatedReason = metrics.isPdfViewer ? PDF_VIEWER_MESSAGE : null;

    if (metrics.stepHeight < MIN_STEP_HEIGHT) {
      throw new Error(`พื้นที่เลื่อนที่มองเห็นเล็กเกินไป (${Math.round(metrics.stepHeight)} px) ไม่สามารถแคปได้`);
    }

    // รอให้หน้าเว็บเลื่อนขึ้นบนสุดและแสดงผลนิ่งก่อนแคปเฟรมแรก
    await sleep(350);

    const startSize = metrics.windowSize;
    let currentScrollTop = metrics.scrollTop;
    let retakeLastFrame = false;
    let stalls = 0;

    /** เลื่อนไป targetY (พร้อมจัดการ Sticky/Fixed) แล้ววัดใหม่ คืน false เมื่อผู้ใช้สั่งหยุดหรือหน้าไม่ได้ให้ค่ากลับมา */
    const scrollTo = async (targetY) => {
      const scrollRes = await scrollTargetTab(tab.id, tab.url, docToken, {
        type: 'SCROLL_TO',
        targetY,
        hideFixed: hideSticky
      });
      if (scrollRes === null) return false; // ผู้ใช้สั่งหยุดระหว่างรอ
      if (scrollRes?.routeChanged) throw new Error(PAGE_CHANGED_MESSAGE);
      if (!scrollRes || !scrollRes.ok) {
        if (scrollRes?.error) throw new Error(scrollRes.error);
        return false;
      }
      metrics = scrollRes.metrics;
      if (metrics.stepHeight < MIN_STEP_HEIGHT) {
        throw new Error(`พื้นที่เลื่อนที่มองเห็นเล็กเกินไป (${Math.round(metrics.stepHeight)} px) ไม่สามารถแคปได้`);
      }
      return true;
    };

    // หน่วงระหว่างเฟรมเพื่อให้หน้าเว็บแสดงผลและ Lazy-load เสร็จ
    const settle = async (frameStartTime) => {
      const elapsed = Date.now() - frameStartTime;
      await sleep(Math.max(250, CAPTURE_INTERVAL_MS - elapsed));
    };

    while (!currentSession.stopRequested) {
      const frameStartTime = Date.now();

      // แคปภาพหน้าจอปัจจุบัน (รอ/ตรวจว่าแท็บเป้าหมายยังแสดงอยู่ก่อนทุกเฟรม)
      const shot = await captureFrameFromTargetTab(tab.id, tab.url, docToken);
      if (shot === null) break; // ผู้ใช้สั่งหยุดระหว่างรอ

      if (isReflowed(shot.windowSize, startSize)) throw new Error(WINDOW_CHANGED_MESSAGE);
      if (shot.windowSize && metrics.windowSize && shot.windowSize.height !== metrics.windowSize.height) {
        // ความสูงหน้าต่างเปลี่ยนหลังวัดครั้งล่าสุด: ภาพนี้มีจำนวนแถวไม่ตรงกับที่วัดไว้ ต้องวัดใหม่แล้วแคปซ้ำ
        if (++stalls > MAX_STALLS) throw new Error(WINDOW_CHANGED_MESSAGE);
        if (!(await scrollTo(currentScrollTop))) break;
        currentScrollTop = metrics.scrollTop;
        await settle(frameStartTime);
        continue;
      }

      const frame = {
        dataUrl: shot.dataUrl,
        scrollTop: currentScrollTop,
        cropRect: metrics.cropRect,
        dpr: metrics.dpr,
        isFirstFrame: frames.length === 0 || (retakeLastFrame && frames.length === 1)
      };
      if (retakeLastFrame) {
        frames[frames.length - 1] = frame;
        retakeLastFrame = false;
      } else {
        frames.push(frame);
      }
      if (frames.length === 1) firstFrameMetrics = metrics;

      currentSession.frameCount = frames.length;
      const stepHeight = metrics.stepHeight;
      const capturedLogicalHeight = currentScrollTop + stepHeight;

      // คำนวณเปอร์เซ็นต์ความคืบหน้าเทียบกับความสูงเป้าหมาย
      const effectiveTotalHeight = Math.min(metrics.totalHeight, maxHeightLimit);
      const percent = Math.min(99, Math.round((capturedLogicalHeight / effectiveTotalHeight) * 100));
      currentSession.progress = percent;
      await updateBadge(`${percent}%`, '#4F46E5');

      // แจ้งความคืบหน้าเผื่อ Popup เปิดอยู่
      chrome.runtime.sendMessage({
        type: 'CAPTURE_PROGRESS',
        progress: percent,
        frameCount: frames.length
      }).catch(() => {});

      // ถึงเพดานความสูงที่ผู้ใช้ตั้งไว้
      if (capturedLogicalHeight >= maxHeightLimit - 2) {
        if (metrics.totalHeight > maxHeightLimit + 2) {
          truncatedReason ??= `หน้าเว็บยาวกว่าเพดานความสูง ${maxHeightLimit.toLocaleString('en-US')} px ที่ตั้งไว้ ภาพจึงไม่ครบทั้งหน้า`;
        }
        break;
      }

      if (capturedLogicalHeight < effectiveTotalHeight - 2) {
        if (frames.length >= MAX_FRAMES) {
          truncatedReason = `ถึงเพดาน ${MAX_FRAMES} เฟรม ภาพจึงไม่ครบทั้งหน้า`;
          break;
        }

        // เลื่อนหน้าจอไปยังเฟรมถัดไป ถ้าสั่งเลื่อนแล้วแต่หน้าเว็บไม่ขยับลงอีก แปลว่าสุดหน้าเว็บแล้ว
        const nextTargetY = Math.min(currentScrollTop + stepHeight, effectiveTotalHeight - stepHeight);
        if (nextTargetY > currentScrollTop + 1) {
          if (!(await scrollTo(nextTargetY))) break;
          if (metrics.scrollTop > currentScrollTop + 1) {
            currentScrollTop = metrics.scrollTop;
            stalls = 0;
            await settle(frameStartTime);
            continue;
          }
        }
      }

      // สุดหน้าแล้ว: ถ้าเว็บโหลดเนื้อหาเพิ่มให้แคปเฟรมนี้ใหม่ก่อนไปต่อ เพราะท้ายเฟรมอาจเป็นวงกลมหมุนที่ถูกแทนด้วยเนื้อหาจริงแล้ว
      if (frames.length === 1 && currentScrollTop === 0) break; // หน้าสั้นที่ไม่ได้เลื่อนเลย
      if (++stalls > MAX_STALLS || !(await hasMoreContent(tab.id, metrics.totalHeight))) break;
      if (!(await scrollTo(currentScrollTop))) break;
      currentScrollTop = metrics.scrollTop;
      retakeLastFrame = true;
      await settle(frameStartTime);
    }

    // จบการแคปเฟรมแล้ว: การสลับแท็บหลังจากนี้ (รวมถึงแท็บ Preview ที่เราเปิดเอง) ต้องไม่ขึ้น ⏸
    currentSession.finishing = true;

    // 3. คืนค่าหน้าเว็บกลับสู่สภาพปกติทันที
    // ถ้าแท็บถูกปิด/เปลี่ยนหน้าหลังแคปครบแล้ว ห้ามทิ้งเฟรมที่ได้มา (finally จะลองคืนค่าอีกครั้งอยู่แล้ว)
    try {
      await sendToTab(tab.id, { type: 'RESTORE_PAGE' }, CONTENT_TIMEOUT_MS);
    } catch (restoreError) {
      console.warn('ไม่สามารถคืนค่าสภาพหน้าเว็บหลังแคปครบ แต่จะบันทึกภาพต่อ', restoreError);
    } finally {
      pagePrepared = false;
    }

    if (frames.length === 0) {
      if (currentSession.stopRequested) {
        // ผู้ใช้สั่งหยุดเองก่อนได้เฟรมแรก (กดคีย์ลัดซ้ำ / Esc / เปิด popup) ไม่ใช่ข้อผิดพลาด:
        // จบเงียบๆ ล้าง badge "..." / ⏸ และ tooltip "หยุดชั่วคราว" โดยไม่ตั้ง badge "!"
        await updateBadge('');
        try {
          await chrome.action.setTitle({ title: DEFAULT_ACTION_TITLE });
        } catch (_) {}
        return { ok: false, stopped: true, error: 'ยกเลิกการแคปแล้ว' };
      }
      throw new Error('ไม่มีเฟรมภาพที่ถูกแคปได้');
    }

    await updateBadge('100%', '#10B981');
    try {
      // ล้าง tooltip "หยุดชั่วคราว" ที่อาจค้าง (เช่น ผู้ใช้สั่งหยุดขณะอยู่แท็บอื่น)
      await chrome.action.setTitle({ title: DEFAULT_ACTION_TITLE });
    } catch (_) {}

    // 4. บันทึกข้อมูลเฟรมภาพลง chrome.storage.local แล้วเปิดแท็บ Preview
    await saveAndOpenPreview({ pageTitle, pageUrl, metrics: firstFrameMetrics, truncatedReason, frames });
    return { ok: true };
  } catch (err) {
    currentSession.finishing = true;
    const message = await describeCaptureError(err, tab.id);

    // แคปล้มกลางทางหลังได้เฟรมแล้ว (แท็บถูกปิด, รอเกิน 60 วิ, หน้าเปลี่ยน, หน้าไม่ตอบ ฯลฯ):
    // เปิด Preview ด้วยส่วนที่แคปได้ และแสดงสาเหตุในหน้า Preview แทน badge "!"
    if (frames.length > 0) {
      try {
        // ล้าง badge ⏸ / tooltip "หยุดชั่วคราว" ที่อาจค้างจากช่วงรอแท็บ
        await updateBadge('');
        try {
          await chrome.action.setTitle({ title: DEFAULT_ACTION_TITLE });
        } catch (_) {}
        await saveAndOpenPreview({
          pageTitle,
          pageUrl,
          metrics: firstFrameMetrics,
          truncatedReason: `${message} — บันทึกเท่าที่แคปได้ (${frames.length} เฟรม)`,
          frames
        });
        return { ok: true, partial: true, error: message };
      } catch (saveError) {
        console.error('ไม่สามารถบันทึกเฟรมที่แคปได้บางส่วน', saveError);
      }
    }

    let shownInPopup = false;
    if (!startupResponseSent) {
      onStarted({ ok: false, error: message });
      startupResponseSent = true;
      // แสดงใน popup ได้ก็ต่อเมื่อ popup ยังเปิดอยู่จริง มิฉะนั้นใช้ badge "!" เหมือนคีย์ลัด
      shownInPopup = Boolean(meta.popup) && openPopupPorts > 0;
    }

    if (!shownInPopup) {
      currentSession.errorShown = true;
      await showErrorFeedback(message, {
        tabId: tab.id,
        windowId: currentSession.windowId ?? tab.windowId,
        tabClosed: message === TAB_CLOSED_MESSAGE,
        tabTitle: tab.title
      });
    } else {
      await updateBadge('');
    }
    return { ok: false, error: message };
  } finally {
    if (pagePrepared) {
      try {
        await sendToTab(tab.id, { type: 'RESTORE_PAGE' }, CONTENT_TIMEOUT_MS);
      } catch (restoreError) {
        console.error('ไม่สามารถคืนค่าสภาพหน้าเว็บหลังแคปได้', restoreError);
      }
    }
    await saveActiveCapture(null); // ก่อนปลด isCapturing เพื่อไม่ให้ไปลบบันทึกของการแคปครั้งถัดไป
    currentSession.isCapturing = false;
  }
}

// popup เปิด port ชื่อ 'popup' ค้างไว้ตลอดอายุของมัน: นับจำนวนที่เปิดอยู่เพื่อรู้ว่า
// error ตอนเริ่มแคปจาก popup จะมีคนเห็นใน popup จริงหรือไม่ (ผู้ใช้อาจคลิกหน้าเว็บจน popup ปิดไปแล้ว)
let openPopupPorts = 0;
// port ของหน้าที่กำลังแคป (content.js: watchBackground) ต้องมีตัวแปรถือไว้ มิฉะนั้นอาจถูก garbage collect
// แล้วหน้าเว็บเข้าใจผิดว่า service worker หยุด
const capturePorts = new Set();
chrome.runtime.onConnect?.addListener((port) => {
  if (port && port.name === 'capture') {
    capturePorts.add(port);
    port.onDisconnect?.addListener(() => {
      void chrome.runtime.lastError;
      capturePorts.delete(port);
    });
    return;
  }
  if (!port || port.name !== 'popup') return;
  openPopupPorts += 1;
  port.onDisconnect?.addListener(() => {
    openPopupPorts = Math.max(0, openPopupPorts - 1);
  });
});

// รับข้อความจาก Popup และ Content Script
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'GET_STATUS') {
    // popup เปิด = ผู้ใช้คลิกไอคอน: ส่ง error ที่ค้างไปแสดงใน popup แล้วถือว่าเห็นแล้ว (ล้าง badge)
    // (หลังแสดง error แล้วยังอาจต้องรอคืนสภาพหน้าอีกหลายวินาที ช่วงนั้นไม่นับว่ากำลังแคป)
    (async () => {
      const isCapturing = currentSession.isCapturing && !currentSession.errorShown;
      const pending = isCapturing ? null : await loadPendingError();
      sendResponse({
        isCapturing,
        progress: currentSession.progress,
        frameCount: currentSession.frameCount,
        lastError: pending ? pending.message : null
      });
      if (pending) await clearErrorFeedback();
    })();
    return true;
  }

  if (message.type === 'START_CAPTURE') {
    chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
      const activeTab = tabs && tabs[0];
      if (!activeTab) {
        sendResponse({ ok: false, error: 'ไม่พบแท็บที่กำลังเปิดอยู่' });
        return;
      }
      // รอให้ stream และหน้าเว็บพร้อมก่อนปิด Popup เพื่อให้แสดงข้อผิดพลาดตอนเริ่มได้
      startFullPageCapture(activeTab, message.options, sendResponse, { popup: true });
    });
    return true;
  }

  if (message.type === 'USER_STOP_CAPTURE') {
    if (captureInProgress()) {
      currentSession.stopRequested = true;
      updateBadge('...', '#F59E0B');
    }
    sendResponse({ ok: true });
    return true;
  }
});

/**
 * คีย์ลัดไม่มี Popup: ทุกความล้มเหลวตอนเริ่ม (หรือ exception ใดๆ ใน handler) ต้องแสดงผ่าน badge ! + tooltip
 */
async function handleStartShortcut() {
  if (currentSession.isCapturing) {
    if (captureInProgress()) {
      currentSession.stopRequested = true;
      await updateBadge('...', '#F59E0B');
    }
    return; // กำลังบันทึกภาพหรือคืนสภาพหน้า: ไม่มีอะไรให้หยุด และต้องไม่ทับ badge "!"
  }
  // กดซ้ำระหว่างกำลังเริ่ม (ยังไม่ isCapturing) → เมิน ไม่เริ่มแคปตัวที่สอง
  if (startInFlight) return;
  // ถือล็อกตั้งแต่ก่อน await แรก แล้วส่งต่อให้ startFullPageCapture (lockHeld)
  startInFlight = true;
  let target = {};
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!activeTab) {
      await showErrorFeedback('ไม่พบแท็บที่กำลังเปิดอยู่');
      return;
    }
    target = { tabId: activeTab.id, windowId: activeTab.windowId, tabTitle: activeTab.title };
    const stored = await chrome.storage.local.get(['captureSettings']);
    const settings = (stored && stored.captureSettings) || { hideSticky: true, maxHeight: 20000 };
    // startFullPageCapture แจ้ง error ผ่าน badge เองทุกกรณี (blocker และ error ระหว่างเริ่ม/กลางทาง)
    // callback จึงไม่ต้องแจ้งซ้ำ — เดิมแจ้งสองทางพร้อมกันทำให้ pendingError ถูกเขียนแข่งกัน
    await startFullPageCapture(activeTab, settings, () => {}, { lockHeld: true });
  } catch (err) {
    await showErrorFeedback(friendlyError(err), target);
  } finally {
    startInFlight = false;
  }
}

// รองรับคีย์ลัด (Alt+Shift+S)
chrome.commands.onCommand.addListener((command) => {
  if (command === 'start-capture') {
    return handleStartShortcut();
  }
});

// ต้องอยู่ท้ายไฟล์: ใช้ค่าคงที่และฟังก์ชันที่ประกาศไว้ด้านบนทั้งหมด
recovery = recoverInterruptedCapture();
chrome.storage.local.remove(LEGACY_CAPTURE_KEY).catch(() => {});
pruneCaptures();
