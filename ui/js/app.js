// 入口：启动序列、顶栏、面板、快捷键、链接拦截。
// 启动序列（PLAN 3.11）：读 state.json → 恢复上次文件夹与已开标签 → 渲染 → 恢复位置；
// 无会话记录则进空状态。

import {
  state, loadState, saveState, flushState, persistNow, removeRecent, clearRecent,
  readPositions, resetSettings, hooks, isBuiltin, clearNetAllowed,
  FONT_SIZE_OPTS, LINE_HEIGHT_OPTS, NET_OPTS,
} from './state.js';
import { pickFolder, pickFile, openExternal, openCacheDir, errText, fileStat, errKind, takeStartupPath, takeStartupRejected } from './ipc.js';
import { isMarkdownHref, isMediaHref, isImage, isMedia, isPdf, isMind, isTextTab, isCode, isPlain, isOpenable, isOffice } from './filetypes.js';
import { log, errMsg, initLog, swallow } from './log.js';
import {
  initTheme, applyTheme, renderThemePanel, setTheme,
  setFontSize, setLineHeight, setDocFont,
} from './theme.js';
import { DOC_FONTS, fontName, fontStack } from './fonts.js';
import {
  loadFolder, initTree, renderTree, renderStat, setCollapsed, applyTreeWidth, highlightActive,
  revealActivePath, revealFirstEntry, syncRootClear, refreshFolder,
} from './tree.js';
import { activateTab, closeTab, cycleTab, initTabs, renderTabs, findTab, openTab, openHelpPage, closeAllTabs, reopenClosedTab } from './tabs.js';
import { renderHelpPanel, initDevMode } from './help.js';
import { initFavorites, renderFavoritesPanel } from './favorites.js';
import { refreshActive, initRefresh, syncRefreshBtn } from './refresh.js';
import { recordNow, initPositionRecorder, cleanupOrphans, clearPositions } from './position.js';
import { showEmpty, renderEmpty } from './empty.js';
import { initNetBar, updateNetBar } from './netguard.js';
import { initOutline, applyOutline, setOutline } from './outline.js';
import { initSearch, openSearch } from './search.js';
import { initFolderSearch, closeFolderSearch } from './filesearch.js';
import { initDiagram } from './diagram.js';
import { initLightbox, closeLightbox } from './lightbox.js';
import { initWatch, rewatchAll } from './watch.js';
import { initDragDrop } from './dragdrop.js';
import { resolveLocalPath } from './render.js';
import { $, esc, toast, confirmDialog, officeDialog, hideErrBar, toFwdPath, samePath, toDisplayPath, safeDecode, dirName, baseName } from './dom.js';
import { scrollToAnchor } from './anchorscroll.js';
import { initBackToTop } from './backtotop.js';

/* ── 打开文件夹 / 打开文件 ──────────────────────────────── */

async function chooseFolder() {
  let dir;
  try {
    dir = await pickFolder();
  } catch (e) {
    toast('无法打开文件夹选择框：' + errText(e), 'warn');
    return;
  }
  if (!dir) return;
  await openFolder(dir);
}

/** 打开单个文件：以它所在目录为根加载左树，再打开这份文档。返回是否真的打开了。 */
async function openFileWithRoot(file) {
  const norm = toFwdPath(file);
  // 类型闸门放在这个总入口：调用方里 openIncoming / commitRootPath / 拖入都已先判过
  // isOpenable，但**文件对话框**只靠过滤器管「显示」、不管「校验」——用户在对话框里
  // 手打文件名仍能返回任意路径。不拦的话 .zip 会被 readText 读成乱码再当 markdown 渲染。
  if (!isOpenable(norm)) {
    if (isOffice(norm)) await officeDialog(norm);
    else toast('不支持打开该文件类型：' + baseName(norm), 'warn');
    return false;
  }
  const dir = dirName(norm);
  // 先过打开闸门（超限 / 取消 / 标签上限），成功才加载目录。
  // 以前先 loadFolder 再 openTab：拖入一个 >200MB 的视频被拒后，左树与顶栏路径
  // 却已经切到了它所在的目录，看起来像「目录换了、文件没开」。
  // 成功时 activateTab 会按标签的 root 触发 loadFolder，把左树与路径切到 dir。
  const opened = await openTab(norm, dir);   // activateTab 内记录最近打开的文件
  if (!opened) return false;
  cleanupOrphans(dir, state.entries);
  hideErrBar();
  saveState();
  return true;
}

async function chooseFile() {
  let file;
  try {
    file = await pickFile();
  } catch (e) {
    toast('无法打开文件选择框：' + errText(e), 'warn');
    return;
  }
  if (!file) return;
  await openFileWithRoot(file);
}

/** 用户主动打开文件或文件夹时同步展开目录栏；已展开则不动，避免多余写盘。 */
function expandTreeOnOpen() {
  if (state.settings.treeCollapsed) setCollapsed(false);
}

async function openFolder(dir) {
  const ok = await loadFolder(dir);
  if (!ok) return false;
  expandTreeOnOpen();
  // 打开文件夹不再记入「最近打开」（那里现在是文件列表）；文档由 activateTab 记录
  cleanupOrphans(dir, state.entries);
  hideErrBar();
  if (state.session.active && findTab(state.session.active)) {
    await activateTab(state.session.active, false);
  } else {
    updateNetBar();
    renderTabs();
    revealFirstEntry();
    showEmpty();
  }
  saveState();
  return true;
}

/**
 * 第二实例转发：程序已经开着时又双击了一份 `.md`，单实例插件拦下第二个进程，
 * 后端把路径 emit 过来。没有这个监听，用户体验就是「窗口跳到前台、文件没打开」。
 *
 * boot 完成前不处理：后端把同一条路径也存进了 PendingOpen，由 boot 末尾统一取走，
 * 免得同一份文件被开两次、或与会话恢复抢顺序。
 */
let bootReady = false;

function listenOpenPath() {
  const EV = window.__TAURI__ && window.__TAURI__.event;
  if (!EV || typeof EV.listen !== 'function') return;
  EV.listen('open-path', (e) => {
    const p = e && e.payload;
    if (!p || !bootReady) return;
    // 处理完立刻取走后端存的那份兜底记录（取走即清空）。
    // 留着它，下次冷启动会把它当启动参数：会话恢复被跳过，窗口里只开这一份（见 A3）。
    takeStartupPath().catch(() => {});
    log.info('boot', `第二实例转发路径 ${p}`);
    openIncoming(p).catch((err) => {
      log.warn('boot', '打开转发路径失败 ' + errMsg(err));
      toast('无法打开：' + errText(err), 'warn');
    });
  });

  // 不支持的类型同样要给出提示：否则用户只看到窗口跳到前台、文件没开也没说为什么。
  EV.listen('open-path-rejected', (e) => {
    const p = e && e.payload;
    if (!p || !bootReady) return;
    takeStartupRejected().catch(() => {});
    log.info('boot', `第二实例转发的不支持路径 ${p}`);
    notifyRejected(p).catch((err) => {
      log.warn('boot', '提示不支持类型失败 ' + errMsg(err));
    });
  });
}

/**
 * 提示「这份文件打不开」：后端已判定路径真实存在但类型不支持
 * （右键 → 打开方式 → 轻瞄）。判定口径在后端，这里只负责把原因说出来，不再尝试打开。
 */
async function notifyRejected(rawPath) {
  const p = toFwdPath(rawPath);
  if (!p) return;
  if (isOffice(p)) {
    await officeDialog(p);
    return;
  }
  toast(`不支持打开「${baseName(p)}」；轻瞄专注查看 Markdown、PDF、脑图、代码、图片与音视频`, 'warn', 4000);
}

/**
 * 打开外部传入的路径：双击 `.md`、命令行带参、第二实例转发都走这里。
 * 目录按文件夹打开；文件按「以所在目录为根」打开，与拖入行为保持一致。
 * 返回是否打开成功——启动参数失误时调用方要能落回会话恢复。
 */
async function openIncoming(rawPath) {
  const p = toFwdPath(rawPath);
  if (!p) return false;
  // 与文件关联 / 拖拽保持一致：Markdown、代码 / 配置与图片都按「以所在目录为根」打开
  if (isOpenable(p)) return openFileWithRoot(p);

  // 不带受支持后缀：用 file_stat 区分「文件夹」与「别的文件」（与拖拽同一套判定，
  // 它对目录返回 kind='not_a_file'，不需要新增命令）。
  try {
    await fileStat(p);
    if (isOffice(p)) await officeDialog(p);
    else toast('不支持该文件类型；轻瞄专注查看 Markdown、PDF、脑图、代码、图片与音视频', 'warn');
    return false;
  } catch (e) {
    if (errKind(e) === 'not_a_file') return openFolder(p);
    toast('无法打开：' + errText(e), 'warn');
    return false;
  }
}

async function openRecent(file) {
  // 先确认文件还在：不存在则提示并从列表移除（PRD 4.13）
  try {
    await fileStat(file);
  } catch {
    toast('最近打开的文件已不存在，已从列表移除', 'warn');
    removeRecent(file);
    renderEmpty();
    return;
  }
  await openFileWithRoot(file);
}

/* ── 面板 ───────────────────────────────────────────────── */

const PANEL_IDS = ['panel-theme', 'panel-settings', 'panel-help', 'panel-fav'];
const PANEL_FADE_MS = 300; // 与 styles.css 里 .panel 的 opacity 过渡时长一致

// 面板自动消失：鼠标移出后 3s 关闭；点击外部立即关闭（不等 3s）。
// 移回面板内取消计时。计时器只服务当前打开的面板，切换/关闭时一律清除。
let panelLeaveTimer = null;
function cancelPanelLeaveTimer() {
  if (panelLeaveTimer) { clearTimeout(panelLeaveTimer); panelLeaveTimer = null; }
}
function schedulePanelLeave() {
  cancelPanelLeaveTimer();
  panelLeaveTimer = setTimeout(() => {
    // 确认框还开着（如收藏夹的移除确认）时先不关面板：否则确认完列表已消失
    const m = $('#modal');
    if (m && !m.hidden) { schedulePanelLeave(); return; }
    closePanels();
  }, 3000);
}

// 渐隐关闭：先加 is-hiding 触发 300ms 淡出，播完再真正 hidden（display:none 无法过渡）。
// 每个面板各自记淡出计时器：切换面板时旧面板仍在淡出，不能被新面板的显示清掉。
const panelFadeTimers = new Map();
function showPanel(el) {
  if (!el) return;
  const t = panelFadeTimers.get(el);
  if (t) { clearTimeout(t); panelFadeTimers.delete(el); }
  // 先置透明起点（淡出结束时 is-hiding 已被移除），再显示并回流，最后移除类触发渐显
  el.classList.add('is-hiding');
  el.hidden = false;
  void el.offsetWidth;
  el.classList.remove('is-hiding');
}
function hidePanel(el) {
  if (!el || el.hidden || el.classList.contains('is-hiding')) return;
  el.classList.add('is-hiding');
  const t = setTimeout(() => {
    el.hidden = true;
    el.classList.remove('is-hiding');
    panelFadeTimers.delete(el);
  }, PANEL_FADE_MS);
  panelFadeTimers.set(el, t);
}

function togglePanel(which) {
  const el = $('#panel-' + which);
  if (!el) return;
  cancelPanelLeaveTimer();
  // 其它面板渐隐收起（各自独立计时，不互相打断）
  PANEL_IDS.forEach((id) => { if (id !== 'panel-' + which) hidePanel($(`#${id}`)); });
  const willShow = el.hidden || el.classList.contains('is-hiding');
  if (willShow) {
    if (which === 'theme') renderThemePanel();
    else if (which === 'settings') {
      // 重新打开面板时丢弃未应用的字体选择，避免下拉显示一个用户已忘记的暂存值
      pendingDocFont = null;
      fontPopOpen = false;
      renderSettingsPanel();
    } else if (which === 'fav') renderFavoritesPanel();
    else renderHelpPanel();
  }
  if (willShow) showPanel(el);
  else hidePanel(el);
  // 打开后若鼠标不在面板上（点在顶栏按钮），也启动 3s 计时
  if (willShow && !el.matches(':hover')) schedulePanelLeave();
}

function closePanels() {
  cancelPanelLeaveTimer();
  PANEL_IDS.forEach((id) => hidePanel($(`#${id}`)));
}

// 字体下拉的暂存值：选中不等于生效，必须点「应用字体」才写 state 并写盘。
// null 表示与已生效字体一致（无待应用改动）。
let pendingDocFont = null;
// 自定义下拉弹出层的展开状态（原生 select 弹出层无法定制分隔线/hover/阴影，故自绘）。
let fontPopOpen = false;

function seg(key, items, cur, cls = '', off = false) {
  return (
    `<span class="seg${cls ? ' ' + cls : ''}">` +
    items.map(([v, label]) =>
      `<button data-${key}="${v}"${off ? ' disabled' : ''} class="${String(v) === String(cur) ? 'is-on' : ''}">${esc(label)}</button>`
    ).join('') +
    `</span>`
  );
}

function renderSettingsPanel() {
  const p = $('#panel-settings');
  if (!p) return;
  const s = state.settings;
  // 当前标签用不到的设置项：置灰且不可点，但**绝不改 state.settings**——
  // 那是长期偏好，打开一张图 / 一份代码不该把它改掉（与大纲按钮同一口径）。
  //
  // 判定依据是 CSS 的实际作用范围，不是「看起来无关」：
  //  · 代码 / 配置视图走 #doc pre code —— line-height 固定 1.8、font-family: var(--font-mono) 写死，
  //    只有 font-size 是 .875em（相对正文字号），所以**字号仍有效**，行高与字体无效。
  //  · 纯文本视图（txt / rst / log / env / mdx）仍走代码视图，字号有效、字体跟随正文字体可调，
  //    行高固定（文档正文类 txt/rst/mdx 为 2，log/env 为 1.8）；网络策略无效。CSS 见 #doc .code-view.is-plain code。
  //  · 图片 / 音视频 / PDF / 脑图查看器在独立的 #imgview / #mediaview / #pdfview / #mindview 容器里，
  //    不在 #doc 内，四项全部无效。它们也都没有远程资源，网络策略自然无效。
  const active = state.session.active;
  const onImage = !!active && isImage(active);
  const onMedia = !!active && isMedia(active);
  const onPdf = !!active && isPdf(active);
  const onMind = !!active && isMind(active);
  const onCode = !!active && isCode(active);
  const onPlain = !!active && isPlain(active);
  const onViewer = onImage || onMedia || onPdf || onMind;
  const offSize = onViewer;
  const offLine = onViewer || onCode;
  const offFont = onViewer || (onCode && !onPlain);
  const offNet = onViewer || onCode;
  const WHY_IMG = '图片预览不受此项影响（切回 Markdown 文档后可调）';
  const WHY_MEDIA = '音视频播放不受此项影响（切回 Markdown 文档后可调）';
  const WHY_PDF = 'PDF 查看不受此项影响（切回 Markdown 文档后可调）';
  const WHY_MIND = '脑图查看不受此项影响（切回 Markdown 文档后可调）';
  const WHY_CODE = '代码 / 配置视图不受此项影响（切回 Markdown 文档后可调）';
  const WHY_PLAIN_LINE = '纯文本视图行高固定（切回 Markdown 文档后可调）';
  const WHY_PLAIN_NET = '纯文本视图不受此项影响（切回 Markdown 文档后可调）';
  // 置灰行整行压暗并带悬停说明；whyText 传空串表示这一行不加说明
  const prow = (off, whyText, cls = 'prow-typo') =>
    `<div class="${cls ? `prow ${cls}` : 'prow'}${off ? ' is-off' : ''}"${off && whyText ? ` title="${whyText}"` : ''}>`;
  const whyOf = (off, kind = '') => {
    if (!off) return '';
    if (onImage) return WHY_IMG;
    if (onMedia) return WHY_MEDIA;
    if (onPdf) return WHY_PDF;
    if (onMind) return WHY_MIND;
    if (onPlain) return kind === 'line' ? WHY_PLAIN_LINE : WHY_PLAIN_NET;
    return WHY_CODE;
  };
  // 字体下拉：系统组在前 → 细线分隔 → 打包组在后；当前选中取暂存值（未应用前不改 state）
  // 弹出层用自定义 DOM 而非原生 select——原生弹出层由系统渲染，分隔线/hover/阴影/主题色都无法定制。
  const shownFont = pendingDocFont || s.docFont;
  const fontOpts = (group) =>
    DOC_FONTS.filter((f) => f.group === group)
      .map((f) =>
        `<button type="button" class="font-opt${f.id === shownFont ? ' is-sel' : ''}" data-font-id="${f.id}" title="${esc(fontStack(f.id))}">` +
        `<span class="font-opt-name">${esc(f.name)}</span>` +
        `<span class="font-opt-check">✓</span></button>`
      ).join('');
  // 置灰时强制收起下拉：触发器已禁用，菜单若还开着就成了「点不到开关却能选值」的怪状态
  const menuOpen = fontPopOpen && !offFont;
  const fontRow =
    prow(offFont, whyOf(offFont, 'font')) +
    `<span class="plabel">字体</span>` +
    `<div class="font-select" data-font-select>` +
      `<button type="button" class="font-select-trigger" data-font-toggle${offFont ? ' disabled' : ''}>` +
        `<span class="font-select-value">${esc(fontName(shownFont))}</span>` +
        `<span class="font-select-arrow">▾</span>` +
      `</button>` +
      `<div class="font-menu"${menuOpen ? '' : ' hidden'}>` +
        fontOpts('system') +
        `<div class="font-menu-sep"></div>` +
        fontOpts('bundled') +
      `</div>` +
    `</div>` +
    `<button class="btn-apply" data-act="apply-font"${offFont || !pendingDocFont || pendingDocFont === s.docFont ? ' disabled' : ''}>应用字体</button>` +
    `</div>`;
  p.innerHTML =
    `<div class="psec"><h3>内容排版</h3>` +
    prow(offSize, whyOf(offSize)) +
    `<span class="plabel">字号</span>` +
    seg('fontsize', FONT_SIZE_OPTS, s.fontSize, '', offSize) +
    `</div>` +
    prow(offLine, whyOf(offLine, 'line')) +
    `<span class="plabel">行高</span>` +
    seg('lineheight', LINE_HEIGHT_OPTS, s.lineHeight, '', offLine) +
    `</div>` + fontRow +
    `</div>` +
    `<div class="psec"><h3>网络资源加载策略</h3>` +
    prow(offNet, whyOf(offNet, 'net'), '') +
    seg('netmode', NET_OPTS, s.net, 'seg-net', offNet) +
    `</div></div>` +
    `<div class="psec psec-sep"><h3>阅读效果重置</h3>` +
    `<div class="prow"><span class="plabel">全部设置恢复默认</span>` +
    `<button class="link-danger" data-act="reset-settings">恢复默认</button>` +
    `</div></div>` +
    `<div class="psec"><h3>阅读位置记忆</h3>` +
    `<div class="prow"><span class="plabel">已记录 ${Object.keys(readPositions()).length} 份</span>` +
    `<button class="link-danger" data-act="clear-pos">清除全部</button>` +
    `</div></div>`;
}

function initPanels() {
  const pt = $('#panel-theme');
  if (pt) {
    pt.addEventListener('click', async (e) => {
      const t = e.target.closest('[data-theme-id]');
      if (t) {
        const r = await setTheme(t.dataset.themeId);
        if (r.ok) {
          toast('已成功切换为' + r.name + '主题', 'ok');
        } else if (r.name) {
          // 主题已经生效，只是没存下来——说清楚，别让用户以为没切
          toast('主题已切换为' + r.name + '主题，但设置保存失败：' + r.err, 'warn', 3500);
        } else {
          toast('主题切换失败：' + r.err, 'warn', 3500);
        }
        return;
      }
    });
  }

  const ps = $('#panel-settings');
  if (ps) {
    ps.addEventListener('click', async (e) => {
      // 字体下拉：展开/收起弹出层（只切状态与 hidden，不重渲染，避免闪烁）
      const tog = e.target.closest('[data-font-toggle]');
      if (tog) {
        if (tog.disabled) return;   // 置灰行：合成事件仍会派发，disabled 只挡真人点击
        fontPopOpen = !fontPopOpen;
        const menu = tog.parentElement.querySelector('.font-menu');
        if (menu) menu.hidden = !fontPopOpen;
        return;
      }
      // 选字体：仅暂存（正文此刻不变），收起菜单并重渲染让「应用字体」亮起
      const opt = e.target.closest('[data-font-id]');
      if (opt) {
        // 触发器置灰时菜单不该开着；万一开着（面板切标签前就展开了），选项也必须一并拦住
        const trig = ps.querySelector('[data-font-toggle]');
        if (trig && trig.disabled) return;
        pendingDocFont = opt.dataset.fontId;
        fontPopOpen = false;
        // renderSettingsPanel 会同步重建 DOM，使 e.target 脱离文档树；
        // 若不拦住冒泡，document 的关闭监听会因 closest('.panel') 失配而误关整个面板。
        e.stopPropagation();
        renderSettingsPanel();
        return;
      }
      const fs = e.target.closest('[data-fontsize]');
      if (fs) {
        if (fs.disabled) return;
        const label = fs.textContent.trim();
        const r = await setFontSize(Number(fs.dataset.fontsize));
        renderSettingsPanel();
        if (r.ok) toast('已切换字号为 ' + label + 'px', 'ok');
        else toast('字号已切换为 ' + label + 'px，但设置保存失败：' + r.err, 'warn', 3500);
        return;
      }
      const lh = e.target.closest('[data-lineheight]');
      if (lh) {
        if (lh.disabled) return;
        const label = lh.textContent.trim();
        const r = await setLineHeight(Number(lh.dataset.lineheight));
        renderSettingsPanel();
        if (r.ok) toast('已切换行高为「' + label + '」', 'ok');
        else toast('行高已切换为「' + label + '」，但设置保存失败：' + r.err, 'warn', 3500);
        return;
      }
      const applyBtn = e.target.closest('[data-act="apply-font"]');
      if (applyBtn) {
        if (applyBtn.disabled) return;
        if (!pendingDocFont || pendingDocFont === state.settings.docFont) return;
        const r = await setDocFont(pendingDocFont);
        if (r.reason === 'font-load') {
          // 保留暂存值让「应用字体」继续可点（修好文件后可重试），正文保持原字体。
          renderSettingsPanel();
          toast('字体文件加载失败，已保持原字体：' + r.name, 'warn', 4000);
          return;
        }
        pendingDocFont = null;
        renderSettingsPanel();
        if (r.ok) toast('已应用字体「' + r.name + '」', 'ok');
        else toast('字体已切换为「' + r.name + '」，但设置保存失败：' + r.err, 'warn', 3500);
        return;
      }
      const net = e.target.closest('[data-netmode]');
      if (net) {
        if (net.disabled) return;   // 图片 / 代码标签下网络策略无效，置灰时不得写盘改偏好
        const label = net.textContent.trim();
        state.settings.net = net.dataset.netmode;
        // 策略变了，「本次放行」的旧承诺作废（否则用户切回「默认不加载」后刷新，资源仍然被放行）
        clearNetAllowed();
        renderSettingsPanel();
        updateNetBar();
        const r = await persistNow();
        // 网络策略对已渲染的文档不追溯，必须刷新才生效——这句必须带，否则用户以为立即生效
        if (r.ok) toast('已切换网络加载策略为「' + label + '」，刷新文档后生效', 'ok');
        else toast('网络加载策略已切换为「' + label + '」，但设置保存失败：' + r.err, 'warn', 3500);
        return;
      }
      if (e.target.closest('[data-act="clear-pos"]')) {
        const ok = await confirmDialog(
          '将清除全部阅读位置记录（不影响任何源文件）。',
          { okText: '确认清除', danger: true }
        );
        if (ok) {
          clearPositions();
          renderSettingsPanel();
          toast('已清除全部阅读位置', 'ok');
        }
      }
      if (e.target.closest('[data-act="reset-settings"]')) {
        const ok = await confirmDialog(
          '将主题、字号、行高、正文字体、目录宽度与折叠、大纲、网络策略全部恢复为默认值。',
          {
            okText: '恢复默认',
            danger: true,
            subText: '已在阅读的文档不受影响（网络策略对已打开文档不追溯，需刷新该文档才生效）。最近打开与阅读位置不会清除。',
          }
        );
        if (ok) {
          resetSettings();      // state.settings 复位 + 写入 state.json（防抖）
          pendingDocFont = null;  // 清掉未应用的字体暂存
          applyTheme();         // 主题 / 字号 / 行高 / 字体 → CSS 变量 + localStorage 镜像同步
          applyTreeWidth();     // 目录宽度
          setCollapsed(state.settings.treeCollapsed);  // 目录展开/折叠
          applyOutline();       // 大纲开关
          updateNetBar();       // 仅更新提示条；当前已渲染文档不动（按约定由用户自行刷新）
          renderThemePanel();   // 主题面板高亮同步
          renderSettingsPanel();
          toast('已恢复默认设置', 'ok');
        }
      }
    });
  }

  const ph = $('#panel-help');
  if (ph) {
    ph.addEventListener('click', (e) => {
      const b = e.target.closest('[data-help]');
      if (!b) return;
      // 开发构建才渲染的「缓存目录」入口：打开应用数据目录（其下含 logs / state.json），不是内置页
      if (b.dataset.help === 'cache') {
        closePanels();
        openCacheDir()
          .then((dir) => toast(`已在资源管理器中打开：${dir}`, 'ok', 3000))
          .catch((err) => toast(`打开缓存目录失败：${errText(err)}`, 'warn', 4000));
        return;
      }
      // 与主题/设置弹层统一：点选项后面板保持打开，可连续切换帮助页
      openHelpPage(b.dataset.help);
    });
  }

  // 三个面板统一：鼠标移入取消自动关闭倒计时，移出后 3s 关闭
  PANEL_IDS.forEach((id) => {
    const p = $(`#${id}`);
    if (!p) return;
    p.addEventListener('mouseenter', cancelPanelLeaveTimer);
    p.addEventListener('mouseleave', () => {
      if (!p.hidden && !p.classList.contains('is-hiding')) schedulePanelLeave();
    });
  });

  // 点击面板与顶栏按钮以外的地方关闭面板
  document.addEventListener('click', (e) => {
    // 兜底：面板内同步重渲染（字体选项/网络策略）会替换 DOM，使 e.target 脱离文档树；
    // 这属于面板内部操作而非外部点击，跳过关闭，避免面板被误关。
    if (!e.target.isConnected) return;
    // 字体下拉：点击菜单外、但仍在设置面板内时，只收起菜单（面板保持打开）
    if (fontPopOpen && !e.target.closest('[data-font-select]')) {
      fontPopOpen = false;
      const menu = $('#panel-settings .font-menu');
      if (menu) menu.hidden = true;
    }
    if (e.target.closest('.panel')) return;
    // 确认框内的点击属于「面板内操作的延续」，不当作点击外部关闭面板
    if (e.target.closest('#modal')) return;
    if (e.target.closest('#btn-theme') || e.target.closest('#btn-settings')
        || e.target.closest('#btn-help') || e.target.closest('#btn-fav')) return;
    closePanels();
    fontPopOpen = false;
  });
}

/* ── 顶栏 / 空状态 / 链接 / 快捷键 ──────────────────────── */

/* 顶栏路径可直接编辑：回车 / 点箭头打开目录或 .md 文档，Esc / 失焦还原。 */
function normalizePathInput(raw) {
  let p = String(raw || '').trim();
  // 资源管理器「复制文件地址」会带一对引号
  if (p.length >= 2 &&
      ((p[0] === '"' && p[p.length - 1] === '"') ||
       (p[0] === "'" && p[p.length - 1] === "'"))) {
    p = p.slice(1, -1).trim();
  }
  return p;
}

/* 输入路径 → 分流打开：
   - 文档 / 图片（isOpenable）→ 以所在目录为根加载左树 + 打开；路径框最终显示目录（不含文件名）
   - 其它路径 → 用 fileStat 区分：文件 = 不支持提示；not_a_file = 目录直接打开；
               其它错误（不存在等）= 交给 openFolder 走它既有的错误提示 */
async function commitRootPath(input) {
  const path = normalizePathInput(input.value);
  if (!path || samePath(path, state.session.root)) return;
  if (isOpenable(path)) {
    await openFileWithRoot(path);
    return;
  }
  try {
    await fileStat(path);
    // 确实是个文件，但不在可打开范围里：办公文档走专用引导，其余明确提示不支持
    if (isOffice(path)) await officeDialog(path);
    else toast('不支持该文件类型；轻瞄专注查看 Markdown、PDF、脑图、代码、图片与音视频', 'warn');
    return;
  } catch (e) {
    if (errKind(e) !== 'not_a_file') {
      // 路径不存在 / 读取失败：由 openFolder 弹既有错误，失败不改 root
      await openFolder(path);
      return;
    }
    // not_a_file = 目录，落到下面打开
  }
  // openFolder 内含 loadFolder + 最近打开 + 标签处理，失败会 toast 且不改 root
  await openFolder(path);
}

function initRootPathInput() {
  const input = $('#root-name');
  if (!input) return;
  input.addEventListener('focus', () => input.select());
  const submit = async () => { await commitRootPath(input); input.blur(); };
  input.addEventListener('keydown', async (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      await submit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      input.blur();
    }
  });
  // 箭头按钮：mousedown 阻止默认，避免 input 先失焦把值还原成旧 root；click 里提交后再主动 blur
  const go = $('#btn-go');
  if (go) {
    go.addEventListener('mousedown', (e) => e.preventDefault());
    go.addEventListener('click', submit);
  }
  // X 清除：仅在「没有任何文档标签打开」时可用 —— 有文档时路径框是文档所在目录，不可清
  // 判据与 tabs.js 文档计数一致：内置页（builtin:*）不算文档
  const clear = $('#root-clear');
  if (clear) {
    clear.addEventListener('mousedown', (e) => e.preventDefault());
    clear.addEventListener('click', () => {
      const hasDoc = state.session.tabs.some((t) => !isBuiltin(t.path));
      if (hasDoc || !state.session.root) return;
      state.session.root = null;
      state.entries = [];
      input.value = '';
      renderTree();
      updateNetBar();
      saveState();
      log.info('app', '清除当前路径与左树（无文档打开时）');
    });
  }
  // 失焦统一以真实 root 为准：成功则显示新路径（目录），失败 / 取消则还原
  // 显示用原生写法（反斜杠），内部仍以正斜杠为准，回车提交时再统一。
  // 但**切到别的软件**（窗口失焦）时不能还原：用户可能先粘好目录、再去别处复制
  // 文件名回来接着粘——这里用 setTimeout 把判断推到焦点状态落定之后，窗口仍在前台
  // 才还原；窗口已失焦就保留输入内容。Esc / 提交后的 blur 在前台，照常还原。
  input.addEventListener('blur', () => {
    setTimeout(() => {
      if (!document.hasFocus()) return;
      if (document.activeElement === input) return;
      input.value = toDisplayPath(state.session.root);
    }, 0);
  });
}

function initTopbar() {
  const bTree = $('#btn-tree');
  if (bTree) bTree.addEventListener('click', () => setCollapsed(!state.settings.treeCollapsed));
  const bFolder = $('#btn-open');
  if (bFolder) bFolder.addEventListener('click', chooseFolder);
  const bFile = $('#btn-file');
  if (bFile) bFile.addEventListener('click', chooseFile);
  const bSearch = $('#btn-search');
  if (bSearch) bSearch.addEventListener('click', () => {
    if (state.session.active && isTextTab(state.session.active)) openSearch();
  });
  const bRefresh = $('#btn-refresh');
  if (bRefresh) bRefresh.addEventListener('click', () => { refreshActive(true, true).catch(swallow('refresh', '按钮刷新文档异常：')); });
  const bRefreshTree = $('#btn-refresh-tree');
  if (bRefreshTree) bRefreshTree.addEventListener('click', () => { refreshFolder().catch(swallow('tree', '按钮刷新目录异常：')); });
  const bFav = $('#btn-fav');
  if (bFav) bFav.addEventListener('click', (e) => { e.stopPropagation(); togglePanel('fav'); });
  const bTheme = $('#btn-theme');
  if (bTheme) bTheme.addEventListener('click', (e) => { e.stopPropagation(); togglePanel('theme'); });
  const bSet = $('#btn-settings');
  if (bSet) bSet.addEventListener('click', (e) => { e.stopPropagation(); togglePanel('settings'); });
  const bHelp = $('#btn-help');
  if (bHelp) bHelp.addEventListener('click', (e) => { e.stopPropagation(); togglePanel('help'); });
  initRootPathInput();
}

function initEmpty() {
  const empty = $('#empty');
  if (!empty) return;
  empty.addEventListener('click', async (e) => {
    const rec = e.target.closest('[data-recent]');
    if (rec) { await openRecent(rec.dataset.recent); return; }
    const act = e.target.closest('[data-act]');
    if (!act) return;
    if (act.dataset.act === 'open-file') chooseFile();
    else if (act.dataset.act === 'clear-recent') { clearRecent(); renderEmpty(); }
  });
}

/** 所有链接点击一律 preventDefault —— 否则 WebView2 会直接导航离开应用（PLAN 3.11）。 */
function initLinks() {
  const doc = $('#doc');
  if (!doc) return;
  const handler = (e) => {
    const a = e.target.closest('a');
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href') || '';

    // 协议相对地址（`//host/path`）在本地页面里会被解析成 file://，先补全协议再交出去。
    // netguard 已把这类资源当远程拦下，这里处理的是 <a> 点击。
    const abs = /^\/\//.test(href) ? 'https:' + href : href;
    if (/^(https?:|mailto:)/i.test(abs)) {
      openExternal(abs).catch((err) => toast('无法打开链接：' + errText(err), 'warn'));
      return;
    }
    if (href.startsWith('#')) {
      scrollToAnchor(safeDecode(href.slice(1)));
      return;
    }
    if (isMarkdownHref(href)) {
      // 文档间链接：应用内跳转（PRD 4.5）
      const [rel, anchor] = href.split('#');
      const cur = state.session.active;
      if (!cur) return;
      const abs = resolveLocalPath(cur, rel);
      const hit = state.entries.find((en) => samePath(en.path, abs));
      if (!hit) {
        toast('未在当前文件夹中找到：' + abs, 'warn');
        return;
      }
      openTab(hit.path).then(() => {
        if (!anchor) return;
        scrollToAnchor(safeDecode(anchor));
      });
      return;
    }
    if (isMediaHref(href)) {
      // 本地音视频链接：在媒体标签里打开。不再要求命中目录树——视频常在子目录里，
      // 文件不存在时由 openTab 的 fileStat 报错。
      const rel = href.split('#')[0];
      const cur = state.session.active;
      if (!cur) return;
      openTab(resolveLocalPath(cur, rel)).catch((e) => toast('无法打开音视频：' + errText(e), 'warn'));
      return;
    }
    toast('已拦截链接：' + href, 'warn');
  };
  doc.addEventListener('click', handler);
  doc.addEventListener('auxclick', handler);

  // 表单提交 = 整页导航，会把标签与会话一起丢掉（WebView2 里表现为阅读区变空白）。
  // 远程 action 已在 netguard 摘掉，这里是本地 action 与 JS 触发的提交的兜底。
  doc.addEventListener('submit', (e) => {
    e.preventDefault();
    toast('文档中的表单不会提交', 'warn');
  }, true);
}

/** 焦点是否在可输入元素里（筛选框 / 路径框 / 搜索框 / 自定义下拉）。 */
function isTypingTarget(el) {
  if (!el || !el.tagName) return false;
  const tag = el.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable === true;
}

function initShortcuts() {
  // 屏蔽 WebView2/Chromium 内核的原生右键菜单（返回/刷新/另存为/打印/共享/截图/检查）。
  // 标签栏自有右键菜单由 tabs.js 在 #tabs 上单独处理：事件先在 #tabs 冒泡、弹出应用菜单，
  // 再到 document 被阻止默认行为——只压掉内核菜单，不影响已弹出的应用菜单。
  document.addEventListener('contextmenu', (e) => e.preventDefault());

  // 正文复制反馈（md / 文本 / 代码 / 配置）：PDF 文字层的同类提示在 pdfview.js 里，
  // 两者判定范围互斥、不会双弹；代码块/图表的「复制」按钮走 clipboard API，不触发 copy 事件。
  document.addEventListener('copy', () => {
    const sel = window.getSelection();
    const doc = $('#doc');
    if (!sel || sel.isCollapsed || !doc) return;
    if (!sel.anchorNode || !doc.contains(sel.anchorNode)) return;
    if (!sel.toString().trim()) return;
    toast('已复制', 'ok');
  });

  document.addEventListener('keydown', (e) => {
    // 在输入框里打字时不抢应用级快捷键：否则 Ctrl+W / B / O / R 会一边打字一边关标签、
    // 收目录树、弹对话框，用户根本拦不住。Escape 例外——它本来就是「退出当前上下文」，
    // 输入框里同样需要（清筛选、关面板、关灯箱）。F5 也例外：它不是打字会误触的组合键，
    // 焦点停在筛选框 / 搜索框时按它，用户期待的仍是刷新当前文档。
    if (e.key !== 'Escape' && e.key !== 'F5' && isTypingTarget(e.target)) return;
    const ctrl = e.ctrlKey || e.metaKey;
    const k = (e.key || '').toLowerCase();

    if (ctrl && k === 'o') { e.preventDefault(); chooseFile(); }
    else if (ctrl && k === 'b') { e.preventDefault(); setCollapsed(!state.settings.treeCollapsed); }
    else if (ctrl && k === 'f') {
      e.preventDefault();
      // 图片 / 音视频标签没有可搜文本：与置灰的搜索按钮保持一致，不开搜索栏
      if (state.session.active && isTextTab(state.session.active)) {
        // 取内容区选中文字预填：必须在 openSearch 之前读，focus 输入框会清掉文档选区。
        // 仅认 #doc 内、非空、单行且不过长的选区，避免筛选框/搜索框的选中被误带入。
        let query = '';
        const sel = window.getSelection();
        const doc = $('#doc');
        if (sel && !sel.isCollapsed && doc && sel.anchorNode && doc.contains(sel.anchorNode)) {
          const text = sel.toString().trim();
          if (text && text.length <= 120 && !/[\r\n]/.test(text)) query = text;
        }
        // 带选中文字时预填搜索框；无论有无选中，都定位到首个命中处。
        openSearch(query);
      }
    }
    else if (ctrl && e.key === '\\') {
      e.preventDefault();
      // 图片 / 音视频 / 代码标签下不响应：setOutline 会写盘改掉长期偏好，而这些标签的大纲栏是强制收起的，
      // 用户按了看不到任何变化——静默改偏好比不响应更糟。
      if (state.session.active && isTextTab(state.session.active) && !isCode(state.session.active)) {
        setOutline(!state.settings.outline);
      }
    }
    else if (ctrl && k === 'w') {
      e.preventDefault();
      // Ctrl+Shift+W = 关闭全部（与浏览器/编辑器的习惯一致）
      if (e.shiftKey) closeAllTabs();
      else if (state.session.active) closeTab(state.session.active);
    }
    else if (ctrl && e.shiftKey && k === 't') { e.preventDefault(); reopenClosedTab(); }
    else if (ctrl && e.key === 'Tab') { e.preventDefault(); cycleTab(e.shiftKey ? -1 : 1); }
    else if (e.key === 'F5') { e.preventDefault(); refreshActive(true, true).catch(swallow('refresh', 'F5 刷新文档异常：')); }
    else if (ctrl && k === 'r') { e.preventDefault(); refreshFolder().catch(swallow('tree', 'Ctrl+R 刷新目录异常：')); }  // 刷新当前目录（与 F5 刷新文档分开）
    else if (e.key === 'Escape') {
      if (closeLightbox()) return;
      // 全目录结果面板比弹层更「临时」：先收它，再收弹层，最后清筛选
      const fs = $('#fsearch');
      if (fs && !fs.hidden) { closeFolderSearch(); return; }
      closePanels();
      const f = $('#filter');
      // 派发 input 让 tree.js 的 handler 同步图标状态 + 重筛选，避免图标残留 X
      if (f && f.value) { f.value = ''; f.dispatchEvent(new Event('input')); }
    }
  });
}

/* ── 启动 ───────────────────────────────────────────────── */

async function boot() {
  // 日志兜底要先装上：后面任何一步抛错都能落盘
  initLog();
  log.info('app', '前端启动 ua=' + navigator.userAgent);
  // 提前问一次开发态标志（帮助浮层「缓存目录」入口用），别等首次点开帮助才去问
  initDevMode();

  initTheme();
  await loadState();
  applyTheme();
  applyTreeWidth();

  // 文件激活时展开其父目录链（不影响其它已展开目录），再高亮当前文件
  hooks.onActiveChanged = () => {
    // root 为空时左树只是一行空状态，文案取决于 active 是否内置页，必须重建——
    // 否则关闭内置页后「内置信息页面」提示会残留在空状态里不消失。
    // root 非空时左树内容只取决于 entries / 筛选 / 展开态，与 active 无关：
    // 展开链由 revealActivePath 按需自己重建，高亮 / 统计 / X 显隐由下面三次调用各自负责，
    // 这里重建整棵树是纯冗余（10 万级目录每次切标签都要重算一遍）。
    if (!state.session.root) renderTree();
    revealActivePath();
    highlightActive();
    renderStat();
    syncRootClear();   // 标签开关/切换会改变「是否有文档」，同步 X 显隐
    syncRefreshBtn();  // 同上：无文档时刷新图标置灰禁用（内置页可刷新）
    // 设置面板开着时切标签：可用项会变（图片 / 代码标签下多项置灰），必须重渲染。
    // 不重渲染的话面板停在上一类标签的状态，用户能点到本该置灰的项——点了没反应，
    // 却已经把长期偏好写盘改掉了（比「点了没反应」更糟）。
    const ps = $('#panel-settings');
    if (ps && !ps.hidden && !ps.classList.contains('is-hiding')) renderSettingsPanel();
  };
  // 切标签时把左树 + 顶栏路径切到该标签所属目录；loadFolder 内部会 renderTree，两者一起更新
  hooks.onRootChange = (root) => loadFolder(root);
  // 切到内置页时清空左树与路径框；只有没有任何文档标签打开时才顺带收起左目录栏，
  // 否则用户切回其它标签时会发现目录栏凭空消失（root 由 tabs.js 置空）
  hooks.onRootCleared = () => {
    state.entries = [];
    const hasDocTab = state.session.tabs.some((t) => !isBuiltin(t.path));
    if (!hasDocTab && !state.settings.treeCollapsed) setCollapsed(true);
    renderTree();
    updateNetBar();
    document.dispatchEvent(new CustomEvent('qingmiaoreader:root-changed', { bubbles: true }));
  };

  initTree();
  initTabs();
  initRefresh();
  initPositionRecorder();
  initBackToTop();
  initNetBar(renderSettingsPanel);
  initOutline();
  initSearch();
  initFolderSearch();
  initDiagram();
  await initWatch();   // 订阅后端 file-changed 事件；须早于任何 watch() 调用

  // 6.2 拖入打开：文件夹 → 以其为根；单个 .md → 打开并以其所在目录为根
  await initDragDrop({
    onFolder: (dir) => openFolder(dir),
    onFile: async (path) => { await openFileWithRoot(path); },
  });
  applyOutline();
  initTopbar();
  initPanels();
  // 收藏夹：打开收藏走统一 openFolder；关闭面板复用 closePanels（与其它弹层互斥）
  initFavorites({ openDir: (dir) => openFolder(dir), closeFavPanel: closePanels });
  initEmpty();
  initLightbox();   // 须早于 initLinks：图片点击优先于链接拦截
  initLinks();
  initShortcuts();

  setCollapsed(state.settings.treeCollapsed, true);  // 启动按存档瞬时恢复，不播展开/收起动画
  hooks.onFileOpened = expandTreeOnOpen;

  // 会话恢复出来的标签不经过 openTab，监听要在这里补注册
  await rewatchAll();

  // 先挂第二实例转发监听：程序已开着时双击 .md 走这条，早挂可免掉起手几秒的空窗
  listenOpenPath();

  // 优先级：命令行 / 文件关联传入的路径 > 会话记录 > 空状态（PRD 4.2）
  const startup = await takeStartupPath().catch((e) => {
    log.warn('boot', '读取启动路径失败 ' + errMsg(e));
    return null;
  });
  let opened = false;
  if (startup) {
    log.info('boot', `按启动参数打开 ${startup}`);
    opened = await openIncoming(startup);
    // 参数里的文件可能已被删或改名：落回会话恢复，别让用户对着空窗口
    if (!opened) log.warn('boot', `启动参数打不开，回落会话恢复：${startup}`);
  }

  const root = state.session.root;
  if (!opened && root && (await loadFolder(root))) {
    // 最近打开由 activateTab 统一记录，这里不再单独写目录
    cleanupOrphans(root, state.entries);

    const want = state.session.active;
    const target = want && findTab(want)
      ? want
      : (state.session.tabs[0] ? state.session.tabs[0].path : null);

    if (target) {
      await activateTab(target);
    } else {
      renderTabs();
      showEmpty();
    }
  } else if (!opened) {
    state.session.root = null;
    renderTree();
    renderTabs();
    // 没有 root 时普通文档按原逻辑进空状态；内置页不依赖 root，照常恢复
    const active = state.session.active;
    if (active && active.startsWith('builtin:') && findTab(active)) activateTab(active);
    else showEmpty();
  }

  // 启动窗口期内（监听已挂、boot 未完成）到达的转发路径：上面的事件被丢掉了，
  // 但后端存进了 PendingOpen，这里补取一次——取走即清空，不会留到下次冷启动。
  const late = await takeStartupPath().catch(() => null);
  if (late) {
    log.info('boot', `补开启动窗口期内的转发路径 ${late}`);
    await openIncoming(late);
  }

  // 不支持的类型：冷启动与启动窗口期内到达的转发路径都从这里取一次（取走即清空）。
  // 放在会话恢复之后：提示不该挡住窗口内容，窗口照常恢复上次会话。
  const rejected = await takeStartupRejected().catch(() => null);
  if (rejected) {
    log.info('boot', `启动参数含不支持的类型 ${rejected}`);
    await notifyRejected(rejected);
  }
  syncRefreshBtn();   // 空状态 / 会话恢复不走 onActiveChanged，这里兜底同步刷新按钮可用性
  bootReady = true;

  log.info(
    'boot',
    (opened ? '按启动参数打开完成' : '会话恢复完成') +
      ` root=${state.session.root || '-'} 标签=${state.session.tabs.length} 活动=${state.session.active || '-'}`
  );

  // beforeunload 在页面卸载时可能触发两次（dev 热重载、关闭窗口时都命中过），
  // 用标志去重，保证一次页面生命周期只记一条退出
  let exitLogged = false;
  window.addEventListener('beforeunload', () => {
    recordNow();
    flushState();
    if (exitLogged) return;
    exitLogged = true;
    log.info('app', '前端退出');
  });
}

boot().catch((e) => {
  log.error('boot', '启动失败 ' + errMsg(e));
  console.error(e);
  toast('启动失败：' + errText(e), 'warn', 6000);
});
