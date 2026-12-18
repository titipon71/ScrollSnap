/**
 * ScrollSnap Content Script
 * จัดการการค้นหา Scroll Container, เลื่อนหน้าจอ, ซ่อน Sticky/Fixed elements,
 * ชดเชยระยะ Layout Shift เมื่อ Navbar เปลี่ยนเป็น fixed และดักปุ่ม Esc
 */
(() => {
  if (window.__scrollSnapInjected) {
    return;
  }
  window.__scrollSnapInjected = true;

  // ขนาดขั้นต่ำ (px) ของพื้นที่ scroll ที่มองเห็น ป้องกัน step เล็กจนต้องแคปเป็นพันเฟรม
  const MIN_VISIBLE_SIZE = 50;

  // เวลาสูงสุด (ms) ต่อเฟรมที่รอหน้าเว็บวาดที่ตำแหน่งบนสุดก่อนเริ่มแคป
  const PREPARE_PAINT_FALLBACK_MS = 1000;

  let captureState = {
    isCapturing: false,
    scrollTarget: null, // 'window' หรือ DOM Element
    originalScrollTop: 0,
    originalScrollLeft: 0,
    initialScrollHeight: 0,
    hiddenElements: [],
    hiddenElementSet: new Set(),
    styleElement: null,
    escListener: null,
    pageHideListener: null,
    navClickListener: null,
    popStateListener: null,
    knownUrl: '', // URL (ไม่นับ #hash) ล่าสุดที่เห็น ใช้แยก popstate ที่ย้ายหน้าจริงออกจากการย้อน #hash
    navArmedFrom: null, // URL ตอนผู้ใช้คลิกลิงก์ไปหน้าอื่น (null = ยังไม่คลิก)
    routeChanged: false,
    port: null,
    docToken: null,
    anchorElement: null,
    anchorInitialDocTop: 0
  };

  /**
   * ค้นหา Element ที่เป็นตัวเลื่อนหลักของหน้าเว็บ
   * รองรับทั้งระดับ window ปกติ และเว็บยุคใหม่ที่ใช้ inner scrollable container (overflow-y: auto/scroll)
   */
  function findMainScrollTarget() {
    const docEl = document.scrollingElement || document.documentElement;
    const viewportHeight = window.innerHeight;
    const viewportWidth = window.innerWidth;

    if (docEl && docEl.scrollHeight > viewportHeight + 50) {
      const bodyStyle = window.getComputedStyle(document.body);
      const htmlStyle = window.getComputedStyle(document.documentElement);
      const isLocked =
        bodyStyle.overflowY === 'hidden' && htmlStyle.overflowY === 'hidden';
      if (!isLocked) {
        return { type: 'window', element: docEl };
      }
    }

    let bestCandidate = null;
    let maxScore = 0;

    const allElements = document.querySelectorAll('*');
    for (const el of allElements) {
      // ไม่ข้าม <body>: บางเว็บใช้ html{overflow:hidden} body{height:100%;overflow:auto}
      // ทำให้ body เป็นตัวเลื่อนจริง (หน้าปกติ body เป็น overflow: visible จึงไม่ผ่านเงื่อนไขด้านล่างอยู่แล้ว)
      if (el === document.documentElement) continue;

      const scrollH = el.scrollHeight;
      const clientH = el.clientHeight;
      if (scrollH <= clientH + 50) continue;

      const style = window.getComputedStyle(el);
      const overflowY = style.overflowY;
      if (overflowY !== 'auto' && overflowY !== 'scroll' && overflowY !== 'overlay') {
        continue;
      }

      const rect = el.getBoundingClientRect();
      if (rect.width < viewportWidth * 0.3 || rect.height < viewportHeight * 0.3) {
        continue;
      }

      const area = rect.width * rect.height;
      const scrollableDistance = scrollH - clientH;
      const score = area * Math.min(scrollableDistance, 5000);

      if (score > maxScore) {
        maxScore = score;
        bestCandidate = el;
      }
    }

    if (bestCandidate) {
      return { type: 'element', element: bestCandidate };
    }

    return { type: 'window', element: docEl };
  }

  /**
   * ค้นหา Element อ้างอิงในเนื้อหาหลัก (Anchor) เพื่อใช้วัดระยะเลื่อนจริง
   * ป้องกันปัญหา Navbar เปลี่ยนจาก static/relative ไปเป็น fixed แล้วทำให้เนื้อหาทั้งหน้ากระตุกขึ้น
   */
  function selectContentAnchor() {
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const target = captureState.scrollTarget;
    const targetEl = target && target.type === 'element' ? target.element : null;

    // สแกนหา Element ในเนื้อหาที่อยู่บริเวณกลางค่อนล่างของหน้าจอแรก และไม่ได้เป็น fixed/sticky
    const candidates = document.querySelectorAll('section, main, article, div, h1, h2, img');
    for (const el of candidates) {
      if (el === document.body || el === document.documentElement) continue;
      if (targetEl && !targetEl.contains(el)) continue;

      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      if (style.position === 'fixed' || style.position === 'sticky') continue;

      // ต้องไม่อยู่ภายใต้ header หรือ nav
      if (el.closest('header, nav, [role="navigation"], [role="banner"]')) continue;

      const rect = el.getBoundingClientRect();
      if (
        rect.top > viewportHeight * 0.35 &&
        rect.top < viewportHeight * 1.5 &&
        rect.width > viewportWidth * 0.3 &&
        rect.height > 40 &&
        rect.height < viewportHeight * 2
      ) {
        const currentScroll = getRawScrollTop();
        captureState.anchorElement = el;
        captureState.anchorInitialDocTop = rect.top + currentScroll;
        return;
      }
    }
    captureState.anchorElement = null;
    captureState.anchorInitialDocTop = 0;
  }

  function getRawScrollTop() {
    const target = captureState.scrollTarget;
    if (!target || target.type === 'window') {
      const el = document.scrollingElement || document.documentElement;
      return window.scrollY || el.scrollTop || 0;
    }
    return target.element.scrollTop || 0;
  }

  /**
   * คำนวณระยะที่เนื้อหาในหน้าเว็บยุบตัวขึ้นด้านบน (Layout Collapse Shift)
   * เช่น เมื่อ Navbar ที่เคยเป็น relative (สูง 65px) ถูกเปลี่ยนเป็น position: fixed ตอนเลื่อนจอ
   */
  function getLayoutCollapseOffset() {
    const rawScroll = getRawScrollTop();
    if (rawScroll <= 5) return 0;

    if (captureState.anchorElement && document.contains(captureState.anchorElement)) {
      const rect = captureState.anchorElement.getBoundingClientRect();
      const currentDocTop = rect.top + rawScroll;
      const shift = captureState.anchorInitialDocTop - currentDocTop;
      // ถ้าระยะคลาดเคลื่อนอยู่ระหว่าง 15px ถึง 200px แปลว่าเกิดจากการยุบตัวของ Header/Navbar
      if (shift >= 15 && shift <= 200) {
        return Math.round(shift);
      }
    }

    // Fallback: เช็คจาก scrollHeight ที่หดสั้นลง
    const target = captureState.scrollTarget;
    if (!target || target.type === 'window') {
      const el = document.scrollingElement || document.documentElement;
      const currentH = Math.max(
        el.scrollHeight,
        document.body ? document.body.scrollHeight : 0,
        document.documentElement.scrollHeight
      );
      const diff = captureState.initialScrollHeight - currentH;
      if (diff >= 15 && diff <= 200) {
        return Math.round(diff);
      }
    }

    return 0;
  }

  /**
   * ขนาดพื้นที่ที่เห็นจริง (CSS px ทศนิยม): innerWidth/innerHeight ถูกปัดเป็นจำนวนเต็ม ที่ DPR ไม่เป็นจำนวนเต็ม
   * (เช่น Windows scale 125%) ค่าที่ปัดขึ้นจะทำให้เลื่อนเกินพื้นที่ที่เห็นและภาพขาดตรงรอยต่อ
   * ขณะผู้ใช้ pinch-zoom อยู่ visualViewport คือส่วนที่ซูม จึงใช้ค่าเดิม
   */
  function getVisibleViewportSize() {
    const vv = window.visualViewport;
    if (vv && Math.abs(vv.scale - 1) < 1e-3) {
      return { width: vv.width, height: vv.height };
    }
    return { width: window.innerWidth, height: window.innerHeight };
  }

  /**
   * ความสูงของช่วง [top, bottom) หลังเบราว์เซอร์วางขอบลง pixel จริง (ปัดเศษแบบเดียวกับ Chrome)
   * ใช้เป็นระยะเลื่อน เพื่อให้ทุกเฟรมเลื่อนพอดีจำนวน pixel จริงที่เห็น ไม่ขาดและไม่ซ้อน
   */
  function snappedHeight(top, bottom, dpr) {
    return (toDevicePixel(bottom, dpr) - toDevicePixel(top, dpr)) / dpr;
  }

  /** ตำแหน่ง CSS px → แถว pixel จริง (เผื่อค่าทศนิยมที่คลาดเล็กน้อย เช่น 711.2000122 ที่ทำให้ 62.5 กลายเป็น 62.4999) */
  function toDevicePixel(value, dpr) {
    return Math.round(value * dpr + 1e-3);
  }

  /**
   * อ่านค่าตำแหน่ง Scroll และขนาดของเป้าหมายปัจจุบัน
   */
  function getMetrics() {
    const target = captureState.scrollTarget;
    const dpr = window.devicePixelRatio || 1;
    const { width: viewportWidth, height: viewportHeight } = getVisibleViewportSize();
    const collapseOffset = getLayoutCollapseOffset();

    if (!target || target.type === 'window') {
      const el = document.scrollingElement || document.documentElement;
      const rawScrollTop = window.scrollY || el.scrollTop || 0;
      const totalHeight = Math.max(
        el.scrollHeight,
        document.body ? document.body.scrollHeight : 0,
        document.documentElement.scrollHeight
      );
      return {
        targetType: 'window',
        rawScrollTop,
        // effectiveScrollTop คือระยะที่เนื้อหาเลื่อนผ่านหน้าจอไปจริง (รวมระยะที่ Navbar ยุบตัวด้วย)
        scrollTop: rawScrollTop + collapseOffset,
        collapseOffset,
        totalHeight: totalHeight + collapseOffset,
        stepHeight: snappedHeight(0, viewportHeight, dpr),
        viewportWidth,
        viewportHeight,
        dpr,
        cropRect: {
          x: 0,
          y: 0,
          width: viewportWidth,
          height: viewportHeight
        }
      };
    } else {
      const el = target.element;
      const rect = el.getBoundingClientRect();
      const visibleTop = Math.max(0, rect.top);
      const visibleLeft = Math.max(0, rect.left);
      const visibleBottom = Math.min(viewportHeight, rect.bottom);
      const visibleRight = Math.min(viewportWidth, rect.right);

      const visibleHeight = visibleBottom - visibleTop;
      const visibleWidth = visibleRight - visibleLeft;
      if (visibleWidth < MIN_VISIBLE_SIZE || visibleHeight < MIN_VISIBLE_SIZE) {
        throw new Error(
          `พื้นที่ของ scroll container ที่มองเห็นเล็กเกินไป (${Math.round(visibleWidth)} × ${Math.round(visibleHeight)} px) ไม่สามารถแคปได้`
        );
      }

      return {
        targetType: 'element',
        rawScrollTop: el.scrollTop,
        scrollTop: el.scrollTop + collapseOffset,
        collapseOffset,
        totalHeight: el.scrollHeight + collapseOffset,
        stepHeight: snappedHeight(visibleTop, visibleBottom, dpr),
        viewportWidth,
        viewportHeight,
        dpr,
        cropRect: {
          x: visibleLeft,
          y: visibleTop,
          width: visibleWidth,
          height: visibleHeight
        }
      };
    }
  }

  /**
   * เลื่อนไปยังตำแหน่ง Y ที่กำหนดทันทีโดยไม่มี Smooth Animation
   */
  function scrollToY(y) {
    const target = captureState.scrollTarget;
    const clampedY = Math.max(0, y);
    if (!target || target.type === 'window') {
      window.scrollTo({ top: clampedY, left: captureState.originalScrollLeft, behavior: 'instant' });
    } else {
      target.element.scrollTop = clampedY;
    }
  }

  /**
   * ซ่อน Element ชั่วคราวด้วยทั้ง visibility: hidden และ opacity: 0
   */
  function hideElementTemporarily(el) {
    if (!el || captureState.hiddenElementSet.has(el)) return;
    captureState.hiddenElementSet.add(el);
    captureState.hiddenElements.push({
      element: el,
      originalVisibility: el.style.getPropertyValue('visibility'),
      originalVisibilityPriority: el.style.getPropertyPriority('visibility'),
      originalOpacity: el.style.getPropertyValue('opacity'),
      originalOpacityPriority: el.style.getPropertyPriority('opacity'),
      originalPointerEvents: el.style.getPropertyValue('pointer-events'),
      originalPointerEventsPriority: el.style.getPropertyPriority('pointer-events')
    });
    el.style.setProperty('visibility', 'hidden', 'important');
    el.style.setProperty('opacity', '0', 'important');
    el.style.setProperty('pointer-events', 'none', 'important');
  }

  /**
   * ตรวจว่า Element เป็น Container หลักของหน้าเว็บที่ไม่ควรซ่อนหรือไม่
   */
  function isEssentialPageContainer(el, targetEl, viewportWidth, viewportHeight) {
    if (!el || el === document.body || el === document.documentElement) return true;
    if (targetEl && (el === targetEl || el.contains(targetEl))) return true;

    const rect = el.getBoundingClientRect();
    if (rect.width > viewportWidth * 0.85 && rect.height > viewportHeight * 0.85) {
      return true;
    }
    return false;
  }

  /**
   * ตรวจว่า Element เป็นแถบ Header / Navbar ด้านบนสุดของหน้าเว็บหรือไม่
   */
  function isTopHeaderBanner(el, viewportWidth, viewportHeight) {
    const rect = el.getBoundingClientRect();
    return (
      rect.top >= -15 &&
      rect.top <= 45 &&
      rect.width >= viewportWidth * 0.5 &&
      rect.height <= viewportHeight * 0.28
    );
  }

  /**
   * สำหรับเฟรมที่ 1 (บนสุด):
   * เก็บ Top Navbar ไว้ให้เห็นเป็นธรรมชาติ แต่ซ่อนปุ่มลอย (Floating Chat, ปุ่มช่วยเหลือมุมขวาล่าง, Cookie Banner ล่างจอ)
   * เพื่อไม่ให้ปุ่มลอยไปติดค้างอยู่ตรงรอยต่อกลางภาพ
   */
  function hideBottomFloatingWidgetsOnFirstFrame() {
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const targetEl =
      captureState.scrollTarget && captureState.scrollTarget.type === 'element'
        ? captureState.scrollTarget.element
        : null;

    const allElements = document.querySelectorAll('*');
    for (const el of allElements) {
      if (captureState.hiddenElementSet.has(el)) continue;
      if (isEssentialPageContainer(el, targetEl, viewportWidth, viewportHeight)) continue;

      const style = window.getComputedStyle(el);
      if (style.display === 'none') continue;

      const pos = style.position;
      if (pos === 'fixed' || pos === 'sticky') {
        // ถ้าเป็น Top Header ด้านบนสุด ให้ปล่อยไว้ในเฟรมแรก
        if (isTopHeaderBanner(el, viewportWidth, viewportHeight)) {
          continue;
        }
        // ถ้าเป็นปุ่มลอยมุมขวาล่าง แถบลอยด้านข้าง หรือแบนเนอร์เกาะขอบล่าง ให้ซ่อนตั้งแต่เฟรมแรกเลย
        const rect = el.getBoundingClientRect();
        if (rect.top > viewportHeight * 0.22 || rect.width < viewportWidth * 0.4) {
          hideElementTemporarily(el);
        }
      }
    }
  }

  /**
   * สำหรับเฟรมที่ 2 เป็นต้นไป:
   * ซ่อน Elements ที่มี position: fixed หรือ sticky ทั้งหมด รวมถึง Navbar ที่เกาะขอบจอ
   */
  function hideFixedAndStickyElements() {
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const currentScrollY = getRawScrollTop();

    const targetEl =
      captureState.scrollTarget && captureState.scrollTarget.type === 'element'
        ? captureState.scrollTarget.element
        : null;

    const allElements = document.querySelectorAll('*');
    for (const el of allElements) {
      if (captureState.hiddenElementSet.has(el)) continue;
      if (isEssentialPageContainer(el, targetEl, viewportWidth, viewportHeight)) continue;

      const style = window.getComputedStyle(el);
      if (style.display === 'none') continue;

      const pos = style.position;

      // ชั้นที่ 1: ตรวจจับ CSS position: fixed หรือ sticky โดยตรง
      if (pos === 'fixed' || pos === 'sticky') {
        hideElementTemporarily(el);
        continue;
      }

      // ชั้นที่ 2: กรณีเลื่อนหน้าจอลงมาแล้ว ตรวจจับ Semantic Navbar / Header ที่เกาะขอบบนจอ
      if (currentScrollY > 30) {
        const tag = el.tagName;
        const role = el.getAttribute('role');
        const isNavOrHeader =
          tag === 'NAV' ||
          tag === 'HEADER' ||
          role === 'navigation' ||
          role === 'banner';

        if (isNavOrHeader) {
          const rect = el.getBoundingClientRect();
          const isPinnedAtTop =
            rect.top >= -10 &&
            rect.top <= 30 &&
            rect.height > 20 &&
            rect.height < viewportHeight * 0.3 &&
            rect.width > viewportWidth * 0.5;

          if (isPinnedAtTop) {
            hideElementTemporarily(el);
          }
        }
      }
    }
  }

  /**
   * คืนค่า Elements ที่ถูกซ่อนไว้ทั้งหมด
   */
  function restoreFixedAndStickyElements() {
    for (const item of captureState.hiddenElements) {
      try {
        if (item.originalVisibility) {
          item.element.style.setProperty('visibility', item.originalVisibility, item.originalVisibilityPriority);
        } else {
          item.element.style.removeProperty('visibility');
        }

        if (item.originalOpacity) {
          item.element.style.setProperty('opacity', item.originalOpacity, item.originalOpacityPriority);
        } else {
          item.element.style.removeProperty('opacity');
        }

        if (item.originalPointerEvents) {
          item.element.style.setProperty('pointer-events', item.originalPointerEvents, item.originalPointerEventsPriority);
        } else {
          item.element.style.removeProperty('pointer-events');
        }
      } catch (_) {}
    }
    captureState.hiddenElements = [];
    captureState.hiddenElementSet.clear();
  }

  /**
   * เลิกการแคปโดยไม่มีคำสั่งจาก background (ย้ายหน้า หรือ background หยุดทำงาน): คืนสภาพหน้า
   * และล้าง token เพื่อให้ PING และ SCROLL_TO ที่ค้างอยู่ไม่ถือว่าเป็นการแคปเดิมต่อ
   */
  function abandonCapture() {
    cleanupPage();
    captureState.docToken = null;
  }

  function urlWithoutHash(href) {
    try {
      const u = new URL(href);
      u.hash = '';
      return u.href;
    } catch (_) {
      return href || '';
    }
  }

  /**
   * ตรวจการย้ายหน้าภายในเว็บแบบ SPA ที่ผู้ใช้ทำเองระหว่างแคป (คลิกลิงก์ / กด Back-Forward)
   * เอกสารและ docToken ยังเป็นตัวเดิม และ origin ไม่เปลี่ยน background จึงตรวจเองไม่ได้
   * แต่ path/query ที่เว็บเปลี่ยนเองด้วย history.pushState ระหว่างเลื่อน (ไม่มีการคลิก) ต้องไม่ถูกนับ
   */
  function watchUserNavigation() {
    captureState.knownUrl = urlWithoutHash(window.location.href);
    captureState.navArmedFrom = null;
    captureState.routeChanged = false;

    captureState.navClickListener = (e) => {
      if (!e || !e.isTrusted || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      const link = e.target && typeof e.target.closest === 'function' ? e.target.closest('a[href]') : null;
      if (!link || link.hasAttribute('download')) return;
      const target = (link.getAttribute('target') || '').toLowerCase();
      if (target && target !== '_self' && target !== '_top' && target !== '_parent') return; // เปิดแท็บใหม่
      let dest;
      try {
        dest = new URL(link.getAttribute('href'), window.location.href);
      } catch (_) {
        return;
      }
      if (!/^(https?|file):$/.test(dest.protocol)) return; // javascript:, mailto: ฯลฯ
      const from = urlWithoutHash(window.location.href);
      if (urlWithoutHash(dest.href) === from) return; // ลิงก์ #anchor ในหน้าเดียวกัน
      captureState.navArmedFrom = from;
    };
    captureState.popStateListener = () => {
      // pushState ไม่ยิง popstate: มาถึงตรงนี้ได้แค่ตอนผู้ใช้กด Back/Forward
      if (urlWithoutHash(window.location.href) !== captureState.knownUrl) {
        captureState.routeChanged = true;
      }
    };
    window.addEventListener('click', captureState.navClickListener, true);
    window.addEventListener('popstate', captureState.popStateListener);
  }

  /** ผู้ใช้ย้ายหน้าในเว็บ SPA แล้วหรือยัง (ค่าติดค้างจนจบการแคป) และจด URL ล่าสุดไว้ให้ popstate ใช้เทียบ */
  function hasRouteChanged() {
    const current = urlWithoutHash(window.location.href);
    if (captureState.navArmedFrom !== null && current !== captureState.navArmedFrom) {
      captureState.routeChanged = true;
    }
    if (!captureState.routeChanged) captureState.knownUrl = current;
    return captureState.routeChanged;
  }

  /**
   * เปิด port ค้างไว้ตลอดการแคป: ถ้า service worker หยุดกลางทาง (crash, ถูกสั่งหยุด, ส่วนขยายถูก reload)
   * Chrome จะตัด port ให้ จึงคืนสภาพหน้าได้เองโดยไม่ต้องรอ RESTORE_PAGE ที่จะไม่มีวันมาถึง
   */
  function watchBackground() {
    let port;
    try {
      port = chrome.runtime.connect({ name: 'capture' });
    } catch (_) {
      return; // แคปต่อได้ตามปกติ แค่ไม่มีตัวเฝ้า
    }
    captureState.port = port;
    port.onDisconnect.addListener(() => {
      void chrome.runtime?.lastError;
      if (captureState.port !== port) return; // port ของการแคปครั้งก่อน
      abandonCapture();
      try {
        // ปลุก service worker ตัวใหม่ให้มาแก้ badge ที่ค้าง (หลัง reload ส่วนขยาย context เดิมใช้ไม่ได้แล้ว)
        chrome.runtime.sendMessage({ type: 'CAPTURE_INTERRUPTED' })?.catch?.(() => {});
      } catch (_) {}
    });
  }

  /**
   * เตรียมหน้าเว็บก่อนเริ่มแคป
   */
  function preparePage(hideSticky = true) {
    cleanupPage();

    captureState.isCapturing = true;
    captureState.scrollTarget = findMainScrollTarget();

    if (captureState.scrollTarget.type === 'window') {
      captureState.originalScrollTop = window.scrollY || 0;
      captureState.originalScrollLeft = window.scrollX || 0;
    } else {
      captureState.originalScrollTop = captureState.scrollTarget.element.scrollTop;
      captureState.originalScrollLeft = captureState.scrollTarget.element.scrollLeft;
    }

    const styleEl = document.createElement('style');
    styleEl.id = '__scrollsnap_hide_scrollbars__';
    styleEl.textContent = `
      * {
        scroll-behavior: auto !important;
        scrollbar-width: none !important;
        -ms-overflow-style: none !important;
      }
      *::-webkit-scrollbar {
        display: none !important;
        width: 0 !important;
        height: 0 !important;
      }
    `;
    (document.head || document.documentElement).appendChild(styleEl);
    captureState.styleElement = styleEl;

    captureState.escListener = (e) => {
      if (e.key === 'Escape' && captureState.isCapturing) {
        e.preventDefault();
        e.stopPropagation();
        chrome.runtime.sendMessage({ type: 'USER_STOP_CAPTURE' });
      }
    };
    window.addEventListener('keydown', captureState.escListener, true);

    // ผู้ใช้ย้ายไปหน้าอื่นกลางทาง: RESTORE_PAGE จะมาไม่ถึงหน้านี้แล้ว แต่เบราว์เซอร์อาจเก็บหน้าไว้ใน
    // back/forward cache แล้วนำกลับมาเมื่อกด Back จึงต้องคืนสภาพก่อนหน้าถูกซ่อน
    captureState.pageHideListener = abandonCapture;
    window.addEventListener('pagehide', captureState.pageHideListener);
    watchUserNavigation();
    watchBackground();

    // เลื่อนขึ้นไปบนสุด (เฟรมแรก)
    scrollToY(0);

    // บันทึกความสูงเริ่มต้นและเลือก Element อ้างอิงตอน scrollY = 0
    const docEl = document.scrollingElement || document.documentElement;
    captureState.initialScrollHeight = Math.max(
      docEl.scrollHeight,
      document.body ? document.body.scrollHeight : 0,
      document.documentElement.scrollHeight
    );
    selectContentAnchor();

    // ซ่อนปุ่มลอยมุมขวาล่างตั้งแต่เฟรมแรก (แต่เก็บ Top Navbar ไว้)
    if (hideSticky) {
      hideBottomFloatingWidgetsOnFirstFrame();
    }

    // token ของการเตรียมหน้าครั้งนี้: background ใช้ PING ตรวจว่ายังเป็นเอกสารเดิมระหว่างแคป
    captureState.docToken = Math.random().toString(36).slice(2);

    return {
      ...getMetrics(),
      // ว่างได้ หน้า Preview จะใช้ชื่อสำรอง 'scrollsnap' / 'ScrollSnap' เอง
      pageTitle: document.title || '',
      pageUrl: window.location.href,
      // ตัวแสดง PDF ของเบราว์เซอร์: เนื้อหาอยู่ในส่วนที่ส่วนขยายเลื่อนไม่ได้ จึงแคปได้แค่จอเดียว
      isPdfViewer: document.contentType === 'application/pdf',
      docToken: captureState.docToken
    };
  }

  /**
   * คืนค่าหน้าเว็บกลับสู่สภาพปกติ
   */
  function cleanupPage() {
    captureState.isCapturing = false;
    restoreFixedAndStickyElements();

    if (captureState.styleElement) {
      captureState.styleElement.remove();
      captureState.styleElement = null;
    }

    if (captureState.escListener) {
      window.removeEventListener('keydown', captureState.escListener, true);
      captureState.escListener = null;
    }

    if (captureState.pageHideListener) {
      window.removeEventListener('pagehide', captureState.pageHideListener);
      captureState.pageHideListener = null;
    }

    if (captureState.navClickListener) {
      window.removeEventListener('click', captureState.navClickListener, true);
      captureState.navClickListener = null;
    }

    if (captureState.popStateListener) {
      window.removeEventListener('popstate', captureState.popStateListener);
      captureState.popStateListener = null;
    }

    if (captureState.port) {
      const port = captureState.port;
      captureState.port = null; // ล้างก่อน: การปิดเองต้องไม่ถูกตีว่า background หยุด
      try {
        port.disconnect();
      } catch (_) {}
    }

    if (captureState.scrollTarget) {
      try {
        scrollToY(captureState.originalScrollTop);
      } catch (_) {}
      captureState.scrollTarget = null;
    }

    captureState.anchorElement = null;
    captureState.anchorInitialDocTop = 0;
  }

  /**
   * เรียก callback หลังเฟรมถัดไป แต่ไม่พึ่ง requestAnimationFrame อย่างเดียว:
   * แท็บที่ถูกซ่อน (ผู้ใช้สลับแท็บ) Chrome จะหยุด rAF ทำให้ SCROLL_TO ไม่ตอบกลับและการแคปค้าง
   * จึงมี setTimeout สำรองเสมอ (ทำงานแม้ถูก throttle) — เรียก callback เพียงครั้งเดียว
   * fallbackMs: เวลาสำรองขณะแท็บแสดงอยู่ (แท็บที่ซ่อนใช้ 120 ms เสมอ เพราะไม่มีเฟรมให้รอ)
   */
  function afterNextFrame(callback, fallbackMs = 120) {
    let done = false;
    const run = () => {
      if (done) return;
      done = true;
      callback();
    };
    const canPaint = typeof requestAnimationFrame === 'function' && !document.hidden;
    if (canPaint) {
      requestAnimationFrame(run);
    }
    setTimeout(run, canPaint ? fallbackMs : 120);
  }

  // รับคำสั่งจาก Background Service Worker
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'PREPARE_PAGE') {
      try {
        const info = preparePage(message.hideFixed !== false);
        // ตอบเมื่อหน้าวาดที่ตำแหน่งบนสุดแล้วจริง (rAF สองรอบ = เฟรมแรกหลังเลื่อนถูกส่งไปแสดงแล้ว)
        // ถ้าตอบทันที หน้าที่วาดใหม่ช้าจะถูกแคปเฟรมแรกเป็นภาพของตำแหน่งเลื่อนเดิม
        afterNextFrame(
          () => afterNextFrame(() => sendResponse({ ok: true, info }), PREPARE_PAINT_FALLBACK_MS),
          PREPARE_PAINT_FALLBACK_MS
        );
      } catch (error) {
        // คืนสภาพหน้าเว็บทันที (style ซ่อน scrollbar, Esc listener, element ที่ถูกซ่อน)
        cleanupPage();
        sendResponse({
          ok: false,
          error: error.message || 'ไม่สามารถหาพื้นที่ scroll container ใน viewport ได้'
        });
      }
      return true;
    }

    if (message.type === 'SCROLL_TO') {
      // หน้าอาจถูกคืนสภาพระหว่างรอ (ย้ายหน้าแล้วกด Back กลับมาจาก back/forward cache) ซึ่ง timer ที่ค้างอยู่
      // จะทำงานต่อ ต้องไม่ซ่อน element หรือเลื่อนหน้าอีก
      const token = captureState.docToken;
      const isStale = () => captureState.docToken !== token;
      try {
        // 1. คำนวณพิกัด raw scroll เป้าหมาย (หักลบระยะ collapseOffset ที่ตรวจพบก่อนหน้า)
        const currentCollapse = getLayoutCollapseOffset();
        const initialRawTarget = Math.max(1, message.targetY - currentCollapse);
        scrollToY(initialRawTarget);

        // 2. รอให้ Scroll Event ของเว็บไซต์ทำงานเสร็จ (เช่น สลับคลาส Navbar เป็น fixed)
        afterNextFrame(() => {
          setTimeout(() => {
            if (isStale()) return;
            try {
              if (message.hideFixed) {
                hideFixedAndStickyElements();
              }

              // 3. ตรวจวัดว่าหลังเลื่อนแล้ว เนื้อหากระโดดขึ้นเพราะ Navbar ยุบตัวออกจาก Flow หรือไม่
              // ถ้าเพิ่งเกิดการยุบตัวในจังหวะนี้ ให้ถอย scroll ลงมาชดเชยทันที เพื่อให้รอยต่อเฟรม 1 กับ 2 ไม่แหว่ง!
              const newCollapse = getLayoutCollapseOffset();
              if (newCollapse > 0 && newCollapse !== currentCollapse) {
                const compensatedRawY = Math.max(1, message.targetY - newCollapse);
                scrollToY(compensatedRawY);
                if (message.hideFixed) {
                  hideFixedAndStickyElements();
                }
              }

              afterNextFrame(() => {
                if (isStale()) return;
                try {
                  hasRouteChanged(); // จด URL ที่เว็บ pushState ระหว่างเลื่อนครั้งนี้ ให้ popstate เทียบได้ถูก
                  const metrics = getMetrics();
                  sendResponse({ ok: true, metrics });
                } catch (error) {
                  sendResponse({
                    ok: false,
                    error: error.message || 'ไม่สามารถหาพื้นที่ scroll container ใน viewport ได้'
                  });
                }
              });
            } catch (error) {
              sendResponse({
                ok: false,
                error: error.message || 'ไม่สามารถเลื่อน scroll container ได้'
              });
            }
          }, 90);
        });
      } catch (error) {
        sendResponse({
          ok: false,
          error: error.message || 'ไม่สามารถเลื่อน scroll container ได้'
        });
      }
      return true;
    }

    if (message.type === 'PING') {
      sendResponse({ ok: true, token: captureState.docToken, routeChanged: hasRouteChanged() });
      return false;
    }

    if (message.type === 'RESTORE_PAGE') {
      cleanupPage();
      sendResponse({ ok: true });
      return true;
    }
  });
})();
