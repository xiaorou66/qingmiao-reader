// PDF 查看器：PDF 标签的正文渲染分支。
//
// 与 imageview.js / mediaview.js 同一套路：独立模块 + 独立容器（#pdfview），
// 不进 markdown 管线、不走 readText（二进制读成文本只会得到乱码）。
// 渲染交给 PDF.js（ui/vendor/pdfjs，由 scripts/build-vendor.js 从 pdfjs-dist 的 legacy
// 构建复制而来）：首屏不加载，打开 PDF 时才动态 import；worker 与 cmaps 同源本地，
// 不发起任何网络请求。
//
// 三条设计取舍：
//   · 字节通道：后端 read_pdf 返回 ArrayBuffer（不是 base64）——50MB PDF 转 base64 是
//     67MB 字符串，JS 侧按 2 字节/字符再翻一倍，峰值太浪费内存。
//   · 页面按需渲染：IntersectionObserver 只在视口前后约 1.5 屏渲染，滚远后释放 canvas
//     （不留几十页位图常驻内存）；同时最多渲染 MAX_RENDER 页，快滚不把十几个渲染堆给 worker。
//   · 缩放只改 scale 重排重绘，以「当前页 + 页内比例」为锚点保持阅读位置。

import { readPdf, errText } from './ipc.js';
import { $, icon, toast } from './dom.js';

const MIN_SCALE = 0.3;
const MAX_SCALE = 4;
const SCALE_STEP = 1.2;
/** 同时渲染的页数上限 */
const MAX_RENDER = 2;
/** 滚动静默 / 画布空闲多久后才开始建文字层（低优先级，让路画布） */
const TEXT_IDLE_MS = 120;
/** 容器左右留白合计（px），适配宽度时从容器宽里扣 */
const PAD_X = 64;
/** 加载态延迟出现（ms）：小 PDF 常在 150ms 内读完，立刻挂状态会闪一下文字；超过才露转圈 + 文案。 */
export const PDF_LOADING_DELAY_MS = 150;
/** 滚过该距离才显示返回顶部按钮（与 backtotop.js 的 SHOW_AT 一致） */
const TOP_SHOW_AT = 80;
/** 页面目录缩略图的目标宽度（px）：220px 侧栏内居中、两边留白 */
const THUMB_W = 150;

// 最近打开的一份 PDF 文档缓存：切标签来回不重复读盘 / 解析。只存一份——
// 多份各 50MB 的解析结果常驻内存不值当；切到另一份时旧的销毁、换新的。
let cached = { key: null, doc: null };
let loadingLib = null;
let cur = null;

/* ── 文字层选区修正（照官方 TextLayerBuilder 的 endOfContent 机制） ─────────────
   问题：拖选时鼠标滑过行间空白，那里没有 span、命中 .pv-text 容器，Chromium 会把选区
   终点解析到容器末尾——选区闪一下并多选后面一大段；等鼠标滑进下一行文字才恢复。
   解法：每层放一个 .endOfContent 挡板；拖选时（.selecting）它撑满整层盖住空白区；
   selectionchange 时若选区终点落在某节点开头（即被空白截断），把挡板移到终点旁并设为
   可选（user-select:text）。浏览器在空白处算出的落点就是挡板——选区停在上一行末尾，
   不再跨到后面。只在有文字层存活时挂全局监听，全部释放后 abort。 */
const selLayers = new Map();   // .pv-text -> .endOfContent
let selAbort = null;           // 全局监听（pointerup / blur / keyup / selectionchange）
let selPrevRange = null;

function selReset(end, layer) {
  // 短路：本来就已归位（未在拖选、挡板无内联宽高）就不做 DOM 归位
  if (!layer.classList.contains('selecting') && !end.style.width) return;
  layer.append(end);
  end.style.width = '';
  end.style.height = '';
  layer.classList.remove('selecting');
}

/** 文字层拖选起点：给层加 .selecting，让挡板（.endOfContent）从层底撑满整层。 */
function selOnDown(e) {
  e.currentTarget.classList.add('selecting');
}

function selOnChange() {
  const selection = document.getSelection();
  if (!selection) return;
  if (selection.rangeCount === 0) {
    selLayers.forEach(selReset);
    return;
  }
  const active = new Set();
  for (let i = 0; i < selection.rangeCount; i++) {
    const range = selection.getRangeAt(i);
    for (const layer of selLayers.keys()) {
      if (!active.has(layer) && range.intersectsNode(layer)) active.add(layer);
    }
  }
  for (const [layer, end] of selLayers) {
    if (active.has(layer)) layer.classList.add('selecting');
    else selReset(end, layer);
  }
  // 选区不在任何 PDF 文字层里（侧栏、别的面板）：不插手
  if (!active.size) {
    selPrevRange = null;
    return;
  }
  const range = selection.getRangeAt(0);
  const modifyStart = selPrevRange && (
    range.compareBoundaryPoints(Range.END_TO_END, selPrevRange) === 0 ||
    range.compareBoundaryPoints(Range.START_TO_END, selPrevRange) === 0
  );
  let anchor = modifyStart ? range.startContainer : range.endContainer;
  if (anchor.nodeType === Node.TEXT_NODE) anchor = anchor.parentNode;
  // 终点落在节点开头（拖选被空白区截断在某个节点前）：回溯到前一个有内容的节点，
  // 把挡板插到它旁边——选区就停在正确的位置，不会顺延到后面的文字。
  if (!modifyStart && range.endOffset === 0) {
    let a = anchor;
    while (a) {
      if (a.previousSibling) {
        a = a.previousSibling;
        if (a.childNodes.length) { anchor = a; break; }
      } else {
        a = a.parentNode;
      }
    }
  }
  const parentLayer = anchor.parentElement && anchor.parentElement.closest('.pv-text');
  const endDiv = parentLayer ? selLayers.get(parentLayer) : null;
  if (endDiv) {
    endDiv.style.width = parentLayer.style.width;
    endDiv.style.height = parentLayer.style.height;
    endDiv.style.userSelect = 'text';
    anchor.parentElement.insertBefore(endDiv, modifyStart ? anchor : anchor.nextSibling);
  }
  selPrevRange = range.cloneRange();
}

function attachSelLayer(layer) {
  if (selLayers.has(layer)) return;
  const end = document.createElement('div');
  end.className = 'endOfContent';
  layer.append(end);
  selLayers.set(layer, end);
  layer.addEventListener('mousedown', selOnDown);
  if (selAbort) return;
  selAbort = new AbortController();
  const { signal } = selAbort;
  let isPointerDown = false;
  document.addEventListener('pointerdown', () => { isPointerDown = true; }, { signal });
  document.addEventListener('pointerup', () => { isPointerDown = false; selLayers.forEach(selReset); }, { signal });
  window.addEventListener('blur', () => { isPointerDown = false; selLayers.forEach(selReset); }, { signal });
  document.addEventListener('keyup', () => { if (!isPointerDown) selLayers.forEach(selReset); }, { signal });
  document.addEventListener('selectionchange', selOnChange, { signal });
  // 文字复制反馈：只在选区确实落在 PDF 文字层且非空时提示，
  // 不拦截原生复制；监听随文字层一起释放（共用 selAbort），无常驻开销。
  document.addEventListener('copy', () => {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return;
    if (!selection.toString().trim()) return;
    const range = selection.getRangeAt(0);
    for (const layer of selLayers.keys()) {
      if (range.intersectsNode(layer)) {
        toast('已复制', 'ok');
        return;
      }
    }
  }, { signal });
}

function detachSelLayer(layer) {
  if (!selLayers.has(layer)) return;
  selLayers.delete(layer);
  if (!selLayers.size && selAbort) {
    selAbort.abort();
    selAbort = null;
    selPrevRange = null;
  }
}

function dropCache() {
  if (cached.doc) {
    try { cached.doc.destroy(); } catch { /* 已销毁 */ }
  }
  cached = { key: null, doc: null };
}

/** 收起查看器并释放所有任务与监听。切到别的标签 / 回到空状态时必须调。 */
export function destroyPdfView() {
  if (cur) {
    cur.dispose();
    cur = null;
  }
  const box = $('#pdfview');
  if (box) {
    box.hidden = true;
    box.replaceChildren();
  }
}

/** 懒加载 PDF.js 库并配置 worker（同源本地文件，不走网络）。失败时允许下次重试。 */
async function loadPdfjs() {
  if (!loadingLib) {
    loadingLib = (async () => {
      const mod = await import('../vendor/pdfjs/pdf.min.mjs');
      mod.GlobalWorkerOptions.workerSrc =
        new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
      return mod;
    })().catch((e) => {
      loadingLib = null;
      throw e;
    });
  }
  return loadingLib;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** 把 PDF.js 抛的异常翻成用户能看懂的一句话。 */
function pdfErr(e) {
  const n = e && e.name;
  if (n === 'PasswordException') return '这份 PDF 受密码保护，暂不支持查看';
  if (n === 'InvalidPDFException') return '不是有效的 PDF 文件，或文件已损坏';
  return '无法打开 PDF：' + errText(e);
}

/**
 * 把一个本地 PDF 渲染进查看器。
 * @param {string} path
 * @param {object} stat { size, mtime }
 * @param {object} [opts] { thumbsOpen, onThumbs(open), view, onView(v) }
 *   thumbsOpen / onThumbs：页面目录展开状态，由调用方按标签记忆；
 *   view / onView：视图状态（缩放模式 / 比例 / 阅读位置），同样按标签记忆（随会话落盘），关闭标签即丢
 * @returns {Promise<boolean>} false 表示渲染途中被后来的渲染顶掉（与 renderImageView 同语义）
 */
export async function renderPdfView(path, stat, opts = {}) {
  destroyPdfView();
  const box = $('#pdfview');
  if (!box) return false;
  const view = createView(box, path, stat, opts);
  cur = view;
  box.hidden = false;
  await view.load();
  return cur === view;
}

function createView(box, path, stat, opts = {}) {
  box.replaceChildren();

  const scroll = document.createElement('div');
  scroll.className = 'pv-scroll';
  const pagesEl = document.createElement('div');
  pagesEl.className = 'pv-pages';
  scroll.appendChild(pagesEl);

  // 加载态：与图片 / 视频共用 .view-loading（转圈 + 文案），不再只有一行静字；
  // 延迟 PDF_LOADING_DELAY_MS 才露出（小文件一帧读完不闪）；错误 / 就绪 / dispose 都清定时器
  const status = document.createElement('div');
  status.className = 'pv-status view-loading';
  status.innerHTML = '<div class="view-spinner"></div><div>正在打开 PDF…</div>';
  status.hidden = true;
  let statusTimer = setTimeout(() => {
    statusTimer = 0;
    if (!st.dead) status.hidden = false;
  }, PDF_LOADING_DELAY_MS);

  const bar = document.createElement('div');
  bar.className = 'iv-bar pv-bar';
  bar.hidden = true;
  bar.innerHTML =
    `<button type="button" data-pv="out" aria-label="缩小" title="缩小">${icon('minus', 'pv-ico')}</button>` +
    '<input class="pv-pct" type="text" inputmode="decimal" aria-label="缩放百分比" ' +
      'title="输入百分比后回车（30–400%）" value="100%" spellcheck="false" autocomplete="off">' +
    `<button type="button" data-pv="in" aria-label="放大" title="放大">${icon('plus', 'pv-ico')}</button>` +
    `<button type="button" data-pv="fit" aria-label="适应窗口" title="适应窗口">${icon('fit-width', 'pv-ico')}</button>` +
    `<button type="button" data-pv="actual" aria-label="实际大小 100%" title="实际大小（100%）">${icon('actual', 'pv-ico')}</button>` +
    '<span class="iv-sep"></span>' +
    `<button type="button" data-pv="first" aria-label="首页" title="首页">${icon('first', 'pv-ico')}</button>` +
    `<button type="button" data-pv="prev" aria-label="上一页" title="上一页">${icon('chevron-l', 'pv-ico')}</button>` +
    '<span class="pv-pos"><input class="pv-pageno" type="text" inputmode="numeric" ' +
      'aria-label="跳到页码" value="1" spellcheck="false" autocomplete="off">' +
      '<span class="pv-total"></span></span>' +
    `<button type="button" data-pv="next" aria-label="下一页" title="下一页">${icon('chevron-r', 'pv-ico')}</button>` +
    `<button type="button" data-pv="last" aria-label="末页" title="末页">${icon('last', 'pv-ico')}</button>` +
    '<span class="iv-sep"></span>' +
    `<button type="button" data-pv="thumbs" aria-label="缩略图导航" title="缩略图导航" aria-pressed="false">${icon('thumbs-nav', 'pv-ico')}</button>`;

  // 回到顶部：复用文档 .back-top 的外观（圆形浮动箭头），绝对定位在 .pdfview 右下角
  const topBtn = document.createElement('button');
  topBtn.type = 'button';
  topBtn.className = 'back-top';
  topBtn.title = '回到文件顶部';
  topBtn.setAttribute('aria-label', '回到文件顶部');
  topBtn.innerHTML = icon('chevron-up');

  box.append(bar, scroll, status, topBtn);

  const pctEl = bar.querySelector('.pv-pct');
  const fitBtn = bar.querySelector('[data-pv="fit"]');
  const actualBtn = bar.querySelector('[data-pv="actual"]');
  const prevBtn = bar.querySelector('[data-pv="prev"]');
  const firstBtn = bar.querySelector('[data-pv="first"]');
  const lastBtn = bar.querySelector('[data-pv="last"]');
  const nextBtn = bar.querySelector('[data-pv="next"]');
  const pagenoEl = bar.querySelector('.pv-pageno');
  const totalEl = bar.querySelector('.pv-total');
  const thumbBtn = bar.querySelector('[data-pv="thumbs"]');
  // 右侧 #outline 面板：markdown 大纲与 PDF 页面目录共用（PDF 下由本模块接管显隐）
  const thumbBox = $('#outline');

  const st = {
    dead: false,
    doc: null,
    numPages: 0,
    /** 第一页在 scale=1 下的尺寸；未渲染页的占位按它估算 */
    base: { w: 0, h: 0 },
    scale: 1,
    fitMode: true,
    pages: [],
    queue: [],
    rendering: 0,
    /** 文字层低优先级队列：只给真正进入视口的页建，并发 1 */
    textQueue: [],
    textBusy: false,
    curPage: 1,
    /** PDF.js 的 TextLayer 类（load 成功时写入；文档缓存命中不经过 getDocument，同样要设） */
    TextLayer: null,
  };
  let ready = false;      // 文档加载完才允许回写视图状态，避免初始化态盖掉标签上存的
  let io = null;
  let ro = null;
  let raf = 0;
  let textTimer = 0;
  let lastScrollAt = 0;
  let hoverPage = null;   // 指针当前悬停的页（悬停预热：画布完成后置顶建它的文字层）

  /* ── 页面目录（缩略图面板） ─────────────────────
     走「工具条目录按钮 → 右侧 #outline」：默认收起，首次点开才建列表。
     缩略图按需渲染：进入侧栏视野才画、滚走释放位图；并发压到 1 页并给正文让路
     （同一份 pdf.js worker，正文首屏渲染优先），滚轮滚主视图时不抢渲染。 */
  const thumbs = {
    open: false,
    built: false,
    list: null,
    items: [],
    queue: [],
    rendering: 0,
    io: null,
    timer: 0,
    active: 0,
  };

  const fitScale = () => {
    const w = Math.max(100, scroll.clientWidth - PAD_X);
    return st.base.w ? clamp(w / st.base.w, MIN_SCALE, MAX_SCALE) : 1;
  };

  /* ── 占位与布局 ─────────────────────────────── */

  function layoutAll() {
    for (const p of st.pages) {
      const b = p.base || st.base;
      p.el.style.width = Math.round(b.w * st.scale) + 'px';
      p.el.style.height = Math.round(b.h * st.scale) + 'px';
    }
  }

  /* ── 渲染队列 ─────────────────────────────── */

  function pump() {
    while (st.rendering < MAX_RENDER && st.queue.length) {
      const p = st.queue.shift();
      if (p.state !== 'queued') continue;
      st.rendering += 1;
      renderPage(p).finally(() => {
        st.rendering -= 1;
        if (st.dead) return;
        pump();
        // 画布队列清空后再轮到文字层（低优先级：翻页 / 首屏先出画）
        if (!st.rendering && !st.queue.length) scheduleTextPump(TEXT_IDLE_MS, false);
      });
    }
  }

  function requestRender(p) {
    if (p.state === 'queued' || p.state === 'rendering') return;
    if (p.state === 'done' && Math.abs(p.scale - st.scale) < 1e-4) return;
    p.state = 'queued';
    st.queue.push(p);
    pump();
  }

  async function renderPage(p) {
    p.state = 'rendering';
    p.token += 1;
    const tk = p.token;
    try {
      const page = await st.doc.getPage(p.index + 1);
      if (st.dead || p.token !== tk) { p.state = 'idle'; return; }
      const baseVp = page.getViewport({ scale: 1 });
      p.base = { w: baseVp.width, h: baseVp.height };
      const viewport = page.getViewport({ scale: st.scale });

      // 设备像素比上限 2；再给超大页（放大很多）压一次，避免 canvas 超过浏览器尺寸上限
      let dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (viewport.width * dpr > 6000) dpr = Math.max(1, 6000 / viewport.width);

      const canvas = document.createElement('canvas');
      canvas.className = 'pv-canvas';
      const cw = Math.max(1, Math.floor(viewport.width));
      const ch = Math.max(1, Math.floor(viewport.height));
      canvas.width = Math.floor(cw * dpr);
      canvas.height = Math.floor(ch * dpr);
      canvas.style.width = cw + 'px';
      canvas.style.height = ch + 'px';

      const ctx = canvas.getContext('2d', { alpha: false });
      const task = page.render({
        canvasContext: ctx,
        viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
      });
      p.task = task;
      await task.promise;
      p.task = null;
      if (st.dead || p.token !== tk) { p.state = 'idle'; return; }

      // 每页真实尺寸可能不同：渲染后按真实尺寸修正占位（images / 横向页）
      p.el.style.width = cw + 'px';
      p.el.style.height = ch + 'px';
      p.el.classList.remove('is-err');

      p.el.replaceChildren(canvas);
      p.canvas = canvas;
      p.scale = st.scale;
      p.page = page;
      p.viewport = viewport;
      p.state = 'done';
      // 文字层不在这里同步建：交给低优先级队列（见 startText / textPump），画布先出、
      // 只给真正进入视口的页建；指针正悬停在本页的置顶优先
      if (hoverPage === p) preheatText(p);
      else if (pageInView(p, 0)) queueText(p);
    } catch (e) {
      p.task = null;
      if (e && e.name === 'RenderingCancelledException') { p.state = 'idle'; return; }
      if (st.dead || p.token !== tk) { p.state = 'idle'; return; }
      p.state = 'idle';
      p.el.classList.add('is-err');
    }
  }

  /* ── 文字层队列（低优先级，画布与滚动优先） ─────────────
     文字层只给真正进入视口的页建（不管 1.5 屏预渲染范围内的页），避免 30% 缩放下
     一屏 8–10 页全建；并发 1，画布队列有活时让路；滚动静默约 TEXT_IDLE_MS 后再补。
     指针移入某页（pointerover）时该页置顶并立刻排队（悬停预热）。 */

  function scheduleTextPump(delay, reset) {
    if (st.dead) return;
    if (textTimer) {
      if (!reset) return;
      clearTimeout(textTimer);
    }
    textTimer = setTimeout(() => {
      textTimer = 0;
      textPump();
    }, delay);
  }

  function queueText(p) {
    if (st.dead || !st.TextLayer || p.textEl || p.textQueued) return;
    if (p.state !== 'done') return;
    p.textQueued = true;
    st.textQueue.push(p);
    scheduleTextPump(TEXT_IDLE_MS, false);
  }

  /** 悬停预热：该页提到队首并尽快建（不等滚停的静默，也不新增任何要建的页）。 */
  function preheatText(p) {
    if (st.dead || !st.TextLayer || p.textEl || p.textQueued) return;
    if (p.state !== 'done') return;
    p.textQueued = true;
    st.textQueue.unshift(p);
    scheduleTextPump(0, true);
  }

  /** 把此刻真正处于视口内的已渲染页补进队列（滚停后由 textPump 调用）。 */
  function queueVisibleText() {
    for (const p of st.pages) {
      if (p.state === 'done' && Math.abs(p.scale - st.scale) < 1e-4 && pageInView(p, 0)) queueText(p);
    }
  }

  function textPump() {
    if (st.dead || st.textBusy) return;
    if (st.rendering || st.queue.length) return;          // 画布优先，画布收尾时会再触发
    const quiet = performance.now() - lastScrollAt;
    if (quiet < TEXT_IDLE_MS) {
      scheduleTextPump(TEXT_IDLE_MS - quiet, false);
      return;
    }
    queueVisibleText();
    while (st.textQueue.length) {
      const p = st.textQueue.shift();
      p.textQueued = false;
      if (p.state !== 'done' || p.textEl || !st.TextLayer) continue;
      if (Math.abs(p.scale - st.scale) >= 1e-4 || !pageInView(p, 0)) continue;   // 滚过没停的页不建
      startText(p);
      return;                                             // 并发 1，本页完成后接着来
    }
  }

  /** 真正建一页文字层：叠在 canvas 上，拖选 / 双击选词 / Ctrl+C 走浏览器原生选区。 */
  function startText(p) {
    // 只写 --total-scale-factor（页内 span 的百分比定位与字号都按它换算），dpr 只作用于
    // canvas 像素、不影响文字层坐标。render() 异步填充，画布已先出，不拖翻页；
    // 文字层失败只降级为不可选，不把整页标成错误。
    const tl = document.createElement('div');
    tl.className = 'pv-text';
    tl.style.setProperty('--total-scale-factor', String(p.viewport.scale));
    const textLayer = new st.TextLayer({
      textContentSource: p.page.streamTextContent(),
      container: tl,
      viewport: p.viewport,
    });
    const tk = p.token;
    p.textEl = tl;
    p.textLayer = textLayer;
    p.el.append(tl);                  // canvas 在下，透明文字层叠在上面
    st.textBusy = true;
    textLayer.render().then(() => {
      // render 被取消 / 页已释放：只有仍挂在本页上的文字层才启用选区修正
      if (st.dead || p.token !== tk || p.textLayer !== textLayer) return;
      attachSelLayer(tl);
    }).catch((e) => {
      if (e && e.name === 'AbortException') return;   // 释放 / 缩放 / 切标签取消，预期内
      if (st.dead || p.token !== tk) return;
      // 其余失败：页仍可看，只是不可选（无日志基础设施，静默降级）
    }).finally(() => {
      st.textBusy = false;
      if (!st.dead) scheduleTextPump(0, true);        // 接着下一张文字层
    });
  }

  /** 悬停预热：指针移入某页 → 尽快建该页文字层（只改先后，不多建页）。 */
  function onPageOver(e) {
    const el = e.target && e.target.closest ? e.target.closest('.pv-page') : null;
    const p = el ? st.pages[Number(el.dataset.page) - 1] : null;
    if (!p) { hoverPage = null; return; }
    if (p === hoverPage) return;
    hoverPage = p;
    preheatText(p);
  }

  /** 页滚出视野：取消任务、释放 canvas 位图与文字层（占位高度保留，滚动条不跳）。 */
  function release(p) {
    if (p.state === 'idle' && !p.canvas && !p.task && !p.textLayer && !p.textEl && !p.textQueued) return;
    p.token += 1;
    if (p.textQueued) {
      const ti = st.textQueue.indexOf(p);
      if (ti >= 0) st.textQueue.splice(ti, 1);
      p.textQueued = false;
    }
    if (p.task) {
      try { p.task.cancel(); } catch { /* 已完成 */ }
      p.task = null;
    }
    if (p.textLayer) {
      // 取消文字层流读取（render() 以 AbortException 结束，见 renderPage 的 catch）
      try { p.textLayer.cancel(); } catch { /* 已完成 */ }
      p.textLayer = null;
    }
    if (p.textEl) {
      detachSelLayer(p.textEl);
      p.textEl = null;
    }
    p.page = null;
    p.viewport = null;
    const qi = st.queue.indexOf(p);
    if (qi >= 0) st.queue.splice(qi, 1);
    if (p.canvas) {
      p.canvas.width = 0;
      p.canvas.height = 0;
      p.canvas = null;
    }
    p.el.replaceChildren();
    p.scale = 0;
    p.state = 'idle';
    p.el.classList.remove('is-err');
  }

  function pageInView(p, margin = 1.5) {
    const r = p.el.getBoundingClientRect();
    const sr = scroll.getBoundingClientRect();
    const m = sr.height * margin;
    return r.bottom > sr.top - m && r.top < sr.bottom + m;
  }

  function onIntersect(entries) {
    if (st.dead) return;
    for (const en of entries) {
      const p = st.pages[Number(en.target.dataset.page) - 1];
      if (!p) continue;
      if (en.isIntersecting) requestRender(p);
      else release(p);
    }
  }

  /* ── 缩放 ─────────────────────────────── */

  /** 以「视口顶部附近所在页 + 页内比例」记阅读位置；缩放后按它还原。 */
  function capturePos() {
    const sr = scroll.getBoundingClientRect();
    const top = sr.top;
    let idx = 0;
    let ratio = 0;
    for (const p of st.pages) {
      const r = p.el.getBoundingClientRect();
      if (r.bottom > top) {
        idx = p.index;
        ratio = r.height ? clamp((top - r.top) / r.height, 0, 1) : 0;
        break;
      }
    }
    return { idx, ratio };
  }

  function restorePos(a) {
    if (!st.pages.length) return;
    // 文件可能被替换过（页数变了）：索引与比例都夹回合法范围
    const idx = clamp(Math.round(Number(a.idx) || 0), 0, st.pages.length - 1);
    const ratio = clamp(Number(a.ratio) || 0, 0, 1);
    const p = st.pages[idx];
    if (!p) return;
    const sr = scroll.getBoundingClientRect();
    const r = p.el.getBoundingClientRect();
    scroll.scrollTop += r.top + ratio * r.height - sr.top;
  }

  /** 把当前视图状态回写给调用方记到标签上（缩放模式 / 比例 / 阅读位置）。 */
  function saveView() {
    if (!ready || typeof opts.onView !== 'function') return;
    opts.onView({ fit: st.fitMode, scale: st.scale, pos: capturePos() });
  }

  function refreshVisible() {
    for (const p of st.pages) {
      if (p.state === 'done' && Math.abs(p.scale - st.scale) < 1e-4) continue;
      if (pageInView(p)) requestRender(p);
    }
  }

  function setScale(next, fit) {
    const s = clamp(next, MIN_SCALE, MAX_SCALE);
    if (Math.abs(s - st.scale) < 1e-4 && fit === st.fitMode) return;
    const anchor = capturePos();
    st.scale = s;
    st.fitMode = fit;
    st.queue.length = 0;
    for (const p of st.pages) release(p);
    layoutAll();
    restorePos(anchor);
    syncBar();
    refreshVisible();
    saveView();
  }

  /* ── 页面目录：缩略图 ─────────────────────── */

  function buildThumbs() {
    if (thumbs.built || !thumbBox) return;
    thumbs.built = true;
    const list = document.createElement('div');
    list.className = 'pv-thumbs';
    const ratio = st.base.w ? st.base.h / st.base.w : Math.SQRT2;
    const h = Math.max(1, Math.round(THUMB_W * ratio));
    const frag = document.createDocumentFragment();
    for (let i = 0; i < st.numPages; i++) {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'pv-thumb';
      el.dataset.page = String(i + 1);
      el.title = `第 ${i + 1} 页`;
      const boxEl = document.createElement('span');
      boxEl.className = 'pv-thumb-box';
      boxEl.style.width = THUMB_W + 'px';
      boxEl.style.height = h + 'px';
      const no = document.createElement('span');
      no.className = 'pv-thumb-no';
      no.textContent = String(i + 1);
      el.append(boxEl, no);
      thumbs.items.push({ el, box: boxEl, index: i, canvas: null, task: null, state: 'idle', token: 0 });
      frag.appendChild(el);
    }
    list.appendChild(frag);
    list.addEventListener('click', onThumbClick);
    thumbBox.replaceChildren(list);
    // 侧栏顶部边线只在装 PDF 目录缩略图时出现（样式见 #outline.is-pdf-thumbs）
    thumbBox.classList.add('is-pdf-thumbs');
    thumbs.list = list;
  }

  function onThumbClick(e) {
    const b = e.target.closest('.pv-thumb');
    if (!b) return;
    const n = Number(b.dataset.page);
    if (Number.isFinite(n)) gotoPage(n);
  }

  function requestThumb(t) {
    if (t.state === 'queued' || t.state === 'rendering' || t.state === 'done') return;
    t.state = 'queued';
    thumbs.queue.push(t);
    thumbPump();
  }

  function onThumbIntersect(entries) {
    if (st.dead) return;
    for (const en of entries) {
      const t = thumbs.items[Number(en.target.dataset.page) - 1];
      if (!t) continue;
      if (en.isIntersecting) requestThumb(t);
      else releaseThumb(t);
    }
  }

  function thumbPump() {
    if (st.dead || !thumbs.open || !thumbs.queue.length) return;
    // 正文正在渲染：缩略图让路，稍后重试（队列保留，不丢）
    if (st.rendering > 0) {
      if (!thumbs.timer) {
        thumbs.timer = setTimeout(() => {
          thumbs.timer = 0;
          thumbPump();
        }, 90);
      }
      return;
    }
    if (thumbs.rendering >= 1) return;
    const t = thumbs.queue.shift();
    if (t.state !== 'queued') { thumbPump(); return; }
    thumbs.rendering += 1;
    renderThumb(t).finally(() => {
      thumbs.rendering -= 1;
      if (!st.dead) thumbPump();
    });
  }

  async function renderThumb(t) {
    t.state = 'rendering';
    t.token += 1;
    const tk = t.token;
    try {
      const page = await st.doc.getPage(t.index + 1);
      if (st.dead || t.token !== tk) { t.state = 'idle'; return; }
      const view = page.getViewport({ scale: 1 });
      const w = THUMB_W;
      const h = Math.max(1, Math.round((w * view.height) / view.width));
      // 各页尺寸可能不同（横向页 / 插图页）：按该页真实比例修正占位
      t.box.style.width = w + 'px';
      t.box.style.height = h + 'px';
      const vp = page.getViewport({ scale: w / view.width });
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(vp.width * dpr));
      canvas.height = Math.max(1, Math.floor(vp.height * dpr));
      const ctx = canvas.getContext('2d', { alpha: false });
      const task = page.render({
        canvasContext: ctx,
        viewport: vp,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
      });
      t.task = task;
      await task.promise;
      t.task = null;
      if (st.dead || t.token !== tk) { t.state = 'idle'; return; }
      t.box.replaceChildren(canvas);
      t.canvas = canvas;
      t.state = 'done';
    } catch (e) {
      t.task = null;
      if (e && e.name === 'RenderingCancelledException') { t.state = 'idle'; return; }
      if (st.dead || t.token !== tk) { t.state = 'idle'; return; }
      t.state = 'idle';
    }
  }

  /** 缩略图滚出侧栏视野：取消任务、释放位图（占位保留，滚动条不跳）。 */
  function releaseThumb(t) {
    if (t.state === 'idle' && !t.canvas && !t.task) return;
    t.token += 1;
    if (t.task) {
      try { t.task.cancel(); } catch { /* 已完成 */ }
      t.task = null;
    }
    const qi = thumbs.queue.indexOf(t);
    if (qi >= 0) thumbs.queue.splice(qi, 1);
    if (t.canvas) {
      t.canvas.width = 0;
      t.canvas.height = 0;
      t.canvas = null;
    }
    t.box.replaceChildren();
    t.state = 'idle';
  }

  /** 侧栏重新展开/首次展开时挂观察器：IntersectionObserver 会给每条已观察元素派发初始回调。 */
  function startThumbIo() {
    if (!thumbBox) return;
    if (!thumbs.io) {
      thumbs.io = new IntersectionObserver(onThumbIntersect, { root: thumbBox, rootMargin: '200px 0px' });
    }
    for (const t of thumbs.items) thumbs.io.observe(t.el);
  }

  /** 高亮当前页缩略图；scrollTo=true 时把它滚进侧栏视野（只滚侧栏自身，不动正文）。 */
  function syncThumbActive(scrollTo) {
    if (!thumbs.open || !thumbs.items.length) return;
    const cur = st.curPage;
    if (thumbs.active !== cur) {
      thumbs.active = cur;
      for (const t of thumbs.items) {
        t.el.classList.toggle('is-active', t.index + 1 === cur);
      }
    }
    if (scrollTo) {
      const it = thumbs.items[cur - 1];
      if (!it || !thumbBox) return;
      const r = it.el.getBoundingClientRect();
      const br = thumbBox.getBoundingClientRect();
      if (r.top < br.top + 6) thumbBox.scrollTop += r.top - br.top - 6;
      else if (r.bottom > br.bottom - 6) thumbBox.scrollTop += r.bottom - br.bottom + 6;
    }
  }

  function setThumbs(open) {
    if (!thumbBox || !st.doc || open === thumbs.open) return;
    thumbs.open = open;
    if (typeof opts.onThumbs === 'function') opts.onThumbs(open);   // 记到标签上，切回来时恢复
    if (open) {
      buildThumbs();
      thumbBox.hidden = false;
      thumbs.active = 0;
      syncThumbActive(true);
      startThumbIo();
      thumbPump();
    } else {
      thumbBox.hidden = true;
      if (thumbs.timer) { clearTimeout(thumbs.timer); thumbs.timer = 0; }
      if (thumbs.io) { thumbs.io.disconnect(); thumbs.io = null; }
      for (const t of thumbs.items) releaseThumb(t);
      thumbs.queue.length = 0;
      thumbs.active = 0;
    }
    syncBar();
  }

  /* ── 工具条与页码 ─────────────────────────────── */

  function syncBar() {
    // 正在输入时都不覆盖：百分比只在失焦 / 提交后回显，页码只在非输入态跟随滚动
    if (document.activeElement !== pctEl) pctEl.value = fmtPct(st.scale);
    fitBtn.classList.toggle('is-on', st.fitMode);
    actualBtn.classList.toggle('is-on', !st.fitMode && Math.abs(st.scale - 1) < 1e-4);
    thumbBtn.classList.toggle('is-on', thumbs.open);
    thumbBtn.setAttribute('aria-pressed', String(thumbs.open));
    totalEl.textContent = ` / ${st.numPages}`;
    prevBtn.disabled = st.curPage <= 1;
    firstBtn.disabled = st.curPage <= 1;
    lastBtn.disabled = st.curPage >= st.numPages;
    nextBtn.disabled = st.curPage >= st.numPages;
    if (document.activeElement !== pagenoEl) pagenoEl.value = String(st.curPage);
  }

  function fmtPct(s) {
    return Math.round(s * 100) + '%';
  }

  /**
   * 应用百分比输入框里的值：`100`、`100%`、` 150 %` 都认；解析失败不动。
   * 30%–400% 之外不止夹紧，还弹 toast 说明范围（与图片查看器同口径）——否则用户敲了
   * 500 只看到自己跳回 400，不知道是上限而不是没生效。四舍五入到整数百分比后再设——
   * 显示值就是用户输的那个数。
   */
  function commitPct() {
    const n = parseFloat(pctEl.value.trim().replace(/%$/, ''));
    if (!Number.isFinite(n)) return;
    const lo = Math.round(MIN_SCALE * 100);
    const hi = Math.round(MAX_SCALE * 100);
    let pct = Math.round(n);
    if (n < lo || n > hi) {
      pct = clamp(pct, lo, hi);
      toast(`缩放比例范围为 ${lo}%–${hi}%，已调整为 ${pct}%`, 'warn', 2500);
    }
    // 未改动（只聚焦后失焦 / Esc 还原 / 输入的就是当前四舍五入值）：不动比例，也不退出「适应宽度」
    if (pct === Math.round(st.scale * 100)) return;
    setScale(pct / 100, false);
  }

  function onPctKey(e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      pctEl.blur();            // 失焦即提交（见 onPctBlur）
    } else if (e.key === 'Escape') {
      pctEl.value = fmtPct(st.scale);
      pctEl.blur();
    }
  }

  function onPctFocus() {
    pctEl.select();
  }

  function onPctBlur() {
    commitPct();
    pctEl.value = fmtPct(st.scale);   // 非法输入 / 越界夹紧后回显真实比例
  }

  function gotoPage(n) {
    const i = clamp(Math.round(n), 1, st.numPages) - 1;
    const p = st.pages[i];
    if (!p) return;
    const sr = scroll.getBoundingClientRect();
    const r = p.el.getBoundingClientRect();
    scroll.scrollTop += r.top - sr.top;
    st.curPage = i + 1;
    syncBar();
    syncThumbActive(true);
  }

  function updateCurPage() {
    const sr = scroll.getBoundingClientRect();
    const mid = sr.top + sr.height * 0.35;
    let cur = st.curPage;
    for (const p of st.pages) {
      const r = p.el.getBoundingClientRect();
      cur = p.index + 1;
      if (r.bottom >= mid) break;
    }
    if (cur !== st.curPage) {
      st.curPage = cur;
      syncBar();
      syncThumbActive(true);
    }
  }

  function onScroll() {
    // 滚动期间文字层不开始建；停下约 TEXT_IDLE_MS 后再补视口内的页
    lastScrollAt = performance.now();
    scheduleTextPump(TEXT_IDLE_MS, true);
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      if (st.dead) return;
      updateCurPage();
      topBtn.classList.toggle('is-visible', scroll.scrollTop > TOP_SHOW_AT);
      saveView();
    });
  }

  function onTopClick() {
    scroll.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function onBarClick(e) {
    const b = e.target.closest('[data-pv]');
    if (!b) return;
    const act = b.dataset.pv;
    if (act === 'in') setScale(st.scale * SCALE_STEP, false);
    else if (act === 'out') setScale(st.scale / SCALE_STEP, false);
    else if (act === 'fit') setScale(fitScale(), true);
    else if (act === 'actual') setScale(1, false);
    else if (act === 'first') gotoPage(1);
    else if (act === 'prev') gotoPage(st.curPage - 1);
    else if (act === 'last') gotoPage(st.numPages);
    else if (act === 'next') gotoPage(st.curPage + 1);
    else if (act === 'thumbs') setThumbs(!thumbs.open);
  }

  function onPageInput(e) {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const n = parseInt(pagenoEl.value, 10);
    if (Number.isFinite(n)) gotoPage(n);
    pagenoEl.blur();
    syncBar();
  }

  function onPageFocus() {
    pagenoEl.select();
  }

  /* ── 错误态 ─────────────────────────────── */

  function showErr(msg) {
    if (statusTimer) { clearTimeout(statusTimer); statusTimer = 0; }
    scroll.hidden = true;
    bar.hidden = true;
    status.hidden = false;
    status.textContent = msg;
    status.classList.add('is-err');
  }

  /* ── 加载 ─────────────────────────────── */

  async function load() {
    let bytes;
    try {
      bytes = await readPdf(path);
    } catch (e) {
      if (st.dead) return;
      showErr(errText(e));
      return;
    }
    if (st.dead) return;

    const key = `${path}|${(stat && stat.size) || 0}|${(stat && stat.mtime) || 0}`;
    let doc;
    try {
      const pdfjs = await loadPdfjs();
      if (st.dead) return;
      st.TextLayer = pdfjs.TextLayer;   // 缓存命中时也要用：页渲染时建文字层
      if (cached.key === key && cached.doc) {
        doc = cached.doc;
      } else {
        dropCache();
        const task = pdfjs.getDocument({
          data: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
          cMapUrl: new URL('../vendor/pdfjs/cmaps/', import.meta.url).href,
          cMapPacked: true,
          isEvalSupported: false,   // 无 unsafe-eval 的 CSP：走非 eval 解释器
          useSystemFonts: true,     // 未打包 standard_fonts：缺标准字体时回退系统字体
          verbosity: 0,
        });
        doc = await task.promise;
        if (st.dead) {
          try { doc.destroy(); } catch { /* 忽略 */ }
          return;
        }
        cached = { key, doc };
      }
    } catch (e) {
      if (!st.dead) showErr(pdfErr(e));
      return;
    }
    if (st.dead) return;

    let first;
    try {
      first = await doc.getPage(1);
    } catch (e) {
      if (!st.dead) showErr(pdfErr(e));
      return;
    }
    if (st.dead) return;

    st.doc = doc;
    st.numPages = doc.numPages;
    const v1 = first.getViewport({ scale: 1 });
    st.base = { w: v1.width, h: v1.height };

    const frag = document.createDocumentFragment();
    for (let i = 0; i < st.numPages; i++) {
      const el = document.createElement('div');
      el.className = 'pv-page';
      el.dataset.page = String(i + 1);
      const slot = {
        el, index: i, canvas: null, textLayer: null, textEl: null, task: null,
        page: null, viewport: null, textQueued: false,
        state: 'idle', token: 0, base: null, scale: 0,
      };
      st.pages.push(slot);
      frag.appendChild(el);
    }
    pagesEl.appendChild(frag);

    // 恢复该标签上次的缩放模式与阅读位置（切标签回来 / 应用内刷新都走这里）；首次打开默认适应窗口
    const saved = opts.view && Number.isFinite(opts.view.scale) && opts.view.scale > 0 ? opts.view : null;
    const useFit = !saved || !!saved.fit;
    st.scale = useFit ? fitScale() : clamp(saved.scale, MIN_SCALE, MAX_SCALE);
    st.fitMode = useFit;
    layoutAll();
    if (saved && saved.pos) restorePos(saved.pos);

    io = new IntersectionObserver(onIntersect, { root: scroll, rootMargin: '150% 0px' });
    for (const p of st.pages) io.observe(p.el);

    // 侧栏拖宽 / 窗口缩放：仅在「适应宽度」模式下跟随（手动缩放过的比例不覆盖）
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(() => {
        if (st.dead || !st.fitMode) return;
        setScale(fitScale(), true);
      });
      ro.observe(scroll);
    }

    scroll.addEventListener('scroll', onScroll, { passive: true });
    scroll.addEventListener('pointerover', onPageOver);
    topBtn.addEventListener('click', onTopClick);
    bar.addEventListener('click', onBarClick);
    pagenoEl.addEventListener('keydown', onPageInput);
    pagenoEl.addEventListener('focus', onPageFocus);
    pctEl.addEventListener('keydown', onPctKey);
    pctEl.addEventListener('focus', onPctFocus);
    pctEl.addEventListener('blur', onPctBlur);

    bar.hidden = false;
    if (statusTimer) { clearTimeout(statusTimer); statusTimer = 0; }
    status.remove();
    // 共用侧栏先清空收起：PDF 的页面目录默认收起，点工具条目录按钮才展开
    if (thumbBox) {
      thumbBox.replaceChildren();
      thumbBox.classList.remove('is-pdf-thumbs');
      thumbBox.hidden = true;
    }
    syncBar();
    if (saved && saved.pos) {
      // 恢复位置后页码 / 回到顶部按钮要按恢复后的位置同步（scroll 事件即使派发也晚一帧）
      updateCurPage();
      topBtn.classList.toggle('is-visible', scroll.scrollTop > TOP_SHOW_AT);
    }
    refreshVisible();
    ready = true;   // 此刻起才允许回写视图状态（此前初始化态不该覆盖标签上存的）
    // 切回本标签时恢复页面目录原来的展开状态（新标签 / 首次打开默认收起）
    if (opts.thumbsOpen) setThumbs(true);
  }

  function dispose() {
    if (st.dead) return;
    saveView();   // 离开标签前把缩放 / 位置回写（DOM 还在，capturePos 才能量到位置）
    st.dead = true;
    if (raf) cancelAnimationFrame(raf);
    if (statusTimer) { clearTimeout(statusTimer); statusTimer = 0; }
    if (textTimer) { clearTimeout(textTimer); textTimer = 0; }
    st.textQueue.length = 0;
    st.textBusy = false;
    hoverPage = null;
    if (io) { io.disconnect(); io = null; }
    if (ro) { ro.disconnect(); ro = null; }
    st.queue.length = 0;
    for (const p of st.pages) {
      p.token += 1;
      p.textQueued = false;
      p.page = null;
      p.viewport = null;
      if (p.task) {
        try { p.task.cancel(); } catch { /* 已完成 */ }
        p.task = null;
      }
      if (p.textLayer) {
        try { p.textLayer.cancel(); } catch { /* 已完成 */ }
        p.textLayer = null;
      }
      if (p.textEl) {
        detachSelLayer(p.textEl);
        p.textEl = null;
      }
      if (p.canvas) {
        p.canvas.width = 0;
        p.canvas.height = 0;
        p.canvas = null;
      }
    }
    scroll.removeEventListener('scroll', onScroll);
    scroll.removeEventListener('pointerover', onPageOver);
    topBtn.removeEventListener('click', onTopClick);
    bar.removeEventListener('click', onBarClick);
    pagenoEl.removeEventListener('keydown', onPageInput);
    pagenoEl.removeEventListener('focus', onPageFocus);
    pctEl.removeEventListener('keydown', onPctKey);
    pctEl.removeEventListener('focus', onPctFocus);
    pctEl.removeEventListener('blur', onPctBlur);
    // 页面目录：停队列 / 断观察 / 释放缩略图位图，并把共用的 #outline 清空收起
    thumbs.open = false;
    if (thumbs.timer) { clearTimeout(thumbs.timer); thumbs.timer = 0; }
    if (thumbs.io) { thumbs.io.disconnect(); thumbs.io = null; }
    thumbs.queue.length = 0;
    for (const t of thumbs.items) {
      t.token += 1;
      if (t.task) {
        try { t.task.cancel(); } catch { /* 已完成 */ }
        t.task = null;
      }
      if (t.canvas) {
        t.canvas.width = 0;
        t.canvas.height = 0;
        t.canvas = null;
      }
      t.box.replaceChildren();
    }
    thumbs.items = [];
    thumbs.built = false;
    thumbs.list = null;
    thumbs.active = 0;
    if (thumbBox) {
      thumbBox.replaceChildren();
      thumbBox.classList.remove('is-pdf-thumbs');
      thumbBox.hidden = true;
    }
    // 文档留给缓存；只有不是缓存那份时才销毁（例如缓存已被换走）
    if (st.doc && cached.doc !== st.doc) {
      try { st.doc.destroy(); } catch { /* 已销毁 */ }
    }
  }

  return { load, dispose };
}
