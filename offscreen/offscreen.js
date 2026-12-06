let captureStream = null;
let captureVideo = null;
let captureCanvas = null;
let captureContext = null;

function stopCapture() {
  if (captureVideo) {
    captureVideo.pause();
    captureVideo.srcObject = null;
    captureVideo.remove();
  }
  if (captureStream) {
    for (const track of captureStream.getTracks()) {
      track.stop();
    }
  }
  captureStream = null;
  captureVideo = null;
  captureCanvas = null;
  captureContext = null;
}

async function startCapture(streamId) {
  stopCapture();

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId
      }
    }
  });
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;

  try {
    const metadataReady = new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => reject(new Error('หมดเวลารอเฟรมแรกจากแท็บ')), 5000);
      video.addEventListener('loadedmetadata', () => {
        clearTimeout(timeoutId);
        resolve();
      }, { once: true });
      video.addEventListener('error', () => {
        clearTimeout(timeoutId);
        reject(new Error('ไม่สามารถอ่านสตรีมจากแท็บได้'));
      }, { once: true });
    });

    video.srcObject = stream;
    document.body.appendChild(video);
    await Promise.all([video.play(), metadataReady]);

    if (!video.videoWidth || !video.videoHeight) {
      throw new Error('สตรีมจากแท็บไม่มีขนาดเฟรมที่ถูกต้อง');
    }

    captureStream = stream;
    captureVideo = video;
    captureCanvas = document.createElement('canvas');
    captureContext = captureCanvas.getContext('2d');
    if (!captureContext) {
      throw new Error('ไม่สามารถเตรียม Canvas สำหรับอ่านเฟรมได้');
    }

    return { ok: true, width: video.videoWidth, height: video.videoHeight };
  } catch (error) {
    video.pause();
    video.srcObject = null;
    video.remove();
    for (const track of stream.getTracks()) {
      track.stop();
    }
    throw error;
  }
}

function waitForVideoFrame() {
  if (!captureVideo || captureVideo.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
    throw new Error('สตรีมจากแท็บยังไม่มีเฟรมภาพ');
  }

  if (typeof captureVideo.requestVideoFrameCallback !== 'function') {
    return new Promise((resolve) => setTimeout(resolve, 100));
  }

  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => reject(new Error('หมดเวลารอเฟรมจากแท็บ')), 5000);
    captureVideo.requestVideoFrameCallback(() => {
      clearTimeout(timeoutId);
      resolve();
    });
  });
}

async function captureFrame() {
  if (!captureVideo || !captureCanvas || !captureContext) {
    throw new Error('ยังไม่ได้เริ่มจับภาพแท็บ');
  }

  await waitForVideoFrame();
  captureCanvas.width = captureVideo.videoWidth;
  captureCanvas.height = captureVideo.videoHeight;
  captureContext.drawImage(captureVideo, 0, 0, captureCanvas.width, captureCanvas.height);

  return {
    ok: true,
    dataUrl: captureCanvas.toDataURL('image/png')
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'TAB_CAPTURE_START') {
    startCapture(message.streamId)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'TAB_CAPTURE_FRAME') {
    captureFrame()
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'TAB_CAPTURE_STOP') {
    try {
      stopCapture();
      sendResponse({ ok: true });
    } catch (error) {
      sendResponse({ ok: false, error: error.message });
    }
    return true;
  }
});
