// 生成 18 类文件类型图标（随包安装，供分类 ProgID 的 DefaultIcon 引用）。
// 纯 Node 实现，无第三方依赖：SDF 画像素 → BMP/PNG → 包成 ICO。
// 用法：node scripts/make-filetype-icons.js
//
// 版式参照 testdocs/图标资源/markdown.svg：纸页（右上切角 + 折角 + 细描边）
//   + 淡色类型符号 + 右下角「眉毛 + 眼睛」徽标（提取自新版应用图标，眼白加紫色描边）。
// 渲染：4×4 超采样 + 硬边 SDF 覆盖，保证各尺寸边沿清晰、无双重抗锯齿。
//
// 尺寸：16/24/32/48/64/128 六档用 32bpp BMP 条目（兼容性最好），
// 256 一档用 PNG 条目（未压缩 BMP 单个要 263KB）。
// 这些 .ico 只被资源管理器读取、不被 makensis 解析，PNG 条目安全。
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

const BASE = 256; // 设计坐标系边长
const SIZES_BMP = [16, 24, 32, 48, 64, 128];
const SIZES_PNG = [256];
const OUT_DIR = path.resolve(__dirname, '..', 'src-tauri', 'icons', 'filetype');

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const cover = (d) => (d < 0 ? 1 : 0); // 硬边覆盖：抗锯齿完全交给 4x4 超采样，避免双重软化
const hex = (c) => [
  parseInt(c.slice(1, 3), 16) / 255,
  parseInt(c.slice(3, 5), 16) / 255,
  parseInt(c.slice(5, 7), 16) / 255,
];

function blend(dst, src, alpha) {
  if (alpha <= 0) return;
  for (let i = 0; i < 3; i++) dst[i] = dst[i] + (src[i] - dst[i]) * alpha;
  dst[3] = dst[3] + (1 - dst[3]) * alpha;
}

const WHITE = [1, 1, 1];
const BLACK = [0, 0, 0];
const mix3 = (a, b, t) => [0, 1, 2].map((i) => a[i] + (b[i] - a[i]) * t);

// ── 有符号距离（负 = 在内部）─────────────────────────────────
function sdRoundRect(x, y, x0, y0, x1, y1, r) {
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const hx = (x1 - x0) / 2 - r;
  const hy = (y1 - y0) / 2 - r;
  const dx = Math.abs(x - cx) - hx;
  const dy = Math.abs(y - cy) - hy;
  const ox = Math.max(dx, 0);
  const oy = Math.max(dy, 0);
  return Math.sqrt(ox * ox + oy * oy) + Math.min(Math.max(dx, dy), 0) - r;
}

function sdEllipse(x, y, cx, cy, rx, ry) {
  const nx = (x - cx) / rx;
  const ny = (y - cy) / ry;
  return (Math.sqrt(nx * nx + ny * ny) - 1) * Math.min(rx, ry);
}

const sdCircle = (x, y, cx, cy, r) => Math.hypot(x - cx, y - cy) - r;

// 粗线段（两端圆头）
function sdSegment(x, y, ax, ay, bx, by, r) {
  const pax = x - ax;
  const pay = y - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp01((pax * bax + pay * bay) / (bax * bax + bay * bay));
  return Math.hypot(pax - bax * h, pay - bay * h) - r;
}

// 圆弧（a0 → a1 弧度递增，两端圆头，thick 为半线宽）
function sdArc(x, y, cx, cy, r, a0, a1, thick) {
  const dx = x - cx, dy = y - cy;
  let a = Math.atan2(dy, dx);
  while (a < a0) a += 2 * Math.PI;
  while (a >= a0 + 2 * Math.PI) a -= 2 * Math.PI;
  if (a <= a1) return Math.abs(Math.hypot(dx, dy) - r) - thick;
  const p0x = cx + r * Math.cos(a0), p0y = cy + r * Math.sin(a0);
  const p1x = cx + r * Math.cos(a1), p1y = cy + r * Math.sin(a1);
  return Math.min(Math.hypot(x - p0x, y - p0y), Math.hypot(x - p1x, y - p1y)) - thick;
}

// Catmull-Rom 样条 → 圆头粗线：曲线顺滑、线宽恒定（包围盒加速）
function sdSpline(pts, r, steps = 6) {
  const out = [];
  const n = pts.length;
  for (let i = 0; i < n - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)], p1 = pts[i];
    const p2 = pts[i + 1], p3 = pts[Math.min(n - 1, i + 2)];
    for (let s = 0; s < steps; s++) {
      const t = s / steps, t2 = t * t, t3 = t2 * t;
      out.push([
        0.5 * (2 * p1[0] + (-p0[0] + p2[0]) * t + (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 + (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3),
        0.5 * (2 * p1[1] + (-p0[1] + p2[1]) * t + (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 + (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3),
      ]);
    }
  }
  out.push(pts[n - 1]);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of out) {
    if (p[0] < x0) x0 = p[0];
    if (p[0] > x1) x1 = p[0];
    if (p[1] < y0) y0 = p[1];
    if (p[1] > y1) y1 = p[1];
  }
  const pad = r + 4;
  return (x, y) => {
    if (x < x0 - pad || x > x1 + pad || y < y0 - pad || y > y1 + pad) return Infinity;
    let d = Infinity;
    for (let i = 0; i < out.length - 1; i++) {
      const di = sdSegment(x, y, out[i][0], out[i][1], out[i + 1][0], out[i + 1][1], r);
      if (di < d) d = di;
    }
    return d;
  };
}

const splineCache = new Map();
const spline = (key, pts, r) => {
  if (!splineCache.has(key)) splineCache.set(key, sdSpline(pts, r));
  return splineCache.get(key);
};

// 凸多边形（带圆角 r）：各边半平面取最大，内部为负
function sdConvex(pts, r = 0) {
  let cx = 0;
  let cy = 0;
  for (const p of pts) {
    cx += p[0];
    cy += p[1];
  }
  cx /= pts.length;
  cy /= pts.length;
  const edges = pts.map((a, i) => {
    const b = pts[(i + 1) % pts.length];
    let nx = b[1] - a[1];
    let ny = -(b[0] - a[0]);
    const len = Math.hypot(nx, ny);
    nx /= len;
    ny /= len;
    if ((cx - a[0]) * nx + (cy - a[1]) * ny > 0) {
      nx = -nx;
      ny = -ny;
    }
    return { ax: a[0], ay: a[1], nx, ny };
  });
  return (x, y) => {
    let d = -Infinity;
    for (const e of edges) {
      const di = (x - e.ax) * e.nx + (y - e.ay) * e.ny + r;
      if (di > d) d = di;
    }
    return d - r;
  };
}

// ── 纸页（所有类别共用，版式参照 Windows 文件图标参考图）─────
// 纸页上下贴齐画布边沿（上下无透明边距），宽高比约 3:4；
// 纸页外（左右留白、右上切角）保持透明，右上折角约占纸宽 30%。
const PAGE = { x0: 32, y0: 0, x1: 224, y1: 256, r: 0, fold: 58 };
const FIT = 256 / 220; // 符号与徽标相对旧 220 高度等比放大，保持比例不变
const PAGE_TOP = hex('#FAFAFA');
const PAGE_BOTTOM = hex('#F8F8F9');
const PAGE_EDGE = hex('#BDB5CB'); // 浅紫灰边框线（比参考灰线更浅，带轻微紫调）
// 折角：内部浅灰紫渐变，略深于纸页但浅于边框线
const FOLD_LIGHT = hex('#ECE8F2');
const FOLD_DARK = hex('#DED8E8');
const EDGE_W = 1.6; // 大尺寸边框半宽（约纸宽 1.8%，参考图 3px/167px）

// 折角竖/横边对齐到输出像素中心，避免 48px 等尺寸落到像素边界产生双线重影。
function foldGeom(sc) {
  const snap = (v) => (Math.round(v * sc - 0.5) + 0.5) / sc;
  const fx = snap(PAGE.x1 - PAGE.fold);
  const fy = snap(PAGE.y0 + PAGE.fold);
  const dx = PAGE.x1 - fx;
  const dy = fy - PAGE.y0;
  const len = Math.hypot(dx, dy);
  return {
    fx, fy,
    // 过 (fx,y0) → (x1,fy) 的斜线，负 = 纸页内（左下侧）
    foldLine: (x, y) => ((x - fx) * dy - (y - PAGE.y0) * dx) / len,
    foldTri: sdConvex([[fx, PAGE.y0], [PAGE.x1, fy], [fx, fy]], 0),
  };
}

function drawPage(c, x, y, sc, edgeCol, lineW, fg) {
  const rectD = sdRoundRect(x, y, PAGE.x0, PAGE.y0, PAGE.x1, PAGE.y1, PAGE.r);
  const body = Math.max(rectD, fg.foldLine(x, y));
  const a = cover(body * sc);
  if (a <= 0) return; // 纸页外（含右上切角）保持全透明

  const t = clamp01((y - PAGE.y0) / (PAGE.y1 - PAGE.y0));
  blend(c, mix3(PAGE_TOP, PAGE_BOTTOM, t), a);

  // 折角三角：浅灰紫渐变
  const fd = fg.foldTri(x, y);
  const fa = cover(fd * sc) * a;
  if (fa > 0) {
    const ft = clamp01(((x - fg.fx) + (y - PAGE.y0)) / (2 * PAGE.fold));
    blend(c, mix3(FOLD_LIGHT, FOLD_DARK, ft), fa);
  }

  // 纸页轮廓：只在纸页内沿边界铺 lineW 实线，不越出到透明切角；
  // 斜边由 body 一并描出，不再重复叠画，避免重影。
  blend(c, edgeCol, cover(-(body + lineW) * sc) * a);

  // 折角的竖边、横边：线与折角顶点共用同一套像素对齐坐标，无双线
  const dV = Math.max(Math.abs(x - fg.fx) - lineW / 2, Math.max(PAGE.y0 - y, y - fg.fy));
  const dH = Math.max(Math.abs(y - fg.fy) - lineW / 2, Math.max(fg.fx - x, x - PAGE.x1));
  blend(c, edgeCol, cover(Math.min(dV, dH) * sc) * a);
}

// ── 右下角：提取新版应用图标的「眉毛 + 眼睛」元素（紫色描边） ──
// 眼睛按 88% 等比缩小、中心下移 10（对应应用图标的眉眼比例）。
// 徽标直接放在 256 设计坐标，距纸页右下边各 12px（沿用选定的 +4 档）。
const BADGE = { size: 64, x: 148, y: 180, opacity: 1.0 };
const BADGE_X = BADGE.x;
const BADGE_Y = BADGE.y;
const BADGE_CX = BADGE_X + BADGE.size / 2;
const BADGE_CY = BADGE_Y + BADGE.size / 2;
const EYE_K = 3.15; // 徽标设计单位 → 应用图标 256 空间
const STROKE = 2.4; // 紫色描边半宽（徽标设计单位）
const BROW_ANCHOR = { cx: 128, cy: 150 };
const BROW_ARC = { Rx: 96, Ry: 84, thick: 18, aMax: (64 * Math.PI) / 180 };
const EYE_SCALE = 0.88;
const EYE_GAP = 10;
const EYE = { cx: 128, cy: BROW_ANCHOR.cy + EYE_GAP, rx: 80 * EYE_SCALE, ry: 50 * EYE_SCALE };
const PUPIL = { rx: 25 * EYE_SCALE, ry: 44 * EYE_SCALE, angle: (30 * Math.PI) / 180 };
const HILITE = { cx: 128 + 17 * EYE_SCALE, cy: EYE.cy - 20 * EYE_SCALE, r: 12 * EYE_SCALE };
const B_BROW = hex('#241435');
const B_STROKE = hex('#7E5BBE');
const B_PUPIL = hex('#332048');

function browAlpha(x, y, sc) {
  const nx = (x - BROW_ANCHOR.cx) / BROW_ARC.Rx;
  const ny = (y - BROW_ANCHOR.cy) / BROW_ARC.Ry;
  const a = Math.abs(Math.atan2(ny, nx) + Math.PI / 2);
  if (a > BROW_ARC.aMax) return 0;
  const taper = Math.pow(Math.cos(Math.min(a / BROW_ARC.aMax, 1) * (Math.PI / 2)), 0.55);
  const thick = BROW_ARC.thick * taper;
  const grad = Math.hypot((2 * nx) / BROW_ARC.Rx, (2 * ny) / BROW_ARC.Ry);
  if (grad < 1e-6) return 0;
  const dist = (nx * nx + ny * ny - 1) / grad;
  return cover((Math.abs(dist) - thick / 2) * sc);
}

function sdEllipseRot(x, y, cx, cy, rx, ry, angle) {
  const dx = x - cx, dy = y - cy;
  const c = Math.cos(angle), s = Math.sin(angle);
  const lx = c * dx - s * dy, ly = s * dx + c * dy;
  return (Math.hypot(lx / rx, ly / ry) - 1) * Math.min(rx, ry);
}

function drawBadge(c, x, y, sc) {
  if (x < BADGE_X - 2 || x > BADGE_X + BADGE.size + 2) return;
  if (y < BADGE_Y - 2 || y > BADGE_Y + BADGE.size + 2) return;
  const u = EYE.cx + (x - BADGE_CX) * EYE_K;
  const v = 120 + (y - BADGE_CY) * EYE_K;
  const usc = sc / EYE_K;
  const b = [0, 0, 0, 0];

  const sw = STROKE * EYE_K; // 描边宽度（应用图标空间）
  const dStroke = sdEllipse(u, v, EYE.cx, EYE.cy, EYE.rx + sw, EYE.ry + sw);
  blend(b, B_STROKE, cover(dStroke * usc));
  blend(b, B_BROW, browAlpha(u, v, usc));
  blend(b, [1, 1, 1], cover(sdEllipse(u, v, EYE.cx, EYE.cy, EYE.rx, EYE.ry) * usc));
  blend(b, B_PUPIL, cover(sdEllipseRot(u, v, EYE.cx, EYE.cy, PUPIL.rx, PUPIL.ry, PUPIL.angle) * usc));
  blend(b, [1, 1, 1], cover(sdCircle(u, v, HILITE.cx, HILITE.cy, HILITE.r) * usc));

  blend(c, [b[0], b[1], b[2]], b[3] * BADGE.opacity);
}

// ── 符号统一着色：竖向渐变 + 左上柔和高光（轻微立体感与光泽）──
// 版面约定：符号只画在 SYM 框内，上边留出与折角的间距、下边留出与徽标的间距，
// 不与这两处贴边。
const SYM = { x0: 72, y0: 80, x1: 176, y1: 150 };
const GLOSS = 0.14; // 高光强度
// 16px 档符号清晰度分档（纸页边框 18 类完全一致，均为 1px 实色，不在此调整）：
//   THIN16：笔画半宽 <8 设计单位，SDF 外扩 3 + 去高光提亮；
//   BOOST16：其余 12 类，外扩 4 + 去高光提亮 + 20% 加深，与前者 16px 实色度对齐。
// 仅影响 16px 档，24~256 档完全不变。
const THIN16 = new Set(['audio', 'css', 'js']);
const BOOST16 = new Set(['code', 'text', 'markdown', 'image', 'video', 'fallback', 'json', 'web', 'java', 'c', 'yaml', 'mindmap']);
let SYM_BIAS = 0;
let SYM_CRISP = false;
let SYM_DARK = 0;

function ink(c, x, y, sc, d, col, depth = 1) {
  const cov = cover((d - SYM_BIAS) * sc);
  if (cov <= 0) return;
  const t = clamp01((y - SYM.y0) / (SYM.y1 - SYM.y0));
  const cc = SYM_DARK > 0 ? mix3(col, BLACK, SYM_DARK) : col;
  const top = SYM_CRISP ? cc : mix3(cc, WHITE, 0.2 * depth);
  blend(c, mix3(top, mix3(cc, BLACK, 0.12 * depth), t), cov);
  // 高光：沿左上→右下的对角线衰减，只落在符号的左上区域
  const g = clamp01(1 - ((x - SYM.x0) * 0.8 + (y - SYM.y0) * 1.4) / 78);
  if (g > 0 && !SYM_CRISP) blend(c, WHITE, cov * g * GLOSS * depth);
}

// ── 十八类符号（全部落在 SYM 框内）──────────────────────────
const seg = (ax, ay, bx, by, r) => (x, y) => sdSegment(x, y, ax, ay, bx, by, r);
const LIGHT_BLUE = hex('#9CC6EA'); // 图片类元素描边用的浅蓝

const SYMBOLS = {
  // 代码：< >（两个箭头，去掉中间的斜线）
  code(c, x, y, sc) {
    const col = hex('#5B8DB8');
    for (const p of [
      seg(106, 87, 82, 115, 8), seg(82, 115, 106, 143, 8),
      seg(142, 87, 166, 115, 8), seg(166, 115, 142, 143, 8),
    ]) ink(c, x, y, sc, p(x, y), col);
  },
  // 配置：三条滑块（横线 + 圆钮）
  config(c, x, y, sc) {
    const col = hex('#8B7FC8');
    for (const yy of [90, 115, 140]) ink(c, x, y, sc, sdSegment(x, y, 82, yy, 166, yy, 5), col);
    for (const [kx, ky] of [[104, 90], [146, 115], [92, 140]]) {
      ink(c, x, y, sc, sdCircle(x, y, kx, ky, 12), col);
      blend(c, WHITE, cover(sdCircle(x, y, kx, ky, 4.5) * sc));
    }
  },
  // 文本：三行长短不一的横线
  text(c, x, y, sc) {
    const col = hex('#8A94A3');
    for (const [x0, yy, x1] of [[82, 92, 166], [82, 115, 166], [82, 138, 136]]) {
      ink(c, x, y, sc, sdSegment(x, y, x0, yy, x1, yy, 6), col);
    }
  },
  // Markdown（.md）：M + 向下箭头
  markdown(c, x, y, sc) {
    const col = hex('#2C8478');
    for (const p of [
      seg(84, 88, 84, 144, 8), seg(122, 88, 122, 144, 8),
      seg(84, 88, 103, 118, 8), seg(122, 88, 103, 118, 8),
      seg(158, 88, 158, 126, 8),
      sdConvex([[141, 118], [175, 118], [158, 146]], 4),
    ]) ink(c, x, y, sc, p(x, y), col);
  },
  // 图片：浅蓝方形画框 + 框内的山与太阳（"一张图片"的直观表达）
  image(c, x, y, sc) {
    ink(c, x, y, sc, Math.abs(sdRoundRect(x, y, 78, 84, 170, 146, 7)) - 2.4, LIGHT_BLUE);
    ink(c, x, y, sc, sdCircle(x, y, 152, 105, 9), hex('#E8B463'));
    ink(c, x, y, sc, sdConvex([[92, 138], [120, 100], [148, 138]], 3)(x, y), hex('#6FBF9F'));
  },
  // 视频：圆圈 + 三角（浓玫红，加深渐变与高光增强立体光泽）
  video(c, x, y, sc) {
    const col = hex('#C43A5E');
    ink(c, x, y, sc, Math.abs(sdCircle(x, y, 124, 115, 33)) - 3.5, col, 1.5);
    ink(c, x, y, sc, sdConvex([[111, 95], [111, 135], [148, 115]], 4.5)(x, y), col, 1.5);
  },
  // 音频：音符（深红到红渐变，符头与符尾边沿圆滑、立体光泽增强）
  audio(c, x, y, sc) {
    const col = hex('#B5283A');
    const flag = spline('audioFlag', [
      [118, 86], [125, 86.5], [133, 88.5], [140, 91.5],
      [146, 95], [150.5, 99], [154, 103],
    ], 6);
    ink(c, x, y, sc, sdEllipse(x, y, 104, 136, 20, 15), col, 1.5);
    ink(c, x, y, sc, sdSegment(x, y, 118, 136, 118, 86, 6), col, 1.5);
    ink(c, x, y, sc, flag(x, y), col, 1.5);
  },
  // 兜底：通用文件（？号，精确几何：270° 正圆弧 + 短竖 + 圆点，浅灰蓝）
  fallback(c, x, y, sc) {
    const col = hex('#9FAEC0');
    const T = 6;
    // 钩子：圆心 (124,100) 半径 15 的 270° 圆弧，左→上→右→底
    const hook = sdArc(x, y, 124, 100, 15, Math.PI, 2.5 * Math.PI, T);
    ink(c, x, y, sc, hook, col);
    ink(c, x, y, sc, sdSegment(x, y, 124, 115, 124, 125, T), col);
    ink(c, x, y, sc, sdCircle(x, y, 124, 145, 6.5), col);
  },
  // CSS：# 号（深蓝渐变）
  css(c, x, y, sc) {
    const col = hex('#2E5FA8');
    const T = 6.5;
    for (const p of [
      seg(108, 87, 100, 143, T), seg(148, 87, 140, 143, T),
      seg(82, 100, 164, 100, T), seg(80, 130, 162, 130, T),
    ]) ink(c, x, y, sc, p(x, y), col);
  },
  // JSON：{} 大括号（橙黄渐变，样条曲线，细长）
  json(c, x, y, sc) {
    const col = hex('#E09A3E');
    const left = spline('braceL', [
      [100, 83], [91, 86], [88, 98], [88, 107], [78, 115],
      [88, 123], [88, 132], [91, 144], [100, 147],
    ], 5.5);
    const right = spline('braceR', [
      [148, 83], [157, 86], [160, 98], [160, 107], [170, 115],
      [160, 123], [160, 132], [157, 144], [148, 147],
    ], 5.5);
    ink(c, x, y, sc, Math.min(left(x, y), right(x, y)), col);
  },
  // JS：JS 两个字母（深灰到灰渐变，样条曲线）
  js(c, x, y, sc) {
    const col = hex('#4A5058');
    const j = spline('letterJ', [
      [110, 87], [110, 112], [110, 128], [107, 137], [98, 142], [88, 141], [83, 134],
    ], 7);
    const s = spline('letterS', [
      [160, 91], [148, 88], [137, 92], [132, 101], [136, 110], [148, 115],
      [158, 120], [162, 129], [157, 138], [146, 141], [134, 139],
    ], 7);
    ink(c, x, y, sc, Math.min(j(x, y), s(x, y)), col);
  },
  // 网页：小写 e（蓝色渐变，无外环）
  web(c, x, y, sc) {
    const col = hex('#3B82C4');
    const arc = sdArc(x, y, 124, 115, 30, Math.PI / 3, 2 * Math.PI, 7);
    const bar = sdSegment(x, y, 94, 115, 154, 115, 7);
    ink(c, x, y, sc, Math.min(arc, bar), col);
  },
  // Python：小写 py（Python 官方蓝 + 黄）
  py(c, x, y, sc) {
    const blue = hex('#3776AB');
    const yellow = hex('#FFD43B');
    const bowl = spline('pyP', [
      [86, 96], [100, 94], [114, 99], [118, 110], [114, 121], [100, 126], [86, 124],
    ], 6);
    const tail = spline('pyY', [
      [168, 96], [160, 114], [152, 128], [148, 140], [141, 146], [134, 145],
    ], 6);
    ink(c, x, y, sc, seg(86, 96, 86, 146, 6)(x, y), blue);
    ink(c, x, y, sc, bowl(x, y), blue);
    ink(c, x, y, sc, seg(134, 96, 150, 124, 6)(x, y), yellow);
    ink(c, x, y, sc, tail(x, y), yellow);
  },
  // Java：咖啡杯（杯身 + 把手 + 托碟 + 三缕热气，咖啡棕渐变）
  java(c, x, y, sc) {
    const col = hex('#B0602E');
    const cup = sdConvex([[98, 106], [144, 106], [138, 137], [104, 137]], 5)(x, y);
    const handle = sdArc(x, y, 146, 119, 10, -1.25, 1.25, 4.5);
    const saucer = sdSegment(x, y, 95, 143, 148, 143, 4.5);
    ink(c, x, y, sc, Math.min(cup, handle, saucer), col);
    for (const [key, x0] of [['javaS1', 110], ['javaS2', 123], ['javaS3', 136]]) {
      const steam = spline(key, [[x0, 97], [x0 - 3, 92], [x0 + 3, 87], [x0, 83]], 3.2);
      ink(c, x, y, sc, steam(x, y), col);
    }
  },
  // C 语言：大写 C（经典 C/C++ 蓝，右侧开口）
  c(c, x, y, sc) {
    const col = hex('#5C7C99');
    ink(c, x, y, sc, sdArc(x, y, 124, 115, 32, 0.82, 2 * Math.PI - 0.82, 8), col);
  },
  // YAML：斜体 ! 号（上粗下细，浅红渐变）
  yaml(c, x, y, sc) {
    const col = hex('#E48484');
    ink(c, x, y, sc, sdConvex([[123, 82], [144, 82], [124, 123], [112, 123]], 5)(x, y), col);
    ink(c, x, y, sc, sdCircle(x, y, 110, 146, 7.5), col);
  },
  // PDF：Adobe 风格错位双 D 形 P（斜切扭曲，呈斜 8 状，浅红渐变）
  pdf(c, x, y, sc) {
    const col = hex('#E56A72');
    const K = 2.22, ox = 124 - 23.5 * K, oy = 115 - 22 * K;
    const u = (x - ox) / K, v = (y - oy) / K;
    const uu = u + 0.4 * (22 - v); // 上右倾、下左倾
    const d = (x0, y0, x1, y1, r, cx, cy, cr) =>
      Math.min(sdRoundRect(uu, v, x0, y0, x1, y1, r), sdCircle(uu, v, cx, cy, cr));
    const top = Math.max(d(20, 5, 31, 25, 0, 31, 15, 10), -d(26, 11, 31, 19, 0, 31, 15, 4));
    const bot = Math.max(d(15.5, 20, 26.5, 39, 0, 15.5, 29.5, 9.5), -d(15.5, 26, 20.5, 33, 0, 15.5, 29.5, 3.5));
    ink(c, x, y, sc, Math.min(top, bot) * K, col);
  },
  // 脑图（.xmind 等）：大主方块 + 三条连线 + 三个小方块（绿色渐变）
  mindmap(c, x, y, sc) {
    const col = hex('#3D9B5C');
    const T = 3;
    // 三条连线：由主方块右侧中心射向三个小方块左侧中心（细线）
    const links = Math.min(
      sdSegment(x, y, 120, 115, 149, 88.5, T),
      sdSegment(x, y, 120, 115, 149, 115, T),
      sdSegment(x, y, 120, 115, 149, 141.5, T),
    );
    ink(c, x, y, sc, links, col);
    // 主方块（40×40 圆角）
    ink(c, x, y, sc, sdRoundRect(x, y, 80, 95, 120, 135, 7), col);
    // 三个小方块（17×17 圆角，上 / 中 / 下，撑满 SYM 纵向）
    for (const cy of [88.5, 115, 141.5]) {
      ink(c, x, y, sc, sdRoundRect(x, y, 149, cy - 8.5, 166, cy + 8.5, 4), col);
    }
  },
};

const ORDER = ['code', 'config', 'text', 'markdown', 'image', 'video', 'audio', 'fallback', 'css', 'json', 'js', 'web', 'py', 'java', 'c', 'yaml', 'pdf', 'mindmap'];

function render(kind, S) {
  const k = BASE / S;
  const sc = S / BASE;
  const px = new Uint8Array(S * S * 4);
  const SS = 4; // 4×4 超采样：边缘锐利且无锯齿
  const ssc = sc / SS;
  const inv = 1 / (SS * SS);
  // 轮廓线全宽：小尺寸 1 输出像素（单条细线），大尺寸 3.2 设计单位（约纸宽 1.8%）
  const lineW = Math.max(EDGE_W * 2, BASE / S);
  const edgeCol = PAGE_EDGE;
  const fg = foldGeom(sc);
  SYM_BIAS = S === 16 ? (BOOST16.has(kind) ? 4 : THIN16.has(kind) ? 3 : 0) : 0;
  SYM_CRISP = S === 16 && (BOOST16.has(kind) || THIN16.has(kind));
  SYM_DARK = S === 16 && BOOST16.has(kind) ? 0.2 : 0;
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const fx = (x + (sx + 0.5) / SS) * k;
          const fy = (y + (sy + 0.5) / SS) * k;
          // 符号与徽标沿用旧设计坐标，按 FIT 等比放大并居中映射到满幅纸页
          const ux = (fx - 128) / FIT + 128;
          const uy = (fy - 128) / FIT + 128;
          const c = [0, 0, 0, 0];
          drawPage(c, fx, fy, ssc, edgeCol, lineW, fg);
          SYMBOLS[kind](c, ux, uy, ssc);
          drawBadge(c, fx, fy, ssc);
          const w = c[3] * inv;
          r += c[0] * w; g += c[1] * w; b += c[2] * w; a += w;
        }
      }
      const o = (y * S + x) * 4;
      px[o] = a > 0 ? Math.round(clamp01(r / a) * 255) : 0;
      px[o + 1] = a > 0 ? Math.round(clamp01(g / a) * 255) : 0;
      px[o + 2] = a > 0 ? Math.round(clamp01(b / a) * 255) : 0;
      px[o + 3] = Math.round(clamp01(a) * 255);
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
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = S * 4 + 1;
  const raw = Buffer.alloc(stride * S);
  for (let y = 0; y < S; y++) {
    raw[y * stride] = 0;
    Buffer.from(pixels.buffer, pixels.byteOffset + y * S * 4, S * 4).copy(raw, y * stride + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function toDib(pixels, S) {
  const xorSize = S * S * 4;
  const maskRow = Math.ceil(S / 32) * 4;
  const andSize = maskRow * S;
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(S, 4);
  header.writeInt32LE(S * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(0, 16);
  header.writeUInt32LE(xorSize + andSize, 20);

  const xor = Buffer.alloc(xorSize);
  const and = Buffer.alloc(andSize);
  for (let y = 0; y < S; y++) {
    const srcRow = S - 1 - y;
    for (let x = 0; x < S; x++) {
      const o = (srcRow * S + x) * 4;
      const d = (y * S + x) * 4;
      xor[d] = pixels[o + 2];
      xor[d + 1] = pixels[o + 1];
      xor[d + 2] = pixels[o];
      xor[d + 3] = pixels[o + 3];
      if (pixels[o + 3] === 0) and[y * maskRow + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return Buffer.concat([header, xor, and]);
}

function toIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  const dir = Buffer.alloc(16 * entries.length);
  let offset = 6 + 16 * entries.length;
  entries.forEach((e, i) => {
    const o = i * 16;
    dir[o] = e.size >= 256 ? 0 : e.size;
    dir[o + 1] = e.size >= 256 ? 0 : e.size;
    dir[o + 2] = 0;
    dir[o + 3] = 0;
    dir.writeUInt16LE(1, o + 4);
    dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(e.data.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += e.data.length;
  });
  return Buffer.concat([header, dir, ...entries.map((e) => e.data)]);
}

fs.mkdirSync(OUT_DIR, { recursive: true });

let total = 0;
for (const kind of ORDER) {
  const cache = new Map();
  const at = (S) => {
    if (!cache.has(S)) cache.set(S, render(kind, S));
    return cache.get(S);
  };
  const entries = [
    ...SIZES_BMP.map((size) => ({ size, data: toDib(at(size), size) })),
    ...SIZES_PNG.map((size) => ({ size, data: toPng(at(size), size) })),
  ];
  const buf = toIco(entries);
  fs.writeFileSync(path.join(OUT_DIR, `${kind}.ico`), buf);
  fs.writeFileSync(path.join(OUT_DIR, `${kind}.png`), toPng(at(256), 256)); // 便于预览比对
  total += buf.length;
  console.log(`[filetype-icon] ${kind}.ico ${buf.length} 字节（${entries.length} 档：${SIZES_BMP.join('/')} BMP + ${SIZES_PNG.join('/')} PNG）`);
}
console.log(`[filetype-icon] 合计 ${(total / 1024).toFixed(1)} KB → ${OUT_DIR}`);
