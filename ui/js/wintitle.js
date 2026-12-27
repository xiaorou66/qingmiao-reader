// 窗口标题：跟着当前文档走（PRD 4.17）。
//
// 以前标题固定是「轻瞄阅读器」，任务栏缩略图、Alt+Tab 切换器里
// 几个窗口长得一模一样，多文档并行时只能靠猜。这里把当前文档名放进标题。
//
// 两件事分开做：
//  1. document.title —— 页面自身的标题（浏览器标签、无障碍读屏都会用）；
//  2. 原生窗口标题 —— 只有 Tauri 环境存在，失败（无权限 / 非 Tauri）就静默跳过。
// 原生这一步依赖 capabilities 里的 core:window:allow-set-title，缺了会 reject，
// 不能让它冒泡成未捕获异常。

import { isImage } from './filetypes.js';

const APP_TITLE = '轻瞄阅读器';

/** 图片标签的固定标题。不放文件名：翻页时标题会跟着实时跳，连按时任务栏 / Alt+Tab 里
 *  就是一团闪烁；图片信息在标签栏与查看器右上角已经有了，窗口标题重复它没有价值。 */
const IMAGE_TITLE = '图片预览';

let lastKey = null;

/** 设置窗口标题。tab 为空表示没有活动文档（或停在内置页之后的兜底）。 */
export function syncWindowTitle(tab) {
  const isImg = !!(tab && tab.path && isImage(tab.path));
  const name = tab && tab.title ? String(tab.title) : '';
  const text = isImg ? `${IMAGE_TITLE} — 轻瞄阅读器` : (name ? `${name} — 轻瞄阅读器` : APP_TITLE);

  if (typeof document !== 'undefined' && document.title !== text) {
    document.title = text;
  }

  const key = text;
  if (key === lastKey) return;
  lastKey = key;

  const w = typeof window !== 'undefined' && window.__TAURI__ && window.__TAURI__.window;
  if (!w || typeof w.getCurrentWindow !== 'function') return;
  try {
    const win = w.getCurrentWindow();
    if (win && typeof win.setTitle === 'function') {
      Promise.resolve(win.setTitle(text)).catch(() => { /* 无权限 / 窗口已销毁：标题退回页面内 */ });
    }
  } catch { /* 老版本 Tauri 没有 window 模块：忽略 */ }
}

/** 恢复默认标题（关闭最后一个标签、进入空状态时用）。 */
export function resetWindowTitle() {
  syncWindowTitle(null);
}
