// 脑图查看器（XMind / FreeMind .mm）：脑图标签的正文渲染分支。
//
// 与 pdfview.js / imageview.js / mediaview.js 同构：独立模块 + 独立容器（#mindview），
// 不碰 readText / markdown 管线；后端 read_mindmap 返回归一化树，这里只负责布局与交互。
//
// 布局两种（工具条切换，默认「向右逻辑图」，选择随标签落盘）：
//   · 向右逻辑图：根在最左，按层级向右分列（同列左边缘对齐、列宽取该层最宽节点）；
//   · 左右平衡：根居中，一级分支按原始子树叶子数贪心分到左右两侧（折叠 / 展开不换边）；
//     左侧是右侧的镜像——按层分列向左展开、节点在列内右对齐、文本右对齐、折叠按钮骑左缘、
//     备注圆点与折叠数量角标移到文字前（· +N 文字）；
//   · 纵向共用 tidy tree：叶子依次占位、子树整体居中于其子节点块的范围内，父节点居中于
//     首尾子节点的中心之间——父子 / 兄弟间都不会重叠；
//   · 连线是 SVG 三次贝塞尔（右侧 父右中 → 子左中；左侧 父左中 → 子右中），节点是 HTML 文本，
//     全部用 textContent 写入，绝不把脑图内容拼进 innerHTML。
//
// 只读：折叠 / 展开是视图状态（不回写文件）；按既有约定只把「缩放 + 当前画布 + 布局」记到
// 标签上，折叠状态默认全展开、不落盘（避免存档膨胀）。

import { readMindmap, errText } from './ipc.js';
import { $, fmtSize, icon } from './dom.js';

/** 缩放范围：2%–400%（超大思维导图适应窗口时可能缩到几个百分点，太小会让文字糊成线）。 */
const MIN_SCALE = 0.02;
/** 加载态延迟出现（ms）：小脑图常在 150ms 内解析完，立刻挂状态会闪一下文字；超过才露转圈 + 文案。 */
export const MIND_LOADING_DELAY_MS = 150;
const MAX_SCALE = 4;
/** 布局模式：right = 向右逻辑图（默认），balanced = 左右平衡（根居中、一级分支分居两侧）。 */
const LAYOUT_RIGHT = 'right';
const LAYOUT_BALANCED = 'balanced';
const SCALE_STEP = 1.2;
/** 画布内边距（布局坐标）：节点与连线不贴着画布边缘，滚动时也留一口气。 */
const PAD = 32;
/** 列间距：父节点右边缘到子节点左边缘的最小水平距离。 */
const COL_GAP = 56;
/** 同列（兄弟 / 相邻分支）节点之间的最小垂直间距。 */
const ROW_GAP = 14;

// 最近解析的一份脑图：切标签来回不重复走 IPC 读盘 / 解压。只存一份——多份大图同时常驻
// 内存不值当；切到另一份时旧缓存被替换（旧视图已销毁，无引用）。
let cached = { key: null, doc: null };
let cur = null;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const pathKey = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();
const docKey = (path, stat) => `${pathKey(path)}|${stat && stat.size != null ? stat.size : ''}|${stat && stat.mtime != null ? stat.mtime : ''}`;
const sheetKeyOf = (sheet, idx) => (sheet && (sheet.id || sheet.title)) || `#${idx}`;

/** 收起查看器并释放布局观察器与事件监听（切到别的标签 / 回到空状态时必须调）。 */
export function destroyMindView() {
  if (cur) {
    cur.dispose();
    cur = null;
  }
  const box = $('#mindview');
  if (box) {
    box.hidden = true;
    box.replaceChildren();
  }
}

/**
 * 把一个本地脑图（XMind / FreeMind）渲染进查看器。
 * @param {string} path
 * @param {object} stat { size, mtime }
 * @param {object} [opts] { view, onView(v) }
 *   view / onView：视图状态（当前画布 + 缩放），由调用方按标签记忆（随会话落盘），关闭标签即丢。
 * @returns {Promise<boolean>} false 表示渲染途中被后来的渲染顶掉
 */
export async function renderMindView(path, stat, opts = {}) {
  destroyMindView();
  const box = $('#mindview');
  if (!box) return false;
  const view = createView(box, path, stat, opts);
  cur = view;
  box.hidden = false;
  await view.load();
  return cur === view;
}

function createView(box, path, stat, opts) {
  box.replaceChildren();
  // 工具条右端信息带的体积尾缀（与媒体 / 图片信息条同口径：fmtSize 直接给数值，不带「大小」字样）
  const sizeSuffix = stat && stat.size != null ? ` · ${fmtSize(stat.size)}` : '';

  /* ── DOM 骨架 ─────────────────────────────────────────── */

  const bar = document.createElement('div');
  bar.className = 'mm-bar';
  // 只拼静态图标，不含任何脑图内容（画布选项 / 节点文字全部走 DOM API + textContent）。
  bar.innerHTML =
    '<select class="mm-sheet" aria-label="选择画布" title="选择画布" hidden></select>' +
    '<span class="mm-sep mm-sheet-sep" hidden></span>' +
    `<button type="button" data-mm="layout-right" aria-label="向右逻辑图" title="向右逻辑图">${icon('mind-right', 'mm-ico')}</button>` +
    `<button type="button" data-mm="layout-balanced" aria-label="左右平衡" title="左右平衡">${icon('mind-balanced', 'mm-ico')}</button>` +
    '<span class="mm-sep"></span>' +
    `<button type="button" data-mm="out" aria-label="缩小" title="缩小">${icon('minus', 'mm-ico')}</button>` +
    '<input class="mm-pct" type="text" inputmode="decimal" aria-label="缩放百分比" ' +
      'title="输入百分比后回车（2–400%）" value="100%" spellcheck="false" autocomplete="off">' +
    `<button type="button" data-mm="in" aria-label="放大" title="放大">${icon('plus', 'mm-ico')}</button>` +
    `<button type="button" data-mm="fit" aria-label="适应窗口" title="适应窗口">${icon('fit-width', 'mm-ico')}</button>` +
    `<button type="button" data-mm="actual" aria-label="实际大小 100%" title="实际大小（100%）">${icon('actual', 'mm-ico')}</button>` +
    '<span class="mm-spacer"></span>' +
    '<span class="mm-meta"></span>';

  const stage = document.createElement('div');
  stage.className = 'mm-stage';
  const scroll = document.createElement('div');
  scroll.className = 'mm-scroll';
  const sizer = document.createElement('div');
  sizer.className = 'mm-sizer';
  const canvas = document.createElement('div');
  canvas.className = 'mm-canvas';
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'mm-links');
  svg.setAttribute('aria-hidden', 'true');
  const nodesLayer = document.createElement('div');
  nodesLayer.className = 'mm-nodes';
  canvas.append(svg, nodesLayer);
  sizer.append(canvas);
  scroll.append(sizer);

  // 加载态：与图片 / 视频共用 .view-loading（转圈 + 文案），不再只有一行静字；
  // 延迟 MIND_LOADING_DELAY_MS 才露出（小文件一帧读完不闪）；错误 / 就绪 / dispose 都清定时器
  const statusEl = document.createElement('div');
  statusEl.className = 'mm-status view-loading';
  statusEl.innerHTML = '<div class="view-spinner"></div><div>正在解析脑图…</div>';
  statusEl.hidden = true;
  let statusTimer = setTimeout(() => {
    statusTimer = 0;
    if (!st.dead) statusEl.hidden = false;
  }, MIND_LOADING_DELAY_MS);

  // 备注面板：选中带备注的节点时显示在左下角（不遮住工具条与节点本体太多）
  const noteEl = document.createElement('div');
  noteEl.className = 'mm-note';
  noteEl.hidden = true;
  const noteHead = document.createElement('div');
  noteHead.className = 'mm-note-head';
  const noteTitle = document.createElement('span');
  noteTitle.className = 'mm-note-title';
  const noteClose = document.createElement('button');
  noteClose.type = 'button';
  noteClose.className = 'mm-note-close';
  noteClose.title = '关闭备注';
  noteClose.setAttribute('aria-label', '关闭备注');
  noteClose.innerHTML = icon('close', 'ico');
  noteHead.append(noteTitle, noteClose);
  const noteBody = document.createElement('div');
  noteBody.className = 'mm-note-body';
  noteEl.append(noteHead, noteBody);

  stage.append(scroll, statusEl, noteEl);
  box.append(bar, stage);

  const sheetEl = bar.querySelector('.mm-sheet');
  const sheetSep = bar.querySelector('.mm-sheet-sep');
  const pctEl = bar.querySelector('.mm-pct');
  const metaEl = bar.querySelector('.mm-meta');
  const btnFit = bar.querySelector('[data-mm="fit"]');
  const btnActual = bar.querySelector('[data-mm="actual"]');
  const btnLayoutRight = bar.querySelector('[data-mm="layout-right"]');
  const btnLayoutBalanced = bar.querySelector('[data-mm="layout-balanced"]');

  /* ── 视图状态 ─────────────────────────────────────────── */

  const st = {
    dead: false,
    ready: false,
    doc: null,
    sheetIdx: 0,
    sheetKey: '',
    /** 当前画布被折叠的节点 id 集合（不落盘，切画布即清空） */
    collapsed: new Set(),
    ids: new Map(),        // 节点对象 → 稳定 id（按整棵树先序编号，折叠不影响）
    nodes: [],             // 当前可见节点包装 { id, node, depth, parent, kids, el, w, h, x, y, cy, subH, kidsH }
    total: 0,
    selected: null,
    scale: 1,
    fit: true,
    layoutMode: LAYOUT_RIGHT, // 'right' 向右逻辑图 / 'balanced' 左右平衡
    layout: null,          // { w, h }
    suppressClick: false,  // 拖拽平移后吞掉紧接着的那次 click
  };
  let byId = new Map();
  let selEl = null;
  let pctCancel = false;
  let pan = null;
  let ro = null;

  const ac = new AbortController();
  const on = (el, type, fn, opt = {}) => el.addEventListener(type, fn, { signal: ac.signal, ...opt });

  /* ── 缩放与滚动 ───────────────────────────────────────── */

  function showPct(force = false) {
    if (!force && document.activeElement === pctEl) return;
    pctEl.value = `${Math.round(st.scale * 100)}%`;
  }

  /**
   * 工具条模式高亮：
   * · 适应窗口 / 实际大小 100% 互斥，用户手动缩放后两者都不亮。「实际大小」按「不在适应窗口
   *   且比例为 100%」判定（与 PDF 工具条 actualBtn 同口径）：从 1:1 放大 / 缩小离开 100% 即
   *   熄灭，经输入框改回 100% 会重新亮起。
   * · 布局两按钮（向右逻辑图 / 左右平衡）互斥，与缩放组独立，可同时各亮一个。
   */
  function syncModeBtns() {
    btnFit.classList.toggle('is-on', st.fit);
    btnActual.classList.toggle('is-on', !st.fit && Math.abs(st.scale - 1) < 1e-4);
    btnLayoutRight.classList.toggle('is-on', st.layoutMode === LAYOUT_RIGHT);
    btnLayoutBalanced.classList.toggle('is-on', st.layoutMode === LAYOUT_BALANCED);
  }

  /** 按当前 scale 更新 sizer / canvas 尺寸与居中偏移，并刷新百分比显示。 */
  function resizeCanvas() {
    if (!st.layout) return;
    const sw = scroll.clientWidth;
    const sh = scroll.clientHeight;
    const lw = st.layout.w * st.scale;
    const lh = st.layout.h * st.scale;
    const dw = Math.max(lw, sw);
    const dh = Math.max(lh, sh);
    sizer.style.width = `${dw}px`;
    sizer.style.height = `${dh}px`;
    // 内容比视口小时居中（左右 / 上下留白均分）；比视口大时贴左贴顶、由滚动条接管
    canvas.style.left = `${Math.max(0, (dw - lw) / 2)}px`;
    canvas.style.top = `${Math.max(0, (dh - lh) / 2)}px`;
    canvas.style.transform = `scale(${st.scale})`;
    showPct();
    syncModeBtns();
  }

  /**
   * 缩放到 next，保持锚点（默认为视口中心）下的内容点不动。
   * @param {number} next
   * @param {{px:number, py:number}} [anchor] 相对 scroll 视口左上角的像素坐标
   */
  function setScale(next, anchor) {
    const old = st.scale;
    const s = clamp(Number(next) || 1, MIN_SCALE, MAX_SCALE);
    const px = anchor ? anchor.px : scroll.clientWidth / 2;
    const py = anchor ? anchor.py : scroll.clientHeight / 2;
    const leftOld = parseFloat(canvas.style.left) || 0;
    const topOld = parseFloat(canvas.style.top) || 0;
    const wx = old > 0 ? (scroll.scrollLeft + px - leftOld) / old : 0;
    const wy = old > 0 ? (scroll.scrollTop + py - topOld) / old : 0;
    st.scale = s;
    resizeCanvas();
    const leftNew = parseFloat(canvas.style.left) || 0;
    const topNew = parseFloat(canvas.style.top) || 0;
    scroll.scrollLeft = Math.max(0, leftNew + wx * s - px);
    scroll.scrollTop = Math.max(0, topNew + wy * s - py);
  }

  /** 适应窗口的缩放比：完整显示整张图，且不放大超过 100%（小图放大会显糊）。 */
  function fitScale() {
    if (!st.layout) return 1;
    const sw = Math.max(40, scroll.clientWidth);
    const sh = Math.max(40, scroll.clientHeight);
    return clamp(Math.min(1, sw / st.layout.w, sh / st.layout.h), MIN_SCALE, MAX_SCALE);
  }

  function fitNow(emit) {
    if (!st.ready) return;
    st.fit = true;
    st.scale = fitScale();
    resizeCanvas();
    scroll.scrollLeft = 0;
    scroll.scrollTop = 0;
    if (emit) emitView();
  }

  /** 窗口尺寸变化时若仍处于「适应窗口」：重算比例，并把原视口中心对应的内容点留在中心。 */
  function refitKeepCenter() {
    if (!st.ready || !st.layout) return;
    const old = st.scale;
    const leftOld = parseFloat(canvas.style.left) || 0;
    const topOld = parseFloat(canvas.style.top) || 0;
    const cx = scroll.scrollLeft + scroll.clientWidth / 2;
    const cy = scroll.scrollTop + scroll.clientHeight / 2;
    const wx = old > 0 ? (cx - leftOld) / old : 0;
    const wy = old > 0 ? (cy - topOld) / old : 0;
    st.scale = fitScale();
    resizeCanvas();
    const leftNew = parseFloat(canvas.style.left) || 0;
    const topNew = parseFloat(canvas.style.top) || 0;
    scroll.scrollLeft = Math.max(0, leftNew + wx * st.scale - scroll.clientWidth / 2);
    scroll.scrollTop = Math.max(0, topNew + wy * st.scale - scroll.clientHeight / 2);
  }

  function emitView() {
    if (!opts.onView || !st.doc) return;
    opts.onView({
      sheet: st.sheetKey,
      scale: Math.round(st.scale * 1000) / 1000,
      fit: st.fit,
      layout: st.layoutMode,
    });
  }

  /** 用户主动缩放（按钮 / 百分比 / Ctrl+滚轮）：退出「适应窗口」并回写标签视图状态。 */
  function applyUserScale(next, anchor) {
    if (!st.ready) return;
    st.fit = false;
    setScale(next, anchor);
    emitView();
  }

  function zoomBy(factor) {
    applyUserScale(st.scale * factor);
  }

  /** 切换布局（向右逻辑图 / 左右平衡）：重建节点与连线；适应窗口下重算比例并回到左上，否则保留原缩放与滚动位置。 */
  function setLayoutMode(mode) {
    if (!st.ready || st.layoutMode === mode) return;
    st.layoutMode = mode;
    buildSheet();
    if (st.fit) {
      st.scale = fitScale();
      resizeCanvas();
      scroll.scrollLeft = 0;
      scroll.scrollTop = 0;
    }
    emitView();
  }

  /* ── 节点 DOM 与布局 ──────────────────────────────────── */

  function assignIds(root) {
    const ids = new Map();
    let n = 0;
    (function walk(node) {
      ids.set(node, `n${n++}`);
      const kids = Array.isArray(node.children) ? node.children : [];
      for (const c of kids) walk(c);
    })(root);
    return { ids, total: n };
  }

  function makeNodeEl(w) {
    const { node, depth } = w;
    const kids = Array.isArray(node.children) ? node.children : [];
    const hasKids = kids.length > 0;
    const collapsed = hasKids && st.collapsed.has(w.id);
    const el = document.createElement('div');
    el.className =
      'mm-node' +
      (depth === 0 ? ' is-root' : depth === 1 ? ' is-l1' : '') +
      (hasKids ? ' has-kids' : '') +
      (collapsed ? ' is-collapsed' : '');
    el.dataset.id = w.id;
    const txt = document.createElement('span');
    txt.className = 'mm-text';
    txt.textContent = node.title || '';
    // 标记顺序：右侧是「文字 +N ·」，左侧镜像成「· +N 文字」（与折叠按钮同在左缘一侧）
    const marks = [];
    if (collapsed) {
      const more = document.createElement('span');
      more.className = 'mm-more';
      more.textContent = `+${kids.length}`;
      more.title = `已折叠 ${kids.length} 个子节点`;
      marks.push(more);
    }
    if (node.note) {
      const dot = document.createElement('span');
      dot.className = 'mm-dot';
      dot.title = '此节点有备注';
      marks.push(dot);
    }
    const left = w.side === 'L';
    if (left) {
      for (let i = marks.length - 1; i >= 0; i--) el.appendChild(marks[i]);
      el.appendChild(txt);
    } else {
      el.appendChild(txt);
      for (const m of marks) el.appendChild(m);
    }
    if (hasKids) {
      const tg = document.createElement('button');
      tg.type = 'button';
      tg.className = 'mm-toggle';
      tg.dataset.toggle = w.id;
      tg.setAttribute('aria-label', collapsed ? '展开子节点' : '折叠子节点');
      tg.title = collapsed ? '展开子节点' : '折叠子节点';
      tg.innerHTML = icon('chevron', 'mm-toggle-ico');
      el.appendChild(tg);
    }
    return el;
  }

  /** 子树叶子数（按原始树算，忽略折叠）：左右平衡按它贪心分边，折叠 / 展开不会让分支换边。 */
  function leafCount(node) {
    const kids = Array.isArray(node.children) ? node.children : [];
    if (!kids.length) return 1;
    let n = 0;
    for (const c of kids) n += leafCount(c);
    return n;
  }

  /**
   * 左右平衡的一级分边：按「原始子树叶子数」贪心分到较矮的一侧（平局优先右，第 1 个一级分支在右）。
   * 权重用整棵原始子树的叶子数（不随折叠变），所以折叠 / 展开只在自己那侧重排，不会换边。
   * 必须在建节点 DOM 之前调用：左侧节点的圆点 / 角标要按 side 放到文字前，宽度才量得准。
   */
  function splitSides(rootW) {
    const rightTop = [];
    const leftTop = [];
    let loadR = 0;
    let loadL = 0;
    for (const k of rootW.kids) {
      const weight = leafCount(k.node);
      if (loadR <= loadL) {
        rightTop.push(k);
        loadR += weight;
      } else {
        leftTop.push(k);
        loadL += weight;
      }
    }
    const markSide = (w, side) => {
      w.side = side;
      for (const k of w.kids) markSide(k, side);
    };
    for (const k of rightTop) markSide(k, 'R');
    for (const k of leftTop) markSide(k, 'L');
    return { rightTop, leftTop };
  }

  /** 纵向 tidy-tree 量高：叶子取自身高，子树 = 子节点块总高（含 ROW_GAP）与自身高的较大值。 */
  function measure(w) {
    if (!w.kids.length) {
      w.subH = w.h;
      return;
    }
    let sum = 0;
    w.kids.forEach((k, i) => {
      measure(k);
      sum += k.subH + (i ? ROW_GAP : 0);
    });
    w.kidsH = sum;
    w.subH = Math.max(w.h, sum);
  }

  /** 把子树块顶边放到 top：叶子居中于自身块，非叶居中于首尾子节点中心之间（只算 y）。 */
  function placeY(w, top) {
    if (!w.kids.length) {
      w.cy = top + w.subH / 2;
    } else {
      let y = top + (w.subH - w.kidsH) / 2;
      for (const k of w.kids) {
        placeY(k, y);
        y += k.subH + ROW_GAP;
      }
      w.cy = (w.kids[0].cy + w.kids[w.kids.length - 1].cy) / 2;
    }
    w.y = w.cy - w.h / 2;
  }

  /** 按当前画布 + 折叠集合重建节点 DOM、布局、连线；保留 scale 与滚动位置。 */
  function buildSheet() {
    const sheet = st.doc.sheets[st.sheetIdx];
    const { ids, total } = assignIds(sheet.root);
    st.ids = ids;
    st.total = total;

    const prevScroll = { x: scroll.scrollLeft, y: scroll.scrollTop };
    svg.replaceChildren();
    nodesLayer.replaceChildren();
    selEl = null;

    // 1) 可见节点树（先序）：折叠节点的子树直接跳过
    const visible = [];
    function collect(node, depth, parent) {
      const w = { node, id: ids.get(node), depth, parent, kids: [], side: 'R' };
      visible.push(w);
      const kids = Array.isArray(node.children) ? node.children : [];
      if (st.collapsed.has(w.id)) return w;
      for (const c of kids) w.kids.push(collect(c, depth + 1, w));
      return w;
    }
    const rootW = collect(sheet.root, 0, null);
    // 工具条右端：全图节点数 + 文件体积。有折叠时写成「可见 / 全图」，分母始终是全图节点数
    const shown = visible.length;
    metaEl.textContent = `全图 ${shown < total ? `${shown} / ${total}` : total} 个节点${sizeSuffix}`;
    if (shown < total) metaEl.title = `当前显示 ${shown} 个，全图共 ${total} 个节点`;
    else metaEl.removeAttribute('title');
    // 左右平衡：先给每个节点定 side（R / L），左侧节点建 DOM 时才能把标记放在文字前
    const sides = st.layoutMode === LAYOUT_BALANCED ? splitSides(rootW) : null;

    // 2) 建 DOM，再一次性量尺寸（offsetWidth 不受 canvas 的 scale 变换影响）
    for (const w of visible) {
      w.el = makeNodeEl(w);
      nodesLayer.appendChild(w.el);
    }
    for (const w of visible) {
      w.w = w.el.offsetWidth;
      w.h = w.el.offsetHeight;
    }

    // 3) 纵向先量高（两种布局共用）
    measure(rootW);

    let W = 0;
    let H = 0;
    if (st.layoutMode !== LAYOUT_BALANCED) {
      // ── 向右逻辑图：按层分列（列宽取该层最宽节点），全部自左向右展开 ──
      const colW = [];
      let maxDepth = 0;
      for (const w of visible) {
        colW[w.depth] = Math.max(colW[w.depth] || 0, w.w);
        maxDepth = Math.max(maxDepth, w.depth);
      }
      const colX = [0];
      for (let d = 1; d <= maxDepth; d++) colX[d] = colX[d - 1] + (colW[d - 1] || 0) + COL_GAP;
      placeY(rootW, PAD);
      for (const w of visible) {
        w.x = PAD + colX[w.depth];
        w.el.style.left = `${w.x}px`;
        w.el.style.top = `${w.y}px`;
      }
      let maxX = 0;
      for (const w of visible) maxX = Math.max(maxX, w.x + w.w);
      W = Math.ceil(maxX + PAD);
      H = Math.ceil(rootW.subH + PAD * 2);
    } else {
      // ── 左右平衡：根居中；一级分支与 side 已由 splitSides 在建 DOM 前算好 ──
      const { rightTop, leftTop } = sides;

      // 每侧按相对层（一级分支 rel=0）取该层最宽节点，再算列位置：
      // 右侧节点在列内左对齐、列起点自左向右累加；左侧节点在列内右对齐、列起点自右向左展开。
      const colsOf = (side) => {
        const widths = [];
        for (const w of visible) {
          if (w.side !== side || w === rootW) continue;
          const rel = w.depth - 1;
          widths[rel] = Math.max(widths[rel] || 0, w.w);
        }
        return widths;
      };
      const widthsR = colsOf('R');
      const widthsL = colsOf('L');
      const colR = [];
      for (let i = 0; i < widthsR.length; i++) {
        colR[i] = i ? colR[i - 1] + (widthsR[i - 1] || 0) + COL_GAP : 0;
      }
      const WR = widthsR.length ? colR[widthsR.length - 1] + widthsR[widthsR.length - 1] : 0;
      const colL = [];
      let accL = 0;
      for (let i = widthsL.length - 1; i >= 0; i--) {
        colL[i] = accL;
        accL += (widthsL[i] || 0) + COL_GAP;
      }
      const WL = widthsL.length ? accL - COL_GAP : 0;

      // 横向：左侧区域占 PAD 起，根居中于左右之间（空的一侧不留间距）
      const rootX = PAD + (WL ? WL + COL_GAP : 0);
      const xOffR = rootX + rootW.w + (WR ? COL_GAP : 0);

      // 纵向：左右各自整块居中于内容高度，根居中于内容高度
      const sideH = (list) => list.reduce((s, k, i) => s + k.subH + (i ? ROW_GAP : 0), 0);
      const hR = sideH(rightTop);
      const hL = sideH(leftTop);
      const contentH = Math.max(rootW.h, hR, hL);
      rootW.x = rootX;
      rootW.y = PAD + (contentH - rootW.h) / 2;
      const placeSide = (list, sideHeight) => {
        let y = PAD + (contentH - sideHeight) / 2;
        for (const k of list) {
          placeY(k, y);
          y += k.subH + ROW_GAP;
        }
      };
      placeSide(rightTop, hR);
      placeSide(leftTop, hL);

      for (const w of visible) {
        if (w !== rootW) {
          const rel = w.depth - 1;
          w.x = w.side === 'L'
            ? PAD + colL[rel] + ((widthsL[rel] || 0) - w.w)
            : xOffR + colR[rel];
        }
        w.el.classList.toggle('is-left', w.side === 'L');
        w.el.style.left = `${w.x}px`;
        w.el.style.top = `${w.y}px`;
      }
      let maxX = 0;
      for (const w of visible) maxX = Math.max(maxX, w.x + w.w);
      W = Math.ceil(maxX + PAD);
      H = Math.ceil(contentH + PAD * 2);
    }

    // 4) 连线：右侧（含向右逻辑图）父右中 → 子左中；平衡图左侧镜像（父左中 → 子右中）
    const NS = 'http://www.w3.org/2000/svg';
    for (const w of visible) {
      for (const k of w.kids) {
        const y1 = w.y + w.h / 2;
        const y2 = k.y + k.h / 2;
        let d;
        if (k.side === 'L') {
          const x1 = w.x;
          const x2 = k.x + k.w;
          const dx = Math.max(18, (x1 - x2) * 0.5);
          d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 - dx).toFixed(1)} ${y1.toFixed(1)}, ` +
              `${(x2 + dx).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
        } else {
          const x1 = w.x + w.w;
          const x2 = k.x;
          const dx = Math.max(18, (x2 - x1) * 0.5);
          d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + dx).toFixed(1)} ${y1.toFixed(1)}, ` +
              `${(x2 - dx).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
        }
        const p = document.createElementNS(NS, 'path');
        p.setAttribute('class', 'mm-link');
        p.setAttribute('d', d);
        svg.appendChild(p);
      }
    }
    svg.setAttribute('width', String(W));
    svg.setAttribute('height', String(H));
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    canvas.style.width = `${W}px`;
    canvas.style.height = `${H}px`;
    st.layout = { w: W, h: H };
    st.nodes = visible;
    byId = new Map(visible.map((w) => [w.id, w]));
    resizeCanvas();
    // 折叠 / 展开 / 换布局后布局尺寸会变，但用户刚才看的位置应该尽量不动：
    // 直接恢复原 scrollLeft/Top（浏览器会按新内容范围自行夹紧）
    scroll.scrollLeft = prevScroll.x;
    scroll.scrollTop = prevScroll.y;
  }

  /* ── 选中与备注 ───────────────────────────────────────── */

  function hideNote() {
    noteEl.hidden = true;
  }

  function clearSelection() {
    st.selected = null;
    if (selEl) {
      selEl.classList.remove('is-sel');
      selEl = null;
    }
    hideNote();
  }

  function selectNode(w) {
    if (!w) return;
    if (st.selected === w.id) {
      clearSelection();
      return;
    }
    if (selEl) selEl.classList.remove('is-sel');
    st.selected = w.id;
    selEl = w.el;
    selEl.classList.add('is-sel');
    if (w.node.note) {
      noteTitle.textContent = w.node.title || '';
      noteBody.textContent = w.node.note;
      noteEl.hidden = false;
    } else {
      hideNote();
    }
  }

  /* ── 事件绑定 ─────────────────────────────────────────── */

  on(bar, 'click', (e) => {
    const b = e.target.closest('[data-mm]');
    if (!b) return;
    const act = b.dataset.mm;
    if (act === 'out') zoomBy(1 / SCALE_STEP);
    else if (act === 'in') zoomBy(SCALE_STEP);
    else if (act === 'fit') fitNow(true);
    else if (act === 'actual') applyUserScale(1);
    else if (act === 'layout-right') setLayoutMode(LAYOUT_RIGHT);
    else if (act === 'layout-balanced') setLayoutMode(LAYOUT_BALANCED);
  });

  on(pctEl, 'keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      pctEl.blur();   // 统一走 blur 提交，避免 Enter 与随后 blur 重复应用两次
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      pctCancel = true;
      pctEl.blur();
    }
  });
  on(pctEl, 'blur', () => {
    if (!pctCancel && st.ready) {
      const v = parseFloat(String(pctEl.value).replace(/[^0-9.]/g, ''));
      if (Number.isFinite(v) && v > 0) applyUserScale(v / 100);
    }
    pctCancel = false;
    showPct(true);
  });

  on(sheetEl, 'change', () => {
    if (!st.doc) return;
    const idx = Number(sheetEl.value);
    if (!Number.isInteger(idx) || idx < 0 || idx >= st.doc.sheets.length || idx === st.sheetIdx) return;
    st.sheetIdx = idx;
    st.sheetKey = sheetKeyOf(st.doc.sheets[idx], idx);
    st.collapsed.clear();
    clearSelection();
    st.fit = true;
    buildSheet();
    if (st.fit) {
      st.scale = fitScale();
      resizeCanvas();
      scroll.scrollLeft = 0;
      scroll.scrollTop = 0;
    }
    emitView();
  });

  on(nodesLayer, 'click', (e) => {
    const tg = e.target.closest('[data-toggle]');
    if (tg) {
      e.stopPropagation();
      const id = tg.dataset.toggle;
      if (st.collapsed.has(id)) st.collapsed.delete(id);
      else st.collapsed.add(id);
      clearSelection();
      buildSheet();
      return;
    }
    const el = e.target.closest('.mm-node');
    if (!el) return;
    selectNode(byId.get(el.dataset.id));
  });

  on(noteClose, 'click', (e) => {
    e.stopPropagation();
    clearSelection();
  });

  on(scroll, 'click', (e) => {
    if (st.suppressClick) {
      st.suppressClick = false;
      return;
    }
    if (e.target.closest('.mm-node')) return;
    clearSelection();
  });

  // 背景拖拽平移（节点文字保持可选中：从节点上起拖不会触发平移）
  on(stage, 'pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest('.mm-node, .mm-note, .mm-status, button, input, select')) return;
    pan = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      sl: scroll.scrollLeft,
      st: scroll.scrollTop,
      moved: false,
    };
    try { stage.setPointerCapture(e.pointerId); } catch { /* 指针已释放 */ }
    scroll.classList.add('is-panning');
  });
  on(stage, 'pointermove', (e) => {
    if (!pan || e.pointerId !== pan.id) return;
    const dx = e.clientX - pan.x;
    const dy = e.clientY - pan.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) pan.moved = true;
    scroll.scrollLeft = pan.sl - dx;
    scroll.scrollTop = pan.st - dy;
  });
  const endPan = (e) => {
    if (!pan || (e && e.pointerId !== pan.id)) return;
    const moved = pan.moved;
    pan = null;
    scroll.classList.remove('is-panning');
    try { stage.releasePointerCapture(e.pointerId); } catch { /* 已释放 */ }
    if (moved) {
      st.suppressClick = true;
      setTimeout(() => { st.suppressClick = false; }, 0);
    }
  };
  on(stage, 'pointerup', endPan);
  on(stage, 'pointercancel', endPan);

  // Ctrl + 滚轮：以鼠标位置为锚点缩放（普通滚轮仍走滚动）
  on(scroll, 'wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    if (!st.ready) return;
    e.preventDefault();
    const rect = scroll.getBoundingClientRect();
    applyUserScale(st.scale * (e.deltaY < 0 ? 1.1 : 1 / 1.1), {
      px: e.clientX - rect.left,
      py: e.clientY - rect.top,
    });
  }, { passive: false });

  /* ── 加载 ─────────────────────────────────────────────── */

  function observeStage() {
    if (typeof ResizeObserver === 'undefined') return;
    ro = new ResizeObserver(() => {
      if (st.dead || !st.ready) return;
      if (st.fit) refitKeepCenter();
      else resizeCanvas();
    });
    ro.observe(stage);
  }

  async function load() {
    const key = docKey(path, stat);
    try {
      let doc;
      if (cached.key === key && cached.doc) {
        doc = cached.doc;
      } else {
        doc = await readMindmap(path);
        if (st.dead) return;
        cached = { key, doc };
      }
      if (st.dead) return;
      const sheets = doc && Array.isArray(doc.sheets)
        ? doc.sheets.filter((s) => s && s.root)
        : [];
      if (!sheets.length) {
        const e = new Error('脑图里没有可显示的画布');
        e.kind = 'mind_no_content';
        throw e;
      }
      doc = { sheets };
      st.doc = doc;

      // 恢复画布与缩放（非法值退回默认：第 1 个画布 + 适应窗口）
      let idx = 0;
      if (opts.view && typeof opts.view.sheet === 'string' && opts.view.sheet) {
        const found = sheets.findIndex((s, i) => sheetKeyOf(s, i) === opts.view.sheet);
        if (found >= 0) idx = found;
      }
      st.sheetIdx = idx;
      st.sheetKey = sheetKeyOf(sheets[idx], idx);
      // 恢复布局（非法值回落默认向右逻辑图）
      st.layoutMode = opts.view && opts.view.layout === LAYOUT_BALANCED ? LAYOUT_BALANCED : LAYOUT_RIGHT;
      if (opts.view && Number.isFinite(Number(opts.view.scale)) && Number(opts.view.scale) > 0) {
        st.scale = clamp(Number(opts.view.scale), MIN_SCALE, MAX_SCALE);
        st.fit = opts.view.fit === true;
      } else {
        st.scale = 1;
        st.fit = true;
      }

      // 画布下拉：多画布才显示
      sheetEl.replaceChildren();
      sheets.forEach((s, i) => {
        const o = document.createElement('option');
        o.value = String(i);
        o.textContent = s.title || `画布 ${i + 1}`;
        sheetEl.appendChild(o);
      });
      sheetEl.value = String(idx);
      const multi = sheets.length > 1;
      sheetEl.hidden = !multi;
      sheetSep.hidden = !multi;

      if (statusTimer) { clearTimeout(statusTimer); statusTimer = 0; }
      statusEl.hidden = true;
      noteEl.hidden = true;
      st.ready = true;
      buildSheet();
      if (st.fit) st.scale = fitScale();
      resizeCanvas();
      scroll.scrollLeft = 0;
      scroll.scrollTop = 0;
      observeStage();
    } catch (e) {
      if (st.dead) return;
      bar.hidden = true;
      scroll.hidden = true;
      noteEl.hidden = true;
      if (statusTimer) { clearTimeout(statusTimer); statusTimer = 0; }
      statusEl.classList.add('is-err');
      statusEl.hidden = false;
      statusEl.textContent = errText(e) || '无法打开脑图';
    }
  }

  function dispose() {
    st.dead = true;
    st.ready = false;
    if (statusTimer) { clearTimeout(statusTimer); statusTimer = 0; }
    if (ro) {
      ro.disconnect();
      ro = null;
    }
    ac.abort();
    st.doc = null;
    st.nodes = [];
    st.layout = null;
    byId = new Map();
    selEl = null;
  }

  return { load, dispose };
}
