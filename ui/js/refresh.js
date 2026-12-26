// 文件刷新三层保障（PRD 4.9 / DEV 7.3）。
// 第一层：聚焦比对（focus + visibilitychange），主机制，最可靠。
// 第二层：文件监听增强 —— 事件订阅与防抖在 watch.js，这里只提供重读路径。
// 第三层：手动刷新（F5 / 顶栏按钮），走与第一层相同的重读路径。

import { state, hooks, isBuiltin } from './state.js';
import { fileStat, readText, errText, errKind, encodingNote } from './ipc.js';
import { captureDetails } from './render.js';
import { closeSearch } from './search.js';
import { captureAnchor, applyAnchor } from './position.js';
import { adoptRenamedTab, findTab, renderDoc, renderImageTab, renderMediaTab, renderPdfTab, renderMindTab } from './tabs.js';
import { loadHelpDoc } from './help.js';
import { isImage, isMedia, isPdf, isMind } from './filetypes.js';
import { isMediaPlaying } from './mediaview.js';
import { $, showErrBar, hideErrBar, toast } from './dom.js';
import { swallow } from './log.js';

function activeTab() {
  return findTab(state.session.active);
}

function notify() {
  if (hooks.onActiveChanged) hooks.onActiveChanged();
}

/**
 * 同步顶栏刷新按钮的可用性：只有没有活动标签时才置灰禁用。
 * 内置帮助页的正文是随包 md，改完 md 后按 F5 / 点刷新即可重读，所以同样可用（见 doRefresh）。
 * 与 watch.js 的降级提示（.is-alert）共存：降级只影响普通文件的提示文案，不改变可用性。
 */
export function syncRefreshBtn() {
  const btn = $('#btn-refresh');
  if (!btn) return;
  const tab = activeTab();
  const off = !tab;
  const builtin = !off && isBuiltin(tab.path);
  btn.disabled = off;
  btn.classList.toggle('is-off', off);
  btn.title = off
    ? '请先打开一份文件'
    : (builtin
      ? '刷新当前页面（F5）'
      : (btn.classList.contains('is-alert') ? '自动刷新不可用，请按 F5 手动刷新' : '刷新当前文件（F5）'));
}

/**
 * 比对当前文档的 mtime + size，有变化（或 force）才重读重渲染。
 * 重渲染会重建 DOM，因此先记滚动比例、渲染后按比例还原。
 * 读取失败时保留旧 DOM，只显示错误条，不白屏。
 *
 * @param {boolean} force  跳过 mtime 比对，强制重读
 * @param {boolean} manual 是否用户手动触发（顶栏按钮 / F5）。
 *                         只有手动才弹 toast——focus、文件监听这些自动触发不能弹，否则切个窗口就刷屏。
 */
export async function refreshActive(force = false, manual = false) {
  // 同一时刻只允许一个刷新/重读在途：启动时 focus + visibilitychange 会同时触发，
  // 而首次加载（showTab）还没写回 tab.stat，两次自动刷新都会绕过 mtime 比对，
  // 变成两三份 15MB 文档同时解析——这是启动/切回窗口时最容易撞上的内存峰值。
  if (inflight) {
    if (!manual) return false;
    try { await inflight; } catch { /* 前一次失败不影响这次手动重试 */ }
  }
  const peek = activeTab();
  // 首次读取还在途中（无 stat）不重复读；内置页由 doRefresh 直接放行（手动）或返回 false（自动）
  if (!manual && peek && !peek.stat) return false;
  const p = doRefresh(force, manual);
  inflight = p;
  try {
    return await p;
  } finally {
    if (inflight === p) inflight = null;
  }
}

let inflight = null;

async function doRefresh(force, manual) {
  const tab = activeTab();
  if (!tab) {
    if (manual) toast('当前没有打开的文件');
    return false;
  }
  if (isBuiltin(tab.path)) {
    // 内置帮助页：正文是随包 md（resources/help/*.md），每次激活/刷新都重读。
    // 只在手动刷新（F5 / 按钮）时重读重渲染——窗口聚焦等自动触发不碰它，
    // 否则切回应用就会重建 DOM、打断正在看的位置。
    if (!manual) return false;
    const anchor = captureAnchor();
    const details = captureDetails($('#doc'));
    const h = await loadHelpDoc(tab.path);
    tab.text = h.text;
    tab.basePath = h.base;
    tab.missing = false;
    hideErrBar();
    closeSearch();
    if (!await renderDoc($('#doc'), tab, details)) return false;   // 被另一次渲染顶掉：不恢复位置
    await applyAnchor(anchor);
    notify();
    toast('已刷新', 'ok');
    return true;
  }

  let stat;
  try {
    stat = await fileStat(tab.path);
  } catch (e) {
    // 文件很可能被改名 / 移动了：先让标签试着跟过去，跟上了就重走一遍读取
    if (errKind(e) === 'not_found') {
      const adopted = await adoptRenamedTab(tab);
      if (adopted === 'merged') {
        if (manual) toast('文件已被重命名，已切换到同名的已打开标签', 'ok', 3000);
        notify();
        return true;
      }
      if (adopted === 'reloaded') return doRefresh(force, manual);
    }
    tab.missing = true;
    showErrBar(`文件已不可读：${errText(e)}`);
    notify();
    if (manual) toast('刷新失败：' + errText(e), 'warn', 3500);
    return false;
  }

  if (!force && tab.stat && stat.size === tab.stat.size && stat.mtime === tab.stat.mtime) {
    return false;   // 没变化，什么都不做
  }

  // 音视频标签：只更新 stat 后重挂播放器，同样绝不走 readText。
  // 播放中的自动刷新（聚焦 / 文件监听）跳过——重挂会重置进度、打断观看；F5 手动强制重挂。
  if (isMedia(tab.path)) {
    if (!manual && isMediaPlaying()) return false;
    tab.stat = { size: stat.size, mtime: stat.mtime };
    tab.missing = false;
    hideErrBar();
    closeSearch();
    if (!await renderMediaTab(tab)) return false;
    notify();
    if (manual) toast('已刷新', 'ok');
    return true;
  }

  // 图片标签：只更新 stat 后重挂查看器。绝不能走 readText——二进制读成文本是乱码，
  // 而且 read_text 的 50MB 上限与图片的 20MB 口径也对不上。
  if (isImage(tab.path)) {
    tab.stat = { size: stat.size, mtime: stat.mtime };
    tab.missing = false;
    hideErrBar();
    closeSearch();
    if (!await renderImageTab(tab)) return false;
    notify();
    if (manual) toast('已刷新', 'ok');
    return true;
  }

  // PDF 标签：同样只更新 stat 后重挂查看器（PDF.js 换新字节重新解析，不走 readText）。
  if (isPdf(tab.path)) {
    tab.stat = { size: stat.size, mtime: stat.mtime };
    tab.missing = false;
    hideErrBar();
    closeSearch();
    if (!await renderPdfTab(tab)) return false;
    notify();
    if (manual) toast('已刷新', 'ok');
    return true;
  }

  // 脑图标签：同样只更新 stat 后重挂查看器（后端重新解包解析，不走 readText）。
  if (isMind(tab.path)) {
    tab.stat = { size: stat.size, mtime: stat.mtime };
    tab.missing = false;
    hideErrBar();
    closeSearch();
    if (!await renderMindTab(tab)) return false;
    notify();
    if (manual) toast('已刷新', 'ok');
    return true;
  }

  let payload;
  let note = '';
  try {
    payload = await readText(tab.path);
    // 手动路径的编码提示并进最后的「已刷新」，避免两条 toast 互相覆盖
    note = encodingNote(payload.encoding);
    if (note && !manual) toast(note);
  } catch (e) {
    showErrBar(`重新读取失败：${errText(e)}`);
    if (manual) toast('刷新失败：' + errText(e), 'warn', 3500);
    return false;
  }

  // 记锚点（块·元素·元素内比例）而不是零碎的全篇比例：大文档的块高度是估算值，
  // scrollHeight 随渲染状态变，按比例恢复每次都会漂到别的段落去。
  const anchor = captureAnchor();
  const details = captureDetails($('#doc'));
  tab.text = payload.text;
  tab.stat = { size: payload.size, mtime: payload.mtime };
  tab.missing = false;
  hideErrBar();
  closeSearch();

  if (!await renderDoc($('#doc'), tab, details)) return false;   // 被另一次渲染顶掉：不恢复位置
  await applyAnchor(anchor);
  notify();
  if (manual) {
    toast(note ? '已刷新，' + note : '已刷新', 'ok');
  }
  return true;
}

export function initRefresh() {
  // 第一层：从后台切回前台时比对（focus + visibilitychange 双触发）
  // 这类自动触发失败不弹提示（内部已用错误条告知），但必须留日志，否则「切回来没反应」无从排查。
  window.addEventListener('focus', () => { refreshActive().catch(swallow('refresh', '窗口聚焦自动刷新异常：')); });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshActive().catch(swallow('refresh', '可见性变化自动刷新异常：'));
  });
}
