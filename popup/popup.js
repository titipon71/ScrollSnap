const idleView = document.getElementById('idleView');
const capturingView = document.getElementById('capturingView');
const startBtn = document.getElementById('startBtn');
const startBtnLabel = document.getElementById('startBtnLabel');
const START_LABEL = 'แคปทั้งหน้าเว็บ (Full Page)';
const STARTING_LABEL = 'กำลังเริ่ม…';
const stopBtn = document.getElementById('stopBtn');
const hideStickyToggle = document.getElementById('hideStickyToggle');
const maxHeightSelect = document.getElementById('maxHeightSelect');
const progressText = document.getElementById('progressText');
const progressBarFill = document.getElementById('progressBarFill');
const errorBox = document.getElementById('errorBox');

// เปิด port ค้างไว้ตลอดอายุ popup: background ใช้รู้ว่า popup ยังเปิดอยู่ไหม
// ถ้า popup ปิดไประหว่าง "กำลังเริ่ม…" background จะแจ้ง error ผ่าน badge แทน (ไม่หายเงียบ)
// ถ้าเชื่อมต่อไม่ได้ (เช่น service worker ที่รันอยู่ยังเป็นเวอร์ชันเก่าที่ไม่มี onConnect เพราะยังไม่ได้ reload
// ส่วนขยาย) Chrome จะตัด port พร้อม lastError "Could not establish connection. Receiving end does not exist."
// ต้องอ่าน lastError ใน onDisconnect ไม่งั้นจะขึ้น "Unchecked runtime.lastError" ในหน้า Errors ของส่วนขยาย
// (การแจ้ง error ยังทำงานได้: background ไม่เห็น port จึงใช้ badge "!" แทน)
try {
  const popupPort = chrome.runtime.connect?.({ name: 'popup' });
  popupPort?.onDisconnect?.addListener(() => {
    void chrome.runtime.lastError;
  });
} catch (_) {}

// โหลดการตั้งค่าที่บันทึกไว้และเช็คสถานะปัจจุบันจาก Background
document.addEventListener('DOMContentLoaded', async () => {
  const stored = await chrome.storage.local.get(['captureSettings']);
  if (stored.captureSettings) {
    hideStickyToggle.checked = stored.captureSettings.hideSticky !== false;
    if (stored.captureSettings.maxHeight) {
      maxHeightSelect.value = String(stored.captureSettings.maxHeight);
    }
  }

  chrome.runtime.sendMessage({ type: 'GET_STATUS' }, (status) => {
    void chrome.runtime.lastError; // service worker ไม่ตอบ → ไม่ต้องแสดงอะไร
    if (status && !status.isCapturing && status.lastError) {
      // error ของการแคปครั้งก่อนที่ผู้ใช้ยังไม่เห็น (badge "!" ถูกล้างโดย background หลังตอบข้อความนี้)
      errorBox.textContent = status.lastError;
      errorBox.classList.remove('hidden');
    }
    if (status && status.isCapturing) {
      // ถ้าระหว่างกำลังแคปอยู่แล้ว ผู้ใช้คลิกที่ไอคอน Extension อีกครั้ง ให้สั่งหยุดและรวมภาพทันทีตามที่ตกลงไว้
      chrome.runtime.sendMessage({ type: 'USER_STOP_CAPTURE' }, () => {
        void chrome.runtime.lastError;
        window.close();
      });
    }
  });
});

function saveSettings() {
  const captureSettings = {
    hideSticky: hideStickyToggle.checked,
    maxHeight: Number(maxHeightSelect.value)
  };
  chrome.storage.local.set({ captureSettings });
  return captureSettings;
}

hideStickyToggle.addEventListener('change', saveSettings);
maxHeightSelect.addEventListener('change', saveSettings);

function setStarting(isStarting) {
  startBtn.disabled = isStarting;
  startBtnLabel.textContent = isStarting ? STARTING_LABEL : START_LABEL;
}

function showStartError(message) {
  setStarting(false);
  errorBox.textContent = message;
  errorBox.classList.remove('hidden');
}

startBtn.addEventListener('click', () => {
  if (startBtn.disabled) return;
  errorBox.classList.add('hidden');
  const options = saveSettings();

  // Background จะตอบกลับเมื่อเตรียมหน้าเว็บเสร็จ (หรือล้มเหลว) ซึ่งอาจใช้เวลาประมาณ 0.5–2 วินาที
  // จึงปิดปุ่มและแสดงสถานะ "กำลังเริ่ม…" กันกดซ้ำ
  setStarting(true);

  chrome.runtime.sendMessage({ type: 'START_CAPTURE', options }, (res) => {
    // อ่าน lastError เสมอ เพื่อไม่ให้เกิด "Unchecked runtime.lastError" เมื่อ service worker ไม่ตอบ
    const runtimeError = chrome.runtime.lastError;
    if (res && res.ok) {
      // ปิด Popup ทันทีเพื่อไม่ให้บังหน้าจอหรือรบกวนเวลาแคป
      window.close();
    } else if (res && res.error) {
      showStartError(res.error);
    } else {
      // ไม่แสดงข้อความภาษาอังกฤษดิบให้ผู้ใช้ เก็บไว้ใน console สำหรับ debug
      if (runtimeError?.message) console.warn('ScrollSnap popup:', runtimeError.message);
      showStartError('ไม่สามารถเริ่มแคปได้ เพราะส่วนขยายไม่ตอบสนอง กรุณาลองอีกครั้ง');
    }
  });
});

stopBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'USER_STOP_CAPTURE' }, () => {
    void chrome.runtime.lastError;
    window.close();
  });
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'CAPTURE_PROGRESS') {
    idleView.classList.add('hidden');
    capturingView.classList.remove('hidden');
    progressText.textContent = `กำลังเลื่อนและแคปหน้าจอ... (${message.progress}%)`;
    progressBarFill.style.width = `${message.progress}%`;
  }
});
