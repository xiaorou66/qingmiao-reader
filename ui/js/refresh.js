// 文件刷新三层保障（PRD 4.9 / DEV 7.3）。
// 第一层：聚焦比对（focus + visibilitychange），主机制，最可靠。
// 第二层：文件监听增强 —— 事件订阅与防抖在 watch.js，这里只提供重读路径。
// 第三层：手动刷新（F5 / 顶栏按钮），走与第一层相同的重读路径。

import { state, hooks, isBuiltin } from './state.js';
import { fileStat, readText, errText, errKind } from './ipc.js';
import { captureDetails } from './render.js';
import { closeSearch } from './search.js';
import { captureAnchor, applyAnchor } from './position.js';
import { adoptRenamedTab, findTab, renderDoc } from './tabs.js';
import { $, showErrBar, hideErrBar, toast } from './dom.js';
import { swallow } from './log.js';

function activeTab() {
  return findTab(state.session.active);
}

function notify() {
  if (hooks.onActiveChanged) hooks.onActiveChanged();
}

/**
 * 同步顶栏刷新按钮的可用性：没有活动文档 / 当前停在内置页时置灰禁用。
 * 判据与 refreshActive 的拒绝条件一致（无 tab 或内置页），保证「看起来能点」与「点了真能刷」不脱节。
 * 与 watch.js 的降级提示（.is-alert）共存：降级只影响提示文案，不改变可用性。
 */
export function syncRefreshBtn() {
  const btn = $('#btn-refresh');
  if (!btn) return;
  const active = state.session.active;
  const off = !findTab(active) || isBuiltin(active);
  btn.disabled = off;
  btn.classList.toggle('is-off', off);
  btn.title = off
    ? (isBuiltin(active) ? '当前是内置信息页面，没有可刷新的文档' : '请先打开一份文档')
    : (btn.classList.contains('is-alert') ? '自动刷新不可用，请按 F5 手动刷新' : '刷新当前文档（F5）');
}

/**
 * 比对当前文档的 mtime + size，有变化（或 force）才重读重渲染。
 * 重渲染会重建 DOM，因此先记滚动比例、渲染后按比例还原。
 * 读取失败时保留旧 DOM，只显示错误条，不白屏。
 *
 * @param {boolean} force  跳过 mtime 比对，强制重读
 * @param {boolean} manual 是否用户手动触发（顶栏按钮 / F5 / 错误条重试）。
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
  if (!manual && peek && !isBuiltin(peek.path) && !peek.stat) return false;  // 首次读取还在途中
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
    if (manual) toast('当前没有打开的文档');
    return false;
  }
  if (isBuiltin(tab.path)) {
    if (manual) toast('当前是内置信息页面，没有可刷新的文档');
    return false;   // 内置页无文件，跳过刷新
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
    showErrBar(`文件已不可读：${errText(e)}`, () => { refreshActive(true, true); });
    notify();
    if (manual) toast('刷新失败：' + errText(e), 'warn', 3500);
    return false;
  }

  if (!force && tab.stat && stat.size === tab.stat.size && stat.mtime === tab.stat.mtime) {
    return false;   // 没变化，什么都不做
  }

  let payload;
  try {
    payload = await readText(tab.path);
    // 手动路径的 GBK 提示并进最后的「已刷新」，避免两条 toast 互相覆盖
    if (payload.encoding === 'gbk' && !manual) toast('该文件不是 UTF-8，已按 GBK 编码读取');
  } catch (e) {
    showErrBar(`重新读取失败：${errText(e)}`, () => { refreshActive(true, true); });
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
    toast(payload.encoding === 'gbk' ? '已刷新，该文件不是 UTF-8，已按 GBK 编码读取' : '已刷新', 'ok');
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
