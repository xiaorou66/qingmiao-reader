// 目录树（PRD 4.3 / DEV 7.7）：构建、渲染、筛选、统计、整栏收起与宽度拖拽。

import { state, saveState, isBuiltin, TREE_W_MIN, TREE_W_MAX } from './state.js';
import { scanDir, errText } from './ipc.js';
import { openTab } from './tabs.js';
import { $, esc, icon, fmtSize, toast, baseName, toFwdPath, samePath, toDisplayPath, relDirName } from './dom.js';
import { syncFavIcons } from './favorites.js';   // 路径栏收藏星标随目录树重渲染一起同步

const FILTER_LIMIT = 300;          // 扁平筛选结果上限（PRD 4.3）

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

/**
 * 文件夹展开状态：默认全折叠，只有用户点开过 / 当前文件所在的目录才展开。
 * 仅存内存（不写 state.json），重启即回到全折叠。
 * key = 根目录 + '|' + 相对路径，避免不同根目录下同名子目录串味。
 */
const expanded = new Set();
const expKey = (key) => (state.session.root || '') + '|' + key;

export async function loadFolder(rawRoot) {
  // 这里是路径写法的唯一收口：root 与每一条 entry.path 都在此处统一成正斜杠。
  // 后端 scan_dir 交回的是 Windows 原生分隔符，而标签、最近打开、启动参数都是正斜杠，
  // 若不收口，同一个文件会因写法不同被当成两个（开两个标签、左树不高亮、最近打开重复）。
  const root = toFwdPath(rawRoot);
  // 换根 vs 刷新：换根时筛选词必须清掉，否则新目录看起来是空的（其实是上一轮的筛选还在）
  const rootChanged = !samePath(root, state.session.root);
  let resp;
  try {
    resp = await scanDir(root);
  } catch (e) {
    toast('无法扫描文件夹：' + errText(e), 'warn');
    return false;
  }
  // 这一轮扫描被后来的扫描取代（用户连续换了两个目录）：结果属于旧目录，
  // 直接丢弃。否则慢的那次后到，会把新目录的树覆盖成旧目录的文件列表。
  if (resp.cancelled) return false;
  state.session.root = root;
  if (rootChanged) clearFilter();
  state.entries = (resp.entries || []).map((e) => ({ ...e, path: toFwdPath(e.path) }));
  state.skippedDirs = resp.skipped_dirs || 0;
  state.truncated = !!resp.truncated;
  // 展开状态按 root 前缀隔离，切目录不清空；重启后内存自然重置为全折叠
  renderTree();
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

/** 自底向上统计每个目录（含所有子目录）的 md 篇数，挂到节点 count 上。 */
function countDocs(node) {
  let n = node.files.length;
  for (const d of node.dirs.values()) n += countDocs(d);
  node.count = n;
  return n;
}

/* ── 渲染 ───────────────────────────────────────────────── */

function fileRow(name, path, right, depth, idx) {
  return (
    `<div class="tnode is-file" role="treeitem" tabindex="-1" data-idx="${idx}" data-file="${esc(path)}" ` +
    `style="padding-left:${8 + depth * 14}px">` +
    `<span class="tw"></span>` +
    `<span class="tname">${esc(name)}</span>` +
    (right ? `<span class="tpath">${esc(right)}</span>` : '') +
    `</div>`
  );
}

/** 一行 → HTML。目录与文件共用，保证两条渲染路径的 DOM 完全一致。
 *  data-idx 是这一行在 flatRows 里的下标：键盘导航靠它把「第 n 行」变回 DOM 节点，
 *  虚拟列表里只有窗口内的行存在，也必须能按同一套下标定位。 */
function rowHtml(r) {
  const base = `role="treeitem" tabindex="-1" data-idx="${r.idx}" style="padding-left:${8 + r.depth * 14}px"`;
  if (r.type === 'dir') {
    const count = r.count
      ? `<span class="tcount" title="含子目录共 ${r.count} 篇 Markdown 文档">(${r.count})</span>`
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
    out.push({ type: 'dir', key: d.key, name: d.name, depth, open, count: d.count });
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
  el.innerHTML =
    `本目录有 ${state.entries.length} 份文件，共 ${fmtSize(total)}` +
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
    const shown = hits.slice(0, FILTER_LIMIT);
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
      box.insertAdjacentHTML(
        'beforeend',
        `<div class="tree-empty">共 ${hits.length} 项，仅显示前 ${FILTER_LIMIT} 项</div>`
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
  const first = [...state.entries].sort((a, b) =>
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

/** 同步单击选中态：只管 is-selected，不碰 is-active（后者由活动文档决定）。 */
function syncSelected() {
  const box = $('#tree');
  if (!box) return;
  for (const n of box.querySelectorAll('[data-file]')) {
    n.classList.toggle('is-selected', !!selectedPath && samePath(n.dataset.file, selectedPath));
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
  for (const n of box.querySelectorAll('.tnode.is-focus')) n.classList.remove('is-focus');
  el.classList.add('is-focus');
  try { el.focus({ preventScroll: true }); } catch { el.focus(); }
}

/** 展开 / 折叠某个目录并保持键盘焦点停在它身上（重渲染后按下标找回）。 */
function toggleDir(key, open) {
  const k = expKey(key);
  if (open) expanded.add(k);
  else expanded.delete(k);
  renderTree();
  const idx = flatRows.findIndex((r) => r.type === 'dir' && r.key === key);
  if (idx >= 0) focusRow(idx);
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
    if (r.type === 'dir' && !r.open) toggleDir(r.key, true);
    else focusRow(cur + 1);
  } else if (e.key === 'ArrowLeft') {
    if (!r) return;
    e.preventDefault();
    if (r.type === 'dir' && r.open) toggleDir(r.key, false);
    else {
      // 文件 / 已折叠目录：跳到它的父目录行（往上找第一个层级更浅的目录）
      let i = cur - 1;
      while (i >= 0 && !(flatRows[i].type === 'dir' && flatRows[i].depth < r.depth)) i -= 1;
      if (i >= 0) focusRow(i);
    }
  } else if (e.key === 'Enter' || e.key === ' ') {
    if (!r) return;
    e.preventDefault();
    if (r.type === 'dir') toggleDir(r.key, !r.open);
    else {
      selectedPath = r.path;
      openTab(r.path);
    }
  }
}

/* ── 整栏收起 / 展开 + 宽度 ─────────────────────────────── */

export function applyTreeWidth() {
  const sb = $('#sidebar');
  if (sb) sb.style.setProperty('--tree-w', state.settings.treeWidth + 'px');
}

export function setCollapsed(v) {
  state.settings.treeCollapsed = !!v;
  const sb = $('#sidebar');
  const btn = $('#btn-tree');
  if (sb) sb.classList.toggle('is-collapsed', state.settings.treeCollapsed);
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
        toggleDir(dir.dataset.dir, !expanded.has(expKey(dir.dataset.dir)));
        return;
      }
      const f = e.target.closest('[data-file]');
      if (f) {
        selectedPath = f.dataset.file;
        syncSelected();
      }
    });
    box.addEventListener('dblclick', (e) => {
      const f = e.target.closest('[data-file]');
      if (f) openTab(f.dataset.file);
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
