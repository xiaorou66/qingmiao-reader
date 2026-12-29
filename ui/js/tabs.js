// 标签页管理（PRD 4.4 / DEV 7.10）。上限 20 个，超出弹提示，不静默丢弃、不自动替换。

import { state, saveState, hooks, isBuiltin, pushRecent, TAB_LIMIT, clearNetAllowed } from './state.js';
import { readText, fileStat, errText, errKind, scanDir, encodingNote } from './ipc.js';
import { watch, unwatch } from './watch.js';
import { renderInto, renderCodeInto, captureDetails, applyDetails } from './render.js';
import { renderImageView, destroyImageView } from './imageview.js';
import { renderMediaView, destroyMediaView } from './mediaview.js';
import { renderPdfView, destroyPdfView } from './pdfview.js';
import { renderMindView, destroyMindView } from './mindview.js';
import { isImage, isMedia, isPdf, isMind, isCode, isTextTab, imageDirKey, mediaDirKey } from './filetypes.js';
import { updateNetBar } from './netguard.js';
import { renderOutline, clearOutline, applyOutline } from './outline.js';
import { HELP_PAGES, loadHelpDoc } from './help.js';
import { closeSearch, syncSearchBtn } from './search.js';
import { swallow, log } from './log.js';
import {
  recordNow, restoreFor, noteRendered, getRenderedPath, renamePosition,
} from './position.js';
import { showEmpty } from './empty.js';
import { syncWindowTitle, resetWindowTitle } from './wintitle.js';
import {
  $, esc, icon, toast, confirmDialog, showErrBar, hideErrBar, baseName, fmtSize,
  toFwdPath, samePath,
} from './dom.js';

export { TAB_LIMIT };   // 上限值定义在 state.js（加载存档时要校验），这里只再导出
const BIG_FILE = 3 * 1024 * 1024;   // ≥3MB 打开前确认（DEV 8）
const HARD_MAX = 8 * 1024 * 1024;   // >8MB 直接拒绝打开：不是轻瞄的目标场景（AI 输出 / skill 文档）
/** 图片单独的上限，与后端 `MAX_IMAGE` 一致（20MB）。图片不解析 DOM、不建几万节点，
 *  内存成本与文本完全不同，套文本门槛只会让 5MB 的截图也要点一次确认。 */
const IMAGE_MAX = 20 * 1024 * 1024;
/** 音视频单独的上限，与后端 `MAX_MEDIA` 一致（200MB）。 */
const MEDIA_MAX = 200 * 1024 * 1024;
/** PDF 单独的上限，与后端 `MAX_PDF` 一致（50MB）。PDF 走 PDF.js 按需渲染，不套文本 3/8MB 门槛。 */
const PDF_MAX = 50 * 1024 * 1024;
/** 脑图单独的上限，与后端 `MAX_MIND` 一致（20MB）。不走文本 3/8MB 门槛。 */
const MIND_MAX = 20 * 1024 * 1024;
/** 同时打开的媒体标签上限。非活动媒体标签不保留播放器元素（切走即销毁），
 *  所以这**不是性能闸门**，只是防止误操作开一堆标签的兜底；真正占用解码器的只有当前标签。 */
const MEDIA_TAB_MAX = 10;

/** 音视频超出 200MB：只弹提示，不提供「仍要打开」。 */
async function rejectHugeMedia(size) {
  await confirmDialog(
    `该媒体文件约 ${fmtSize(size)}，超出轻瞄的处理范围（200 MB）。`,
    { okText: '知道了', subText: '大文件请用专业播放器打开。' }
  );
  return false;
}

/** PDF 超出 50MB：只弹提示，不提供「仍要打开」。 */
async function rejectHugePdf(size) {
  await confirmDialog(
    `该 PDF 约 ${fmtSize(size)}，超出轻瞄的处理范围（50 MB）。`,
    { okText: '知道了', subText: '大文件请用专业 PDF 阅读器打开。' }
  );
  return false;
}

/** 脑图超出 20MB：只弹提示，不提供「仍要打开」。 */
async function rejectHugeMind(size) {
  await confirmDialog(
    `该脑图约 ${fmtSize(size)}，超出轻瞄的处理范围（20 MB）。`,
    { okText: '知道了', subText: '大文件请用 XMind、FreeMind 等专业脑图软件打开。' }
  );
  return false;
}

/**
 * 本次运行里已经确认过「知道它大、仍然打开」的路径。
 * 手工打开确认后记入，切标签 / 刷新都不再重复问；但它是内存集合，重启即清空——
 * 会话恢复遇到大文档会再问一次：崩溃重启后若无提示地自动渲染同一份大文档，只会原地再崩一遍。
 */
const bigConfirmed = new Set();

/**
 * 大文档的内存成本提示。数字来自真机实测（15.7MB 文档：常驻约 2.5GB、渲染峰值约 4.9GB），
 * 按文件大小外推，只说「约」，不做精确承诺。
 * 文案必须说清「内存 + 界面重载」，不能只说「卡顿」——只说卡顿，用户会以为等一会儿就好。
 * 只覆盖 3–8MB：>8MB 在 rejectHugeFile 里直接拒绝，走不到这里。
 */
function bigDocMessage(size, hasOther) {
  const text = `该文件约 ${fmtSize(size)} —— 文件较大，打开较慢。`;
  let sub = '按实测，这类文件打开后常驻约 1–2 GB 内存、渲染瞬间更高，可能偏慢或界面重载。';
  if (hasOther) sub += ' 且当前已开着另一份大文件，再开一份内存可能会较为卡顿。';
  return { text, sub };
}

/** >8MB：直接拒绝，不提供「仍要打开」；提示改用专业工具。 */
async function rejectHugeFile(size) {
  await confirmDialog(
    `该文件约 ${fmtSize(size)}，超出轻瞄的处理范围（8 MB）。`,
    {
      okText: '知道了',
      subText: '轻瞄是一个轻量阅读器，专注查看 AI 工作流中的 Markdown、PDF、脑图、代码、图片与音视频；大文件请用 VS Code、Typora 等专业工具打开。',
    }
  );
  return false;
}

/** 除 path 之外，标签栏里是否还开着别的 ≥3MB 文档（按已读到的 stat 判断）。 */
function otherBigOpen(path) {
  // 只算文本标签：图片与媒体的 stat.size 同样可能 ≥3MB，但它们不是「另一份大文档」
  return state.session.tabs.some(
    (t) => !isBuiltin(t.path) && isTextTab(t.path) && !samePath(t.path, path) && (t.stat?.size || 0) >= BIG_FILE
  );
}

/** 弹一次大文档确认；确认后记入 bigConfirmed，同一份文档本次运行不再重复问。 */
async function confirmBigFile(path, size) {
  const msg = bigDocMessage(size, otherBigOpen(path));
  const ok = await confirmDialog(msg.text, { okText: '仍然打开', subText: msg.sub });
  if (ok) bigConfirmed.add(path);
  return ok;
}

/**
 * 标签全文缓存预算。20 个标签各开一份大文档时，全文会全部常驻——按单文件 8MB 上限
 * 算就是 1GB 级，而且切走之后永不释放。
 * 超出预算时按「最后看过的时间」淘汰非活跃标签的 text；被淘汰的标签再被激活会重新读盘，
 * 顺带拿到外部修改，行为是对的（不是丢内容）。
 * 体积按 UTF-16 码元 ×2 估算：中文在 V8 里常是 1 个码元但 UTF-8 占 3 字节，
 * 这里要的是量级判断，不是精确字节数。
 */
const TEXT_CACHE_BUDGET = 96 * 1024 * 1024;
let touchSeq = 0;

function textBytes(t) {
  return t.text ? t.text.length * 2 : 0;
}

function trimTextCache() {
  const tabs = state.session.tabs;
  let total = tabs.reduce((n, t) => n + textBytes(t), 0);
  if (total <= TEXT_CACHE_BUDGET) return;
  const victims = tabs
    .filter((t) => t.text && !samePath(t.path, state.session.active) && !isBuiltin(t.path))
    .sort((a, b) => (a.touched || 0) - (b.touched || 0));
  for (const t of victims) {
    if (total <= TEXT_CACHE_BUDGET) break;
    total -= textBytes(t);
    t.text = null;
  }
}

export function findTab(path) {
  return state.session.tabs.find((t) => samePath(t.path, path)) || null;
}

/* ── 图片标签：同目录一个标签 + 同目录翻页 ───────────────────
 *
 * 规则：**每个目录只留一个图片标签**。同目录的图片共用一个标签（翻页时原地换路径），
 * 不同目录各开一个——多目录可以并存，而翻页永远只改本目录那个标签。
 *
 * 为什么不是「一张图一个标签」：翻页时若下一张已在别的标签开着，就会跳标签、
 * 标签栏焦点乱跳；翻页的直觉是「换一张看」，不是「越开越多」。
 * 为什么不是「全局一个图片标签」：那样多目录的图片无法并存。
 */

/**
 * 同目录下的图片序列（按文件名排序，与左树 flatten 的排序口径一致）。
 *
 * 序列取自 `state.entries`，因此**图片不在当前扫描根下时返回空数组**——
 * 拖进来的、文件选择框选的文件都可能如此。这种情况下翻页不可用，箭头置灰，
 * 而不是去猜一个不存在的序列。
 *
 * @returns {{ list: string[], index: number }} index 为 -1 表示当前图不在序列里
 */
export function imageSiblings(path) {
  const key = imageDirKey(path);
  const list = state.entries
    .filter((e) => isImage(e.path) && imageDirKey(e.path) === key)
    .map((e) => e.path)
    .sort((a, b) => baseName(a).localeCompare(baseName(b), 'zh-CN'));
  const index = list.findIndex((p) => samePath(p, path));
  return { list, index };
}

/**
 * 原地把图片标签换到同目录的另一张图。
 *
 * 图片没有文本缓存、没有阅读位置，所以比 adoptRenamedTab 简单得多：
 * 只需换路径与标题、换监听、让左树高亮跟过去。
 *
 * @returns {Promise<boolean | 'rejected'>} true 换路径成功；'rejected' 超 20MB 且提示已弹过（调用方直接收手，不再走新建流程）；false 读不到（调用方退回新建流程）
 */
async function retargetImageTab(tab, nextPath) {
  let stat;
  try {
    stat = await fileStat(nextPath);
  } catch (e) {
    toast('无法读取文件：' + errText(e), 'warn');
    return false;
  }
  if (stat.size > IMAGE_MAX) {
    await confirmDialog(
      `该图片约 ${fmtSize(stat.size)}，超出轻瞄的处理范围（20 MB）。`,
      { okText: '知道了', subText: '大图请用系统看图工具或专业软件打开。' }
    );
    return 'rejected';
  }

  const oldPath = tab.path;
  tab.path = nextPath;
  tab.title = baseName(nextPath);
  tab.stat = { size: stat.size, mtime: stat.mtime };
  tab.missing = false;
  tab.text = null;
  tab.imgView = null;   // 换了张图：上一张的缩放 / 偏移不能带到新图上

  // 监听跟着路径走：图片同样会被人从外部替换 / 删除，翻页后要能自动刷新
  unwatch(oldPath).catch(swallow('watch', '翻页后注销旧监听异常：'));
  watch(nextPath).catch(swallow('watch', '翻页后注册新监听异常：'));

  // 必须走 activateTab：它才会把 session.active 换成新路径并重建查看器。
  // 只改 tab.path 的话 active 仍指着旧图——界面没变，下一次 stepImage 又从旧图算起，
  // 表现为「按翻页没反应」。
  await activateTab(nextPath);
  return true;
}

/* ── 音视频标签：同目录一个标签，不翻页 ────────────────────
 *
 * 规则与图片的目录复用一致（同目录原地换路径、不同目录各开各的），但不做翻页序列——
 * 看视频 / 听音频换下一个没有「下一张」这种自然顺序，翻页无意义。
 * 另外全局最多 MEDIA_TAB_MAX 个媒体标签（见 openTab）。
 */

/**
 * 原地把媒体标签换到同目录的另一份音视频。
 * @returns {Promise<boolean | 'rejected'>} true 换路径成功；'rejected' 超 200MB 且提示已弹过（调用方直接收手，不再走新建流程）；false 读不到（调用方退回新建流程）
 */
async function retargetMediaTab(tab, nextPath) {
  let stat;
  try {
    stat = await fileStat(nextPath);
  } catch (e) {
    toast('无法读取文件：' + errText(e), 'warn');
    return false;
  }
  if (stat.size > MEDIA_MAX) {
    await rejectHugeMedia(stat.size);
    return 'rejected';
  }

  const oldPath = tab.path;
  tab.path = nextPath;
  tab.title = baseName(nextPath);
  tab.stat = { size: stat.size, mtime: stat.mtime };
  tab.missing = false;
  tab.text = null;

  unwatch(oldPath).catch(swallow('watch', '切换媒体后注销旧监听异常：'));
  watch(nextPath).catch(swallow('watch', '切换媒体后注册新监听异常：'));
  await activateTab(nextPath);
  return true;
}

/**
 * 从当前活动图片翻到同目录的上一张 / 下一张。
 *
 * 每次都从 `state.session.active` 现算，不缓存「当前路径」——翻页会重建查看器，
 * 缓存下来的值在跳转后就是错的。
 *
 * @param {number} delta -1 上一张，+1 下一张
 * @returns {Promise<boolean>} false 表示到头或无序列（调用方无需处理，箭头本就置灰）
 */
export async function stepImage(delta) {
  const active = state.session.active;
  if (!active || !isImage(active)) return false;
  const { list, index } = imageSiblings(active);
  if (index < 0) return false;
  const next = list[index + delta];
  if (!next) return false;   // 到头不循环：绕回会让人以为漏看了中间某张
  // 第三参 false：翻页不通知 onFileOpened，避免自动展开用户手动收起的左目录栏
  await openTab(next, state.session.root, false);   // 同目录只有一个图片标签，必然命中复用分支
  return true;
}

/**
 * 跳到同目录图片序列的第 page 张（1 起）——序号输入框用。
 * 范围由调用方先夹紧并提示越界；已在当前张返回 false。
 */
export async function goImage(page) {
  const active = state.session.active;
  if (!active || !isImage(active)) return false;
  const { list, index } = imageSiblings(active);
  if (index < 0) return false;
  const target = Math.round(page) - 1;
  if (target === index) return false;
  const next = list[target];
  if (!next) return false;
  // 同 stepImage：序号跳页也不展开左目录栏
  await openTab(next, state.session.root, false);
  return true;
}

/** 标签重名时用来区分的上一级目录名；取不到就返回空串。 */
function parentLabel(p) {
  const parts = toFwdPath(p).split('/');
  return parts.length >= 2 ? parts[parts.length - 2] : '';
}

export function renderTabs() {
  const bar = $('#tabs');
  if (!bar) return;
  const tabs = state.session.tabs;
  bar.hidden = tabs.length === 0;
  // 同名不同目录的文件（README.md、index.md 很常见）只显示文件名会分不清是哪一份；
  // 重名时补一级父目录名，tooltip 仍给完整路径。
  const dup = new Map();
  for (const t of tabs) dup.set(t.title, (dup.get(t.title) || 0) + 1);
  bar.innerHTML = tabs.map((t) => {
    const cls =
      'tab' +
      (samePath(t.path, state.session.active) ? ' is-active' : '') +
      (t.missing ? ' is-missing' : '');
    const tip = isBuiltin(t.path) ? t.title : t.path;
    const label = dup.get(t.title) > 1
      ? `${t.title} · ${parentLabel(t.path) || '…'}`
      : t.title;
    return (
      `<div class="${cls}" role="tab" data-tab="${esc(t.path)}" title="${esc(tip)}">` +
      `<span class="ttitle">${esc(label)}</span>` +
      `<span class="tclose" data-close="${esc(t.path)}" title="关闭（Ctrl+W）">${icon('close', '')}</span>` +
      `</div>`
    );
  }).join('');
  updateTabScroll();
  revealActiveTab('auto');
  syncSearchBtn();
}

/** 标签溢出时显示两端浮动滚动按钮；无溢出 / 已到端点时隐藏对应按钮。 */
export function updateTabScroll() {
  const bar = $('#tabs');
  if (!bar) return;
  const left = $('#tab-l');
  const right = $('#tab-r');
  if (bar.hidden || bar.scrollWidth <= bar.clientWidth) {
    if (left) left.hidden = true;
    if (right) right.hidden = true;
    return;
  }
  if (left) left.hidden = bar.scrollLeft <= 0;
  if (right) right.hidden = bar.scrollLeft + bar.clientWidth >= bar.scrollWidth - 1;
}

/** 把活动标签滚入可视区。behavior: 'auto' | 'smooth' */
export function revealActiveTab(behavior = 'smooth') {
  const bar = $('#tabs');
  if (!bar || bar.hidden) return;
  const active = bar.querySelector('.tab.is-active');
  if (!active) return;
  // 浮层按钮各占 4+28=32px，留 34px 余量，滚动后避免活动标签刚好被遮住
  const pad = 34;
  // 用视口矩形差 + scrollLeft 换算标签在滚动内容中的坐标，避免受 offsetParent 影响
  const aL = active.getBoundingClientRect().left - bar.getBoundingClientRect().left + bar.scrollLeft;
  const aR = aL + active.getBoundingClientRect().width;
  const vL = bar.scrollLeft + pad;
  const vR = bar.scrollLeft + bar.clientWidth - pad;
  let target = null;
  if (aL < vL) target = aL - pad;
  else if (aR > vR) target = aR - bar.clientWidth + pad;
  if (target === null) return;
  target = Math.max(0, Math.min(target, bar.scrollWidth - bar.clientWidth));
  bar.scrollTo({ left: target, behavior });
  // 程序化滚动后主动同步一次按钮显隐，不单纯依赖 scroll 事件派发时机
  updateTabScroll();
}

/** 点击箭头：滚动一个标签位的宽度（取首个标签宽）。 */
function scrollTabsByOne(dir) {
  const bar = $('#tabs');
  if (!bar) return;
  const first = bar.querySelector('.tab');
  const step = first ? first.offsetWidth : 100;
  bar.scrollBy({ left: dir * step, behavior: 'smooth' });
}

/** 纯文本 / 代码 / 配置视图顶部的文件名标题条（#code-title）：Markdown 调用时传 null 收起。 */
function setCodeTitle(tab) {
  const el = $('#code-title');
  if (!el) return;
  if (!tab) {
    el.hidden = true;
    el.textContent = '';
    el.removeAttribute('title');
    return;
  }
  el.textContent = baseName(tab.path);
  el.title = tab.path;
  el.hidden = false;
}

/** 渲染一份文档并做通用后处理。切标签（showTab）与刷新（refreshActive）共用。
 *
 * 只收「两边逐字相同」的骨架：渲染 → 被顶掉就收手 → 回填折叠块 → 网络计数 → 网络条 → 大纲。
 * 位置处理不在这里：切标签要 noteRendered + restoreFor（还原到上次位置），
 * 刷新要 applyRatio（保持当前比例），两者语义不同，硬合并只会靠 mode 分支变得更难读。
 *
 * @returns {Promise<boolean>} false 表示被后来的一次渲染顶掉，调用方应立即收手
 */
export async function renderDoc(doc, tab, details) {
  // 代码 / 配置 / 纯文本走独立分支：整篇一个代码块，不进 markdown 管线。
  // 两者返回同形（counts / headings / aborted），这里统一接住。
  const code = isCode(tab.path);
  // 只有纯文本 / 代码 / 配置显示顶部文件名标题条；Markdown 不动（它有自己的正文标题）
  setCodeTitle(code ? tab : null);
  // 标题条已自带顶部留白，代码视图正文收紧顶距（避免标题与代码之间隔太大）
  doc.classList.toggle('has-code-title', code);
  const { counts, headings, aborted } = code
    ? renderCodeInto(doc, tab.path, tab.text || '')
    : await renderInto(doc, tab.basePath || tab.path, tab.text || '');
  // 渲染途中被切标签顶掉：新渲染会接管 #doc 与大纲，这里立即收手，
  // 否则旧文档的大纲/滚动位置会盖在新文档上
  if (aborted) return false;
  applyDetails(doc, details);
  if (code) {
    // 代码文件没有标题层级、也没有远程资源：侧栏收起、按钮置灰、网络条清零。
    // 不调 renderOutline([])：那会写出「本文档没有标题」，而侧栏此时是收起的；
    // 且代码文件本来就没有「标题」这个概念。
    clearOutline();
    applyOutline();
    state.netCounts = null;
    state.netDismissed = false;
    updateNetBar();
    return true;
  }
  state.netCounts = counts;
  state.netDismissed = false;
  updateNetBar();
  renderOutline(headings);
  return true;
}

/**
 * 图片标签的渲染分支：把正文区换成查看器。
 *
 * 与文档分支并列而不是塞进 renderDoc：markdown 管线（解析 / 净化 / 分块 / 公式图表 / 大纲 /
 * 网络计数）对图片全部无意义，而图片必须**收起** #doc、换用 #imgview。
 * 两条路径各管各的容器，互不污染。
 *
 * @returns {Promise<boolean>} false 表示被后来的渲染顶掉
 */
export async function renderImageTab(tab) {
  const doc = $('#doc');
  const scroller = $('#scroller');
  const box = $('#imgview');
  const empty = $('#empty');
  const backTop = $('#back-top');
  if (!box) return false;
  // 查看器要占满正文区：整个滚动容器让位（不只是 #doc）——
  // 留着 #scroller 会让查看器被滚动条挤掉一截，宽度也对不上。
  if (scroller) scroller.hidden = true;
  if (backTop) backTop.classList.remove('is-visible');
  destroyMindView();
  if (doc) {
    doc.hidden = true;
    doc.innerHTML = '';
    doc.classList.remove('large-doc');
    delete doc.dataset.ppc;
    delete doc.dataset.ppcKey;
    delete doc.dataset.chars;
  }
  if (empty) empty.hidden = true;
  // 翻页序列每次现算：entries 会随换根 / 重扫变化，缓存下来的序列会指向旧目录
  const { list, index } = imageSiblings(tab.path);
  const ok = await renderImageView(tab.path, tab.stat, {
    index,
    total: list.length,
    onStep: (delta) => { stepImage(delta).catch(swallow('imageview', '翻页异常：')); },
    onGo: (page) => { goImage(page).catch(swallow('imageview', '跳页异常：')); },
    // 缩放 / 平移按标签记着：切走再切回、重启软件都保持原样，关闭标签即丢（saveState 有 400ms 防抖）
    view: tab.imgView || null,
    onView: (v) => { tab.imgView = v; saveState(); },
  });
  if (!ok) return false;
  // 图片没有标题、网络资源、阅读位置：三项都要显式清掉，
  // 否则上一份文档的大纲 / 网络条 / 滚动位置会残留在图片标签上。
  clearOutline();
  const obox = $('#outline');
  if (obox) obox.innerHTML = '';
  // 侧栏收起 + 按钮置灰都交给 applyOutline：它按「活动标签是不是图片」统一判定，
  // 这里不再手动置灰——两处各写一遍必然分叉（改了一处忘了另一处）。
  applyOutline();
  state.netCounts = null;
  state.netDismissed = false;
  updateNetBar();
  box.hidden = false;
  return true;
}

/**
 * 音视频标签的渲染分支：把正文区换成播放器。
 *
 * 与 renderImageTab 同构：收起 #scroller / #doc / #imgview，显示 #mediaview，
 * 清掉大纲与网络计数（媒体没有标题、也没有远程资源统计）。
 *
 * @returns {Promise<boolean>} false 表示被后来的渲染顶掉
 */
export async function renderMediaTab(tab) {
  const doc = $('#doc');
  const scroller = $('#scroller');
  const box = $('#mediaview');
  const empty = $('#empty');
  const backTop = $('#back-top');
  if (!box) return false;
  destroyImageView();
  destroyPdfView();
  destroyMindView();
  const iv = $('#imgview');
  if (iv) iv.hidden = true;
  if (scroller) scroller.hidden = true;
  if (backTop) backTop.classList.remove('is-visible');
  if (doc) {
    doc.hidden = true;
    doc.innerHTML = '';
    doc.classList.remove('large-doc');
    delete doc.dataset.ppc;
    delete doc.dataset.ppcKey;
    delete doc.dataset.chars;
  }
  if (empty) empty.hidden = true;
  const ok = await renderMediaView(tab.path, tab.stat);
  if (!ok) return false;
  clearOutline();
  const obox = $('#outline');
  if (obox) obox.innerHTML = '';
  applyOutline();
  state.netCounts = null;
  state.netDismissed = false;
  updateNetBar();
  box.hidden = false;
  return true;
}

/**
 * PDF 标签的渲染分支：把正文区换成 PDF 查看器。
 *
 * 与 renderImageTab / renderMediaTab 同构：收起 #scroller / #doc / 其它查看器，
 * 显示 #pdfview，清掉大纲与网络计数（PDF 没有远程资源统计）。
 * PDF 的滚动与缩放由查看器自己管，不参与 #scroller 的阅读位置记录。
 *
 * @returns {Promise<boolean>} false 表示被后来的渲染顶掉
 */
export async function renderPdfTab(tab) {
  const doc = $('#doc');
  const scroller = $('#scroller');
  const box = $('#pdfview');
  const empty = $('#empty');
  const backTop = $('#back-top');
  if (!box) return false;
  destroyImageView();
  destroyMediaView();
  destroyMindView();
  const iv = $('#imgview');
  if (iv) iv.hidden = true;
  if (scroller) scroller.hidden = true;
  if (backTop) backTop.classList.remove('is-visible');
  if (doc) {
    doc.hidden = true;
    doc.innerHTML = '';
    doc.classList.remove('large-doc');
    delete doc.dataset.ppc;
    delete doc.dataset.ppcKey;
    delete doc.dataset.chars;
  }
  if (empty) empty.hidden = true;
  // 清掉上一个文档的大纲残留（PDF 页面目录默认收起，由工具条按钮开）。必须放在渲染前：
  // 渲染成功时会按标签记住的状态把页面目录重新展开，之后再清/收起会把它误关掉。
  clearOutline();
  const obox = $('#outline');
  if (obox) obox.hidden = true;
  // 页面目录展开状态与视图状态（缩放 / 位置）都记在标签上：切标签、重启软件都保持原样，
  // 关闭标签即丢弃（随会话存档落盘）
  const ok = await renderPdfView(tab.path, tab.stat, {
    thumbsOpen: !!tab.pdfThumbsOpen,
    onThumbs: (open) => {
      if (!!tab.pdfThumbsOpen === open) return;   // 加载恢复时重复回调，没变化不写盘
      tab.pdfThumbsOpen = open;
      saveState();
    },
    view: tab.pdfView || null,
    onView: (v) => { tab.pdfView = v; saveState(); },
  });
  if (!ok) return false;
  applyOutline();
  state.netCounts = null;
  state.netDismissed = false;
  updateNetBar();
  box.hidden = false;
  return true;
}

/**
 * 脑图标签的渲染分支：把正文区换成脑图查看器。
 *
 * 与 renderPdfTab 同构：收起 #scroller / #doc / 其它查看器，显示 #mindview，
 * 清掉大纲与网络计数（脑图没有远程资源统计）。视图状态（当前画布 + 缩放）记在标签上。
 *
 * @returns {Promise<boolean>} false 表示被后来的渲染顶掉
 */
export async function renderMindTab(tab) {
  const doc = $('#doc');
  const scroller = $('#scroller');
  const box = $('#mindview');
  const empty = $('#empty');
  const backTop = $('#back-top');
  if (!box) return false;
  destroyImageView();
  destroyMediaView();
  destroyPdfView();
  const iv = $('#imgview');
  if (iv) iv.hidden = true;
  if (scroller) scroller.hidden = true;
  if (backTop) backTop.classList.remove('is-visible');
  if (doc) {
    doc.hidden = true;
    doc.innerHTML = '';
    doc.classList.remove('large-doc');
    delete doc.dataset.ppc;
    delete doc.dataset.ppcKey;
    delete doc.dataset.chars;
  }
  if (empty) empty.hidden = true;
  clearOutline();
  const obox = $('#outline');
  if (obox) obox.hidden = true;
  const ok = await renderMindView(tab.path, tab.stat, {
    view: tab.mindView || null,
    onView: (v) => { tab.mindView = v; saveState(); },
  });
  if (!ok) return false;
  applyOutline();
  state.netCounts = null;
  state.netDismissed = false;
  updateNetBar();
  box.hidden = false;
  return true;
}

/** 渲染某个标签的正文并恢复阅读位置。 */
export async function showTab(tab) {
  const doc = $('#doc');
  const empty = $('#empty');
  if (!doc) return;
  tab.touched = ++touchSeq;   // 缓存淘汰按这个时间戳排，活跃标签永不被淘汰

  // 切换标签先清掉上一个标签留下的错误条：缺失文件的标签被关掉后，相邻标签可能是
  // 图片 / 音视频 / PDF（这些分支不走下面的文档分支，原来会漏掉清理），错误条就一直挂着。
  // 本标签若是缺失文件，下面 catch 里会重新 showErrBar。
  hideErrBar();

  // 音视频标签：同样不碰 readText / markdown 渲染，挂原生播放器
  if (isMedia(tab.path)) {
    closeSearch();
    if (!await renderMediaTab(tab)) return;
    // 媒体无阅读位置：不调 noteRendered / restoreFor（归属校验同图片）
    renderTabs();
    return;
  }

  // PDF 标签：整条链路不碰 readText / markdown 渲染，交给 PDF.js 查看器分支
  if (isPdf(tab.path)) {
    closeSearch();
    if (!await renderPdfTab(tab)) return;
    // PDF 无阅读位置（查看器自己管滚动与缩放），不走 noteRendered / restoreFor
    renderTabs();
    return;
  }

  // 脑图标签：同样不碰 readText / markdown 渲染，交给脑图查看器分支
  if (isMind(tab.path)) {
    closeSearch();
    if (!await renderMindTab(tab)) return;
    // 脑图无阅读位置（查看器自己管滚动与缩放），不走 noteRendered / restoreFor
    renderTabs();
    return;
  }

  // 图片标签：整条链路都不碰 readText / markdown 渲染，交给查看器分支
  if (isImage(tab.path)) {
    destroyMediaView();
    destroyPdfView();
    destroyMindView();
    closeSearch();
    // 图片没有折叠块可存；但上一份文档的 DOM 还在，趁它没被清掉先存好
    if (samePath(getRenderedPath(), tab.path)) {
      tab.detailsState = captureDetails(doc);
    }
    if (!await renderImageTab(tab)) return;
    // 图片无阅读位置：不调 noteRendered / restoreFor。
    // 归属标记留在旧文档上，recordNow 的归属校验会自然拒绝对图片记位置。
    renderTabs();
    return;
  }

  // 切到文档标签：四个查看器都必须让位并释放（否则 resize 监听一直挂着、视频还会继续出声）
  destroyImageView();
  destroyMediaView();
  destroyPdfView();
  destroyMindView();
  const box = $('#imgview');
  if (box) box.hidden = true;
  const scroller = $('#scroller');
  if (scroller) scroller.hidden = false;

  // 重渲染会重建整篇 DOM，用户点开的折叠块会全部合上。趁旧 DOM 还在，把开合状态存进标签，
  // 渲染完再回填（README 里的长文档几乎都有 <details>，这个丢失很显眼）。
  if (samePath(getRenderedPath(), tab.path)) {
    tab.detailsState = captureDetails(doc);
  }

  if (isBuiltin(tab.path)) {
    // 内置页：正文是随包 md（help_dir 下的真实文件），每次激活都重读，改完 md 切回即可见；
    // 不设 stat、不走文件监听（避免刷新链路误判为普通文件）。basePath 供相对图片路径解析。
    const h = await loadHelpDoc(tab.path);
    tab.text = h.text;
    tab.basePath = h.base;
    tab.missing = false;
  } else if (!tab.text) {
    try {
      const p = await readText(tab.path);
      const note = encodingNote(p.encoding);
      if (note) toast(note);
      tab.text = p.text;
      tab.stat = { size: p.size, mtime: p.mtime };
      tab.missing = false;
    } catch (e) {
      // 文件被外部改名 / 移动：按「大小 + 修改时间」在根目录里找唯一对得上的那份，
      // 找到就把标签跟过去（连同阅读位置）。找不到或有多个候选就按原逻辑报错。
      if (errKind(e) === 'not_found') {
        const adopted = await adoptRenamedTab(tab);
        if (adopted === 'merged') return;          // 另一个标签已接管这份文档
        if (adopted === 'reloaded') return showTab(tab);
      }
      tab.missing = true;
      tab.text = '';
      showErrBar(`无法读取 ${tab.title}：${errText(e)}`);
    }
  }

  closeSearch();
  if (!await renderDoc(doc, tab, tab.detailsState)) return;
  // 从这一刻起滚动条里的内容才真的属于 tab.path。阅读位置记录以它为准，
  // 否则快速切标签时会把上一份内容的滚动比例记到新文档头上。
  noteRendered(tab.path);

  doc.hidden = false;
  if (empty) empty.hidden = true;
  if (!tab.missing) hideErrBar();
  await restoreFor(tab.path);
  renderTabs();
  trimTextCache();
}

/* ── 文件被外部改名 / 移动后，标签跟过去（PRD 4.16） ─────────
 *
 * 场景：在资源管理器里把 `笔记.md` 改成 `周报.md`，应用这边的标签还指着旧路径。
 * 以前的表现是点一下报「无法读取」，标签挂着一条删除线，只能手动关掉重开——
 * 阅读位置也跟着丢了。
 *
 * 判据用「大小 + 修改时间」：改名不动内容也不动 mtime，这是唯一能跨过文件名
 * 认出「还是那份文件」的线索。为免误认（两个文件恰好同大小同时间），
 * 只有候选**唯一**时才跟；有歧义宁可报错，也不把用户带到另一份文档上。
 */
const adopting = new Set();

/**
 * @returns {Promise<'reloaded'|'merged'|false>} reloaded=标签已改路径可重读；
 *          merged=新路径已另有一个标签，本标签已被合并掉；false=没认出来
 */
export async function adoptRenamedTab(tab) {
  if (!tab || isBuiltin(tab.path) || !tab.root || !tab.stat) return false;
  const key = tab.path;              // 认领期内路径会被改写，finally 要用原值解锁
  if (adopting.has(key)) return false;
  const size = Number(tab.stat.size);
  const mtime = Number(tab.stat.mtime);
  if (!size && !mtime) return false;   // 没有可比对的指纹，不猜

  adopting.add(key);
  try {
    let resp;
    try {
      resp = await scanDir(tab.root);
    } catch {
      return false;
    }
    if (!resp || resp.cancelled) return false;   // 被更晚的扫描顶掉：结果不可信
    const hits = (resp.entries || []).filter((e) =>
      Number(e.size) === size && Number(e.mtime) === mtime && !samePath(e.path, tab.path));
    if (hits.length !== 1) return false;

    const oldPath = tab.path;
    const nextPath = toFwdPath(hits[0].path);

    // 新路径已经开着另一个标签：合并，不要出现两份相同文档
    const clash = findTab(nextPath);
    if (clash && clash !== tab) {
      const i = state.session.tabs.indexOf(tab);
      if (i >= 0) state.session.tabs.splice(i, 1);
      unwatch(oldPath).catch(swallow('watch', '重命名后注销旧监听异常：'));
      renamePosition(oldPath, nextPath);
      state.session.active = nextPath;
      renderTabs();
      saveState();
      toast('文件已被重命名，已切换到同名的已打开标签', 'ok', 3000);
      await showTab(clash);
      if (hooks.onActiveChanged) hooks.onActiveChanged();
      return 'merged';
    }

    tab.path = nextPath;
    tab.title = baseName(nextPath);
    tab.text = null;          // 强制用新路径重读，顺带拿到最新内容
    tab.missing = false;
    if (samePath(state.session.active, oldPath)) state.session.active = nextPath;
    // 标签条与窗口标题都还指着旧名：认领是在刷新流程里发生的，
    // onActiveChanged 只重画左树，不会重画标签条，所以这里必须自己刷一次。
    renderTabs();
    if (samePath(state.session.active, nextPath)) syncWindowTitle(tab);
    unwatch(oldPath).catch(swallow('watch', '重命名后注销旧监听异常：'));
    watch(nextPath).catch(swallow('watch', '重命名后注册新监听异常：'));
    renamePosition(oldPath, nextPath);
    // 「最近打开」里那条旧路径也要跟着改，否则空状态里点它只会得到「已不存在」
    // 保留 openedAt：否则重命名后「最近打开」的日期会无声丢失
    state.recent = state.recent.map((r) =>
      samePath(r.path, oldPath) ? { ...r, path: nextPath, name: baseName(nextPath) } : r);
    // 左树里那条记录还指着旧名字：重扫当前目录拿到新文件名（同 root 才需要）
    if (samePath(state.session.root, tab.root) && hooks.onRootChange) {
      await hooks.onRootChange(tab.root);
    }
    log.info('tabs', `文件已重命名，标签跟随 ${oldPath} → ${nextPath}`);
    toast(`文件已被重命名，已跟随到「${baseName(nextPath)}」`, 'ok', 3000);
    saveState();
    return 'reloaded';
  } finally {
    adopting.delete(key);
  }
}

/**
 * 切换标签。followRoot=true 时把左目录树 + 顶栏路径切到该标签所属的目录；
 * 打开文件夹 / 会话恢复等「目录已显式指定」的场景传 false，避免被标签的旧 root 拉回去。
 */
export async function activateTab(path, followRoot = true) {
  const tab = findTab(path);
  if (!tab) return;
  // 大文档闸门：手工打开在 openTab 里已问过并记入 bigConfirmed；这里补的是
  // 会话恢复 / 点标签切换这类没经过 openTab 的路径（恢复的标签不存 stat，先取一次）。
  // 取消时什么都不改：原文档留在屏幕上、active 不动，只给一句提示告诉用户还能再点。
  // >8MB 的 HARD_MAX 检查放在 bigConfirmed 之外：本次运行确认过、文件后来变大的也要拦。
  if (!isBuiltin(tab.path)) {
    let size = tab.stat?.size;
    if (size == null) {
      try {
        size = (await fileStat(tab.path)).size;
      } catch {
        size = 0;   // 读不到交给 showTab 的缺文件 / 改名流程处理，这里不拦
      }
    }
    if (isImage(tab.path)) {
      // 图片只受 20MB 上限约束，不套文本的 3MB 确认 / 8MB 拒绝
      if (size > IMAGE_MAX) {
        await confirmDialog(
          `该图片约 ${fmtSize(size)}，超出轻瞄的处理范围（20 MB）。`,
          { okText: '知道了', subText: '大图请用系统看图工具或专业软件打开。' }
        );
        return;
      }
    } else if (isMedia(tab.path)) {
      // 音视频只受 200MB 上限约束，同样不套文本门槛
      if (size > MEDIA_MAX) {
        await rejectHugeMedia(size);
        return;
      }
    } else if (isPdf(tab.path)) {
      // PDF 只受 50MB 上限约束，同样不套文本门槛
      if (size > PDF_MAX) {
        await rejectHugePdf(size);
        return;
      }
    } else if (isMind(tab.path)) {
      // 脑图只受 20MB 上限约束，同样不套文本门槛
      if (size > MIND_MAX) {
        await rejectHugeMind(size);
        return;
      }
    } else {
      if (size > HARD_MAX) {
        await rejectHugeFile(size);
        return;
      }
      if (size >= BIG_FILE && !bigConfirmed.has(tab.path)) {
        if (!(await confirmBigFile(tab.path, size))) {
          toast('已取消打开这份大文件，点击标签可重新确认', 'warn');
          return;
        }
      }
    }
  }
  // 内置页不写阅读位置（避免往 localStorage 塞无意义的 builtin: 键）。
  // 旧文档按它自己的路径记（recordNow(prev)），不依赖此刻的 active：
  // 上一次渲染还没落地时，active 已经换了，读 active 会把位置记到错的文档上。
  const prev = state.session.active;
  if (prev && !samePath(prev, tab.path) && !isBuiltin(prev)) {
    // 离开前把「折叠块开合状态」记到旧标签上：它属于那份文档，不属于此刻的 DOM。
    // 只在 DOM 确实属于它时采集，否则会把别的文档的状态记到它头上。
    if (samePath(getRenderedPath(), prev)) {
      const prevTab = findTab(prev);
      if (prevTab) prevTab.detailsState = captureDetails($('#doc'));
    }
    recordNow(prev);
  }
  state.session.active = tab.path;
  // 最近打开统一记到「激活真实文档」这一个入口：覆盖文件对话框、目录树、拖入、
  // 会话恢复等所有路径，且内置页不入列。旧目录记录由 state.js 加载时过滤。
  if (!isBuiltin(tab.path)) pushRecent(tab.path);

  if (followRoot && isBuiltin(tab.path)) {
    // 内置页不属于任何文档目录：清空 root，由 onRootCleared 重渲染左树与路径框
    state.session.root = null;
    if (hooks.onRootCleared) hooks.onRootCleared();
  } else if (followRoot && tab.root && !samePath(tab.root, state.session.root) && hooks.onRootChange) {
    await hooks.onRootChange(tab.root);
  }

  await showTab(tab);
  // showTab 里可能因「文件被改名且新路径已有标签」把本标签合并掉：
  // 这时不能再把旧标题写回窗口，也不能再对已移除的标签做后续动作。
  if (!findTab(tab.path) && !findTab(state.session.active)) return;
  if (hooks.onActiveChanged) hooks.onActiveChanged();
  syncWindowTitle(findTab(tab.path) || findTab(state.session.active) || tab);
  saveState();
}

/** 打开文件的统一入口：成功后通知目录栏同步展开；会话恢复走 activateTab，不经过这里。
 *  notify=false 留给图片翻页这类「只换当前标签内容」的操作，不打扰用户手动收起的目录栏。 */
export async function openTab(rawPath, root = state.session.root, notify = true) {
  const ok = await doOpenTab(rawPath, root);
  if (ok && notify && hooks.onFileOpened) hooks.onFileOpened();
  return ok;
}

/**
 * 打开文档：已打开则激活已有标签，不占新名额。
 * @param {string} rawPath 文件路径
 * @param {string|null} [root] 新标签归属的根目录；省缺取当前 root。
 *   由 openFileWithRoot 传入目标文件所在目录，这样「先过打开闸门、再加载目录」也能
 *   让 activateTab 把左树切到正确目录（超限文件被拒时不会提前扫描它所在目录）。
 */
async function doOpenTab(rawPath, root = state.session.root) {
  // 存进标签的路径统一成正斜杠：标签是路径比较的中心，写法一乱全盘失配
  const path = toFwdPath(rawPath);
  const existing = findTab(path);
  if (existing) {
    await activateTab(path);
    return true;
  }

  // 图片：**每个目录只留一个图片标签**。同目录已有图片标签时原地换路径，不新建——
  // 这样多目录可以并存，而翻页永远只改本目录那个标签，不会碰到别的目录。
  if (isImage(path)) {
    const reuse = state.session.tabs.find(
      (t) => isImage(t.path) && imageDirKey(t.path) === imageDirKey(path));
    if (reuse) {
      const r = await retargetImageTab(reuse, path);
      if (r === true) return true;
      // 超限提示已弹过：直接收手。若继续往下走，新建流程会再弹一次同一提示，
      // 表现为「点一次只关了第一层，要点两次才彻底关闭」。
      if (r === 'rejected') return false;
      // 换路径失败（文件读不到等）：退回去走正常新建流程，让它照常报错
    }
  }

  // 音视频：每个目录只留一个媒体标签（音频 / 视频共用），同目录已有则原地换路径
  if (isMedia(path)) {
    const reuse = state.session.tabs.find(
      (t) => isMedia(t.path) && mediaDirKey(t.path) === mediaDirKey(path));
    if (reuse) {
      const r = await retargetMediaTab(reuse, path);
      if (r === true) return true;
      // 超限提示已弹过：直接收手，避免新建流程再弹一次（与图片分支同一原因）
      if (r === 'rejected') return false;
      // 换路径失败（文件读不到）：退回正常新建流程让它照常报错
    }
    // 全局媒体标签上限（只挡住新建；同目录复用已在上面放行）
    const mediaCount = state.session.tabs.filter((t) => isMedia(t.path)).length;
    if (mediaCount >= MEDIA_TAB_MAX) {
      toast(`最多同时打开 ${MEDIA_TAB_MAX} 个音视频文件，请关闭一个再打开`, 'warn');
      return false;
    }
  }

  // 内置页不占文档名额：只统计真实文件标签
  const docCount = state.session.tabs.filter((t) => !isBuiltin(t.path)).length;
  if (docCount >= TAB_LIMIT) {
    toast(`最多同时打开 ${TAB_LIMIT} 个文件标签，请关闭一些再打开新的文件。`, 'warn');
    return false;
  }

  let stat;
  try {
    stat = await fileStat(path);
  } catch (e) {
    toast('无法读取文件：' + errText(e), 'warn');
    return false;
  }
  const image = isImage(path);
  const media = isMedia(path);
  const pdf = isPdf(path);
  const mind = isMind(path);
  // 图片走自己的门槛（20MB，与后端 MAX_IMAGE 一致）；媒体走 200MB；PDF 走 50MB；脑图走 20MB；
  // 文本门槛对这几类都没有意义。
  if (image) {
    if (stat.size > IMAGE_MAX) {
      await confirmDialog(
        `该图片约 ${fmtSize(stat.size)}，超出轻瞄的处理范围（20 MB）。`,
        { okText: '知道了', subText: '大图请用系统看图工具或专业软件打开。' }
      );
      return false;
    }
  } else if (media) {
    if (stat.size > MEDIA_MAX) {
      return rejectHugeMedia(stat.size);
    }
  } else if (pdf) {
    if (stat.size > PDF_MAX) {
      return rejectHugePdf(stat.size);
    }
  } else if (mind) {
    if (stat.size > MIND_MAX) {
      return rejectHugeMind(stat.size);
    }
  } else {
    if (stat.size > HARD_MAX) {
      return rejectHugeFile(stat.size);
    }
    if (stat.size >= BIG_FILE && !bigConfirmed.has(path)) {
      if (!(await confirmBigFile(path, stat.size))) return false;
    }
  }

  // 图片 / 音视频 / PDF / 脑图不读文本：readText 会把二进制解成乱码。stat 已经拿到，直接开标签。
  let payload = null;
  if (!image && !media && !pdf && !mind) {
    try {
      payload = await readText(path);
      const note = encodingNote(payload.encoding);
      if (note) toast(note);
    } catch (e) {
      toast('打开失败：' + errText(e), 'warn');
      return false;
    }
  }

  state.session.tabs.push({
    path,
    title: baseName(path),
    root,
    missing: false,
    text: payload ? payload.text : null,
    stat: payload
      ? { size: payload.size, mtime: payload.mtime }
      : { size: stat.size, mtime: stat.mtime },
  });
  watch(path).catch(swallow('watch', '注册文件监听异常：'));   // 第二层刷新：注册文件监听（失败只降级提示）

  await activateTab(path);
  return true;
}

/** 打开内置帮助页（关于我们 / 帮助中心 / 更新日志）：已开则激活，不占文档名额。 */
export async function openHelpPage(key) {
  const page = HELP_PAGES.find((p) => p.key === key);
  if (!page) return false;
  const existing = findTab(page.path);
  if (existing) {
    await activateTab(page.path);
    return true;
  }
  state.session.tabs.push({
    path: page.path,
    title: page.title,
    root: null,
    missing: false,
    text: null,
    stat: null,
  });
  renderTabs();
  await activateTab(page.path);
  return true;
}

/* 最近关掉的标签：Ctrl+Shift+T 逐个恢复（关错了不用重新找文件）。
   只留 20 条，超出后丢最旧的；文件若已被删除，openTab 会照常提示。 */
const closedStack = [];
const CLOSED_MAX = 20;

function rememberClosed(tab) {
  if (!tab || !tab.path) return;
  closedStack.push({ path: tab.path, title: tab.title, root: tab.root || null });
  if (closedStack.length > CLOSED_MAX) closedStack.shift();
}

/**
 * 摘掉一批标签的三件副作用：压入「最近关闭」栈、注销文件监听、失效网络放行。
 * 三个关闭入口（单个 / 全部 / 其它）共用——以前各写一遍，以后新增副作用容易漏改其中一处。
 * @param {Array} list 要关闭的标签
 * @param {string} msg 注销监听失败时的日志文案（各入口措辞不同，便于从日志定位是哪个入口）
 */
function dropTabs(list, msg) {
  for (const t of list) {
    rememberClosed(t);
    // 内置页无文件监听；「加载本次」的网络放行随标签一起失效
    if (!isBuiltin(t.path)) unwatch(t.path).catch(swallow('watch', msg));
    clearNetAllowed(t.path);
  }
}

/** 恢复最近关闭的一个标签；没有可恢复项时提示。 */
export async function reopenClosedTab() {
  while (closedStack.length) {
    const item = closedStack.pop();
    const ok = await openTab(item.path);
    if (ok) return true;
    log.warn('tabs', `恢复已关闭标签失败（文件可能已不存在）：${item.path}`);
  }
  toast('没有可恢复的标签', 'warn');
  return false;
}

export async function closeTab(path) {
  const tabs = state.session.tabs;
  const i = tabs.findIndex((t) => samePath(t.path, path));
  if (i < 0) return;
  const closing = tabs[i];
  const wasActive = samePath(state.session.active, closing.path);

  if (wasActive) recordNow(closing.path);
  tabs.splice(i, 1);
  dropTabs([closing], '注销文件监听异常：');

  if (wasActive) {
    // 关闭后激活相邻标签：先右侧后左侧
    const next = tabs[i] || tabs[i - 1] || null;
    state.session.active = next ? next.path : null;
  }

  renderTabs();
  saveState();
  if (hooks.onActiveChanged) hooks.onActiveChanged();

  if (state.session.active) {
    const t = findTab(state.session.active);
    if (t) await activateTab(t.path);
  } else {
    showEmpty();
    resetWindowTitle();
  }
}

/** 关闭全部标签，保留当前文件夹（PRD 4.4）。 */
export async function closeAllTabs() {
  const tabs = state.session.tabs;
  if (!tabs.length) return 0;
  const active = state.session.active;
  if (active) recordNow(active);
  const n = tabs.length;
  dropTabs(tabs, '关闭全部时注销监听异常：');
  state.session.tabs = [];
  state.session.active = null;
  renderTabs();
  saveState();
  if (hooks.onActiveChanged) hooks.onActiveChanged();
  showEmpty();
  resetWindowTitle();
  toast(`已关闭全部 ${n} 个标签`, 'ok');
  return n;
}

/** 关闭除指定标签以外的其它标签（右键菜单用）。 */
export async function closeOtherTabs(path) {
  const keep = findTab(path);
  if (!keep) return 0;
  const drop = state.session.tabs.filter((t) => t !== keep);
  if (!drop.length) return 0;
  // 当前活动标签若在被关之列，它的阅读位置得在关之前记下——否则下次打开回到旧位置。
  // activateTab 兜不住这里：调用前 active 已改成 keep.path，它内部的 recordNow(prev)
  // 因 samePath(prev, tab.path) 成立而被跳过。recordNow 自带归属校验（DOM 不属于该路径
  // 就不记），所以这里无条件调用是安全的，不会把位置记到别的文档头上。
  if (state.session.active) recordNow(state.session.active);
  dropTabs(drop, '关闭其它时注销监听异常：');
  state.session.tabs = [keep];
  const wasActive = samePath(state.session.active, keep.path);
  state.session.active = keep.path;
  renderTabs();
  saveState();
  if (!wasActive) {
    if (hooks.onActiveChanged) hooks.onActiveChanged();
    await activateTab(keep.path);
  } else {
    syncWindowTitle(keep);
  }
  toast(`已关闭其它 ${drop.length} 个标签`, 'ok');
  return drop.length;
}

export function cycleTab(delta) {
  const tabs = state.session.tabs;
  if (tabs.length < 2) return;
  const i = tabs.findIndex((t) => samePath(t.path, state.session.active));
  const n = (i + delta + tabs.length) % tabs.length;
  activateTab(tabs[n].path);
}

/* ── 标签右键菜单 ───────────────────────────────────────── */

let ctxMenu = null;

function closeTabMenu() {
  if (ctxMenu) {
    ctxMenu.remove();
    ctxMenu = null;
  }
  document.removeEventListener('click', onDocClick, true);
  document.removeEventListener('keydown', onMenuKey, true);
}

/** 点菜单内部不关闭（否则捕获阶段就把菜单拆了，按钮的 click 也跟着没）；点外面才关。 */
function onDocClick(e) {
  if (ctxMenu && ctxMenu.contains(e.target)) return;
  closeTabMenu();
}

function onMenuKey(e) {
  if (e.key === 'Escape') closeTabMenu();
}

function openTabMenu(x, y, path) {
  closeTabMenu();
  const hasOthers = state.session.tabs.length > 1;
  const el = document.createElement('div');
  el.className = 'ctx-menu';
  el.setAttribute('role', 'menu');
  el.innerHTML =
    `<button type="button" role="menuitem" data-tab-act="close">关闭</button>` +
    `<button type="button" role="menuitem" data-tab-act="others"${hasOthers ? '' : ' disabled'}>关闭其它</button>` +
    `<button type="button" role="menuitem" data-tab-act="all">关闭全部</button>`;
  document.body.appendChild(el);
  // 贴边时翻到光标内侧，别让菜单跑出窗口
  const r = el.getBoundingClientRect();
  el.style.left = Math.max(4, Math.min(x, window.innerWidth - r.width - 4)) + 'px';
  el.style.top = Math.max(4, Math.min(y, window.innerHeight - r.height - 4)) + 'px';
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab-act]');
    if (!b || b.disabled) return;
    const act = b.dataset.tabAct;
    closeTabMenu();
    if (act === 'close') closeTab(path);
    else if (act === 'others') closeOtherTabs(path);
    else closeAllTabs();
  });
  ctxMenu = el;
  // 捕获阶段监听：点外面、按 Esc 都收起；菜单内部点击放行给上面的按钮处理器
  setTimeout(() => {
    document.addEventListener('click', onDocClick, true);
    document.addEventListener('keydown', onMenuKey, true);
  }, 0);
}

export function initTabs() {
  const bar = $('#tabs');
  if (!bar) return;
  bar.addEventListener('click', (e) => {
    const close = e.target.closest('[data-close]');
    if (close) {
      closeTab(close.dataset.close);
      return;
    }
    const tab = e.target.closest('[data-tab]');
    if (tab) activateTab(tab.dataset.tab);
  });
  bar.addEventListener('auxclick', (e) => {
    if (e.button !== 1) return;
    const tab = e.target.closest('[data-tab]');
    if (tab) {
      e.preventDefault();
      closeTab(tab.dataset.tab);
    }
  });
  bar.addEventListener('contextmenu', (e) => {
    const tab = e.target.closest('[data-tab]');
    if (!tab) return;
    e.preventDefault();
    openTabMenu(e.clientX, e.clientY, tab.dataset.tab);
  });

  const left = $('#tab-l');
  const right = $('#tab-r');
  if (left) left.addEventListener('click', () => scrollTabsByOne(-1));
  if (right) right.addEventListener('click', () => scrollTabsByOne(1));
  bar.addEventListener('scroll', updateTabScroll, { passive: true });
  window.addEventListener('resize', updateTabScroll);
  updateTabScroll();
}
