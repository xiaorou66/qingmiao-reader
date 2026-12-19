// 第二层刷新：文件监听增强（PRD 4.9 / DEV 7.3）。
//
// 后端用 notify 监听**父目录**（非递归），事件按已打开标签的路径过滤后
// 以 `file-changed` 推给前端。这里做两件事：
//   1. 300ms 防抖后触发重读 —— 编辑器一次保存常产生多个事件；
//   2. 注册失败（后端 events_enabled=false）时提示「自动刷新不可用」并高亮刷新按钮。
//
// 只对已打开标签的文件有反应，不监听整个目录（DEV 7.3）。
// 这一层会漏（原子写入、同步盘、句柄失效），前两层仍然兜底。

import { state, isBuiltin } from './state.js';
import { watchFile, unwatchFile, errText } from './ipc.js';
import { log, errMsg, swallow } from './log.js';
import { refreshActive, syncRefreshBtn } from './refresh.js';
import { $, toast, pathKey } from './dom.js';

const DEBOUNCE_MS = 300;
const EVENT = 'file-changed';

let timer = null;
let listening = false;
/** 已提示过降级，避免每次打开标签都弹一遍 */
let degraded = false;

/** 运行期计数，供自测断言防抖是否生效（不影响功能）。 */
export const stats = { events: 0, flushes: 0 };

function markDegraded(why) {
  const btn = $('#btn-refresh');
  if (btn) {
    btn.classList.add('is-alert');
    syncRefreshBtn();   // title 交给统一入口：无文档 / 内置页时不能被降级提示盖掉
  }
  if (!degraded) {
    degraded = true;
    toast('自动刷新不可用，请按 F5 手动刷新', 'warn', 3500);
    log.warn('watch', '降级为手动刷新：' + errMsg(why));
    console.warn('[watch] 降级为手动刷新：', why);
  }
}

function clearDegraded() {
  const btn = $('#btn-refresh');
  if (btn) btn.classList.remove('is-alert');
  syncRefreshBtn();   // 同上：还原 title，但保留禁用态该有的提示
  degraded = false;
}

/** 收到后端事件：只有命中当前激活文档才重读，其余标签等切过去时由聚焦比对兜底。 */
function onChanged(payload) {
  const p = payload && payload.path;
  if (!p) return;
  const active = state.session.active;
  if (!active || pathKey(active) !== pathKey(p)) return;

  stats.events += 1;
  clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    stats.flushes += 1;
    refreshActive().catch(swallow('watch', '文件变化后自动刷新异常：'));
  }, DEBOUNCE_MS);
}

/**
 * 订阅后端事件。`core:default` 已含 `core:event:default`（allow-listen），无需新增权限。
 */
export async function initWatch() {
  if (listening) return;
  const ev = window.__TAURI__ && window.__TAURI__.event;
  if (!ev || typeof ev.listen !== 'function') {
    markDegraded('window.__TAURI__.event 不可用');
    return;
  }
  try {
    await ev.listen(EVENT, (e) => onChanged(e && e.payload));
    listening = true;
  } catch (e) {
    markDegraded(errText(e));
  }
}

/** 打开标签时注册。注册失败只降级提示，不影响打开文档。 */
export async function watch(path) {
  try {
    const r = await watchFile(path);
    if (r && r.events_enabled === false) markDegraded('后端 events_enabled=false');
  } catch (e) {
    markDegraded(errText(e));
  }
}

export async function unwatch(path) {
  try {
    await unwatchFile(path);
  } catch { /* 注销失败不影响功能：后端按已登记路径过滤，残留监听不会误触发 */ }
}

/** 启动后把会话恢复出来的标签重新注册一遍（它们不经过 openTab）。 */
export async function rewatchAll() {
  for (const t of state.session.tabs) {
    if (isBuiltin(t.path)) continue;   // 内置页无对应文件，不注册监听
    await watch(t.path);
  }
}
