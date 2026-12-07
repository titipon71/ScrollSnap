/**
 * LongScreenshot Background Service Worker
 * ประสานงานระหว่าง Popup, Content Script และหน้า Preview
 */

let currentSession = {
  isCapturing: false,
  stopRequested: false,
  tabId: null,
  windowId: null,
  progress: 0,
  frameCount: 0
};

const CAPTURE_INTERVAL_MS = 520;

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
function sendToTab(tabId, payload) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, payload, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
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

const DEFAULT_ACTION_TITLE = 'LongScreenshot - แคปหน้าจอยาว';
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

const RESTRICTED_PAGE_MESSAGE =
  'ไม่สามารถแคปหน้าระบบของเบราว์เซอร์ (chrome://, brave://, view-source: ฯลฯ) หรือหน้า Web Store ได้ กรุณาลองบนหน้าเว็บทั่วไป';

/**
 * แปลข้อความ error ภาษาอังกฤษของ Chrome เป็นข้อความภาษาไทยที่ผู้ใช้เข้าใจ
 * ข้อความที่ไม่รู้จักจะถูกส่งต่อตามเดิม
 */
function friendlyError(err) {
  const raw = (err && err.message) || String(err || '');

  if (/file:\/\/\/?.*(permission|access)|Cannot access contents of url "file:/i.test(raw)) {
    return 'ไม่สามารถเข้าถึงไฟล์ในเครื่องได้ กรุณาเปิด "Allow access to file URLs" ที่หน้ารายละเอียดส่วนขยายใน chrome://extensions';
  }
  if (/extensions gallery cannot be scripted|cannot access a chrome(-extension)?:\/\//i.test(raw)) {
    return RESTRICTED_PAGE_MESSAGE;
  }
  if (/Cannot access contents of (the )?(page|url)|activeTab|Missing host permission/i.test(raw)) {
    return 'ไม่มีสิทธิ์เข้าถึงหน้านี้ กรุณาคลิกไอคอนส่วนขยายบนแท็บนี้อีกครั้ง หรือรีเฟรชหน้าเว็บแล้วลองใหม่';
  }
  if (/Receiving end does not exist|Could not establish connection|message port closed/i.test(raw)) {
    return 'หน้าเว็บถูกโหลดใหม่หรือไม่ตอบสนอง กรุณารีเฟรชหน้าเว็บแล้วลองอีกครั้ง';
  }
  if (/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/i.test(raw)) {
    return 'แคปภาพถี่เกินข้อจำกัดของเบราว์เซอร์ กรุณาลองใหม่อีกครั้ง';
  }
  if (/No tab with id|Tabs cannot be edited|tab was closed/i.test(raw)) {
    return 'แท็บที่กำลังแคปถูกปิด';
  }
  if (/No window with id|window was closed/i.test(raw)) {
    return 'หน้าต่างเบราว์เซอร์ที่กำลังแคปถูกปิด';
  }
  return raw || 'เกิดข้อผิดพลาดระหว่างแคปหน้าจอ';
}

let errorBadgeTimer = null;

/**
 * แสดงข้อผิดพลาดแบบไม่ต้องพึ่ง popup: badge "!" + tooltip ของไอคอน (ใช้กับคีย์ลัดและข้อผิดพลาดกลางทาง)
 */
async function reportError(message) {
  await updateBadge('!', '#EF4444');
  try {
    await chrome.action.setTitle({ title: `${DEFAULT_ACTION_TITLE}\n⚠️ ${message}` });
  } catch (_) {}
  clearTimeout(errorBadgeTimer);
  errorBadgeTimer = setTimeout(async () => {
    await updateBadge('');
    try {
      await chrome.action.setTitle({ title: DEFAULT_ACTION_TITLE });
    } catch (_) {}
  }, 8000);
}

/**
 * กระบวนการหลักในการแคปหน้าจอยาวทีละเฟรม
 */
async function startFullPageCapture(tab, options = {}, onStarted = () => {}) {
  if (currentSession.isCapturing) {
    const response = { ok: false, error: 'กำลังแคปหน้าจออยู่แล้ว' };
    onStarted(response);
    return response;
  }

  if (isRestrictedUrl(tab.url)) {
    const response = { ok: false, error: RESTRICTED_PAGE_MESSAGE };
    onStarted(response);
    return response;
  }

  const hideSticky = options.hideSticky !== false;
  const maxHeightLimit = Number(options.maxHeight) || 20000;

  currentSession = {
    isCapturing: true,
    stopRequested: false,
    tabId: tab.id,
    windowId: tab.windowId,
    progress: 0,
    frameCount: 0
  };

  let startupResponseSent = false;
  let pagePrepared = false;
  try {
    await updateBadge('0%', '#4F46E5');

    // 1. Inject content.js ลงในแท็บ
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content.js']
    });

    // 2. สั่งเตรียมหน้าเว็บและเลื่อนไปบนสุด
    pagePrepared = true;
    const prepRes = await sendToTab(tab.id, { type: 'PREPARE_PAGE', hideFixed: hideSticky });
    if (!prepRes || !prepRes.ok) {
      throw new Error(prepRes?.error || 'ไม่สามารถเตรียมหน้าเว็บสำหรับการแคปได้');
    }

    onStarted({ ok: true, started: true });
    startupResponseSent = true;

    let metrics = prepRes.info;
    const pageTitle = metrics.pageTitle;
    const pageUrl = metrics.pageUrl;
    const frames = [];

    // รอให้หน้าเว็บเลื่อนขึ้นบนสุดและแสดงผลนิ่งก่อนแคปเฟรมแรก
    await sleep(350);

    let currentScrollTop = metrics.scrollTop;
    let capturedLogicalHeight = 0;

    while (!currentSession.stopRequested) {
      const frameStartTime = Date.now();

      // แคปภาพหน้าจอปัจจุบัน
      const dataUrl = await captureWithRetry(tab.windowId);

      // คำนวณว่าเฟรมนี้เป็นเฟรมแรก หรือเลื่อนต่อมาเท่าไหร่
      const isFirstFrame = frames.length === 0;
      const stepHeight = metrics.stepHeight;

      frames.push({
        dataUrl,
        scrollTop: currentScrollTop,
        cropRect: metrics.cropRect,
        dpr: metrics.dpr,
        isFirstFrame
      });

      currentSession.frameCount = frames.length;
      capturedLogicalHeight = currentScrollTop + stepHeight;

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

      // ตรวจสอบว่าถึงจุดสิ้นสุดหรือถึงเพดานความสูงสูงสุดแล้วหรือยัง
      if (capturedLogicalHeight >= effectiveTotalHeight - 2) {
        break;
      }

      // คำนวณระยะเลื่อนถัดไป
      const nextTargetY = Math.min(
        currentScrollTop + stepHeight,
        effectiveTotalHeight - stepHeight
      );

      if (nextTargetY <= currentScrollTop + 1) {
        break;
      }

      // สั่งเลื่อนหน้าจอไปยังเฟรมถัดไป (พร้อมซ่อน Sticky/Fixed ตั้งแต่เฟรมที่ 2)
      const scrollRes = await sendToTab(tab.id, {
        type: 'SCROLL_TO',
        targetY: nextTargetY,
        hideFixed: hideSticky
      });

      if (!scrollRes || !scrollRes.ok) {
        if (scrollRes?.error) {
          throw new Error(scrollRes.error);
        }
        break;
      }

      metrics = scrollRes.metrics;
      const actualNewScrollTop = metrics.scrollTop;

      // ถ้าสั่งเลื่อนแล้วแต่หน้าเว็บไม่ขยับลงอีก แปลว่าสุดหน้าเว็บแล้ว
      if (actualNewScrollTop <= currentScrollTop + 1) {
        break;
      }

      currentScrollTop = actualNewScrollTop;

      // หน่วงระหว่างเฟรมเพื่อให้หน้าเว็บแสดงผลและ Lazy-load เสร็จ
      const elapsed = Date.now() - frameStartTime;
      const waitTime = Math.max(250, CAPTURE_INTERVAL_MS - elapsed);
      await sleep(waitTime);
    }

    // 3. คืนค่าหน้าเว็บกลับสู่สภาพปกติทันที
    // ถ้าแท็บถูกปิด/เปลี่ยนหน้าหลังแคปครบแล้ว ห้ามทิ้งเฟรมที่ได้มา (finally จะลองคืนค่าอีกครั้งอยู่แล้ว)
    try {
      await sendToTab(tab.id, { type: 'RESTORE_PAGE' });
    } catch (restoreError) {
      console.warn('ไม่สามารถคืนค่าสภาพหน้าเว็บหลังแคปครบ แต่จะบันทึกภาพต่อ', restoreError);
    } finally {
      pagePrepared = false;
    }

    if (frames.length === 0) {
      throw new Error('ไม่มีเฟรมภาพที่ถูกแคปได้');
    }

    await updateBadge('100%', '#10B981');

    // 4. บันทึกข้อมูลเฟรมภาพลง chrome.storage.local แล้วเปิดแท็บ Preview
    await chrome.storage.local.set({
      latestCaptureData: {
        createdAt: Date.now(),
        pageTitle,
        pageUrl,
        targetType: metrics.targetType,
        viewportWidth: metrics.viewportWidth,
        viewportHeight: metrics.viewportHeight,
        dpr: metrics.dpr,
        frames
      }
    });

    await chrome.tabs.create({
      url: chrome.runtime.getURL('preview/preview.html')
    });

    setTimeout(() => updateBadge(''), 1500);
    return { ok: true };
  } catch (err) {
    const message = friendlyError(err);
    if (!startupResponseSent) {
      onStarted({ ok: false, error: message });
      startupResponseSent = true;
    }

    await reportError(message);
    return { ok: false, error: message };
  } finally {
    if (pagePrepared) {
      try {
        await sendToTab(tab.id, { type: 'RESTORE_PAGE' });
      } catch (restoreError) {
        console.error('ไม่สามารถคืนค่าสภาพหน้าเว็บหลังแคปได้', restoreError);
      }
    }
    currentSession.isCapturing = false;
  }
}

// รับข้อความจาก Popup และ Content Script
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'GET_STATUS') {
    sendResponse({
      isCapturing: currentSession.isCapturing,
      progress: currentSession.progress,
      frameCount: currentSession.frameCount
    });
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
      startFullPageCapture(activeTab, message.options, sendResponse);
    });
    return true;
  }

  if (message.type === 'USER_STOP_CAPTURE') {
    if (currentSession.isCapturing) {
      currentSession.stopRequested = true;
      updateBadge('...', '#F59E0B');
    }
    sendResponse({ ok: true });
    return true;
  }
});

// รองรับคีย์ลัด (Alt+Shift+S)
chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'start-capture') {
    if (currentSession.isCapturing) {
      currentSession.stopRequested = true;
      return;
    }
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (activeTab) {
      const stored = await chrome.storage.local.get(['captureSettings']);
      const settings = stored.captureSettings || { hideSticky: true, maxHeight: 20000 };
      // คีย์ลัดไม่มี Popup จึงแสดง error ผ่าน badge + tooltip แทน
      startFullPageCapture(activeTab, settings, (response) => {
        if (!response.ok && !/กำลังแคปหน้าจออยู่แล้ว/.test(response.error)) {
          reportError(response.error);
        }
      });
    } else {
      reportError('ไม่พบแท็บที่กำลังเปิดอยู่');
    }
  }
});
