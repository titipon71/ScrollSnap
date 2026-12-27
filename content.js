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

  // URL ที่เปลี่ยนภายในเวลานี้ (ms) หลังผู้ใช้กดลิงก์/ปุ่ม อาจเป็นการย้ายหน้า (เผื่อ router ที่โหลดข้อมูลก่อนเปลี่ยน URL)
  // ตัดสินจากเนื้อหาที่เห็นว่าถูกเปลี่ยนไปหรือไม่ — ดู checkRouteChange
  const USER_NAV_WINDOW_MS = 10000;
  // หน้าที่แทบไม่มีข้อความหรือรูปให้เทียบ: ดูได้แค่เวลา จึงใช้ช่วงสั้น
  const USER_NAV_BLIND_WINDOW_MS = 1000;
  const MIN_CONTENT_SAMPLES = 3;
  const CLICKABLE_SELECTOR =
    'a[href], button, input, select, textarea, summary, label, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="option"], [onclick], [contenteditable]';

  // ถึงท้ายหน้าแล้วรอดูว่าเว็บโหลดเนื้อหาเพิ่มหรือไม่ (ms นับจากการเลื่อนครั้งสุดท้าย)
  const GROWTH_MIN_WAIT_MS = 1000;
  const GROWTH_MAX_WAIT_MS = 3000; // นับจากปฏิกิริยาล่าสุดของหน้าต่อการเลื่อน เช่น แสดงวงกลมหมุน

  const MAX_ANCHORS = 5;

  // ซ่อนทั้ง visibility และ opacity: ลูกที่ตั้ง visibility: visible เองจะได้ไม่โผล่มา
  const HIDDEN_STYLES = { visibility: 'hidden', opacity: '0', 'pointer-events': 'none' };
  // sticky ที่ไม่มี top/bottom จะอยู่ตำแหน่งปกติในหน้า ไม่เกาะจอ โดยการเกาะซ้าย/ขวาและการจัดวางอื่นไม่เปลี่ยน
  const UNSTUCK_STYLES = { top: 'auto', bottom: 'auto' };

  let captureState = {
    isCapturing: false,
    scrollTarget: null, // 'window' หรือ DOM Element
    originalScrollTop: 0,
    originalScrollLeft: 0,
    initialScrollHeight: 0,
    overriddenStyles: new Map(), // element → { property: [ค่า inline เดิม, priority เดิม] }
    headerPositions: new WeakMap(), // <nav>/<header> → ตำแหน่งในเอกสารตอนตรวจครั้งก่อน
    styleElement: null,
    escListener: null,
    pageHideListener: null,
    navListenerRemovers: [],
    knownUrl: '', // URL (ไม่นับ #hash) ล่าสุดที่เห็นและยังถือว่าเป็นหน้าเดิม
    inInputTask: false, // กำลังอยู่ในจังหวะเดียวกับการคลิก/กด Enter ของผู้ใช้
    navInput: null, // การกดลิงก์/ปุ่มครั้งล่าสุด { at, samples, urlChanged }
    clickedLinkUrls: new Set(), // ปลายทางของลิงก์ที่ผู้ใช้คลิกระหว่างแคป
    pageChangesUrl: false, // เว็บนี้เคยเปลี่ยน URL เองระหว่างแคป (เช่น infinite scroll)
    routeChanged: false,
    port: null,
    docToken: null,
    anchors: [], // element อ้างอิงในเนื้อหา { element, layoutTop, docTop } วัดตอนอยู่บนสุดของหน้า
    scrolledAt: 0,
    reactedAt: 0,
    growthObserver: null
  };

  /** ตัวเลื่อนหลักเมื่อเป็น element ในหน้า (null = เลื่อนทั้งหน้าต่าง) */
  function getTargetElement() {
    const target = captureState.scrollTarget;
    return target && target.type === 'element' ? target.element : null;
  }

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

  /** ตัวเองหรือบรรพบุรุษลอยตามจอ (fixed/sticky) หรือไม่ */
  function isInsideFloating(el) {
    for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
      const { position } = window.getComputedStyle(node);
      if (position === 'fixed' || position === 'sticky') return true;
    }
    return false;
  }

  /**
   * ตำแหน่งแนวตั้งตามการจัดหน้า: ไม่ขึ้นกับการเลื่อน และไม่รวม transform
   * (การ์ดที่เล่นแอนิเมชันเลื่อนขึ้นตอนปรากฏ ไม่ได้ทำให้เนื้อหาอื่นขยับ)
   */
  function getLayoutTop(el) {
    let top = 0;
    for (let node = el; node; node = node.offsetParent) {
      top += node.offsetTop + (node === el ? 0 : node.clientTop);
    }
    return top;
  }

  /**
   * เลือก Element อ้างอิงในเนื้อหาหลัก (Anchor) เพื่อใช้วัดระยะเลื่อนจริง
   * ป้องกันปัญหา Navbar เปลี่ยนจาก static/relative ไปเป็น fixed แล้วทำให้เนื้อหาทั้งหน้ากระตุกขึ้น
   * ใช้หลายตัวเพื่อแยก "ทั้งหน้าขยับ" ออกจาก "ตัวเดียวขยับ"
   */
  function selectContentAnchors() {
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const targetEl = getTargetElement();
    const anchors = [];

    // สแกนหา Element ในเนื้อหาที่อยู่บริเวณกลางค่อนล่างของหน้าจอแรก
    for (const el of document.querySelectorAll('section, main, article, div, h1, h2, img')) {
      if (anchors.length >= MAX_ANCHORS) break;
      if (el === document.body || el === document.documentElement || el === targetEl) continue;
      if (targetEl && !targetEl.contains(el)) continue;
      // ลูกของตัวที่เลือกแล้วขยับไปพร้อมกัน ถ้านับด้วยจะเป็นเสียงซ้ำ
      if (anchors.some((anchor) => anchor.element.contains(el))) continue;

      const rect = el.getBoundingClientRect();
      const isUsable =
        rect.top > viewportHeight * 0.35 &&
        rect.top < viewportHeight * 1.5 &&
        rect.width > viewportWidth * 0.3 &&
        rect.height > 40 &&
        rect.height < viewportHeight * 2;
      if (!isUsable || window.getComputedStyle(el).visibility === 'hidden') continue;

      // ต้องไม่อยู่ภายใต้ header หรือ nav และไม่ลอยตามจอ
      if (el.closest('header, nav, [role="navigation"], [role="banner"]') || isInsideFloating(el)) continue;

      anchors.push({ element: el, layoutTop: getLayoutTop(el), docTop: rect.top + getRawScrollTop() });
    }
    captureState.anchors = anchors;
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
   * ระยะระหว่าง 15px ถึง 200px ถือว่าเกิดจากการยุบตัวของ Header/Navbar
   */
  function getLayoutCollapseOffset() {
    const rawScroll = getRawScrollTop();
    if (rawScroll <= 5) return 0;

    const anchors = captureState.anchors.filter(
      ({ element }) => element.isConnected && element.getClientRects().length > 0
    );
    if (anchors.length > 0) {
      const moves = anchors.map((anchor) => ({ anchor, shift: anchor.layoutTop - getLayoutTop(anchor.element) }));
      // เนื้อหายุบขึ้นทั้งหน้า = element อ้างอิงเกินครึ่งขยับเท่ากัน
      const common = moves.find(
        ({ shift }) => moves.filter((m) => Math.abs(m.shift - shift) <= 2).length * 2 > moves.length
      );
      if (!common || common.shift < 15 || common.shift > 200) return 0;
      // offsetTop เป็นจำนวนเต็ม: ใช้ค่าทศนิยมจาก rect ถ้าสอดคล้องกัน แล้วปัดลง pixel จริงแบบที่เบราว์เซอร์วาด
      const exact = common.anchor.docTop - (common.anchor.element.getBoundingClientRect().top + rawScroll);
      const dpr = window.devicePixelRatio || 1;
      return toDevicePixel(Math.abs(exact - common.shift) < 1 ? exact : common.shift, dpr) / dpr;
    }

    // Fallback เมื่อไม่มี element อ้างอิงเหลือให้วัด: เช็คจาก scrollHeight ที่หดสั้นลง
    // (ถ้ามี ต้องเชื่อ element อ้างอิง: หน้าอาจสั้นลงเพราะส่วนที่อยู่ด้านล่างหายไป ซึ่งไม่ทำให้เนื้อหาด้านบนขยับ)
    if (!getTargetElement()) {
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

  /** ขนาดหน้าต่างและ DPR: background ใช้ดูว่าผู้ใช้ปรับขนาดหรือซูมระหว่างแคปหรือไม่ (ไม่ขึ้นกับ scrollbar ที่ถูกซ่อน) */
  function getWindowSize() {
    return { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1 };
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
        windowSize: getWindowSize(),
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
      // เส้นขอบไม่เลื่อนตามเนื้อหา: นับรวมจะเลื่อนเกินส่วนที่เห็นจริง ทำให้เนื้อหาขาดที่ทุกรอยต่อ
      // (ใช้ความหนาจาก style เพราะ clientTop/clientHeight ปัดเป็นจำนวนเต็ม)
      const style = window.getComputedStyle(el);
      const border = (side) => parseFloat(style[`border${side}Width`]) || 0;
      const visibleTop = Math.max(0, rect.top + border('Top'));
      const visibleLeft = Math.max(0, rect.left + border('Left'));
      const visibleBottom = Math.min(viewportHeight, rect.bottom - border('Bottom'));
      const visibleRight = Math.min(viewportWidth, rect.right - border('Right'));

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
        windowSize: getWindowSize(),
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

  /** ตั้ง inline style ชั่วคราวแบบ !important โดยจำค่าเดิมไว้คืนตอนจบการแคป */
  function overrideStyles(el, styles) {
    const original = captureState.overriddenStyles.get(el) || {};
    for (const [property, value] of Object.entries(styles)) {
      if (!(property in original)) {
        original[property] = [el.style.getPropertyValue(property), el.style.getPropertyPriority(property)];
      }
      el.style.setProperty(property, value, 'important');
    }
    captureState.overriddenStyles.set(el, original);
  }

  /** ยังมีผลอยู่หรือไม่ (สคริปต์ของหน้าอาจเขียน inline style ทับระหว่างแคป) */
  function hasStyles(el, styles) {
    return Object.entries(styles).every(
      ([property, value]) =>
        el.style.getPropertyPriority(property) === 'important' && el.style.getPropertyValue(property) === value
    );
  }

  /** คืน inline style ที่ถูกแก้ไว้ทั้งหมด */
  function restoreStyles() {
    for (const [el, original] of captureState.overriddenStyles) {
      try {
        for (const [property, [value, priority]] of Object.entries(original)) {
          if (value) {
            el.style.setProperty(property, value, priority);
          } else {
            el.style.removeProperty(property);
          }
        }
      } catch (_) {}
    }
    captureState.overriddenStyles.clear();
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
   * sticky เกาะขอบของกล่องเลื่อนที่ใกล้ที่สุด: คืน true เมื่อกล่องนั้นคือตัวที่เรากำลังเลื่อน
   * (หัวตารางที่เกาะกล่องเลื่อนย่อยในหน้าไม่ได้ขยับตามการแคป ต้องปล่อยไว้ตามที่ผู้ใช้เห็น)
   */
  function sticksToScrollTarget(el, targetEl, cache) {
    const passed = [];
    let node = el.parentElement;
    let result;
    while (result === undefined) {
      if (node && node === targetEl) {
        result = true;
      } else if (!node || node === document.body || node === document.documentElement) {
        result = !targetEl;
      } else if (cache.has(node)) {
        result = cache.get(node);
      } else {
        const { overflowX, overflowY } = window.getComputedStyle(node);
        if (/auto|scroll|hidden|overlay/.test(`${overflowX} ${overflowY}`)) {
          result = false;
        } else {
          passed.push(node);
          node = node.parentElement;
        }
      }
    }
    for (const ancestor of passed) cache.set(ancestor, result);
    return result;
  }

  /**
   * <nav>/<header> ที่สคริปต์ของหน้าเลื่อนตามจอเอง (ไม่ได้ใช้ fixed/sticky): เกาะขอบบน และขยับไปกับการเลื่อนตั้งแต่ตรวจครั้งก่อน
   * หัวข้อปกติของบทความที่บังเอิญอยู่ขอบบนของเฟรมพอดีจะไม่ขยับในเอกสาร จึงไม่ถูกนับ
   */
  function isPinnedByScript(el, viewportWidth, viewportHeight) {
    const role = el.getAttribute('role');
    if (el.tagName !== 'NAV' && el.tagName !== 'HEADER' && role !== 'navigation' && role !== 'banner') return false;

    const rect = el.getBoundingClientRect();
    const rawScroll = getRawScrollTop();
    const docTop = rect.top + rawScroll;
    const previous = captureState.headerPositions.get(el);
    captureState.headerPositions.set(el, { docTop, rawScroll });
    if (!previous || docTop - previous.docTop <= (rawScroll - previous.rawScroll) / 2) return false;

    return (
      rect.top >= -10 &&
      rect.top <= 30 &&
      rect.height > 20 &&
      rect.height < viewportHeight * 0.3 &&
      rect.width > viewportWidth * 0.5
    );
  }

  /**
   * เฟรมที่ 1 (บนสุด): เก็บ Top Navbar ไว้ให้เห็นเป็นธรรมชาติ แต่ซ่อนปุ่มลอย (Floating Chat, ปุ่มช่วยเหลือมุมขวาล่าง,
   * Cookie Banner ล่างจอ) เพื่อไม่ให้ปุ่มลอยไปติดค้างอยู่ตรงรอยต่อกลางภาพ
   */
  function belongsInFirstFrame(el, viewportWidth, viewportHeight) {
    if (isTopHeaderBanner(el, viewportWidth, viewportHeight)) return true;
    const rect = el.getBoundingClientRect();
    return rect.top <= viewportHeight * 0.22 && rect.width >= viewportWidth * 0.4;
  }

  /**
   * กันไม่ให้ส่วนที่ลอยตามจอติดซ้ำในทุกเฟรม (เรียกก่อนแคปแต่ละเฟรม เพราะหน้าอาจเพิ่ม element ใหม่ระหว่างเลื่อน)
   * - fixed: ซ่อน (เฟรมแรกเก็บ Navbar ด้านบนไว้)
   * - sticky: ให้อยู่ตำแหน่งปกติในหน้า จึงถูกแคปครั้งเดียวตรงที่ของมัน ถ้าซ่อนแทน คอลัมน์ที่ตรึงไว้ของตาราง
   *   แถบข้าง หรือหัวข้อที่ยังไม่ได้เกาะจอจะหายไปจากภาพ
   *
   * อ่านค่าของทุก element ให้ครบก่อนแล้วจึงแก้ style ทีเดียว: ถ้าอ่านสลับกับแก้ เบราว์เซอร์ต้องจัดหน้าใหม่ทุกตัว
   * (หน้าที่มี sticky หลายพันตัวเคยใช้เวลาเกิน 10 วินาทีจนเริ่มแคปไม่ได้)
   */
  function suppressFloatingElements(isFirstFrame) {
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const targetEl = getTargetElement();
    const stickyCache = new Map();
    const toHide = [];
    const toUnstick = [];

    for (const el of document.querySelectorAll('*')) {
      const { position, display } = window.getComputedStyle(el);
      if (display === 'none' || !el.style) continue;

      if (position === 'fixed') {
        if (hasStyles(el, HIDDEN_STYLES)) continue;
        if (isEssentialPageContainer(el, targetEl, viewportWidth, viewportHeight)) continue;
        if (isFirstFrame && belongsInFirstFrame(el, viewportWidth, viewportHeight)) continue;
        toHide.push(el);
      } else if (position === 'sticky') {
        if (hasStyles(el, UNSTUCK_STYLES)) continue;
        if (isEssentialPageContainer(el, targetEl, viewportWidth, viewportHeight)) continue;
        if (sticksToScrollTarget(el, targetEl, stickyCache)) toUnstick.push(el);
      } else if (
        isPinnedByScript(el, viewportWidth, viewportHeight) &&
        !isEssentialPageContainer(el, targetEl, viewportWidth, viewportHeight)
      ) {
        toHide.push(el);
      }
    }

    for (const el of toHide) overrideStyles(el, HIDDEN_STYLES);
    for (const el of toUnstick) overrideStyles(el, UNSTUCK_STYLES);
  }

  /**
   * เลิกการแคปโดยไม่มีคำสั่งจาก background (ย้ายหน้า หรือ background หยุดทำงาน): คืนสภาพหน้า
   * และล้าง token เพื่อให้ PING และ SCROLL_TO ที่ค้างอยู่ไม่ถือว่าเป็นการแคปเดิมต่อ
   */
  function abandonCapture() {
    cleanupPage();
    captureState.docToken = null;
  }

  /** URL ที่ใช้เทียบว่าเป็นหน้าเดียวกัน: ไม่นับ #hash และ / ท้าย path (router มักเติมหรือตัดเอง) */
  function pageUrl(href) {
    try {
      const u = new URL(href);
      u.hash = '';
      u.pathname = u.pathname.replace(/\/+$/, '');
      return u.href;
    } catch (_) {
      return href || '';
    }
  }

  function ownText(el) {
    let text = '';
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) text += node.data;
    }
    return text.trim().slice(0, 200);
  }

  /** ข้อความและรูปที่เห็นอยู่ตอนนี้ สุ่มจากจุดที่กระจายทั่วจอ (element → ข้อความของมัน) */
  function sampleVisibleContent() {
    const { width, height } = getVisibleViewportSize();
    const targetEl = getTargetElement();
    const columns = 6;
    const rows = 8;
    const samples = new Map();
    for (let i = 0; i < columns * rows; i++) {
      const x = (((i % columns) + 0.5) * width) / columns;
      const y = ((Math.floor(i / columns) + 0.5) * height) / rows;
      const leaf = document.elementsFromPoint(x, y).find(
        (el) =>
          (!targetEl || targetEl.contains(el)) &&
          (/^(img|svg|video|canvas|iframe)$/i.test(el.tagName) || ownText(el)) &&
          el.getBoundingClientRect().height <= height
      );
      if (leaf) samples.set(leaf, ownText(leaf));
    }
    return samples;
  }

  /** เนื้อหาที่เคยเห็นหายไปหรือถูกแทนที่ตั้งแต่ครึ่งหนึ่งขึ้นไป */
  function isContentReplaced(samples) {
    if (samples.size < MIN_CONTENT_SAMPLES) return false;
    let gone = 0;
    for (const [el, text] of samples) {
      if (!el.isConnected || el.getClientRects().length === 0 || ownText(el) !== text) gone += 1;
    }
    return gone * 2 >= samples.size;
  }

  function isClickable(target) {
    if (!target || typeof target.closest !== 'function') return false;
    // เว็บ SPA ที่ใช้ <div> เป็นปุ่มมักบอกด้วย cursor เท่านั้น
    return Boolean(target.closest(CLICKABLE_SELECTOR)) || window.getComputedStyle(target).cursor === 'pointer';
  }

  /**
   * ตรวจการย้ายหน้าภายในเว็บแบบ SPA ที่ผู้ใช้ทำเองระหว่างแคป (คลิกลิงก์/ปุ่ม, กด Enter, Back-Forward)
   * เอกสารและ docToken ยังเป็นตัวเดิม และ origin ไม่เปลี่ยน background จึงตรวจเองไม่ได้
   * แต่ path/query ที่เว็บเปลี่ยนเองด้วย history.pushState ระหว่างเลื่อน ต้องไม่ถูกนับ (เกณฑ์อยู่ใน checkRouteChange)
   */
  function watchUserNavigation() {
    captureState.knownUrl = pageUrl(window.location.href);
    captureState.inInputTask = false;
    captureState.navInput = null;
    captureState.clickedLinkUrls.clear();
    captureState.pageChangesUrl = false;
    captureState.routeChanged = false;

    const listen = (target, type, listener, capture = false) => {
      target.addEventListener(type, listener, capture);
      captureState.navListenerRemovers.push(() => target.removeEventListener(type, listener, capture));
    };
    const noteUserInput = (target) => {
      checkRouteChange(); // URL ที่เปลี่ยนไปก่อนหน้านี้ไม่ได้เกิดจากการกดครั้งนี้
      captureState.inInputTask = true;
      setTimeout(() => { captureState.inInputTask = false; }, 0);
      if (isClickable(target)) {
        captureState.navInput = { at: Date.now(), samples: sampleVisibleContent(), urlChanged: false };
      }
    };

    listen(window, 'click', (e) => {
      if (!e || !e.isTrusted || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      const link = e.target && typeof e.target.closest === 'function' ? e.target.closest('a[href]') : null;
      let dest = null;
      if (link) {
        if (link.hasAttribute('download')) return;
        const target = (link.getAttribute('target') || '').toLowerCase();
        if (target && target !== '_self' && target !== '_top' && target !== '_parent') return; // เปิดแท็บใหม่
        try {
          dest = new URL(link.getAttribute('href'), window.location.href);
        } catch (_) {}
        // ลิงก์ #anchor ในหน้าเดียวกัน แค่เลื่อนหน้า (ส่วน href="#" และ javascript: มักใช้แทนปุ่ม จึงนับเหมือนปุ่ม)
        if (dest && dest.hash.length > 1 && pageUrl(dest.href) === pageUrl(window.location.href)) return;
      }
      noteUserInput(e.target);
      if (dest && pageUrl(dest.href) !== captureState.knownUrl) {
        captureState.clickedLinkUrls.add(pageUrl(dest.href));
      }
    }, true);
    listen(window, 'keydown', (e) => {
      if (e.isTrusted && e.key === 'Enter') noteUserInput(e.target); // เช่น ส่งฟอร์มค้นหา
    }, true);
    // pushState ไม่ยิง popstate: ยิงแค่ตอน Back/Forward
    listen(window, 'popstate', () => checkRouteChange(true));
    // Navigation API ยิงทันทีที่ URL เปลี่ยน จึงเทียบเวลากับการคลิกได้พอดี ไม่ต้องรอ PING รอบถัดไป
    if (window.navigation) {
      listen(window.navigation, 'currententrychange', (e) => checkRouteChange(e.navigationType === 'traverse'));
    }
  }

  /** การกดลิงก์/ปุ่มครั้งล่าสุดที่ยังไม่นานเกินไป */
  function recentNavInput() {
    const input = captureState.navInput;
    return input && Date.now() - input.at <= USER_NAV_WINDOW_MS ? input : null;
  }

  /**
   * ผู้ใช้ย้ายหน้าในเว็บ SPA แล้วหรือยัง (ค่าติดค้างจนจบการแคป)
   * เรียกทุกครั้งที่ URL อาจเปลี่ยน และหลังแคปทุกเฟรม
   * นับว่าย้ายหน้า เมื่อ URL เปลี่ยนและเป็นข้อใดข้อหนึ่ง:
   *   - มาจาก Back/Forward
   *   - เปลี่ยนในจังหวะเดียวกับการคลิก/กด Enter
   *   - ตรงกับปลายทางของลิงก์ที่ผู้ใช้คลิกไว้ (router ที่โหลดช้าอาจเปลี่ยน URL ทีหลังนาน)
   *   - เปลี่ยนหลังผู้ใช้กดลิงก์/ปุ่มไม่นาน และเนื้อหาที่เห็นถูกแทนที่ (เช่น ลิงก์ที่ถูกพาไป URL อื่นต่อ)
   *     หน้าที่ไม่มีเนื้อหาให้เทียบ ใช้แค่เวลา และเฉพาะเว็บที่ไม่เคยเปลี่ยน URL เองระหว่างแคป
   * นอกนั้นถือว่าเว็บเปลี่ยน URL เอง (เช่น infinite scroll) และแคปต่อ
   */
  function checkRouteChange(isTraverse = false) {
    if (captureState.routeChanged) return true;

    const input = recentNavInput();
    const current = pageUrl(window.location.href);
    if (current !== captureState.knownUrl) {
      const isBlindGuess =
        input !== null &&
        input.samples.size < MIN_CONTENT_SAMPLES &&
        Date.now() - input.at <= USER_NAV_BLIND_WINDOW_MS &&
        !captureState.pageChangesUrl;
      if (isTraverse || captureState.inInputTask || captureState.clickedLinkUrls.has(current) || isBlindGuess) {
        captureState.routeChanged = true;
        return true;
      }
      if (input) input.urlChanged = true;
      captureState.pageChangesUrl = true;
      captureState.knownUrl = current;
    }

    // router มักเปลี่ยน URL ก่อนแล้วค่อยเปลี่ยนเนื้อหา จึงต้องดูซ้ำหลังทุกเฟรม ไม่ใช่แค่ตอน URL เปลี่ยน
    if (input && input.urlChanged && isContentReplaced(input.samples)) captureState.routeChanged = true;
    return captureState.routeChanged;
  }

  /**
   * หลังเลื่อนไปเฟรมใหม่ ให้เทียบกับเนื้อหาที่เห็นในเฟรมนี้แทน
   * (เว็บที่ถอดเนื้อหาซึ่งเลื่อนพ้นจอไปไกลออกจากหน้า จะดูเหมือนถูกเปลี่ยนเนื้อหา)
   */
  function refreshContentSamples() {
    const input = recentNavInput();
    if (!input || isContentReplaced(input.samples)) return;
    const samples = sampleVisibleContent();
    if (samples.size >= MIN_CONTENT_SAMPLES) input.samples = samples;
  }

  /** ส่วนหนึ่งของ element อยู่ในจอตอนนี้ */
  function isInView(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const rect = el.getBoundingClientRect();
    return rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight;
  }

  /** เริ่มสังเกตว่าหน้าเพิ่ม/ลบเนื้อหาในจอหลังการเลื่อนครั้งนี้หรือไม่ (เช่น infinite scroll แสดงวงกลมหมุนก่อนโหลดเสร็จ) */
  function watchGrowth() {
    captureState.growthObserver?.disconnect();
    captureState.scrolledAt = Date.now();
    const observer = new MutationObserver((records) => {
      if (!records.some((record) => isInView(record.target))) return;
      captureState.reactedAt = Date.now();
      observer.disconnect(); // รู้แค่ครั้งแรกหลังเลื่อนก็พอ ไม่ต้องตรวจทุกการเปลี่ยนแปลงของหน้า
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    captureState.growthObserver = observer;
  }

  /**
   * หน้าอาจกำลังโหลดเนื้อหาต่อท้ายอยู่ (ใช้ตอนถึงท้ายหน้า)
   * ปฏิกิริยาอาจเกิดจากการเลื่อนครั้งก่อนหน้า: วงกลมหมุนทำให้หน้ายาวขึ้นเล็กน้อย จึงมีการเลื่อนต่ออีกครั้งขณะยังโหลดอยู่
   */
  function mayStillGrow() {
    const now = Date.now();
    return now - captureState.scrolledAt < GROWTH_MIN_WAIT_MS || now - captureState.reactedAt < GROWTH_MAX_WAIT_MS;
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
        scroll-snap-type: none !important;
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
    selectContentAnchors();

    // ซ่อนปุ่มลอยมุมขวาล่างตั้งแต่เฟรมแรก (แต่เก็บ Top Navbar ไว้)
    if (hideSticky) {
      suppressFloatingElements(true);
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
    restoreStyles();
    captureState.headerPositions = new WeakMap();
    captureState.growthObserver?.disconnect();
    captureState.growthObserver = null;
    captureState.reactedAt = 0;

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

    for (const remove of captureState.navListenerRemovers) remove();
    captureState.navListenerRemovers = [];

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

    captureState.anchors = [];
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
      // วัดเฟรมแรกซ้ำ (ผู้ใช้ปรับขนาดหน้าต่าง): ต้องอยู่บนสุดจริงและยังเห็น Navbar
      const isFirstFrame = message.targetY <= 0;
      const minRawTarget = isFirstFrame ? 0 : 1;
      try {
        // 1. คำนวณพิกัด raw scroll เป้าหมาย (หักลบระยะ collapseOffset ที่ตรวจพบก่อนหน้า)
        const currentCollapse = getLayoutCollapseOffset();
        const initialRawTarget = Math.max(minRawTarget, message.targetY - currentCollapse);
        watchGrowth();
        scrollToY(initialRawTarget);

        // 2. รอให้ Scroll Event ของเว็บไซต์ทำงานเสร็จ (เช่น สลับคลาส Navbar เป็น fixed)
        afterNextFrame(() => {
          setTimeout(() => {
            if (isStale()) return;
            try {
              if (message.hideFixed) {
                suppressFloatingElements(isFirstFrame);
              }

              // 3. ตรวจวัดว่าหลังเลื่อนแล้ว เนื้อหากระโดดขึ้นเพราะ Navbar ยุบตัวออกจาก Flow หรือไม่
              // ถ้าเพิ่งเกิดการยุบตัวในจังหวะนี้ ให้ถอย scroll ลงมาชดเชยทันที เพื่อให้รอยต่อเฟรม 1 กับ 2 ไม่แหว่ง!
              const newCollapse = getLayoutCollapseOffset();
              if (newCollapse > 0 && newCollapse !== currentCollapse) {
                const compensatedRawY = Math.max(minRawTarget, message.targetY - newCollapse);
                scrollToY(compensatedRawY);
                if (message.hideFixed) {
                  suppressFloatingElements(isFirstFrame);
                }
              }

              afterNextFrame(() => {
                if (isStale()) return;
                try {
                  // ตรวจก่อนวัดขนาด: หน้าใหม่อาจสั้นกว่าหรือเลื่อนกลับบนสุด ซึ่ง background จะเข้าใจว่าสุดหน้าแล้ว
                  if (checkRouteChange()) {
                    sendResponse({ ok: true, routeChanged: true });
                    return;
                  }
                  refreshContentSamples();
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
      sendResponse({
        ok: true,
        token: captureState.docToken,
        routeChanged: checkRouteChange(),
        windowSize: getWindowSize()
      });
      return false;
    }

    // ถึงท้ายหน้าแล้ว: background ถามซ้ำว่าหน้ายาวขึ้นไหม (infinite scroll)
    if (message.type === 'MEASURE') {
      try {
        sendResponse({ ok: true, totalHeight: getMetrics().totalHeight, mayStillGrow: mayStillGrow() });
      } catch (error) {
        sendResponse({ ok: false, error: error.message });
      }
      return false;
    }

    if (message.type === 'RESTORE_PAGE') {
      cleanupPage();
      sendResponse({ ok: true });
      return true;
    }
  });
})();
