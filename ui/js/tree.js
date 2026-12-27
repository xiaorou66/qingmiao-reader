// 目录树（PRD 4.3 / DEV 7.7）：构建、渲染、筛选、统计、整栏收起与宽度拖拽。

import { state, saveState, isBuiltin, TREE_W_MIN, TREE_W_MAX } from './state.js';
import { scanDir, errText } from './ipc.js';
import { openTab } from './tabs.js';
import { isOpenable, isMarkdown, isOffice, officeLabel } from './filetypes.js';
import { $, esc, icon, fmtSize, toast, officeDialog, baseName, toFwdPath, samePath, toDisplayPath, relDirName } from './dom.js';
import { syncFavIcons } from './favorites.js';   // 路径栏收藏星标随目录树重渲染一起同步

const FILTER_LIMIT = 300;          // 扁平筛选结果上限（PRD 4.3）

// 加载提示的延迟：小目录扫描只要几十毫秒，立刻显示会「闪一下再出内容」，比不显示更烦。
// 超过这个时长才认定「确实在等」，此时才把左树换成加载态。
const LOADING_DELAY_MS = 150;

// 虚拟列表（PRD / DEV 8：目录内 md > 5000 份时启用）
const VIRTUAL_THRESHOLD = 5000;
let ROW_H = 26;                    // 行高：启动时从 CSS --row-h 读取（下方 measureRowHeight），26 是兜底值
const BUFFER_ROWS = 30;            // 上下各留至少一屏缓冲

/** 当前的扁平行；虚拟列表滚动时只换窗口，不重排整棵树。 */
let flatRows = [];
let virtualOn = false;
let rafPending = false;
/** 键盘焦点所在的 flatRows 下标；-1 表示还没进过树。 */
let focusIdx = -1;
/** 鼠标单击选中的文件（双击才打开）；与「正在读的活动文档」是两回事。 */
let selectedPath = null;
/** 当前展开的最内层目录 key（相对 root，与 data-dir 同格式）；单选，折叠即清空。
 *  与文件行的 is-selected（纯状态标记、靠 hover 显色）分开处理：目录行要留边框 + 底色。 */
let selectedDirKey = null;

/**
 * 文件夹展开状态：默认全折叠，只有用户点开过 / 当前文件所在的目录才展开。
 * 仅存内存（不写 state.json），重启即回到全折叠。
 * key = 根目录 + '|' + 相对路径，避免不同根目录下同名子目录串味。
 *
 * 换根时整份清空（见 loadFolder）：左树同一时刻只显示一个根，
 * 记住别的根的展开态只会让「这次打开为什么是展开的」变得无法预期——
 * 从收藏夹反复切目录时尤其明显，用户会以为展开是随机的。
 */
const expanded = new Set();
const expKey = (key) => (state.session.root || '') + '|' + key;

/* ── 加载态 ───────────────────────────────────────────────
   大目录扫描要一秒以上，这段时间左树不能静默（用户会以为拖入没生效）。
   但小目录扫描只有几十毫秒，立刻显示会「闪一下再出内容」，比不显示更烦，
   所以延迟 LOADING_DELAY_MS 之后才换上加载态。
   每次 loadFolder 领一个序号：被后来者取代的那一轮不负责收尾，
   否则旧扫描返回时会把新扫描的加载态拆掉。 */
let loadSeq = 0;
let loadingTimer = null;
/** 屏幕上此刻是否挂着加载态。跨轮次保留：上一轮的圈还没收时，新一轮要接着负责收尾。 */
let loadingShown = false;
let scrollBeforeLoading = 0;

function showLoading() {
  const box = $('#tree');
  if (!box || loadingShown) return;   // 已经挂着就不再重画：否则 scrollTop 会被圈顶成 0
  scrollBeforeLoading = box.scrollTop;
  loadingShown = true;
  box.innerHTML =
    '<div class="tree-loading"><div class="tree-spinner"></div><div>正在加载…</div></div>';
  // 底部统计行清空：转圈已经说明「在等」，同一句话出现两次是重复；
  // 而留着上一轮的数字更糟——那是旧目录的统计，摆在正在换的目录下面会误导。
  // 不需要自己还原：每条退出路径（成功 / 失败 / 被取代）都会 renderTree → renderStat 重算。
  const stat = $('#tree-stat');
  if (stat) stat.textContent = '';
}

/** 收尾。返回这次是否真的显示过加载态（显示过才需要还原左树与滚动位置）。 */
function endLoading() {
  if (loadingTimer) { clearTimeout(loadingTimer); loadingTimer = null; }
  const shown = loadingShown;
  loadingShown = false;
  return shown;
}

export async function loadFolder(rawRoot) {
  // 这里是路径写法的唯一收口：root 与每一条 entry.path 都在此处统一成正斜杠。
  // 后端 scan_dir 交回的是 Windows 原生分隔符，而标签、最近打开、启动参数都是正斜杠，
  // 若不收口，同一个文件会因写法不同被当成两个（开两个标签、左树不高亮、最近打开重复）。
  const root = toFwdPath(rawRoot);
  // 换根 vs 刷新：换根时筛选词必须清掉，否则新目录看起来是空的（其实是上一轮的筛选还在）
  const rootChanged = !samePath(root, state.session.root);

  const my = ++loadSeq;
  // 上一轮若还留着定时器就作废（它醒来时会发现序号过期）；圈已经挂着就直接沿用。
  if (loadingTimer) { clearTimeout(loadingTimer); loadingTimer = null; }
  if (!loadingShown) {
    loadingTimer = setTimeout(() => { if (my === loadSeq) showLoading(); }, LOADING_DELAY_MS);
  }

  let resp;
  try {
    resp = await scanDir(root);
  } catch (e) {
    // 加载态已经把左树换掉了：失败时必须还原，否则用户看到的是永远转不完的圈。
    if (my === loadSeq && endLoading()) renderTree();
    toast('无法扫描文件夹：' + errText(e), 'warn');
    return false;
  }
  // 这一轮扫描被后来的扫描取代（用户连续换了两个目录）：结果属于旧目录，
  // 直接丢弃。否则慢的那次后到，会把新目录的树覆盖成旧目录的文件列表。
  // 加载态同理归后来者管——这里不能收尾，否则会把新一轮的圈拆掉。
  if (my !== loadSeq || resp.cancelled) {
    if (my === loadSeq && endLoading()) renderTree();
    return false;
  }

  const shown = endLoading();
  state.session.root = root;
  if (rootChanged) {
    clearFilter();
    // 换根 = 这次打开从全折叠开始。左树同一时刻只显示一个根，
    // 保留上一个根（或上次进这个根时）的展开态，会让「为什么这个文件夹是展开的」无法预期。
    // 之后 openFolder 会按需重新展开当前文档所在的链（revealActivePath / revealFirstEntry）。
    expanded.clear();
    selectedDirKey = null;
  }
  state.entries = (resp.entries || []).map((e) => ({ ...e, path: toFwdPath(e.path) }));
  state.skippedDirs = resp.skipped_dirs || 0;
  state.truncated = !!resp.truncated;
  // 展开状态：换根时已清空；刷新同一目录时保留（用户正看着，不能把他点开的目录收起来）
  renderTree();
  // 刷新同一目录时把滚动位置还回去：加载态把内容换掉过，scrollTop 会被浏览器夹回 0。
  // 换根时不还原——那是另一个目录的滚动位置。
  if (shown && !rootChanged) {
    const box = $('#tree');
    if (box) {
      box.scrollTop = Math.min(scrollBeforeLoading, Math.max(0, box.scrollHeight - box.clientHeight));
    }
  }
  // 全目录检索的结果属于旧目录：换根后由 filesearch 自己收起（避免搜到别的目录还留在屏幕上）
  if (typeof document !== 'undefined') {
    document.dispatchEvent(new CustomEvent('qingmiaoreader:root-changed', { bubbles: true }));
  }
  return true;
}

/**
 * 手动刷新当前目录（左栏刷新按钮 / Ctrl+R）：只重扫文件列表，不动当前文档。
 * 复用 loadFolder —— 展开状态（expanded）与筛选（state.filter）都会自动保留。
 */
export async function refreshFolder() {
  const root = state.session.root;
  if (!root) { toast('尚未打开文件夹，无需刷新'); return false; }
  const ok = await loadFolder(root);
  if (ok) toast('已刷新目录', 'ok');
  return ok;
}

/* ── 构建 ───────────────────────────────────────────────── */

function buildTree(entries) {
  const root = { name: '', key: '', dirs: new Map(), files: [] };
  for (const e of entries) {
    const segs = String(e.rel).split('/');
    let cur = root;
    let key = '';
    for (let i = 0; i < segs.length - 1; i++) {
      const name = segs[i];
      key = key ? key + '/' + name : name;
      if (!cur.dirs.has(name)) cur.dirs.set(name, { name, key, dirs: new Map(), files: [] });
      cur = cur.dirs.get(name);
    }
    cur.files.push({
      name: segs[segs.length - 1],
      path: e.path,
      rel: e.rel,
      size: e.size,
    });
  }
  countDocs(root);
  return root;
}

/** 自底向上统计每个目录（含所有子目录）**可打开**的文件数，挂到节点 count 上。
 *  扫描放开后 entries 含全部文件，但括号里的数字含义不变——仍是「这里有几篇能读的」，
 *  否则用户会以为 (12) 意味着有 12 篇文档可读。 */
function countDocs(node) {
  let n = node.files.filter((f) => isOpenable(f.path)).length;
  let total = node.files.length;
  for (const d of node.dirs.values()) {
    n += countDocs(d);
    total += d.total;
  }
  node.count = n;
  // 含子目录的文件总数（**不论能否打开**）：用来区分「空目录」与「全是灰显文件的目录」，
  // 前者不显示计数，后者显示 (0)——否则 scripts/ 这类目录看起来像空的。
  node.total = total;
  return n;
}

/* ── 渲染 ───────────────────────────────────────────────── */

function fileRow(name, path, right, depth, idx) {
  // 扫描已放开到全部文件：打不开的灰显可见（看得见结构、点不开），
  // 而不是从树里消失——用户需要知道「这个 skill 里还有这些东西」。
  const dim = isOpenable(path) ? '' : ' is-dim';
  const title = isOpenable(path)
    ? ''
    : isOffice(path)
      ? ` title="办公文档（${esc(officeLabel(path))}），建议用 WPS Office 或 Microsoft Office 打开"`
      : ' title="不支持打开该文件类型"';
  return (
    `<div class="tnode is-file${dim}" role="treeitem" tabindex="-1" data-idx="${idx}" data-file="${esc(path)}"${title} ` +
    `style="padding-left:${8 + depth * 14}px">` +
    `<span class="tw"></span>` +
    `<span class="tname">${esc(name)}</span>` +
    (right ? `<span class="tpath">${esc(right)}</span>` : '') +
    `</div>`
  );
}

/** 双击 / 回车前的准入：打不开的文件给出提示而不是静默无反应。
 *  返回 false 表示已拦截，调用方不要再 openTab。
 *  灰显只是「看得见」，用户仍会点——点不动必须说明原因，否则会以为是程序坏了。 */
function openOrWarn(path) {
  if (isOpenable(path)) return true;
  if (isOffice(path)) {
    officeDialog(path);
    return false;
  }
  toast('不支持打开该文件类型：' + baseName(path), 'warn');
  return false;
}

/** 一行 → HTML。目录与文件共用，保证两条渲染路径的 DOM 完全一致。
 *  data-idx 是这一行在 flatRows 里的下标：键盘导航靠它把「第 n 行」变回 DOM 节点，
 *  虚拟列表里只有窗口内的行存在，也必须能按同一套下标定位。 */
function rowHtml(r) {
  const base = `role="treeitem" tabindex="-1" data-idx="${r.idx}" style="padding-left:${8 + r.depth * 14}px"`;
  if (r.type === 'dir') {
    // 计数口径：括号里仍是「可打开的文档数」。目录里一个可打开的都没有、但确实有文件时
    // 显示 (0)——它告诉用户「这里有东西，只是你暂时读不了」；真正空的目录不显示。
    const count = r.total
      ? `<span class="tcount" title="${r.count ? `含子目录共 ${r.count} 份可打开文件` : '含子目录共 0 份可打开文件（文件暂不支持打开）'}">(${r.count})</span>`
      : '';
    return (
      `<div class="tnode is-dir${r.open ? ' is-open' : ''}" ${base} data-dir="${esc(r.key)}">` +
      `<span class="tw">${icon('chevron', '')}</span>` +
      `<span class="tname">${esc(r.name)}</span>` +
      count +
      `</div>`
    );
  }
  return fileRow(r.name, r.path, r.right || '', r.depth, r.idx);
}

/** 把树按当前折叠状态压平成一维行数组（文件夹在前，同级按名称中文排序）。 */
function flatten(node, depth, out) {
  const dirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  const files = [...node.files].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  for (const d of dirs) {
    const open = expanded.has(expKey(d.key));
    out.push({ type: 'dir', key: d.key, name: d.name, depth, open, count: d.count, total: d.total });
    if (open) flatten(d, depth + 1, out);
  }
  for (const f of files) out.push({ type: 'file', name: f.name, path: f.path, depth });
  return out;
}

/** 从 CSS 变量读左栏行高：单一事实源在 styles.css 的 --row-h，改行距只改那一处。 */
function measureRowHeight() {
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--row-h').trim();
  const v = parseFloat(raw);
  if (Number.isFinite(v) && v > 0) ROW_H = v;
}

/** 只重绘可见窗口：上下各留一屏缓冲，中间用两个 spacer 撑出总高度。 */
function paintWindow(box) {
  const top = box.querySelector('[data-role="top"]');
  const rowsEl = box.querySelector('[data-role="rows"]');
  const bottom = box.querySelector('[data-role="bottom"]');
  if (!top || !rowsEl || !bottom) return;

  const total = flatRows.length;
  const visible = Math.ceil((box.clientHeight || 600) / ROW_H);
  const buf = Math.max(visible, BUFFER_ROWS);
  const start = Math.max(0, Math.floor(box.scrollTop / ROW_H) - buf);
  const end = Math.min(total, start + visible + buf * 2);

  top.style.height = start * ROW_H + 'px';
  bottom.style.height = Math.max(0, total - end) * ROW_H + 'px';
  rowsEl.innerHTML = flatRows.slice(start, end).map(rowHtml).join('');
  highlightActive();
  syncSelected();
  syncSelectedDir();
}

export function renderStat() {
  const el = $('#tree-stat');
  if (!el) return;
  if (!state.session.root) {
    el.textContent = '';
    return;
  }
  const total = state.entries.reduce((s, e) => s + (Number(e.size) || 0), 0);
  const active = state.session.tabs.find((t) => samePath(t.path, state.session.active));
  // 只在有真实文档体积时才拼这一行：无文档 / 停在内置页时不显示「当前文档 —」空占位
  const current = active && !isBuiltin(active.path) && active.stat
    ? `<br>当前文件 ${fmtSize(active.stat.size)}`
    : '';
  // 扫描放开后「N 份文件」含打不开的；补一行可阅读数，否则用户以为 12 份都能读。
  const readable = state.entries.filter((e) => isOpenable(e.path)).length;
  const readableLine = readable === state.entries.length
    ? ''
    : `<br>其中 ${readable} 份可打开`;
  el.innerHTML =
    `本目录有 ${state.entries.length} 份文件，共 ${fmtSize(total)}` +
    readableLine +
    current +
    (state.truncated ? ' · 已达扫描上限' : '');
}

/**
 * 同步路径框 X 清除按钮的显隐。
 * 判据：仅当「没有任何文档标签打开」且残留 root 路径时显示 ——
 * 有文档时路径框是文档所在目录，保持显示、可输入开新目录，但不可清除。
 * 内置页（builtin:*）不算文档，与 tabs.js 的文档计数口径一致。
 */
export function syncRootClear() {
  const nameEl = $('#root-name');
  if (!nameEl) return;
  const wrap = nameEl.closest('.root-wrap');
  if (!wrap) return;
  const hasDoc = state.session.tabs.some((t) => !isBuiltin(t.path));
  wrap.classList.toggle('has-path', !!state.session.root && !hasDoc);
}

export function renderTree() {
  const box = $('#tree');
  const nameEl = $('#root-name');
  if (nameEl) {
    // 路径框给人看、给人复制，显示 Windows 原生写法；内存里仍是正斜杠
    nameEl.value = toDisplayPath(state.session.root);
    nameEl.title = toDisplayPath(state.session.root);
  }
  syncRootClear();
  syncFavIcons();   // 根目录 / 标签 / 收藏变化后，路径栏星标的显隐与实心态都在这里对齐
  const refreshBtn = $('#btn-refresh-tree');
  if (refreshBtn) refreshBtn.disabled = !state.session.root;
  if (!box) return;

  if (!state.session.root) {
    const builtin = isBuiltin(state.session.active);
    const emptyText = builtin
      ? '当前内容是本阅读器的内置信息页，无相关文件目录。'
      : '尚未打开文件夹';
    box.innerHTML = `<div class="tree-empty${builtin ? ' tree-empty-builtin' : ''}">${emptyText}</div>`;
    renderStat();
    return;
  }

  const q = state.filter.trim().toLowerCase();
  const keepScroll = box.scrollTop;

  if (q) {
    // 筛选时扁平显示，右侧附所在路径；上限 300，不会触发虚拟列表。
    // 同样写进 flatRows：键盘导航需要「第 n 行」与 DOM 一一对应。
    virtualOn = false;
    const hits = state.entries.filter((e) => baseName(e.rel).toLowerCase().includes(q));
    // 名额分配（与全目录查找同一口径，见 filesearch.js）：
    // entries 是后端扫描的原始顺序——`fs::read_dir` 不排序 + 遇子目录立刻深度优先递归，
    // 所以目录名字母序决定谁先占名额：`lib/` 排在 `notes/` 前，中文目录名排在所有英文之后。
    // 泛词（单个数字 / 字母 / 点）命中破 300 时，前 300 个名额会被代码文件吃光，
    // 实测 2620 文件 + 关键词 "0"：300 份 md 一份都显示不出来。
    // 因此分三档：Markdown → 其余可打开 → 打不开的排最后；档内保持扫描原顺序
    // （Array.prototype.sort 在 V8 上是稳定排序，不需要额外加序号）。
    const tier = (e) => (isMarkdown(e.rel) ? 0 : isOpenable(e.rel) ? 1 : 2);
    const ordered = hits.slice().sort((a, b) => tier(a) - tier(b));
    const shown = ordered.slice(0, FILTER_LIMIT);
    flatRows = shown.map((e, i) => ({
      type: 'file',
      name: baseName(e.rel),
      path: e.path,
      right: relDirName(e.rel),
      depth: 0,
      idx: i,
    }));
    box.innerHTML =
      flatRows.map(rowHtml).join('') || '<div class="tree-empty">没有匹配的文件</div>';
    if (hits.length > FILTER_LIMIT) {
      // 截断提示要说清漏掉的是哪一类——分组之后「前 300 项」不再等于「前 300 个路径」
      const mdAll = hits.filter((e) => isMarkdown(e.rel)).length;
      const mdShown = shown.filter((e) => isMarkdown(e.rel)).length;
      const tail = mdAll > mdShown
        ? `（Markdown 优先；Markdown 也只显示了 ${mdShown}/${mdAll} 份）`
        : '（Markdown 优先）';
      box.insertAdjacentHTML(
        'beforeend',
        `<div class="tree-empty">共 ${hits.length} 项，仅显示前 ${FILTER_LIMIT} 项${tail}</div>`
      );
    }
  } else {
    flatRows = flatten(buildTree(state.entries), 0, []);
    flatRows.forEach((r, i) => { r.idx = i; });
    focusIdx = Math.min(focusIdx, flatRows.length - 1);
    virtualOn = state.entries.length > VIRTUAL_THRESHOLD;
    if (virtualOn) {
      box.innerHTML =
        '<div data-role="top"></div><div data-role="rows"></div><div data-role="bottom"></div>';
      // 折叠 / 展开后总高度变了，滚动位置要夹回合法范围
      box.scrollTop = Math.min(keepScroll, Math.max(0, flatRows.length * ROW_H - box.clientHeight));
      paintWindow(box);
    } else {
      box.innerHTML = flatRows.length
        ? flatRows.map(rowHtml).join('')
        : '<div class="tree-empty">该收藏文件夹没有相关文件</div>';
    }
  }

  renderStat();
  highlightActive();
  syncSelected();
  syncSelectedDir();
}

/**
 * 文件被打开 / 激活时，展开它在树中的父目录链（仅本级 + 各级父目录，不含文件本身）。
 * 只做 add，不折叠用户手动关掉的其它目录；无变化时不重渲染。
 */
/** 把相对路径的父目录链加入 expanded；筛选态下树是扁平的，不重渲染。 */
function revealRel(rel) {
  if (!rel) return false;
  const parts = String(rel).split(/[\\/]/).slice(0, -1);
  if (!parts.length) return false;

  let key = '';
  let changed = false;
  for (const part of parts) {
    key = key ? key + '/' + part : part;
    const full = expKey(key);
    if (!expanded.has(full)) { expanded.add(full); changed = true; }
  }
  if (changed && !state.filter.trim()) renderTree();
  return changed;
}

export function revealActivePath() {
  const root = state.session.root;
  const active = state.session.active;
  if (!root || !active) return false;

  // 优先从已扫描的 entries 找相对路径；找不到（如文件在扫描外）则按 root 前缀推断
  const hit = state.entries.find((e) => samePath(e.path, active));
  let rel;
  if (hit) rel = hit.rel;
  else {
    const a = toFwdPath(active);
    const r = toFwdPath(root);
    // 必须带分隔符再比前缀：否则 C:/notes 会匹配到 C:/notes2/a.md
    if (a.toLowerCase().startsWith(r.toLowerCase() + '/')) rel = a.slice(r.length + 1);
  }
  return revealRel(rel);
}

/** 打开目录时展开第一份 md 所在的父目录链，让左树能看见文档（不打开正文）。 */
export function revealFirstEntry() {
  if (!state.session.root || !state.entries.length) return false;
  // 必须只挑 Markdown：扫描早已改为「全部文件」，entries 里还有代码 / 图片 / 二进制。
  // 不筛的话「第一名」可能是 .gitignore、.DS_Store、某张 png，展开的是它所在的目录，
  // 与「让左树看见文档」毫无关系——用户看到的就是「某个子文件夹莫名其妙自己展开了」。
  const mds = state.entries.filter((e) => isMarkdown(e.rel));
  if (!mds.length) return false;
  const first = [...mds].sort((a, b) =>
    baseName(a.rel).localeCompare(baseName(b.rel), 'zh-CN'))[0];
  return revealRel(first && first.rel);
}

export function highlightActive() {
  const box = $('#tree');
  if (!box) return;
  for (const n of box.querySelectorAll('[data-file]')) {
    n.classList.toggle('is-active', samePath(n.dataset.file, state.session.active));
  }
}

/** 同步单击选中态：只管 is-selected（纯状态标记，不铺背景），不碰 is-active（后者由活动文档决定）。 */
function syncSelected() {
  const box = $('#tree');
  if (!box) return;
  for (const n of box.querySelectorAll('[data-file]')) {
    n.classList.toggle('is-selected', !!selectedPath && samePath(n.dataset.file, selectedPath));
  }
}

/** 文件所在的最内层目录 key（相对 root，与 data-dir 同格式）；根级文件返回 null。 */
function parentDirKey(filePath) {
  const e = state.entries.find((x) => x.path === filePath);
  if (!e || !e.rel) return null;
  const i = e.rel.lastIndexOf('/');
  return i >= 0 ? e.rel.slice(0, i) : null;
}

/** 同步目录选中态：仅「当前展开的最内层目录」带 is-selected（边框 + 底色），单选。
 *  与文件行的 is-selected 分开：文件行不铺持久背景，目录行展开后移开鼠标仍保留。 */
function syncSelectedDir() {
  const box = $('#tree');
  if (!box) return;
  for (const n of box.querySelectorAll('[data-dir]')) {
    n.classList.toggle('is-selected', !!selectedDirKey && n.dataset.dir === selectedDirKey);
  }
}

/* ── 键盘导航（PRD 4.3 / DEV 7.22） ───────────────────────
   鼠标能做的四件事（上下移动、展开/折叠、打开文档）键盘都要能做。
   焦点用「第几行」表示而不是记住 DOM 节点：树每次渲染都换节点，
   记节点等于每次点开一个目录就把键盘焦点弄丢。 */

/** 当前活动文档在 flatRows 里的位置，用作首次进入树时的落点。 */
function activeRowIndex() {
  const i = flatRows.findIndex((r) => r.type === 'file' && samePath(r.path, state.session.active));
  return i >= 0 ? i : 0;
}

/**
 * 把键盘焦点移到第 i 行。虚拟列表里目标行可能还没渲染，
 * 先把滚动位置挪到它附近、重绘窗口，再取节点。
 */
function focusRow(i) {
  const box = $('#tree');
  if (!box || !flatRows.length) return;
  const idx = Math.max(0, Math.min(flatRows.length - 1, i));
  focusIdx = idx;

  if (virtualOn) {
    const top = idx * ROW_H;
    const viewTop = box.scrollTop;
    const viewH = box.clientHeight || ROW_H * 20;
    if (top < viewTop || top + ROW_H > viewTop + viewH) {
      box.scrollTop = Math.max(0, top - Math.floor(viewH / 2));
      paintWindow(box);
    }
  }

  const el = box.querySelector(`[data-idx="${idx}"]`);
  if (!el) return;
  clearFocusRing();
  el.classList.add('is-focus');
  try { el.focus({ preventScroll: true }); } catch { el.focus(); }
}

function clearFocusRing() {
  const box = $('#tree');
  if (box) for (const n of box.querySelectorAll('.tnode.is-focus')) n.classList.remove('is-focus');
}

/** 展开 / 折叠某个目录。withFocus=true 时（键盘导航）保持焦点停在它身上；
 *  鼠标点击传 false，由目录选中态的 is-selected 表达边框 + 底色，不混用键盘焦点框。 */
function toggleDir(key, open, withFocus = true) {
  const k = expKey(key);
  if (open) expanded.add(k);
  else expanded.delete(k);
  renderTree();
  if (withFocus) {
    const idx = flatRows.findIndex((r) => r.type === 'dir' && r.key === key);
    if (idx >= 0) focusRow(idx);
  }
}

function onTreeKey(e) {
  if (!flatRows.length) return;
  const row = e.target.closest ? e.target.closest('.tnode') : null;
  const cur = row ? Number(row.dataset.idx) : focusIdx;
  const r = flatRows[cur];

  if (e.key === 'ArrowDown') { e.preventDefault(); focusRow(cur + 1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); focusRow(cur - 1); }
  else if (e.key === 'Home') { e.preventDefault(); focusRow(0); }
  else if (e.key === 'End') { e.preventDefault(); focusRow(flatRows.length - 1); }
  else if (e.key === 'ArrowRight') {
    if (!r) return;
    e.preventDefault();
    // 目录：展开；已展开（或文件）：下移一行
    if (r.type === 'dir' && !r.open) {
      selectedDirKey = r.key;
      toggleDir(r.key, true);
    } else focusRow(cur + 1);
  } else if (e.key === 'ArrowLeft') {
    if (!r) return;
    e.preventDefault();
    if (r.type === 'dir' && r.open) {
      selectedDirKey = null;
      toggleDir(r.key, false);
    } else {
      // 文件 / 已折叠目录：跳到它的父目录行（往上找第一个层级更浅的目录）
      let i = cur - 1;
      while (i >= 0 && !(flatRows[i].type === 'dir' && flatRows[i].depth < r.depth)) i -= 1;
      if (i >= 0) focusRow(i);
    }
  } else if (e.key === 'Enter' || e.key === ' ') {
    if (!r) return;
    e.preventDefault();
    if (r.type === 'dir') {
      const willOpen = !r.open;
      selectedDirKey = willOpen ? r.key : null;
      toggleDir(r.key, willOpen);
    } else {
      selectedPath = r.path;
      selectedDirKey = parentDirKey(r.path);
      if (!openOrWarn(r.path)) return;
      openTab(r.path);
    }
  }
}

/* ── 整栏收起 / 展开 + 宽度 ─────────────────────────────── */

export function applyTreeWidth() {
  const sb = $('#sidebar');
  if (sb) sb.style.setProperty('--tree-w', state.settings.treeWidth + 'px');
}

export function setCollapsed(v, instant = false) {
  state.settings.treeCollapsed = !!v;
  const sb = $('#sidebar');
  const btn = $('#btn-tree');
  if (sb) {
    // instant 仅用于启动按存档恢复：首帧 HTML 预置收起，存档若为展开则禁过渡瞬时切到展开
    if (instant) sb.classList.add('no-transition');
    sb.classList.toggle('is-collapsed', state.settings.treeCollapsed);
    if (instant) {
      void sb.offsetWidth;   // 强制同步布局，让无过渡状态先落地
      sb.classList.remove('no-transition');
    }
  }
  if (btn) {
    btn.classList.toggle('is-off', state.settings.treeCollapsed);
    btn.title = state.settings.treeCollapsed
      ? '展开目录树（Ctrl+B）'
      : '收起目录树（Ctrl+B）';
    // 展开用竖线在右的图标，收起换成同一图标竖线在左的镜像版
    const use = btn.querySelector('use');
    if (use) use.setAttribute('href', state.settings.treeCollapsed ? '#i-tree-collapsed' : '#i-tree');
  }
  saveState();
}

function initSplitter() {
  const sp = $('#splitter');
  const sb = $('#sidebar');
  if (!sp || !sb) return;
  sp.addEventListener('pointerdown', (e) => {
    const startX = e.clientX;
    const startW = state.settings.treeWidth;
    sp.classList.add('is-drag');
    try { sp.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }

    const move = (ev) => {
      const w = Math.min(TREE_W_MAX, Math.max(TREE_W_MIN, startW + ev.clientX - startX));
      state.settings.treeWidth = w;
      sb.style.setProperty('--tree-w', w + 'px');
    };
    const up = () => {
      sp.classList.remove('is-drag');
      sp.removeEventListener('pointermove', move);
      sp.removeEventListener('pointerup', up);
      saveState();
    };
    sp.addEventListener('pointermove', move);
    sp.addEventListener('pointerup', up);
  });
}

/* ── 筛选 ───────────────────────────────────────────────── */

/** 同步筛选框右侧图标：有输入时是 ✕（可点清空），空框时是漏斗（仅作提示）。 */
function syncFilterIcon() {
  const filter = $('#filter');
  const ico = $('#filter-ico');
  if (!filter || !ico) return;
  const has = filter.value.length > 0;
  const use = ico.querySelector('use');
  if (use) use.setAttribute('href', has ? '#i-close' : '#i-filter');
  ico.classList.toggle('is-clear', has);
  ico.title = has ? '清空筛选' : '筛选';
}

/** 清掉筛选词（换根目录时调用）：不动展开状态，只把筛选收回去。 */
function clearFilter() {
  const f = $('#filter');
  if (f && f.value) f.value = '';
  state.filter = '';
  syncFilterIcon();
}

export function initTree() {
  measureRowHeight();   // 虚拟列表行高对齐 CSS --row-h
  const box = $('#tree');
  if (box) {
    // 单击只选中、双击才打开：阅读器不是编辑器，不引入预览态。
    // 单击不改 active、不读盘，只给一行视觉反馈；双击序列里的第二次 click 也走这里，重复选中无害。
    box.addEventListener('click', (e) => {
      const dir = e.target.closest('[data-dir]');
      if (dir) {
        const key = dir.dataset.dir;
        const willOpen = !expanded.has(expKey(key));
        // 展开时该目录获得选中态（边框 + 底色）；折叠时清空，不回退到父目录
        selectedDirKey = willOpen ? key : null;
        clearFocusRing();
        toggleDir(key, willOpen, false);
        return;
      }
      const f = e.target.closest('[data-file]');
      if (f) {
        selectedPath = f.dataset.file;
        // 文件行不铺持久背景，但它所在的最内层已展开目录保持选中态
        selectedDirKey = parentDirKey(f.dataset.file);
        clearFocusRing();
        syncSelected();
        syncSelectedDir();
      }
    });
    box.addEventListener('dblclick', (e) => {
      const f = e.target.closest('[data-file]');
      if (f && openOrWarn(f.dataset.file)) openTab(f.dataset.file);
    });
    box.addEventListener('keydown', onTreeKey);
    // Tab 进来先落到当前文档那一行；没有活动文档就落到第一行
    box.addEventListener('focus', () => {
      if (document.activeElement === box) focusRow(focusIdx >= 0 ? focusIdx : activeRowIndex());
    });
  }

  if (box) {
    const repaint = () => {
      if (!virtualOn || rafPending) return;
      rafPending = true;
      requestAnimationFrame(() => {
        rafPending = false;
        paintWindow(box);
      });
    };
    box.addEventListener('scroll', repaint, { passive: true });
    window.addEventListener('resize', repaint);
  }

  const filter = $('#filter');
  const filterIco = $('#filter-ico');
  if (filter) {
    syncFilterIcon();   // 首帧就与输入框实际内容对齐（会话恢复不带筛选，但 DOM 可能是浏览器填的）
    filter.addEventListener('input', () => {
      state.filter = filter.value;
      syncFilterIcon();
      renderTree();
    });
    if (filterIco) {
      // mousedown 阻止默认，避免点击图标时输入框先失焦
      filterIco.addEventListener('mousedown', (e) => e.preventDefault());
      filterIco.addEventListener('click', () => {
        if (!filter.value) return;
        filter.value = '';
        state.filter = '';
        syncFilterIcon();
        renderTree();
        filter.focus();
      });
    }
  }

  initSplitter();
}
