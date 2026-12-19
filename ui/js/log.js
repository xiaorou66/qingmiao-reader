// 前端日志桥：把前端事件送到后端，由后端写进日志文件。
//
// 为什么需要：release 版没有 DevTools，前端的 console.* 等于黑洞——
// 之前排查「功能全瘫」那类问题只能靠猜。这里保证前端错误也能落盘。
//
// 硬约束：**日志本身失败绝不影响主流程**。所有调用都吞掉异常，
// 浏览器直开（没有 window.__TAURI__）时静默跳过。

import { writeLog } from './ipc.js';

let bound = false;

function send(level, module, message) {
  try {
    const p = writeLog(level, module, String(message));
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {
    /* 没有 Tauri 环境或命令不可用时静默跳过 */
  }
}

export const log = {
  error: (module, message) => send('error', module, message),
  warn: (module, message) => send('warn', module, message),
  info: (module, message) => send('info', module, message),
  debug: (module, message) => send('debug', module, message),
};

/**
 * 异常处理的统一出口（前端 A/B/C 三级策略里的 B 级）。
 *
 * 用法：`refreshActive().catch(swallow('refresh', '自动刷新失败'))`
 *
 * 适用场景：调用方内部已经给过用户可见反馈（toast / 错误条），或属于后台自动行为
 * （focus 刷新、文件监听、监听注册）——这类失败不该弹提示打扰用户，但也绝不能无声无息。
 * 以前这些位置写的是 `.catch(() => {})`，异常连日志都进不去，用户报「点了没反应」时无法定位。
 *
 * 为什么用 warn 而不是 error：A 级（用户主动操作失败）才用 error，B 级是「降级但可继续」。
 */
export function swallow(module, message) {
  return (e) => send('warn', module, `${message} ${errMsg(e)}`);
}

/** 把任意错误对象转成一行可读文本，避免日志里出现 [object Object]。 */
export function errMsg(e) {
  if (!e) return '未知错误';
  if (typeof e === 'string') return e;
  // 后端命令失败时 reject 的是 { kind, message }
  if (e.kind && e.message) return `${e.kind}: ${e.message}`;
  if (e.message) return e.message;
  if (e.stack) return String(e.stack);
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

/** 全局兜底：未捕获异常与未处理的 Promise 拒绝。 */
export function initLog() {
  if (bound) return;
  bound = true;
  window.addEventListener('error', (e) => {
    send('error', 'window', `${e.message} @ ${e.filename}:${e.lineno}:${e.colno}`);
  });
  window.addEventListener('unhandledrejection', (e) => {
    send('error', 'promise', errMsg(e.reason));
  });
}
