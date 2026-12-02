// 猜角色渲染回归测试
// 用法: node test/guess-regression.mjs [轮数=6]
// 从 apps/Guess.js 提取真实模板渲染，4 种难度批量检测：
//   题图：裁切落空白（输出大面积底色）
//   答案图：遮罩未覆盖（底色原色漏出）
//   canvas 裁切校验是否被跨域污染失效
// 有任一失败则退出码为 1；失败现场保留在 test/.tmp/
import puppeteer from 'puppeteer';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROUNDS = parseInt(process.argv[2] || '6', 10);
const TMP = path.join(ROOT, 'test', '.tmp');
const IMG_COLOR = '#ff69b4';

// ---- 提取真实模板（同时充当语法检查：模板内嵌反引号等语法错误会在这里暴露） ----
const guessSrc = fs.readFileSync(path.join(ROOT, 'apps', 'Guess.js'), 'utf8');
const tStart = guessSrc.indexOf('function getTemplate');
const tEnd = guessSrc.indexOf('export async function guessmusic', tStart);
if (tStart < 0 || tEnd < 0) {
  console.error('[FAIL] 无法从 apps/Guess.js 提取 getTemplate（语法错误或位置变动）');
  process.exit(1);
}
let getTemplate;
try {
  getTemplate = new Function('return ' + guessSrc.slice(tStart, tEnd))();
} catch (err) {
  console.error('[FAIL] apps/Guess.js 存在语法错误:', err.message);
  process.exit(1);
}
const tplQ = getTemplate(true);
const tplA = getTemplate(false);

// ---- 合成素材：透明底角色 + 不透明底角色（色彩与底色在灰度/反色滤镜下仍可区分） ----
fs.mkdirSync(TMP, { recursive: true });

let browser;
try {
  browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-gpu', '--allow-file-access-from-files'] });
} catch (e) {
  // 未安装 puppeteer 内置 Chromium 时回退本机 Edge
  browser = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    args: ['--no-sandbox', '--disable-gpu', '--allow-file-access-from-files'],
  });
}

// 用页面 canvas 生成 PNG 素材，避免额外依赖
const genPage = await browser.newPage();
const makePng = async (name, bg, bx, by, bw, bh) => {
  const dataUrl = await genPage.evaluate((bg, bx, by, bw, bh) => {
    const c = document.createElement('canvas');
    c.width = 1200; c.height = 1600;
    const ctx = c.getContext('2d');
    if (bg) { ctx.fillStyle = bg; ctx.fillRect(0, 0, 1200, 1600); }
    ctx.fillStyle = 'rgb(30, 60, 90)';
    ctx.fillRect(bx, by, bw, bh);
    return c.toDataURL('image/png');
  }, bg, bx, by, bw, bh);
  fs.writeFileSync(path.join(TMP, name), Buffer.from(dataUrl.split(',')[1], 'base64'));
};
await makePng('char_t.png', null, 650, 100, 500, 800);      // 透明底，角色占 20%
await makePng('opq_t.png', 'rgb(200, 200, 200)', 650, 100, 500, 800); // 不透明底
const ASSETS = ['char_t.png', 'opq_t.png'];

// ---- 批量渲染 ----
const modes = [
  { name: 'normal', hard: false, hell: false, purg: false },
  { name: 'hard', hard: true, hell: false, purg: false },
  { name: 'hell', hard: false, hell: true, purg: false },
  { name: 'purg', hard: false, hell: false, purg: true },
];
const randInt = (a, b) => Math.floor(a + Math.random() * (b - a + 1));
const failures = [];
let canvasFail = 0;

const page = await browser.newPage();
await page.setViewport({ width: 800, height: 600 });

// 在浏览器里用 canvas 对截图逐像素统计接近目标色的像素数；hole 为需排除的高亮窗多边形（缩放后坐标）
const countColor = async (pngPath, target, hole) => {
  await page.goto('file://' + pngPath);
  return page.evaluate((src, t, hole) => new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(0, 0, img.width, img.height).data;
      const inHole = (x, y) => {
        if (!hole) return false;
        let inside = false;
        for (let i = 0, j = hole.length - 1; i < hole.length; j = i++) {
          const xi = hole[i][0], yi = hole[i][1], xj = hole[j][0], yj = hole[j][1];
          if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
        }
        return inside;
      };
      let n = 0;
      for (let y = 0; y < img.height; y += 2) {
        for (let x = 0; x < img.width; x += 2) {
          if (inHole(x, y)) continue;
          const i = (img.width * y + x) * 4;
          if (Math.abs(d[i] - t[0]) <= 15 && Math.abs(d[i + 1] - t[1]) <= 15 && Math.abs(d[i + 2] - t[2]) <= 15) n++;
        }
      }
      resolve(n);
    };
    img.onerror = () => reject(new Error('screenshot load fail'));
    img.src = src;
  }), 'file://' + pngPath, target, hole);
};

for (const mode of modes) {
  for (const asset of ASSETS) {
    for (let i = 0; i < ROUNDS; i++) {
      const sizeRatio = mode.purg ? Math.random() * 0.10 + 0.14 : mode.hell ? Math.random() * 0.10 + 0.16 : mode.hard ? Math.random() * 0.10 + 0.20 : Math.random() * 0.10 + 0.25;
      const size = Math.max(30, Math.min(200, Math.round(1200 * sizeRatio)));
      const imgLeft = randInt(30, Math.max(30, 1200 - size - 30));
      const imgTop = randInt(0, Math.max(0, 1600 - size));
      const rotate = mode.purg ? randInt(-180, 180) : 0;
      const vars = {
        src: 'file:///' + path.join(TMP, asset).replace(/\\/g, '/'),
        size, imgTop, imgLeft, imgWidth: 1200, imgHeight: 1600, imgColor: IMG_COLOR,
        hardMode: mode.hard, hellMode: mode.hell,
        normalMode: !mode.hard && !mode.hell && !mode.purg, purgatoryMode: mode.purg,
        rotate, minTop: 0, limitTop: 0, minLeft: 30, limitLeft: 30,
      };
      const fill = (tpl, over) => tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => String((over || vars)[k]));
      const tag = `${mode.name}/${asset}#${i}`;

      // 题图
      const qFile = path.join(TMP, `q-${mode.name}-${asset}-${i}.html`);
      fs.writeFileSync(qFile, fill(tplQ));
      const logs = [];
      const handler = (m) => { if (m.text().startsWith('[guess-debug]')) logs.push(m.text()); };
      page.on('console', handler);
      await page.goto('file://' + qFile);
      await page.waitForSelector('#guess-ready', { visible: true, timeout: 15000 });
      page.off('console', handler);
      for (const line of logs) if (line.includes('canvas读取失败')) canvasFail++;
      const qEl = await page.$('#container');
      const qBox = await qEl.boundingBox();
      if (qBox) await page.setViewport({ width: Math.ceil(qBox.width), height: Math.ceil(qBox.height) });
      const qPng = path.join(TMP, `q-${mode.name}-${asset}-${i}.png`);
      await qEl.screenshot({ path: qPng, type: 'png' });
      const coord = await page.evaluate(() => {
        const el = document.getElementById('img');
        return { lx: -(parseInt(el.style.left) || 0), ty: -(parseInt(el.style.top)) || 0 };
      });

      // 题图空白率：接近底色的像素占比
      let blank = 0;
      try {
        blank = await countColor(qPng, rgb(mode.name, IMG_COLOR), null) / ((qBox.width * qBox.height) / 4);
      } catch (e) {
        failures.push(`${tag} 题图截图分析失败: ${e.message}`);
        continue;
      }
      const blankLimit = asset === 'char_t.png' ? 0.8 : 0.5;
      if (blank > blankLimit) failures.push(`${tag} 题图空白率 ${blank.toFixed(2)} (阈值 ${blankLimit}) 坐标(${coord.lx},${coord.ty})`);

      // 答案图
      const aFile = path.join(TMP, `a-${mode.name}-${asset}-${i}.html`);
      fs.writeFileSync(aFile, fill(tplA, { ...vars, imgTop: coord.ty, imgLeft: coord.lx }));
      await page.goto('file://' + aFile);
      await page.waitForSelector('#guess-ready', { visible: true, timeout: 15000 });
      const aEl = await page.$('#container');
      const aBox = await aEl.boundingBox();
      if (aBox) await page.setViewport({ width: Math.ceil(aBox.width), height: Math.ceil(aBox.height) });
      const aPng = path.join(TMP, `a-${mode.name}-${asset}-${i}.png`);
      await aEl.screenshot({ path: aPng, type: 'png' });
      // 素材不透明：底色只可能经遮罩缺失露出，任何底色原色像素都算漏（高亮窗按旋转多边形排除）
      const holePoly = (() => {
        const rad2 = (-rotate) * Math.PI / 180;
        const cx = 600, cy = 800;
        const ax = coord ? coord.lx : imgLeft, ay = coord ? coord.ty : imgTop;
        const pts = [[ax, ay], [ax + size, ay], [ax + size, ay + size], [ax, ay + size]]
          .map(([x, y]) => {
            const dx = x - cx, dy = y - cy;
            return [(cx + dx * Math.cos(rad2) - dy * Math.sin(rad2)) * 1.5, (cy + dx * Math.sin(rad2) + dy * Math.cos(rad2)) * 1.5];
          });
        // 外扩 6px 抑制高亮窗边缘抗锯齿与白框描边误报
        const ccx = pts.reduce((s, p) => s + p[0], 0) / 4;
        const ccy = pts.reduce((s, p) => s + p[1], 0) / 4;
        return pts.map(([x, y]) => {
          const dx = x - ccx, dy = y - ccy;
          const d = Math.hypot(dx, dy) || 1;
          return [x + (dx / d) * 6, y + (dy / d) * 6];
        });
      })();
      let leak = 0;
      try {
        leak = await countColor(aPng, rgb(mode.name, IMG_COLOR), holePoly);
      } catch (e) {
        failures.push(`${tag} 答案图截图分析失败: ${e.message}`);
        continue;
      }
      if (leak > 50) failures.push(`${tag} 答案图漏底 ${leak * 4} 像素`);
    }
  }
}
await browser.close();

// 底色在对应滤镜下的显示值
function rgb(mode, hex) {
  let [r, g, b] = [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
  if (mode === 'hard') { r = g = b = Math.round(0.299 * r + 0.587 * g + 0.114 * b); }
  if (mode === 'hell' || mode === 'purg') { r = 255 - r; g = 255 - g; b = 255 - b; }
  return [r, g, b];
}

if (canvasFail > 0) failures.push(`canvas 裁切校验失效 ${canvasFail} 次（检查启动参数 --allow-file-access-from-files）`);
if (failures.length) {
  console.error('回归测试 FAIL:');
  for (const f of failures) console.error('  - ' + f);
  console.error('失败现场保留在 test/.tmp/');
  process.exit(1);
}
console.log(`回归测试 PASS: ${modes.length}难度 x ${ASSETS.length}素材 x ${ROUNDS}轮，未发现空白/漏底/校验失效`);
fs.rmSync(TMP, { recursive: true, force: true });
