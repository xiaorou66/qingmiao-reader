// 生成应用图标。
// 纯 Node 实现，无第三方依赖：先画 RGBA 像素 → PNG / BMP → 包成 ICO。
// 用法：node scripts/make-icon.js
//
// 设计：柔和紫 → 灰调藕粉渐变底（主紫约 80% + 右下角约 20% 柔粉高光，
// 比例参照 WorkBuddy 图标），圆角弧度 19.8% 与 WorkBuddy 一致；
// 一只下移的眼睛（呼应"轻瞄"），瞳孔与高光按 30° 斜对角（呼应 WorkBuddy 斜眼），
// 眼睛上方一条深紫眉毛弧线，两端收为清晰尖梢（无 alpha 羽化）。
//
// 尺寸：icon.ico 内含 16/24/32/48/64/128/256 七档，**全部为 32bpp BMP 条目**。
//   不用 PNG 条目的原因：① makensis（NSIS）对 PNG-in-ICO 支持不稳，设为安装器
//   图标时可能直接报 "icon file is not valid" 导致打包失败；② 单条 256 在资源
//   管理器/任务栏要 16/32/48 时会被系统硬缩放，小图标发糊。
//   BMP 条目最保守、兼容性最好，代价是文件约 360KB（256 那条占 263KB）。
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

const BASE = 256; // 设计坐标系边长；所有形状参数都定义在这个空间里
const SIZES = [16, 24, 32, 48, 64, 128, 256];
const OUT_DIR = path.resolve(__dirname, '..', 'src-tauri', 'icons');

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

// 抗锯齿：把有符号距离（负 = 在内部）换成 0..1 的覆盖率
function cover(d) {
  return clamp01(0.5 - d);
}

function roundedRectDist(x, y, cx, cy, half, radius) {
  const dx = Math.abs(x - cx) - (half - radius);
  const dy = Math.abs(y - cy) - (half - radius);
  const ox = Math.max(dx, 0);
  const oy = Math.max(dy, 0);
  return Math.sqrt(ox * ox + oy * oy) + Math.min(Math.max(dx, dy), 0) - radius;
}

function ellipseDist(x, y, cx, cy, rx, ry, angle = 0) {
  let dx = x - cx;
  let dy = y - cy;
  if (angle) {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const tx = c * dx - s * dy;
    dy = s * dx + c * dy;
    dx = tx;
  }
  const nx = dx / rx;
  const ny = dy / ry;
  return (Math.sqrt(nx * nx + ny * ny) - 1) * Math.min(rx, ry);
}

// 颜色按 0..1 线性叠加，alpha 为覆盖率
function blend(dst, src, alpha) {
  if (alpha <= 0) return;
  for (let i = 0; i < 3; i++) dst[i] = dst[i] + (src[i] - dst[i]) * alpha;
  dst[3] = dst[3] + (1 - dst[3]) * alpha;
}

function hex(c) {
  return [parseInt(c.slice(1, 3), 16) / 255, parseInt(c.slice(3, 5), 16) / 255, parseInt(c.slice(5, 7), 16) / 255];
}

// ── 设计参数（256 设计空间） ─────────────────────────────────
const BG_TOP = hex('#A38AD4'); // 主紫（占约 80%）
const BG_BOTTOM = hex('#AE92CE'); // 竖向轻过渡
const BG_GLOW = hex('#DFA9CB'); // 右下角柔粉高光（占约 20%）
const WHITE = [1, 1, 1];
const PUPIL = hex('#332048');
const BROW = hex('#241435');

const PAD = 12; // 原设计留白：内容位于 256 画布的 [12, 244]，尺寸 232
const CONTENT = BASE - PAD * 2; // 232，等比放大到满 256 画布，托盘显示不留透明边
const CORNER_RADIUS = 46; // 232 方形宽度的 19.8%，与 WorkBuddy 圆角一致
const EYE = { cx: 128, cy: 150, rx: 80, ry: 50 };
const TILT = (30 * Math.PI) / 180; // 与 WorkBuddy 眼睛一致的斜对角角度
const PUPIL_SHAPE = { rx: 25, ry: 44, angle: TILT };
const HILITE = { cx: 145, cy: 130, r: 12 }; // 圆形高光，保留原月牙缺口
// 眉毛：与眼睛同心的椭圆环上段，中间厚两端收成清晰尖梢（不做 alpha 羽化）
const BROW_ARC = { Rx: 96, Ry: 84, thick: 18, aMax: (64 * Math.PI) / 180 };

// sc：256 空间的距离 → 输出像素的换算系数（= S / 256）
function browAlpha(x, y, sc) {
  const nx = (x - EYE.cx) / BROW_ARC.Rx;
  const ny = (y - EYE.cy) / BROW_ARC.Ry;
  // 距"正上方"的角度；只保留上段
  const a = Math.abs(Math.atan2(ny, nx) + Math.PI / 2);
  if (a > BROW_ARC.aMax) return 0;
  const taper = Math.pow(Math.cos(Math.min(a / BROW_ARC.aMax, 1) * (Math.PI / 2)), 0.55);
  const thick = BROW_ARC.thick * taper;
  // 到椭圆环的近似像素距离：隐函数值 / 梯度模长
  const grad = Math.hypot((2 * nx) / BROW_ARC.Rx, (2 * ny) / BROW_ARC.Ry);
  if (grad < 1e-6) return 0;
  const dist = (nx * nx + ny * ny - 1) / grad;
  return cover((Math.abs(dist) - thick / 2) * sc);
}

// 渲染 S×S 的 RGBA 像素（自上而下）。每档尺寸直接由 SDF 渲染，不做缩放，保证小尺寸边沿清晰。
// 内容（232×232）等比映射至满 S×S 画布，无透明留白，与 WorkBuddy 托盘显示尺寸一致。
function render(S) {
  const k = CONTENT / S; // 输出 1 像素 = 设计空间多少单位
  const sc = S / CONTENT; // 设计空间 1 单位 = 输出多少像素
  const px = new Uint8Array(S * S * 4);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const c = [0, 0, 0, 0];
      const fx = PAD + (x + 0.5) * k;
      const fy = PAD + (y + 0.5) * k;

      // 底：圆角方块 + 主紫竖向轻过渡 + 右下角柔粉高光
      const bg = cover(roundedRectDist(fx, fy, BASE / 2, BASE / 2, 116, CORNER_RADIUS) * sc);
      if (bg > 0) {
        const t = clamp01((fy - PAD) / CONTENT);
        const gx = (fx - PAD) / CONTENT;
        const gy = (fy - PAD) / CONTENT;
        const g = Math.exp(-(Math.pow(gx - 0.78, 2) + Math.pow(gy - 0.84, 2)) / (0.34 * 0.34));
        blend(c, [0, 1, 2].map((i) => {
          const base = BG_TOP[i] + (BG_BOTTOM[i] - BG_TOP[i]) * t;
          return base + (BG_GLOW[i] - BG_BOTTOM[i]) * g;
        }), bg);
      }

      // 眉毛
      blend(c, BROW, browAlpha(fx, fy, sc));

      // 眼白
      blend(c, WHITE, cover(ellipseDist(fx, fy, EYE.cx, EYE.cy, EYE.rx, EYE.ry) * sc));

      // 瞳孔（斜对角）
      blend(c, PUPIL, cover(ellipseDist(fx, fy, EYE.cx, EYE.cy, PUPIL_SHAPE.rx, PUPIL_SHAPE.ry, PUPIL_SHAPE.angle) * sc));

      // 高光（圆形，形成月牙缺口）
      blend(c, WHITE, cover(ellipseDist(fx, fy, HILITE.cx, HILITE.cy, HILITE.r, HILITE.r) * sc));

      const o = (y * S + x) * 4;
      px[o] = Math.round(clamp01(c[0]) * 255);
      px[o + 1] = Math.round(clamp01(c[1]) * 255);
      px[o + 2] = Math.round(clamp01(c[2]) * 255);
      px[o + 3] = Math.round(clamp01(c[3]) * 255);
    }
  }
  return px;
}

// ── 编码 ────────────────────────────────────────────────────
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(typed) >>> 0);
  return Buffer.concat([len, typed, crc]);
}

function toPng(pixels, S) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(S, 0);
  ihdr.writeUInt32BE(S, 4);
  ihdr[8] = 8; // 位深
  ihdr[9] = 6; // RGBA
  const stride = S * 4 + 1;
  const raw = Buffer.alloc(stride * S);
  for (let y = 0; y < S; y++) {
    raw[y * stride] = 0; // 每行的滤波类型：None
    Buffer.from(pixels.buffer, pixels.byteOffset + y * S * 4, S * 4).copy(raw, y * stride + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ICO 里的 BMP 条目 = BITMAPINFOHEADER + XOR 位图（BGRA，自下而上）+ AND 掩码（1bpp）
function toDib(pixels, S) {
  const xorSize = S * S * 4;
  const maskRow = Math.ceil(S / 32) * 4; // 1bpp 每行补齐到 4 字节
  const andSize = maskRow * S;

  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0); // biSize
  header.writeInt32LE(S, 4); // biWidth
  header.writeInt32LE(S * 2, 8); // biHeight = XOR 高度 + AND 高度
  header.writeUInt16LE(1, 12); // biPlanes
  header.writeUInt16LE(32, 14); // biBitCount
  header.writeUInt32LE(0, 16); // biCompression = BI_RGB
  header.writeUInt32LE(xorSize + andSize, 20); // biSizeImage

  const xor = Buffer.alloc(xorSize);
  const and = Buffer.alloc(andSize);
  for (let y = 0; y < S; y++) {
    const srcRow = S - 1 - y; // DIB 行序自下而上
    for (let x = 0; x < S; x++) {
      const o = (srcRow * S + x) * 4;
      const d = (y * S + x) * 4;
      xor[d] = pixels[o + 2]; // B
      xor[d + 1] = pixels[o + 1]; // G
      xor[d + 2] = pixels[o]; // R
      xor[d + 3] = pixels[o + 3]; // A
      // AND 掩码：完全透明的像素置 1，兼容不带 alpha 的旧渲染路径
      if (pixels[o + 3] === 0) {
        and[y * maskRow + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }
  return Buffer.concat([header, xor, and]);
}

// entries: [{ size, data }]，全部按 BMP 条目写入
function toIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // 保留
  header.writeUInt16LE(1, 2); // 类型：图标
  header.writeUInt16LE(entries.length, 4); // 条目数
  const dir = Buffer.alloc(16 * entries.length);
  let offset = 6 + 16 * entries.length;
  entries.forEach((e, i) => {
    const o = i * 16;
    dir[o] = e.size >= 256 ? 0 : e.size; // 256 在目录项里记作 0
    dir[o + 1] = e.size >= 256 ? 0 : e.size;
    dir[o + 2] = 0; // 调色板颜色数（真彩色为 0）
    dir[o + 3] = 0; // 保留
    dir.writeUInt16LE(1, o + 4); // 颜色平面
    dir.writeUInt16LE(32, o + 6); // 位深
    dir.writeUInt32LE(e.data.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += e.data.length;
  });
  return Buffer.concat([header, dir, ...entries.map((e) => e.data)]);
}

fs.mkdirSync(OUT_DIR, { recursive: true });

const cache = new Map();
const pixelsAt = (S) => {
  if (!cache.has(S)) cache.set(S, render(S));
  return cache.get(S);
};

// icon.png 保持 256×256 单张（窗口图标 / 备用）
const pngBuf = toPng(pixelsAt(256), 256);
fs.writeFileSync(path.join(OUT_DIR, 'icon.png'), pngBuf);

const entries = SIZES.map((size) => ({ size, data: toDib(pixelsAt(size), size) }));
const icoBuf = toIco(entries);
fs.writeFileSync(path.join(OUT_DIR, 'icon.ico'), icoBuf);

// 各档尺寸独立 PNG（同样由 SDF 直接渲染，不缩放；输出到 .tmp 便于查看与选用）
const PNG_DIR = path.resolve(__dirname, '..', '.tmp', 'icon_sizes');
fs.mkdirSync(PNG_DIR, { recursive: true });
SIZES.forEach((size) => {
  fs.writeFileSync(path.join(PNG_DIR, `icon_${size}.png`), toPng(pixelsAt(size), size));
});

const detail = entries.map((e) => `${e.size}px:${e.data.length}B`).join(' ');
console.log(`[icon] icon.png ${pngBuf.length} 字节（256×256）`);
console.log(`[icon] icon.ico ${icoBuf.length} 字节（${SIZES.length} 档 BMP）→ ${detail}`);
console.log(`[icon] 各尺寸 PNG → ${PNG_DIR}`);
console.log(`[icon] 输出目录 ${OUT_DIR}`);
