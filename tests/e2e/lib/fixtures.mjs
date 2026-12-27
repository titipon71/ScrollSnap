// เว็บเซิร์ฟเวอร์ของหน้าทดสอบ
//
// "แถบรหัส" (strip): คอลัมน์ซ้ายสุดกว้าง 40px ที่พิกเซลแถวที่ y มีสี rgb(y & 255, y >> 8, tag)
// อ่านสีจากภาพที่แคปแล้วรู้ทันทีว่าแถวนั้นมาจาก y ใดของหน้า และมาจากแท็บใด (tag)
import http from 'node:http';

export const TARGET_TAG = 200;
export const OTHER_TAG = 60;
export const HEADER_RGB = [0, 90, 0];
export const FLOAT_RGB = [250, 0, 250];
export const SIDEBAR_RGB = [10, 20, 220];
export const PINNED_COLUMN_RGB = [0, 150, 150];
export const BOTTOM_BAR_RGB = [220, 20, 10];
export const ARTICLE_HEADER_RGB = [120, 60, 0];

const stripScript = `
function strip(host, height, tag) {
  for (let top = 0; top < height; top += 500) {
    const n = Math.min(500, height - top);
    const c = document.createElement('canvas');
    c.width = 1; c.height = n;
    c.style.cssText = 'display:block;width:40px;height:' + n + 'px;image-rendering:pixelated';
    const x = c.getContext('2d'), d = x.createImageData(1, n);
    for (let i = 0; i < n; i++) d.data.set([(top + i) & 255, (top + i) >> 8, tag, 255], i * 4);
    x.putImageData(d, 0, 0);
    host.appendChild(c);
  }
}`;

const html = (title, css, body, script = '') =>
  `<!doctype html><html lang="th"><head><meta charset="utf-8"><title>${title}</title>
<style>body{margin:0;font:16px sans-serif}${css}</style></head><body>${body}<script>${stripScript}${script}</script></body></html>`;

const num = (q, k, d) => (q.has(k) ? Number(q.get(k)) : d);

/** ข้อความทุก 100px ทางขวาของแถบรหัส: เนื้อหาที่เห็นได้จริงและใช้เป็นจุดอ้างอิงของหน้า */
const textRows = (h, label) =>
  Array.from({ length: Math.floor(h / 100) }, (_, i) => `<div class="row" style="position:absolute;left:700px;width:250px;height:60px;top:${i * 100 + 10}px">${label} ${i}</div>`).join('');

/** หน้าที่มีแถบรหัสใน <main> พร้อมส่วนเนื้อหากว้างๆ ให้ส่วนขยายใช้วัดว่าหน้าขยับหรือไม่ */
function layoutPage(h, { css = '', before = '', after = '', sectionStyle = '', firstSection = 40, script = '' }) {
  const sections = Array.from({ length: Math.floor((h - firstSection) / 250) }, (_, i) =>
    `<section style="position:absolute;left:100px;width:500px;height:120px;top:${i * 250 + firstSection}px;${sectionStyle}">ส่วนที่ ${i}</section>`
  ).join('');
  return html('layout', css, `${before}<main style="position:relative"><div id="s"></div>${sections}</main>${after}`, `strip(s, ${h}, ${TARGET_TAG});${script}`);
}

const pages = {
  // หน้าปกติ: ?h=ความสูง &tag= &chrome=1 (header sticky + ปุ่มลอย) &push=1 (pushState ตอนเลื่อน)
  // &replaceat=y: เปลี่ยน URL เองครั้งเดียวเมื่อเลื่อนเกิน y, &text=1: มีข้อความตลอดหน้า
  // &spa=1: ลิงก์/ปุ่มแบบเว็บ SPA สูงเท่าหน้า (คลิกโดนเสมอไม่ว่าเลื่อนอยู่ตรงไหน) ที่สลับไปหน้าใหม่ซึ่งแถบรหัสเป็น OTHER_TAG
  '/strip': (q) => {
    const h = num(q, 'h', 4000);
    const deco = q.has('chrome')
      ? `<div id="header" style="position:fixed;top:0;left:100px;right:0;height:60px;background:rgb(${HEADER_RGB})"></div>
         <div id="float" style="position:fixed;right:20px;bottom:20px;width:400px;height:80px;background:rgb(${FLOAT_RGB})"></div>`
      : '';
    const push = q.has('push')
      ? `addEventListener('scroll', () => history.pushState({}, '', '/pushed/' + Math.round(scrollY) + '?y=' + Math.round(scrollY)));`
      : '';
    // ?slow=ms: ตัวจัดการ scroll ของหน้าทำงานหนัก (วาดภาพใหม่ช้า)
    const replace = q.has('replaceat')
      ? `addEventListener('scroll', () => { if (scrollY > ${num(q, 'replaceat', 0)}) history.replaceState({}, '', '/part-2'); });`
      : '';
    const unload = q.has('nostore') ? `addEventListener('unload', () => {});` : '';
    const spa = q.has('spa')
      ? `const view = (path) => {
           history.pushState({}, '', path);
           s.textContent = '';
           strip(s, ${h}, ${OTHER_TAG});
           document.querySelectorAll('.row').forEach((el) => el.remove());
         };
         const add = (tag, id, left, onclick) => {
           const el = Object.assign(document.createElement(tag), { id, onclick, textContent: id });
           if (tag === 'a') el.href = '/' + id;
           el.style.cssText = 'position:absolute;top:0;width:80px;height:${h}px;left:' + left + 'px';
           document.body.append(el);
         };
         add('a', 'menu', 200, (e) => e.preventDefault());
         add('a', 'link', 300, (e) => { e.preventDefault(); setTimeout(view, 300, '/link'); });
         add('button', 'button', 400, () => view('/button'));
         add('button', 'slow-button', 500, () => setTimeout(view, 600, '/slow-button'));
         add('button', 'top-button', 600, () => { view('/top-button'); scrollTo(0, 0); });
         add('a', 'redirect', 680, (e) => { e.preventDefault(); setTimeout(view, 300, '/somewhere/else'); });
         add('a', 'slash', 760, (e) => { e.preventDefault(); setTimeout(view, 300, '/slash/'); });`
      : '';
    const slow = q.has('slow')
      ? `addEventListener('scroll', () => { const end = performance.now() + ${num(q, 'slow', 0)}; while (performance.now() < end); });`
      : '';
    return html(
      q.get('title') || 'strip',
      '',
      `<div id="s" style="height:${h}px"></div>${deco}${q.has('text') ? textRows(h, 'ข้อความบรรทัดที่') : ''}<a id="same" href="/strip?h=3000&tag=${OTHER_TAG}" style="position:absolute;top:80px;left:120px">same</a>`,
      `strip(s, ${h}, ${num(q, 'tag', TARGET_TAG)});${push}${replace}${spa}${slow}${unload}`
    );
  },
  '/short': () => html('short', '', '<p style="margin:0 60px">สั้นมาก</p><div id="s" style="position:absolute;top:0;left:0"></div>', `strip(s, 200, ${TARGET_TAG});`),
  // เว็บแอป: เอกสารไม่เลื่อน เลื่อนเฉพาะ <div>
  '/inner': (q) =>
    html(
      'inner',
      'html,body{height:100%;overflow:hidden}#side{position:absolute;inset:0 auto 0 0;width:200px;background:#ddd}#bar{position:absolute;top:0;left:200px;right:0;height:50px;background:#bbb}#scroll{position:absolute;top:50px;left:200px;right:0;bottom:0;overflow-y:auto' +
        (q.has('border') ? `;border:${num(q, 'border', 0)}px solid rgb(255,0,0)}` : '}'),
      '<div id="side"></div><div id="bar"></div><div id="scroll"><div id="s"></div></div>',
      `strip(s, 5000, ${TARGET_TAG});`
    ),
  // ส่วน sticky ทุกแบบ: header, แถบข้าง, คอลัมน์แรกของตาราง และแถบล่างที่อยู่ท้ายหน้า (มองตามแนวตั้งที่ x=150 เห็นครบ)
  '/stickies': () =>
    html(
      'stickies',
      `#hd{position:sticky;top:0;height:60px;background:rgb(${HEADER_RGB});z-index:3}
       #side{position:sticky;top:80px;margin-left:100px;width:150px;height:300px;background:rgb(${SIDEBAR_RGB})}
       table{border-collapse:collapse;width:900px}td{height:30px;padding:0}
       td:first-child{position:sticky;left:0;width:200px;background:rgb(${PINNED_COLUMN_RGB})}
       #bar{position:sticky;bottom:0;height:50px;background:rgb(${BOTTOM_BAR_RGB})}`,
      `<div id="hd"></div><div style="height:3000px"><div id="side"></div></div>
       <table>${'<tr><td></td><td>ค่า</td></tr>'.repeat(100)}</table><div id="bar"></div>`
    ),
  // หัวข้อบทความ <header> ถี่ๆ: ทุกเฟรมจะมีสักอันอยู่ขอบบนพอดี
  '/article-headers': () =>
    html(
      'article-headers',
      `header{height:36px;margin-bottom:4px;background:rgb(${ARTICLE_HEADER_RGB})}`,
      '<article><header></header></article>'.repeat(100)
    ),
  '/many-sticky': (q) =>
    html(
      'many-sticky',
      '.r{height:20px}.k{position:sticky;left:0;top:0;display:inline-block;width:80px}',
      `<div id="h"></div>`,
      `let o = ''; for (let i = 0; i < 12500; i++) o += '<div class=r>' + (i < ${num(q, 'n', 3000)} ? '<span class=k>k</span>' : '<span>a</span>') + '<span>b</span><i>c</i></div>'; h.innerHTML = o;`
    ),
  // navbar ในหน้าสูง 65px ที่กลายเป็น fixed ตอนเลื่อน ทำให้เนื้อหาทั้งหน้าขยับขึ้น 65px
  '/navbar': () =>
    layoutPage(6000, {
      css: '#nav{height:65px;background:#ccc;width:100%}#nav.fixed{position:fixed;top:0;z-index:5}',
      before: '<nav id="nav">เมนู</nav>',
      script: `addEventListener('scroll', () => nav.classList.toggle('fixed', scrollY > 10));`
    }),
  // การ์ดเลื่อนขึ้น 100px ตอนปรากฏ (transform) ไม่ได้ทำให้เนื้อหาอื่นขยับ (การ์ดแรกอยู่ใต้จอแรก จึงยังไม่ปรากฏตอนเริ่มแคป)
  '/reveal': () =>
    layoutPage(6000, {
      firstSection: 760,
      sectionStyle: 'transform:translateY(100px);transition:transform .6s',
      script: `const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) e.target.style.transform = 'none'; }));
        document.querySelectorAll('section').forEach((el) => io.observe(el));`
    }),
  // กล่องท้ายหน้าหายไปตอนเริ่มเลื่อน
  '/shrink': () =>
    layoutPage(6000, {
      after: '<div id="ad" style="height:120px;background:#dd0">โฆษณา</div>',
      script: `addEventListener('scroll', () => ad.remove(), { once: true });`
    }),
  '/snap': () =>
    layoutPage(6300, {
      css: 'html{scroll-snap-type:y mandatory}.stop{position:absolute;left:60px;width:10px;height:900px;scroll-snap-align:start}',
      after: Array.from({ length: 7 }, (_, i) => `<div class="stop" style="top:${i * 900}px"></div>`).join('')
    }),
  // infinite scroll: ถึงท้ายหน้าแล้วแสดงแถบ "กำลังโหลด" 60px ก่อนเพิ่มเนื้อหา 1,500px (สูงสุด 3 ครั้ง)
  '/feed': (q) =>
    html(
      'feed',
      '#more{height:60px;background:#fff;text-align:center}',
      '<div id="s"></div>',
      `let h = 1600, busy = false; strip(s, h, ${TARGET_TAG});
       addEventListener('scroll', () => {
         if (busy || h >= 6100 || scrollY + innerHeight < document.documentElement.scrollHeight - 5) return;
         busy = true;
         const more = Object.assign(document.createElement('div'), { id: 'more', textContent: 'กำลังโหลด' });
         document.body.append(more);
         setTimeout(() => { more.remove(); s.textContent = ''; strip(s, h += 1500, ${TARGET_TAG}); busy = false; }, ${num(q, 'delay', 700)});
       });`
    ),
  '/body-scroller': () =>
    html('body-scroller', 'html{overflow:hidden;height:100%}body{height:100%;overflow-y:auto}', '<div id="s"></div>', `strip(s, 5000, ${TARGET_TAG});`),
  '/tiny': () =>
    html(
      'tiny',
      '',
      '<div style="position:absolute;left:100px;top:100px;width:300px;height:40px;overflow-y:auto"><div style="height:3000px">inner</div></div><div id="s"></div>',
      `strip(s, 2000, ${TARGET_TAG});`
    ),
  // scroll container หลักสูง 50% ของจอ แต่โผล่ในจอแค่ 30px
  '/mostly-hidden': () =>
    html(
      'mostly-hidden',
      'html,body{height:100%;overflow:hidden}#scroll{position:absolute;left:0;right:0;top:calc(100vh - 30px);height:50vh;overflow-y:auto}',
      '<div id="scroll"><div id="s"></div></div>',
      `strip(s, 3000, ${TARGET_TAG});`
    ),
  // main thread ค้างเป็นช่วงๆ ตามที่สั่งผ่าน window.hang(ms, ครั้ง)
  '/hang': () =>
    html(
      'hang',
      '',
      '<div id="s"></div>',
      `strip(s, 3000, ${TARGET_TAG});
       window.hang = (ms, times) => { setTimeout(function run() {
         const end = performance.now() + ms; while (performance.now() < end);
         if (--times > 0) setTimeout(run, 0);
       }, 300); };`
    )
};

function samplePdf() {
  const n = 6;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${n} /Kids [${Array.from({ length: n }, (_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ];
  for (let i = 0; i < n; i++) {
    const stream = `BT /F1 60 Tf 80 400 Td (PAGE ${i + 1}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  let out = '%PDF-1.4\n';
  const offsets = objs.map((o, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  return `${out}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

export function renderPage(pathname, query = '') {
  return pages[pathname](new URLSearchParams(query));
}

export async function startServer() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/sample.pdf') {
      res.setHeader('content-type', 'application/pdf');
      return res.end(samplePdf());
    }
    const page = pages[u.pathname];
    if (!page) {
      res.statusCode = 404;
      return res.end('not found');
    }
    if (u.searchParams.has('nostore')) res.setHeader('cache-control', 'no-store'); // ไม่เข้า back/forward cache
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(page(u.searchParams));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    url: (p) => `http://127.0.0.1:${port}${p}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    }
  };
}
