/**
 * LongScreenshot Background Service Worker
 * ประสานงานระหว่าง Popup, Content Script และหน้า Preview
 */

let currentSession = {
  isCapturing: false,
  stopRequested: false,
  tabId: null,
  progress: 0,
  frameCount: 0
};

const CAPTURE_INTERVAL_MS = 520;
const OFFSCREEN_DOCUMENT_PATH = 'offscreen/offscreen.html';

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

async function ensureOffscreenDocument() {
  const documentUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [documentUrl]
  });

  if (contexts.length === 0) {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_DOCUMENT_PATH,
      reasons: ['USER_MEDIA'],
      justification: 'Capture frames from the selected tab for a full-page screenshot.'
    });
  }
}

async function startTabCapture(tabId) {
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  await ensureOffscreenDocument();

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'TAB_CAPTURE_START',
      streamId
    });
    if (!response?.ok) {
      throw new Error(response?.error || 'ไม่สามารถเริ่มจับภาพแท็บเป้าหมายได้');
    }
  } catch (error) {
    try {
      await stopTabCapture();
    } catch (cleanupError) {
      console.error('ไม่สามารถปิดการจับภาพแท็บหลังเริ่มไม่สำเร็จได้', cleanupError);
    }
    throw error;
  }
}

async function captureTabImage() {
  const response = await chrome.runtime.sendMessage({ type: 'TAB_CAPTURE_FRAME' });
  if (!response?.ok || !response.dataUrl) {
    throw new Error(response?.error || 'ไม่สามารถอ่านเฟรมจากแท็บเป้าหมายได้');
  }
  return response.dataUrl;
}

async function stopTabCapture() {
  const documentUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [documentUrl]
  });
  if (contexts.length === 0) return;

  try {
    const response = await chrome.runtime.sendMessage({ type: 'TAB_CAPTURE_STOP' });
    if (!response?.ok) {
      throw new Error(response?.error || 'ไม่สามารถหยุดการจับภาพแท็บได้');
    }
  } finally {
    await chrome.offscreen.closeDocument();
  }
}

/**
 * ตรวจสอบว่า URL ของแท็บสามารถรัน Content Script ได้หรือไม่
 */
function isRestrictedUrl(url = '') {
  return (
    !url ||
    url.startsWith('chrome://') ||
    url.startsWith('edge://') ||
    url.startsWith('about:') ||
    url.startsWith('chrome-extension://') ||
    url.includes('chrome.google.com/webstore') ||
    url.includes('chromewebstore.google.com')
  );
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
    const response = {
      ok: false,
      error: 'ไม่สามารถแคปหน้าระบบของเบราว์เซอร์หรือ Chrome Web Store ได้ กรุณาลองบนหน้าเว็บทั่วไป'
    };
    onStarted(response);
    return response;
  }

  const hideSticky = options.hideSticky !== false;
  const maxHeightLimit = Number(options.maxHeight) || 20000;

  currentSession = {
    isCapturing: true,
    stopRequested: false,
    tabId: tab.id,
    progress: 0,
    frameCount: 0
  };

  let startupResponseSent = false;
  let tabCaptureStarted = false;
  let pagePrepared = false;
  try {
    await updateBadge('0%', '#4F46E5');

    // จับสตรีมของแท็บเป้าหมายก่อนเริ่มเลื่อนหน้า
    await startTabCapture(tab.id);
    tabCaptureStarted = true;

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
      const dataUrl = await captureTabImage();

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
    await sendToTab(tab.id, { type: 'RESTORE_PAGE' });
    pagePrepared = false;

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
    if (!startupResponseSent) {
      onStarted({
        ok: false,
        error: err.message || 'เกิดข้อผิดพลาดระหว่างเริ่มแคปหน้าจอ'
      });
      startupResponseSent = true;
    }

    await updateBadge('ERR', '#EF4444');
    setTimeout(() => updateBadge(''), 3000);
    return { ok: false, error: err.message || 'เกิดข้อผิดพลาดระหว่างแคปหน้าจอ' };
  } finally {
    if (pagePrepared) {
      try {
        await sendToTab(tab.id, { type: 'RESTORE_PAGE' });
      } catch (restoreError) {
        console.error('ไม่สามารถคืนค่าสภาพหน้าเว็บหลังแคปได้', restoreError);
      }
    }
    if (tabCaptureStarted) {
      try {
        await stopTabCapture();
      } catch (cleanupError) {
        console.error('ไม่สามารถปิดการจับภาพแท็บได้', cleanupError);
        await updateBadge('ERR', '#EF4444');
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
      startFullPageCapture(activeTab, settings);
    }
  }
});
