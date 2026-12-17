// เว็บเซิร์ฟเวอร์ของหน้าทดสอบ
//
// "แถบรหัส" (strip): คอลัมน์ซ้ายสุดกว้าง 40px ที่พิกเซลแถวที่ y มีสี rgb(y & 255, y >> 8, tag)
// อ่านสีจากภาพที่แคปแล้วรู้ทันทีว่าแถวนั้นมาจาก y ใดของหน้า และมาจากแท็บใด (tag)
import http from 'node:http';

export const TARGET_TAG = 200;
export const OTHER_TAG = 60;
export const HEADER_RGB = [0, 90, 0];
export const FLOAT_RGB = [250, 0, 250];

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

const pages = {
  // หน้าปกติ: ?h=ความสูง &tag= &chrome=1 (header sticky + ปุ่มลอย) &push=1 (pushState ตอนเลื่อน)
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
    const unload = q.has('nostore') ? `addEventListener('unload', () => {});` : '';
    const slow = q.has('slow')
      ? `addEventListener('scroll', () => { const end = performance.now() + ${num(q, 'slow', 0)}; while (performance.now() < end); });`
      : '';
    return html(
      q.get('title') || 'strip',
      '',
      `<div id="s" style="height:${h}px"></div>${deco}<a id="same" href="/strip?h=3000&tag=${OTHER_TAG}" style="position:absolute;top:80px;left:120px">same</a>`,
      `strip(s, ${h}, ${num(q, 'tag', TARGET_TAG)});${push}${slow}${unload}`
    );
  },
  '/short': () => html('short', '', '<p style="margin:0 60px">สั้นมาก</p><div id="s" style="position:absolute;top:0;left:0"></div>', `strip(s, 200, ${TARGET_TAG});`),
  // เว็บแอป: เอกสารไม่เลื่อน เลื่อนเฉพาะ <div>
  '/inner': () =>
    html(
      'inner',
      'html,body{height:100%;overflow:hidden}#side{position:absolute;inset:0 auto 0 0;width:200px;background:#ddd}#bar{position:absolute;top:0;left:200px;right:0;height:50px;background:#bbb}#scroll{position:absolute;top:50px;left:200px;right:0;bottom:0;overflow-y:auto}',
      '<div id="side"></div><div id="bar"></div><div id="scroll"><div id="s"></div></div>',
      `strip(s, 5000, ${TARGET_TAG});`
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
