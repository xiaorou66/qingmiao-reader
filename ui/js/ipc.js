// Tauri invoke 薄封装：每条命令一个函数，不做业务逻辑。
// 走 window.__TAURI__.core.invoke（app.withGlobalTauri = true），不引入 @tauri-apps/api。

const tauri = window.__TAURI__;
const invoke = tauri && tauri.core ? tauri.core.invoke : null;

/** PRD 4.3 的跳过目录清单。传给后端，便于将来做成设置项。 */
export const SKIP_DIRS = [
  'node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'out',
  '.next', '.nuxt', '.cache', 'target', '.venv', '__pycache__',
];

function need() {
  if (!invoke) throw new Error('window.__TAURI__.core.invoke 不存在（withGlobalTauri 未开启？）');
  return invoke;
}

/** 我们自己的命令失败时，reject 的是序列化后的 { kind, message }。 */
export function errKind(e) {
  return (e && typeof e === 'object' && e.kind) || 'io';
}

export function errText(e) {
  if (!e) return '未知错误';
  if (typeof e === 'string') return e;
  if (e.message) return e.message;
  try { return JSON.stringify(e); } catch { return String(e); }
}

/** 扫描的代际号：后端只认最后一次，旧的扫到一半就自己退出去。 */
let scanSeq = 0;

export async function scanDir(root, skip = SKIP_DIRS) {
  scanSeq += 1;
  return need()('scan_dir', { req: { root, skip, gen: scanSeq } });
}

export async function readText(path) {
  return need()('read_text', { req: { path } });
}

/** 登记本地图片，返回可直接给 `<img src>` 用的协议 URL（不占 base64 内存）。 */
export async function imageSrc(path) {
  return need()('image_src', { req: { path } });
}

/** 降级通道：把图片读成 data URL。仅在协议 URL 加载失败时使用。 */
export async function readImage(path) {
  return need()('read_image', { req: { path } });
}

/** 登记本地音视频，返回可直接给 `<video src>` 用的协议 URL（支持拖动进度）。 */
export async function mediaSrc(path) {
  return need()('media_src', { req: { path } });
}

/** 降级通道：把整个文件读成 data URL。仅在协议 URL 播放失败时使用（能放、不能拖）。 */
export async function readMedia(path) {
  return need()('read_media', { req: { path } });
}

export async function fileStat(path) {
  return need()('file_stat', { req: { path } });
}

export async function watchFile(path) {
  return need()('watch_file', { req: { path } });
}

export async function unwatchFile(path) {
  return need()('unwatch_file', { req: { path } });
}

export async function readState() {
  return need()('read_state', {});
}

export async function writeState(state) {
  return need()('write_state', { req: { state } });
}

/**
 * 取走启动时命令行传入的路径（双击 .md / 拖到图标 / 带参启动）。
 * 后端取一次即清空，重复调用第二次返回 null。
 */
export async function takeStartupPath() {
  return need()('take_startup_path', {});
}

/** 打开系统文件夹选择框。返回绝对路径；用户取消返回 null。 */
export async function pickFolder() {
  const r = await need()('plugin:dialog|open', {
    options: { directory: true, multiple: false, title: '选择要阅读的文件夹' },
  });
  if (!r) return null;
  if (typeof r === 'string') return r;
  return r.path || r.Path || null;
}

/** 打开系统文件选择框，只选 Markdown 文档。返回绝对路径；用户取消返回 null。 */
export async function pickFile() {
  const r = await need()('plugin:dialog|open', {
    options: {
      directory: false,
      multiple: false,
      filters: [{ name: 'Markdown 文档', extensions: ['md', 'markdown'] }],
      title: '选择要阅读的 Markdown 文档',
    },
  });
  if (!r) return null;
  if (typeof r === 'string') return r;
  return r.path || r.Path || null;
}

/** 用系统默认程序打开链接。权限放行 http / https / mailto，见 capabilities/default.json。 */
export async function openExternal(url) {
  return need()('plugin:opener|open_url', { url });
}

/** 前端日志落盘：后端写文件 + 按天轮转。失败由调用方吞掉。 */
export async function writeLog(level, module, message) {
  return need()('write_log', { req: { level, module, message } });
}

/** 让 WebView2 回收渲染进程里已不可达的 DOM / 布局内存（大文档重渲染后调用）。失败由调用方吞掉。 */
export async function trimMemory() {
  return need()('trim_memory', {});
}

/** 用资源管理器打开日志目录，返回该目录路径。 */
export async function openLogDir() {
  return need()('open_log_dir', {});
}

/** 用系统默认浏览器打开随包法律文本（如「免责声明」）。doc 为固定枚举，不接受任意路径。 */
export async function openLegalDoc(doc) {
  return need()('open_legal_doc', { doc });
}
