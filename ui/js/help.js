// 内置帮助页（关于轻瞄 / 帮助中心 / 更新日志 / 免责声明）。
// 正文是随包的 md 文件（src-tauri/resources/help/*.md），不再嵌在 JS 字符串里：
// 改内容只改 md，发版时随 bundle.resources 一起带走；渲染走与普通文档完全相同的管线。
// 标签 path 使用 BUILTIN_PREFIX 保留前缀，不对应真实文件；真实目录由后端 help_dir 给出，
// 正文用 read_text 读，md 里的相对图片路径按该真实文件路径解析（imagesrc 协议）。

import { BUILTIN_PREFIX } from './state.js';
import { esc } from './dom.js';
import { helpDir, readText, errText, isDev } from './ipc.js';
import { log } from './log.js';
import { APP_VERSION, APP_DATE } from './build-info.js';

const P = BUILTIN_PREFIX;

// md 里可用的版本占位符（目前只有关于页「当前版本号」使用）。
// 值来自 build-info.js，由 npm run sync-version / npm run dist 按 package.json.version 生成，
// 所以发版只改 package.json 一处，md 里的占位符无需手改。
const VARS = { APP_VERSION, APP_DATE };

function fillVars(text) {
  return String(text).replace(/\{\{(APP_VERSION|APP_DATE)\}\}/g, (m, k) => VARS[k] ?? m);
}

export const HELP_PAGES = [
  { key: 'about', path: P + 'about', title: '关于轻瞄', file: 'about.md' },
  { key: 'guide', path: P + 'guide', title: '帮助中心', file: 'guide.md' },
  { key: 'release', path: P + 'release', title: '更新日志', file: 'release.md' },
  { key: 'disclaimer', path: P + 'disclaimer', title: '免责声明', file: 'disclaimer.md' },
];

let dirPromise = null;

/** 后端给的内置文档目录（进程内缓存；失败不缓存，下次点击还能重试）。 */
function helpDirOnce() {
  if (!dirPromise) {
    dirPromise = helpDir().catch((e) => {
      dirPromise = null;
      throw e;
    });
  }
  return dirPromise;
}

/**
 * 读取内置页正文。
 * 返回 { text, base }：base 是该页 md 的真实路径，供 md 内相对图片路径解析。
 * 读取失败不抛：返回一段说明性 Markdown，让页面正常渲染而不是空白或未捕获异常。
 */
export async function loadHelpDoc(path) {
  const page = HELP_PAGES.find((p) => p.path === path);
  if (!page) return { text: '', base: null };
  try {
    const dir = String(await helpDirOnce()).replace(/[\\/]+$/, '');
    const file = `${dir}/${page.file}`;
    const p = await readText(file);
    return { text: fillVars(p.text), base: file };
  } catch (e) {
    log.warn('help', `读取内置页失败 ${page.file}：${errText(e)}`);
    return { text: `# ${page.title}\n\n内置文档读取失败：${errText(e)}`, base: null };
  }
}

// 开发态专用入口：只有 debug 构建（npm start）才在帮助浮层末尾追加「缓存目录」。
// 状态在启动时查一次并缓存；每次打开浮层再向后端确认（一次 invoke 很轻），
// 正式包（is_dev 恒为 false）界面永远不会出现该入口，后端命令层还有一道 debug_assertions 闸门。
let devMode = null;

/** 启动时预取开发态标志，避免首次打开帮助浮层时入口才出现/消失。失败按正式包处理。 */
export function initDevMode() {
  return isDev()
    .then((v) => { devMode = v === true; })
    .catch(() => { devMode = false; });
}

function paintHelpPanel(p) {
  const items = HELP_PAGES.map((page) =>
    `<button class="help-link" data-help="${esc(page.key)}">${esc(page.title)}</button>`
  );
  if (devMode === true) items.push('<button class="help-link" data-help="cache">缓存目录</button>');
  p.innerHTML = items.join('');
}

/** 渲染帮助入口浮层（四个文字链接；开发构建末尾追加「缓存目录」）。 */
export function renderHelpPanel() {
  const p = document.querySelector('#panel-help');
  if (!p) return;
  paintHelpPanel(p);
  isDev()
    .then((v) => {
      const next = v === true;
      if (next === devMode) return;
      devMode = next;
      if (p.isConnected && !p.hidden) paintHelpPanel(p);
    })
    .catch(() => {});
}
