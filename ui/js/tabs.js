// 标签页管理（PRD 4.4 / DEV 7.10）。上限 20 个，超出弹提示，不静默丢弃、不自动替换。

import { state, saveState, hooks, isBuiltin, pushRecent, TAB_LIMIT, clearNetAllowed } from './state.js';
import { readText, fileStat, errText, errKind, scanDir } from './ipc.js';
import { watch, unwatch } from './watch.js';
import { renderInto, captureDetails, applyDetails } from './render.js';
import { updateNetBar } from './netguard.js';
import { renderOutline } from './outline.js';
import { HELP_PAGES, helpContent } from './help.js';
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
  let sub = '按实测，这类文档打开后常驻约 1–2 GB 内存、渲染瞬间更高，可能偏慢或界面重载。';
  if (hasOther) sub += ' 且当前已开着另一份大文档，再开一份内存可能会较为卡顿。';
  return { text, sub };
}

/** >8MB：直接拒绝，不提供「仍要打开」；提示改用专业工具。 */
async function rejectHugeFile(size) {
  await confirmDialog(
    `该文件约 ${fmtSize(size)}，超出轻瞄的处理范围（8 MB）。`,
    {
      okText: '知道了',
      subText: '轻瞄是一个轻量阅读器，主要为AI Agent的各类md文档而诞生，大文件请用 VS Code、Typora 等专业工具打开。',
    }
  );
  return false;
}

/** 除 path 之外，标签栏里是否还开着别的 ≥3MB 文档（按已读到的 stat 判断）。 */
function otherBigOpen(path) {
  return state.session.tabs.some(
    (t) => !isBuiltin(t.path) && !samePath(t.path, path) && (t.stat?.size || 0) >= BIG_FILE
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
  // 浮层按钮各占 34px，滚动后给它们留出余量，避免活动标签刚好被遮住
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

/**
 * 渲染一份文档并做通用后处理。切标签（showTab）与刷新（refreshActive）共用。
 *
 * 只收「两边逐字相同」的骨架：渲染 → 被顶掉就收手 → 回填折叠块 → 网络计数 → 网络条 → 大纲。
 * 位置处理不在这里：切标签要 noteRendered + restoreFor（还原到上次位置），
 * 刷新要 applyRatio（保持当前比例），两者语义不同，硬合并只会靠 mode 分支变得更难读。
 *
 * @returns {Promise<boolean>} false 表示被后来的一次渲染顶掉，调用方应立即收手
 */
export async function renderDoc(doc, tab, details) {
  const { counts, headings, aborted } = await renderInto(doc, tab.path, tab.text || '');
  // 渲染途中被切标签顶掉：新渲染会接管 #doc 与大纲，这里立即收手，
  // 否则旧文档的大纲/滚动位置会盖在新文档上
  if (aborted) return false;
  applyDetails(doc, details);
  state.netCounts = counts;
  state.netDismissed = false;
  updateNetBar();
  renderOutline(headings);
  return true;
}

/** 渲染某个标签的正文并恢复阅读位置。 */
export async function showTab(tab) {
  const doc = $('#doc');
  const empty = $('#empty');
  if (!doc) return;
  tab.touched = ++touchSeq;   // 缓存淘汰按这个时间戳排，活跃标签永不被淘汰

  // 重渲染会重建整篇 DOM，用户点开的折叠块会全部合上。趁旧 DOM 还在，把开合状态存进标签，
  // 渲染完再回填（README 里的长文档几乎都有 <details>，这个丢失很显眼）。
  if (samePath(getRenderedPath(), tab.path)) {
    tab.detailsState = captureDetails(doc);
  }

  if (isBuiltin(tab.path)) {
    // 内置页：内容来自代码，不读文件、不设 stat（避免刷新链路误判为文件）
    tab.text = helpContent(tab.path);
    tab.missing = false;
  } else if (!tab.text) {
    try {
      const p = await readText(tab.path);
      if (p.encoding === 'gbk') toast('该文件不是 UTF-8，已按 GBK 编码读取');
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
      showErrBar(`无法读取 ${tab.title}：${errText(e)}`, () => reloadTab(tab.path));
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

async function reloadTab(path) {
  const tab = findTab(path);
  if (!tab) return;
  tab.text = null;
  await showTab(tab);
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
    if (size > HARD_MAX) {
      await rejectHugeFile(size);
      return;
    }
    if (size >= BIG_FILE && !bigConfirmed.has(tab.path)) {
      if (!(await confirmBigFile(tab.path, size))) {
        toast('已取消打开这份大文档，点击标签可重新确认', 'warn');
        return;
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

/** 打开文档：已打开则激活已有标签，不占新名额。 */
export async function openTab(rawPath) {
  // 存进标签的路径统一成正斜杠：标签是路径比较的中心，写法一乱全盘失配
  const path = toFwdPath(rawPath);
  const existing = findTab(path);
  if (existing) {
    await activateTab(path);
    return true;
  }
  // 内置页不占文档名额：只统计真实文件标签
  const docCount = state.session.tabs.filter((t) => !isBuiltin(t.path)).length;
  if (docCount >= TAB_LIMIT) {
    toast('已经打开太多文档了，建议关闭一些再打开新的文档。', 'warn');
    return false;
  }

  let stat;
  try {
    stat = await fileStat(path);
  } catch (e) {
    toast('无法读取文件：' + errText(e), 'warn');
    return false;
  }
  if (stat.size > HARD_MAX) {
    return rejectHugeFile(stat.size);
  }
  if (stat.size >= BIG_FILE && !bigConfirmed.has(path)) {
    if (!(await confirmBigFile(path, stat.size))) return false;
  }

  let payload;
  try {
    payload = await readText(path);
    if (payload.encoding === 'gbk') toast('该文件不是 UTF-8，已按 GBK 编码读取');
  } catch (e) {
    toast('打开失败：' + errText(e), 'warn');
    return false;
  }

  state.session.tabs.push({
    path,
    title: baseName(path),
    root: state.session.root,
    missing: false,
    text: payload.text,
    stat: { size: payload.size, mtime: payload.mtime },
  });
  watch(path).catch(swallow('watch', '注册文件监听异常：'));   // 第二层刷新：注册文件监听（失败只降级提示）

  await activateTab(path);
  return true;
}

/** 打开内置帮助页（关于轻瞄 / 帮助中心 / 更新日志）：已开则激活，不占文档名额。 */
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

/**
 * 清理存档里已下线的内置页标签（例如旧版的 builtin:feedback）。
 * helpContent 对未知内置页返回空串，恢复出来就是「标签在、正文空白」，
 * 所以必须在启动恢复会话前剔除；普通文档标签与现有三页都不动。
 */
export function pruneUnknownBuiltinTabs() {
  const valid = new Set(HELP_PAGES.map((p) => p.path));
  const before = state.session.tabs;
  const kept = before.filter((t) => !isBuiltin(t.path) || valid.has(t.path));
  if (kept.length === before.length) return 0;
  const removed = before.filter((t) => isBuiltin(t.path) && !valid.has(t.path)).map((t) => t.path);
  state.session.tabs = kept;
  if (state.session.active && !kept.some((t) => samePath(t.path, state.session.active))) {
    state.session.active = kept.length ? kept[0].path : null;
  }
  log.info('tabs', `丢弃存档中已下线的内置页标签：${removed.join(', ')}`);
  saveState();
  return removed.length;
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
