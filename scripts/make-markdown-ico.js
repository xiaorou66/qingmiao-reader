// 生成 .md 文档图标（src-tauri/icons/filetype/markdown.ico）。
// 数据源：src-tauri/icons/filetype/png/markdown-{16,24,32,48,64,128,256}.png（由 markdown.svg 导出）。
// 纯 Node 实现，无第三方依赖：解 PNG（zlib inflate + 反滤波）→ 包成 ICO。
// 用法：node scripts/make-markdown-ico.js [pngDir] [outIco]
//
// 结构与旧版 ico 保持一致（NSIS 安装器与资源管理器都已验证可用）：
//   16/24/32/48/64/128 六档 → 32bpp BMP 条目（BITMAPINFOHEADER 40 字节 + BGRA 自下而上 + 全零 AND 掩码）；
//   256 一档 → PNG 条目（直接内嵌 markdown-256.png 原字节）。
//   不用"全部 PNG 条目"的原因：makensis 对 PNG-in-ICO 支持不稳，小尺寸也易发糊。
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const FILE_DIR = path.join(ROOT, 'src-tauri', 'icons', 'filetype');
const PNG_DIR = process.argv[2] ? path.resolve(process.argv[2]) : path.join(FILE_DIR, 'png');
const OUT_ICO = process.argv[3] ? path.resolve(process.argv[3]) : path.join(FILE_DIR, 'markdown.ico');

const BMP_SIZES = [16, 24, 32, 48, 64, 128];
const PNG_SIZE = 256;

// ── PNG 解码（仅支持本目录导出的 8bit RGBA、非隔行） ────────────────
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function decodePng(file) {
  const buf = fs.readFileSync(file);
  const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buf.subarray(0, 8).equals(SIG)) throw new Error(`${file}: 不是 PNG`);

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  for (let pos = 8; pos < buf.length; ) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || colorType !== 6 || interlace !== 0) {
    throw new Error(`${file}: 仅支持 8bit RGBA 非隔行 PNG（实际 bitDepth=${bitDepth} colorType=${colorType} interlace=${interlace}）`);
  }

  const stride = width * 4;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  if (raw.length !== (stride + 1) * height) throw new Error(`${file}: 像素数据长度不符`);
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = dst - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? px[dst + x - 4] : 0;
      const b = y > 0 ? px[up + x] : 0;
      const c = x >= 4 && y > 0 ? px[up + x - 4] : 0;
      let v = raw[src + x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) v += paeth(a, b, c);
      else if (filter !== 0) throw new Error(`${file}: 未知滤波类型 ${filter}`);
      px[dst + x] = v & 0xff;
    }
  }
  return { width, height, px };
}

// ── ICO 编码 ────────────────────────────────────────────────
// 32bpp BMP 条目 = BITMAPINFOHEADER(40) + XOR 位图（BGRA，自下而上） + AND 掩码（1bpp，全零）
function toDib(png, size) {
  const S = size;
  const xorSize = S * S * 4;
  const maskRow = Math.ceil(S / 32) * 4;
  const andSize = maskRow * S;

  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0); // biSize
  header.writeInt32LE(S, 4); // biWidth
  header.writeInt32LE(S * 2, 8); // biHeight = XOR + AND
  header.writeUInt16LE(1, 12); // biPlanes
  header.writeUInt16LE(32, 14); // biBitCount
  header.writeUInt32LE(0, 16); // biCompression = BI_RGB
  header.writeUInt32LE(0, 20); // biSizeImage（与旧版一致写 0）
  // 其余字段（分辨率、调色板数）保持 0

  const xor = Buffer.alloc(xorSize);
  for (let y = 0; y < S; y++) {
    const srcRow = S - 1 - y; // 行序自下而上
    for (let x = 0; x < S; x++) {
      const o = (srcRow * S + x) * 4;
      const d = (y * S + x) * 4;
      xor[d] = png.px[o + 2]; // B
      xor[d + 1] = png.px[o + 1]; // G
      xor[d + 2] = png.px[o]; // R
      xor[d + 3] = png.px[o + 3]; // A（直通 alpha）
    }
  }
  // AND 掩码保持全零：32bpp 下由 alpha 通道决定透明度，与旧版 ico 字节布局一致
  return Buffer.concat([header, xor, Buffer.alloc(andSize)]);
}

// entries: [{ size, data }]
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

// ── 主流程 ──────────────────────────────────────────────────
const entries = [];
for (const size of BMP_SIZES) {
  const file = path.join(PNG_DIR, `markdown-${size}.png`);
  const png = decodePng(file);
  if (png.width !== size || png.height !== size) {
    throw new Error(`${file}: 尺寸 ${png.width}×${png.height} 与文件名 ${size} 不符`);
  }
  entries.push({ size, data: toDib(png, size) });
}
const png256 = path.join(PNG_DIR, `markdown-${PNG_SIZE}.png`);
const png256Data = decodePng(png256); // 仅校验尺寸，不重新编码
if (png256Data.width !== PNG_SIZE || png256Data.height !== PNG_SIZE) {
  throw new Error(`${png256}: 尺寸 ${png256Data.width}×${png256Data.height} 与文件名 ${PNG_SIZE} 不符`);
}
entries.push({ size: PNG_SIZE, data: fs.readFileSync(png256) });

const icoBuf = toIco(entries);
fs.writeFileSync(OUT_ICO, icoBuf);

const detail = entries
  .map((e) => `${e.size}px:${e.size >= 256 ? 'PNG' : 'BMP'}:${e.data.length}B`)
  .join(' ');
console.log(`[markdown-ico] ${OUT_ICO} ${icoBuf.length} 字节（${entries.length} 条目）`);
console.log(`[markdown-ico] ${detail}`);
