// 文件类型判定的唯一事实源。
//
// 为什么单独成模块：`.md / .markdown` 的判断此前散落在 7 处（app.js 三处、dragdrop.js、
// filesearch.js、state.js、ipc.js 各一处），每加一种支持类型都要改 7 处、必漏一处，
// 漏掉的表现是「目录树里能看见却打不开」这类不一致。收敛到这里之后，
// 后续扩充支持类型只改这一个文件。
//
// 与后端 `src-tauri/src/main.rs` 保持一致——两侧各有一份，改任何一侧都要同步另一侧：
// 文档对 `MD_EXTS`，图片对 `mime_of` 表。后端另有一处 `is_openable_arg` 复用 `mime_of`
// 判定启动参数，不另列表，避免两处类型表分叉。

/** 可作为文档打开的扩展名（不含点号）。给系统文件选择框的 filter 直接用。 */
export const MD_EXTS = ['md', 'markdown'];

/**
 * 图片扩展名（不含点号）。与后端 `main.rs` 的 `mime_of` 表**一一对应**——
 * 后端只按这张表放行 `image_src` / `read_image`，前端多认一种就会出现
 * 「目录树里不灰显、点开却报不支持」的错配。
 */
export const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif'];

/**
 * 本地音视频扩展名（不含点号）。与后端 `main.rs` 的 `media_mime_of` 表**一一对应**——
 * 后端按它放行 `media_src` / `read_media` 与启动参数。视频走 `<video>`、音频走 `<audio>`。
 */
export const VIDEO_EXTS = ['mp4', 'webm', 'ogv'];
export const AUDIO_EXTS = ['mp3', 'm4a', 'wav', 'ogg', 'oga', 'flac'];
export const MEDIA_EXTS = [...VIDEO_EXTS, ...AUDIO_EXTS];

/**
 * PDF 扩展名（不含点号）。与后端 `main.rs` 的 `pdf_mime_of` **一一对应**——
 * 后端只按它放行 `read_pdf` 与启动参数。
 * 从办公文档组移出：PDF 走独立的查看器分支（pdfview.js），有自己的上限（50MB）与标签策略。
 */
export const PDF_EXTS = ['pdf'];

/**
 * 脑图扩展名（不含点号）。与后端 `main.rs` 的 `mindmap_mime_of` **一一对应**——
 * 后端只按它放行 `read_mindmap` 与启动参数。支持 `.xmind`（ZIP 内 content.json /
 * content.xml）与 `.mm`（FreeMind / Freeplane，纯 XML）；`.opml` 是后续候选，
 * `.mmap` / `.emmx` 等私有格式不碰。实际格式由后端按内容嗅探，不看后缀。
 * 走独立查看器分支（mindview.js），不进 markdown 管线，也不参与全文查找与全目录查找。
 */
export const MIND_EXTS = ['xmind', 'mm'];

/**
 * 办公文档扩展名（Word / 表格 / 演示 / 版式文档）。这类文件版式、字体与表格
 * 信息重，本软件不解析其内容；命中时不按普通「不支持」一刀切，而是给出专用提示，
 * 引导用户用 WPS Office / Microsoft Office 打开。
 * 与 OPENABLE_EXTS 互斥，不参与目录树灰显计数与文件对话框过滤器。
 */
export const OFFICE_GROUPS = [
  { name: 'Word 文档', exts: ['doc', 'docx', 'docm', 'dot', 'dotx', 'wps', 'wpt', 'rtf', 'odt'] },
  { name: '表格文档', exts: ['xls', 'xlsx', 'xlsm', 'xlsb', 'xlt', 'xltx', 'xltm', 'et', 'ett', 'ods'] },
  { name: '演示文稿', exts: ['ppt', 'pptx', 'pptm', 'pps', 'ppsx', 'pot', 'potx', 'dps', 'dpt', 'odp'] },
  { name: '版式文档', exts: ['ofd', 'xps'] },
];
export const OFFICE_EXTS = OFFICE_GROUPS.flatMap((g) => g.exts);

/**
 * 代码 / 配置 / 纯文本：扩展名 → highlight.js 语言名（第 4 步）。
 *
 * 值必须是 `ui/vendor/deps.js` 里**已注册**的语言，否则 highlightAll 会退化成
 * `highlightAuto`——对结构化文本它常误判成别的语言，错色比不上色更糟。
 * 当前 vendor = `highlight.js/lib/common` + 单独注册的 `powershell`。
 *
 * 与后端 `main.rs` 的 `CODE_EXTS` **一一对应**（后端只用于放行启动参数）。
 */
export const CODE_LANG = {
  // 脚本与编译型语言
  py: 'python', js: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript', ps1: 'powershell',
  sh: 'bash', bash: 'bash', zsh: 'bash',
  rs: 'rust', go: 'go', java: 'java',
  c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp',
  cs: 'csharp', rb: 'ruby', php: 'php', sql: 'sql',
  kt: 'kotlin', swift: 'swift', lua: 'lua', r: 'r', pl: 'perl',
  diff: 'diff', patch: 'diff',
  // 配置与标记（html / wxml 用 xml 规则着色）
  json: 'json', yaml: 'yaml', yml: 'yaml',
  toml: 'ini', ini: 'ini', xml: 'xml', wxml: 'xml',
  html: 'xml', htm: 'xml',
  css: 'css', scss: 'scss', less: 'less', wxss: 'css',
  // 纯文本：等宽显示、不上色（hljs 的 plaintext 只做转义）。
  // mdx 也放这里：它含 JSX 组件，走 markdown 管线会被净化吃掉一半内容。
  txt: 'plaintext', rst: 'plaintext', log: 'plaintext', env: 'plaintext',
  mdx: 'plaintext',
};

/** 代码 / 配置 / 纯文本的扩展名（不含点号），顺序即 `CODE_LANG` 的键序。 */
export const CODE_EXTS = Object.keys(CODE_LANG);

/**
 * 当前**能打开**的扩展名。目录树的灰显判定、计数口径、点击拦截都读这一份，
 * 不各自维护。
 */
export const OPENABLE_EXTS = [...MD_EXTS, ...IMAGE_EXTS, ...CODE_EXTS, ...MEDIA_EXTS, ...PDF_EXTS, ...MIND_EXTS];

/** 扩展名转义：拼进正则前处理 `.` `+` `#` 这类有特殊含义的字符，避免将来加扩展名时踩坑。 */
const escExt = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const extGroup = MD_EXTS.map(escExt).join('|');
const codeGroup = CODE_EXTS.map(escExt).join('|');
const openableGroup = OPENABLE_EXTS.map(escExt).join('|');
const officeGroup = OFFICE_EXTS.map(escExt).join('|');
const imageGroup = IMAGE_EXTS.map(escExt).join('|');
const videoGroup = VIDEO_EXTS.map(escExt).join('|');
const mediaGroup = MEDIA_EXTS.map(escExt).join('|');
const pdfGroup = PDF_EXTS.map(escExt).join('|');
const mindGroup = MIND_EXTS.map(escExt).join('|');

/** 路径结尾是受支持扩展名：`foo.md` / `FOO.MARKDOWN` 为真。 */
const PATH_RE = new RegExp(`\\.(${extGroup})$`, 'i');

/** 同上，但允许尾部带 `#锚点`——文档间链接要能写 `other.md#某节`。 */
const HREF_RE = new RegExp(`\\.(${extGroup})(\\#.*)?$`, 'i');

/** 路径结尾是**当前能打开**的扩展名。 */
const OPENABLE_RE = new RegExp(`\\.(${openableGroup})$`, 'i');

/** 路径结尾是办公文档扩展名（只用于专用提示分流）。 */
const OFFICE_RE = new RegExp(`\\.(${officeGroup})$`, 'i');

/** 路径结尾是代码 / 配置 / 纯文本扩展名。 */
const CODE_RE = new RegExp(`\\.(${codeGroup})$`, 'i');

/** 路径结尾是图片扩展名。 */
const IMAGE_RE = new RegExp(`\\.(${imageGroup})$`, 'i');

/** 路径结尾是音视频扩展名。 */
const MEDIA_RE = new RegExp(`\\.(${mediaGroup})$`, 'i');
const VIDEO_RE = new RegExp(`\\.(${videoGroup})$`, 'i');
const PDF_RE = new RegExp(`\\.(${pdfGroup})$`, 'i');
const MIND_RE = new RegExp(`\\.(${mindGroup})$`, 'i');

/** 链接 href 指向本地音视频（可带 `#` 片段，写法与 isMarkdownHref 同口径）。 */
const MEDIA_HREF_RE = new RegExp(`\\.(${mediaGroup})(\\#.*)?$`, 'i');

/**
 * 路径是否是一份 Markdown 文档。
 * 大小写不敏感；只看扩展名，不判断文件是否存在（存在性由调用方用 fileStat 区分）。
 */
export function isMarkdown(path) {
  return PATH_RE.test(path);
}

/**
 * 路径是否能在阅读器里打开（文档 + 图片，第 4 步再扩到代码）。
 * 目录树的灰显判定、计数口径、点击拦截一律用这个，不要用 `isMarkdown` 顶替——
 * 用 `isMarkdown` 会把图片判成打不开，目录树里就灰掉了。
 */
export function isOpenable(path) {
  return OPENABLE_RE.test(path);
}

/** 路径是否是办公文档（Word / 表格 / 演示 / PDF / 版式文档）。 */
export function isOffice(path) {
  return OFFICE_RE.test(String(path || ''));
}

/** 办公文档的类别称呼（如 Word 文档 / 表格文档）；不是办公文档返回空串。 */
export function officeLabel(path) {
  const m = /\.([^./\\]+)$/.exec(String(path || ''));
  if (!m) return '';
  const ext = m[1].toLowerCase();
  const g = OFFICE_GROUPS.find((x) => x.exts.includes(ext));
  return g ? g.name : '';
}

/**
 * 路径是否是一张图片。
 * 图片走独立的查看器渲染分支（不进 markdown 管线），所以打开前必须先分流——
 * 否则 `readText` 会把二进制读成乱码。
 */
export function isImage(path) {
  return IMAGE_RE.test(path);
}

/** 路径是否是一份本地音视频；走独立的媒体查看器分支，不读文本、不进 markdown 管线。 */
export function isMedia(path) {
  return MEDIA_RE.test(path);
}

export function isVideo(path) {
  return VIDEO_RE.test(path);
}

/** 路径是否是一份 PDF；走独立查看器分支（PDF.js 渲染），不读文本、不进 markdown 管线。 */
export function isPdf(path) {
  return PDF_RE.test(path);
}

/** 路径是否是一份脑图（XMind / FreeMind）；走独立查看器分支（mindview.js），不读文本、不进 markdown 管线。 */
export function isMind(path) {
  return MIND_RE.test(path);
}

/** href 是否指向本地音视频（正文链接点击后开媒体标签）。 */
export function isMediaHref(href) {
  return MEDIA_HREF_RE.test(href);
}

/**
 * 当前标签是否属于「有可读文本」的一类：Markdown / 代码 / 内置页都是，
 * 图片、音视频、PDF 与脑图都不是。搜索、大纲、设置项置灰这些守卫统一读它——
 * 每加一种非文本标签就只改这一处，不会漏掉散落各文件里的 `isImage` 判断。
 */
export function isTextTab(path) {
  return !isImage(path) && !isMedia(path) && !isPdf(path) && !isMind(path);
}

/**
 * 路径是否是代码 / 配置 / 纯文本文件。
 * 走独立的渲染分支（整篇当作一个代码块），**不进 markdown 管线**——
 * marked 会把 `<`、`#`、表格标记当 markdown 解析，代码文件过一遍就被改坏。
 */
export function isCode(path) {
  return CODE_RE.test(path);
}

/**
 * 扩展名 → highlight.js 语言名；不是代码文件返回空串。
 * 未知扩展名一律返回空串（不做文本兜底：宁可不显示，也不给一段乱码）。
 */
export function codeLang(path) {
  const m = /\.([^./\\]+)$/.exec(String(path || ''));
  return m ? CODE_LANG[m[1].toLowerCase()] || '' : '';
}

/**
 * 路径是否属于「纯文本视图」：扩展名在代码分支里，但映射为 highlight.js 的 plaintext
 * （txt / rst / log / env / mdx）。仍走代码视图（行号 / 复制 / 软换行），只是字体跟随
 * 「内容排版 → 字体」所选正文字体；代码 / 配置类固定等宽，不走这里。
 */
export function isPlain(path) {
  return isCode(path) && codeLang(path) === 'plaintext';
}

/**
 * 纯文本视图里按「文档正文」排版的扩展名：`txt`（成段文字）/ `rst`（Sphinx 文档源）/
 * `mdx`（文档站的 Markdown + JSX）。它们**不显示行号**，且行高更松、边框内边距更大
 * （render.js 给 .code-view 加 `is-prose`）；
 * `log` 每行一条记录、行号可定位日志；`env` 是配置——两者保持紧凑带行号。
 */
export const PROSE_TEXT_EXTS = new Set(['txt', 'rst', 'mdx']);

/** 纯文本视图是否按文档正文排版（无行号 + 更大的行高与内边距）。 */
export function isProseText(path) {
  const m = /\.([^./\\]+)$/.exec(String(path || ''));
  return !!(m && PROSE_TEXT_EXTS.has(m[1].toLowerCase()));
}

/**
 * 路径是否走**文本读取**链路（markdown + 代码 / 配置 / 纯文本）。
 * 图片与未知类型为假。全目录查找用它决定搜哪些文件——图片里没有可搜文本。
 */
export function isText(path) {
  return isMarkdown(path) || isCode(path);
}

/**
 * 图片所属目录的归一化 key（正斜杠、小写）。
 *
 * 用途：**每个目录只允许一个图片标签**。同一目录里的图片共用一个标签（翻页时原地
 * 换路径），不同目录的图片各开一个——这样多目录可以并存，而翻页永远只改本目录
 * 那个标签，不会碰到别的目录。用小写是因为 Windows 路径大小写不敏感，
 * `Assets/a.png` 与 `assets/b.png` 必须是同一个目录。
 */
export function imageDirKey(path) {
  const p = String(path || '').replace(/\\/g, '/');
  const i = p.lastIndexOf('/');
  return (i < 0 ? '' : p.slice(0, i)).toLowerCase();
}

/** 媒体标签也按目录复用（每个目录只留一个媒体标签），目录归一化口径与图片一致。 */
export function mediaDirKey(path) {
  return imageDirKey(path);
}

/**
 * 链接 href 是否指向一份 Markdown 文档（可带 `#锚点`）。
 * 与 `isMarkdown` 分开是因为 href 多一个锚点形态，合并成一个会放宽路径判断的口径。
 */
export function isMarkdownHref(href) {
  return HREF_RE.test(href);
}
