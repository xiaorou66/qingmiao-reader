// Tauri invoke 薄封装：每条命令一个函数，不做业务逻辑。
// 走 window.__TAURI__.core.invoke（app.withGlobalTauri = true），不引入 @tauri-apps/api。

import { MD_EXTS, IMAGE_EXTS, CODE_EXTS, MEDIA_EXTS, PDF_EXTS, MIND_EXTS, OPENABLE_EXTS } from './filetypes.js';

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

/**
 * 后端解出的编码名 → 给用户看的一句话；UTF-8 返回空串（不需要提示）。
 * e2e 的模拟后端返回 'utf8'，真后端返回 'utf-8'，两种都算 UTF-8。
 * 不能只判 `=== 'gbk'`：UTF-16 文件同样不是 UTF-8，静默读出来用户会以为是内容本身长那样。
 */
export function encodingNote(enc) {
  if (!enc || enc === 'utf-8' || enc === 'utf8') return '';
  const label = String(enc).toLowerCase().startsWith('utf-16') ? 'UTF-16' : String(enc).toUpperCase();
  return `该文件不是 UTF-8，已按 ${label} 编码读取`;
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

/** 读 PDF 原始字节，返回 ArrayBuffer（供 PDF.js 解析）。上限 50MB，见后端 MAX_PDF。 */
export async function readPdf(path) {
  return need()('read_pdf', { req: { path } });
}

/** 读脑图（XMind / FreeMind），返回后端归一化树 { sheets: [{ id, title, root }] }。上限 20MB，见后端 MAX_MIND。 */
export async function readMindmap(path) {
  return need()('read_mindmap', { req: { path } });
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

/**
 * 取走启动参数里「存在但类型不支持」的路径（右键 → 打开方式 → 轻瞄）。
 * 后端取一次即清空；没有则返回 null。
 */
export async function takeStartupRejected() {
  return need()('take_startup_rejected', {});
}

/** 打开系统文件夹选择框。返回绝对路径；用户取消返回 null。 */
export async function pickFolder() {
  const r = await need()('plugin:dialog|open', {
    options: { directory: true, multiple: false, title: '选择要查看的文件夹' },
  });
  if (!r) return null;
  if (typeof r === 'string') return r;
  return r.path || r.Path || null;
}

/**
 * 打开系统文件选择框，可选 Markdown 文档、代码 / 配置 / 纯文本、图片、音视频、PDF 或脑图。返回绝对路径；用户取消返回 null。
 *
 * **第一组过滤器必须是「全部可打开类型」的合并组。** Windows 的文件对话框默认选中
 * `filters[0]`，而 rfd（0.18）只调 `SetFileTypes`、从不调 `SetFileTypeIndex` 去改默认项——
 * 把「Markdown 文档」放第一组，用户看到的就是「只能打开 md」，代码、图片与音视频得手动切
 * 右下角「文件类型」下拉才出现。合并组放首位后默认即全部可见，下面六组供用户主动收窄。
 *
 * 注意过滤器只管**显示**、不管**校验**：手打文件名仍能返回任意路径，类型拦截由调用方负责。
 */
export async function pickFile() {
  const r = await need()('plugin:dialog|open', {
    options: {
      directory: false,
      multiple: false,
      filters: [
        { name: '所有可打开的文件', extensions: OPENABLE_EXTS },
        { name: 'Markdown 文档', extensions: MD_EXTS },
        { name: '代码 / 配置 / 纯文本', extensions: CODE_EXTS },
        { name: '图片', extensions: IMAGE_EXTS },
        { name: '音视频', extensions: MEDIA_EXTS },
        { name: 'PDF 文档', extensions: PDF_EXTS },
        { name: '脑图（XMind / FreeMind）', extensions: MIND_EXTS },
      ],
      title: '选择要查看的文件',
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

/** 内置帮助文档目录（关于 / 帮助中心 / 更新日志 / 免责声明四份 md 与 img/）。 */
export async function helpDir() {
  return need()('help_dir', {});
}

/** 是否开发构建（debug_assertions）。正式包恒为 false，只据此显示开发态专用入口。 */
export async function isDev() {
  return need()('is_dev', {});
}

/** 打开缓存目录（应用数据目录，其下含 logs / state.json），仅开发态可用。返回程序打开的目录路径。 */
export async function openCacheDir() {
  return need()('open_cache_dir', {});
}
