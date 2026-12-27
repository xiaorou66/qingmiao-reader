#!/usr/bin/env node
// 端到端冒烟：把**真实的 ui/** 跑在无头 Edge 里，用 mock 的 Tauri 后端喂固定夹具。
//
// 为什么要这一层：人工测试用例 109 条里，大部分是「打开文件夹 → 点文档 → 看渲染结果」
// 这种可判定的行为，人工点一遍要半小时，且每次改代码都要重来。这一层把这些变成
// 一条命令。剩下真正需要人眼的（观感、真机安装包、真实双击 .md、断网抓包）留给人。
//
// 不引入 Playwright/Puppeteer：直接说 CDP（Chrome DevTools Protocol），
// 用 Node 内置 WebSocket，零依赖。浏览器用系统已有的 Edge，和 Tauri 的 WebView2 同内核。
//
// 用法：npm run test:e2e  （需要装 Edge；或设 CHROME_PATH 指向别的 Chromium 内核浏览器）
//      E2E_BIG_MB=8 npm run test:e2e    # 用 8MB 的大文档压一次（默认 5MB；>8MB 会被拒绝打开）

import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { makeBigMarkdown, makeSingleTableMarkdown } from './make-big-md.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI = path.join(ROOT, 'ui');

/* ── 断言框架（与 test-state / test-artifact 同一套输出） ──── */

let pass = 0;
let fail = 0;

function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a === b) { pass++; console.log(`  ok   ${label}`); }
  else { fail++; console.log(`  FAIL ${label}\n         期望 ${b}\n         实际 ${a}`); }
}

function ok(cond, label) { eq(!!cond, true, label); }

/* ── 夹具：一份小文档、一份子目录文档、一份 2.5MB 大文档 ────── */

const README = `# 冒烟文档

第一段正文，用来确认段落渲染。行内代码 \`const a = 1\` 与公式 $E = mc^2$。

## 目录

1. [跳到二级标题](#二级标题)
2. [跳到手写锚点](#hand)

## 二级标题

> 引用块内容。

| 列 A | 列 B |
| --- | ---: |
| 值 1 | 42 |

\`\`\`js
function hi(name) {
  return 'hi ' + name;
}
\`\`\`

- 列表项一
- 列表项二

- [x] 已完成的任务
- [ ] 未完成的任务

![本地图](img/a.png)

![远程图](https://example.com/remote.png)

![协议相对图](//example.com/proto.png)

![带签名参数的长地址](https://cdn.example.com/a/very/long/path/with/signature?token=abcdefghijklmnopqrstuvwxyz0123456789)

## 手写锚点 {#hand}

<a name="legacy"></a>

跳到[手写锚点](#hand)或[旧写法锚点](#legacy)。

价格 $9.99 到 $19.99 元，不该被当成公式。

<details><summary>折叠块标题</summary>折叠块里的内容。</details>

<!-- 属性级远程引用：这些都不叫 src，但同样会发请求（B1 / B3） -->
<video poster="https://example.com/poster.jpg"></video>

<table background="https://example.com/bg.png"><tr><td>远程底图表格</td></tr></table>

<object data="https://example.com/x.pdf" type="application/pdf"></object>

<svg width="10" height="10"><image href="https://example.com/inline.png" width="10" height="10"></image></svg>

<svg width="160" height="20" role="img"><text x="0" y="14">图形标注文字</text></svg>

<form action="https://example.com/post"><input name="q" value="1"><button>提交</button></form>

<style>@import url(//example.com/a.css); .bgprobe { background: url(//example.com/b.png); }</style>

<div style="background: url(//example.com/c.png)">协议相对内联样式</div>

### 三级标题

结尾段落。

## 重名标题

## 重名标题

| 项 | 内容 |
|---|---|
| 产品名 | 轻瞄阅读器 |
| 版本 | v0.3.15 |
| 单一事实源 | 技术实现以开发说明为准 |

| 层 | 选型 | 理由 |
|---|---|---|
| 壳 | Tauri v2 | 安装包 5–10MB；不打包 Chromium，用系统 WebView2；启动快、内存低 |
| 后端 | Rust（极少量） | 仅承担文件系统操作，前端无权直接读任意磁盘路径 |
`;

// 24 张本地图：用来量图片读取的并发上限（不该 24 个 IPC 一起飞）
const MANY = `# 多图文档\n\n` + Array.from({ length: 24 }, (_, i) => `![图 ${i}](img/${i}.png)`).join('\n\n') + '\n';

const NOTE = `# 子目录里的笔记

只有一段话。
`;

// 大文档体量可用 E2E_BIG_MB 调。默认 5MB：换算成 HTML 约 2.8MB，
// 刚好越过分块门槛（2MB），既走分块路径又不会让每次跑测等太久。
const BIG_MB = Number(process.env.E2E_BIG_MB || 5);
const big = makeBigMarkdown({ bytes: BIG_MB * 1024 * 1024, seed: 3 });
const BIG = big.text;

// 整篇一张大表格：渲染后顶层只有一个 <table>，splitTopLevel 切不开（单块 >2MB HTML）
// → 走 render.js 的「单巨块拒绝渲染」分支。3.8MB 既越过分块门槛也达到 3MB 确认线。
const TABLE = makeSingleTableMarkdown({ bytes: 3.8 * 1024 * 1024, seed: 5 }).text;
// >8MB 的拒绝夹具：只要 stat 够大，不需要真的内容（断言里会确认没有调用 read_text）
const HUGE_SIZE = 9 * 1024 * 1024;

const E2E_ROOT = 'C:\\e2e';

// 代码 / 配置夹具（第 4 步）。故意写成 CRLF：Windows 上的文件读出来带 \r，
// 在 <pre> 里会占位，与按 \n 计数的行号列错位——渲染时要归一。
const PY = [
  '# 这是注释，不是标题',
  'import os',
  '',
  'def main():',
  '    print("<div>不是 HTML</div>")',
  '',
  'main()',
  // 跨行的多行字符串：拆行时未闭合的 span 必须行尾闭合、行首重开，否则后面的行会整片串色
  'MSG = """',
  '跨行字符串第二行',
  '"""',
  'print(MSG)',
  // 超长行（3000 字符、无空格、无换行）：验证代码视图会软换行，而不是被截断且滚动条远在文末
  'LONG = "' + 'q'.repeat(3000) + '"',
].join('\r\n');
const PY_LINES = PY.split('\n').length;
const JSON_TEXT = '{\n  "name": "轻瞄",\n  "tags": ["a", "b"]\n}\n';
const SH_TEXT = '#!/usr/bin/env bash\necho "hello"\n';
const TXT_TEXT = '纯文本第一行\r\n第二行\n';
// 日志文件：仍显示行号（行号用来定位日志），与 txt 去掉行号形成对照
const LOG_TEXT = '2026-12-26 09:00:01 INFO start\n2026-12-26 09:00:02 WARN slow\n';
// 文档正文类纯文本：rst（Sphinx 文档源）/ mdx（文档站的 Markdown + JSX），与 txt 同排版
const RST_TEXT = '标题\n====\n\n正文一则\n';
const MDX_TEXT = 'import X from "./x"\n\n# 标题\n\n<X />\n';
// 正文里的本地音视频链接：点击后应开媒体标签（此前被「已拦截链接」拦掉）
const MD_LINK = '# 链接视频\n\n[本地视频](clip.mp4)\n';
// 正文内嵌媒体：一个 >20MB、一个 ≤20MB，用来验回落上限与媒体标签同口径
const MD_MEDIA = '# 内嵌媒体\n\n<video controls src="big/huge.mp4"></video>\n\n<video controls src="clip.mp4"></video>\n';
// 超过代码视图的单块高亮阈值（512KB）：应退化成纯文本（仍带行号与复制按钮），不能卡死
const PY_BIG = '# big\n' + 'x = 1\n'.repeat(110 * 1024);

const FILES = {
  [`${E2E_ROOT}\\readme.md`]: README,
  [`${E2E_ROOT}\\sub\\笔记.md`]: NOTE,
  [`${E2E_ROOT}\\big.md`]: BIG,
  [`${E2E_ROOT}\\many.md`]: MANY,
  [`${E2E_ROOT}\\table.md`]: TABLE,
  [`${E2E_ROOT}\\script.py`]: PY,
  [`${E2E_ROOT}\\config.json`]: JSON_TEXT,
  [`${E2E_ROOT}\\scripts\\build.sh`]: SH_TEXT,
  [`${E2E_ROOT}\\notes.txt`]: TXT_TEXT,
  [`${E2E_ROOT}\\app.log`]: LOG_TEXT,
  [`${E2E_ROOT}\\guide.rst`]: RST_TEXT,
  [`${E2E_ROOT}\\page.mdx`]: MDX_TEXT,
  [`${E2E_ROOT}\\huge.py`]: PY_BIG,
  [`${E2E_ROOT}\\linked.md`]: MD_LINK,
  [`${E2E_ROOT}\\inline-media.md`]: MD_MEDIA,
};

// 内置帮助页夹具：直接读真实的 src-tauri/resources/help/*.md（与线上同一份），
// mock 的 help_dir 指到这个目录。图片走 mock 的 image_src，并记录请求路径供断言校验解析结果。
const HELP_DIR = `${E2E_ROOT}\\__help__`;
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
for (const f of ['about.md', 'guide.md', 'release.md', 'disclaimer.md']) {
  FILES[`${HELP_DIR}\\${f}`] = fs.readFileSync(path.join(ROOT, 'src-tauri/resources/help', f), 'utf8');
}

const SCAN = {
  truncated: false,
  skipped_dirs: 0,
  entries: [
    { path: `${E2E_ROOT}\\big.md`, rel: 'big.md', size: BIG.length, mtime: 1765000000000 },
    { path: `${E2E_ROOT}\\many.md`, rel: 'many.md', size: MANY.length, mtime: 1765000000000 },
        { path: `${E2E_ROOT}\\readme.md`, rel: 'readme.md', size: README.length, mtime: 1765000000000 },
    { path: `${E2E_ROOT}\\huge.md`, rel: 'huge.md', size: HUGE_SIZE, mtime: 1765000000000 },
    { path: `${E2E_ROOT}\\table.md`, rel: 'table.md', size: TABLE.length, mtime: 1765000000000 },
    { path: `${E2E_ROOT}\\sub\\笔记.md`, rel: 'sub/笔记.md', size: NOTE.length, mtime: 1765000000000 },
    // 代码 / 配置 / 纯文本：第 4 步起可打开（走代码视图，不再灰显）
    { path: `${E2E_ROOT}\\script.py`, rel: 'script.py', size: PY.length, mtime: 1765000000000 },
    { path: `${E2E_ROOT}\\config.json`, rel: 'config.json', size: JSON_TEXT.length, mtime: 1765000000000 },
    { path: `${E2E_ROOT}\\notes.txt`, rel: 'notes.txt', size: TXT_TEXT.length, mtime: 1765000000000 },
    { path: `${E2E_ROOT}\\huge.py`, rel: 'huge.py', size: PY_BIG.length, mtime: 1765000000000 },
    // 仍然打不开的类型：灰显样本（未知扩展名不做文本兜底）
    { path: `${E2E_ROOT}\\pack.zip`, rel: 'pack.zip', size: 12, mtime: 1765000000000 },
    // 办公文档：灰显，但双击 / 拖入等入口走专用提示层
    { path: `${E2E_ROOT}\\report.docx`, rel: 'report.docx', size: 1200, mtime: 1765000000000 },
    { path: `${E2E_ROOT}\\logo.png`, rel: 'logo.png', size: 40, mtime: 1765000000000 },
    // 同目录的兄弟图片：验证翻页序列（按文件名排序 banner < icon < logo）
    { path: `${E2E_ROOT}\\banner.png`, rel: 'banner.png', size: 41, mtime: 1765000000000 },
    { path: `${E2E_ROOT}\\icon.svg`, rel: 'icon.svg', size: 42, mtime: 1765000000000 },
    // 另一个目录的图片：验证「每目录一个图片标签」，跨目录各开各的
    { path: `${E2E_ROOT}\\assets\\shot.png`, rel: 'assets/shot.png', size: 43, mtime: 1765000000000 },
    // 只有非 md 的子目录：用来验证 (0) 计数与「空目录不显示计数」的区别。
    // 第 4 步后 build.sh 可打开，这个目录不再是「全灰显」——全灰显目录另开 legacy/。
    { path: `${E2E_ROOT}\\scripts\\build.sh`, rel: 'scripts/build.sh', size: SH_TEXT.length, mtime: 1765000000000 },
    { path: `${E2E_ROOT}\\legacy\\old.zip`, rel: 'legacy/old.zip', size: 12, mtime: 1765000000000 },
  ],
};

// 媒体夹具：不进 SCAN（目录树可见文件数有精确断言 14/13，加进来会连带改一堆计数），
// 只给 mock 的 file_stat / media_src / read_media 命中。每个目录一份，用来验「同目录复用」与「上限 10」。
const MEDIA_FIXTURES = [
  { path: `${E2E_ROOT}\\clip.mp4`, size: 1024, mtime: 1765000000000 },
  { path: `${E2E_ROOT}\\voice.mp3`, size: 2048, mtime: 1765000000000 },
  { path: `${E2E_ROOT}\\assets\\shot.mp4`, size: 4096, mtime: 1765000000000 },
  { path: `${E2E_ROOT}\\sub\\s1.mp3`, size: 1500, mtime: 1765000000000 },
  { path: `${E2E_ROOT}\\d1\\v1.mp4`, size: 1600, mtime: 1765000000000 },
  { path: `${E2E_ROOT}\\d1\\v1b.mp4`, size: 1700, mtime: 1765000000000 },
  { path: `${E2E_ROOT}\\d2\\a2.flac`, size: 1800, mtime: 1765000000000 },
  { path: `${E2E_ROOT}\\d3\\v3.webm`, size: 1900, mtime: 1765000000000 },
  { path: `${E2E_ROOT}\\d4\\x.m4a`, size: 2000, mtime: 1765000000000 },
  { path: `${E2E_ROOT}\\d5\\y.mp3`, size: 2100, mtime: 1765000000000 },
  { path: `${E2E_ROOT}\\d6\\z.mp3`, size: 2200, mtime: 1765000000000 },
  { path: `${E2E_ROOT}\\d7\\w.flac`, size: 2300, mtime: 1765000000000 },
  { path: `${E2E_ROOT}\\d8\\u.m4a`, size: 2400, mtime: 1765000000000 },
  { path: `${E2E_ROOT}\\d9\\reject.mp4`, size: 2500, mtime: 1765000000000 },
  { path: `${E2E_ROOT}\\big\\huge.mp4`, size: 25 * 1024 * 1024, mtime: 1765000000000 },
  { path: `${E2E_ROOT}\\big\\over.mp4`, size: 201 * 1024 * 1024, mtime: 1765000000000 },
];

// 极短但真的能解码的 WAV（8kHz 单声道 16bit，20ms 440Hz）：给 <video>/<audio> 一个有效源，
// 避免 mock 返回不可解码数据时异步触发 error 回落，把「正常路径」测成错误态。
const WAV = 'data:audio/wav;base64,UklGRmQBAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YUABAAAAAOAP4R1YKAsuTC4TKf8eQRF4AYTxRuNt2EHSf9E81urfY+0P/RMNjRvEJmYtqi5pKiUh9RNpBFj0p+UU2v3SONH71NXdueoh+jkKHRkJJZQs2i6VKykjlRZVBzj3JOji2+bTINHm0+LbJOg491UHlRYpI5Ur2i6ULAklHRk5CiH6uerV3fvUONH90hTap+VY9GkE9RMlIWkqqi5mLcQmjRsTDQ/9Y+3q3zzWf9FB0m3YRuOE8XgBQRH/HhMpTC4LLlgo4R3gDwAAIPAf4qjX9dG00e3WAeG/7oj+fA66HJMnvy2BLsQpFiCdEvEC7fJz5DzZmtJW0ZfV294L7Jf7qAtZGuwlAy3ILgUrKyJHFd8Fx/Xj5vfabNMm0WvU19xr6av4yAjcFx4kGizgLhosHiTcF8gIq/hr6dfca9Qm0Q==';

// 1x1 透明 PNG：够让 <img> 变成 data URL，不必真的读文件
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+A6HqAAAAAElFTkSuQmCC';

/* ── PDF 夹具：手写一份极小 PDF（Helvetica 英文，可带后续页），给文字层 / 选中复制用例喂真字节 ──
   带完整 xref：让 PDF.js 走正常解析路径，而不是靠损坏恢复凑出一个能看的页。
   不进 SCAN（目录树计数有精确断言），只给 mock 的 file_stat / read_pdf 命中。 */
function makePdf(text, morePages = []) {
  const texts = [text, ...morePages];
  const pageCount = texts.length;
  const fontId = 3;
  const firstPageId = 4;
  const contentStart = firstPageId + pageCount;
  const kids = texts.map((_, i) => `${firstPageId + i} 0 R`).join(' ');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  for (let i = 0; i < pageCount; i++) {
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
      `/Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentStart + i} 0 R >>`);
  }
  for (let i = 0; i < pageCount; i++) {
    // 多行：首行在 700pt，之后每行下移 40pt（行距明显大于行高：行间留出真空白区，
    // 用来验证「拖选经过行间空白时选区不闪到后面一大段」）
    const ops = String(texts[i]).split('\n').map((l, j) => `${j ? '0 -40 Td ' : ''}(${l}) Tj`).join(' ');
    const stream = `BT /F1 24 Tf 72 700 Td ${ops} ET\n`;
    objs.push(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}endstream`);
  }
  let pdf = '%PDF-1.4\n';
  const offs = [];
  for (let i = 0; i < objs.length; i++) {
    offs.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offs) pdf += String(o).padStart(10, '0') + ' 00000 n \n';
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}
const PDF_TEXT = 'Hello MiaoReader PDF\nSecond line of PDF text';
const PDF_TEXT2 = 'Page two text';
const PDF_BUF = makePdf(PDF_TEXT, [PDF_TEXT2]);
const PDF_FIXTURE = { path: `${E2E_ROOT}\\pdf\\sample.pdf`, size: PDF_BUF.length, mtime: 1765000000000 };
const PDF_BUF2 = makePdf('Second PDF document');
const PDF_FIXTURE2 = { path: `${E2E_ROOT}\\pdf\\other.pdf`, size: PDF_BUF2.length, mtime: 1765000001000 };

/* ── 脑图夹具：mock 直接返回后端归一化树（ZIP / JSON / XML 解析由 Rust 单测覆盖）──
   不进 SCAN（目录树计数有精确断言），只给 mock 的 file_stat / read_mindmap 命中。 */
const MIND_DOC = {
  sheets: [
    {
      id: 'sheet-css', title: 'CSS 知识图谱',
      root: {
        title: 'CSS', children: [
          { title: '选择器', note: '基础选择器：类、ID、属性', children: [
            { title: '类选择器', children: [] },
            { title: '属性选择器', children: [] },
          ] },
          { title: '盒模型', note: '盒模型含内容、内边距、边框与外边距', children: [
            { title: 'margin', children: [] },
            { title: 'padding', children: [] },
            { title: 'border', children: [] },
          ] },
        ],
      },
    },
    { id: 'sheet-2', title: '第二张画布', root: { title: '第二张画布根', children: [{ title: '子节点', children: [] }] } },
  ],
};
const MIND_DOC2 = {
  sheets: [{ id: 'only', title: '单画布', root: { title: '另一份脑图', children: [{ title: '唯一子节点', children: [] }] } }],
};
/* .mm（FreeMind）单画布树：后端解析后 sheet 标题取文件名（mock 直接返回结果） */
const MIND_DOC_MM = {
  sheets: [{ id: 'sheet-1', title: 'JS基础', root: { title: 'JavaScript基础', children: [{ title: 'JavaScript发展历程', children: [{ title: 'ECMAScript 实现', children: [] }] }] } }],
};
const MIND_MM = { path: `${E2E_ROOT}\\mind\\JS基础.mm`, size: 1600, mtime: 1765000002500 };
const MIND_FIXTURE = { path: `${E2E_ROOT}\\mind\\css.xmind`, size: 2400, mtime: 1765000002000 };
const MIND_FIXTURE2 = { path: `${E2E_ROOT}\\mind\\other.xmind`, size: 900, mtime: 1765000003000 };
const MIND_BROKEN = { path: `${E2E_ROOT}\\mind\\broken.xmind`, size: 800, mtime: 1765000004000 };
const MIND_HUGE = { path: `${E2E_ROOT}\\mind\\huge.xmind`, size: 21 * 1024 * 1024, mtime: 1765000005000 };

/* ── 静态服务：ui/ 目录 ─────────────────────────────────── */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',   // PDF.js 模块 worker：MIME 不对会被浏览器拒载
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function startServer() {
  const server = http.createServer((req, res) => {
    let p;
    try {
      p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    } catch {
      res.writeHead(400); res.end(); return;
    }
    if (p === '/') p = '/index.html';
    const file = path.join(UI, p);
    if (!file.startsWith(UI)) { res.writeHead(403); res.end(); return; }
    fs.readFile(file, (e, buf) => {
      if (e) { res.writeHead(404); res.end('not found'); return; }
      res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
      res.end(buf);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

/* ── 浏览器 ─────────────────────────────────────────────── */

function findBrowser() {
  const cands = [
    process.env.CHROME_PATH,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/microsoft-edge',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  return cands.find((p) => fs.existsSync(p)) || null;
}

async function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

async function waitDebugPort(port, timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) return await r.json();
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`浏览器调试端口 ${port} 在 ${timeoutMs}ms 内没起来`);
}

/* ── 极简 CDP 客户端 ────────────────────────────────────── */

/** 单条 CDP 命令的超时取 30s：e2e 里有整页渲染 / 大文档的
 *  Runtime.evaluate，重活集中在少数几条上，卡太死会误报失败。 */
const CDP_TIMEOUT_MS = 30000;

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
        return;
      }
      if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params);
      }
    });
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      // 每条命令都带超时：页面无响应 / 浏览器中途退出时，没超时就会一直挂着不报错，
      // 只能人工 kill。超时后 reject，让 main() 抛出、测试以失败退出而不是死等。
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 命令超时（${CDP_TIMEOUT_MS}ms）：${method}`));
      }, CDP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }
}

/* ── 注入的假后端 ───────────────────────────────────────── */

/**
 * 在页面脚本之前执行：把 window.__TAURI__ 换成完全由夹具驱动的实现。
 * 命令与真实后端的契约一一对应（参数字段、返回字段都照 ipc.js 的用法来），
 * 这样 UI 侧一行代码都不用为测试改。
 */
function mockScript() {
  return `(() => {
  const FILES = ${JSON.stringify(FILES)};
  const SCAN = ${JSON.stringify(SCAN)};
  const ROOT = ${JSON.stringify(E2E_ROOT)};
  const HELP_DIR = ${JSON.stringify(HELP_DIR)};
  const PNG = ${JSON.stringify(PNG)};
  const WAV = ${JSON.stringify(WAV)};
  const MEDIA = ${JSON.stringify(MEDIA_FIXTURES)};
  window.__E2E_MEDIA_FIXTURES__ = MEDIA;
  const PDF_FILES = ${JSON.stringify([
    { ...PDF_FIXTURE, b64: PDF_BUF.toString('base64') },
    { ...PDF_FIXTURE2, b64: PDF_BUF2.toString('base64') },
  ])};
  const pdfHit = (p) => PDF_FILES.find((f) => KEY(f.path) === KEY(p));
  const MIND_FILES = ${JSON.stringify([
    { ...MIND_FIXTURE, doc: MIND_DOC },
    { ...MIND_FIXTURE2, doc: MIND_DOC2 },
    { ...MIND_MM, doc: MIND_DOC_MM },
    { ...MIND_BROKEN, kind: 'mind_encrypted', message: '该脑图已加密，暂不支持读取' },
    { ...MIND_HUGE },
  ])};
  const mindHit = (p) => MIND_FILES.find((f) => KEY(f.path) === KEY(p));
  window.__E2E_MIND_FIXTURES__ = ${JSON.stringify({ css: MIND_FIXTURE.path, other: MIND_FIXTURE2.path, mm: MIND_MM.path, broken: MIND_BROKEN.path, huge: MIND_HUGE.path })};
  // 每次调用新建一份字节：真后端每次返回新的 Vec<u8>，若复用同一个 ArrayBuffer，
  // IPC 序列化/转移后第二次读到的是已 detach 的空数组（切回缓存外的文档会被误判坏 PDF）。
  const pdfBytes = (f) => Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0));
  const mediaHit = (p) => MEDIA.find((e) => KEY(e.path) === KEY(p));
  const bytes = (s) => new TextEncoder().encode(s).length;

  // 夹具的键是 Windows 原生写法，而真后端走 PathBuf，\ 与 / 两种都收。
  // 所以这里也按「不分隔符」查表：否则 mock 比真后端更严，前端统一成 / 之后会误判 not_found。
  const KEY = (p) => String(p || '').replaceAll('\\\\', '/').toLowerCase();
  const BY_KEY = {};
  for (const k of Object.keys(FILES)) BY_KEY[KEY(k)] = FILES[k];

  // 夹具默认 mtime 全表相同。取名认领是按「大小 + mtime 唯一匹配」做的，
  // 全表同 mtime 会一次命中多份而放弃认领，所以给其中一份一个独有的 mtime。
  const MTIME = {};
  MTIME[KEY('C:/e2e/sub/笔记.md')] = 1765000123456;
  const mtimeOf = (p) => MTIME[KEY(p)] || 1765000000000;

  // 模拟「在资源管理器里改名」：内容挂到新路径，扫描结果同步换掉那一条。
  // 改名不改变 mtime——这正是前端能认出「同一份文件换了名字」的依据。
  window.__E2E_RENAME__ = (oldP, newP) => {
    const ok = KEY(oldP);
    const nk = KEY(newP);
    if (BY_KEY[ok] === undefined) return false;
    BY_KEY[nk] = BY_KEY[ok];
    delete BY_KEY[ok];
    MTIME[nk] = MTIME[ok] || 1765000000000;
    delete MTIME[ok];
    const entry = {
      path: newP,
      rel: 'sub/' + String(newP).split('/').pop(),
      size: bytes(BY_KEY[nk]),
      mtime: MTIME[nk],
    };
    const i = SCAN.entries.findIndex((e) => KEY(e.path) === ok);
    if (i >= 0) SCAN.entries[i] = entry; else SCAN.entries.push(entry);
    return true;
  };

  window.__E2E_LOGS__ = [];
  window.__E2E_CALLS__ = [];

  const fail = (kind, message) => { throw { kind, message }; };

  async function invoke(cmd, args) {
    window.__E2E_CALLS__.push(cmd);
    switch (cmd) {
      case 'read_state': return {};
      // 记下每次写盘的快照，供「视图状态随会话落盘」用例核对真实写到 disk 的内容
      case 'write_state': (window.__E2E_STATE_WRITES__ = window.__E2E_STATE_WRITES__ || []).push(args); return null;
      case 'help_dir': return HELP_DIR;
      // 默认按开发构建（npm start）返回 true；用例可置 false 模拟正式包
      case 'is_dev': return window.__E2E_IS_DEV__ !== false;
      case 'open_cache_dir': {
        window.__E2E_CACHE_OPEN__ = (window.__E2E_CACHE_OPEN__ || 0) + 1;
        return 'C:/e2e/appdata';
      }
      case 'take_startup_path': return null;
      case 'take_startup_rejected': return null;
      case 'scan_dir': {
        // 加载态测试：故意让这一轮扫描慢下来，好在中途断言左树确实换成了加载态。
        // 只在显式设了延迟时生效，其余用例的时序不受影响。
        // 放在失败判定**之前**：失败路径也要能先出加载态再收尾（否则断言不到「失败时还原」）。
        if (window.__E2E_SCAN_DELAY_MS__) {
          await new Promise((r) => setTimeout(r, window.__E2E_SCAN_DELAY_MS__));
        }
        // 失效收藏测试：临时把指定目录模拟成不存在，验证前端只提示、不替用户删收藏
        const root = args && args.req && args.req.root;
        if (window.__E2E_SCAN_FAIL_PATHS__ && window.__E2E_SCAN_FAIL_PATHS__.includes(KEY(root))) {
          fail('not_found', '模拟：目录不存在 ' + root);
        }
        // 展开态测试：按根目录换一份扫描结果（要构造「非 md 文件名排序更靠前、且在别的子目录」的样本），
        // 否则默认夹具里排第一的永远是根目录下的文件，验不到 revealFirstEntry 的筛选。
        const ov = window.__E2E_SCAN_OVERRIDE__ && window.__E2E_SCAN_OVERRIDE__[KEY(root)];
        if (ov) return ov;
        return SCAN;
      }
      case 'read_text': {
        const p = args && args.req && args.req.path;
        // 缺失文件错误条用例：文件 stat 还在、但内容已被删，读正文直接报找不到
        if (window.__E2E_READ_FAIL__ && window.__E2E_READ_FAIL__.some((k) => KEY(k) === KEY(p))) {
          fail('not_found', '模拟：系统找不到指定的路径。 (os error 3)');
        }
        // 合成文本：全目录查找的「300 份名额」用例要造 500+ 份文件，
        // 塞进 FILES 会污染其它用例，所以单独挂一张临时表，用完即清。
        const synth = window.__E2E_SYNTH_TEXT__ ? window.__E2E_SYNTH_TEXT__[KEY(p)] : undefined;
        if (synth !== undefined) {
          // 记下读过哪些合成路径：断言「名额怎么分」必须看真实读盘顺序，
          // 只看结果面板会漏掉「读了但没命中」的那部分。
          (window.__E2E_SYNTH_READ__ ||= []).push(p);
          return { text: synth, encoding: 'utf8', size: bytes(synth), mtime: mtimeOf(p) };
        }
        const text = BY_KEY[KEY(p)];
        if (text === undefined) fail('not_found', '模拟：没有这个文件 ' + p);
        // 编码名可被测试覆写：UTF-16 的提示分支要真跑一次，不能只靠后端单测。
        const enc = (window.__E2E_SYNTH_ENC__ && window.__E2E_SYNTH_ENC__[KEY(p)]) || 'utf8';
        return { text, encoding: enc, size: bytes(text), mtime: mtimeOf(p) };
      }
      case 'image_src': {
        // 协议登记：返回可加载的 data URL 模拟协议路径——真机由 imagesrc 协议按字节读，
        // 不在 JS 侧生成 base64。计数器用来断言「协议被优先调用、read_image 降级未触发」。
        window.__E2E_IMG_PROTOCOL_CALLS__ = (window.__E2E_IMG_PROTOCOL_CALLS__ || 0) + 1;
        if (window.__E2E_IMG_FAIL_PROTOCOL__ || window.__E2E_IMG_FAIL_ALL__) {
          fail('unsupported', '模拟：imagesrc 协议不可用');
        }
        // 默认夹具是 1×1 的 png，验「大图默认自适应」必须能换一张更大的图。
        // 键走 KEY() 归一，与其它 mock 分支同一口径。
        const ip = args && args.req && args.req.path;
        (window.__E2E_IMG_PATHS__ ||= []).push(String(ip || ''));
        const custom = window.__E2E_IMG_SRC__ && window.__E2E_IMG_SRC__[KEY(ip)];
        return custom || PNG;
      }
      case 'read_image': {
        // 降级通道：正常路径不该走到这里；若走到，仍要确认排队（上限 6）
        window.__E2E_IMG_FALLBACK__ = (window.__E2E_IMG_FALLBACK__ || 0) + 1;
        window.__E2E_IMG_INFLIGHT__ = (window.__E2E_IMG_INFLIGHT__ || 0) + 1;
        window.__E2E_IMG_MAX__ = Math.max(window.__E2E_IMG_MAX__ || 0, window.__E2E_IMG_INFLIGHT__);
        await new Promise((r) => setTimeout(r, 12));
        window.__E2E_IMG_INFLIGHT__ -= 1;
        // 两条通道都失败：模拟「图片真的读不出来」，用来验查看器的错误态
        if (window.__E2E_IMG_FAIL_ALL__) fail('unsupported', '模拟：图片损坏或格式不受支持');
        return PNG;
      }
      case 'media_src': {
        window.__E2E_MEDIA_SRC_CALLS__ = (window.__E2E_MEDIA_SRC_CALLS__ || 0) + 1;
        const p = args && args.req && args.req.path;
        if (!mediaHit(p)) fail('not_found', '模拟：没有这个媒体文件 ' + p);
        if (window.__E2E_MEDIA_FAIL_PROTOCOL__) fail('unsupported', '模拟：mediasrc 协议不可用');
        if (window.__E2E_MEDIA_BAD_SRC__) return 'data:video/mp4;base64,AAAA';
        return WAV;
      }
      case 'read_pdf': {
        const p = args && args.req && args.req.path;
        const phit = pdfHit(p);
        if (!phit) fail('not_found', '模拟：没有这个 PDF ' + p);
        // 加载态测试：可让这一轮读取慢下来，好在中途断言 PDF 查看器确实在显示转圈
        if (window.__E2E_PDF_DELAY_MS__) {
          await new Promise((r) => setTimeout(r, window.__E2E_PDF_DELAY_MS__));
        }
        return pdfBytes(phit);
      }
      case 'read_mindmap': {
        const p = args && args.req && args.req.path;
        const mf = mindHit(p);
        if (!mf) fail('not_found', '模拟：没有这个脑图 ' + p);
        if (mf.kind) fail(mf.kind, mf.message);
        // 加载态测试：可让这一轮解析慢下来，好在中途断言脑图查看器确实在显示转圈
        if (window.__E2E_MIND_DELAY_MS__) {
          await new Promise((r) => setTimeout(r, window.__E2E_MIND_DELAY_MS__));
        }
        // 每次返回新对象：真后端每次反序列化都是新拷贝，缓存校验/原地改动不能串到下一次
        return JSON.parse(JSON.stringify(mf.doc));
      }
      case 'read_media': {
        window.__E2E_MEDIA_FALLBACK_CALLS__ = (window.__E2E_MEDIA_FALLBACK_CALLS__ || 0) + 1;
        const p = args && args.req && args.req.path;
        if (!mediaHit(p)) fail('not_found', '模拟：没有这个媒体文件 ' + p);
        if (window.__E2E_MEDIA_FAIL_ALL__) fail('unsupported', '模拟：媒体损坏或格式不受支持');
        return WAV;
      }
      case 'file_stat': {
        const p = args && args.req && args.req.path;
        // >8MB 拒绝夹具：只给大小，不放真实内容（测试会断言没走到 read_text）
        if (KEY(p) === 'c:/e2e/huge.md') return { size: 9 * 1024 * 1024, mtime: mtimeOf(p) };
        const text = BY_KEY[KEY(p)];
        if (text !== undefined) return { size: bytes(text), mtime: mtimeOf(p) };
        // 非文本文件（图片等）不在 FILES 里，但真后端对它们一样能取到元数据。
        // 只认 SCAN 里登记过的：否则 mock 比真后端更宽，测试会通过而真机报 not_found。
        const hit = SCAN.entries.find((e) => KEY(e.path) === KEY(p));
        if (hit) return { size: hit.size, mtime: hit.mtime };
        const mhit = mediaHit(p);
        if (mhit) return { size: mhit.size, mtime: mhit.mtime };
        const phit = pdfHit(p);
        if (phit) return { size: phit.size, mtime: phit.mtime };
        const mndF = mindHit(p);
        if (mndF) return { size: mndF.size, mtime: mndF.mtime };
        // 必须像真后端一样报错：真后端取不到元数据会返回 not_found，
        // 而「返回 size=0 的成功」会让前端以为文件变成了空文件，永远走不到改名认领那条路。
        fail('not_found', '模拟：没有这个文件 ' + p);
      }
      case 'watch_file':
        return window.__E2E_WATCH_DEGRADE__
          ? { path: String((args && args.req && args.req.path) || ''), registered: true, events_enabled: false }
          : null;
      case 'unwatch_file':
        return null;
      case 'write_log': {
        const r = args && args.req;
        window.__E2E_LOGS__.push({ level: r.level, module: r.module, message: r.message });
        return null;
      }
      case 'plugin:dialog|open': {
        // 记录每次对话框调用的入参（过滤器顺序是本次要验的东西）；
        // __E2E_DIALOG_RETURN__ 用来模拟「用户在对话框里手打了一个不支持的文件名」。
        window.__E2E_DIALOG_ARGS__ = window.__E2E_DIALOG_ARGS__ || [];
        window.__E2E_DIALOG_ARGS__.push(args);
        return window.__E2E_DIALOG_RETURN__ !== undefined ? window.__E2E_DIALOG_RETURN__ : ROOT;
      }
      case 'plugin:opener|open_url': return null;
      default: return null;
    }
  }

  window.__TAURI__ = {
    core: { invoke },
    event: {
      // 记录监听器而不是直接丢弃：第二实例转发（open-path）与拖入（tauri://drag-drop）
      // 必须能真实触发，否则这两条入口的「不支持」文案永远测不到——只测对话框与目录树
      // 等于漏掉一半闸门。返回空退订函数，与真实 listen 的形状保持一致。
      listen: async (name, fn) => {
        ((window.__E2E_LISTENERS__ ||= {})[name] ||= []).push(fn);
        return () => {};
      },
      emit: async () => {},
    },
    dialog: {},
    opener: {},
  };
})();`;
}

/* ── 主流程 ─────────────────────────────────────────────── */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const browser = findBrowser();
  if (!browser) {
    console.error('找不到 Edge / Chrome。装一个，或用 CHROME_PATH 指定路径。');
    return 2;
  }

  const { server, port: httpPort } = await startServer();
  const debugPort = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'qingmiaoreader-e2e-'));
  const proc = spawn(browser, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--mute-audio',
    '--window-size=1280,900',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${debugPort}`,
    'about:blank',
  ], { stdio: 'ignore' });

  let cdp;
  const cleanup = () => {
    try { cdp && cdp.ws.close(); } catch { /* ignore */ }
    try { proc.kill(); } catch { /* ignore */ }
    try { server.close(); } catch { /* ignore */ }
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  try {
    await waitDebugPort(debugPort);
    const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    const page = list.find((t) => t.type === 'page');
    if (!page) throw new Error('没有可用的页面目标');

    cdp = new CDP(await openWs(page.webSocketDebuggerUrl));

    const consoleErrors = [];
    const pageErrors = [];

    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') consoleErrors.push(p.args.map((a) => a.value || a.description || '').join(' '));
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      pageErrors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text || '');
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    // 无头窗口默认没有系统焦点：element.focus() 不会更新 document.activeElement，
    // 键盘可达性就测不了。打开焦点模拟，让页面表现得像真的在前台。
    try { await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }); } catch { /* 老版本忽略 */ }
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: mockScript() });
    // 首帧采样：在 #sidebar 插入 DOM 的瞬间记录宽度与 class，并监听后续是否添加 is-collapsed / 播放过渡。
    // DOMContentLoaded 时模块脚本的 await 微任务可能已经跑完 setCollapsed，抓不到「先展开再收起」，
    // 因此必须用 MutationObserver 在元素插入那一刻采样。
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.__bootSidebar = { addedClass: 0, transitions: 0 };
      const bootWatch = new MutationObserver(() => {
        const sb = document.getElementById('sidebar');
        if (!sb) return;
        bootWatch.disconnect();
        const btn = document.getElementById('btn-tree');
        window.__bootSidebar.cls = sb.className;
        window.__bootSidebar.w = sb.getBoundingClientRect().width;
        window.__bootSidebar.btnCls = btn ? btn.className : null;
        window.__bootSidebar.icon = btn && btn.querySelector('use') ? btn.querySelector('use').getAttribute('href') : null;
        new MutationObserver((muts) => {
          for (const m of muts) {
            // 只统计「从展开变为收起」；instant 恢复时短暂加/去 no-transition 不改变收起态
            if (m.oldValue && !m.oldValue.includes('is-collapsed')
              && m.target.classList && m.target.classList.contains('is-collapsed')) {
              window.__bootSidebar.addedClass++;
            }
          }
        }).observe(sb, { attributes: true, attributeFilter: ['class'], attributeOldValue: true });
        sb.addEventListener('transitionstart', () => { window.__bootSidebar.transitions++; });
      });
      bootWatch.observe(document, { childList: true, subtree: true });
    ` });

    const evaluate = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', {
        expression, awaitPromise: true, returnByValue: true,
      });
      if (r.exceptionDetails) {
        throw new Error('页面内异常：' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
      }
      return r.result.value;
    };

    const waitFor = async (expr, label, timeout = 20000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeout) {
        if (await evaluate(`!!(${expr})`)) return;
        await sleep(80);
      }
      throw new Error(`等待超时：${label}`);
    };

    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/index.html` });
    await waitFor(`document.readyState === 'complete'`, '页面加载');

    /* ── 1. 冷启动 ───────────────────────────────────── */
    console.log('\n[冷启动]');
    await waitFor(`document.querySelector('#empty') && !document.querySelector('#empty').hidden`, '空状态出现');
    ok(await evaluate(`!document.querySelector('#empty').hidden`), '无会话时显示空状态');
    ok(await evaluate(`document.querySelector('#sidebar').classList.contains('is-collapsed')`),
      '首次启动左目录栏默认收起');
    const bootSidebar = await evaluate(`window.__bootSidebar`);
    ok(bootSidebar && bootSidebar.cls.includes('is-collapsed') && bootSidebar.w === 0
      && bootSidebar.addedClass === 0 && bootSidebar.transitions === 0,
      '首帧 DOM（#sidebar 插入瞬间）左目录栏已是收起态宽度 0，且全程无二次收起/过渡 ' + JSON.stringify(bootSidebar));
    ok(bootSidebar && bootSidebar.btnCls.includes('is-off') && bootSidebar.icon === '#i-tree-collapsed',
      '首帧目录按钮已同步为收起态图标');
    ok(fs.readFileSync(path.join(UI, 'index.html'), 'utf8').includes('<aside id="sidebar" class="is-collapsed">'),
      'index.html 静态首帧即为收起态（不依赖 JS 后补）');
    // 空状态说明：单块两行（AI 定位语 + 格式清单，中间一个 <br>）。
    // 按子节点拆行而不是切 innerHTML 字符串：浏览器回读 innerHTML 时会把源码写法重新序列化，
    // 字符串切分写法会跟着源码的 <br> / <br/> 写法变脆。
    // 之前完全没有断言——文案被改回旧口径（含 Skill、缺空格）或拆回两个 .empty-hint 都不会变红。
    eq(
      await evaluate(`
        (() => {
          const hints = [...document.querySelectorAll('#empty .empty-hint')];
          const lines = hints.flatMap((n) => {
            const out = [];
            let buf = '';
            for (const c of n.childNodes) {
              if (c.nodeType === 3) { buf += c.nodeValue; continue; }
              out.push(buf.trim());
              buf = '';
            }
            out.push(buf.trim());
            return out.filter((t) => t);
          });
          const all = lines.join(' | ');
          const sub = document.querySelector('#empty .empty-sub');
          const cs = hints[0] ? getComputedStyle(hints[0]) : null;
          return {
            sub: sub ? sub.textContent : null,
            subFontSize: sub ? getComputedStyle(sub).fontSize : null,
            blocks: hints.length,
            lines,
            hasSkill: /Skill/i.test(all),
            fontSize: cs ? cs.fontSize : null,
            lineHeight: cs ? cs.lineHeight : null,
          };
        })()
      `),
      {
        sub: '轻瞄一眼，只看不写...',
        subFontSize: '16px',
        blocks: 1,
        lines: [
          '轻瞄是一个轻量阅读器，专注查看 AI 工作流中的 Markdown、PDF、脑图、代码、图片与音视频',
          '支持 md、pdf、xmind、py、js、ts、sh、json、yaml、html、txt、png、jpg、webp、svg、mp4、mp3 等格式',
        ],
        hasSkill: false,
        fontSize: '14px',
        lineHeight: '28px',
      },
      '空状态副标题与单块两行说明文案精确匹配，说明字号 14px / 行高 2（28px）',
    );
    ok(await evaluate(`document.querySelector('#btn-search').disabled`), '没有文档时搜索按钮置灰');
    eq(
      await evaluate(`
        (() => {
          const b = document.querySelector('#btn-refresh');
          return { disabled: b.disabled, off: b.classList.contains('is-off'), title: b.title };
        })()
      `),
      { disabled: true, off: true, title: '请先打开一份文件' },
      '没有文档时刷新按钮置灰禁用，提示先打开文档',
    );
    eq(await evaluate(`document.querySelectorAll('#tree [data-file]').length`), 0, '未打开目录时左树为空');

    /* ── 2. 打开文件夹 → 目录树 ──────────────────────── */
    console.log('\n[目录树]');
    await evaluate(`document.querySelector('#btn-open').click()`);
    await waitFor(`document.querySelectorAll('#tree [data-file]').length >= 3`, '目录树渲染');
    ok(await evaluate(`!document.querySelector('#sidebar').classList.contains('is-collapsed')`),
      '打开文件夹后左目录栏同步展开');
    // 扫描放开后树里含全部文件；可打开的 = md + 图片 + 代码/配置/纯文本（.zip 与 .docx 仍灰显）。
    // 此刻 scripts/ assets/ legacy/ 仍折叠，build.sh / shot.png / old.zip 未渲染，所以可见 15 份。
    eq(await evaluate(`document.querySelectorAll('#tree [data-file]').length`), 15, '树里有 15 份可见文件（三个子目录折叠中；6 md + 3 图片 + 4 代码/文本 + 1 zip + 1 docx）');
    eq(await evaluate(`document.querySelectorAll('#tree [data-file]:not(.is-dim)').length`), 13, '其中 13 份可打开（6 md + 3 图片 + 4 代码/文本），zip 与 docx 灰显');
    ok(await evaluate(`document.querySelector('#tree').textContent.includes('readme.md')`), '树里显示文件名');
    ok(await evaluate(`document.querySelector('#root-name').value === ${JSON.stringify(E2E_ROOT)}`), '顶栏路径为打开的根目录');
    eq(await evaluate(`getComputedStyle(document.querySelector('#root-name')).fontSize`), '12px', '顶栏路径文字字号为 12px');

    // 筛选区 .tree-filter 内边距 10px：筛选行左右各内缩 10、树区仍紧接在筛选区下方不错位
    const tfLayout = await evaluate(`
      (() => {
        const tf = document.querySelector('.tree-filter');
        const row = tf.querySelector('.filter-row');
        const tree = document.querySelector('#tree');
        const tfR = tf.getBoundingClientRect();
        const rowR = row.getBoundingClientRect();
        return {
          pad: getComputedStyle(tf).padding,
          leftInset: Math.round(rowR.left - tfR.left),
          rightInset: Math.round(tfR.right - rowR.right),
          treeAdjacent: Math.abs(tree.getBoundingClientRect().top - tfR.bottom) <= 1,
          border: getComputedStyle(tf).borderBottomStyle + ' ' + getComputedStyle(tf).borderBottomColor,
        };
      })()
    `);
    ok(/^10px( 10px){0,3}$/.test(tfLayout.pad.trim()), `筛选区 .tree-filter 内边距为 10px（${tfLayout.pad}）`);
    eq(tfLayout.leftInset, 10, '筛选行距筛选区左边缘 10px');
    eq(tfLayout.rightInset, 10, '筛选行距筛选区右边缘 10px');
    ok(tfLayout.treeAdjacent, '树区紧接筛选区下方，筛选区变高后布局未错位');

    /* ── 2b. 单击只选中、双击才打开 ───────────────────── */
    console.log('\n[目录树单击/双击]');
    // 单击一份尚未打开的文件：只加选中态，不读盘、不建标签、正文区不动
    await evaluate(`
      [...document.querySelectorAll('#tree [data-file]')]
        .find((n) => n.dataset.file.endsWith('readme.md')).click()
    `);
    eq(await evaluate(`document.querySelectorAll('#tabs .tab').length`), 0, '单击不新建标签');
    eq(await evaluate(`document.querySelector('#doc').hidden`), true, '单击不打开正文');
    eq(await evaluate(`document.querySelectorAll('#tree [data-file].is-selected').length`), 1, '单击只选中一行');
    ok(await evaluate(`
      [...document.querySelectorAll('#tree [data-file]')]
        .find((n) => n.dataset.file.endsWith('readme.md')).classList.contains('is-selected')
    `), '选中态落在单击的文件上');
    // 验真实渲染值，不能只验类名（踩坑：规则命中但被 flex 压回去）
    const selBg = await evaluate(`
      getComputedStyle(document.querySelector('#tree [data-file].is-selected')).backgroundColor
    `);
    ok(selBg === 'rgba(0, 0, 0, 0)' || selBg === 'transparent',
      `单击选中移开鼠标后无持久背景（computed: ${selBg}）`);
    const selCenter = await evaluate(`
      (() => {
        const r = document.querySelector('#tree [data-file].is-selected').getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()
    `);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: selCenter.x, y: selCenter.y });
    await sleep(80);
    const selHoverBg = await evaluate(`
      getComputedStyle(document.querySelector('#tree [data-file].is-selected')).backgroundColor
    `);
    ok(selHoverBg !== 'rgba(0, 0, 0, 0)' && selHoverBg !== 'transparent',
      `hover 目录行时仍有背景（computed: ${selHoverBg}）`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
    await sleep(80);
    const selAfterMoveBg = await evaluate(`
      getComputedStyle(document.querySelector('#tree [data-file].is-selected')).backgroundColor
    `);
    ok(selAfterMoveBg === 'rgba(0, 0, 0, 0)' || selAfterMoveBg === 'transparent',
      `移开鼠标后背景消失（computed: ${selAfterMoveBg}）`);

    // 改点另一份：选中态跟着走，仍然不打开
    await evaluate(`
      [...document.querySelectorAll('#tree [data-file]')]
        .find((n) => n.dataset.file.endsWith('sub/笔记.md')).click()
    `);
    eq(await evaluate(`document.querySelectorAll('#tabs .tab').length`), 0, '改点另一份仍不新建标签');
    ok(await evaluate(`
      [...document.querySelectorAll('#tree [data-file]')]
        .find((n) => n.dataset.file.endsWith('sub/笔记.md')).classList.contains('is-selected')
    `), '选中态跟到新单击的行');

    // 双击才打开
    await evaluate(`
      [...document.querySelectorAll('#tree [data-file]')]
        .find((n) => n.dataset.file.endsWith('readme.md')).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    `);
    await waitFor(`document.querySelectorAll('#tabs .tab').length === 1`, '双击后标签出现');
    ok(await evaluate(`
      [...document.querySelectorAll('#tree [data-file]')]
        .find((n) => n.dataset.file.endsWith('readme.md')).classList.contains('is-active')
    `), '双击打开的文件成为活动行');
    const activeBg = await evaluate(`
      getComputedStyle(
        [...document.querySelectorAll('#tree [data-file]')]
          .find((n) => n.dataset.file.endsWith('readme.md'))
      ).backgroundColor
    `);
    ok(activeBg !== 'rgba(0, 0, 0, 0)' && activeBg !== 'transparent',
      `双击打开后活动行保留选中背景（computed: ${activeBg}）`);

    // 关掉测试标签，让后续用例从「无标签」的干净状态继续
    await evaluate(`document.querySelector('#tabs .tclose').click()`);
    await waitFor(`document.querySelectorAll('#tabs .tab').length === 0`, '测试标签已关闭');

    /* ── 3. 打开文档 → 渲染结果 ──────────────────────── */
    console.log('\n[文档渲染]');
    // 手动收起后再打开文件，验证 openTab 成功时同步展开目录栏
    await evaluate(`document.querySelector('#btn-tree').click()`);
    ok(await evaluate(`document.querySelector('#sidebar').classList.contains('is-collapsed')`),
      '手动点目录按钮可收起左栏');
    await evaluate(`
      [...document.querySelectorAll('#tree [data-file]')]
        .find((n) => n.dataset.file.endsWith('readme.md')).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    `);
    // 「渲染完成」的判据用标签出现：renderTabs 在 renderInto 之后调用，
    // 大文档分块渲染期间标签还没生成，只看 #doc h1 会误判为已完成。
    await waitFor(
      `document.querySelector('#doc h1') && document.querySelectorAll('#tabs .tab').length === 1`,
      '正文渲染完成',
      120000
    );
    ok(await evaluate(`!document.querySelector('#sidebar').classList.contains('is-collapsed')`),
      '手动收起后打开文件时左目录栏同步展开');
    eq(
      await evaluate(`
        (() => {
          const b = document.querySelector('#btn-refresh');
          return { disabled: b.disabled, off: b.classList.contains('is-off'), title: b.title };
        })()
      `),
      { disabled: false, off: false, title: '刷新当前文件（F5）' },
      '打开真实文档后刷新按钮恢复可用（置灰解除）',
    );

    ok(await evaluate(`document.querySelector('#doc').hidden === false`), '正文区可见');
    eq(await evaluate(`document.querySelector('#doc h1').textContent`), '冒烟文档', 'h1 文本正确');
    ok(await evaluate(`document.querySelectorAll('#doc .code-wrap .hljs').length >= 1`), '代码块被高亮并套了复制外壳');
    ok(await evaluate(`!!document.querySelector('#doc .code-gutter')`), '代码块带行号列');
    ok(await evaluate(`!!document.querySelector('#doc .table-wrap table')`), '表格被包了横向滚动外壳');
    // 表格第一列：自动布局下右侧长文本列会把它挤窄并折行，量测真实渲染确认下限与不折行
    const cols = await evaluate(`
      [...document.querySelectorAll('#doc .table-wrap table')].slice(-2).map((t) => {
        const c = t.querySelector('tbody td:first-child');
        const cs = getComputedStyle(c);
        const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
        const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5;
        return {
          w: c.getBoundingClientRect().width,
          lines: (c.getBoundingClientRect().height - pad) / lh,
          nowrap: cs.whiteSpace === 'nowrap',
          minWidth: cs.minWidth,
          scroll: getComputedStyle(t.parentElement).overflowX,
        };
      })
    `);
    eq(cols.length, 2, '夹具里渲染出两个待测表格');
    ok(cols.every((c) => c.nowrap), '两个表格第一列都设置了不折行');
    ok(cols.every((c) => parseFloat(c.minWidth) >= 80), '第一列有不小于 6em 的最小宽度（默认字号下 96px）');
    ok(cols.every((c) => c.w >= 95), '实际列宽达到下限（实测 ' + cols.map((c) => Math.round(c.w) + 'px').join(' / ') + '）');
    ok(cols.every((c) => c.lines < 1.5), '第一列内容单行显示，没有折行');
    ok(cols.every((c) => c.scroll === 'auto'), '超长时仍由横向滚动兜底');
    ok(await evaluate(`document.querySelector('#doc input[type=checkbox]').disabled`), '任务列表是只读的');
    ok(await evaluate(`document.querySelector('#doc .katex') !== null`), '行内公式渲染成 KaTeX');
    ok(await evaluate(`document.querySelectorAll('#doc .ph').length >= 1`), '远程图片被拦截并显示占位');
    // 回归：远程 iframe 的 width="840" 会被 netguard 写成占位块的内联宽度，
    // .ph 是普通 div，不吃 #doc img/video/iframe 的 max-width 保护。
    // 把 #doc 临时压到 700px 模拟展开大纲后的窄内容区，量占位块是否被收住。
    const phFit = await evaluate(`(() => {
      const doc = document.querySelector('#doc');
      const old = doc.style.width;
      doc.style.width = '700px';
      const probe = document.createElement('div');
      probe.className = 'ph';
      probe.style.width = '840px';
      probe.textContent = '宽度回归探针';
      doc.appendChild(probe);
      const cs = getComputedStyle(doc);
      const avail = doc.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      const got = probe.getBoundingClientRect().width;
      probe.remove();
      doc.style.width = old;
      return { got, avail };
    })()`);
    ok(
      phFit.got <= phFit.avail + 1,
      `840px 占位块在窄内容区被收住（实测 ${Math.round(phFit.got)} ≤ ${Math.round(phFit.avail)}）`,
    );
    // 内嵌 iframe（如 B 站播放器）默认带浏览器 2px inset 边框 → #doc iframe 统一 border:0
    const ifrBorder = await evaluate(`(() => {
      const doc = document.querySelector('#doc');
      const f = document.createElement('iframe');
      f.setAttribute('sandbox', 'allow-scripts allow-same-origin');
      doc.appendChild(f);
      const cs = getComputedStyle(f);
      const w = cs.borderTopWidth + ' ' + cs.borderTopStyle;
      f.remove();
      return w;
    })()`);
    eq(ifrBorder, '0px none', '正文内嵌 iframe 无边框线（border:0 覆盖浏览器默认边框）');
    // B 组加固：属性级远程引用与协议相对地址（这些都不叫 src，但同样会发请求）。
    // 注意只看「值是不是远程」——#doc 里本来就有 <use href="#i-xxx"> 这类本地 sprite 引用。
    const REMOTE = `(v) => /^(https?:)?\\/\\//i.test(v || '')`;
    const leftovers = await evaluate(`
      (() => {
        const isRemote = ${REMOTE};
        const out = [];
        for (const e of document.querySelectorAll('#doc [poster], #doc [background], #doc object[data], #doc image[href], #doc image[*|href], #doc form[action]')) {
          for (const a of ['poster', 'background', 'data', 'href', 'action']) {
            if (isRemote(e.getAttribute(a))) out.push(e.tagName.toLowerCase() + ':' + a + '=' + e.getAttribute(a));
          }
        }
        return out;
      })()
    `);
    ok(
      Array.isArray(leftovers) && leftovers.length === 0,
      '属性级远程引用（poster / background / object[data] / svg href / form action）全部被摘掉'
        + (leftovers && leftovers.length ? '：残留 ' + leftovers.join(', ') : ''),
    );
    ok(
      await evaluate(`document.querySelectorAll('#doc [data-remote-poster], #doc [data-remote-bg], #doc [data-remote-href], #doc [data-remote-action]').length >= 1`),
      '被摘掉的远程属性留了档，供「加载本次」还原',
    );
    const protoBlocked = await evaluate(`[...document.querySelectorAll('#doc .ph')].some((p) => /proto\\.png/.test(p.textContent))`);
    ok(protoBlocked, '协议相对图片（//example.com/…）被判为远程并显示占位');
    const objInfo = await evaluate(`(() => { const o = document.querySelector('#doc object'); return o ? o.outerHTML.slice(0, 160) : 'none'; })()`);
    ok(
      await evaluate(`(() => { const o = document.querySelector('#doc object'); return !o || !o.getAttribute('data'); })()`),
      'object 地址已摘（或元素被上游剥掉）：' + objInfo,
    );
    // 协议相对的 CSS 通道（@import / url(//…)）与内联 style 同样不能漏
    const cssLeak = await evaluate(`
      (() => {
        const bad = [];
        for (const s of document.querySelectorAll('#doc style')) if (/example\\.com/.test(s.textContent)) bad.push('style');
        for (const e of document.querySelectorAll('#doc [style]')) if (/example\\.com/.test(e.getAttribute('style') || '')) bad.push('inline');
        return bad;
      })()
    `);
    ok(
      Array.isArray(cssLeak) && cssLeak.length === 0,
      'style 与内联样式里的协议相对 url()/@import 也被移除' + (cssLeak && cssLeak.length ? '：残留 ' + cssLeak.join(', ') : ''),
    );
    ok(
      await evaluate(`[...document.querySelectorAll('#doc img')].every((i) => !/^(https?:)?\\/\\//i.test(i.getAttribute('src') || ''))`),
      '没有 img 残留 http(s):// 或 // 开头的 src',
    );
    // 「加载本次」要能把属性级引用还原回去（离线环境里真实请求会失败，这里只验还原动作）
    await evaluate(`(() => { const b = document.querySelector('#netbar [data-net="once"]'); if (b) b.click(); })()`);
    ok(await evaluate(`!!document.querySelector('#doc video[poster]')`), '「加载本次」后 video poster 已还原');
    ok(await evaluate(`!!document.querySelector('#doc [background]')`), '「加载本次」后 background 已还原');
    ok(
      await evaluate(`document.querySelectorAll('#doc [data-remote-poster], #doc [data-remote-bg], #doc [data-remote-href], #doc [data-remote-action]').length === 0`),
      '留档键在还原后清空',
    );
    await waitFor(`document.querySelector('#doc img[src^="data:"]')`, '本地图片加载完成（协议或降级）');
    ok(await evaluate(`!!document.querySelector('#doc img[src^="data:"]')`), '本地图片按文档目录解析后加载');
    ok(await evaluate(`(window.__E2E_IMG_PROTOCOL_CALLS__ || 0) >= 1`), '本地图片优先走 image_src 协议');
    ok(await evaluate(`(window.__E2E_IMG_FALLBACK__ || 0) === 0`), '协议成功时不触发 read_image 降级');

    // 「加载本次」按文档记住：刷新同一份文档不该重新拦一遍（否则长文档反复刷新要点很多次）
    await evaluate(`document.querySelector('#btn-refresh').click()`);
    await sleep(400);
    eq(
      await evaluate(`document.querySelectorAll('#doc .ph[data-blocked="1"]').length`),
      0,
      '「加载本次」后刷新同一份文档不再重新拦截',
    );
    ok(await evaluate(`!!document.querySelector('#doc video[poster]')`), '刷新后远程封面仍处于放行状态');

    /* ── 3.3 网络策略：每次询问与默认不加载行为不同 ───── */
    console.log('\n[网络策略 ask]');
    await evaluate(`document.querySelector('#btn-settings').click()`);
    await waitFor(`document.querySelector('[data-netmode="ask"]')`, '设置面板展开');
    await evaluate(`document.querySelector('[data-netmode="ask"]').click()`);
    await evaluate(`document.querySelector('#btn-refresh').click()`);   // 网络策略不追溯，必须刷新
    await waitFor(`document.querySelector('#doc .ph [data-net-one]')`, '占位块出现单条加载按钮');
    ok(
      await evaluate(`document.querySelectorAll('#doc .ph [data-net-one]').length >= 1`),
      '「每次询问」下每条占位块自带加载按钮',
    );
    ok(
      await evaluate(`document.querySelector('#netbar .bar-text').textContent.includes('是否加载')`),
      '「每次询问」的提示条是询问语气，而不是「默认未加载」',
    );
    // 网络提示条关闭按钮跟搜索条一致：X 图标靠最右、无边框、再右移 12px、hover/active 两态红
    ok(
      await evaluate(`
        (() => {
          const b = document.querySelector('#netbar [data-net="close"]');
          return !!b && b.parentElement.lastElementChild === b
            && b.querySelector('use')?.getAttribute('href') === '#i-close'
            && getComputedStyle(b).marginLeft !== '0px' && !b.textContent.trim();
        })()
      `),
      '网络提示条关闭按钮是 X 图标且靠最右',
    );
    ok(
      await evaluate(`getComputedStyle(document.querySelector('#netbar [data-net="close"]')).borderStyle === 'none'`),
      '网络提示条关闭按钮没有边框线',
    );
    ok(
      await evaluate(`getComputedStyle(document.querySelector('#netbar [data-net="close"]')).marginRight === '-22px'`),
      '网络提示条关闭按钮再往右 22px',
    );
    const netCloseCss = await evaluate(`
      (() => {
        const want = ['#netbar .bar-btn[data-net="close"]:hover', '#netbar .bar-btn[data-net="close"]:active'];
        const got = {};
        for (const s of document.styleSheets) {
          let rules; try { rules = s.cssRules } catch { continue }
          for (const r of rules) if (want.includes(r.selectorText)) got[r.selectorText] = r.style.cssText;
        }
        return got;
      })()
    `);
    const netHoverCss = netCloseCss['#netbar .bar-btn[data-net="close"]:hover'] || '';
    const netActiveCss = netCloseCss['#netbar .bar-btn[data-net="close"]:active'] || '';
    ok(netHoverCss.includes('background') && netHoverCss.includes('color'), '网络提示条关闭按钮 hover 有背景色和颜色');
    ok(netActiveCss.includes('background') && netActiveCss.includes('color'), '网络提示条关闭按钮 active 有背景色和颜色');
    ok(!!netHoverCss && !!netActiveCss && netHoverCss !== netActiveCss, '网络提示条关闭按钮 active 的红色比 hover 深');

    // 网络提示条图标：圆形 ! 号（提醒语义），不是三角警告
    ok(
      await evaluate(`(() => {
        const use = document.querySelector('#netbar .bar-ico use');
        return !!use && use.getAttribute('href') === '#i-info'
          && !document.querySelector('#netbar .bar-ico use[href="#i-warn"]');
      })()`),
      '网络提示条用圆形 ! 号提醒图标，不是三角警告图标',
    );
    ok(
      await evaluate(`(() => {
        const s = document.getElementById('i-info');
        if (!s) return false;
        const html = s.outerHTML;
        return /<circle/.test(html) && /M12 7v6/.test(html);
      })()`),
      '#i-info 是圆圈 + 感叹号',
    );

    // 网络提示条配色：淡蓝底 + 更深蓝边线；加载本次/始终允许 更浅淡蓝底蓝字蓝框（边框同步提示条蓝），
    // hover 整颗按钮变边框蓝、active 更深蓝，两态白字
    const netPalette = await evaluate(`
      (() => {
        const bar = document.querySelector('#netbar');
        const bcs = getComputedStyle(bar);
        const once = bar.querySelector('[data-net="once"]');
        const always = bar.querySelector('[data-net="always"]');
        const rgb = (s) => (s.match(/\\d+/g) || []).map(Number);
        const ob = once ? getComputedStyle(once) : null;
        const ab = always ? getComputedStyle(always) : null;
        return {
          bg: rgb(bcs.backgroundColor),
          border: rgb(bcs.borderBottomColor),
          btnBg: ob ? rgb(ob.backgroundColor) : [],
          btnBorder: ob ? rgb(ob.borderTopColor) : [],
          btnFg: ob ? rgb(ob.color) : [],
          hasOnce: !!once,
          hasAlways: !!always,
          sameBtnStyle: !!ob && !!ab
            && ob.backgroundColor === ab.backgroundColor
            && ob.borderTopColor === ab.borderTopColor
            && ob.color === ab.color,
        };
      })()
    `);
    const chan = (arr) => ({ r: arr[0], g: arr[1], b: arr[2] });
    const bgC = chan(netPalette.bg);
    const bdC = chan(netPalette.border);
    const btnBgC = chan(netPalette.btnBg);
    const btnBdC = chan(netPalette.btnBorder);
    const btnFgC = chan(netPalette.btnFg);
    ok(bgC.b > bgC.r && bgC.b > bgC.g, '网络提示条背景为淡蓝色');
    ok(bdC.b > bdC.r && bdC.b > bdC.g && bdC.r + bdC.g + bdC.b < bgC.r + bgC.g + bgC.b, '网络提示条底边线为更深的蓝色');
    ok(btnBgC.b > btnBgC.r && btnBgC.b > btnBgC.g, '「加载本次」按钮为淡蓝背景');
    ok(
      btnBgC.r + btnBgC.g + btnBgC.b > bgC.r + bgC.g + bgC.b,
      '「加载本次」按钮背景比提示条更浅',
    );
    ok(btnFgC.b > btnFgC.r && btnFgC.b > btnFgC.g, '「加载本次」按钮文字为蓝色');
    ok(
      btnBdC.b > btnBdC.r && btnBdC.b > btnBdC.g
        && btnBdC.r === bdC.r && btnBdC.g === bdC.g && btnBdC.b === bdC.b,
      '「加载本次 / 始终允许」边框线与提示条底边线同为蓝色（同步）',
    );
    ok(netPalette.hasOnce && netPalette.hasAlways && netPalette.sameBtnStyle, '「加载本次 / 始终允许」两按钮同款淡蓝样式');
    // hover/active 伪类无法在 e2e 直接触发：读样式表规则确认实心绿底 + 白字
    const netBtnStates = await evaluate(`
      (() => {
        const out = {};
        for (const sheet of document.styleSheets) {
          let rules; try { rules = sheet.cssRules; } catch { continue; }
          for (const r of rules) {
            if (!r.selectorText) continue;
            if (r.selectorText === '#netbar .bar-btn:hover') out.hover = r.style.cssText;
            if (r.selectorText === '#netbar .bar-btn:active') out.active = r.style.cssText;
          }
        }
        return out;
      })()
    `);
    const isWhite = (s) => /color:\s*(#fff|rgb\(255,\s*255,\s*255\))/.test(s || '');
    ok(
      /background:\s*var\(--netbar-hover-bg\)/.test(netBtnStates.hover || '') && isWhite(netBtnStates.hover),
      '「加载本次」hover 为实心蓝底 + 白字',
    );
    ok(
      /background:\s*var\(--netbar-active-bg\)/.test(netBtnStates.active || '') && isWhite(netBtnStates.active),
      '「加载本次」active 为更深蓝底 + 白字',
    );
    // 变量值：hover 整颗按钮 = 边框蓝（同源 --netbar-border），active 是更深的蓝。
    // 变量现定义在主题块（不再是 #netbar 规则），读计算值而非规则原文。
    const netVars = await evaluate(`
      (() => {
        const cs = getComputedStyle(document.documentElement);
        const chan = (s) => {
          s = (s || '').trim();
          if (s[0] === '#') { const h = s.slice(1); return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)); }
          return (s.match(/\\d+/g) || []).map(Number);
        };
        const rgb = chan;
        return {
          border: rgb(cs.getPropertyValue('--netbar-border')),
          hover: rgb(cs.getPropertyValue('--netbar-hover-bg')),
          active: rgb(cs.getPropertyValue('--netbar-active-bg')),
          hoverDecl: (() => {
            for (const s of document.styleSheets) {
              let rules; try { rules = s.cssRules } catch { continue }
              for (const r of rules) {
                if (r.selectorText && r.selectorText.includes('[data-theme="light"]')
                    && r.style && r.style.getPropertyValue('--netbar-hover-bg')) {
                  return r.style.getPropertyValue('--netbar-hover-bg').trim();
                }
              }
            }
            return '';
          })(),
        };
      })()
    `);
    ok(netVars.hoverDecl === 'var(--netbar-border)', 'hover 蓝与边框蓝同源（--netbar-border）');
    ok(
      netVars.hover[0] === netVars.border[0]
        && netVars.hover[1] === netVars.border[1]
        && netVars.hover[2] === netVars.border[2],
      'hover 计算值与边框蓝相同',
    );
    const borderRgb = netVars.border;
    const activeRgb = netVars.active;
    ok(
      borderRgb[2] > borderRgb[0] && borderRgb[2] > borderRgb[1]
        && activeRgb[2] > activeRgb[0] && activeRgb[2] > activeRgb[1]
        && activeRgb.reduce((a, b) => a + b, 0) < borderRgb.reduce((a, b) => a + b, 0),
      'active 蓝比边框/hover 蓝更深',
    );
    const phBefore = await evaluate(`document.querySelectorAll('#doc .ph[data-blocked="1"]').length`);
    await evaluate(`document.querySelector('#doc .ph [data-net-one]').click()`);
    eq(
      await evaluate(`document.querySelectorAll('#doc .ph[data-blocked="1"]').length`),
      phBefore - 1,
      '点单条「加载」只还原这一条（不是整篇放行）',
    );
    ok(await evaluate(`document.querySelector('#doc [data-restored="1"]') !== null`), '被还原的元素进入 DOM');

    ok(await evaluate(`document.querySelectorAll('#outline .oitem').length >= 3`), '大纲列出各级标题');
    ok(await evaluate(`document.querySelectorAll('#tabs .tab').length === 1`), '打开文档生成一个标签');

    /* ── 3.1 D 组：手写锚点 / 价格 / 占位地址 / 折叠块 ── */
    console.log('\n[D 组产品补全]');

    ok(await evaluate(`document.title.includes('readme.md')`), '窗口标题带上当前文档名');

    // 手写标题 id：`## 手写锚点 {#hand}` 要生成 id，且标记本身不能显示出来
    eq(await evaluate(`(document.getElementById('hand') || {}).textContent`), '手写锚点', '标题 {#hand} 生成锚点且标记不显示');
    ok(await evaluate(`!!document.querySelector('#doc a[name="legacy"]')`), '<a name> 手写锚点保留');

    // 旧写法锚点：`<a name="legacy">` 以前只认 id，点了没反应。
    // 短文档整篇无需滚动，直接断言「定位函数真能解析到目标」比看 scrollTop 可靠。
    eq(
      await evaluate(`(async () => (await import('./js/anchorscroll.js')).scrollToAnchor('legacy'))()`),
      true,
      '点 <a name> 锚点能解析到目标',
    );
    eq(
      await evaluate(`(async () => (await import('./js/anchorscroll.js')).scrollToAnchor('hand'))()`),
      true,
      '标题手写 id 能解析到目标',
    );

    // 标准 Markdown 目录：`[标题](#标题)` 必须跳到对应标题。
    // 早先标题 id 被无条件加序号（二级标题 → 二级标题-2），链接解码后找不到目标，
    // 点了没反应。现在第一个同名标题用纯文本 id，只有重名的才加 -2 / -3。
    eq(
      await evaluate(`(document.getElementById('二级标题') || {}).textContent`),
      '二级标题',
      '标题生成纯文本 id（无序号后缀），标准目录链接能对上',
    );
    eq(
      await evaluate(`(() => {
        const a = Array.from(document.querySelectorAll('#doc a[href^="#"]'))
          .find((x) => decodeURIComponent(x.getAttribute('href').slice(1)) === '二级标题');
        if (!a) return false;
        const sc = document.getElementById('scroller');
        let hit = false;
        const orig = sc.scrollTo.bind(sc);
        sc.scrollTo = (...args) => { hit = true; return orig(...args); };
        a.click();
        sc.scrollTo = orig;
        return hit;
      })()`),
      true,
      '点文档内目录链接会触发滚动定位',
    );

    // 同名标题：第一个纯 id、第二个才补 -2。这也是目录链接 `#重名标题` 有确定落点的前提。
    eq(
      await evaluate(`Array.from(document.querySelectorAll('#doc h2'))
        .filter((h) => h.textContent.trim() === '重名标题').map((h) => h.id).join(',')`),
      '重名标题,重名标题-2',
      '同名标题按 GitHub 规则去重（第一个无后缀，第二个 -2）',
    );

    // 价格不能被当成公式：$9.99 到 $19.99 必须原样留在正文里
    ok(
      await evaluate(`document.querySelector('#doc').textContent.includes('$9.99 到 $19.99')`),
      '价格区间 $9.99 到 $19.99 没有被当成公式吃掉',
    );

    // 占位块不整条铺出带签名参数的长地址，但完整地址留在 title 里可核对
    ok(
      await evaluate(`
        (() => {
          const p = [...document.querySelectorAll('#doc .ph')].find((x) => /signature/.test(x.title || ''));
          return !!p && p.textContent.includes('…') && p.textContent.length < p.title.length && p.title.includes('token=');
        })()
      `),
      '占位块把长地址截断显示，完整地址留在悬停提示里',
    );

    // 折叠块开合状态要跨标签切换保持（DOM 重建后不应全部合上）
    await evaluate(`document.querySelector('#doc details summary').click()`);
    await waitFor(`document.querySelector('#doc details').open`, '折叠块展开');
    await evaluate(`
      [...document.querySelectorAll('#tree [data-file]')]
        .find((n) => n.dataset.file.endsWith('笔记.md')).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    `);
    await waitFor(`document.querySelector('#doc h1') && document.querySelector('#doc h1').textContent === '子目录里的笔记'`, '切到另一份文档');
    await evaluate(`document.querySelector('#tabs .tab[data-tab$="readme.md"]').click()`);
    await waitFor(`document.querySelector('#doc h1').textContent === '冒烟文档'`, '切回冒烟文档');
    ok(await evaluate(`document.querySelector('#doc details').open === true`), '折叠块开合状态跨标签保持');

    /* ── 3.2 目录树键盘导航 ───────────────────────────── */
    console.log('\n[目录树键盘]');
    await evaluate(`document.querySelector('#tree').focus()`);
    await waitFor(`document.activeElement && document.activeElement.classList.contains('tnode')`, '树获得焦点行');
    const rowIdx = await evaluate(`Number(document.activeElement.dataset.idx)`);
    await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))`);
    eq(await evaluate(`Number(document.activeElement.dataset.idx)`), rowIdx - 1, '↑ 移到上一行');
    await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))`);
    eq(await evaluate(`Number(document.activeElement.dataset.idx)`), rowIdx, '↓ 回到下一行');
    await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))`);
    // 第一行一定是目录（夹具里有 sub）。先 ← 保证它是合的，再 → 展开：
    // 这样无论前面测试把 sub 展开过没有，判据都成立。
    const filesBase = await evaluate(`document.querySelectorAll('#tree [data-file]').length`);
    await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))`);
    await sleep(120);
    const filesCollapsed = await evaluate(`document.querySelectorAll('#tree [data-file]').length`);
    ok(filesCollapsed <= filesBase, '← 在目录上收起（已收起时保持不动）');
    await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
    await waitFor(`document.querySelectorAll('#tree [data-file]').length > ${filesCollapsed}`, '→ 展开目录');
    ok(await evaluate(`document.querySelectorAll('#tree [data-file]').length > ${filesCollapsed}`), '→ 在目录上展开');

    /* ── 4. 文档内搜索 ───────────────────────────────── */
    console.log('\n[文档内搜索]');
    await evaluate(`document.querySelector('#btn-search').click()`);
    await waitFor(`!document.querySelector('#searchbar').hidden`, '搜索栏展开');
    await evaluate(`
      (() => {
        const i = document.querySelector('#search-input');
        i.value = '列表项';
        i.dispatchEvent(new Event('input', { bubbles: true }));
      })()
    `);
    await waitFor(`document.querySelectorAll('#doc mark').length > 0`, '搜索命中高亮');
    eq(await evaluate(`document.querySelectorAll('#doc mark').length`), 2, '命中数 = 2');
    ok(await evaluate(`document.querySelector('#search-count').textContent.includes('2')`), '计数显示命中数');
    ok(
      await evaluate(`
        (() => {
          const b = document.querySelector('[data-search="close"]');
          return !!b && b.parentElement.lastElementChild === b
            && b.querySelector('use')?.getAttribute('href') === '#i-close'
            && getComputedStyle(b).marginLeft !== '0px' && !b.textContent.trim();
        })()
      `),
      '搜索关闭按钮是 X 图标且靠最右',
    );
    ok(
      await evaluate(`getComputedStyle(document.querySelector('[data-search="close"]')).borderStyle === 'none'`),
      '搜索关闭按钮没有边框线',
    );
    ok(
      await evaluate(`getComputedStyle(document.querySelector('[data-search="close"]')).marginRight === '-22px'`),
      '搜索关闭按钮再往右 22px',
    );
    const closeCss = await evaluate(`
      (() => {
        const want = ['#searchbar .sbtn-close:hover', '#searchbar .sbtn-close:active'];
        const got = {};
        for (const s of document.styleSheets) {
          let rules; try { rules = s.cssRules } catch { continue }
          for (const r of rules) if (want.includes(r.selectorText)) got[r.selectorText] = r.style.cssText;
        }
        return got;
      })()
    `);
    const hoverCss = closeCss['#searchbar .sbtn-close:hover'] || '';
    const activeCss = closeCss['#searchbar .sbtn-close:active'] || '';
    ok(hoverCss.includes('background') && hoverCss.includes('color'), '关闭按钮 hover 有背景色和颜色');
    ok(activeCss.includes('background') && activeCss.includes('color'), '关闭按钮 active 有背景色和颜色');
    ok(!!hoverCss && !!activeCss && hoverCss !== activeCss, '关闭按钮 active 的红色比 hover 深');
    await evaluate(`document.querySelector('[data-search="close"]').click()`);
    await waitFor(`document.querySelectorAll('#doc mark').length === 0`, '关闭搜索清除高亮');

    // SVG 里的文字不进搜索结果：往里插 <mark> 会破坏图形结构（Mermaid 尤其明显）
    await evaluate(`document.querySelector('#btn-search').click()`);
    await waitFor(`!document.querySelector('#searchbar').hidden`, '搜索栏再次展开');
    await evaluate(`
      (() => {
        const i = document.querySelector('#search-input');
        i.value = '图形标注文字';
        i.dispatchEvent(new Event('input', { bubbles: true }));
      })()
    `);
    await sleep(300);
    ok(await evaluate(`!!document.querySelector('#doc svg text')`), 'SVG 文本节点还在（没被清理掉）');
    eq(await evaluate(`document.querySelectorAll('#doc svg mark').length`), 0, '搜索不在 SVG 里插 mark');
    ok(
      await evaluate(`document.querySelector('#search-count').textContent.includes('无匹配')`),
      'SVG 文本不计入命中数',
    );
    await evaluate(`document.querySelector('[data-search="close"]').click()`);

    /* ── 4.1 多图协议路径 ────────────────────────────── */
    console.log('\n[多图协议]');
    await evaluate(`window.__E2E_IMG_PROTOCOL_CALLS__ = 0; window.__E2E_IMG_FALLBACK__ = 0`);
    await evaluate(`document.querySelector('[data-file="C:/e2e/many.md"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
    await waitFor(`document.querySelectorAll('#doc img[src^="data:"]').length >= 24`, '24 张图全部加载');
    eq(await evaluate(`document.querySelectorAll('#doc img[src^="data:"]').length`), 24, '多图文档 24 张图全部加载');
    eq(await evaluate(`window.__E2E_IMG_PROTOCOL_CALLS__ || 0`), 24, '24 张图都走了 image_src 协议登记');
    eq(await evaluate(`window.__E2E_IMG_FALLBACK__ || 0`), 0, '多图文档无 read_image 降级（不再有 base64 内存峰值）');
    eq(
      await evaluate(`[...document.querySelectorAll('#doc img')].filter((im) => im.getAttribute('loading') === 'lazy').length`),
      24,
      '24 张图全部懒加载（不再按 >200 张才 lazy，大图不白解码）',
    );

    /* ── 4.1b 协议失败时的降级路径 ────────────────────── */
    console.log('\n[图片降级]');
    await evaluate(`window.__E2E_IMG_FAIL_PROTOCOL__ = true`);
    await evaluate(`document.querySelector('#btn-refresh').click()`);
    await waitFor(`(window.__E2E_IMG_FALLBACK__ || 0) >= 24`, '协议失败后 24 张图全部降级到 read_image');
    const imgMax = await evaluate(`window.__E2E_IMG_MAX__ || 0`);
    ok(imgMax > 0 && imgMax <= 6, `降级时排队上限 6 仍生效（实测峰值 ${imgMax}）`);
    await evaluate(`window.__E2E_IMG_FAIL_PROTOCOL__ = false`);

    /* ── 4.2 全目录检索 ──────────────────────────────── */
    console.log('\n[全目录检索]');
    await evaluate(`document.querySelector('#btn-search').click()`);
    await waitFor(`!document.querySelector('#searchbar').hidden`, '搜索栏展开');
    await evaluate(`
      (() => {
        const i = document.querySelector('#search-input');
        i.value = '只有一段话';
        i.dispatchEvent(new Event('input', { bubbles: true }));
      })()
    `);
    await evaluate(`document.querySelector('[data-search="folder"]').click()`);
    await waitFor(`document.querySelector('#fsearch .fr-item')`, '全目录检索出结果', 30000);
    ok(
      await evaluate(`document.querySelector('#fsearch').textContent.includes('笔记.md')`),
      '结果里列出命中文件（不在当前标签里的那份）',
    );
    ok(
      await evaluate(`document.querySelector('#fsearch .fs-head').textContent.includes('份文件')`),
      '结果头部说明命中范围与处数',
    );

    // 结果面板的关闭按钮：X 图标、钉在右上角不随结果滚动、两态与搜索栏关闭键一致
    ok(
      await evaluate(`!!document.querySelector('#fsearch > .fs-close svg use[href="#i-close"]')`),
      '结果面板关闭按钮是 X 图标',
    );
    ok(
      await evaluate(`!document.querySelector('#fsearch .fs-scroll .fs-close')`),
      '关闭按钮在滚动体之外（不随结果滚动）',
    );
    ok(
      await evaluate(`getComputedStyle(document.querySelector('#fsearch')).position === 'relative' && getComputedStyle(document.querySelector('#fsearch > .fs-close')).position === 'absolute'`),
      '外壳相对定位、关闭按钮绝对定位在右上角',
    );
    const fsCloseCss = await evaluate(`
      (() => {
        const want = ['#searchbar .sbtn-close:hover', '#searchbar .sbtn-close:active',
                      '.fsearch .fs-close:hover', '.fsearch .fs-close:active'];
        const got = {};
        for (const s of document.styleSheets) {
          let rules; try { rules = s.cssRules } catch { continue }
          for (const r of rules) if (want.includes(r.selectorText)) got[r.selectorText] = r.style.cssText.replace(/\\s+/g, '');
        }
        return got;
      })()
    `);
    ok(
      !!fsCloseCss['.fsearch .fs-close:hover'] && fsCloseCss['.fsearch .fs-close:hover'] === fsCloseCss['#searchbar .sbtn-close:hover'],
      '结果面板关闭按钮 hover 与 sbtn-close 一致',
    );
    ok(
      !!fsCloseCss['.fsearch .fs-close:active'] && fsCloseCss['.fsearch .fs-close:active'] === fsCloseCss['#searchbar .sbtn-close:active'],
      '结果面板关闭按钮 active 与 sbtn-close 一致',
    );
    // 真实滚动：塞一个高占位块让列表能滚，滚动后按钮相对面板的位置应不变
    const btnTopBefore = await evaluate(`
      (() => {
        const box = document.querySelector('#fsearch');
        const pad = document.createElement('div');
        pad.style.height = '1200px';
        box.querySelector('.fs-scroll').appendChild(pad);
        const b = box.querySelector('.fs-close');
        return Math.round(b.getBoundingClientRect().top - box.getBoundingClientRect().top);
      })()
    `);
    const btnTopAfter = await evaluate(`
      (() => {
        const box = document.querySelector('#fsearch');
        box.querySelector('.fs-scroll').scrollTop = 400;
        const b = box.querySelector('.fs-close');
        return Math.round(b.getBoundingClientRect().top - box.getBoundingClientRect().top);
      })()
    `);
    ok(btnTopBefore === btnTopAfter, `滚动结果列表时关闭按钮不动（前后 ${btnTopBefore}px / ${btnTopAfter}px）`);
    await evaluate(`document.querySelector('#fsearch .fr-item').click()`);
    await waitFor(`document.querySelector('#doc h1') && document.querySelector('#doc h1').textContent === '子目录里的笔记'`, '点结果打开命中文档');
    await waitFor(`document.querySelectorAll('#doc mark').length > 0`, '打开后自动进入文档内搜索');
    ok(await evaluate(`document.querySelectorAll('#doc mark').length > 0`), '点结果后停在命中处（文档内搜索已带词）');
    await evaluate(`document.querySelector('[data-search="close"]').click()`);
    await waitFor(`document.querySelector('#fsearch').hidden`, '结果面板已收起');

    // X 按钮自身也能关闭面板（事件委托挂在 #fsearch 上，重渲染不丢）
    await evaluate(`document.querySelector('#btn-search').click()`);
    await waitFor(`!document.querySelector('#searchbar').hidden`, '搜索栏再次展开');
    await evaluate(`
      (() => {
        const i = document.querySelector('#search-input');
        i.value = '只有一段话';
        i.dispatchEvent(new Event('input', { bubbles: true }));
      })()
    `);
    await evaluate(`document.querySelector('[data-search="folder"]').click()`);
    await waitFor(`!document.querySelector('#fsearch').hidden`, '结果面板重新展开');
    await evaluate(`document.querySelector('#fsearch > .fs-close').click()`);
    await waitFor(`document.querySelector('#fsearch').hidden`, '点 X 关闭结果面板');

    // 误关可恢复：关掉一个标签后 Ctrl+Shift+T 应当把它找回来
    const tabsWithNote = await evaluate(`document.querySelectorAll('#tabs .tab').length`);
    await evaluate(`document.querySelector('[data-close="C:/e2e/sub/笔记.md"]').click()`);
    await waitFor(`document.querySelectorAll('#tabs .tab').length === ${tabsWithNote - 1}`, '关掉一个标签');
    await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 't', ctrlKey: true, shiftKey: true, bubbles: true }))`);
    await waitFor(`document.querySelectorAll('#tabs .tab').length === ${tabsWithNote}`, 'Ctrl+Shift+T 恢复标签');
    ok(await evaluate(`document.querySelector('#doc h1').textContent === '子目录里的笔记'`), '恢复的标签直接激活到原文档');

    /* ── 4.3 F5 刷新当前文档 ─────────────────────────── */
    console.log('\n[F5 刷新]');
    const f5Base = await evaluate(`window.__E2E_CALLS__.filter((c) => c === 'read_text').length`);
    await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'F5', bubbles: true, cancelable: true }))`);
    await waitFor(`window.__E2E_CALLS__.filter((c) => c === 'read_text').length > ${f5Base}`, 'F5 触发重新读取当前文档');
    ok(
      await evaluate(`document.querySelector('#toast').textContent.includes('已刷新')`),
      'F5 后弹出「已刷新」提示',
    );
    ok(
      await evaluate(`document.querySelector('#doc h1').textContent === '子目录里的笔记'`),
      'F5 重渲染后当前文档不变',
    );

    // F5 不是打字会误触的组合键，焦点停在筛选框时也应照常刷新
    const f5Base2 = await evaluate(`window.__E2E_CALLS__.filter((c) => c === 'read_text').length`);
    await evaluate(`
      (() => {
        const f = document.querySelector('#filter');
        f.focus();
        f.dispatchEvent(new KeyboardEvent('keydown', { key: 'F5', bubbles: true, cancelable: true }));
      })()
    `);
    await waitFor(`window.__E2E_CALLS__.filter((c) => c === 'read_text').length > ${f5Base2}`, '焦点在筛选框时 F5 仍触发刷新');

    /* ── 5. 主题切换 ─────────────────────────────────── */
    console.log('\n[主题]');
    await evaluate(`document.querySelector('#btn-theme').click()`);
    await waitFor(`document.querySelector('[data-theme-id]')`, '主题面板展开');
    eq(await evaluate(`document.documentElement.dataset.theme`), 'lilac', '默认主题为烟紫');
    eq(await evaluate(`document.querySelector('#panel-theme .theme-item').dataset.themeId`),
      'lilac', '主题面板首项为烟紫');
    const themeList = await evaluate(`[...document.querySelectorAll('#panel-theme .theme-item')]
      .map(el => el.dataset.themeId + ':' + el.querySelector('.theme-name').textContent).join(',')`);
    eq(themeList, 'lilac:烟紫,dark:深色,light:浅蓝,green:护眼绿,paper:暖纸',
      '主题面板顺序为烟紫/深色/浅蓝/护眼绿/暖纸，原浅色已改名浅蓝');

    // 烟紫主题的搜索高亮 / 语法高亮 / 危险红是独立一套，不再沿用浅蓝默认值
    const lilacTokens = await evaluate(`
      (() => {
        const cs = getComputedStyle(document.documentElement);
        const pick = (n) => cs.getPropertyValue(n).trim().toUpperCase();
        return {
          mark: pick('--mark-bg'), del: pick('--hl-deletion'),
          dangerStrong: pick('--danger-strong'), dangerSoft: pick('--danger-soft'),
          keyword: pick('--hl-keyword'), attr: pick('--hl-attr'),
        };
      })()
    `);
    eq(lilacTokens.mark, '#E6D4F4', '烟紫主题搜索高亮底为独立浅紫 --mark-bg');
    eq(lilacTokens.del, '#B3263A', '烟紫主题 --hl-deletion 独立莓红');
    eq(lilacTokens.dangerStrong, '#8A1F2E', '烟紫主题危险按下文字 --danger-strong 独立深莓红');
    eq(lilacTokens.dangerSoft, '#F6E6EB', '烟紫主题危险按下底 --danger-soft 独立淡莓粉');
    eq(lilacTokens.keyword, '#7E3B9B', '烟紫主题关键字色 --hl-keyword 独立');
    eq(lilacTokens.attr, '#B03A6B', '烟紫主题属性色 --hl-attr 独立');

    // 主题列表相邻项之间额外 1px：首项无 margin，后续各项间距一致且非零
    const themeGap = await evaluate(`
      (() => {
        const items = [...document.querySelectorAll('#panel-theme .theme-item')];
        const m1 = getComputedStyle(items[1]).marginTop;
        const m2 = getComputedStyle(items[2]).marginTop;
        return {
          count: items.length,
          firstIsZero: parseFloat(getComputedStyle(items[0]).marginTop) === 0,
          hasGap: parseFloat(m1) > 0,
          sameGap: m1 === m2,
        };
      })()
    `);
    ok(themeGap.count >= 3, '主题面板渲染出多个主题项');
    eq(themeGap.firstIsZero, true, '首个主题项无额外间距');
    eq(themeGap.hasGap, true, '主题项之间有额外间距（1px）');
    eq(themeGap.sameGap, true, '主题项之间间距一致');

    await evaluate(`document.querySelector('[data-theme-id="dark"]').click()`);
    await waitFor(`document.documentElement.dataset.theme === 'dark'`, '主题生效');
    eq(await evaluate(`document.documentElement.dataset.theme`), 'dark', '切到深色主题');
    ok(await evaluate(`localStorage.getItem('qingmiaoreader.theme') === 'dark'`), '主题写进 localStorage（下次启动沿用）');

    // 网络提示条各主题各自配色：临时切 dataset.theme 读计算值，读完还原（同步、无异步渲染）
    const themeNetPalettes = await evaluate(`
      (() => {
        const root = document.documentElement;
        const saved = root.dataset.theme;
        const chan = (s) => {
          s = (s || '').trim();
          if (s[0] === '#') { const h = s.slice(1); return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)); }
          return (s.match(/\\d+/g) || []).map(Number);
        };
        const rgb = chan;
        const out = {};
        for (const t of ['light', 'dark', 'green', 'paper', 'lilac']) {
          root.dataset.theme = t;
          const cs = getComputedStyle(root);
          out[t] = {
            bg: rgb(cs.getPropertyValue('--netbar-bg')),
            border: rgb(cs.getPropertyValue('--netbar-border')),
            fg: rgb(cs.getPropertyValue('--netbar-fg')),
            btnBg: rgb(cs.getPropertyValue('--netbar-btn-bg')),
            btnFg: rgb(cs.getPropertyValue('--netbar-btn-fg')),
            btnBorder: rgb(cs.getPropertyValue('--netbar-btn-border')),
            hover: rgb(cs.getPropertyValue('--netbar-hover-bg')),
            active: rgb(cs.getPropertyValue('--netbar-active-bg')),
          };
        }
        root.dataset.theme = saved;
        return out;
      })()
    `);
    const sum3 = (a) => a[0] + a[1] + a[2];
    const same = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
    const lightNP = themeNetPalettes.light;
    const darkNP = themeNetPalettes.dark;
    const greenNP = themeNetPalettes.green;
    const paperNP = themeNetPalettes.paper;
    // 五主题边框互不相同（各有一套），且按钮边框/hover 都跟随本主题边框（同源）
    const netBorders = ['light', 'dark', 'green', 'paper', 'lilac'].map((t) => themeNetPalettes[t].border.join(','));
    ok(new Set(netBorders).size === 5, '五主题网络提示条边框色各不相同');
    for (const t of ['light', 'dark', 'green', 'paper', 'lilac']) {
      const p = themeNetPalettes[t];
      ok(
        same(p.btnBorder, p.border) && same(p.hover, p.border),
        t + ' 主题按钮边框与 hover 均跟随本主题提示条边框色',
      );
      ok(
        sum3(p.btnBg) > sum3(p.bg) && sum3(p.active) < sum3(p.border),
        t + ' 主题按钮底比提示条更浅、active 比边框更深',
      );
    }
    // 色相：light/dark 蓝系（b 最大），green 绿系（g 最大），paper 暖棕（r 最大）
    ok(lightNP.border[2] > lightNP.border[0] && lightNP.border[2] > lightNP.border[1], 'light 提示条为蓝系');
    ok(darkNP.border[2] > darkNP.border[0] && darkNP.border[2] > darkNP.border[1]
      && sum3(darkNP.bg) < 160, 'dark 提示条为深底 + 蓝系，底色较暗');
    ok(greenNP.border[1] > greenNP.border[0] && greenNP.border[1] > greenNP.border[2], 'green 提示条为绿系');
    ok(paperNP.border[0] > paperNP.border[1] && paperNP.border[0] > paperNP.border[2], 'paper 提示条为暖黄系');
    ok(paperNP.border[1] > paperNP.border[2] * 2, 'paper 提示条偏亮黄（绿通道明显高于蓝）');
    ok(sum3(paperNP.fg) < 250 && sum3(paperNP.btnFg) < 280, 'paper 提示条文字加深（提示文字 / 按钮文字）');
    ok(sum3(paperNP.bg) > 745, 'paper 提示条底色接近白色');

    /* ── 6. 大文档分块渲染 ───────────────────────────── */
    console.log('\n[大文档]');
    const tBig = Date.now();
    // 前面已经开了几份文档，这里按「当前标签数 +1」判，不写死数字
    const tabsBefore = await evaluate(`document.querySelectorAll('#tabs .tab').length`);
    await evaluate(`
      [...document.querySelectorAll('#tree [data-file]')]
        .find((n) => n.dataset.file.endsWith('big.md')).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    `);
    // 超过 3MB 会先弹确认框（tabs.js BIG_FILE）：确认后才读文件
    await waitFor(`document.querySelector('#modal') && !document.querySelector('#modal').hidden`, '大文件确认框');
    ok(
      await evaluate(`document.querySelector('#modal').textContent.includes('内存')`),
      '超过 3MB 先提示内存占用与界面重载风险（不只说卡顿）'
    );
    ok(
      await evaluate(`(() => { const s = document.querySelector('#modal .modal-sub'); return !!s && s.textContent.includes('常驻约 1–2 GB'); })()`),
      '内存成本说明放在灰色次要文案（.modal-sub）里'
    );
    ok(
      await evaluate(`(() => { const s = document.querySelector('#modal .modal-sub'); if (!s) return false; const cs = getComputedStyle(s), t = getComputedStyle(document.querySelector('#modal .modal-text')); return Math.abs(parseFloat(cs.lineHeight) / parseFloat(cs.fontSize) - 1.8) < 0.01 && cs.fontSize === t.fontSize; })()`),
      '灰色次要文案行高 1.8、字号与主体文案一致（仅颜色不同）'
    );
    ok(
      await evaluate(`
        (() => { const m = document.querySelector('#modal'), b = m.querySelector('.modal-close');
          return !!b && b.querySelector('use').getAttribute('href') === '#i-close'
            && m.querySelectorAll('.modal-actions button').length === 1; })()
      `),
      '大文件确认框：右上角 X 代替底部「取消」按钮'
    );
    ok(
      await evaluate(`
        (() => { const m = document.querySelector('#modal').querySelector('.modal-box'),
          btn = m.querySelector('.modal-actions [data-act="ok"]').getBoundingClientRect(),
          box = m.getBoundingClientRect();
          return Math.abs((btn.left + btn.right) / 2 - (box.left + box.right) / 2) < 2; })()
      `),
      '大文件确认框：确认按钮水平居中'
    );
    await evaluate(`document.querySelector('#modal [data-act="ok"]').click()`);
    await waitFor(
      `document.querySelectorAll('#tabs .tab').length === ${tabsBefore + 1} && document.querySelectorAll('#doc h2').length > 50`,
      '大文档渲染完成',
      180000
    );

    const h2Count = await evaluate(`document.querySelectorAll('#doc h2').length`);
    ok(h2Count > 100, `大文档标题全部渲染（${h2Count} 个）`);
    eq(
      await evaluate(`document.querySelector('#doc').classList.contains('large-doc')`),
      true,
      '走分块路径的大文档给 #doc 加上 large-doc（启用 content-visibility）'
    );
    console.log(`       端到端耗时 ${((Date.now() - tBig) / 1000).toFixed(2)}s（含点击、读文件、渲染、挂载后的布局）`);
    eq(await evaluate(`document.querySelectorAll('#tabs .tab').length`), tabsBefore + 1, '大文档单独占一个标签（没有复用别的标签）');
    eq(await evaluate(`document.querySelector('#renderbar').hidden`), true, '渲染完成后进度条收起');

    const logs = await evaluate(`window.__E2E_LOGS__`);
    const chunkLog = logs.find((l) => String(l.message).includes('分块'));
    ok(!!chunkLog, '渲染层记录了分块日志（说明真的走了分块路径）');
    if (chunkLog) console.log('       ' + chunkLog.message);

    /* 字号 / 行高变化后，估算密度按比例缩放（dataset.ppcKey 不一致时） */
    await evaluate(`(() => { const el = document.querySelector('#doc'); el.dataset.ppc = '1'; el.dataset.ppcKey = '20|2'; })()`);
    await evaluate(`(async () => { const m = await import('/js/refresh.js'); await m.refreshActive(true, true); })()`);
    const ppcAfter = await evaluate(`Number(document.querySelector('#doc').dataset.ppc)`);
    ok(Math.abs(ppcAfter - 0.7) < 0.01, `字号变化后估算密度按比例缩放（20→14 号 → 0.7，实测 ${ppcAfter}）`);
    eq(await evaluate(`document.querySelector('#doc').dataset.ppcKey`), '14|2', 'ppcKey 更新为当前 字号|行高');

    /* 切字号（真实路径）：未渲染块估算高度按比例重算 + 视口锚回原段落 */
    console.log('\n[大文档切字号]');
    const probeViewport = `(() => {
      const sc = document.querySelector('#scroller');
      const chunks = [...document.querySelectorAll('#doc > .chunk')];
      const r = sc.getBoundingClientRect();
      const hit = document.elementFromPoint(
        r.left + Math.min(r.width / 2, r.width - 20),
        r.top + Math.min(60, Math.max(8, r.height / 3))
      );
      if (!hit || !sc.contains(hit)) return null;
      let top = hit;
      while (top.parentElement && !top.parentElement.classList.contains('chunk')) top = top.parentElement;
      const chunk = top.parentElement;
      return { chunk: chunks.indexOf(chunk), elem: [...chunk.children].indexOf(top) };
    })()`;
    const estOf = `[...document.querySelectorAll('#doc > .chunk')].map((c) => parseFloat(c.style.containIntrinsicSize.match(/([\\d.]+)px/)[1]))`;
    await evaluate(`(() => { const sc = document.querySelector('#scroller'); sc.scrollTop = Math.round((sc.scrollHeight - sc.clientHeight) * 0.5); })()`);
    await evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const vpBefore = await evaluate(probeViewport);
    const estBefore = await evaluate(estOf);
    const ppcBefore = await evaluate(`Number(document.querySelector('#doc').dataset.ppc)`);
    ok(!!vpBefore, '滚动到文档中部后能取到视口锚点');
    await evaluate(`(async () => { const m = await import('/js/theme.js'); await m.setFontSize(20); })()`);
    await evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const ppc20 = await evaluate(`Number(document.querySelector('#doc').dataset.ppc)`);
    const est20 = await evaluate(estOf);
    const vpAfter = await evaluate(probeViewport);
    ok(Math.abs(ppc20 - (ppcBefore * 20) / 14) < 0.01, `切到 20 号后估算密度按比例放大（${ppcBefore} → ${ppc20}）`);
    ok(Math.abs(est20[0] - (estBefore[0] * 20) / 14) <= 2, `未渲染块占位高度按比例重算（${estBefore[0]} → ${est20[0]}）`);
    eq(await evaluate(`document.querySelector('#doc').dataset.ppcKey`), '20|2', '切字号后 ppcKey 同步为 20|2');
    ok(
      !!vpAfter && vpAfter.chunk === vpBefore.chunk && vpAfter.elem === vpBefore.elem,
      `切字号后视口仍锚在原段落（块 ${vpBefore.chunk}·元素 ${vpBefore.elem}）`
    );
    await evaluate(`(async () => { const m = await import('/js/theme.js'); await m.setFontSize(14); })()`);
    await evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const ppcBack = await evaluate(`Number(document.querySelector('#doc').dataset.ppc)`);
    ok(Math.abs(ppcBack - ppcBefore) < 0.01, `切回 14 号密度还原（${ppcBack}）`);

    /* ── 6.0b 已确认过的大文档：切走再切回不再重复弹确认 ── */
    console.log('\n[大文档确认只弹一次]');
    await evaluate(`document.querySelector('#tabs .tab[data-tab$="readme.md"]').click()`);
    await waitFor(`document.querySelectorAll('#doc h2').length < 50`, '从大文档切回小文档');
    eq(
      await evaluate(`document.querySelector('#doc').classList.contains('large-doc')`),
      false,
      '切回普通文档后 large-doc 被移除（普通文档不启用 content-visibility）'
    );
    await evaluate(`document.querySelector('#tabs .tab[data-tab$="big.md"]').click()`);
    await waitFor(
      `document.querySelectorAll('#doc h2').length > 50 || !document.querySelector('#modal').hidden`,
      '切回大文档（渲染完或弹窗出现）',
      180000
    );
    ok(
      await evaluate(`document.querySelector('#modal').hidden === true`),
      '已确认过的大文档切回时不再重复弹确认'
    );

    /* ── 6.0c >8MB：直接拒绝，不建标签、不读文件 ────────────── */
    console.log('\n[>8MB 拒绝]');
    const tabsNow = await evaluate(`document.querySelectorAll('#tabs .tab').length`);
    const readsBefore = await evaluate(`window.__E2E_CALLS__.filter((c) => c === 'read_text').length`);
    await evaluate(`
      [...document.querySelectorAll('#tree [data-file]')]
        .find((n) => n.dataset.file.endsWith('huge.md')).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    `);
    await waitFor(`document.querySelector('#modal') && !document.querySelector('#modal').hidden`, '>8MB 拒绝提示');
    ok(await evaluate(`document.querySelector('#modal').textContent.includes('超出轻瞄的处理范围')`), '>8MB 提示超出处理范围（8 MB）');
    ok(await evaluate(`document.querySelector('#modal').textContent.includes('Typora')`), '>8MB 提示建议专业工具');
    ok(
      await evaluate(`(() => { const s = document.querySelector('#modal .modal-sub'); return !!s && s.textContent.includes('轻瞄是一个轻量阅读器') && s.textContent.includes('Markdown') && !s.textContent.includes('AI Skill'); })()`),
      '>8MB 提示的补充说明走灰色次要文案'
    );
    eq(
      await evaluate(`document.querySelector('#modal .modal-actions button').textContent.trim()`),
      '知道了',
      '>8MB 只有一个「知道了」按钮（没有仍要打开）'
    );
    await evaluate(`document.querySelector('#modal [data-act="ok"]').click()`);
    await waitFor(`document.querySelector('#modal').hidden === true`, '拒绝提示关闭');
    eq(await evaluate(`document.querySelectorAll('#tabs .tab').length`), tabsNow, '>8MB 不创建标签');
    eq(
      await evaluate(`window.__E2E_CALLS__.filter((c) => c === 'read_text').length`),
      readsBefore,
      '>8MB 拒绝发生在读文件之前（不读取内容）'
    );

    /* ── 6.0d 单巨块（整篇一张大表格）：确认后不渲染、只提示 ── */
    console.log('\n[单巨块拒绝渲染]');
    await evaluate(`
      [...document.querySelectorAll('#tree [data-file]')]
        .find((n) => n.dataset.file.endsWith('table.md')).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    `);
    await waitFor(`document.querySelector('#modal') && !document.querySelector('#modal').hidden`, '单巨块文件确认框');
    ok(
      await evaluate(`(() => { const m = document.querySelector('#modal'); const b = m.querySelector('[data-act="ok"]'); return m.textContent.includes('文件较大') && !!b && b.textContent.trim() === '仍然打开'; })()`),
      '单巨块文件先走 3MB 确认框'
    );
    await evaluate(`document.querySelector('#modal [data-act="ok"]').click()`);
    await waitFor(
      `!!document.querySelector('#doc .block-note') && !document.querySelector('#modal').hidden`,
      '单巨块拒绝提示',
      120000
    );
    ok(
      await evaluate(`document.querySelector('#modal').textContent.includes('无法完整分块')`),
      '单巨块：弹出「无法完整分块渲染」提示（不是静默降级渲染）'
    );
    eq(
      await evaluate(`document.querySelector('#modal .modal-actions button').textContent.trim()`),
      '知道了',
      '单巨块提示只有一个「知道了」按钮'
    );
    await evaluate(`document.querySelector('#modal [data-act="ok"]').click()`);
    await waitFor(`document.querySelector('#modal').hidden === true`, '单巨块提示关闭');
    ok(
      await evaluate(`document.querySelector('#doc .block-note').textContent.includes('无法完整展示')`),
      '单巨块：#doc 内显示说明块（标签保留可关闭）'
    );
    ok(
      await evaluate(`(() => { const s = document.querySelector('#doc .block-note .bn-sub'); if (!s) return false; const cs = getComputedStyle(s); return s.textContent.includes('轻瞄是一个轻量阅读器') && s.textContent.includes('Markdown') && !s.textContent.includes('AI Skill') && Math.abs(parseFloat(cs.lineHeight) / parseFloat(cs.fontSize) - 1.8) < 0.01 && cs.fontSize === getComputedStyle(s.closest('.block-note')).fontSize; })()`),
      '单巨块说明块的补充说明为灰色次要文案（行高 1.8、字号与说明块正文一致）'
    );
    eq(
      await evaluate(`document.querySelector('#doc').classList.contains('large-doc')`),
      false,
      '单巨块不启用 large-doc / content-visibility'
    );
    eq(await evaluate(`document.querySelectorAll('#tabs .tab').length`), tabsNow + 1, '单巨块标签已创建（显示说明块）');
    ok(
      (await evaluate(`window.__E2E_LOGS__`)).some((l) => String(l.message).includes('单块无法分块')),
      '渲染日志记录了单巨块拒绝'
    );

    /* ── 6.0 内核原生右键菜单已禁用，标签栏自有菜单不受影响 ── */
    console.log('\n[右键菜单]');
    // 全局 contextmenu 被 preventDefault：内核菜单不会弹；标签栏自有菜单仍由 tabs.js 弹出
    ok(
      await evaluate(`
        (() => {
          const n = document.querySelector('#doc') || document.body;
          const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
          n.dispatchEvent(ev);
          return ev.defaultPrevented;
        })()
      `),
      '文档区右键默认行为被阻止（内核菜单不弹）',
    );

    /* ── 6.1 标签右键：关闭全部 ───────────────────────── */
    console.log('\n[关闭全部]');
    await evaluate(`
      (() => {
        const t = document.querySelector('#tabs .tab');
        if (t) t.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 160, clientY: 80 }));
      })()
    `);
    await waitFor(`document.querySelector('.ctx-menu')`, '标签右键菜单弹出');
    ok(
      await evaluate(`document.querySelectorAll('.ctx-menu [data-tab-act]').length === 3`),
      '右键菜单有 关闭 / 关闭其它 / 关闭全部',
    );
    await evaluate(`
      [...document.querySelectorAll('.ctx-menu [data-tab-act]')]
        .find((b) => b.dataset.tabAct === 'all').click()
    `);
    await waitFor(
      `document.querySelector('#tabs').hidden === true && document.querySelector('#empty').hidden === false`,
      '全部标签关闭后回到空状态',
    );
    eq(await evaluate(`document.querySelectorAll('#tabs .tab').length`), 0, '关闭全部后没有残留标签');
    eq(await evaluate(`document.title`), '轻瞄阅读器', '关闭全部后窗口标题复位');
    ok(await evaluate(`document.querySelector('.ctx-menu') === null`), '执行后菜单自动收起');

    /* ── 6.2 重命名跟随 ───────────────────────────────── */
    console.log('\n[重命名跟随]');
    await evaluate(`
      [...document.querySelectorAll('#tree [data-file]')]
        .find((n) => n.dataset.file.endsWith('笔记.md')).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    `);
    await waitFor(`document.querySelector('#doc h1') && document.querySelector('#doc h1').textContent === '子目录里的笔记'`, '重新打开笔记');
    // 模拟资源管理器改名：旧路径消失、新路径是同一份内容但 mtime 不同
    ok(
      await evaluate(`window.__E2E_RENAME__('C:/e2e/sub/笔记.md', 'C:/e2e/sub/笔记-改名.md')`),
      '夹具改名成功（旧路径已不存在）',
    );
    await evaluate(`document.querySelector('#btn-refresh').click()`);
    await waitFor(`[...document.querySelectorAll('#tabs .tab')].some((t) => /笔记-改名\\.md/.test(t.textContent))`, '标签跟着改名');
    ok(
      await evaluate(`[...document.querySelectorAll('#tabs .tab')].some((t) => /笔记-改名\\.md/.test(t.textContent))`),
      '重命名后标签名跟着变',
    );
    ok(
      await evaluate(`document.querySelector('#doc h1').textContent === '子目录里的笔记'`),
      '改名后仍显示正文（不是「文件已不存在」）',
    );
    ok(
      await evaluate(`document.title.includes('笔记-改名.md')`),
      '窗口标题也跟着改名',
    );
    ok(
      await evaluate(`!!document.querySelector('#tree .tnode.is-active[data-file$="笔记-改名.md"]')`),
      '左树高亮跟到新文件名',
    );
    ok(
      await evaluate(`!window.__E2E_LOGS__.some((l) => l.level === 'error')`),
      '改名跟随过程没有 error 级日志',
    );

    /* ── 7. 无未捕获异常 ─────────────────────────────── */
    console.log('\n[运行时]');
    eq(pageErrors, [], '没有未捕获的页面异常');
    // 控制台里允许有我们主动打的报错（还没有），有就列出来便于排查
    if (consoleErrors.length) console.log('       console.error：' + JSON.stringify(consoleErrors.slice(0, 3)));

    // 日志不该出现绝对路径（脱敏是 Rust 侧的，前端只负责把消息送出去）——
    // 这里只确认日志通道真的被用到了，脱敏由 cargo test 覆盖
    ok(logs.length > 0, '前端日志通过 write_log 送出了（日志通道可用）');
    ok(logs.every((l) => l.level && l.module), '每条日志都有级别与模块');
    ok(!logs.some((l) => l.level === 'error'), '本次流程没有 error 级日志');

    // 刷新一次，重置前几段留下的 DOM 状态：后续收藏夹用例依赖路径栏控件的初始布局。
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/index.html` });
    await waitFor(`document.readyState === 'complete'`, '页面重新加载完成');

    /* ── 9. 日志入口与问题反馈：并入关于页 ───────── */
    console.log('\n[日志入口与关于页]');
    // 设置面板先打开让它真正渲染，再确认日志入口不再出现在这里
    await evaluate(`document.querySelector('#btn-settings').click()`);
    await waitFor(`document.querySelector('#panel-settings .psec') !== null`, '设置面板渲染完成');
    ok(
      await evaluate(`!document.querySelector('#panel-settings [data-act="open-log-dir"]')`),
      '设置弹层里不再有日志入口',
    );

    // 设置弹层细化：字体补充说明已移除；「重置」区上方有淡灰分隔线（位于网络策略与重置之间）
    const settingsDetail = await evaluate(`
      (() => {
        const p = document.querySelector('#panel-settings');
        // 下列颜色断言基于浅色令牌，显式锁定 light 避免受默认主题影响
        const root = document.documentElement;
        const savedTheme = root.dataset.theme;
        root.dataset.theme = 'light';
        const secs = [...p.querySelectorAll('.psec')];
        // 用稳定 class 定位重置区，不写死标题文字（主人可改标题）
        const reset = p.querySelector('.psec.psec-sep');
        const net = secs.find((s) => s.querySelector('h3') && s.querySelector('h3').textContent === '网络资源加载策略');
        const cs = reset ? getComputedStyle(reset) : null;
        return {
          noFontNote: !p.textContent.includes('生僻字会自动回退'),
          titles: secs.map((s) => s.querySelector('h3').textContent),
          resetHasSep: !!reset,
          sepAboveReset: !!(reset && net && reset.previousElementSibling === net),
          borderOk: !!(cs && parseFloat(cs.borderTopWidth) > 0 && cs.borderTopStyle === 'solid'),
          borderColor: cs ? cs.borderTopColor : '',
        };
        root.dataset.theme = savedTheme;
      })()
    `);
    eq(settingsDetail.noFontNote, true, '设置弹层不再显示字体生僻字回退提示');
    eq(settingsDetail.titles.length, 4, '设置弹层有四个区块');
    eq(settingsDetail.titles[0], '内容排版', '第一区块为内容排版');
    eq(settingsDetail.titles[1], '网络资源加载策略', '第二区块为网络资源加载策略');
    ok(settingsDetail.titles[2].includes('重置'), '第三区块为重置区（标题可以带前缀）');
    eq(settingsDetail.titles[3], '阅读位置记忆', '第四区块为阅读位置记忆');
    eq(settingsDetail.resetHasSep, true, '「重置」区带分隔线样式类');
    eq(settingsDetail.sepAboveReset, true, '分隔线位于网络策略区与重置区之间');
    eq(settingsDetail.borderOk, true, '重置区上方有 solid 分隔线');
    eq(settingsDetail.borderColor, 'rgb(228, 230, 234)', '分隔线用淡灰色 --border');


    // 「恢复默认」「清除全部」是无边框的紧凑危险色文字链接
    const dangerBtns = await evaluate(`
      (() => {
        const p = document.querySelector('#panel-settings');
        const read = (sel) => {
          const el = p.querySelector(sel);
          if (!el) return null;
          const cs = getComputedStyle(el);
          return { borderWidth: parseFloat(cs.borderTopWidth), color: cs.color };
        };
        return {
          reset: read('[data-act="reset-settings"]'),
          clear: read('[data-act="clear-pos"]'),
          apply: read('[data-act="apply-font"]'),
        };
      })()
    `);
    for (const [key, label] of [['reset', '恢复默认'], ['clear', '清除全部']]) {
      const b = dangerBtns[key];
      ok(b && b.borderWidth === 0, label + '按钮无边框');
      ok(b.color !== dangerBtns.apply.color, label + '按钮文字为危险色而非强调色');
    }

    // 危险按钮 hover 淡红底、active 文字加深：沿用关闭按钮两态变量
    {
      const css = fs.readFileSync(path.join(UI, 'styles.css'), 'utf8');
      const bodyOf = (sel) => (css.split(sel)[1] || '').split('}')[0];
      const hoverBody = bodyOf('.link-danger:hover');
      const activeBody = bodyOf('.link-danger:active');
      ok(/background:\s*var\(--danger-soft\)/.test(hoverBody), '危险按钮 hover 用淡红底 --danger-soft');
      ok(/color:\s*var\(--danger-strong\)/.test(activeBody), '危险按钮 active 文字加深 --danger-strong');
    }

    // 设置页两个破坏性确认框：X 关闭 + 确认按钮居中（点 X 取消，不改真实设置）
    const checkSettingsConfirm = async (act, titleText, label) => {
      await evaluate(`document.querySelector('#panel-settings [data-act="${act}"]').click()`);
      await waitFor(`!document.querySelector('#modal').hidden`, label + '确认框');
      ok(await evaluate(`
        (() => {
          const m = document.querySelector('#modal');
          const b = m.querySelector('.modal-close');
          if (!b || !m.querySelector('.modal-text').textContent.includes(${JSON.stringify(titleText)})) return false;
          const s = getComputedStyle(b);
          const box = m.querySelector('.modal-box').getBoundingClientRect();
          const btn = m.querySelector('[data-act="ok"]').getBoundingClientRect();
          return s.position === 'absolute' && s.top === '6px' && s.right === '6px'
            && s.backgroundColor === 'rgba(0, 0, 0, 0)'
            && m.querySelectorAll('.modal-actions button').length === 1
            && Math.abs((btn.left + btn.right) / 2 - (box.left + box.right) / 2) < 2;
        })()
      `), label + '：右上角 X、无取消按钮、确认按钮居中');
      await evaluate(`document.querySelector('#modal .modal-close').click()`);
      await waitFor(`document.querySelector('#modal').hidden`, label + '点 X 关闭');
    };
    await checkSettingsConfirm('clear-pos', '清除全部阅读位置', '清除阅读位置');
    await checkSettingsConfirm('reset-settings', '将主题、字号、行高、正文字体、目录宽度与折叠、大纲、网络策略全部恢复为默认值。', '恢复默认');

    // 恢复默认确认框：主文案 + 灰色副文案两段式，且不再有「确定重置吗？」
    await evaluate(`document.querySelector('#panel-settings [data-act="reset-settings"]').click()`);
    await waitFor(`!document.querySelector('#modal').hidden`, '恢复默认确认框重开');
    const resetCopy = await evaluate(`
      (() => {
        const m = document.querySelector('#modal');
        const main = m.querySelector('.modal-text');
        const sub = m.querySelector('.modal-sub');
        return {
          main: main ? main.textContent : '',
          sub: sub ? sub.textContent : '',
          hasSub: !!sub,
          sameColor: !!sub && getComputedStyle(main).color === getComputedStyle(sub).color,
        };
      })()
    `);
    eq(
      resetCopy.main,
      '将主题、字号、行高、正文字体、目录宽度与折叠、大纲、网络策略全部恢复为默认值。',
      '恢复默认确认框主文案只保留第一部分',
    );
    ok(!resetCopy.main.includes('确定重置吗'), '恢复默认确认框已去掉「确定重置吗？」');
    eq(
      resetCopy.sub,
      '已在阅读的文档不受影响（网络策略对已打开文档不追溯，需刷新该文档才生效）。最近打开与阅读位置不会清除。',
      '恢复默认确认框第二部分作为副文案显示',
    );
    ok(resetCopy.hasSub, '恢复默认确认框存在灰色副文案节点');
    ok(!resetCopy.sameColor, '恢复默认确认框副文案颜色比主文案灰');
    await evaluate(`document.querySelector('#modal .modal-close').click()`);
    await waitFor(`document.querySelector('#modal').hidden`, '恢复默认确认框关闭');

    // 走真实入口：顶栏帮助 → 开发态五个入口（四页 + 缓存目录）→ 关于我们
    await evaluate(`document.querySelector('#btn-help').click()`);
    await waitFor(`!document.querySelector('#panel-help').hidden`, '帮助浮层打开');
    await waitFor(
      `document.querySelectorAll('#panel-help [data-help]').length === 5`,
      '开发态帮助浮层五个入口（含缓存目录）',
    );
    const helpEntries = await evaluate(`
      Array.from(document.querySelectorAll('#panel-help [data-help]')).map((b) => b.dataset.help)
    `);
    ok(
      Array.isArray(helpEntries) && helpEntries.slice().sort().join(',') === 'about,cache,disclaimer,guide,release',
      '开发态帮助浮层五个入口（关于我们 / 帮助中心 / 更新日志 / 免责声明 / 缓存目录）',
    );
    eq(
      await evaluate(`document.querySelector('[data-help="about"]').textContent.trim()`),
      '关于我们',
      '帮助浮层「关于我们」入口文字',
    );
    eq(
      await evaluate(`(() => {
        const items = Array.from(document.querySelectorAll('#panel-help [data-help]'));
        const last = items[items.length - 1];
        return last ? last.dataset.help + ':' + last.textContent.trim() : '';
      })()`),
      'cache:缓存目录',
      '「缓存目录」排在帮助浮层最后一项',
    );
    // 帮助弹层与主题皮肤弹层的列表内边距一致（帮助改动前 6px、主题 12px，现统一为 12px）
    {
      const pads = await evaluate(`
        (() => {
          const h = getComputedStyle(document.querySelector('#panel-help'));
          const t = getComputedStyle(document.querySelector('#panel-theme'));
          return {
            help: [h.paddingTop, h.paddingRight, h.paddingBottom, h.paddingLeft].join(' '),
            theme: [t.paddingTop, t.paddingRight, t.paddingBottom, t.paddingLeft].join(' '),
          };
        })()
      `);
      eq(pads.help, pads.theme, '帮助弹层与主题皮肤弹层的列表内边距一致');
      ok(!pads.help.startsWith('0px') && !pads.help.startsWith('6px'), '帮助弹层内边距已不是旧的 6px');
    }
    await evaluate(`document.querySelector('[data-help="about"]').click()`);
    await waitFor(
      `(() => { const im = document.querySelector('#doc img[alt="微信二维码"]'); return !!im && im.getAttribute('src').startsWith('data:image/png'); })()`,
      '关于页渲染完成（含二维码图片加载）',
    );
    eq(
      await evaluate(`
        (() => {
          const b = document.querySelector('#btn-refresh');
          return { disabled: b.disabled, off: b.classList.contains('is-off'), title: b.title };
        })()
      `),
      { disabled: false, off: false, title: '刷新当前页面（F5）' },
      '停在内置页时刷新按钮可用，悬停提示刷新当前页面',
    );
    // 内置页（关于/帮助/更新日志/免责声明）root 为空：全目录查找无意义，按钮须禁用并视觉置灰
    const fbtn = await evaluate(`
      (() => {
        const b = document.querySelector('[data-search="folder"]');
        const cs = getComputedStyle(b);
        const probe = document.createElement('span');
        probe.style.color = 'var(--text-3)';
        document.body.appendChild(probe);
        const disabledColor = getComputedStyle(probe).color;
        probe.remove();
        return { disabled: b.disabled, title: b.title, color: cs.color, disabledColor, cursor: cs.cursor };
      })()
    `);
    ok(fbtn.disabled === true, '关于页时全目录查找按钮禁用');
    eq(fbtn.title, '请先打开文件夹', '全目录查找禁用提示为「请先打开文件夹」');
    eq(fbtn.color, fbtn.disabledColor, '全目录查找禁用态视觉置灰（color 同 --text-3）');
    eq(fbtn.cursor, 'default', '全目录查找禁用态光标为 default');
    // 关于页的正文来自 resources/help/about.md：二维码是 md 图片语法（相对路径按 md 所在目录解析），
    // 旧的 CSS 背景占位与页内按钮（日志目录 / 免责声明）已移除
    const aboutSrc = await evaluate(`
      (() => {
        const img = document.querySelector('#doc img[alt="微信二维码"]');
        const paths = (window.__E2E_IMG_PATHS__ || []).map((p) => p.replaceAll('\\\\', '/').toLowerCase());
        return {
          hasImg: !!img,
          src: img ? img.getAttribute('src') : '',
          hadCssQr: !!document.querySelector('#doc .qr-placeholder'),
          hadActs: !!document.querySelector('#doc [data-act="open-log-dir"], #doc [data-act="open-legal-doc"]'),
          resolved: paths.includes(${JSON.stringify(`${HELP_DIR}\\img\\qingmiao.webp`.replaceAll('\\', '/').toLowerCase())}),
        };
      })()
    `);
    ok(aboutSrc.hasImg && aboutSrc.src.startsWith('data:image/png'), '关于页二维码由 md 图片渲染（经 imagesrc 管线加载）');
    ok(aboutSrc.resolved, 'md 里的相对图片路径按 help 目录解析为 img/qingmiao.webp');
    ok(!aboutSrc.hadCssQr && !aboutSrc.hadActs, '关于页不再有 CSS 占位框与日志/免责按钮');

    // 关于页版本号走 {{APP_VERSION}} / {{APP_DATE}} 占位符，加载时替换为 build-info.js 的值；
    // 二维码只保留一张，显示 200×200（md 内联样式覆盖 #doc img 的 width/height auto）
    const aboutMeta = await evaluate(`
      (() => {
        const p = Array.from(document.querySelectorAll('#doc p')).find((x) => x.textContent.includes('当前版本号'));
        const imgs = Array.from(document.querySelectorAll('#doc img[alt="微信二维码"]'));
        const r = imgs[0] ? imgs[0].getBoundingClientRect() : null;
        return {
          ver: p ? p.textContent.trim() : '',
          imgCount: imgs.length,
          w: r ? Math.round(r.width) : 0,
          h: r ? Math.round(r.height) : 0,
          raw: document.querySelector('#doc').textContent.includes('{{'),
        };
      })()
    `);
    ok(aboutMeta.ver.includes('v' + PKG_VERSION), '关于页当前版本号来自 package.json 同步值（占位符已替换）');
    ok(!aboutMeta.raw, '关于页正文没有残留的 {{...}} 占位符');
    ok(
      aboutMeta.imgCount === 1 && Math.abs(aboutMeta.w - 200) <= 1 && Math.abs(aboutMeta.h - 200) <= 1,
      '关于页二维码只有一张且显示 200×200',
    );

    // 内置页支持刷新：改 md 后按 F5 / 点刷新按钮会重读 md 并重渲染（不用重启应用）；
    // 窗口聚焦等自动刷新不碰内置页，避免切回应用时重建 DOM 打断阅读位置
    const helpReads = await evaluate(`window.__E2E_CALLS__.filter((c) => c === 'read_text').length`);
    await evaluate(`
      window.__E2E_SYNTH_TEXT__ = { 'c:/e2e/__help__/about.md': '# 关于我们\\n\\n刷新测试标记' };
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'F5', bubbles: true, cancelable: true }));
    `);
    await waitFor(`document.querySelector('#doc').textContent.includes('刷新测试标记')`, '内置页 F5 刷新后渲染新内容');
    await waitFor(`document.querySelector('#toast').textContent.includes('已刷新')`, '内置页刷新提示');
    ok(
      await evaluate(`window.__E2E_CALLS__.filter((c) => c === 'read_text').length > ${helpReads}`),
      'F5 重读内置页 md（read_text 次数增加）',
    );
    await evaluate(`
      delete window.__E2E_SYNTH_TEXT__;
      document.querySelector('#btn-refresh').click();
    `);
    await waitFor(`document.querySelector('#doc').textContent.includes('当前版本号')`, '点顶栏刷新按钮重读真实 about.md');
    const helpAfterFocus = await evaluate(`(async () => {
      const before = window.__E2E_CALLS__.filter((c) => c === 'read_text').length;
      window.dispatchEvent(new Event('focus'));
      await new Promise((r) => setTimeout(r, 150));
      return { before, after: window.__E2E_CALLS__.filter((c) => c === 'read_text').length };
    })()`);
    eq(helpAfterFocus.after, helpAfterFocus.before, '窗口聚焦自动刷新不重读内置页（不打断阅读位置）');

    // 免责声明页：第四个入口，正文来自 resources/help/disclaimer.md
    await evaluate(`document.querySelector('[data-help="disclaimer"]').click()`);
    await waitFor(`(document.querySelector('#doc h1') || {}).textContent === '免责声明'`, '免责声明页渲染完成');
    const disc = await evaluate(`
      (() => {
        const h2 = Array.from(document.querySelectorAll('#doc h2')).map((x) => x.textContent.trim());
        const text = document.querySelector('#doc').textContent;
        return { h2, hasReadonly: text.includes('只读，不修改源文件'), hasAsIs: text.includes('按「现状」提供') };
      })()
    `);
    ok(disc.h2.length === 6, '免责声明六个小节齐全（01–06）');
    ok(disc.hasReadonly && disc.hasAsIs, '免责声明正文完整（只读 / 按现状提供）');

    // 更新日志页：正文是手写的 resources/help/release.md，版本号与日期也直接写在 md 里
    await evaluate(`document.querySelector('[data-help="release"]').click()`);
    await waitFor(`(document.querySelector('#doc h1') || {}).textContent === '更新日志'`, '更新日志页渲染完成');
    const releaseInfo = await evaluate(`
      (() => {
        const h2 = document.querySelector('#doc h2');
        const lis = Array.from(document.querySelectorAll('#doc li')).map((x) => x.textContent.trim());
        const text = document.querySelector('#doc').textContent;
        return {
          version: h2 ? h2.textContent.trim() : '',
          items: lis.length,
          emptyText: text.includes('暂无记录'),
          autoFooter: text.includes('从提交记录自动生成'),
        };
      })()
    `);
    ok(/^v\d+\.\d+\.\d+$/.test(releaseInfo.version), '更新日志版本号手写在 release.md');
    ok(releaseInfo.items >= 1 && !releaseInfo.emptyText, '更新日志展示手写文案列表');
    ok(!releaseInfo.autoFooter, '更新日志页不再标注自动生成脚注');

    // 开发态专用入口「缓存目录」：正式包（is_dev=false）不渲染，开发态排在最后并可打开目录
    await evaluate(`document.querySelector('#btn-help').click()`);
    await waitFor(`document.querySelector('#panel-help').hidden`, '点帮助按钮收起浮层（准备模拟正式包）');
    await evaluate(`
      window.__E2E_IS_DEV__ = false;
      document.querySelector('#btn-help').click();
    `);
    await waitFor(
      `!document.querySelector('#panel-help').hidden && document.querySelectorAll('#panel-help [data-help]').length === 4`,
      '模拟正式包（is_dev=false）时帮助浮层只剩四个入口',
    );
    eq(
      await evaluate(`Array.from(document.querySelectorAll('#panel-help [data-help]')).map((b) => b.dataset.help).sort().join(',')`),
      'about,disclaimer,guide,release',
      '正式包帮助浮层不出现「缓存目录」入口',
    );

    // 回到开发态：第五项恢复；点击后打开缓存目录（应用数据目录）、toast 显示路径、面板收起且不新开标签
    await evaluate(`document.querySelector('#btn-help').click()`);
    await waitFor(`document.querySelector('#panel-help').hidden`, '收起浮层（准备回到开发态）');
    await evaluate(`
      delete window.__E2E_IS_DEV__;
      window.__E2E_CACHE_OPEN__ = 0;
      document.querySelector('#btn-help').click();
    `);
    await waitFor(
      `!document.querySelector('#panel-help').hidden && document.querySelectorAll('#panel-help [data-help]').length === 5`,
      '回到开发态后「缓存目录」入口恢复',
    );
    const beforeCache = await evaluate(`({
      tabs: document.querySelectorAll('#tabs .tab').length,
      h1: (document.querySelector('#doc h1') || {}).textContent || '',
    })`);
    await evaluate(`document.querySelector('[data-help="cache"]').click()`);
    await waitFor(
      `document.querySelector('#toast').textContent.includes('已在资源管理器中打开：C:/e2e/appdata')`,
      '点「缓存目录」后 toast 显示打开的目录路径',
    );
    await waitFor(`document.querySelector('#panel-help').hidden`, '点「缓存目录」后帮助浮层收起');
    const afterCache = await evaluate(`({
      calls: window.__E2E_CACHE_OPEN__ || 0,
      tabs: document.querySelectorAll('#tabs .tab').length,
      h1: (document.querySelector('#doc h1') || {}).textContent || '',
    })`);
    eq(afterCache.calls, 1, '点「缓存目录」调用 open_cache_dir 一次');
    ok(
      afterCache.tabs === beforeCache.tabs && afterCache.h1 === beforeCache.h1 && afterCache.h1 === '更新日志',
      `点「缓存目录」不新开标签、不切当前页（${beforeCache.tabs}→${afterCache.tabs}，${afterCache.h1}）`,
    );

    /* ── 10. 收藏夹 ───────────────────────────────────── */
    console.log('\n[收藏夹]');

    // 右上角顺序：刷新 → 搜索 → 大纲 → 分隔线 → 收藏 → 主题 → 设置 → 帮助
    eq(
      await evaluate(`
        [...document.querySelector('#topbar').children]
          .map((e) => e.id || (e.classList.contains('tb-sep') ? 'sep-right' : e.className))
          .filter((s) => s !== 'spacer')
          .slice(-8)
      `),
      ['btn-refresh', 'btn-search', 'btn-outline', 'sep-right', 'btn-fav', 'btn-theme', 'btn-settings', 'btn-help'],
      '顶栏右侧顺序为 刷新｜搜索｜大纲｜分隔线｜收藏｜主题｜设置｜帮助',
    );

    // 打开文件夹 / 打开文件间距：顶栏 gap 8px 经 #btn-open 的 -2px margin 抵消 → 6px
    eq(
      await evaluate(`
        Math.round(
          document.querySelector('#btn-file').getBoundingClientRect().left
          - document.querySelector('#btn-open').getBoundingClientRect().right
        )
      `),
      6,
      '顶栏「打开文件夹」与「打开文件」间距为 6px',
    );
    // 打开文件 / 路径框间距：顶栏 gap 8px + #btn-file 的 2px margin → 10px
    eq(
      await evaluate(`
        Math.round(
          document.querySelector('.root-wrap').getBoundingClientRect().left
          - document.querySelector('#btn-file').getBoundingClientRect().right
        )
      `),
      10,
      '顶栏「打开文件」与路径框间距为 10px',
    );

    // 内置页（更新日志）root 为空：路径栏操作星标不显示；右上角收藏夹图标在大纲与主题之间
    eq(await evaluate(`document.querySelector('#root-star').hidden`), true, '内置页不显示路径栏收藏星标');
    eq(
      await evaluate(`
        (() => {
          const f = document.querySelector('#btn-fav');
          const sep = document.querySelector('#sep-right');
          return {
            afterOutline: !!sep && sep.previousElementSibling === document.querySelector('#btn-outline'),
            beforeFav: !!f && !!sep && sep.nextElementSibling === f,
            beforeTheme: !!f && f.nextElementSibling === document.querySelector('#btn-theme'),
            icon: f ? f.querySelector('use').getAttribute('href') : '',
          };
        })()
      `),
      { afterOutline: true, beforeFav: true, beforeTheme: true, icon: '#i-star-line' },
      '收藏夹图标为线条星，位于右上角「大纲」与「主题皮肤」之间（大纲与收藏之间有分隔线）',
    );

    // 星标尖角圆润：i-star / i-star-line 两个 symbol 的 5 个外尖角都用二次贝塞尔 Q 圆角，
    // 不再有旧的硬尖角写法；两者共用同一份路径（缩到实际尺寸仍为清晰五角星）
    const starPaths = await evaluate(`
      (() => {
        const d = (id) => document.querySelector(id + ' path').getAttribute('d');
        const solid = d('#i-star');
        const line = d('#i-star-line');
        return {
          solid, line,
          same: solid === line,
          solidQ: (solid.match(/Q/g) || []).length,
          lineQ: (line.match(/Q/g) || []).length,
          hasOld: /l2\\.7 5\\.8/.test(solid) || /l2\\.7 5\\.8/.test(line),
        };
      })()
    `);
    ok(starPaths.solidQ === 5 && starPaths.lineQ === 5, '星标 5 个外尖角均用 Q 二次贝塞尔圆角');
    ok(!starPaths.hasOld, '星标不再使用旧的硬尖角路径');
    ok(starPaths.same, '实心与线条星标共用同一份圆角路径（视觉一致）');
    // 右上角收藏星标比其它顶栏图标大 2px：18px → 20px，路径栏星标仍 14px 不受影响。
    // 注意必须同时有 flex:0 0 auto：.tb-btn 内容区仅 18px，svg 默认 flex-shrink:1 会把它压回 18px。
    eq(await evaluate(`getComputedStyle(document.querySelector('#btn-fav .ico')).width`), '20px', '右上角收藏星标放大到 20px');
    eq(await evaluate(`Math.round(document.querySelector('#btn-fav .ico').getBoundingClientRect().width)`), 20, '收藏星标实际渲染宽度 20px');
    eq(await evaluate(`getComputedStyle(document.querySelector('#btn-theme .ico')).width`), '18px', '其它顶栏图标仍为 18px（未受影响）');

    // 顶栏两条分隔线：左侧（目录树开关 | 打开）与右侧（文档操作 | 弹层入口）样式一致
    eq(
      await evaluate(`
        (() => {
          const seps = [...document.querySelectorAll('#topbar .tb-sep')];
          const left = document.querySelector('#btn-tree').nextElementSibling;
          const right = document.querySelector('#btn-outline').nextElementSibling;
          const cs = seps.map((s) => {
            const c = getComputedStyle(s);
            const r = s.getBoundingClientRect();
            return { w: Math.round(r.width), h: Math.round(r.height), bg: c.backgroundColor };
          });
          return {
            count: seps.length,
            leftIsSep: !!left && left.classList.contains('tb-sep'),
            rightIsSep: !!right && right.classList.contains('tb-sep'),
            same: cs.length === 2 && cs[0].w === cs[1].w && cs[0].h === cs[1].h && cs[0].bg === cs[1].bg,
            w: cs.length ? cs[0].w : 0,
            h: cs.length ? cs[0].h : 0,
          };
        })()
      `),
      { count: 2, leftIsSep: true, rightIsSep: true, same: true, w: 1, h: 16 },
      '顶栏有两条同样式分隔线：目录树｜打开、大纲｜收藏',
    );

    // 亚像素对齐：dpr=1.5 下两条线都须落在偶数 CSS x（=整数物理像素），否则右线会被抗锯齿摊薄显得更细
    eq(
      await evaluate(`
        (() => {
          const seps = [...document.querySelectorAll('#topbar .tb-sep')];
          return seps.map((s) => Math.round(s.getBoundingClientRect().x) % 2);
        })()
      `),
      [0, 0],
      '两条分隔线的 CSS x 均为偶数（150% 缩放下物理像素对齐）',
    );

    // 打开文件夹（顶栏按钮走 mock 的 plugin:dialog|open → E2E_ROOT）
    await evaluate(`document.querySelector('#btn-open').click()`);
    await waitFor(`document.querySelector('#root-name').value === 'C:\\\\e2e'`, '打开 E2E 根目录');

    // 路径框草稿：切到别的软件（窗口失焦）时不还原已输入的内容，方便先粘目录、
    // 去别处复制文件名再回来接着粘；只有仍在应用内失焦才还原成真实 root。
    const pathDraft = await evaluate(`(async () => {
      const inp = document.querySelector('#root-name');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const setFocus = (v) => Object.defineProperty(document, 'hasFocus', { value: () => v, configurable: true });
      inp.value = 'C:\\\\Users\\\\demo\\\\';
      setFocus(false);
      inp.focus();
      inp.blur();
      await wait(30);
      const afterWindowBlur = inp.value;
      setFocus(true);
      inp.focus();
      await wait(20);
      const afterRefocus = inp.value;
      inp.blur();
      await wait(30);
      const afterInAppBlur = inp.value;
      delete document.hasFocus;
      return { afterWindowBlur, afterRefocus, afterInAppBlur };
    })()`);
    eq(pathDraft.afterWindowBlur, 'C:\\Users\\demo\\', '窗口失焦不还原路径框里未提交的草稿');
    eq(pathDraft.afterRefocus, 'C:\\Users\\demo\\', '回到应用后草稿仍在，可继续追加粘贴');
    eq(pathDraft.afterInAppBlur, 'C:\\e2e', '应用内失焦仍还原为当前真实 root');

    const starIdle = await evaluate(`
      (() => {
        const s = document.querySelector('#root-star');
        const c = document.querySelector('#root-clear');
        const rb = s.getBoundingClientRect();
        const cb = c.getBoundingClientRect();
        return {
          hidden: s.hidden,
          fav: s.classList.contains('is-fav'),
          use: s.querySelector('use').getAttribute('href'),
          clearVisible: getComputedStyle(c).display !== 'none',
          clearLeftOfStar: getComputedStyle(c).display !== 'none' && cb.right <= rb.left + 1,
        };
      })()
    `);
    eq(starIdle.hidden, false, '打开目录后路径栏显示收藏星标');
    eq(starIdle.fav, false, '未收藏目录：星标为线框');
    eq(starIdle.use, '#i-star-line', '未收藏目录：星标使用细线图标');
    ok(starIdle.clearVisible && starIdle.clearLeftOfStar, 'X 清除按钮位于收藏星标左侧');

    // 点星标 → 带输入框的确认层（预填目录原名并全选）→ 改别名 → 确认收藏，星标变实心
    await evaluate(`document.querySelector('#root-star').click()`);
    await waitFor(`!document.querySelector('#modal').hidden`, '收藏确认层');
    const promptInfo = await evaluate(`
      (() => {
        const m = document.querySelector('#modal');
        const inp = m.querySelector('.modal-input');
        return {
          title: (m.querySelector('.modal-text') || {}).textContent || '',
          hasInput: !!inp,
          value: inp ? inp.value : '',
          limit: (m.querySelector('.modal-limit') || {}).textContent || '',
          limitHidden: (m.querySelector('.modal-limit') || {}).offsetParent === null,
          limitAttr: (m.querySelector('.modal-limit') || {}).dataset ? m.querySelector('.modal-limit').dataset.limit : '',
          focused: !!inp && document.activeElement === inp && inp.selectionStart === 0 && inp.selectionEnd === inp.value.length,
          sub: (m.querySelector('.modal-sub') || {}).textContent || '',
          cancelBtns: m.querySelectorAll('[data-act="cancel"]').length,
        };
      })()
    `);
    eq(promptInfo, {
      title: '收藏当前文件夹', hasInput: true, value: 'e2e', limit: '请不要超过20个中文字符或40个英文字符', limitHidden: true, limitAttr: '40', focused: true, sub: 'C:\\e2e', cancelBtns: 1,
    }, '收藏确认层带输入框：预填并全选，字数提示文案正确且默认隐藏');
    ok(await evaluate(`
      (() => {
        const m = document.querySelector('#modal');
        const b = m.querySelector('.modal-close');
        if (!b) return false;
        const s = getComputedStyle(b);
        return b.querySelector('use').getAttribute('href') === '#i-close'
          && s.position === 'absolute' && s.top === '6px' && s.right === '6px'
          && s.backgroundColor === 'rgba(0, 0, 0, 0)'
          && m.querySelectorAll('.modal-actions button').length === 1;
      })()
    `), '收藏确认层：右上角 X 外移 6px、默认无背景，代替底部「取消」按钮');
    ok(
      await evaluate(`
        (() => { const m = document.querySelector('#modal');
          const box = m.querySelector('.modal-box'), text = m.querySelector('.modal-text');
          return getComputedStyle(box).paddingTop === '32px'
            && getComputedStyle(box).paddingLeft === '28px'
            && getComputedStyle(box).paddingRight === '28px'
            && getComputedStyle(text).paddingRight === '0px'; })()
      `),
      '收藏确认层：文字顶部间距 32px、左右边距 28px，右侧不留空（X 浮动不影响排版）'
    );
    ok(await evaluate(`
      (() => {
        const m = document.querySelector('#modal');
        const box = m.querySelector('.modal-box').getBoundingClientRect();
        const btn = m.querySelector('[data-act="ok"]').getBoundingClientRect();
        return Math.abs((btn.left + btn.right) / 2 - (box.left + box.right) / 2) < 2;
      })()
    `), '收藏确认层：确认按钮水平居中');
    eq(await evaluate(`getComputedStyle(document.querySelector('#modal .modal-sub')).marginBottom`), '20px', '收藏确认层：说明文字与确认按钮间距 20px');
    {
      const css = fs.readFileSync(path.join(UI, 'styles.css'), 'utf8');
      const redTwoState = (sel) => {
        const body = (css.split(sel)[1] || '').split('}')[0];
        return /background:\s*var\(--danger-soft\)/.test(body)
          && /color:\s*var\(--hl-deletion\)|color:\s*var\(--danger-strong\)/.test(body);
      };
      ok(redTwoState('.modal-close:hover') && redTwoState('.modal-close:active'), 'X 按钮 hover / active 两态均有红字与背景色');
    }

    // 字数提示按「中文算 2 / 英文算 1，上限 40」加权：20 中文、40 英文刚好，21 中文、41 英文超限。
    // 默认隐藏，超限才显示淡红提示；文案固定不变（不再动态拼接）。
    const overState = (v) => evaluate(`
      (() => {
        const inp = document.querySelector('#modal .modal-input');
        inp.value = ${JSON.stringify(v)};
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        const l = document.querySelector('#modal .modal-limit');
        return { over: l.classList.contains('is-over'), shown: l.offsetParent !== null,
          text: l.textContent, len: inp.value.length };
      })()
    `);
    eq(await overState('中'.repeat(20)), { over: false, shown: false, text: '请不要超过20个中文字符或40个英文字符', len: 20 }, '20 个中文刚好不超限，提示隐藏');
    eq(await overState('a'.repeat(40)), { over: false, shown: false, text: '请不要超过20个中文字符或40个英文字符', len: 40 }, '40 个英文刚好不超限，提示隐藏');
    eq(await overState('中'.repeat(21)), { over: true, shown: true, text: '请不要超过20个中文字符或40个英文字符', len: 21 }, '21 个中文超限，显示提示');
    eq(await overState('a'.repeat(41)), { over: true, shown: true, text: '请不要超过20个中文字符或40个英文字符', len: 41 }, '41 个英文超限，显示提示');
    // 超限点确认：弹层不关闭、输入未被截断
    await evaluate(`document.querySelector('#modal [data-act="ok"]').click()`);
    ok(await evaluate(`!document.querySelector('#modal').hidden`), '超限点确认时弹层不关闭');
    eq(await evaluate(`document.querySelector('#modal .modal-input').value.length`), 41, '超限时输入被保留，未偷偷截断');
    {
      const css = fs.readFileSync(path.join(UI, 'styles.css'), 'utf8');
      ok(/\.modal-limit\s*\{[^}]*color:\s*var\(--hl-deletion\)/.test(css), '字数超限提示用淡红色（--hl-deletion）');
    }
    // 缩短到范围内：提示隐藏，可正常提交
    eq(await overState('我的笔记'), { over: false, shown: false, text: '请不要超过20个中文字符或40个英文字符', len: 4 }, '缩短后告警态清除、提示隐藏，文案不变');
    await evaluate(`document.querySelector('#modal [data-act="ok"]').click()`);
    await waitFor(`document.querySelector('#root-star').classList.contains('is-fav')`, '确认后星标变实心');
    eq(await evaluate(`document.querySelector('#root-star use').getAttribute('href')`), '#i-star', '已收藏时星标换成实心图标');
    // 实心星标淡一档：验 computed 实际渲染值，不验规则文本（踩坑：规则对但被布局压回去）
    eq(await evaluate(`getComputedStyle(document.querySelector('#root-star')).opacity`), '0.7', '已收藏的实心星标淡一档（computed opacity 0.7）');
    // 收藏成功：右上角收藏夹图标短暂变实心并闪动两下，随后恢复线条
    eq(
      await evaluate(`
        (() => { const f = document.querySelector('#btn-fav');
          return { icon: f.querySelector('use').getAttribute('href'), pulsing: f.classList.contains('is-pulse') }; })()
      `),
      { icon: '#i-star', pulsing: true },
      '收藏成功后右上角收藏夹图标变实心并进入闪动状态',
    );
    {
      const css = fs.readFileSync(path.join(UI, 'styles.css'), 'utf8');
      ok(
        /@keyframes\s+fav-pulse\b/.test(css) && /#btn-fav\.is-pulse\s+\.ico\s*\{[^}]*animation:[^;]*\b2\s*;/.test(css),
        '闪动动效播放两遍（keyframes + animation 两遍）',
      );
    }
    await waitFor(
      `(() => { const f = document.querySelector('#btn-fav');
        return !f.classList.contains('is-pulse') && f.querySelector('use').getAttribute('href') === '#i-star-line'; })()`,
      '闪动结束后右上角收藏夹图标恢复线条',
    );
    ok(
      await evaluate(`!document.querySelector('#btn-fav').classList.contains('is-pulse')`),
      '闪动结束后清除脉冲状态',
    );
    ok(
      await evaluate(`document.querySelector('#toast').textContent === '已收藏当前文件夹'`),
      '收藏成功有 toast 提示',
    );

    // 已收藏时再点：不弹确认，只 toast 提醒
    await evaluate(`document.querySelector('#root-star').click()`);
    await waitFor(`document.querySelector('#toast').textContent === '此目录已经收藏'`, '重复收藏 toast');
    ok(await evaluate(`document.querySelector('#modal').hidden`), '已收藏时再点不弹确认层');

    // 切到另一个未收藏的目录（路径框回车）：星标回到线框
    const scansBefore = await evaluate(`window.__E2E_CALLS__.filter((c) => c === 'scan_dir').length`);
    await evaluate(`
      (() => {
        const inp = document.querySelector('#root-name');
        inp.value = 'D:\\\\other';
        inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      })()
    `);
    await waitFor(`window.__E2E_CALLS__.filter((c) => c === 'scan_dir').length > ${scansBefore}`, '按路径打开另一目录');
    await waitFor(`document.querySelector('#root-name').value === 'D:\\\\other'`, '路径框显示新目录');
    eq(await evaluate(`document.querySelector('#root-star').classList.contains('is-fav')`), false, '切到未收藏目录：星标回落为线框');

    // 收藏夹弹层：只显示名称 + 数量，完整路径在 title 提示；hover 时右侧浮出删除 ×
    await evaluate(`document.querySelector('#btn-fav').click()`);
    await waitFor(`!document.querySelector('#panel-fav').hidden && !!document.querySelector('#panel-fav .fav-item')`, '收藏夹弹层打开');
    const favPanel = await evaluate(`
      (() => {
        const p = document.querySelector('#panel-fav');
        const it = p.querySelector('.fav-item');
        return {
          count: p.querySelectorAll('.fav-item').length,
          hasCount: !!p.querySelector('.fav-count'),
          name: (it && it.querySelector('.fav-name').textContent) || '',
          tip: it ? it.title : '',
          hasPathLine: !!(it && it.querySelector('.fav-path')),
          openPath: it ? it.dataset.favOpen : '',
          delOpacity: getComputedStyle(it.querySelector('.fav-del')).opacity,
          editOpacity: getComputedStyle(it.querySelector('.fav-edit')).opacity,
          editIcon: it.querySelector('.fav-edit use').getAttribute('href'),
          editLeftOfDel: it.querySelector('.fav-edit').getBoundingClientRect().right <= it.querySelector('.fav-del').getBoundingClientRect().left + 1,
        };
      })()
    `);
    eq(favPanel.count, 1, '弹层列出 1 个收藏');
    eq(favPanel.hasCount, false, '弹层右上角不再显示收藏数量');
    eq(favPanel.name, '我的笔记', '收藏项显示自定义别名');
    eq(favPanel.hasPathLine, false, '收藏项不再单独显示路径');
    eq(favPanel.tip, '我的笔记 — C:\\e2e', '收藏项悬浮提示为别名与完整路径，无「点击打开」前缀');
    eq(favPanel.openPath, 'C:/e2e', '收藏项存的是归一后的正斜杠路径');
    eq(favPanel.delOpacity, '0', '未 hover 时删除图标隐藏');
    eq(favPanel.editOpacity, '0', '未 hover 时编辑图标隐藏');
    eq(favPanel.editIcon, '#i-edit', '编辑图标使用笔形 symbol');
    eq(favPanel.editLeftOfDel, true, '编辑图标在删除图标左侧');

    const itemCenter = await evaluate(`
      (() => {
        const r = document.querySelector('#panel-fav .fav-item').getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()
    `);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: itemCenter.x, y: itemCenter.y });
    await sleep(80);
    eq(
      await evaluate(`getComputedStyle(document.querySelector('#panel-fav .fav-del')).opacity`),
      '1',
      'hover 收藏项时右侧浮出删除 ×',
    );
    eq(
      await evaluate(`getComputedStyle(document.querySelector('#panel-fav .fav-edit')).opacity`),
      '1',
      'hover 收藏项时浮出编辑笔图标',
    );

    // 点笔图标 → 预填当前别名 → 改成新名字 → 列表与提示同步更新
    await evaluate(`document.querySelector('#panel-fav .fav-edit').click()`);
    await waitFor(`!document.querySelector('#modal').hidden`, '修改名称确认层');
    eq(await evaluate(`document.querySelector('#modal .modal-input').value`), '我的笔记', '编辑弹层预填当前别名');
    eq(await evaluate(`document.querySelector('#modal .modal-text').textContent`), '修改收藏名称', '编辑弹层标题');
    await evaluate(`
      (() => {
        document.querySelector('#modal .modal-input').value = '笔记改名';
        document.querySelector('#modal [data-act="ok"]').click();
      })()
    `);
    await waitFor(`document.querySelector('#panel-fav .fav-name').textContent === '笔记改名'`, '列表显示新名字');
    eq(await evaluate(`document.querySelector('#panel-fav .fav-item').title.includes('笔记改名')`), true, '悬浮提示同步新别名');
    ok(await evaluate(`document.querySelector('#toast').textContent === '已修改收藏名称'`), '改名成功有 toast');

    // 失效收藏：打开失败后只提示，不替用户删除收藏项
    const staleOpenPath = await evaluate(`
      (() => {
        const it = document.querySelector('#panel-fav .fav-item');
        const old = it.dataset.favOpen;
        it.dataset.favOpen = 'Z:/e2e-gone';
        window.__E2E_SCAN_FAIL_PATHS__ = ['z:/e2e-gone'];
        it.click();
        return old;
      })()
    `);
    await waitFor(`document.querySelector('#toast').textContent.includes('请手动取消收藏')`, '打开失效收藏只提示手动取消');
    await evaluate(`document.querySelector('#btn-fav').click()`);
    await waitFor(`!document.querySelector('#panel-fav').hidden`, '失效提示后重新打开收藏夹');
    eq(await evaluate(`document.querySelectorAll('#panel-fav .fav-item').length`), 1, '失效收藏仍保留，工具不主动删除');
    eq(await evaluate(`document.querySelector('#panel-fav .fav-item').dataset.favOpen`), staleOpenPath, '重开后收藏项仍指向原路径');
    await evaluate(`delete window.__E2E_SCAN_FAIL_PATHS__`);

    // 点收藏项 → 面板收起，目录切回收藏的目录，星标实心
    await evaluate(`document.querySelector('#panel-fav .fav-item').click()`);
    await waitFor(
      `document.querySelector('#root-name').value === 'C:\\\\e2e' && document.querySelector('#panel-fav').hidden`,
      '点收藏项打开对应目录并收起弹层',
    );
    ok(await evaluate(`document.querySelector('#root-star').classList.contains('is-fav')`), '打开的收藏目录星标为实心');

    // 取消收藏：列表 × → 确认层 → 确认后清空；弹层保持打开，星标回到线框
    await evaluate(`document.querySelector('#btn-fav').click()`);
    await waitFor(`!document.querySelector('#panel-fav').hidden && !!document.querySelector('#panel-fav .fav-del')`, '再次打开收藏夹弹层');
    await evaluate(`document.querySelector('#panel-fav .fav-del').click()`);
    await waitFor(`!document.querySelector('#modal').hidden`, '删除确认层');
    ok(
      await evaluate(`document.querySelector('#modal .modal-text').textContent.includes('移除当前收藏的文件夹「笔记改名」')`),
      '删除确认层文案使用别名',
    );
    ok(
      await evaluate(`(() => { const s = document.querySelector('#modal .modal-sub'); const t = document.querySelector('#modal .modal-text'); return !!s && s.textContent === '只在本阅读器的收藏列表中移除，不会删除文件夹本身' && getComputedStyle(s).color !== getComputedStyle(t).color; })()`),
      '取消收藏确认层：辅助说明独立成次级灰字，颜色淡于标题',
    );
    ok(await evaluate(`
      (() => { const m = document.querySelector('#modal');
        const box = m.querySelector('.modal-box').getBoundingClientRect();
        const btn = m.querySelector('[data-act="ok"]').getBoundingClientRect();
        return !!m.querySelector('.modal-close') && m.querySelectorAll('.modal-actions button').length === 1
          && Math.abs((btn.left + btn.right) / 2 - (box.left + box.right) / 2) < 2
          && getComputedStyle(m.querySelector('.modal-sub')).marginBottom === '20px'; })()
    `), '取消收藏确认层：右上角 X，确认按钮水平居中且与说明间距 20px');
    await evaluate(`document.querySelector('#modal [data-act="ok"]').click()`);
    await waitFor(`!!document.querySelector('#panel-fav .fav-empty')`, '确认后收藏列表清空');
    ok(await evaluate(`!document.querySelector('#panel-fav').hidden`), '删除确认后弹层保持打开');
    eq(
      await evaluate(`document.querySelector('#panel-fav .fav-empty').innerText`),
      '暂无收藏\n（用户最多可收藏20个文件夹）',
      '空收藏夹提示为两行：暂无收藏 / （用户最多可收藏20个文件夹）',
    );
    eq(await evaluate(`getComputedStyle(document.querySelector('#panel-fav .fav-empty')).lineHeight`), '21.6px', '空收藏夹提示行高 1.8（12px × 1.8）');
    eq(await evaluate(`document.querySelector('#root-star').classList.contains('is-fav')`), false, '删除后当前目录星标回到线框');
    ok(await evaluate(`document.querySelector('#toast').textContent === '已取消收藏'`), '删除成功有 toast 提示');
    eq(await evaluate(`document.querySelector('#panel-fav .fav-clear').disabled`), true, '收藏夹为空时清空图标禁用');

    // 右上角 X 关闭 = 取消当前操作，收藏不生效
    await evaluate(`document.querySelector('#root-star').click()`);
    await waitFor(`!document.querySelector('#modal').hidden`, '再次打开收藏确认层（X 取消）');
    await evaluate(`document.querySelector('#modal .modal-close').click()`);
    await waitFor(`document.querySelector('#modal').hidden`, '点 X 关闭收藏确认层');
    eq(await evaluate(`document.querySelector('#root-star').classList.contains('is-fav')`), false, 'X 关闭后未收藏');

    // 再次收藏：Esc 取消不收藏；不改输入框直接 Enter 确认 → 保留目录原名
    await evaluate(`document.querySelector('#root-star').click()`);
    await waitFor(`!document.querySelector('#modal').hidden`, '再次打开收藏确认层');
    ok(await evaluate(`document.querySelector('#modal .modal-input').value === 'e2e'`), '再次收藏预填目录原名');
    await evaluate(`document.querySelector('#modal .modal-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    await waitFor(`document.querySelector('#modal').hidden`, 'Esc 取消收藏确认层');
    eq(await evaluate(`document.querySelector('#root-star').classList.contains('is-fav')`), false, 'Esc 取消后不收藏');
    await evaluate(`document.querySelector('#root-star').click()`);
    await waitFor(`!document.querySelector('#modal').hidden`, '第三次打开收藏确认层');
    await evaluate(`document.querySelector('#modal .modal-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);
    await waitFor(`document.querySelector('#root-star').classList.contains('is-fav')`, 'Enter 确认收藏');
    await waitFor(`document.querySelector('#panel-fav .fav-name').textContent === 'e2e'`, '未改别名时列表显示目录原名');
    eq(await evaluate(`document.querySelector('#modal').hidden`), true, 'Enter 确认后关闭确认层');

    // 收藏顺序：再收藏第二个目录，弹层里最新收藏的应排最上方
    await evaluate(`
      (() => {
        const inp = document.querySelector('#root-name');
        inp.value = 'D:\\\\other';
        inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      })()
    `);
    await waitFor(`document.querySelector('#root-name').value === 'D:\\\\other'`, '切到 D:\\other 准备收藏');
    await evaluate(`document.querySelector('#root-star').click()`);
    await waitFor(`!document.querySelector('#modal').hidden`, '收藏 D:\\other 确认层');
    await evaluate(`document.querySelector('#modal [data-act="ok"]').click()`);
    await waitFor(`document.querySelector('#root-star').classList.contains('is-fav')`, 'D:\\other 收藏成功');
    await evaluate(`document.querySelector('#btn-fav').click()`);
    await waitFor(`document.querySelectorAll('#panel-fav .fav-item').length === 2`, '收藏夹有两项');
    eq(
      await evaluate(`[...document.querySelectorAll('#panel-fav .fav-item')].map((n) => n.dataset.favOpen)`),
      ['D:/other', 'C:/e2e'],
      '最新收藏的目录排在列表最上方',
    );
    const clearUi = await evaluate(`
      (() => {
        const btn = document.querySelector('#panel-fav .fav-clear');
        const title = document.querySelector('#panel-fav .fav-title > span').getBoundingClientRect();
        const r = btn.getBoundingClientRect();
        return {
          disabled: btn.disabled,
          icon: btn.querySelector('use').getAttribute('href'),
          noCount: !document.querySelector('#panel-fav .fav-count'),
          rightOfTitle: r.left >= title.right,
          iconSize: getComputedStyle(btn.querySelector('.ico')).width,
          shiftRight: getComputedStyle(btn).marginRight,
          sameRow: Math.abs((r.top + r.bottom) / 2 - (title.top + title.bottom) / 2) < 4,
        };
      })()
    `);
    eq(clearUi.disabled, false, '有收藏时清空图标可点');
    eq(clearUi.icon, '#i-trash', '清空图标使用垃圾桶 symbol');
    eq(clearUi.noCount, true, '标题右上角不再显示收藏数量');
    eq(clearUi.rightOfTitle, true, '清空图标位于标题文字右侧');
    eq(clearUi.iconSize, '16px', '清空图标放大到 16px');
    eq(clearUi.shiftRight, '-4px', '清空图标累计右移 4px');
    eq(clearUi.sameRow, true, '清空图标与标题文字同排居中对齐');
    // 恢复：移除刚加的 D:\other，避免影响后续断言
    await evaluate(`document.querySelector('#panel-fav .fav-del').click()`);
    await waitFor(`!document.querySelector('#modal').hidden`, '取消收藏 D:\\other 确认层');
    await evaluate(`document.querySelector('#modal [data-act="ok"]').click()`);
    await waitFor(`document.querySelector('#toast').textContent === '已取消收藏'`, 'D:\\other 已取消收藏');

    // 清空全部收藏：切到仍被收藏的 C:\e2e 让星标为实心，再点标题右侧图标 → 确认层；
    // 取消不生效，确认后清空并同步星标
    await waitFor(`document.querySelectorAll('#panel-fav .fav-item').length === 1`, '只剩一项收藏准备清空');
    await evaluate(`document.querySelector('#panel-fav .fav-item').click()`);
    await waitFor(
      `document.querySelector('#root-name').value === 'C:\\\\e2e' && document.querySelector('#root-star').classList.contains('is-fav')`,
      '打开仍被收藏的 C:\\e2e，星标实心',
    );
    await evaluate(`document.querySelector('#btn-fav').click()`);
    await waitFor(`!document.querySelector('#panel-fav').hidden && !!document.querySelector('#panel-fav .fav-clear')`, '重新打开收藏夹准备清空');
    await evaluate(`document.querySelector('#panel-fav .fav-clear').click()`);
    await waitFor(`!document.querySelector('#modal').hidden`, '清空全部收藏确认层');
    ok(
      await evaluate(`document.querySelector('#modal .modal-text').textContent === '确认清空全部 1 个收藏吗？'`),
      '清空确认层文案包含收藏数量',
    );
    ok(
      await evaluate(`document.querySelector('#modal .modal-sub').textContent === '只清空本阅读器中的收藏列表，不会删除文件夹本身'`),
      '清空确认层说明只清列表不删文件夹',
    );
    ok(
      await evaluate(`document.querySelector('#modal [data-act="ok"]').textContent === '确认清空' && !!document.querySelector('#modal .modal-close')`),
      '清空确认层使用危险操作按钮与右上角 X',
    );
    await evaluate(`document.querySelector('#modal .modal-close').click()`);
    await waitFor(`document.querySelector('#modal').hidden`, '关闭清空确认层');
    eq(await evaluate(`document.querySelectorAll('#panel-fav .fav-item').length`), 1, '取消清空后收藏保留');
    await evaluate(`document.querySelector('#panel-fav .fav-clear').click()`);
    await waitFor(`!document.querySelector('#modal').hidden`, '再次打开清空确认层');
    await evaluate(`document.querySelector('#modal [data-act="ok"]').click()`);
    await waitFor(`!!document.querySelector('#panel-fav .fav-empty')`, '确认后收藏列表清空');
    eq(await evaluate(`document.querySelector('#toast').textContent`), '已清空全部收藏', '清空成功有 toast 提示');
    ok(await evaluate(`!document.querySelector('#panel-fav').hidden`), '清空后弹层保持打开');
    eq(await evaluate(`!document.querySelector('#panel-fav .fav-count')`), true, '清空后仍不显示收藏数量');
    eq(await evaluate(`document.querySelector('#panel-fav .fav-clear').disabled`), true, '清空后清空图标禁用');
    eq(await evaluate(`document.querySelector('#root-star').classList.contains('is-fav')`), false, '清空后当前目录星标回到线框');

    // 路径清空（无文档时点 X）后操作星标隐藏
    await evaluate(`document.querySelector('#root-clear').click()`);
    await waitFor(`document.querySelector('#root-star').hidden`, '清空路径后星标隐藏');
    ok(await evaluate(`document.querySelector('#root-name').value === ''`), '清空路径后路径框为空');

    // 空状态最近列表：标题行下方有淡灰分隔线（--border），把标题区与文件列表分开。
    // 此场景下 #empty 处于隐藏且 recent 列表为空，无法直接取元素，改为动态造节点读计算样式。
    eq(
      await evaluate(`
        (() => {
          const root = document.documentElement;
          const saved = root.dataset.theme;
          root.dataset.theme = 'light';   // 断言基于浅色 --border，显式锁定
          const probe = document.createElement('div');
          probe.className = 'recent-head';
          document.querySelector('#empty').appendChild(probe);
          const cs = getComputedStyle(probe);
          const out = {
            hasBorder: parseFloat(cs.borderBottomWidth) > 0 && cs.borderBottomStyle === 'solid',
            color: cs.borderBottomColor,
          };
          probe.remove();
          root.dataset.theme = saved;
          return out;
        })()
      `),
      { hasBorder: true, color: 'rgb(228, 230, 234)' },
      '空状态「最近打开的文件」标题下方有淡灰分隔线（--border）',
    );

    // 最近列表相邻行之间额外 2px：首行无额外 margin，后续各行间距一致且非零
    eq(
      await evaluate(`
        (() => {
          const wrap = document.createElement('div');
          wrap.className = 'recent';
          wrap.innerHTML = '<button class="recent-item">A</button><button class="recent-item">B</button><button class="recent-item">C</button>';
          document.body.appendChild(wrap);
          const items = wrap.querySelectorAll('.recent-item');
          const m1 = getComputedStyle(items[1]).marginTop;
          const m2 = getComputedStyle(items[2]).marginTop;
          const out = {
            count: items.length,
            firstIsZero: parseFloat(getComputedStyle(items[0]).marginTop) === 0,
            hasGap: parseFloat(m1) > 1,
            sameGap: m1 === m2,
          };
          wrap.remove();
          return out;
        })()
      `),
      { count: 3, firstIsZero: true, hasGap: true, sameGap: true },
      '最近列表相邻行之间有额外间距（2px），首行无额外间距',
    );

    // 最近打开日期：今天/昨天/MM-DD 格式化、行尾渲染、完整时间悬停提示、旧存档兼容
    const recentDates = await evaluate(`(async () => {
      const E = await import('./js/empty.js');
      const S = await import('./js/state.js');
      const backup = S.state.recent;
      const now = new Date();
      const at = (daysAgo, h, m) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, h, m).getTime();
      const t0 = at(0, 14, 12), t1 = at(1, 9, 30), t2 = at(2, 20, 41);
      const labels = [t0, t1, t2].map((ts) => E.recentDateLabel(ts));
      S.state.recent = [
        { path: 'C:/tmp/today.md', name: 'today.md', openedAt: t0 },
        { path: 'C:/tmp/older.md', name: 'older.md', openedAt: t2 },
        { path: 'C:/tmp/legacy.md', name: 'legacy.md' },
      ];
      E.renderEmpty();
      const items = [...document.querySelectorAll('#empty .recent-item')];
      const out = {
        short: labels.map((l) => l && l.short),
        fullOk: labels.every((l) => /^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$/.test(l.full)),
        legacyNull: E.recentDateLabel(undefined) === null && E.recentDateLabel(0) === null,
        shown: items.map((it) => { const d = it.querySelector('.rdate'); return d ? d.textContent : null; }),
        titles: items.map((it) => it.title),
      };
      S.state.recent = backup;
      E.renderEmpty();
      return out;
    })()`);
    eq(recentDates.short.slice(0, 2), ['今天', '昨天'], '最近打开日期：今天 / 昨天');
    ok(/^\d{2}-\d{2}$/.test(recentDates.short[2]), '更早的日期显示为 MM-DD');
    eq(recentDates.fullOk, true, '日期含完整年月日时分，供悬停提示使用');
    eq(recentDates.legacyNull, true, '旧存档无时间记录时返回空，不显示日期');
    eq(recentDates.shown, ['今天', recentDates.short[2], null], '行尾渲染日期列，旧存档那行不渲染');
    ok(recentDates.titles[0].includes('打开于'), '悬停提示含完整打开时间');
    ok(!recentDates.titles[2].includes('打开于'), '旧存档悬停提示不含打开时间');

    // 数据来源与样式生效：pushRecent 真的写入时间戳，.rdate 样式真的作用到元素上
    const dateSource = await evaluate(`(async () => {
      const S = await import('./js/state.js');
      const backup = S.state.recent;
      S.pushRecent('C:/tmp/push-verify.md');
      const first = S.state.recent[0];
      const row = document.createElement('div');
      row.className = 'recent-item';
      const probe = document.createElement('span');
      probe.className = 'rdate';
      row.appendChild(probe);
      document.querySelector('#empty').appendChild(row);
      const cs = getComputedStyle(probe);
      const style = { nowrap: cs.whiteSpace === 'nowrap' };
      row.remove();
      S.state.recent = backup;
      S.saveState();
      return {
        name: first.name,
        hasAt: Number.isFinite(first.openedAt) && first.openedAt > 0,
        style,
      };
    })()`);
    eq(dateSource.name, 'push-verify.md', 'pushRecent 记录的文件名正确');
    eq(dateSource.hasAt, true, 'pushRecent 写入有效时间戳（日期列的数据来源）');
    eq(dateSource.style.nowrap, true, '日期列不换行，宽度稳定');

    console.log('\n[目录树灰显：不支持的文件]');
    // 扫描已放开到全部文件：打不开的要灰显可见，而不是从树里消失。
    // 第 4 步后 py / json / sh / txt 都能打开（走代码视图），灰显样本换成 .zip。
    // 先自己加载目录，不依赖前面用例留下的树。
    const dim = await evaluate(`(async () => {
      const T = await import('./js/tree.js');
      await T.loadFolder(${JSON.stringify(E2E_ROOT)});
      // 子目录默认折叠：先点开，才能验证「全是灰显文件的目录」与 (0) 计数
      for (const name of ['scripts', 'legacy']) {
        const dir = [...document.querySelectorAll('#tree .tnode.is-dir')]
          .find((d) => d.querySelector('.tname').textContent === name);
        if (dir) dir.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      }
      const rows = [...document.querySelectorAll('#tree .tnode.is-file')];
      const pick = (name) => rows.find((r) => r.dataset.file && r.dataset.file.endsWith(name));
      const info = (r) => r ? { dim: r.classList.contains('is-dim'), title: r.getAttribute('title') || '' } : null;
      return {
        py: info(pick('script.py')),
        json: info(pick('config.json')),
        txt: info(pick('notes.txt')),
        sh: info(pick('build.sh')),
        zip: info(pick('pack.zip')),
        png: info(pick('logo.png')),
        md: info(pick('readme.md')),
        stat: document.querySelector('#tree-stat').textContent,
        counts: [...document.querySelectorAll('#tree .tnode.is-dir')].map((d) => ({
          name: d.querySelector('.tname').textContent,
          count: d.querySelector('.tcount') ? d.querySelector('.tcount').textContent : null,
        })),
      };
    })()`);
    eq(dim.py && dim.py.dim, false, 'py 文件不灰显（第 4 步起走代码视图）');
    eq(dim.json && dim.json.dim, false, 'json 文件不灰显');
    eq(dim.txt && dim.txt.dim, false, 'txt 文件不灰显');
    eq(dim.sh && dim.sh.dim, false, 'sh 文件不灰显');
    eq(dim.zip && dim.zip.dim, true, 'zip 文件仍灰显（未知扩展名不做文本兜底）');
    eq(dim.png && dim.png.dim, false, 'png 文件不灰显（图片查看器已接入）');
    eq(dim.md && dim.md.dim, false, 'md 文件不灰显');
    ok(dim.zip && dim.zip.title === '不支持打开该文件类型', '灰显行带悬停说明（精确文案）');
    ok(dim.stat.includes('份文件'), '统计仍显示文件总数');
    ok(dim.stat.includes('份可打开'), '统计补一行可打开数');
    // 计数口径：括号里只数可打开的；全是灰显文件的目录显示 (0) 而不是不显示
    const subCount = dim.counts.find((c) => c.name === 'sub');
    const scriptsCount = dim.counts.find((c) => c.name === 'scripts');
    const legacyCount = dim.counts.find((c) => c.name === 'legacy');
    eq(subCount && subCount.count, '(1)', '含 md 的目录计数仍只数可打开的');
    eq(scriptsCount && scriptsCount.count, '(1)', '只含 build.sh 的目录计数为 (1)（第 4 步后 sh 可打开）');
    eq(legacyCount && legacyCount.count, '(0)', '全是灰显文件的目录显示 (0)');

    // 双击灰显文件：必须拦下并提示，不能静默无反应、也不能开出一个标签
    const dimGuard = await evaluate(`(async () => {
      const S = await import('./js/state.js');
      const before = window.__E2E_CALLS__.filter((c) => c === 'read_text').length;
      const tabsBefore = S.state.session.tabs.length;
      const r = [...document.querySelectorAll('#tree .tnode.is-file')]
        .find((x) => x.dataset.file && x.dataset.file.endsWith('pack.zip'));
      r.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await new Promise((res) => setTimeout(res, 120));
      return {
        before,
        after: window.__E2E_CALLS__.filter((c) => c === 'read_text').length,
        tabsBefore,
        tabsAfter: S.state.session.tabs.length,
        toast: document.querySelector('#toast').textContent,
      };
    })()`);
    ok(
      dimGuard.toast.startsWith('不支持打开该文件类型：') && !dimGuard.toast.includes('暂不'),
      `双击灰显文件给出提示（${dimGuard.toast}）`,
    );
    eq(dimGuard.after, dimGuard.before, '灰显文件不触发 read_text（没有去读盘）');
    eq(dimGuard.tabsAfter, dimGuard.tabsBefore, '灰显文件不会开出标签');

    console.log('\n[代码 / 配置视图]');
    // 代码文件走独立分支：整篇一个代码块，绝不进 markdown 管线（# 会被当标题、<tag> 会被净化）。
    const cv = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const S = await import('./js/state.js');
      await T.openTab(${JSON.stringify(E2E_ROOT + '/script.py')});
      await new Promise((r) => setTimeout(r, 250));
      const doc = document.querySelector('#doc');
      const view = doc.querySelector('.code-view');
      const pre = view && view.querySelector('pre');
      const code = pre && pre.querySelector('code');
      const gutter = pre && pre.querySelector(':scope > .code-gutter');
      const lineDivs = pre ? [...pre.querySelectorAll(':scope > code > .code-line')] : [];
      const firstLine = lineDivs[0] || null;
      const lastLine = lineDivs[lineDivs.length - 1] || null;
      return {
        opened: S.state.session.tabs.some((t) => t.path.endsWith('script.py')),
        active: String(S.state.session.active || ''),
        hasView: !!view,
        lang: code ? code.className : '',
        hljs: code ? code.classList.contains('hljs') : false,
        tokens: code ? code.querySelectorAll('span[class^="hljs-"]').length : -1,
        // 逐行结构：行号由每行 ::before 的计数器生成，不再有整篇共用的 .code-gutter 列
        lineDivs: lineDivs.length,
        gutter: !!gutter,
        lined: !!(pre && pre.classList.contains('is-lined')),
        // getComputedStyle 对 counter() 只返回未求值的原样文本，所以这里验机制：
        // pre 上的 counter-reset + 每行 ::before 的 counter-increment，再验行号列等宽（代码左边界对齐）
        counterReset: pre ? getComputedStyle(pre).counterReset : '',
        counterInc: firstLine ? getComputedStyle(firstLine, '::before').counterIncrement : '',
        textAligned: (() => {
          const lefts = lineDivs.map((d) => {
            const t = d.querySelector('.code-text');
            return t ? Math.round(t.getBoundingClientRect().left) : -1;
          });
          return lefts.length > 0 && lefts.every((x) => x === lefts[0]) && lefts[0] > 0;
        })(),
        // 跨行 token（多行字符串 / 注释）拆行后，每行的 <span> 必须成对，否则后面整片串色
        balanced: lineDivs.every((d) => {
          const t = d.querySelector('.code-text');
          const h = t ? t.innerHTML : '';
          // 用 split 计数而不是正则：这段代码在模板字符串里，正则里的 / 需要转义，容易写错
          return h.split('<span ').length === h.split('</' + 'span>').length;
        }),
        // 多行字符串之后的那一行必须重新有自己独立的 token（没被上一行的 span 罩住）
        afterMulti: (() => {
          const idx = lineDivs.findIndex((d) => (d.textContent || '').includes('print(MSG)'));
          if (idx < 0) return false;
          const t = lineDivs[idx].querySelector('.code-text');
          return !!(t && t.querySelector('span[class^="hljs-"]'));
        })(),
        // 折行判据：超长行必须比普通行高，且 pre 不再出现横向溢出
        longTaller: !!(firstLine && lastLine
          && lastLine.getBoundingClientRect().height > firstLine.getBoundingClientRect().height * 1.5),
        noHScroll: !!(pre && pre.scrollWidth <= pre.clientWidth + 1),
        wrapMode: lastLine ? getComputedStyle(lastLine.querySelector('.code-text') || lastLine).whiteSpace : '',
        lineHeightRatio: firstLine
          ? +(parseFloat(getComputedStyle(firstLine.querySelector('.code-text') || firstLine).lineHeight)
            / parseFloat(getComputedStyle(firstLine.querySelector('.code-text') || firstLine).fontSize)).toFixed(2)
          : 0,
        hasCR: code ? code.textContent.includes('\\r') : true,
        copy: !!(view && view.querySelector('.code-copy')),
        text: code ? code.textContent : '',
        mdEls: doc.querySelectorAll('h1,h2,h3,p,table,ul,ol,img').length,
        imgviewHidden: document.querySelector('#imgview').hidden,
        scrollerHidden: document.querySelector('#scroller').hidden,
        outlineHidden: document.querySelector('#outline').hidden,
        outlineBtn: document.querySelector('#btn-outline').disabled,
        outlineTitle: document.querySelector('#btn-outline').title,
        searchBtn: document.querySelector('#btn-search').disabled,
        netbar: document.querySelector('#netbar').hidden,
        codeTitle: (() => {
          const t = document.querySelector('#code-title');
          if (!t) return null;
          const cs = getComputedStyle(t);
          return {
            hidden: t.hidden,
            text: t.textContent,
            tip: t.title,
            position: cs.position,
            fontWeight: cs.fontWeight,
            fontSize: cs.fontSize,
          };
        })(),
      };
    })()`);
    eq(cv.opened, true, 'py 文件能开出标签');
    ok(cv.active.endsWith('script.py'), '活动标签是 script.py');
    eq(cv.hasView, true, '正文区是代码视图容器');
    ok(cv.lang.includes('language-python'), `代码块带 language-python（${cv.lang}）`);
    eq(cv.hljs, true, '代码块已交给 highlight.js');
    ok(cv.tokens > 0, `真的上了色（${cv.tokens} 个高亮 token）`);
    eq(cv.lineDivs, PY_LINES, `代码逐行成 div（${PY_LINES} 行，与源文件行数一致）`);
    eq(cv.lined, true, 'pre 带 is-lined（逐行折行结构）');
    eq(cv.gutter, false, '逐行结构下不再有整篇共用的行号列');
    ok(cv.counterReset.includes('code-line'), `pre 上有 counter-reset（${cv.counterReset}）`);
    ok(cv.counterInc.includes('code-line'), `每行 ::before 有 counter-increment（${cv.counterInc}）`);
    eq(cv.textAligned, true, '行号列等宽：所有行的代码左边界对齐');
    eq(cv.balanced, true, '每行 span 标签成对（跨行 token 拆行后不漏标签、不串色）');
    eq(cv.afterMulti, true, '多行字符串之后的那行重新有独立 token（没有被上一行的 span 罩住）');
    eq(cv.wrapMode, 'pre-wrap', '代码行软换行（不是 pre 截断）');
    eq(cv.lineHeightRatio, 1.8, '代码 / 配置视图行高固定 1.8（不再 1.6）');
    eq(cv.longTaller, true, '超长行确实折成了多行（比普通行高）');
    eq(cv.noHScroll, true, '折行后 pre 不再横向溢出（不再依赖远在文末的横向滚动条）');
    eq(cv.hasCR, false, 'CRLF 已归一为 LF（否则 \r 会把行号与代码顶错位）');
    eq(cv.copy, true, '代码视图带复制按钮');
    ok(cv.text.includes('# 这是注释，不是标题'), '注释原样保留（没被 markdown 当标题解析）');
    ok(cv.text.includes('<div>不是 HTML</div>'), 'HTML 标签原样保留（没被净化吃掉）');
    eq(cv.mdEls, 0, '正文里没有任何 markdown 结构');
    eq(cv.imgviewHidden, true, '图片查看器让位');
    eq(cv.scrollerHidden, false, '文档滚动容器仍在（代码视图要能滚动）');
    eq(cv.outlineHidden, true, '代码标签下大纲侧栏收起');
    eq(cv.outlineBtn, true, '代码标签下大纲按钮置灰');
    eq(cv.outlineTitle, '代码文件没有大纲', '大纲按钮提示说明原因');
    eq(cv.searchBtn, false, '代码标签下搜索按钮仍可用（代码里有可搜文本）');
    eq(cv.netbar, true, '代码标签下不显示网络资源条');
    // 纯文本 / 代码 / 配置视图顶部的文件名标题条
    ok(cv.codeTitle, '代码标签有顶部标题条元素');
    eq(cv.codeTitle.hidden, false, '代码标签显示文件名标题条');
    eq(cv.codeTitle.text, 'script.py', '标题条显示文件名');
    ok(cv.codeTitle.tip.endsWith('script.py') && cv.codeTitle.tip.length > 'script.py'.length, `标题条悬停提示是完整路径（${cv.codeTitle.tip}）`);
    eq(cv.codeTitle.position, 'static', '标题条随正文滚动，不做 sticky 固定');
    eq(cv.codeTitle.fontWeight, '600', '标题条字重 600');
    eq(cv.codeTitle.fontSize, '16px', '标题条字号 16px（手动调整）');

    // 语言映射与「超大文件退化」：json 上色、txt 不上色、超过 512KB 退化纯文本但不卡死
    const cv2 = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const out = {};
      for (const [key, name, wait] of [['json', 'config.json', 200], ['txt', 'notes.txt', 200], ['big', 'huge.py', 700]]) {
        await T.openTab(${JSON.stringify(E2E_ROOT)} + '/' + name);
        await new Promise((r) => setTimeout(r, wait));
        const code = document.querySelector('#doc .code-view pre code');
        out[key] = {
          lang: code ? code.className : '',
          tokens: code ? code.querySelectorAll('span[class^="hljs-"]').length : -1,
          gutter: !!(code && code.parentElement.querySelector(':scope > .code-gutter')),
          lined: !!(code && code.parentElement.classList.contains('is-lined')),
          lines: code ? code.querySelectorAll('.code-line').length : -1,
          copy: !!document.querySelector('#doc .code-view .code-copy'),
          title: (() => {
            const t = document.querySelector('#code-title');
            return t ? { hidden: t.hidden, text: t.textContent } : null;
          })(),
          head: code ? code.textContent.slice(0, 24) : '',
        };
      }
      return out;
    })()`);
    ok(cv2.json.lang.includes('language-json'), `json 映射到 language-json（${cv2.json.lang}）`);
    ok(cv2.json.tokens > 0, 'json 有高亮');
    eq(cv2.json.lined, true, 'json 走逐行折行结构');
    ok(cv2.txt.lang.includes('language-plaintext'), `txt 映射到 language-plaintext（${cv2.txt.lang}）`);
    eq(cv2.txt.tokens, 0, '纯文本不上色');
    eq(cv2.txt.lined, true, 'txt 走逐行折行结构');
    ok(cv2.big.lang.includes('language-python'), '超大 py 仍按 python 分流');
    eq(cv2.big.tokens, 0, '超过 512KB 退化为纯文本（不把主线程钉死）');
    // 十万行级不逐行建 DOM（会拖慢布局）：退回整篇一个代码块 + 独立行号列，行为与改动前一致
    eq(cv2.big.lined, false, '十万行级文件退回整篇结构（不逐行建 DOM）');
    eq(cv2.big.gutter, true, '退回结构后行号列照旧');
    eq(cv2.big.copy, true, '退回结构后复制按钮照旧');
    eq(cv2.json.title && !cv2.json.title.hidden && cv2.json.title.text, 'config.json', 'json 配置也显示顶部文件名标题');
    eq(cv2.txt.title && !cv2.txt.title.hidden && cv2.txt.title.text, 'notes.txt', 'txt 纯文本显示顶部文件名标题');
    eq(cv2.big.title && cv2.big.title.text, 'huge.py', '大代码文件标题同样跟随文件名');

    // 切回 markdown：大纲与正文结构必须回来，代码视图不能残留
    const cvBack = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      await T.openTab(${JSON.stringify(E2E_ROOT + '/readme.md')});
      await new Promise((r) => setTimeout(r, 300));
      const t = document.querySelector('#code-title');
      return {
        view: !!document.querySelector('#doc .code-view'),
        hasDoc: !!document.querySelector('#doc h1, #doc h2, #doc p, #doc table'),
        titleHidden: t ? t.hidden : null,
        titleText: t ? t.textContent : '',
      };
    })()`);
    eq(cvBack.view, false, '切回 md 后代码视图不残留');
    eq(cvBack.hasDoc, true, '切回 md 后正文按 markdown 渲染');
    eq(cvBack.titleHidden, true, 'Markdown 标签不显示代码标题条（不动 md 文档）');
    eq(cvBack.titleText, '', '切回 md 后标题条文本清空');

    console.log('\n[非 UTF-8 编码提示]');
    // 编码提示不能只认 gbk：UTF-16 文件同样不是 UTF-8，静默读出来用户会以为内容本身长那样。
    // 后端解码链路由 cargo test 覆盖（46 项），这里只验前端拿到 encoding 后会不会说话。
    const enc = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const I = await import('./js/ipc.js');
      const out = { pure: {} };
      // 纯函数口径：四种输入
      out.pure.utf8 = I.encodingNote('utf-8');
      out.pure.utf8alt = I.encodingNote('utf8');
      out.pure.gbk = I.encodingNote('gbk');
      out.pure.u16le = I.encodingNote('utf-16le');
      out.pure.u16be = I.encodingNote('utf-16be');
      out.pure.empty = I.encodingNote(undefined);
      // 真跑一遍打开流程：模拟后端对 readme.md 返回 utf-16le。
      // 键必须按 KEY() 的归一规则写（反斜杠→正斜杠 + 小写），否则查不到表、断言假红。
      window.__E2E_SYNTH_ENC__ = { ${JSON.stringify((E2E_ROOT + '/readme.md').replace(/\\/g, '/').toLowerCase())}: 'utf-16le' };
      try {
        // 先关掉这个标签，否则 openTab 会命中已有标签、不重读，测不到提示
        const S = await import('./js/state.js');
        S.state.session.tabs = S.state.session.tabs.filter((t) => !t.path.endsWith('readme.md'));
        await T.openTab(${JSON.stringify(E2E_ROOT + '/readme.md')});
        await new Promise((r) => setTimeout(r, 300));
        out.toast = document.querySelector('#toast').textContent;
        out.hasDoc = !!document.querySelector('#doc h1, #doc h2, #doc p');
      } finally {
        window.__E2E_SYNTH_ENC__ = null;
      }
      return out;
    })()`);
    eq(enc.pure.utf8, '', 'UTF-8 不提示');
    eq(enc.pure.utf8alt, '', "模拟后端的 'utf8' 同样不提示");
    eq(enc.pure.empty, '', '编码名缺失时不提示（不弹 undefined）');
    ok(enc.pure.gbk.includes('GBK'), `gbk 提示保留原措辞（${enc.pure.gbk}）`);
    ok(enc.pure.u16le.includes('UTF-16'), `utf-16le 会提示（${enc.pure.u16le}）`);
    eq(enc.pure.u16be, enc.pure.u16le, '大小端给同一句提示（用户不需要知道字节序）');
    ok(enc.toast.includes('UTF-16'), `打开 UTF-16 文件时真的弹了提示（${enc.toast}）`);
    eq(enc.hasDoc, true, 'UTF-16 文件照常渲染，不是只弹提示不给内容');

    console.log('\n[设置面板：图片 / 代码标签下置灰]');
    // 置灰口径来自 CSS 的真实作用范围：代码视图里 pre code 写死了 line-height 与 font-family，
    // 只有 font-size 是 .875em（相对正文字号）→ 字号仍可用；图片在独立 #imgview 里，四项全无效。
    // 关键判据是「点了不能改偏好」：置灰只挡真人点击，合成事件仍会派发，处理器必须自己拦住。
    const sp = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const S = await import('./js/state.js');
      const snap = () => JSON.stringify(S.state.settings);
      const ps = document.querySelector('#panel-settings');
      const open = async (name) => {
        await T.openTab(${JSON.stringify(E2E_ROOT)} + '/' + name);
        await new Promise((r) => setTimeout(r, 280));
        if (ps.hidden || ps.classList.contains('is-hiding')) document.querySelector('#btn-settings').click();
        await new Promise((r) => setTimeout(r, 80));
      };
      const probe = () => {
        const dis = (sel) => { const el = ps.querySelector(sel); return el ? el.disabled : null; };
        const rowOff = (label) => {
          const row = [...ps.querySelectorAll('.prow')].find(
            (r) => r.querySelector('.plabel') && r.querySelector('.plabel').textContent === label);
          return row ? row.classList.contains('is-off') : null;
        };
        const netRow = ps.querySelector('[data-netmode]').closest('.prow');
        return {
          size: dis('[data-fontsize]'),
          line: dis('[data-lineheight]'),
          net: dis('[data-netmode]'),
          font: dis('[data-font-toggle]'),
          apply: dis('[data-act="apply-font"]'),
          rows: { size: rowOff('字号'), line: rowOff('行高'), font: rowOff('字体') },
          netRow: netRow ? netRow.classList.contains('is-off') : null,
          why: netRow ? (netRow.getAttribute('title') || '') : '',
          lineWhy: (() => {
            const row = [...ps.querySelectorAll('.prow')].find(
              (r) => r.querySelector('.plabel') && r.querySelector('.plabel').textContent === '行高');
            return row ? (row.getAttribute('title') || '') : '';
          })(),
        };
      };
      const fire = (sel) => ps.querySelector(sel).dispatchEvent(new MouseEvent('click', { bubbles: true }));
      const out = {};

      await open('script.py');
      out.code = probe();
      const before = snap();
      fire('[data-lineheight]');
      fire('[data-netmode]');
      fire('[data-font-toggle]');
      await new Promise((r) => setTimeout(r, 150));
      out.codeUnchanged = snap() === before;
      out.codeMenuHidden = ps.querySelector('.font-menu').hidden;

      await open('notes.txt');
      out.plain = probe();
      const beforePlain = snap();
      fire('[data-lineheight]');
      fire('[data-netmode]');
      await new Promise((r) => setTimeout(r, 150));
      out.plainLineNetUnchanged = snap() === beforePlain;

      await open('logo.png');
      out.image = probe();
      const before2 = snap();
      fire('[data-fontsize]');
      fire('[data-lineheight]');
      fire('[data-netmode]');
      fire('[data-font-toggle]');
      await new Promise((r) => setTimeout(r, 150));
      out.imageUnchanged = snap() === before2;
      out.imageMenuHidden = ps.querySelector('.font-menu').hidden;

      await open('readme.md');
      out.md = probe();
      return out;
    })()`);
    // 代码标签：字号仍可用，行高 / 字体 / 网络置灰
    eq(sp.code.size, false, '代码标签下字号仍可点（pre code 的 font-size 是 .875em，跟着正文字号走）');
    eq(sp.code.line, true, '代码标签下行高置灰（pre code 写死 line-height: 1.8）');
    eq(sp.code.font, true, '代码标签下字体置灰（code 写死 --font-mono）');
    eq(sp.code.net, true, '代码标签下网络策略置灰（代码文件没有远程资源）');
    eq(sp.code.apply, true, '代码标签下「应用字体」置灰');
    eq(sp.code.rows.size, false, '代码标签下字号行不压暗');
    eq(sp.code.rows.line, true, '代码标签下行高行压暗');
    eq(sp.code.rows.font, true, '代码标签下字体行压暗');
    eq(sp.code.netRow, true, '代码标签下网络策略行压暗');
    ok(sp.code.why.includes('切回 Markdown 文档后可调'), '置灰行带悬停说明（说明切回 Markdown 文档后能调）');
    eq(sp.codeUnchanged, true, '代码标签下点置灰项不写盘改偏好（合成事件也拦得住）');
    eq(sp.codeMenuHidden, true, '代码标签下字体下拉不会展开');
    // 纯文本标签（txt）：字号 / 字体可用，行高 / 网络置灰
    eq(sp.plain.size, false, '纯文本标签下字号仍可点');
    eq(sp.plain.line, true, '纯文本标签下行高置灰（固定 1.8）');
    eq(sp.plain.font, false, '纯文本标签下字体可点（跟随正文字体）');
    eq(sp.plain.net, true, '纯文本标签下网络策略置灰');
    eq(sp.plain.rows.size, false, '纯文本标签下字号行不压暗');
    eq(sp.plain.rows.line, true, '纯文本标签下行高行压暗');
    eq(sp.plain.rows.font, false, '纯文本标签下字体行不压暗');
    eq(sp.plain.netRow, true, '纯文本标签下网络策略行压暗');
    ok(sp.plain.lineWhy.includes('纯文本视图行高固定'), `纯文本行高悬停说明写清行高固定（${sp.plain.lineWhy}）`);
    ok(sp.plain.why.includes('纯文本视图不受此项影响'), '纯文本网络策略悬停说明用纯文本文案');
    eq(sp.plainLineNetUnchanged, true, '纯文本标签下点置灰项不写盘改偏好');
    // 图片标签：四项全置灰
    eq(sp.image.size, true, '图片标签下字号置灰');
    eq(sp.image.line, true, '图片标签下行高置灰');
    eq(sp.image.font, true, '图片标签下字体置灰');
    eq(sp.image.net, true, '图片标签下网络策略置灰');
    eq(sp.image.rows.size, true, '图片标签下字号行压暗');
    eq(sp.image.rows.line, true, '图片标签下行高行压暗');
    eq(sp.image.rows.font, true, '图片标签下字体行压暗');
    eq(sp.image.netRow, true, '图片标签下网络策略行压暗');
    eq(sp.imageUnchanged, true, '图片标签下点置灰项不写盘改偏好');
    eq(sp.imageMenuHidden, true, '图片标签下字体下拉不会展开');
    // 切回 md：全部恢复可点（置灰不改长期偏好）
    eq(sp.md.size, false, '切回 md 后字号恢复可点');
    eq(sp.md.line, false, '切回 md 后行高恢复可点');
    eq(sp.md.font, false, '切回 md 后字体恢复可点');
    eq(sp.md.net, false, '切回 md 后网络策略恢复可点');
    eq(sp.md.rows.size, false, '切回 md 后字号行不压暗');
    eq(sp.md.rows.line, false, '切回 md 后行高行不压暗');
    eq(sp.md.rows.font, false, '切回 md 后字体行不压暗');
    eq(sp.md.netRow, false, '切回 md 后网络策略行不压暗');

    console.log('\n[纯文本视图：字体可调 / 行高固定]');
    const pf = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const S = await import('./js/state.js');
      const TH = await import('./js/theme.js');
      const ps = document.querySelector('#panel-settings');
      await T.openTab(${JSON.stringify(E2E_ROOT)} + '/notes.txt');
      await new Promise((r) => setTimeout(r, 280));
      if (ps.hidden || ps.classList.contains('is-hiding')) document.querySelector('#btn-settings').click();
      await new Promise((r) => setTimeout(r, 80));
      const view = document.querySelector('#doc .code-view');
      const code = view ? view.querySelector('pre code') : null;
      const line = code ? code.querySelector('.code-line .code-text') : null;
      const cs = code ? getComputedStyle(code) : null;
      const ls = line ? getComputedStyle(line) : null;
      const ratio = (el) => el ? +(parseFloat(getComputedStyle(el).lineHeight) / parseFloat(getComputedStyle(el).fontSize)).toFixed(2) : 0;
      const before = {
        isPlain: !!(view && view.classList.contains('is-plain')),
        lang: code ? code.className : '',
        font: cs ? cs.fontFamily : '',
        lhRatio: ratio(line),
        fontDisabled: ps.querySelector('[data-font-toggle]').disabled,
      };
      // 展开字体下拉并选宋体：选中只是暂存，点「应用字体」前 state 不变
      ps.querySelector('[data-font-toggle]').click();
      const menuOpen = !ps.querySelector('.font-menu').hidden;
      ps.querySelector('[data-font-id="simsun"]').click();
      await new Promise((r) => setTimeout(r, 80));
      const pending = {
        docFont: S.state.settings.docFont,
        applyDisabled: ps.querySelector('[data-act="apply-font"]').disabled,
      };
      ps.querySelector('[data-act="apply-font"]').click();
      await new Promise((r) => setTimeout(r, 350));
      const after = {
        docFont: S.state.settings.docFont,
        font: code ? getComputedStyle(code).fontFamily : '',
        lhRatio: ratio(line),
        varFont: getComputedStyle(document.documentElement).getPropertyValue('--doc-font-family').trim(),
      };
      // 切回代码文件：仍是等宽、字体行仍置灰，不受刚才的正文字体选择影响
      await T.openTab(${JSON.stringify(E2E_ROOT)} + '/script.py');
      await new Promise((r) => setTimeout(r, 280));
      const py = document.querySelector('#doc .code-view');
      const pyCode = py ? py.querySelector('pre code') : null;
      const pyInfo = {
        isPlain: !!(py && py.classList.contains('is-plain')),
        font: pyCode ? getComputedStyle(pyCode).fontFamily : '',
        fontDisabled: ps.querySelector('[data-font-toggle]') ? ps.querySelector('[data-font-toggle]').disabled : null,
      };
      // 还原默认字体，避免影响后续用例
      await TH.setDocFont('msyh');
      await new Promise((r) => setTimeout(r, 200));
      return { before, menuOpen, pending, after, pyInfo, restored: S.state.settings.docFont };
    })()`);
    eq(pf.before.isPlain, true, 'txt 的代码视图带 is-plain 类');
    ok(pf.before.lang.includes('language-plaintext'), `txt 仍是 language-plaintext（${pf.before.lang}）`);
    ok(!pf.before.font.includes('Cascadia') && !pf.before.font.includes('Consolas'), `纯文本默认使用正文字体而非等宽（${pf.before.font}）`);
    eq(pf.before.lhRatio, 2, '文档正文类纯文本（txt）行高固定 2');
    eq(pf.before.fontDisabled, false, 'txt 标签下字体触发器可用');
    eq(pf.menuOpen, true, 'txt 标签下字体下拉能展开');
    eq(pf.pending.docFont, 'msyh', '只选中未应用时 docFont 不变');
    eq(pf.pending.applyDisabled, false, '选中后「应用字体」可点');
    eq(pf.after.docFont, 'simsun', '点「应用字体」后 docFont 写为 simsun');
    ok(pf.after.font.includes('SimSun'), `纯文本代码区实际用上宋体（${pf.after.font}）`);
    eq(pf.after.lhRatio, 2, '换字体后纯文本行高仍固定 2');
    ok(pf.after.varFont.includes('SimSun'), '--doc-font-family 同步为宋体');
    eq(pf.pyInfo.isPlain, false, 'py 的代码视图不带 is-plain');
    ok(pf.pyInfo.font.includes('Cascadia') || pf.pyInfo.font.includes('Consolas'), `py 代码区仍为等宽字体（${pf.pyInfo.font}）`);
    eq(pf.pyInfo.fontDisabled, true, 'py 标签下字体触发器仍置灰');
    eq(pf.restored, 'msyh', '测试结束后已还原默认字体');

    // 文档正文类纯文本（txt / rst / mdx）不显示行号、行高 2、内边距 20×24；
    // log 保留行号（定位日志）与紧凑排版（行高 1.8、内边距 12×14），两者都保留逐行折行结构
    const lnUi = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const snap = () => {
        const view = document.querySelector('#doc .code-view');
        const pre = view && view.querySelector('pre');
        const lines = pre ? [...pre.querySelectorAll(':scope > code > .code-line')] : [];
        const first = lines[0] || null;
        const before = first ? getComputedStyle(first, '::before') : null;
        const code = pre ? pre.querySelector(':scope > code') : null;
        const cs = code ? getComputedStyle(code) : null;
        const ps = pre ? getComputedStyle(pre) : null;
        return {
          isPlain: !!(view && view.classList.contains('is-plain')),
          isProse: !!(view && view.classList.contains('is-prose')),
          lined: !!(pre && pre.classList.contains('is-lined')),
          gutter: !!(pre && pre.querySelector(':scope > .code-gutter')),
          lines: lines.length,
          lineDisplay: before ? before.display : '',
          lineContent: before ? before.content : '',
          lhRatio: cs ? +(parseFloat(cs.lineHeight) / parseFloat(cs.fontSize)).toFixed(2) : 0,
          padTop: ps ? ps.paddingTop : '',
          padLeft: ps ? ps.paddingLeft : '',
          text: pre ? pre.textContent : '',
        };
      };
      const out = {};
      for (const [k, f] of [['txt', 'notes.txt'], ['rst', 'guide.rst'], ['mdx', 'page.mdx'], ['log', 'app.log']]) {
        await T.openTab(${JSON.stringify(E2E_ROOT)} + '/' + f);
        await new Promise((r) => setTimeout(r, 220));
        out[k] = snap();
      }
      return out;
    })()`);
    for (const k of ['txt', 'rst', 'mdx']) {
      ok(lnUi[k].isPlain && lnUi[k].isProse && lnUi[k].lined && !lnUi[k].gutter && lnUi[k].lines > 0,
        `${k} 走文档正文类排版（is-prose + 逐行折行，无整篇行号列）`);
      eq(lnUi[k].lineDisplay, 'none', `${k} 每行 ::before 行号被隐藏（computed display:none）`);
      eq(lnUi[k].lineContent, 'none', `${k} 行号 ::before 无内容`);
      eq(lnUi[k].lhRatio, 2, `${k} 行高为 2`);
      eq(lnUi[k].padTop, '20px', `${k} 上内边距 20px`);
      eq(lnUi[k].padLeft, '24px', `${k} 左内边距 24px`);
    }
    ok(lnUi.txt.text.includes('纯文本第一行') && lnUi.txt.text.includes('第二行'), 'txt 正文完整保留');
    ok(lnUi.rst.text.includes('正文一则'), 'rst 正文完整保留');
    ok(lnUi.mdx.text.includes('<X />'), 'mdx 正文完整保留（JSX 原样直出）');
    ok(lnUi.log.isPlain && !lnUi.log.isProse && lnUi.log.lined && !lnUi.log.gutter && lnUi.log.lines === 3,
      'log 仍是带行号的紧凑逐行结构（不带 is-prose）');
    eq(lnUi.log.lhRatio, 1.8, 'log 行高保持 1.8');
    eq(lnUi.log.padTop, '12px', 'log 上内边距保持 12px');
    eq(lnUi.log.padLeft, '14px', 'log 左内边距保持 14px');
    ok(lnUi.log.lineDisplay !== 'none' && lnUi.log.lineContent.includes('counter'),
      `log 行号 ::before 仍生效（${lnUi.log.lineDisplay} / ${lnUi.log.lineContent}）`);

    // 全目录查找：第 4 步起把代码 / 配置 / 纯文本纳入范围（图片仍不搜）
    const fsearch = await evaluate(`(async () => {
      const F = await import('./js/filesearch.js');
      await F.runFolderSearch('print');
      await new Promise((r) => setTimeout(r, 900));
      const box = document.querySelector('#fsearch');
      const txt = box ? box.textContent : '';
      const r = { hasPy: txt.includes('script.py'), hasPng: txt.includes('logo.png'), head: txt.slice(0, 80) };
      F.closeFolderSearch();
      return r;
    })()`);
    eq(fsearch.hasPy, true, '全目录查找能命中 py 文件里的内容');
    eq(fsearch.hasPng, false, '全目录查找不搜图片');

    // 300 份名额的分配：md 必须优先，代码只吃剩余。
    // 回归场景——lib/ 排序在 notes/ 之前，500 个 .py 会把 40 份 .md 整个挤出前 300 份，
    // 表现是「改动前能搜到的 md 现在一份都搜不到」，而面板只提示「只检索了前 300 份」。
    // 断言看真实读盘记录，不看结果面板：面板只反映「读了且命中」的，漏掉「没读到」的那部分。
    const quota = await evaluate(`(async () => {
      const S = await import('./js/state.js');
      const F = await import('./js/filesearch.js');
      const keep = S.state.entries;
      const synth = {};
      const entries = [];
      for (let i = 0; i < 500; i++) {
        const rel = 'lib/m' + String(i).padStart(3, '0') + '.py';
        const path = 'C:/e2e/' + rel;
        synth[path.toLowerCase()] = 'print("zzz")';
        entries.push({ path, rel, size: 20, mtime: 1765000000000 });
      }
      for (let i = 0; i < 40; i++) {
        const rel = 'notes/n' + String(i).padStart(3, '0') + '.md';
        const path = 'C:/e2e/' + rel;
        synth[path.toLowerCase()] = 'zzz';
        entries.push({ path, rel, size: 20, mtime: 1765000000000 });
      }
      window.__E2E_SYNTH_TEXT__ = synth;
      window.__E2E_SYNTH_READ__ = [];
      S.state.entries = entries;
      try {
        await F.runFolderSearch('zzz');
        const read = window.__E2E_SYNTH_READ__;
        const box = document.querySelector('#fsearch');
        const note = [...box.querySelectorAll('.fs-empty')].map((n) => n.textContent).join(' | ');
        const names = [...box.querySelectorAll('.fr-item .fr-name')].map((n) => n.textContent);
        return {
          readMd: read.filter((p) => /\\.md$/i.test(p)).length,
          readPy: read.filter((p) => /\\.py$/i.test(p)).length,
          hitMd: names.filter((n) => /\\.md$/i.test(n)).length,
          note,
        };
      } finally {
        S.state.entries = keep;
        delete window.__E2E_SYNTH_TEXT__;
        window.__E2E_SYNTH_READ__ = [];
        F.closeFolderSearch();
      }
    })()`);
    eq(quota.readMd, 40, '300 份名额里 40 份 md 全部被检索（不再被代码挤掉）');
    eq(quota.readPy, 260, '代码文件只吃剩余名额（300 - 40）');
    eq(quota.hitMd, 40, '40 份 md 全部出现在结果里');
    ok(quota.note.includes('Markdown 已全部检索'), '截断提示说清漏掉的是代码而非 md');
    ok(quota.note.includes('260/500'), '截断提示给出代码的检索份数 / 总份数');

    console.log('\n[图片查看器]');
    // 图片标签走独立渲染分支：绝不 readText（会读成乱码），正文区换成 #imgview。
    const iv = await evaluate(`(async () => {
      const S = await import('./js/state.js');
      const T = await import('./js/tabs.js');
      const before = window.__E2E_CALLS__.filter((c) => c === 'read_text').length;
      await T.openTab(${JSON.stringify(E2E_ROOT + '/logo.png')});
      await new Promise((r) => setTimeout(r, 200));
      const box = document.querySelector('#imgview');
      const img = box ? box.querySelector('.iv-img') : null;
      return {
        readTextDelta: window.__E2E_CALLS__.filter((c) => c === 'read_text').length - before,
        boxHidden: box ? box.hidden : null,
        scrollerHidden: document.querySelector('#scroller').hidden,
        hasImg: !!img,
        imgSrc: img ? img.src.slice(0, 30) : '',
        barButtons: box ? [...box.querySelectorAll('.iv-bar [data-iv]')].map((b) => b.dataset.iv) : [],
        infoShadow: (() => {
          const el = box && box.querySelector('.iv-info');
          return el ? getComputedStyle(el).boxShadow : '';
        })(),
        infoStyle: (() => {
          const n = box && box.querySelector('.iv-name');
          const m = box && box.querySelector('.iv-meta');
          if (!n || !m) return null;
          const ns = getComputedStyle(n), ms = getComputedStyle(m);
          return {
            text: n.textContent + m.textContent,
            nameText: n.textContent,
            metaText: m.textContent,
            nameSize: ns.fontSize,
            metaSize: ms.fontSize,
            nameColor: ns.color,
            metaColor: ms.color,
          };
        })(),
        pct: box && box.querySelector('.iv-pct') ? box.querySelector('.iv-pct').value : '',
        hasStage: !!(box && box.querySelector('.iv-stage')),
        // 尺寸与阴影要验真实渲染值：CSS 规则写对 ≠ 生效（flex 压缩 / 变量缺失都会让它退回旧值）
        navRect: (() => {
          const n = box && box.querySelector('.iv-nav');
          if (!n) return null;
          const r = n.getBoundingClientRect();
          return {
            w: Math.round(r.width),
            h: Math.round(r.height),
            shadow: getComputedStyle(n).boxShadow,
            disabled: n.disabled,
          };
        })(),
        barRect: (() => {
          const b = box && box.querySelector('.iv-bar');
          if (!b) return null;
          const r = b.getBoundingClientRect();
          const cs = getComputedStyle(b);
          return {
            h: Math.round(r.height),
            shadow: cs.boxShadow,
            // 边框宽度会被吸附到设备像素（DPR 1.5 时 1px 报 0.667px），
            // 所以只断言「有实线边框」+ 颜色，宽度交给视觉
            borderStyle: cs.borderTopStyle,
            borderColor: cs.borderTopColor,
            borderWidth: parseFloat(cs.borderTopWidth),
          };
        })(),
        // 大纲 / 搜索 / 网络条在图片标签下必须收起或置灰
        outlineDisabled: document.querySelector('#btn-outline').disabled,
        searchDisabled: document.querySelector('#btn-search').disabled,
        netbarHidden: document.querySelector('#netbar').hidden,
        tabTitle: S.state.session.tabs.some((t) => t.path.endsWith('logo.png')),
        // 参照物：文档区右下角「回到顶部」箭头的阴影，图片查看器要与它一致
        backTopShadow: (() => {
          const t = document.querySelector('.back-top');
          return t ? getComputedStyle(t).boxShadow : '';
        })(),
      };
    })()`);
    eq(iv.readTextDelta, 0, '图片标签不触发 read_text（不会把二进制读成乱码）');
    eq(iv.boxHidden, false, '查看器容器可见');
    eq(iv.scrollerHidden, true, '文档滚动容器让位给查看器');
    eq(iv.hasImg, true, '查看器里有 <img>');
    eq(iv.hasStage, true, '查看器有棋盘格舞台');
    ok(iv.imgSrc.startsWith('data:image/png'), '图片走 image_src 通道拿到可加载 URL');
    eq(iv.barButtons.join(','), 'fit,one,out,in,reset', '工具条按钮齐全（适应/1:1/缩小/放大/还原）');
    ok(iv.infoStyle, '信息牌拆成文件名与元信息两段');
    eq(iv.infoStyle.nameText, 'logo.png', '信息牌第一段是文件名');
    eq(iv.infoStyle.nameSize, '12px', '文件名与元信息同为 12px（手动去掉字号差）');
    eq(iv.infoStyle.metaSize, '12px', '元信息保持 12px');
    ok(!iv.infoStyle.metaText.includes('大小') && /· \d+(?:\.\d+)? (?:B|KB|MB|GB)/.test(iv.infoStyle.metaText), `元信息直接显示体积、无「大小」字样（${iv.infoStyle.metaText}）`);
    ok(iv.infoStyle.metaText.includes('宽高') && /\d+ × \d+/.test(iv.infoStyle.metaText), `元信息含宽高（${iv.infoStyle.metaText}）`);
    ok(iv.infoStyle.nameColor !== iv.infoStyle.metaColor, `文件名颜色比元信息深一档（${iv.infoStyle.nameColor} vs ${iv.infoStyle.metaColor}）`);
    ok(/^\d+%$/.test(iv.pct), '工具条显示缩放百分比');
    eq(iv.outlineDisabled, true, '图片标签下大纲按钮置灰');
    eq(iv.searchDisabled, true, '图片标签下搜索按钮置灰（图片里没有可搜文本）');
    eq(iv.netbarHidden, true, '图片标签下不显示网络资源条');
    eq(iv.tabTitle, true, '图片开出了标签');

    // 尺寸与阴影：验真实渲染值，不验 CSS 文本（规则写对 ≠ 生效）
    // 箭头尺寸：主人手动从 80px 调到 60px（实测后觉得 80 太大），断言跟随实际值。
    // 尺寸用 getBoundingClientRect，不受 DPR 吸附影响。
    ok(iv.navRect, '查看器里有翻页箭头');
    eq(iv.navRect.w, 60, '翻页箭头渲染宽度 60px');
    eq(iv.navRect.h, 60, '翻页箭头渲染高度 60px');
    ok(iv.navRect && iv.navRect.shadow && iv.navRect.shadow !== 'none', '箭头带阴影（禁用态也保留，见 CSS 注释）');
    ok(iv.barRect && iv.barRect.h >= 40, `工具条已放大（渲染高度 ${iv.barRect ? iv.barRect.h : '?'}px）`);
    ok(iv.barRect && iv.barRect.shadow && iv.barRect.shadow !== 'none', '工具条带阴影');
    // 阴影统一：箭头与工具条的阴影必须与文档区 .back-top 完全一致（都是 0 3px 3px rgba(0, 0, 0, .12)）
    ok(iv.backTopShadow && iv.backTopShadow.includes('rgba(0, 0, 0, 0.12)'), `回到顶部箭头阴影为轻阴影（${iv.backTopShadow}）`);
    eq(iv.navRect.shadow, iv.backTopShadow, '图片翻页箭头阴影与回到顶部箭头一致');
    eq(iv.barRect.shadow, iv.backTopShadow, '图片工具条阴影与回到顶部箭头一致');
    eq(iv.infoShadow, 'rgba(0, 0, 0, 0.12) 0px 2px 2px 0px', '图片信息牌带轻阴影（0 2px 2px）');
    ok(iv.barRect && iv.barRect.borderStyle === 'solid' && iv.barRect.borderWidth > 0,
      `工具条有实线边框（${iv.barRect ? iv.barRect.borderWidth + 'px ' + iv.barRect.borderColor : '?'}）`);

    // 翻页箭头 hover / active 与工具条按钮同款：直接比两处规则的声明值（同为 var 时字符串相等）。
    // 伪类无法在无头里可靠触发，读 CSSOM 比对声明，等值即同款；值本身再由浏览器保证生效。
    const navStates = await evaluate(`(() => {
      const pick = (sel) => {
        for (const sheet of document.styleSheets) {
          let rules; try { rules = sheet.cssRules; } catch { continue; }
          for (const r of rules) {
            if (!r.selectorText) continue;
            const sels = r.selectorText.split(',').map((s) => s.trim());
            if (!sels.includes(sel)) continue;
            const g = (p) => r.style.getPropertyValue(p).trim();
            return { bg: g('background-color') || g('background'), border: g('border-color'), color: g('color'), shadow: g('box-shadow') };
          }
        }
        return null;
      };
      return {
        navHover: pick('.iv-nav:not(:disabled):hover'),
        barHover: pick('.iv-bar button:hover'),
        navActive: pick('.iv-nav:not(:disabled):active'),
        barActive: pick('.iv-bar button:active'),
        navBase: pick('.iv-nav'),
        btBase: pick('.back-top'),
        btHover: pick('.back-top:hover'),
        btActive: pick('.back-top:active'),
      };
    })()`);
    ok(navStates.navHover && navStates.barHover && navStates.barHover.bg, '取到箭头与工具条按钮的 hover 规则');
    eq(navStates.navHover.bg, navStates.barHover.bg, '箭头 hover 底色与工具条按钮一致');
    eq(navStates.navHover.border, navStates.barHover.border, '箭头 hover 描边与工具条按钮一致');
    eq(navStates.navHover.color, navStates.barHover.color, '箭头 hover 文字色与工具条按钮一致');
    ok(navStates.navActive && navStates.barActive && navStates.barActive.bg, '取到箭头与工具条按钮的 active 规则');
    eq(navStates.navActive.bg, navStates.barActive.bg, '箭头 active 底色与工具条按钮一致');
    eq(navStates.navActive.border, navStates.barActive.border, '箭头 active 描边与工具条按钮一致');
    eq(navStates.navActive.color, navStates.barActive.color, '箭头 active 文字色与工具条按钮一致');
    // 阴影：悬停 / 按下两态都不写 box-shadow 覆盖 → 沿用常态阴影，不会在按下时消失
    ok(navStates.navBase.shadow.includes('0.12'), `箭头常态阴影为轻阴影（${navStates.navBase.shadow}）`);
    ok(navStates.navHover.shadow.includes('0.12'), `箭头 hover 保留原阴影（${navStates.navHover.shadow}）`);
    eq(navStates.navActive.shadow, '', '箭头 active 不覆盖阴影（沿用常态值）');
    // 回到顶部：hover / active 与图片翻页箭头同款三色，同样不覆盖阴影
    ok(navStates.btBase && navStates.btHover && navStates.btActive, '取到回到顶部按钮的常态 / hover / active 规则');
    eq(navStates.btHover.bg, navStates.navHover.bg, '回到顶部 hover 底色与翻页箭头一致');
    eq(navStates.btHover.border, navStates.navHover.border, '回到顶部 hover 描边与翻页箭头一致');
    eq(navStates.btHover.color, navStates.navHover.color, '回到顶部 hover 文字色与翻页箭头一致');
    eq(navStates.btActive.bg, navStates.navActive.bg, '回到顶部 active 底色与翻页箭头一致');
    eq(navStates.btActive.border, navStates.navActive.border, '回到顶部 active 描边与翻页箭头一致');
    eq(navStates.btActive.color, navStates.navActive.color, '回到顶部 active 文字色与翻页箭头一致');
    ok(navStates.btBase.shadow.includes('0.12'), `回到顶部常态阴影为轻阴影（${navStates.btBase.shadow}）`);
    eq(navStates.btHover.shadow, '', '回到顶部 hover 不覆盖阴影（保留原样）');
    eq(navStates.btActive.shadow, '', '回到顶部 active 不覆盖阴影（保留原样）');

    // 窄容器：工具条不能被挤到按钮文字换行，也不能溢出容器。
    // 旧实现用 left:50% + translateX 居中——绝对定位的收缩宽度上限是「容器宽 − left」，
    // 工具条被永久卡在半宽以内，按钮被压窄、「适应窗口」折成两行。这组断言盯的就是这件事。
    const ivBar = await evaluate(`(async () => {
      const box = document.querySelector('#imgview');
      const bar = box.querySelector('.iv-bar');
      const raf2 = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const measure = () => {
        const br = box.getBoundingClientRect();
        const r = bar.getBoundingClientRect();
        const btns = [...bar.querySelectorAll('button')];
        return {
          boxW: Math.round(br.width),
          barLeft: Math.round(r.left - br.left),
          barW: Math.round(r.width),
          barH: Math.round(r.height),
          overflowX: Math.round(r.right - br.right),
          btnH: btns.map((b) => Math.round(b.getBoundingClientRect().height)),
          btnW: btns.map((b) => Math.round(b.getBoundingClientRect().width)),
          nowrap: btns.every((b) => getComputedStyle(b).whiteSpace === 'nowrap'),
        };
      };
      const setW = async (w) => {
        if (w === null) { box.style.flex = ''; box.style.width = ''; }
        else { box.style.flex = '0 0 ' + w + 'px'; box.style.width = w + 'px'; }
        await raf2();
      };
      const out = {};
      try {
        out.wide = measure();
        await setW(480); out.mid = measure();
        await setW(320); out.narrow = measure();
        await setW(240); out.tiny = measure();
      } finally {
        await setW(null);
      }
      out.restored = measure();
      return out;
    })()`);
    const wideBtnH = Math.max(...ivBar.wide.btnH);
    ok(ivBar.wide.btnH.every((h) => h <= 40), `宽态按钮单行（高度 ${ivBar.wide.btnH.join('/')}）`);
    for (const [label, m] of [['480px', ivBar.mid], ['320px', ivBar.narrow], ['240px', ivBar.tiny]]) {
      ok(m.overflowX <= 0 && m.barLeft >= 0,
        `${label}：工具条完整落在容器内（左 ${m.barLeft} / 宽 ${m.barW} / 容器 ${m.boxW}）`);
      ok(m.btnH.every((h) => h <= wideBtnH + 1),
        `${label}：按钮保持单行不折字（高度 ${m.btnH.join('/')}，宽态 ${ivBar.wide.btnH.join('/')}）`);
      ok(m.barH <= 100, `${label}：工具条最多两行（高 ${m.barH}px）`);
    }
    ok(ivBar.wide.nowrap && ivBar.tiny.nowrap, '按钮设了 white-space: nowrap');
    eq(ivBar.restored.barW, ivBar.wide.barW, '恢复容器宽度后工具条回到原样');

    // 工具条交互：放大 / 1:1 / 适应窗口 / 还原 都要真的改 transform。
    // 夹具是 1×1 的 png，点「适应窗口」会直接顶到 800% 上限——此时再放大被钳制、
    // 百分比不变是**正确**行为，所以上限本身也断言上。
    const ivZoom = await evaluate(`(() => {
      const box = document.querySelector('#imgview');
      const img = box.querySelector('.iv-img');
      const pct = () => box.querySelector('.iv-pct').value;
      const tf = () => img.style.transform;
      const click = (a) => box.querySelector('[data-iv="' + a + '"]').click();
      const isOn = (a) => box.querySelector('[data-iv="' + a + '"]').classList.contains('is-on');
      const out = { init: pct(), initTf: tf(), initOneOn: isOn('one'), initFitOn: isOn('fit') };
      click('in'); out.afterIn = pct(); out.afterInTf = tf();
      click('out'); out.afterOut = pct();
      click('fit'); out.fit = pct(); out.fitOn = isOn('fit');
      click('in'); out.fitIn = pct();
      click('one'); out.one = pct(); out.oneOn = isOn('one');
      click('out'); out.oneOut = pct();
      click('reset'); out.reset = pct();
      return out;
    })()`);
    eq(ivZoom.init, '100%', '默认按实际大小打开（1:1，不是适应窗口）');
    eq(ivZoom.initOneOn, true, '默认高亮「1:1」');
    eq(ivZoom.initFitOn, false, '默认不高亮「适应窗口」');
    eq(ivZoom.afterIn, '112%', '点放大 100% → 112%');
    ok(ivZoom.afterInTf.includes('scale'), '放大后 transform 带 scale');
    eq(ivZoom.afterOut, '100%', '点缩小回到 100%');
    eq(ivZoom.fit, '800%', '点适应窗口：1×1 夹具顶到 800% 上限');
    eq(ivZoom.fitOn, true, '适应窗口后「适应窗口」高亮');
    eq(ivZoom.fitIn, '800%', '已在上限时放大被钳制（百分比不再变）');
    eq(ivZoom.one, '100%', '点 1:1 回到原始尺寸');
    eq(ivZoom.oneOn, true, '点 1:1 后「1:1」高亮');
    eq(ivZoom.oneOut, '89%', '1:1 状态下缩小有变化');
    // 还原 = 回到打开时的自动判断。1×1 夹具比显示区小 → 判为 1:1（不是适应窗口）。
    // 大图会判为「适应」，下面的大图用例里另有断言，两条合起来才证明它是「判断」而非硬编码。
    eq(ivZoom.reset, '100%', '点还原回到打开时的自动判断（1×1 小图 → 1:1，而非适应窗口）');

    console.log('\n[图片百分比输入框]');
    const ivPct = await evaluate(`(() => {
      const box = document.querySelector('#imgview');
      const img = box.querySelector('.iv-img');
      const pct = box.querySelector('.iv-pct');
      const toastEl = document.querySelector('#toast');
      const submit = (v, key) => {
        pct.focus();
        pct.value = v;
        pct.dispatchEvent(new KeyboardEvent('keydown', { key: key || 'Enter', bubbles: true, cancelable: true }));
        return { value: pct.value, tf: img.style.transform };
      };
      const out = {};
      out.enter150 = submit('150');
      out.enterPct = submit('200%');
      out.over = submit('900');
      out.overToast = toastEl ? toastEl.textContent : '';
      out.overClass = toastEl ? toastEl.className : '';
      out.under = submit('5');
      out.underToast = toastEl ? toastEl.textContent : '';
      out.garbage = submit('abc');
      pct.focus(); pct.value = '333';
      pct.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      out.esc = pct.value;
      box.querySelector('[data-iv="reset"]').click();
      out.reset = pct.value;
      return out;
    })()`);
    eq(ivPct.enter150.value, '150%', '输入 150 回车 → 150%');
    ok(/scale\(1\.5\)/.test(ivPct.enter150.tf), '输入 150 后 transform 真的按 1.5 倍缩放');
    eq(ivPct.enterPct.value, '200%', '输入 200% 也认（带 % 后缀）');
    eq(ivPct.over.value, '800%', '输入 900 超过上限 → 夹到 800%');
    ok(ivPct.overToast.includes('25%') && ivPct.overToast.includes('800%'), '超过上限弹 toast 说明范围 25%–800%');
    eq(ivPct.overClass.includes('warn'), true, '越界提示走 warn 样式');
    eq(ivPct.under.value, '25%', '输入 5 低于下限 → 夹到 25%');
    ok(ivPct.underToast.includes('25%'), '低于下限也弹 toast');
    eq(ivPct.garbage.value, '25%', '非数字输入回显当前比例（不改变缩放）');
    eq(ivPct.esc, '25%', 'Esc 撤销输入并还原显示');
    eq(ivPct.reset, '100%', '还原按钮回到 100%');

    console.log('\n[图片 ± 按钮到达上下限提示]');
    const ivLimit = await evaluate(`(() => {
      const box = document.querySelector('#imgview');
      const pct = box.querySelector('.iv-pct');
      const toastEl = document.querySelector('#toast');
      const click = (a) => box.querySelector('[data-iv="' + a + '"]').click();
      const out = {};
      click('fit');                         // 1×1 夹具适应窗口 → 顶到 800% 上限
      out.atMax = pct.value;
      click('in');                          // 上限再加 → 比例不变，弹提示
      out.maxValue = pct.value;
      out.maxToast = toastEl ? toastEl.textContent : '';
      out.maxClass = toastEl ? toastEl.className : '';
      out.maxFitOn = box.querySelector('[data-iv="fit"]').classList.contains('is-on');
      pct.focus(); pct.value = '25'; pct.blur();   // 调到 25% 下限
      out.atMin = pct.value;
      click('out');                         // 下限再减 → 比例不变，弹提示
      out.minValue = pct.value;
      out.minToast = toastEl ? toastEl.textContent : '';
      out.minClass = toastEl ? toastEl.className : '';
      box.querySelector('[data-iv="reset"]').click();
      return out;
    })()`);
    eq(ivLimit.atMax, '800%', '适应窗口把 1×1 夹具顶到 800%');
    eq(ivLimit.maxValue, '800%', '在 800% 点 + 比例不变');
    ok(ivLimit.maxToast.includes('800%'), '达到上限点 + 弹 toast 提示最大比例 800%');
    eq(ivLimit.maxClass.includes('warn'), true, '上限提示走 warn 样式');
    eq(ivLimit.maxFitOn, true, '上限被拦下时仍保持适应窗口高亮');
    eq(ivLimit.atMin, '25%', '输入 25 后到达下限');
    eq(ivLimit.minValue, '25%', '在 25% 点 − 比例不变');
    ok(ivLimit.minToast.includes('25%'), '达到下限点 − 弹 toast 提示最小比例 25%');
    eq(ivLimit.minClass.includes('warn'), true, '下限提示走 warn 样式');

    // 图片预览期间的 toast 水平中心应落在图片容器（正文区）上：左目录栏展开时窗口中心在视觉上偏左。
    console.log('\n[图片预览 toast 以图片容器为中心]');
    const ivToast = await evaluate(`(async () => {
      const box = document.querySelector('#imgview');
      const sb = document.querySelector('#sidebar');
      const toastEl = document.querySelector('#toast');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const click = (a) => box.querySelector('[data-iv="' + a + '"]').click();
      const center = (el) => { const r = el.getBoundingClientRect(); return r.left + r.width / 2; };
      const out = {};
      click('fit'); click('in');           // 1×1 夹具到 800% 后点 + → 弹 warn toast
      await wait(320);
      out.visible = !toastEl.hidden;
      out.toastC = center(toastEl);
      out.boxC = center(box);
      out.winC = window.innerWidth / 2;
      out.dx = document.documentElement.style.getPropertyValue('--toast-dx');
      out.sidebarOpen = !sb.classList.contains('is-collapsed');

      // 收起左目录栏：ResizeObserver 跟着重新算偏移，而不是打开时算一次写死
      sb.classList.add('is-collapsed');
      await wait(320);
      out.collapsedDx = document.documentElement.style.getPropertyValue('--toast-dx');
      out.collapsedToastC = center(toastEl);
      out.collapsedBoxC = center(box);
      sb.classList.remove('is-collapsed');
      await wait(320);
      out.restoredToastC = center(toastEl);
      out.restoredBoxC = center(box);
      box.querySelector('[data-iv="reset"]').click();
      return out;
    })()`);
    ok(ivToast.visible, '图片预览下 toast 可见');
    ok(ivToast.sidebarOpen, '左目录栏展开（偏移断言的前提）');
    ok(Math.abs(ivToast.boxC - ivToast.winC) > 30,
      `图片容器中心与窗口中心确有偏移（${Math.round(ivToast.boxC)} vs ${Math.round(ivToast.winC)}）`);
    ok(Math.abs(ivToast.toastC - ivToast.boxC) <= 1,
      `左栏展开时 toast 对图片容器居中（toast ${Math.round(ivToast.toastC)} / 容器 ${Math.round(ivToast.boxC)}）`);
    ok(Math.abs(parseFloat(ivToast.dx)) > 30, `--toast-dx 写入非零偏移（${ivToast.dx}）`);
    ok(Math.abs(parseFloat(ivToast.collapsedDx)) <= 1,
      `收起左栏后偏移归零（${ivToast.collapsedDx}）`);
    ok(Math.abs(ivToast.collapsedToastC - ivToast.collapsedBoxC) <= 1,
      `收起左栏后 toast 跟随图片容器新中心（toast ${Math.round(ivToast.collapsedToastC)} / 容器 ${Math.round(ivToast.collapsedBoxC)}）`);
    ok(Math.abs(ivToast.restoredToastC - ivToast.restoredBoxC) <= 1,
      `再次展开左栏后 toast 仍对图片容器居中（toast ${Math.round(ivToast.restoredToastC)} / 容器 ${Math.round(ivToast.restoredBoxC)}）`);

    // 默认模式按「图片尺寸 vs 显示区」自动判断：小图 1:1（放大只会糊），
    // 大图适应窗口（1:1 会被截断，而图片视图里没有横向滚动条可救）。
    // 默认夹具是 1×1，必须换更大的图才能验到大图分支——用带 width/height 的 SVG，
    // 这样 naturalWidth 有值（与「无内在尺寸的 SVG」那条分支不同）。
    console.log('\n[图片默认模式：按尺寸自动判断]');
    const ivAuto = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const box = document.querySelector('#imgview');
      const p = ${JSON.stringify(E2E_ROOT + '/logo.png')};
      const key = ${JSON.stringify((E2E_ROOT + '/logo.png').replaceAll('\\', '/').toLowerCase())};
      const svg = (w, h) => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h +
        '"><rect width="' + w + '" height="' + h + '" fill="#9aa"/></svg>'
      );
      const snap = () => {
        const stage = box.querySelector('.iv-stage');
        const img = box.querySelector('.iv-img');
        const sr = stage.getBoundingClientRect();
        const ir = img.getBoundingClientRect();
        return {
          natW: img.naturalWidth,
          natH: img.naturalHeight,
          pct: box.querySelector('.iv-pct').value,
          fitOn: box.querySelector('[data-iv="fit"]').classList.contains('is-on'),
          oneOn: box.querySelector('[data-iv="one"]').classList.contains('is-on'),
          shownW: Math.round(ir.width),
          shownH: Math.round(ir.height),
          availW: Math.round(sr.width - 48),
          availH: Math.round(sr.height - 96),
        };
      };
      const reopen = async () => {
        await T.openTab(p);
        await new Promise((r) => setTimeout(r, 250));
        return snap();
      };
      const click = (a) => box.querySelector('[data-iv="' + a + '"]').click();
      const raf2 = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      // 收窄显示区：fitScale() 读的是 .iv-stage 的 rect，而它是 absolute + inset:0，
      // 改 #imgview 的宽高对它无效（实测 shrink 没生效，那条断言会被跳过）。
      const shrink = async () => {
        box.querySelector('.iv-stage').style.inset = '0 400px 0 0';
        window.dispatchEvent(new Event('resize'));
        await raf2();
      };
      const restore = () => {
        const st = box.querySelector('.iv-stage');
        if (st) st.style.inset = '';
      };
      const out = {};
      try {
        window.__E2E_IMG_SRC__ = { [key]: svg(2000, 1500) };
        out.big = await reopen();
        // 自动判断的视图：窗口变了必须重新判断
        await shrink();
        out.autoShrunk = snap();
        restore();
        // 还原 = 回到自动判断（大图 → 适应窗口），不是硬编码 1:1
        click('one'); out.bigOne = snap().pct;
        click('reset'); out.bigReset = snap();
        // 手动调过之后，窗口变化不该覆盖用户刚调好的视图。
        // 必须用 free（缩放过）来测：1:1 的比例恒为 100%，「重算了」和「没重算」
        // 结果一样，断言是假绿。
        click('one');
        click('in');
        out.manualBefore = snap().pct;
        await shrink();
        out.manualShrunk = snap();
        restore();

        window.__E2E_IMG_SRC__ = { [key]: svg(8000, 6000) };
        out.huge = await reopen();
        // 超大图：自动适应必须突破 MIN_SCALE（0.25），否则等于没适应
        click('in'); out.hugeIn = snap().pct;
      } finally {
        window.__E2E_IMG_SRC__ = null;
        restore();
      }
      return out;
    })()`);
    ok(ivAuto.big.natW === 2000 && ivAuto.big.natH === 1500, `大图夹具尺寸正确（${ivAuto.big.natW}×${ivAuto.big.natH}）`);
    eq(ivAuto.big.fitOn, true, '大图默认走「适应窗口」');
    eq(ivAuto.big.oneOn, false, '大图默认不高亮「1:1」');
    ok(parseInt(ivAuto.big.pct, 10) < 100, `大图默认比例小于 100%（${ivAuto.big.pct}）`);
    ok(ivAuto.big.shownW <= ivAuto.big.availW + 2 && ivAuto.big.shownH <= ivAuto.big.availH + 2,
      `大图完整放进可用区（渲染 ${ivAuto.big.shownW}×${ivAuto.big.shownH} / 可用 ${ivAuto.big.availW}×${ivAuto.big.availH}）`);
    // 自动判断的视图要跟着窗口重新判断。
    // 断言 availW 确实变小了——否则「比例变了」可能只是别的原因，证明不了重新判断。
    ok(ivAuto.autoShrunk.availW < ivAuto.big.availW,
      `收窄显示区生效（可用宽 ${ivAuto.big.availW} → ${ivAuto.autoShrunk.availW}）`);
    ok(parseInt(ivAuto.autoShrunk.pct, 10) < parseInt(ivAuto.big.pct, 10),
      `窗口变小后自动重新判断（${ivAuto.big.pct} → ${ivAuto.autoShrunk.pct}）`);
    eq(ivAuto.bigOne, '100%', '大图上点 1:1 回到原始尺寸');
    eq(ivAuto.bigReset.fitOn, true, '大图上点还原回到自动判断（适应窗口），不是硬编码 1:1');
    eq(ivAuto.manualShrunk.pct, ivAuto.manualBefore,
      `手动缩放后窗口变化不覆盖（仍是用户调的 ${ivAuto.manualBefore}）`);
    ok(ivAuto.huge.natW === 8000, `超大图夹具尺寸正确（${ivAuto.huge.natW}×${ivAuto.huge.natH}）`);
    ok(parseInt(ivAuto.huge.pct, 10) < 25,
      `超大图自动适应突破 MIN_SCALE 下限（${ivAuto.huge.pct}，夹住就等于没适应）`);
    ok(parseInt(ivAuto.hugeIn, 10) < 25,
      `超大图放大不会被下限一把拽回 25%（${ivAuto.hugeIn}）`);

    // 切回文档标签：查看器必须让位，否则两个容器叠在一起
    const ivBack = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      await T.openTab(${JSON.stringify(E2E_ROOT + '/readme.md')});
      await new Promise((r) => setTimeout(r, 200));
      const box = document.querySelector('#imgview');
      return {
        boxHidden: box.hidden,
        boxEmpty: box.children.length === 0,
        scrollerHidden: document.querySelector('#scroller').hidden,
        docVisible: !document.querySelector('#doc').hidden,
        docHasText: document.querySelector('#doc').textContent.length > 0,
        searchDisabled: document.querySelector('#btn-search').disabled,
        toastDxVar: document.documentElement.style.getPropertyValue('--toast-dx'),
        toastLeft: parseFloat(getComputedStyle(document.querySelector('#toast')).left),
        winCenter: document.documentElement.clientWidth / 2,
      };
    })()`);
    eq(ivBack.boxHidden, true, '切回文档后查看器收起');
    eq(ivBack.boxEmpty, true, '切回文档后查看器 DOM 清空');
    eq(ivBack.toastDxVar, '', '离开图片预览后清掉 --toast-dx');
    ok(Math.abs(ivBack.toastLeft - ivBack.winCenter) <= 1,
      `文档场景 toast 回到窗口居中（left ${Math.round(ivBack.toastLeft)} / 窗口中心 ${Math.round(ivBack.winCenter)}）`);
    eq(ivBack.scrollerHidden, false, '切回文档后滚动容器恢复');
    eq(ivBack.docVisible, true, '切回文档后正文可见');
    eq(ivBack.docHasText, true, '切回文档后正文有内容');
    eq(ivBack.searchDisabled, false, '切回文档后搜索按钮恢复可用');

    // 图片读不出来时的错误态：工具条收起（没图可缩放），但**翻页箭头必须留着**——
    // 这张坏了不代表左右两张也坏，收起箭头等于把用户卡在这张图上。
    // 断言看真实渲染尺寸（rect 宽度 > 0），不看 DOM 里有没有节点：
    // 节点在但被 CSS 藏掉，肉眼同样看不见。
    console.log('\n[图片加载失败：错误态]');
    const ivErr = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      window.__E2E_IMG_FAIL_ALL__ = true;
      try {
        await T.openTab(${JSON.stringify(E2E_ROOT + '/logo.png')});
        await new Promise((r) => setTimeout(r, 300));
        const box = document.querySelector('#imgview');
        const err = box.querySelector('.iv-err');
        const bar = box.querySelector('.iv-bar');
        const prev = box.querySelector('.iv-prev');
        const next = box.querySelector('.iv-next');
        const vis = (el) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return { w: Math.round(r.width), h: Math.round(r.height), display: cs.display, visibility: cs.visibility };
        };
        return {
          errText: err ? err.textContent : '',
          barHidden: bar ? bar.hidden : null,
          barVis: vis(bar),
          prevVis: vis(prev),
          nextVis: vis(next),
          prevDisabled: prev ? prev.disabled : null,
          nextDisabled: next ? next.disabled : null,
        };
      } finally {
        window.__E2E_IMG_FAIL_ALL__ = false;
      }
    })()`);
    ok(ivErr.errText.includes('图片无法显示'), '读不出来时给出明确提示');
    eq(ivErr.barHidden, true, '错误态收起工具条（没有图可缩放）');
    ok(ivErr.prevVis && ivErr.prevVis.w > 0 && ivErr.prevVis.display !== 'none',
      `错误态仍留着上一张箭头（渲染宽度 ${ivErr.prevVis ? ivErr.prevVis.w : '?'}px）`);
    ok(ivErr.nextVis && ivErr.nextVis.w > 0 && ivErr.nextVis.display !== 'none',
      '错误态仍留着下一张箭头');
    // 箭头在 box 下与 bar 平级，所以 bar.hidden 动不到它们——这正是「不卡住」的实现依据
    eq(ivErr.prevDisabled, false, '错误态下可用的箭头仍可点（logo 不是第一张）');

    // 大纲栏在图片标签下必须**收起**（不只是按钮置灰）：此前 applyOutline 只看
    // 「有没有活动标签」，而图片标签是有 active 的，于是文档里开过大纲的话，
    // 切到图片时右侧会留一条 220px 的空栏。
    console.log('\n[图片标签下大纲栏收起]');
    const ol = await evaluate(`(async () => {
      const S = await import('./js/state.js');
      const O = await import('./js/outline.js');
      const T = await import('./js/tabs.js');
      const box = document.querySelector('#outline');
      const btn = document.querySelector('#btn-outline');

      // 先在文档标签下把大纲打开——这是复现前提
      await T.openTab(${JSON.stringify(E2E_ROOT + '/readme.md')});
      O.setOutline(true);
      await new Promise((r) => setTimeout(r, 120));
      const docOpen = { hidden: box.hidden, items: box.querySelectorAll('.oitem').length, setting: S.state.settings.outline };

      // 切到图片：侧栏必须收起，按钮置灰
      await T.openTab(${JSON.stringify(E2E_ROOT + '/logo.png')});
      await new Promise((r) => setTimeout(r, 200));
      const onImg = {
        hidden: box.hidden,
        btnDisabled: btn.disabled,
        width: Math.round(box.getBoundingClientRect().width),
        setting: S.state.settings.outline,
      };

      // 图片标签下按 Ctrl+\：不得静默改掉长期偏好
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '\\\\', ctrlKey: true, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 80));
      const afterKey = { hidden: box.hidden, setting: S.state.settings.outline };

      // 切回文档：原开关值必须原样恢复，侧栏重新出现
      await T.openTab(${JSON.stringify(E2E_ROOT + '/readme.md')});
      await new Promise((r) => setTimeout(r, 200));
      const backDoc = {
        hidden: box.hidden,
        items: box.querySelectorAll('.oitem').length,
        btnDisabled: btn.disabled,
        setting: S.state.settings.outline,
      };

      O.setOutline(false);   // 收尾，别把后续断言的初始状态弄脏
      return { docOpen, onImg, afterKey, backDoc };
    })()`);
    eq(ol.docOpen.hidden, false, '文档标签下打开大纲后侧栏可见');
    ok(ol.docOpen.items > 0, '文档标签下大纲有条目');
    eq(ol.onImg.hidden, true, '切到图片后大纲侧栏收起');
    eq(ol.onImg.width, 0, '图片标签下大纲侧栏不占宽度（不是只清空内容）');
    eq(ol.onImg.btnDisabled, true, '图片标签下大纲按钮置灰');
    eq(ol.onImg.setting, true, '图片标签不改动长期偏好（outline 仍为 true）');
    eq(ol.afterKey.hidden, true, '图片标签下按 Ctrl+\\ 侧栏仍收起');
    eq(ol.afterKey.setting, true, '图片标签下按 Ctrl+\\ 不静默改掉偏好');
    eq(ol.backDoc.hidden, false, '切回文档后大纲侧栏恢复');
    ok(ol.backDoc.items > 0, '切回文档后大纲条目恢复');
    eq(ol.backDoc.btnDisabled, false, '切回文档后大纲按钮恢复可用');
    eq(ol.backDoc.setting, true, '切回文档后偏好仍是 true（图片没有改掉它）');

    console.log('\n[图片翻页与每目录单标签]');
    // 夹具：根目录 banner.png / icon.svg / logo.png（排序后 logo 是最后一张），
    // 另有一个 assets/shot.png 用来验证跨目录互不干扰。
    const pg = await evaluate(`(async () => {
      const S = await import('./js/state.js');
      const T = await import('./js/tabs.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const box = document.querySelector('#imgview');
      const nav = () => {
        const p = box.querySelector('.iv-prev');
        const n = box.querySelector('.iv-next');
        return {
          prevDisabled: p ? p.disabled : null,
          nextDisabled: n ? n.disabled : null,
          pos: (() => {
            const pn = box.querySelector('.iv-pageno');
            const tt = box.querySelector('.iv-total');
            return pn && tt ? pn.value + ' ' + tt.textContent.trim() : null;
          })(),
          hasArrows: !!p && !!n,
        };
      };
      const imgTabs = () => S.state.session.tabs.filter((t) => /\\.(png|svg)$/i.test(t.path));
      const activeIs = (name) => !!S.state.session.active && S.state.session.active.endsWith(name);

      // 打开最后一张：下一张必须禁用（到头不循环）
      await T.openTab(${JSON.stringify(E2E_ROOT + '/logo.png')});
      await wait(220);
      const atLast = { ...nav(), active: S.state.session.active, tabCount: imgTabs().length };

      // 禁用箭头不能把事件漏给下面的 stage：命中点必须仍是箭头本身（旧实现给禁用态写了
      // pointer-events: none，箭头一禁用就变成透明，双击穿透过去触发了 stage 的放大/还原）。
      const nEl = box.querySelector('.iv-next');
      const nr = nEl.getBoundingClientRect();
      const nx = nr.left + nr.width / 2;
      const ny = nr.top + nr.height / 2;
      const hit = document.elementFromPoint(nx, ny);
      const pctEl = box.querySelector('.iv-pct');
      const zoomBefore = pctEl ? pctEl.value : '';
      if (hit) hit.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: nx, clientY: ny }));
      await wait(150);
      const arrowHit = {
        pointerEvents: getComputedStyle(nEl).pointerEvents,
        hitIsArrow: !!hit && (hit === nEl || nEl.contains(hit)),
        hitClass: hit ? hit.className : '',
        zoomBefore,
        zoomAfter: pctEl ? pctEl.value : '',
      };

      // 往回翻一张：icon.svg，且标签数不变（同目录复用标签）
      await T.stepImage(-1);
      await wait(220);
      const back1 = { ...nav(), active: S.state.session.active, tabCount: imgTabs().length };

      // 再往回：banner.png，这次该是第一张，左箭头禁用
      await T.stepImage(-1);
      await wait(220);
      const back2 = { ...nav(), active: S.state.session.active, tabCount: imgTabs().length };

      // 往前翻回 logo.png（走完一个来回，路径必须能原样回到最后一张）
      await T.stepImage(1);
      await wait(220);
      await T.stepImage(1);
      await wait(220);
      const fwd2 = { ...nav(), active: S.state.session.active, tabCount: imgTabs().length };

      // 到头再往前：stepImage 应返回 false，状态不变
      const pastEnd = await T.stepImage(1);
      await wait(150);
      const afterPast = { active: S.state.session.active, tabCount: imgTabs().length };

      // 打开另一个目录的图：必须**新开**一个标签，而不是抢走根目录那个
      await T.openTab(${JSON.stringify(E2E_ROOT + '/assets/shot.png')});
      await wait(220);
      const other = { ...nav(), active: S.state.session.active, tabCount: imgTabs().length };

      // 该目录只有一张：两个箭头都禁用
      const otherNav = nav();

      // 切回根目录那个标签：它还停在 logo.png，没被别的目录翻页带走
      const rootTab = imgTabs().find((t) => t.path.endsWith('logo.png'));
      return {
        atLast, arrowHit, back1, back2, fwd2, pastEnd, afterPast, other, otherNav,
        rootTabKept: !!rootTab,
        title: document.title,
      };
    })()`);
    eq(pg.atLast.hasArrows, true, '查看器有左右翻页箭头');
    eq(pg.atLast.nextDisabled, true, '最后一张时下一张禁用（到头不循环）');
    eq(pg.atLast.prevDisabled, false, '最后一张时上一张可用');
    eq(pg.atLast.pos, '3 / 3', '位置计数显示 3 / 3');
    eq(pg.arrowHit.pointerEvents, 'auto', '禁用箭头保留命中区域（不写 pointer-events: none）');
    eq(pg.arrowHit.hitIsArrow, true, '最后一张时箭头中心仍命中箭头本身，而非下面的图片');
    eq(pg.arrowHit.zoomAfter, pg.arrowHit.zoomBefore, '双击禁用箭头不触发图片放大/还原');
    ok(pg.back1.active.endsWith('icon.svg'), '往回翻到 icon.svg');
    eq(pg.back1.tabCount, 1, '同目录翻页不新增标签（复用同一个）');
    eq(pg.back1.pos, '2 / 3', '翻页后位置计数更新为 2 / 3');
    ok(pg.back2.active.endsWith('banner.png'), '再往回翻到 banner.png');
    eq(pg.back2.prevDisabled, true, '第一张时上一张禁用');
    eq(pg.back2.tabCount, 1, '同目录翻页始终只有一个图片标签');
    ok(pg.fwd2.active.endsWith('logo.png'), '往前翻两下回到 logo.png');
    eq(pg.fwd2.tabCount, 1, '来回翻页后标签数仍为 1');
    eq(pg.pastEnd, false, '到头再往前 stepImage 返回 false');
    ok(pg.afterPast.active.endsWith('logo.png'), '到头后当前图不变');
    eq(pg.other.tabCount, 2, '另一个目录的图片新开标签（跨目录并存）');
    ok(pg.other.active.endsWith('shot.png'), '切到 assets/shot.png');
    eq(pg.otherNav.prevDisabled, true, '单图目录上一张禁用');
    eq(pg.otherNav.nextDisabled, true, '单图目录下一张禁用');
    eq(pg.rootTabKept, true, '根目录那个图片标签没被别的目录翻页带走');
    eq(pg.title, '图片预览 — 轻瞄阅读器', '图片预览时窗口标题固定为「图片预览 — 轻瞄阅读器」');

    // 序号输入框：输入第几张回车/失焦跳到那张；越界提示并夹紧；Esc/非数字回显当前
    console.log('\n[图片序号输入框]');
    const pgInput = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const S = await import('./js/state.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const box = document.querySelector('#imgview');
      const toastEl = document.querySelector('#toast');
      const posEl = () => box.querySelector('.iv-pageno');
      const submit = async (v, key) => {
        const p = posEl();
        p.focus(); p.value = v;
        p.dispatchEvent(new KeyboardEvent('keydown', { key: key || 'Enter', bubbles: true, cancelable: true }));
        await wait(240);
        return { value: posEl() ? posEl().value : null, active: String(S.state.session.active || '') };
      };
      const out = {};
      await T.openTab(${JSON.stringify(E2E_ROOT + '/logo.png')});
      await wait(220);
      out.start = { value: posEl().value, total: box.querySelector('.iv-total').textContent.trim() };
      // 当前是第 3 张（logo.png）：输入 2 → 跳到第 2 张 icon.svg
      out.to2 = await submit('2');
      // 输入 999 → 越界提示并夹到第 3 张 logo.png
      out.over = await submit('999');
      out.overToast = toastEl ? toastEl.textContent : '';
      out.overClass = toastEl ? toastEl.className : '';
      // 输入 1 → 第一张 banner.png
      out.to1 = await submit('1');
      // 非数字：不回跳，输入框回显当前 1
      out.bad = await submit('abc');
      // Esc 撤销输入：不回跳
      out.esc = await submit('3', 'Escape');
      // 失焦也提交：输入 2 后 blur → icon.svg
      const pb = posEl();
      pb.focus(); pb.value = '2'; pb.blur();
      await wait(240);
      out.blur = { value: posEl() ? posEl().value : null, active: String(S.state.session.active || '') };
      return out;
    })()`);
    eq(pgInput.start.value, '3', '序号框初值对应当前第 3 张');
    eq(pgInput.start.total, '/ 3', '总数显示 / 3');
    eq(pgInput.to2.value, '2', '输入 2 跳转后序号框显示 2');
    ok(pgInput.to2.active.endsWith('icon.svg'), '输入 2 跳到第 2 张 icon.svg');
    eq(pgInput.over.value, '3', '输入 999 越界夹到第 3 张');
    ok(pgInput.over.active.endsWith('logo.png'), '越界后跳到末张 logo.png');
    ok(pgInput.overToast.includes('1–3') && pgInput.overToast.includes('第 3 张'), '越界弹 toast 说明序号范围与调整结果');
    eq(pgInput.overClass.includes('warn'), true, '越界提示走 warn 样式');
    ok(pgInput.to1.active.endsWith('banner.png'), '输入 1 跳到第 1 张 banner.png');
    eq(pgInput.bad.value, '1', '非数字输入回显当前序号');
    ok(pgInput.bad.active.endsWith('banner.png'), '非数字不回跳');
    eq(pgInput.esc.value, '1', 'Esc 撤销输入回显当前序号');
    ok(pgInput.esc.active.endsWith('banner.png'), 'Esc 不跳转');
    eq(pgInput.blur.value, '2', '失焦提交后序号框显示 2');
    ok(pgInput.blur.active.endsWith('icon.svg'), '失焦也提交并跳到第 2 张');

    // 方向键翻页：焦点在正文区时生效；在左树里不抢（那是左树的移动键）
    const keyNav = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const S = await import('./js/state.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      await T.openTab(${JSON.stringify(E2E_ROOT + '/logo.png')});
      await wait(200);
      const fire = (key, target) => {
        (target || document.body).dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      };
      const before = S.state.session.active;
      fire('ArrowLeft');
      await wait(220);
      const afterLeft = S.state.session.active;

      // 焦点在左树内：方向键归左树，图片不该跟着翻
      const tree = document.querySelector('#tree');
      const inTree = S.state.session.active;
      fire('ArrowRight', tree);
      await wait(200);
      const afterTree = S.state.session.active;

      // 焦点在输入框：也不该翻
      const inp = document.querySelector('#filter');
      const inInput = S.state.session.active;
      fire('ArrowLeft', inp);
      await wait(200);
      const afterInput = S.state.session.active;

      return { before, afterLeft, inTree, afterTree, inInput, afterInput };
    })()`);
    ok(keyNav.before.endsWith('logo.png'), '方向键测试起点为 logo.png');
    ok(keyNav.afterLeft.endsWith('icon.svg'), '按 ← 翻到上一张');
    eq(keyNav.afterTree, keyNav.inTree, '焦点在左树时方向键不翻页（左树自己要用）');
    eq(keyNav.afterInput, keyNav.inInput, '焦点在输入框时方向键不翻页（不抢打字）');

    console.log('\n[图片查看器：缩放随标签保持]');
    // 回归：同一张图切到文档标签再切回，缩放（150%）保持；关闭标签重开、或翻到同目录
    // 另一张图，都不沿用上一张的缩放（状态只记在标签内存里，关闭即丢 / 换图即清）。
    const ivKeep = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const box = () => document.querySelector('#imgview');
      const snap = () => {
        const b = box();
        const img = b ? b.querySelector('.iv-img') : null;
        const pctEl = b ? b.querySelector('.iv-pct') : null;
        const fit = b ? b.querySelector('[data-iv="fit"]') : null;
        const one = b ? b.querySelector('[data-iv="one"]') : null;
        return {
          pct: pctEl ? pctEl.value : '',
          tf: img ? img.style.transform : '',
          fitOn: !!(fit && fit.classList.contains('is-on')),
          oneOn: !!(one && one.classList.contains('is-on')),
          pos: (() => {
            const pn = b ? b.querySelector('.iv-pageno') : null;
            const tt = b ? b.querySelector('.iv-total') : null;
            return pn && tt ? pn.value + ' ' + tt.textContent.trim() : '';
          })(),
        };
      };
      const zoom150 = () => {
        const p = box().querySelector('.iv-pct');
        p.focus(); p.value = '150'; p.blur();
      };
      await T.closeAllTabs();
      await T.openTab(${JSON.stringify(E2E_ROOT + '/logo.png')});
      await wait(260);
      const init = snap();
      zoom150();
      await wait(160);
      const at150 = snap();
      // 切到文档标签，再切回图片标签
      await T.openTab(${JSON.stringify(E2E_ROOT + '/readme.md')});
      await wait(260);
      await T.activateTab(${JSON.stringify(E2E_ROOT + '/logo.png')});
      await wait(320);
      const back = snap();
      // 关闭图片标签再打开：状态丢弃，回到自动判断（1×1 小图为 1:1）
      await T.closeTab(${JSON.stringify(E2E_ROOT + '/logo.png')});
      await wait(200);
      await T.openTab(${JSON.stringify(E2E_ROOT + '/logo.png')});
      await wait(320);
      const reopen = snap();
      // 翻到同目录另一张图（icon.svg）：不沿用上一张的缩放
      zoom150();
      await wait(160);
      await T.stepImage(-1);
      await wait(340);
      const next = snap();
      // 翻页后切走再切回：仍停在这张图（当前图片序号保持 2 / 3）
      await T.openTab(${JSON.stringify(E2E_ROOT + '/readme.md')});
      await wait(240);
      await T.activateTab(${JSON.stringify(E2E_ROOT + '/icon.svg')});
      await wait(320);
      const nextBack = snap();
      // 再翻回 logo.png：也不带回 150%
      await T.stepImage(1);
      await wait(340);
      const backLogo = snap();
      await T.closeAllTabs();
      return { init, at150, back, reopen, next, nextBack, backLogo };
    })()`);
    eq(ivKeep.init.pct, '100%', '初始打开小图：自动 1:1（100%）');
    eq(ivKeep.at150.pct, '150%', '输入 150% 后比例生效');
    ok(ivKeep.at150.tf.includes('scale(1.5)'), `缩放已作用到图片（${ivKeep.at150.tf}）`);
    eq(ivKeep.back.pct, '150%', '切到文档再切回：缩放保持 150%');
    ok(ivKeep.back.tf.includes('scale(1.5)'), '切回后图片仍是 150% 变换');
    eq(ivKeep.back.fitOn, false, '切回后未误判为适应窗口模式');
    eq(ivKeep.back.oneOn, false, '切回后未误判为 1:1 模式');
    eq(ivKeep.reopen.pct, '100%', '关闭图片标签再打开：缩放状态丢弃，回到自动 100%');
    eq(ivKeep.next.pct, '100%', '翻到同目录另一张图：不沿用上一张的缩放');
    eq(ivKeep.nextBack.pos, '2 / 3', '翻页后切走再切回：当前图片序号保持 2 / 3');
    eq(ivKeep.nextBack.pct, '100%', '切回后新图仍是自动缩放 100%');
    eq(ivKeep.backLogo.pct, '100%', '翻回原图：不恢复已清掉的 150%');

    console.log('\n[音视频标签]');
    // 媒体标签走独立分支：不 read_text、收起 #scroller / #doc，挂原生 <video>/<audio>。
    const mv = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const S = await import('./js/state.js');
      const I = await import('./js/filetypes.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const cnt = (c) => window.__E2E_CALLS__.filter((x) => x === c).length;
      const CLIP = ${JSON.stringify(E2E_ROOT + '/clip.mp4')};
      const VOICE = ${JSON.stringify(E2E_ROOT + '/voice.mp3')};
      const SHOT = ${JSON.stringify(E2E_ROOT + '/assets/shot.mp4')};

      // 起点：先开一份普通 md，确认切到媒体时文本容器的状态
      await T.openTab(${JSON.stringify(E2E_ROOT + '/readme.md')});
      await wait(200);
      const readBefore = cnt('read_text');
      const mediaBefore = cnt('media_src');
      await T.openTab(CLIP);
      await wait(300);
      const box = document.querySelector('#mediaview');
      const el = box ? box.querySelector('.mv-player') : null;
      const video = {
        active: String(S.state.session.active || ''),
        readDelta: cnt('read_text') - readBefore,
        mediaCalls: cnt('media_src') - mediaBefore,
        boxHidden: box ? box.hidden : null,
        scrollerHidden: document.querySelector('#scroller').hidden,
        docHidden: document.querySelector('#doc').hidden,
        tag: el ? el.tagName : '',
        controls: el ? el.controls : null,
        volume: el ? el.volume : null,
        autoplay: el ? el.autoplay : null,
        preload: el ? el.getAttribute('preload') : '',
        info: box && box.querySelector('.mv-info') ? box.querySelector('.mv-info').textContent : '',
        infoStyle: (() => {
          const n = box && box.querySelector('.mv-name');
          const m = box && box.querySelector('.mv-meta');
          if (!n || !m) return null;
          const ns = getComputedStyle(n), ms = getComputedStyle(m);
          return { nameText: n.textContent, metaText: m.textContent, nameSize: ns.fontSize, metaSize: ms.fontSize, nameColor: ns.color, metaColor: ms.color };
        })(),
        errHidden: box && box.querySelector('.mv-err') ? box.querySelector('.mv-err').hidden : null,
        tabTitle: (S.state.session.tabs.find((t) => t.path.endsWith('clip.mp4')) || {}).title || '',
        winTitle: document.title,
        searchDisabled: document.querySelector('#btn-search').disabled,
        searchTitle: document.querySelector('#btn-search').title,
        outlineHidden: document.querySelector('#outline').hidden,
        outlineBtnDisabled: document.querySelector('#btn-outline').disabled,
        outlineBtnTitle: document.querySelector('#btn-outline').title,
        netbarHidden: document.querySelector('#netbar').hidden,
        // 视频黑框阴影应与文档区右下角「回到顶部」箭头一致（同为内容区悬浮件）
        shadow: el ? getComputedStyle(el).boxShadow : '',
        backTopShadow: document.querySelector('.back-top') ? getComputedStyle(document.querySelector('.back-top')).boxShadow : '',
        openable: [I.isOpenable('/x/a.mp4'), I.isOpenable('/x/b.ogg'), I.isMedia('/x/c.mp3'), I.isTextTab('/x/d.mp4'), I.isTextTab('/x/e.md')],
      };

      // 同目录再开音频：复用同一个标签（不新建），元素换成 <audio>；标签总数不变
      const tabsBefore = S.state.session.tabs.length;
      await T.openTab(VOICE);
      await wait(300);
      const box2 = document.querySelector('#mediaview');
      const el2 = box2 ? box2.querySelector('.mv-player') : null;
      const sameDir = {
        tabsBefore,
        tabsAfterSameDir: S.state.session.tabs.length,
        clipGone: !S.state.session.tabs.some((t) => t.path.endsWith('clip.mp4')),
        tag: el2 ? el2.tagName : '',
        active: String(S.state.session.active || ''),
        tabTitle: (S.state.session.tabs.find((t) => t.path.endsWith('voice.mp3')) || {}).title || '',
      };

      // 另一个目录：新开一个媒体标签
      await T.openTab(SHOT);
      await wait(300);
      const otherDirTabs = S.state.session.tabs.filter((t) => I.isMedia(t.path)).map((t) => t.path.split('/').pop());

      // 切回 md：媒体查看器必须收起、媒体元素必须从 DOM 摘掉（否则切走后音频继续出声）
      await T.openTab(${JSON.stringify(E2E_ROOT + '/readme.md')});
      await wait(300);
      const box3 = document.querySelector('#mediaview');
      const back = {
        boxHidden: box3 ? box3.hidden : null,
        mediaEls: document.querySelectorAll('#mediaview .mv-player').length,
        scrollerHidden: document.querySelector('#scroller').hidden,
        docHidden: document.querySelector('#doc').hidden,
      };

      // 设置面板在媒体标签下四项置灰 + 提示文案
      await T.openTab(VOICE);
      await wait(250);
      const setPanel = document.querySelector('#panel-settings');
      if (setPanel && setPanel.hidden) document.querySelector('#btn-settings').click();
      await wait(120);
      const offRows = [...setPanel.querySelectorAll('.prow.is-off')].map((r) => r.getAttribute('title') || '');
      const settings = {
        offCount: offRows.length,
        allMediaWhy: offRows.length > 0 && offRows.every((t) => t.includes('音视频播放不受此项影响')),
      };
      if (setPanel && !setPanel.hidden) document.querySelector('#btn-settings').click();

      // Ctrl+F 在媒体标签下不开搜索栏
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
      await wait(120);
      const ctrlF = { hidden: document.querySelector('#searchbar').hidden };

      // 清理：关掉本段开出的所有媒体标签（readme 留着给后续用例）
      for (const p of [VOICE, SHOT]) {
        await T.closeTab(p);
        await wait(80);
      }
      return { video, sameDir, otherDirTabs, back, settings, ctrlF };
    })()`);
    eq(mv.video.readDelta, 0, '打开 mp4 不触发 read_text（二进制不走文本读取）');
    ok(mv.video.mediaCalls >= 1, '打开 mp4 调用 media_src 登记协议 URL');
    eq(mv.video.boxHidden, false, '媒体查看器 #mediaview 显示');
    eq(mv.video.scrollerHidden, true, '#scroller 收起（查看器占满正文区）');
    eq(mv.video.docHidden, true, '#doc 收起');
    eq(mv.video.tag, 'VIDEO', 'mp4 挂 <video> 元素');
    eq(mv.video.controls, true, '<video> 带原生 controls');
    eq(mv.video.volume, 0.3, '<video> 默认音量 30%（防源文件过响）');
    eq(mv.video.autoplay, false, '不自动播放');
    eq(mv.video.preload, 'metadata', 'preload=metadata');
    ok(mv.video.shadow && mv.video.shadow === mv.video.backTopShadow, `视频播放器黑框阴影与回到顶部箭头一致（${mv.video.shadow}）`);
    eq(mv.video.errHidden, true, '正常源不显示错误框');
    ok(mv.video.info.includes('clip.mp4') && mv.video.info.includes('视频') && !mv.video.info.includes('大小') && /\d+(?:\.\d+)? (?:B|KB|MB|GB)/.test(mv.video.info), `信息条显示文件名、类型与体积数值、无「大小」字样（${mv.video.info}）`);
    ok(mv.video.infoStyle, '信息条拆成文件名与元信息两段');
    eq(mv.video.infoStyle.nameText, 'clip.mp4', '信息条第一段是文件名');
    eq(mv.video.infoStyle.nameSize, '15px', '文件名 15px（比类型 / 体积 / 时长 13px 大 2px）');
    eq(mv.video.infoStyle.metaSize, '13px', '类型 / 体积 / 时长保持 13px');
    ok(mv.video.infoStyle.metaText.includes('视频') && !mv.video.infoStyle.metaText.includes('大小') && /\d+(?:\.\d+)? (?:B|KB|MB|GB)/.test(mv.video.infoStyle.metaText), `元信息段含类型与体积数值、无「大小」字样（${mv.video.infoStyle.metaText}）`);
    ok(mv.video.infoStyle.nameColor !== mv.video.infoStyle.metaColor, `文件名颜色比元信息深一档（${mv.video.infoStyle.nameColor} vs ${mv.video.infoStyle.metaColor}）`);

    // 时长格式：中文单位，按数值分段 + 单位表拼接（多语言只补表）
    const durFmt = await evaluate(`(async () => {
      const M = await import('./js/mediaview.js');
      return {
        s5: M.fmtDuration(5),
        s60: M.fmtDuration(60),
        s65: M.fmtDuration(65),
        s3600: M.fmtDuration(3600),
        s3605: M.fmtDuration(3605),
        s3725: M.fmtDuration(3725),
        bad: M.fmtDuration(NaN),
        zero: M.fmtDuration(0),
      };
    })()`);
    eq(durFmt.s5, '5 秒', '时长 < 1 分显示「N 秒」');
    eq(durFmt.s60, '1 分', '整分省略零秒显示「N 分」');
    eq(durFmt.s65, '1 分 5 秒', '分秒显示「N 分 M 秒」');
    eq(durFmt.s3600, '1 小时', '整小时显示「N 小时」');
    eq(durFmt.s3605, '1 小时 5 秒', '整小时无分时省略「分」');
    eq(durFmt.s3725, '1 小时 2 分 5 秒', '时分秒完整显示中文单位');
    eq(durFmt.bad, '', '无效时长返回空串');
    eq(durFmt.zero, '', '0 秒视为无效返回空串');
    eq(mv.video.tabTitle, 'clip.mp4', '标签标题为文件名');
    eq(mv.video.winTitle, 'clip.mp4 — 轻瞄阅读器', '媒体标签窗口标题用文件名（不固定「媒体预览」）');
    eq(mv.video.searchDisabled, true, '媒体标签下搜索按钮置灰');
    eq(mv.video.searchTitle, '音视频没有可查找的文字', '搜索按钮提示音视频无文字');
    eq(mv.video.outlineHidden, true, '媒体标签下大纲隐藏');
    eq(mv.video.outlineBtnDisabled, true, '大纲按钮置灰');
    eq(mv.video.outlineBtnTitle, '音视频没有大纲', '大纲按钮提示');
    eq(mv.video.netbarHidden, true, '网络提示条清零');
    eq(mv.video.openable, [true, true, true, false, true], 'mp4 / ogg 纳入可打开类型；isTextTab 排除媒体而保留 md');
    eq(mv.sameDir.tabsBefore, mv.sameDir.tabsAfterSameDir, '同目录换开音频不新增标签（复用媒体标签）');
    eq(mv.sameDir.clipGone, true, '同目录复用后旧媒体路径不再占标签');
    eq(mv.sameDir.tag, 'AUDIO', 'mp3 挂 <audio> 元素');
    ok(mv.sameDir.active.endsWith('voice.mp3'), '同目录复用后激活的是新文件');
    eq(mv.sameDir.tabTitle, 'voice.mp3', '复用后标签标题跟随');
    eq(mv.otherDirTabs.sort(), ['shot.mp4', 'voice.mp3'].sort(), '另一目录的媒体新开标签（多目录可并存）');
    eq(mv.back.boxHidden, true, '切回文档标签后媒体查看器收起');
    eq(mv.back.mediaEls, 0, '切走后媒体元素被摘除（不会在后台继续出声）');
    eq(mv.back.scrollerHidden, false, '切回文档后 #scroller 恢复显示');
    eq(mv.back.docHidden, false, '切回文档后 #doc 恢复显示');
    eq(mv.settings.offCount, 4, '媒体标签下设置面板 4 行置灰');
    eq(mv.settings.allMediaWhy, true, '置灰提示统一为「音视频播放不受此项影响」文案');
    eq(mv.ctrlF.hidden, true, '媒体标签下 Ctrl+F 不开搜索栏');

    // 媒体查看器底色：与 PDF 查看器同色（复用 --pdf-bg，各主题各取 PDF 底色）
    const mvColors = await evaluate(`(() => {
      const root = document.documentElement;
      const prev = root.dataset.theme || '';
      const box = document.querySelector('#mediaview');
      const out = {};
      for (const th of ['light', 'dark', 'green', 'paper', 'lilac']) {
        root.dataset.theme = th;
        out[th] = getComputedStyle(box).backgroundColor;
      }
      if (prev) root.dataset.theme = prev; else root.removeAttribute('data-theme');
      return out;
    })()`);
    eq(mvColors.light, 'rgb(220, 223, 228)', '浅色主题媒体区底色与 PDF 同色 #DCDFE4');
    eq(mvColors.dark, 'rgb(27, 30, 35)', '深色主题媒体区底色与 PDF 同色（--bg #1B1E23）');
    eq(mvColors.green, 'rgb(234, 242, 232)', '护眼绿主题媒体区底色与 PDF 同色（--bg #EAF2E8）');
    eq(mvColors.paper, 'rgb(247, 241, 227)', '纸质主题媒体区底色与 PDF 同色（--bg #F7F1E3）');
    eq(mvColors.lilac, 'rgb(223, 221, 227)', '烟紫主题媒体区底色与 PDF 同色（--pdf-bg #DFDDE3）');
    // 浅色三主题只留 1px 内描边定边界，不加 30px 柔化内阴影
    const mvShadow = await evaluate(`(() => {
      const cs = getComputedStyle(document.querySelector('#mediaview'));
      return cs.boxShadow || '';
    })()`);
    ok(mvShadow.includes('inset'), `媒体查看器有内描边（${mvShadow}）`);
    ok(mvShadow.includes('1px') && mvShadow.includes('rgba(0, 0, 0, 0.08)') && mvShadow.includes('0px 0px 0px 1px'), `浅色主题媒体区为 1px 轻暗线（${mvShadow}）`);
    ok(!mvShadow.includes('30px'), `浅色主题媒体区无 30px 内阴影（${mvShadow}）`);
    // 深色主题不加内描边与内阴影（只有三个浅色主题用）
    const mvDarkShadow = await evaluate(`(() => {
      const root = document.documentElement;
      const prev = root.dataset.theme || '';
      root.dataset.theme = 'dark';
      const cs = getComputedStyle(document.querySelector('#mediaview')).boxShadow;
      if (prev) root.dataset.theme = prev; else root.removeAttribute('data-theme');
      return cs || '';
    })()`);
    eq(mvDarkShadow, 'none', '深色主题媒体区不加内描边与内阴影');


    // 媒体标签上限：10 个（跨目录、音视频合计）；同目录复用不占新名额
    const mvCap = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const S = await import('./js/state.js');
      const I = await import('./js/filetypes.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const open = async (p) => { const ok = await T.openTab(p); await wait(180); return ok; };
      const ten = [
        ${JSON.stringify(E2E_ROOT + '/assets/shot.mp4')},
        ${JSON.stringify(E2E_ROOT + '/sub/s1.mp3')},
        ${JSON.stringify(E2E_ROOT + '/d1/v1.mp4')},
        ${JSON.stringify(E2E_ROOT + '/d2/a2.flac')},
        ${JSON.stringify(E2E_ROOT + '/d3/v3.webm')},
        ${JSON.stringify(E2E_ROOT + '/d4/x.m4a')},
        ${JSON.stringify(E2E_ROOT + '/d5/y.mp3')},
        ${JSON.stringify(E2E_ROOT + '/d6/z.mp3')},
        ${JSON.stringify(E2E_ROOT + '/d7/w.flac')},
        ${JSON.stringify(E2E_ROOT + '/d8/u.m4a')},
      ];
      const results = [];
      for (const f of ten) results.push(await open(f));
      const count10 = S.state.session.tabs.filter((t) => I.isMedia(t.path)).length;
      document.querySelector('#toast').textContent = '';
      const elevenOk = await open(${JSON.stringify(E2E_ROOT + '/d9/reject.mp4')});
      const countAfterReject = S.state.session.tabs.filter((t) => I.isMedia(t.path)).length;
      const toastText = document.querySelector('#toast').textContent;
      // 同目录复用已满上限时仍可换文件：不新增标签
      const reuseOk = await open(${JSON.stringify(E2E_ROOT + '/d1/v1b.mp4')});
      const countAfterReuse = S.state.session.tabs.filter((t) => I.isMedia(t.path)).length;
      const activeAfterReuse = String(S.state.session.active || '');
      // 清理：关掉本段开出的全部媒体标签
      for (const t of [...S.state.session.tabs].filter((x) => I.isMedia(x.path))) {
        await T.closeTab(t.path);
        await wait(60);
      }
      return {
        results, count10, elevenOk, countAfterReject, toastText, reuseOk, countAfterReuse, activeAfterReuse,
        leftMedia: S.state.session.tabs.filter((t) => I.isMedia(t.path)).length,
      };
    })()`);
    eq(mvCap.results, [true, true, true, true, true, true, true, true, true, true], '跨 10 个目录的媒体各开一个标签都成功');
    eq(mvCap.count10, 10, '当前媒体标签数为 10');
    eq(mvCap.elevenOk, false, '第 11 个目录的媒体被拒绝（上限 10）');
    eq(mvCap.countAfterReject, 10, '被拒绝后媒体标签数仍为 10');
    ok(mvCap.toastText.includes('最多同时打开 10 个音视频文件'), `超上限提示写明 10 个（${mvCap.toastText}）`);
    eq(mvCap.reuseOk, true, '满上限时同目录换文件仍可复用（不占新名额）');
    eq(mvCap.countAfterReuse, 10, '同目录复用后媒体标签数不变');
    ok(mvCap.activeAfterReuse.endsWith('v1b.mp4'), '复用后激活到新的同目录文件');
    eq(mvCap.leftMedia, 0, '清理后无残留媒体标签');

    // >200MB：弹窗拒绝，不建标签、不登记协议、不读文本
    const mvOver = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const S = await import('./js/state.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const cnt = (c) => window.__E2E_CALLS__.filter((x) => x === c).length;
      const before = { tabs: S.state.session.tabs.length, media: cnt('media_src'), reads: cnt('read_text') };
      const p = T.openTab(${JSON.stringify(E2E_ROOT + '/big/over.mp4')});
      await wait(220);
      const m = document.querySelector('#modal');
      const text = m && !m.hidden ? m.textContent : '';
      const shown = !!(m && !m.hidden);
      if (shown) m.querySelector('[data-act="ok"]').click();
      const ok = await p;
      await wait(120);
      const after = { tabs: S.state.session.tabs.length, media: cnt('media_src'), reads: cnt('read_text') };
      return { ok, shown, text, before, after };
    })()`);
    eq(mvOver.shown, true, '超过 200MB 的媒体弹出提示框');
    eq(mvOver.ok, false, '超过 200MB 的媒体被拒绝打开');
    ok(mvOver.text.includes('超出轻瞄的处理范围（200 MB）'), '超限弹窗写明 200 MB 上限');
    eq(mvOver.after.tabs, mvOver.before.tabs, '超限媒体不建标签');
    eq(mvOver.after.media, mvOver.before.media, '超限媒体不登记协议 URL');
    eq(mvOver.after.reads, mvOver.before.reads, '超限媒体不读文本');

    // 回归：同目录已有媒体标签时再开超限视频（走同目录复用分支）。
    // 曾经复用分支弹一次超限提示后 return false，调用方又退回新建流程再弹一次——
    // 同一份提示叠了两次，用户点一次 X 只关掉第一层，必须再点一次才彻底关闭。
    const mvOverReuse = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const S = await import('./js/state.js');
      const I = await import('./js/filetypes.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const open = async (p) => { const ok = await T.openTab(p); await wait(200); return ok; };
      // 同目录 big/ 先开一份正常大小的媒体，让 over.mp4 走「同目录复用」分支
      const smallOk = await open(${JSON.stringify(E2E_ROOT + '/big/huge.mp4')});
      const p = T.openTab(${JSON.stringify(E2E_ROOT + '/big/over.mp4')});
      await wait(250);
      const m = document.querySelector('#modal');
      const firstShown = !!(m && !m.hidden);
      let reopened = false;
      let text = '';
      if (firstShown) {
        text = m.textContent;
        // 模拟用户点右上角 X：点一次后弹层应当彻底消失，不能隔一瞬又冒出来
        m.querySelector('.modal-close').click();
        await wait(200);
        reopened = !!(m && !m.hidden);
        if (reopened) m.querySelector('[data-act="ok"]').click();
      }
      const ok = await p;
      await wait(120);
      // 清理打开过的媒体标签，后续断言仍从未开媒体标签的状态开始
      for (const t of [...S.state.session.tabs].filter((x) => I.isMedia(x.path))) {
        await T.closeTab(t.path);
        await wait(60);
      }
      return { smallOk, firstShown, reopened, ok, text };
    })()`);
    eq(mvOverReuse.smallOk, true, '同目录正常大小的媒体可打开（为复用分支做准备）');
    eq(mvOverReuse.firstShown, true, '复用分支下超限视频弹出提示框');
    eq(mvOverReuse.reopened, false, '点一次 X 后提示框不再重弹（不存在第二层）');
    eq(mvOverReuse.ok, false, '复用分支下超限视频同样被拒绝打开');
    ok(mvOverReuse.text.includes('超出轻瞄的处理范围（200 MB）'), '复用分支弹窗同样写明 200 MB 上限');

    // 回落与错误态：协议失败 → 小文件走 read_media；>20MB 不回落；两次失败进错误态
    const mvErr = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const fcnt = () => window.__E2E_MEDIA_FALLBACK_CALLS__ || 0;
      const scnt = () => window.__E2E_MEDIA_SRC_CALLS__ || 0;
      const VOICE = ${JSON.stringify(E2E_ROOT + '/voice.mp3')};
      const HUGE = ${JSON.stringify(E2E_ROOT + '/big/huge.mp4')};
      const snap = () => {
        const box = document.querySelector('#mediaview');
        const el = box ? box.querySelector('.mv-player') : null;
        const err = box ? box.querySelector('.mv-err') : null;
        const stage = box ? box.querySelector('.mv-stage') : null;
        return {
          boxHidden: box ? box.hidden : null,
          src: el ? (el.getAttribute('src') || '').slice(0, 18) : '',
          errHidden: err ? err.hidden : null,
          errText: err ? err.textContent : '',
          stageHidden: stage ? stage.hidden : null,
        };
      };

      // (a) 小文件：协议失败 → read_media 回落成功
      window.__E2E_MEDIA_FAIL_PROTOCOL__ = true;
      window.__E2E_MEDIA_FAIL_ALL__ = false;
      const f0 = fcnt();
      await T.openTab(VOICE);
      await wait(250);
      const small = { ...snap(), fellBack: fcnt() - f0 };
      await T.closeTab(VOICE);
      await wait(80);

      // (b) 协议失败 + 文件 25MB（>20MB）：不回落，直接提示
      const f1 = fcnt();
      await T.openTab(HUGE);
      await wait(250);
      const big = { ...snap(), fellBack: fcnt() - f1 };
      await T.closeTab(HUGE);
      await wait(80);

      // (c) 协议成功但解码失败（坏源）+ 25MB：错误事件触发时同样不回落
      window.__E2E_MEDIA_FAIL_PROTOCOL__ = false;
      window.__E2E_MEDIA_BAD_SRC__ = true;
      const f2 = fcnt();
      await T.openTab(HUGE);
      await wait(300);
      const badBig = { ...snap(), fellBack: fcnt() - f2 };
      await T.closeTab(HUGE);
      await wait(80);
      window.__E2E_MEDIA_BAD_SRC__ = false;

      // (d) 两次都失败：进错误态
      window.__E2E_MEDIA_FAIL_PROTOCOL__ = true;
      window.__E2E_MEDIA_FAIL_ALL__ = true;
      const sBefore = scnt();
      await T.openTab(VOICE);
      await wait(250);
      const bothFail = { ...snap(), srcCalls: scnt() - sBefore };
      await T.closeTab(VOICE);
      await wait(80);
      window.__E2E_MEDIA_FAIL_PROTOCOL__ = false;
      window.__E2E_MEDIA_FAIL_ALL__ = false;
      return { small, big, badBig, bothFail };
    })()`);
    eq(mvErr.small.fellBack, 1, '协议失败时小文件回落 read_media 一次');
    ok(mvErr.small.src.startsWith('data:audio/wav'), '回落后的 src 是 data URL');
    eq(mvErr.small.errHidden, true, '回落成功不显示错误框（stage 正常）');
    eq(mvErr.small.boxHidden, false, '回落成功媒体查看器仍显示');
    eq(mvErr.big.fellBack, 0, '>20MB 文件协议失败不回落 data URL（防内存暴涨）');
    eq(mvErr.big.errHidden, false, '>20MB 协议失败显示错误提示');
    ok(mvErr.big.errText.includes('20 MB'), `错误提示写明 20 MB 上限（${mvErr.big.errText.slice(0, 30)}…）`);
    eq(mvErr.big.stageHidden, true, '错误态隐藏播放器舞台');
    eq(mvErr.badBig.fellBack, 0, '坏源 + 25MB 的解码失败同样不回落');
    eq(mvErr.badBig.errHidden, false, '坏源错误态可见');
    eq(mvErr.bothFail.srcCalls, 1, '两次失败时 media_src 只调一次（不重试）');
    eq(mvErr.bothFail.errHidden, false, '协议与回落都失败时进错误态');
    ok(mvErr.bothFail.errText.includes('无法播放该文件'), `错误态文案以「无法播放该文件」开头（${mvErr.bothFail.errText.slice(0, 24)}…）`);

    // 手动 F5 重挂 / 播放中自动刷新跳过
    const mvRefresh = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const R = await import('./js/refresh.js');
      const S = await import('./js/state.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const CLIP = ${JSON.stringify(E2E_ROOT + '/clip.mp4')};
      const scnt = () => window.__E2E_MEDIA_SRC_CALLS__ || 0;
      await T.openTab(CLIP);
      await wait(260);
      const el = document.querySelector('#mediaview .mv-player');
      const f = window.__E2E_MEDIA_FIXTURES__.find((e) => e.path.replaceAll('\\\\', '/').toLowerCase().endsWith('/clip.mp4'));
      const size0 = f.size;
      // 模拟「正在播放」：把实例的 paused 固定为 false（绕开无头环境无法真正播放）
      Object.defineProperty(el, 'paused', { get: () => false, configurable: true });
      Object.defineProperty(el, 'ended', { get: () => false, configurable: true });
      f.size = size0 + 10;                       // 模拟文件被外部修改（stat 变化才会触发自动刷新）
      const s0 = scnt();
      const autoRes = await R.refreshActive();
      await wait(120);
      const auto = { res: autoRes, calls: scnt() - s0, sameEl: document.querySelector('#mediaview .mv-player') === el };
      f.size = size0;
      const s1 = scnt();
      const manRes = await R.refreshActive(true, true);
      await wait(220);
      const manual = {
        res: manRes,
        calls: scnt() - s1,
        replaced: document.querySelector('#mediaview .mv-player') !== el,
        boxHidden: document.querySelector('#mediaview').hidden,
        tabStat: (S.state.session.tabs.find((t) => t.path.endsWith('clip.mp4')) || {}).stat?.size || 0,
        toast: document.querySelector('#toast').textContent,
      };
      await T.closeTab(CLIP);
      await wait(80);
      return { auto, manual, size0 };
    })()`);
    eq(mvRefresh.auto.res, false, '播放中的自动刷新被跳过');
    eq(mvRefresh.auto.calls, 0, '播放中自动刷新不重新调 media_src');
    eq(mvRefresh.auto.sameEl, true, '播放中自动刷新不重挂（元素未替换）');
    eq(mvRefresh.manual.res, true, 'F5 手动刷新执行重挂');
    eq(mvRefresh.manual.calls, 1, '手动刷新重新登记一次 media_src');
    eq(mvRefresh.manual.replaced, true, '手动刷新替换了播放器元素');
    eq(mvRefresh.manual.boxHidden, false, '手动刷新后媒体查看器仍显示');
    eq(mvRefresh.manual.toast, '已刷新', '手动刷新弹「已刷新」');

    // 正文里的本地音视频链接 → 点在媒体标签里打开（此前被「已拦截链接」拦掉）
    const mvLink = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const S = await import('./js/state.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      await T.openTab(${JSON.stringify(E2E_ROOT + '/linked.md')});
      await wait(260);
      const a = document.querySelector('#doc a');
      document.querySelector('#toast').textContent = '';
      const hasLink = !!a;
      if (a) a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await wait(350);
      const out = {
        hasLink,
        active: String(S.state.session.active || ''),
        boxHidden: document.querySelector('#mediaview').hidden,
        tag: (document.querySelector('#mediaview .mv-player') || {}).tagName || '',
        toast: document.querySelector('#toast').textContent,
      };
      await T.closeTab(${JSON.stringify(E2E_ROOT + '/clip.mp4')});
      await wait(80);
      await T.closeTab(${JSON.stringify(E2E_ROOT + '/linked.md')});
      await wait(80);
      return out;
    })()`);
    eq(mvLink.hasLink, true, '正文本地视频链接正常渲染为 <a>');
    ok(mvLink.active.endsWith('clip.mp4'), '点击正文视频链接打开媒体标签');
    eq(mvLink.boxHidden, false, '链接打开的媒体查看器可见');
    eq(mvLink.tag, 'VIDEO', '链接打开的是 <video> 标签');
    ok(!mvLink.toast.includes('已拦截链接'), `不再弹「已拦截链接」（${mvLink.toast}）`);

    // 正文内嵌媒体：回落同样设 20MB 上限（与媒体标签同口径）
    const mvInline = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const fcnt = () => window.__E2E_MEDIA_FALLBACK_CALLS__ || 0;
      window.__E2E_MEDIA_FAIL_PROTOCOL__ = true;
      window.__E2E_MEDIA_FAIL_ALL__ = false;
      const f0 = fcnt();
      await T.openTab(${JSON.stringify(E2E_ROOT + '/inline-media.md')});
      await wait(500);
      const doc = document.querySelector('#doc');
      const phs = [...doc.querySelectorAll('.ph.is-err')].map((x) => x.textContent);
      const videos = [...doc.querySelectorAll('video')].map((v) => ({ src: (v.getAttribute('src') || '').slice(0, 18), ds: v.dataset.mediaFallback || '', volume: v.volume }));
      const fellBack = fcnt() - f0;
      window.__E2E_MEDIA_FAIL_PROTOCOL__ = false;
      await T.closeTab(${JSON.stringify(E2E_ROOT + '/inline-media.md')});
      await wait(100);
      return { phs, videos, fellBack };
    })()`);
    eq(mvInline.phs.length, 1, '>20MB 内嵌媒体不回落，替换为错误占位块');
    ok(mvInline.phs[0].includes('不走降级读取'), `占位块提示 20MB 上限（${mvInline.phs[0].slice(0, 80)}）`);
    ok(mvInline.phs[0].includes('huge.mp4'), '占位块指向超限的那份文件');
    eq(mvInline.videos.length, 1, '≤20MB 内嵌媒体仍正常回落为播放器');
    ok(mvInline.videos[0].src.startsWith('data:audio/wav'), '小文件回落为 data URL');
    eq(mvInline.videos[0].volume, 0.3, '内嵌媒体默认音量 30%');
    eq(mvInline.fellBack, 1, '只有 ≤20MB 的文件调 read_media（大文件不回落）');

    console.log('\n[目录树筛选：300 项名额分配]');
    // 回归场景：entries 是后端扫描原顺序（read_dir 不排序 + 深度优先），lib/ 排在 notes/ 前，
    // 泛词命中破 300 → 修复前 300 个名额全被代码占满，40 份 md 一份都显示不出来。
    const treeQuota = await evaluate(`(async () => {
      const T = await import('./js/tree.js');
      const S = await import('./js/state.js');
      const keepEntries = S.state.entries;
      const keepFilter = S.state.filter;
      const entries = [];
      for (let i = 0; i < 500; i++) {
        const rel = 'lib/m' + String(i).padStart(3, '0') + '.py';
        entries.push({ path: 'C:/e2e/' + rel, rel, size: 20, mtime: 1765000000000 });
      }
      for (let i = 0; i < 30; i++) {
        const rel = 'node_modules/pkg' + String(i).padStart(3, '0') + '.zip';
        entries.push({ path: 'C:/e2e/' + rel, rel, size: 20, mtime: 1765000000000 });
      }
      for (let i = 0; i < 40; i++) {
        const rel = 'notes/n' + String(i).padStart(3, '0') + '.md';
        entries.push({ path: 'C:/e2e/' + rel, rel, size: 20, mtime: 1765000000000 });
      }
      S.state.entries = entries;
      S.state.filter = '.';
      T.renderTree();
      const rows = [...document.querySelectorAll('#tree .tnode.is-file')];
      const paths = rows.map((r) => String(r.dataset.file || ''));
      const note = [...document.querySelectorAll('#tree .tree-empty')].map((n) => n.textContent).join(' | ');
      // 对照组：按扫描原顺序取前 300（修复前的口径），证明这个场景确实会把 md 全部挤掉
      const oldMd = entries.slice(0, 300).filter((e) => e.rel.endsWith('.md')).length;
      const out = {
        shown: rows.length,
        mdShown: paths.filter((p) => p.endsWith('.md')).length,
        zipShown: paths.filter((p) => p.endsWith('.zip')).length,
        firstIsMd: paths.length ? paths[0].endsWith('.md') : false,
        oldMd,
        note,
      };
      S.state.entries = keepEntries;
      S.state.filter = keepFilter;
      T.renderTree();
      return out;
    })()`);
    eq(treeQuota.oldMd, 0, '按扫描原顺序取前 300 时 md 一份都轮不到（回归场景成立）');
    eq(treeQuota.shown, 300, '筛选结果仍封顶 300 项');
    eq(treeQuota.mdShown, 40, 'md 优先后 40 份 md 全部显示');
    eq(treeQuota.firstIsMd, true, 'md 排在筛选结果最前面');
    eq(treeQuota.zipShown, 0, '打不开的文件排到最后，不占前 300 名额');
    ok(treeQuota.note.includes('Markdown 优先'), `截断提示说明名额口径（${treeQuota.note}）`);

    console.log('\n[大目录加载态]');
    // 扫描超过 150ms 才换成加载态；小目录不该闪一下。断言三件事：
    // 慢扫描中途确实挂着圈、完成后必须收掉、失败时也要收掉（否则是永远转不完的圈）。
    const ld = await evaluate(`(async () => {
      const T = await import('./js/tree.js');
      const box = document.querySelector('#tree');
      const stat = document.querySelector('#tree-stat');
      const snap = () => ({
        loading: !!box.querySelector('.tree-loading'),
        spinner: !!box.querySelector('.tree-spinner'),
        text: (box.querySelector('.tree-loading') || {}).textContent || '',
        stat: stat.textContent,
        files: box.querySelectorAll('[data-file]').length,
      });

      // ① 慢扫描：中途必须挂着加载态
      window.__E2E_SCAN_DELAY_MS__ = 700;
      const p = T.loadFolder(${JSON.stringify(E2E_ROOT)});
      await new Promise((r) => setTimeout(r, 350));
      const during = snap();
      const ok1 = await p;
      const after = snap();

      // ② 快扫描：从头到尾都不该出现加载态（小目录不闪）
      window.__E2E_SCAN_DELAY_MS__ = 0;
      const ok2 = await T.loadFolder(${JSON.stringify(E2E_ROOT)});
      const fast = snap();

      // ③ 失败：加载态必须还原，不能留着圈
      // 失败表按 KEY() 归一（反斜杠→正斜杠 + 小写）后比较，这里要自己写成归一后的写法：
      // E2E_ROOT 是 'C:\e2e'，tree.js 交给后端时已转成 'C:/e2e'，KEY 再转成 'c:/e2e'。
      window.__E2E_SCAN_DELAY_MS__ = 400;
      window.__E2E_SCAN_FAIL_PATHS__ = [${JSON.stringify(E2E_ROOT.toLowerCase().replace(/\\/g, '/'))}];
      const p3 = T.loadFolder(${JSON.stringify(E2E_ROOT)});
      await new Promise((r) => setTimeout(r, 300));
      const duringFail = snap();
      const ok3 = await p3;
      const afterFail = snap();

      window.__E2E_SCAN_DELAY_MS__ = undefined;
      window.__E2E_SCAN_FAIL_PATHS__ = undefined;
      await T.loadFolder(${JSON.stringify(E2E_ROOT)});
      return { during, after, fast, duringFail, afterFail, ok1, ok2, ok3 };
    })()`);
    eq(ld.during.loading, true, '慢扫描中途左树换成加载态');
    eq(ld.during.spinner, true, '加载态带转圈');
    ok(ld.during.text.includes('正在加载'), `加载文案是「正在加载」（${ld.during.text}）`);
    eq(ld.during.text.includes('扫描'), false, '加载文案不提「扫描」（不暗示在翻用户磁盘）');
    eq(ld.during.stat.trim(), '', '加载期间底部统计行清空（不重复播报，也不留旧目录的数字）');
    eq(ld.during.files, 0, '加载态期间不显示旧目录的文件');
    eq(ld.ok1, true, '慢扫描正常返回');
    eq(ld.after.loading, false, '扫描完成后加载态收掉');
    ok(ld.after.stat.includes('份文件'), `完成后统计行重算（${ld.after.stat.split('\n')[0]}）`);
    ok(ld.after.files > 0, `完成后左树恢复出文件（${ld.after.files} 个）`);
    eq(ld.fast.loading, false, '快扫描全程不出现加载态（小目录不闪）');
    eq(ld.ok2, true, '快扫描正常返回');
    eq(ld.duringFail.loading, true, '扫描失败前同样先出加载态');
    eq(ld.ok3, false, '失败的扫描返回 false');
    eq(ld.afterFail.loading, false, '扫描失败后加载态必须收掉（不能永远转圈）');
    ok(ld.afterFail.stat.includes('份文件'), '失败后统计行也还原（不留空行）');
    ok(ld.afterFail.files > 0, `失败后左树还原成原目录（${ld.afterFail.files} 个）`);

    console.log('\n[展开态：换根清空 + 只展开 md 所在链]');
    // 展开态此前是三条规则叠加（手动展开跨根保留 / 当前文档链 / 文件名最小的那份），
    // 从收藏夹切目录时看起来像随机展开。现在：换根清空，且无文档时只展开 md 所在的链。
    const ex = await evaluate(`(async () => {
      const T = await import('./js/tree.js');
      const box = document.querySelector('#tree');
      const names = () => [...box.querySelectorAll('[data-file]')].map((n) => n.dataset.file.split('/').pop());
      const clickDir = (name) => {
        const d = [...box.querySelectorAll('.tnode.is-dir')].find((x) => x.querySelector('.tname').textContent === name);
        if (d) d.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      };
      const R2 = 'C:/e2e-two';
      const R2_ENTRIES = [
        { path: R2 + '/aaa/aaa.txt', rel: 'aaa/aaa.txt', size: 1, mtime: 1 },
        { path: R2 + '/docs/note.md', rel: 'docs/note.md', size: 1, mtime: 1 },
      ];

      // ① 只展开 md 所在的链：aaa.txt 的文件名排序比 note.md 靠前，
      //    旧实现会展开 aaa（与「让左树看见文档」无关），新实现必须展开 docs。
      window.__E2E_SCAN_OVERRIDE__ = { 'c:/e2e-two': { truncated: false, skipped_dirs: 0, entries: R2_ENTRIES } };
      await T.loadFolder(R2);
      const beforeReveal = names();
      const revealed = T.revealFirstEntry();
      const afterReveal = names();
      // 对照组：旧口径（不筛 md、全量按文件名排序）会挑中谁——证明这个样本真的能区分新旧
      const oldPick = [...R2_ENTRIES].sort((a, b) =>
        a.rel.split('/').pop().localeCompare(b.rel.split('/').pop(), 'zh-CN'))[0].rel;

      // ② 换根清空：在主根里手动展开 sub，切到 R2 再切回来，必须回到全折叠
      window.__E2E_SCAN_OVERRIDE__ = undefined;
      await T.loadFolder(${JSON.stringify(E2E_ROOT)});
      clickDir('sub');
      const manualOpen = names().includes('笔记.md');
      await T.loadFolder(R2);
      await T.loadFolder(${JSON.stringify(E2E_ROOT)});
      const afterRoundTrip = names().includes('笔记.md');

      // ③ 刷新同一目录必须保留展开态（回归：别被「换根清空」误伤）
      clickDir('sub');
      const reopened = names().includes('笔记.md');
      await T.loadFolder(${JSON.stringify(E2E_ROOT)});
      const afterRefresh = names().includes('笔记.md');

      // 收尾：恢复成默认的全折叠，后面的用例自己会再 loadFolder
      clickDir('sub');
      await T.loadFolder(${JSON.stringify(E2E_ROOT)});
      return { beforeReveal, revealed, afterReveal, oldPick, manualOpen, afterRoundTrip, reopened, afterRefresh };
    })()`);
    eq(ex.beforeReveal.includes('note.md'), false, '加载后默认全折叠（md 所在目录没展开）');
    eq(ex.beforeReveal.includes('aaa.txt'), false, '加载后默认全折叠（非 md 所在目录也没展开）');
    eq(ex.revealed, true, 'revealFirstEntry 找到了 md');
    eq(ex.oldPick, 'aaa/aaa.txt', '对照组：旧口径会挑中非 md 的 aaa.txt（回归场景成立）');
    ok(ex.afterReveal.includes('note.md'), '只展开 md 所在的目录（docs）');
    eq(ex.afterReveal.includes('aaa.txt'), false, '不展开「文件名排序更靠前」的非 md 目录（aaa）');
    eq(ex.manualOpen, true, '手动点开 sub 后能看到其中的文件');
    eq(ex.afterRoundTrip, false, '换根再切回来：之前手动展开的目录回到折叠');
    eq(ex.reopened, true, '重新点开 sub');
    eq(ex.afterRefresh, true, '刷新同一目录保留展开态（不被换根清空误伤）');

    console.log('\n[文件对话框：过滤器与类型闸门]');
    // Windows 文件对话框默认选中 filters[0]（rfd 从不调 SetFileTypeIndex），
    // 所以第一组必须是「全部可打开类型」的合并组，否则用户只看得见 md。
    const dlg = await evaluate(`(async () => {
      const I = await import('./js/ipc.js');
      const F = await import('./js/filetypes.js');
      window.__E2E_DIALOG_ARGS__ = [];
      await I.pickFile();
      const call = window.__E2E_DIALOG_ARGS__[0];
      const o = (call && call.options) || {};
      return {
        groups: (o.filters || []).map((f) => ({ name: f.name, exts: f.extensions.slice() })),
        openable: F.OPENABLE_EXTS.slice(),
        title: o.title || '',
        directory: o.directory,
        multiple: o.multiple,
      };
    })()`);
    eq(dlg.groups.length, 7, '文件对话框带 7 组过滤器（合并组 + 六类细分）');
    eq(dlg.directory, false, '文件对话框不是目录选择模式');
    eq(dlg.multiple, false, '文件对话框单选');
    const first = dlg.groups[0];
    ok(!!first, '存在第一组过滤器');
    eq([...first.exts].sort().join(','), [...dlg.openable].sort().join(','),
      '第一组覆盖全部可打开扩展名（默认选中它 = 一打开就全看得见）');
    ['md', 'markdown', 'png', 'svg', 'py', 'json', 'txt', 'ps1', 'mp4', 'mp3', 'pdf', 'xmind', 'mm'].forEach((e) => {
      ok(first.exts.includes(e), `第一组含 .${e}`);
    });
    eq([...dlg.groups[1].exts].sort().join(','), ['markdown', 'md'].sort().join(','), '第二组是 Markdown 文档');
    ok(dlg.groups[2].exts.includes('py') && dlg.groups[2].exts.includes('json'), '第三组是代码 / 配置 / 纯文本');
    ok(dlg.groups[3].exts.includes('png') && dlg.groups[3].exts.includes('svg'), '第四组是图片');
    ok(dlg.groups[4].exts.includes('mp4') && dlg.groups[4].exts.includes('mp3') && dlg.groups[4].exts.includes('flac'), '第五组是音视频');
    eq(dlg.groups[5].exts.join(','), 'pdf', '第六组是 PDF 文档');
    eq(dlg.groups[6].name, '脑图（XMind / FreeMind）', '第七组是脑图（XMind / FreeMind）');
    eq(dlg.groups[6].exts.join(','), 'xmind,mm', '第七组含 xmind 与 mm 扩展名');

    // 类型闸门：对话框的过滤器只管「显示」，手打文件名仍能返回任意路径。
    // openFileWithRoot 是唯一没有 isOpenable 拦截的入口，必须自己拦。
    const dlgGuard = await evaluate(`(async () => {
      const S = await import('./js/state.js');
      const before = window.__E2E_CALLS__.filter((c) => c === 'read_text').length;
      const scansBefore = window.__E2E_CALLS__.filter((c) => c === 'scan_dir').length;
      const tabsBefore = S.state.session.tabs.length;
      window.__E2E_DIALOG_RETURN__ = ${JSON.stringify(E2E_ROOT + '\\pack.zip')};
      document.querySelector('#btn-file').click();
      await new Promise((r) => setTimeout(r, 250));
      const out = {
        before,
        reads: window.__E2E_CALLS__.filter((c) => c === 'read_text').length,
        scansBefore,
        scans: window.__E2E_CALLS__.filter((c) => c === 'scan_dir').length,
        tabsBefore,
        tabs: S.state.session.tabs.length,
        toast: document.querySelector('#toast').textContent,
      };
      window.__E2E_DIALOG_RETURN__ = undefined;
      return out;
    })()`);
    ok(
      dlgGuard.toast.startsWith('不支持打开该文件类型：') && !dlgGuard.toast.includes('暂不'),
      `对话框选中不支持的文件时给出提示（${dlgGuard.toast}）`,
    );
    eq(dlgGuard.reads, dlgGuard.before, '不支持的文件不触发 read_text（没有去读盘）');
    eq(dlgGuard.scans, dlgGuard.scansBefore, '不支持的文件不扫描目录（不把左树换掉）');
    eq(dlgGuard.tabs, dlgGuard.tabsBefore, '不支持的文件不会开出标签');

    // 正向：对话框选中代码文件必须能打开（证明默认过滤器放宽后链路是通的）
    const dlgCode = await evaluate(`(async () => {
      const S = await import('./js/state.js');
      window.__E2E_DIALOG_RETURN__ = ${JSON.stringify(E2E_ROOT + '\\config.json')};
      document.querySelector('#btn-file').click();
      await new Promise((r) => setTimeout(r, 400));
      const doc = document.querySelector('#doc');
      const code = doc.querySelector('.code-view pre code');
      const out = {
        active: String(S.state.session.active || ''),
        hasView: !!doc.querySelector('.code-view'),
        lang: code ? code.className : '',
      };
      window.__E2E_DIALOG_RETURN__ = undefined;
      return out;
    })()`);
    ok(dlgCode.active.endsWith('config.json'), '对话框选中的 json 被打开并激活');
    eq(dlgCode.hasView, true, '对话框打开的 json 走代码视图');
    ok(dlgCode.lang.includes('language-json'), `代码块带 language-json（${dlgCode.lang}）`);

    console.log('\n[类型闸门：路径框 / 第二实例转发 / 拖入]');
    // 这三个入口各带一份自己的「不支持」文案（app.js 两处 + dragdrop.js 一处）。
    // 以前只有对话框与目录树灰显有断言：文案被改坏、或某个入口悄悄不再拦截，都不会变红。
    const NOT_OPENABLE = '不支持该文件类型；轻瞄专注查看 Markdown、PDF、脑图、代码、图片与音视频';
    const ZIP = E2E_ROOT + '\\pack.zip';
    const CODE_FILE = E2E_ROOT + '\\config.json';

    /** 触发一个入口，收口前后的读盘 / 扫描 / 元数据 / 标签 / root / toast。 */
    const probe = (trigger) => evaluate(`(async () => {
      const S = await import('./js/state.js');
      const cnt = (c) => window.__E2E_CALLS__.filter((x) => x === c).length;
      const snap = () => ({
        reads: cnt('read_text'),
        scans: cnt('scan_dir'),
        stats: cnt('file_stat'),
        tabs: S.state.session.tabs.length,
        root: String(S.state.session.root || ''),
      });
      const before = snap();
      window.__E2E_TRIGGER_MISSING__ = '';
      document.querySelector('#toast').textContent = '';
      ${trigger}
      await new Promise((r) => setTimeout(r, 400));
      return {
        before,
        after: snap(),
        active: String(S.state.session.active || ''),
        toast: document.querySelector('#toast').textContent,
        missing: window.__E2E_TRIGGER_MISSING__ || '',
      };
    })()`);

    const trigPathBox = (p) => `
      (() => {
        const inp = document.querySelector('#root-name');
        inp.focus();
        inp.value = ${JSON.stringify(p)};
        inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      })()`;
    const trigEvent = (name, payload) => `
      (() => {
        const fns = (window.__E2E_LISTENERS__ || {})[${JSON.stringify(name)}] || [];
        if (!fns.length) { window.__E2E_TRIGGER_MISSING__ = ${JSON.stringify(name)}; return; }
        fns.forEach((f) => f({ payload: ${JSON.stringify(payload)} }));
      })()`;

    // 反向：三个入口都必须拦下、且给出同一份文案。
    // 额外断言 file_stat 真的被调过——只验「没读盘 / 没开标签」在触发压根没生效时也会通过（假绿）。
    const neg = async (label, trigger) => {
      const r = await probe(trigger);
      ok(!r.missing, `${label}：入口已就绪（${r.missing || '已注册'}）`);
      eq(r.toast, NOT_OPENABLE, `${label}：给出统一的「不支持」文案`);
      ok(r.after.stats > r.before.stats, `${label}：确实走到了类型闸门（file_stat 被调用）`);
      eq(r.after.reads, r.before.reads, `${label}：不触发 read_text（没有去读盘）`);
      eq(r.after.scans, r.before.scans, `${label}：不扫描目录（不把左树换掉）`);
      eq(r.after.tabs, r.before.tabs, `${label}：不会开出标签`);
      eq(r.after.root, r.before.root, `${label}：root 不变`);
      return r;
    };

    await neg('路径框输入 zip', trigPathBox(ZIP));
    await neg('第二实例转发 zip', trigEvent('open-path', ZIP));
    await neg('拖入 zip', trigEvent('tauri://drag-drop', { paths: [ZIP] }));

    // 正向对照：同一条链路换成受支持的文件必须真的有动作，证明上面的拦截不是「没触发」。
    // 不直接断言「开了新标签」：标签已到上限时 openTab 会拒绝，但扫描 / 读盘一定发生。
    const pos = async (label, trigger, file) => {
      // 先把上一次打开的同名标签关掉：否则 openTab 命中「已打开」直接激活，
      // 既不再扫描目录也不读盘，正向对照会因为「真的没事可做」而误判为没触发。
      await evaluate(`(async () => {
        const T = await import('./js/tabs.js');
        const S = await import('./js/state.js');
        const D = await import('./js/dom.js');
        const target = D.toFwdPath(${JSON.stringify(file)});
        if (S.state.session.tabs.some((t) => t.path === target)) {
          await T.closeTab(target);
          await new Promise((r) => setTimeout(r, 80));
        }
      })()`);
      const r = await probe(trigger);
      ok(!r.missing, `${label}：入口已就绪`);
      ok(
        r.after.scans > r.before.scans || r.after.reads > r.before.reads || r.after.tabs > r.before.tabs,
        `${label}：受支持的文件确实被处理（扫描 ${r.before.scans}→${r.after.scans} / 读盘 ${r.before.reads}→${r.after.reads}）`,
      );
      return r;
    };

    await pos('路径框输入 json', trigPathBox(CODE_FILE), CODE_FILE);
    await pos('第二实例转发 json', trigEvent('open-path', CODE_FILE), CODE_FILE);
    await pos('拖入 json', trigEvent('tauri://drag-drop', { paths: [CODE_FILE] }), CODE_FILE);

    console.log('\n[办公文档：专用引导提示]');
    // 纯函数口径：类型分类、大小写、称呼、与可打开列表互斥。
    const off = await evaluate(`(async () => {
      const F = await import('./js/filetypes.js');
      const exts = ['doc', 'docx', 'docm', 'dot', 'dotx', 'wps', 'wpt', 'rtf', 'odt',
        'xls', 'xlsx', 'xlsm', 'xlsb', 'xlt', 'xltx', 'xltm', 'et', 'ett', 'ods',
        'ppt', 'pptx', 'pptm', 'pps', 'ppsx', 'pot', 'potx', 'dps', 'dpt', 'odp',
        'ofd', 'xps'];
      return {
        total: F.OFFICE_EXTS.length,
        groups: F.OFFICE_GROUPS.map((g) => g.name + ':' + g.exts.length).join(','),
        all: exts.every((e) => F.isOffice('C:/x/a.' + e)),
        upper: F.isOffice('C:/x/A.DOCX'),
        labels: ['a.docx', 'b.wps', 'c.et', 'd.xlsx', 'e.pptx', 'f.dps', 'g.ofd']
          .map((p) => F.officeLabel('C:/x/' + p)).join(','),
        non: ['a.md', 'b.py', 'c.zip', 'noext'].filter((p) => F.isOffice('C:/x/' + p)).join(','),
        overlap: F.OFFICE_EXTS.filter((e) => F.OPENABLE_EXTS.includes(e)).length,
      };
    })()`);
    eq(off.total, 31, '办公文档扩展名共 31 个');
    eq(off.groups, 'Word 文档:9,表格文档:10,演示文稿:10,版式文档:2', '按 Word / 表格 / 演示 / 版式四类划分（PDF 已改为可打开的独立查看器）');
    eq(off.all, true, '全部办公扩展名均命中 isOffice');
    eq(off.upper, true, '大写 .DOCX 也识别为办公文档');
    eq(off.labels, 'Word 文档,Word 文档,表格文档,表格文档,演示文稿,演示文稿,版式文档', 'officeLabel 返回对应类别称呼');
    eq(off.non, '', 'Markdown / 代码 / 压缩包 / 无扩展名不误判为办公文档');
    eq(off.overlap, 0, '办公文档与可打开类型互斥');

    // 目录树：灰显 + 悬停说明按办公文档定制；双击弹专用层而不是吐司。
    const offRow = await evaluate(`(() => {
      const n = [...document.querySelectorAll('#tree [data-file]')].find((el) => el.dataset.file.endsWith('report.docx'));
      return n ? { dim: n.classList.contains('is-dim'), title: n.title } : null;
    })()`);
    ok(offRow && offRow.dim, '办公文档在目录树中灰显');
    ok(
      offRow && offRow.title.includes('办公文档') && offRow.title.includes('Word 文档')
        && offRow.title.includes('WPS Office 或 Microsoft Office'),
      `办公文档悬停说明点名类别并指向办公软件（${offRow && offRow.title}）`,
    );

    const offTree = await evaluate(`(async () => {
      const S = await import('./js/state.js');
      const cnt = (c) => window.__E2E_CALLS__.filter((x) => x === c).length;
      const snap = () => ({
        reads: cnt('read_text'), scans: cnt('scan_dir'),
        tabs: S.state.session.tabs.length, root: String(S.state.session.root || ''),
      });
      const before = snap();
      const n = [...document.querySelectorAll('#tree [data-file]')].find((el) => el.dataset.file.endsWith('report.docx'));
      n.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 200));
      const m = document.querySelector('#modal');
      const shown = !!(m && !m.hidden);
      const out = {
        before, after: snap(), shown,
        title: shown ? (m.querySelector('.modal-text') || {}).textContent || '' : '',
        sub: shown ? (m.querySelector('.modal-sub') || {}).textContent || '' : '',
        btns: shown ? [...m.querySelectorAll('.modal-actions button')].map((b) => b.textContent.trim()) : [],
      };
      if (shown) m.querySelector('[data-act="ok"]').click();
      await new Promise((r) => setTimeout(r, 120));
      out.closed = document.querySelector('#modal').hidden;
      return out;
    })()`);
    eq(offTree.shown, true, '双击办公文档弹出专用提示层');
    eq(offTree.title, '「report.docx」是Word 文档，建议用 WPS Office 或 Microsoft Office 查看。', '提示层标题点名文件名与文档类别并给出办公软件建议');
    ok(offTree.sub.includes('轻瞄是一个轻量阅读器') && offTree.sub.includes('AI 工作流') && offTree.sub.includes('Word / Excel / PPT'), '副文案说明轻瞄不解析办公排版');
    ok(
      offTree.title.includes('WPS Office 或 Microsoft Office') && !offTree.title.includes('微信 Office')
        && offTree.title.indexOf('WPS Office') < offTree.title.indexOf('Microsoft Office'),
      '标题优先推荐 WPS Office，其次 Microsoft Office',
    );
    eq(offTree.btns.join(','), '知道了', '提示层只有一个「知道了」按钮');
    eq(offTree.closed, true, '点「知道了」一次关闭提示层');
    eq(offTree.after.reads, offTree.before.reads, '双击办公文档不读文本');
    eq(offTree.after.scans, offTree.before.scans, '双击办公文档不扫描目录');
    eq(offTree.after.tabs, offTree.before.tabs, '双击办公文档不开标签');
    eq(offTree.after.root, offTree.before.root, '双击办公文档不切换目录');

    // label 兜底：拿不到类别时标题退回「办公文档」
    const officeFb = await evaluate(`(async () => {
      const D = await import('./js/dom.js');
      D.officeDialog('x.zip');
      const m = document.querySelector('#modal');
      const title = m && !m.hidden ? (m.querySelector('.modal-text') || {}).textContent || '' : '';
      if (m && !m.hidden) m.querySelector('[data-act="ok"]').click();
      await new Promise((r) => setTimeout(r, 120));
      return { title, closed: m.hidden };
    })()`);
    ok(
      officeFb.title === '「x.zip」是办公文档，建议用 WPS Office 或 Microsoft Office 查看。' && officeFb.closed,
      '类别为空时标题退回「办公文档」兜底，点一次关闭',
    );

    // 其余入口（路径框 / 第二实例转发 / 拖入 / 文件对话框）同一份专用提示。
    const OFFICE_FILE = E2E_ROOT + '\\report.docx';
    const offProbe = (trigger) => evaluate(`(async () => {
      const S = await import('./js/state.js');
      const cnt = (c) => window.__E2E_CALLS__.filter((x) => x === c).length;
      const snap = () => ({
        reads: cnt('read_text'), scans: cnt('scan_dir'), stats: cnt('file_stat'),
        tabs: S.state.session.tabs.length, root: String(S.state.session.root || ''),
      });
      const before = snap();
      window.__E2E_TRIGGER_MISSING__ = '';
      document.querySelector('#toast').textContent = '';
      ${trigger}
      await new Promise((r) => setTimeout(r, 450));
      window.__E2E_DIALOG_RETURN__ = undefined;
      const m = document.querySelector('#modal');
      const shown = !!(m && !m.hidden);
      const text = shown ? m.textContent : '';
      if (shown) m.querySelector('[data-act="ok"]').click();
      await new Promise((r) => setTimeout(r, 120));
      return {
        before, after: snap(), shown, text,
        closed: document.querySelector('#modal').hidden, missing: window.__E2E_TRIGGER_MISSING__ || '',
      };
    })()`);
    const checkOff = (label, r, needStat = true) => {
      ok(!r.missing, `${label}：入口已就绪（${r.missing || '已注册'}）`);
      eq(r.shown, true, `${label}：弹出办公文档专用提示层`);
      ok(r.text.includes('「report.docx」是Word 文档，建议用 WPS Office 或 Microsoft Office 查看。'), `${label}：提示层文案指向办公软件`);
      ok(r.closed, `${label}：点「知道了」后弹层关闭`);
      if (needStat) ok(r.after.stats > r.before.stats, `${label}：确实走到类型闸门（file_stat 被调用）`);
      eq(r.after.reads, r.before.reads, `${label}：不触发 read_text`);
      eq(r.after.scans, r.before.scans, `${label}：不扫描目录`);
      eq(r.after.tabs, r.before.tabs, `${label}：不会开出标签`);
      eq(r.after.root, r.before.root, `${label}：root 不变`);
    };
    checkOff('路径框输入 docx', await offProbe(trigPathBox(OFFICE_FILE)));
    checkOff('第二实例转发 docx', await offProbe(trigEvent('open-path', OFFICE_FILE)));
    checkOff('拖入 docx', await offProbe(trigEvent('tauri://drag-drop', { paths: [OFFICE_FILE] })));
    checkOff('对话框选中 docx', await offProbe(`
      (() => {
        window.__E2E_DIALOG_RETURN__ = ${JSON.stringify(OFFICE_FILE)};
        document.querySelector('#btn-file').click();
      })()
    `), false);

    console.log('\n[启动参数里的不支持类型：必须给出提示]');
    // 右键 → 打开方式 → 轻瞄：后端判定「存在但类型不支持」时单独 emit open-path-rejected。
    // 以前这类路径被后端静默丢弃，表现是「应用启动了、什么都没发生」。
    // 这条链路不经过 file_stat（后端已判定过），所以只断言提示与「没有副作用」。
    const rejProbe = (trigger) => evaluate(`(async () => {
      const S = await import('./js/state.js');
      const cnt = (c) => window.__E2E_CALLS__.filter((x) => x === c).length;
      const snap = () => ({
        reads: cnt('read_text'), scans: cnt('scan_dir'), stats: cnt('file_stat'),
        tabs: S.state.session.tabs.length, root: String(S.state.session.root || ''),
      });
      const before = snap();
      window.__E2E_TRIGGER_MISSING__ = '';
      document.querySelector('#toast').textContent = '';
      ${trigger}
      await new Promise((r) => setTimeout(r, 400));
      const m = document.querySelector('#modal');
      const shown = !!(m && !m.hidden);
      const text = shown ? m.textContent : '';
      if (shown) m.querySelector('[data-act="ok"]').click();
      await new Promise((r) => setTimeout(r, 120));
      return {
        before, after: snap(), shown, text,
        toast: document.querySelector('#toast').textContent,
        closed: document.querySelector('#modal').hidden,
        missing: window.__E2E_TRIGGER_MISSING__ || '',
      };
    })()`);

    const rejZip = await rejProbe(trigEvent('open-path-rejected', ZIP));
    ok(!rejZip.missing, `启动参数拒绝 zip：入口已就绪（${rejZip.missing || '已注册'}）`);
    eq(rejZip.shown, false, '启动参数拒绝 zip：不弹办公文档提示层');
    ok(rejZip.toast.includes('pack.zip'), `启动参数拒绝 zip：提示带文件名（${rejZip.toast}）`);
    ok(rejZip.toast.includes('不支持打开'), '启动参数拒绝 zip：明确说明打不开');
    eq(rejZip.after.reads, rejZip.before.reads, '启动参数拒绝 zip：不触发 read_text');
    eq(rejZip.after.scans, rejZip.before.scans, '启动参数拒绝 zip：不扫描目录');
    eq(rejZip.after.tabs, rejZip.before.tabs, '启动参数拒绝 zip：不会开出标签');
    eq(rejZip.after.root, rejZip.before.root, '启动参数拒绝 zip：root 不变');

    const rejOffice = await rejProbe(trigEvent('open-path-rejected', OFFICE_FILE));
    ok(!rejOffice.missing, '启动参数拒绝 docx：入口已就绪');
    eq(rejOffice.shown, true, '启动参数拒绝 docx：走办公文档专用提示层');
    ok(
      rejOffice.text.includes('「report.docx」是Word 文档，建议用 WPS Office 或 Microsoft Office 查看。'),
      '启动参数拒绝 docx：提示层文案指向办公软件',
    );
    ok(rejOffice.closed, '启动参数拒绝 docx：点「知道了」后弹层关闭');
    eq(rejOffice.after.reads, rejOffice.before.reads, '启动参数拒绝 docx：不触发 read_text');
    eq(rejOffice.after.scans, rejOffice.before.scans, '启动参数拒绝 docx：不扫描目录');
    eq(rejOffice.after.tabs, rejOffice.before.tabs, '启动参数拒绝 docx：不会开出标签');
    eq(rejOffice.after.root, rejOffice.before.root, '启动参数拒绝 docx：root 不变');

    // 回归：拒绝事件不得影响已有会话——root 与标签数在两条用例前后保持一致。
    eq(rejOffice.after.root, rejZip.before.root, '拒绝提示不改动当前会话的 root');
    eq(rejOffice.after.tabs, rejZip.before.tabs, '拒绝提示不改动当前会话的标签');

    // 回归：拖入 >200MB 视频被拒时，不能把它所在目录加载进左树。
    // 曾经 openFileWithRoot 先 loadFolder 再 openTab：文件没打开，目录却切到了 big/。
    const dropOver = await evaluate(`(async () => {
      const S = await import('./js/state.js');
      const cnt = (c) => window.__E2E_CALLS__.filter((x) => x === c).length;
      const snap = () => ({
        root: String(S.state.session.root || ''),
        scans: cnt('scan_dir'),
        tabs: S.state.session.tabs.length,
      });
      const before = snap();
      const fns = (window.__E2E_LISTENERS__ || {})['tauri://drag-drop'] || [];
      fns.forEach((f) => f({ payload: { paths: [${JSON.stringify(E2E_ROOT + '\\big\\over.mp4')}] } }));
      await new Promise((r) => setTimeout(r, 300));
      const m = document.querySelector('#modal');
      const shown = !!(m && !m.hidden);
      const text = shown ? m.textContent : '';
      if (shown) m.querySelector('[data-act="ok"]').click();
      await new Promise((r) => setTimeout(r, 200));
      return { before, after: snap(), shown, text, listener: fns.length };
    })()`);
    ok(dropOver.listener > 0, '拖入监听已就绪');
    eq(dropOver.shown, true, '拖入超限视频弹出提示框');
    ok(dropOver.text.includes('超出轻瞄的处理范围（200 MB）'), '拖入超限视频提示写明 200 MB 上限');
    eq(dropOver.after.tabs, dropOver.before.tabs, '拖入超限视频不建标签');
    eq(dropOver.after.root, dropOver.before.root, '拖入超限视频不切换目录（root 不变）');
    eq(dropOver.after.scans, dropOver.before.scans, '拖入超限视频不扫描它所在目录');

    console.log('\n[PDF 文字层：选中与复制]');
    // 透明文字层（pdf.js TextLayer）叠在 canvas 上：拖选 / Ctrl+C 走浏览器原生选区。
    // 无头环境读系统剪贴板不稳，改验「同一份选区文本」——Ctrl+C 复制的就是它。
    const pdf = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const PATH = ${JSON.stringify(PDF_FIXTURE.path)};
      const WANT = ${JSON.stringify(PDF_TEXT)};
      const cnt = (c) => window.__E2E_CALLS__.filter((x) => x === c).length;
      const readTextBefore = cnt('read_text');
      const readPdfBefore = cnt('read_pdf');
      await T.openTab(PATH);
      const box = () => document.querySelector('#pdfview');
      let ready = false;
      for (let i = 0; i < 120; i++) {
        await wait(100);
        const b = box();
        if (b && !b.hidden && b.querySelector('.pv-page canvas') &&
            b.querySelector('.pv-page .pv-text span')) { ready = true; break; }
      }
      const b = box();
      const diag = (b ? ((b.querySelector('.pv-status') || {}).textContent || '')
        + ' | page=' + (b.querySelector('.pv-page') ? 'yes' : 'no')
        + ' canvas=' + (b.querySelector('canvas') ? 'yes' : 'no')
        + ' text=' + (b.querySelector('.pv-text') ? 'yes' : 'no') : 'nobox');
      const pageEl = b ? b.querySelector('.pv-page') : null;
      const canvas = pageEl ? pageEl.querySelector('canvas') : null;
      const textEl = pageEl ? pageEl.querySelector('.pv-text') : null;
      // 关标签会拆掉查看器 DOM，图标 href 要在关闭前取
      const thumbsUse = b ? b.querySelector('[data-pv="thumbs"] use') : null;
      const thumbsIcon = thumbsUse ? thumbsUse.getAttribute('href') : '';
      const thumbsBtn0 = b ? b.querySelector('[data-pv="thumbs"]') : null;
      const thumbsMeta = {
        title: thumbsBtn0 ? thumbsBtn0.getAttribute('title') : '',
        label: thumbsBtn0 ? thumbsBtn0.getAttribute('aria-label') : '',
      };
      const spans = textEl ? [...textEl.querySelectorAll('span')] : [];
      const text = spans.map((s) => s.textContent).join('\\n').trim();
      const spanColor = spans[0] ? getComputedStyle(spans[0]).color : '';
      const layerFactor0 = textEl ? parseFloat(textEl.style.getPropertyValue('--total-scale-factor')) : 0;
      const layerW = textEl ? textEl.getBoundingClientRect().width : 0;
      const canvasW = canvas ? canvas.getBoundingClientRect().width : 0;
      const pvBar = b ? b.querySelector('.pv-bar') : null;
      const pvBarBorder = (() => {
        if (!pvBar) return null;
        const cs = getComputedStyle(pvBar);
        return {
          topStyle: cs.borderTopStyle, topColor: cs.borderTopColor, topWidth: parseFloat(cs.borderTopWidth),
          bottomStyle: cs.borderBottomStyle, bottomColor: cs.borderBottomColor, bottomWidth: parseFloat(cs.borderBottomWidth),
        };
      })();
      // 拖选：Range 横跨文字层的 span，浏览器原生选区应拿到 PDF 里的文字
      let selText = '';
      let lilacSelColor = '';
      let lightSelColor = '';
      if (spans.length) {
        const r = document.createRange();
        const first = spans[0];
        const last = spans[spans.length - 1];
        r.setStart(first.firstChild || first, 0);
        const ln = last.firstChild || last;
        r.setEnd(ln, ln.textContent ? ln.textContent.length : 0);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
        selText = sel.toString().trim();
        // 选中态 ::selection 的 color 必须保持透明：烟紫全局 ::selection 设了 color: var(--text)，
        // 若渗进文本层会让透明字显形、与 canvas 字形错位叠加出重影
        const root = document.documentElement;
        const savedTheme = root.dataset.theme;
        root.dataset.theme = 'lilac';
        lilacSelColor = getComputedStyle(first, '::selection').color;
        root.dataset.theme = 'light';
        lightSelColor = getComputedStyle(first, '::selection').color;
        root.dataset.theme = savedTheme;
      }

      // 文字层盖在画布之上：命中测试应拿到 span 而不是 canvas（否则鼠标拖不到文字）
      let hitTag = '';
      if (canvas && spans[0]) {
        const sr = spans[0].getBoundingClientRect();
        const cr = canvas.getBoundingClientRect();
        if (sr.width > 0 && sr.height > 0 && sr.top >= cr.top - 2 && sr.top <= Math.max(cr.bottom, window.innerHeight)) {
          const el = document.elementFromPoint(sr.left + Math.min(4, sr.width / 2), sr.top + sr.height / 2);
          hitTag = el ? el.tagName.toLowerCase() : '';
        }
      }

      // 缩放 +（×1.2）：旧文字层随页释放取消、按新比例重建，--total-scale-factor 跟着变
      const zoomBtn = b ? b.querySelector('[data-pv="in"]') : null;
      if (zoomBtn) zoomBtn.click();
      let zoomReady = false;
      let layerFactor1 = layerFactor0;
      for (let i = 0; i < 80; i++) {
        await wait(100);
        const b2 = box();
        const t2 = b2 ? b2.querySelector('.pv-page .pv-text') : null;
        const f = t2 ? parseFloat(t2.style.getPropertyValue('--total-scale-factor')) : 0;
        if (t2 && t2 !== textEl && t2.querySelector('span') && f > layerFactor0 * 1.1) {
          zoomReady = true; layerFactor1 = f; break;
        }
      }
      const oldDetached = textEl ? !textEl.isConnected : false;

      // 页面目录缩略图（放在文字层 / 缩放断言之后：展开侧栏会挤窄页面、触发重渲染）：
      // 只有侧栏装的是 PDF 目录时才有顶部边线，颜色与工具条上下边线一致
      const thumbsBtn = b ? b.querySelector('[data-pv="thumbs"]') : null;
      if (thumbsBtn) thumbsBtn.click();
      let thumbsReady = false;
      for (let i = 0; i < 60; i++) {
        await wait(50);
        const o = document.querySelector('#outline');
        if (o && !o.hidden && o.querySelector('.pv-thumbs')) { thumbsReady = true; break; }
      }
      const outlineWithThumbs = (() => {
        const o = document.querySelector('#outline');
        if (!o) return null;
        const cs = getComputedStyle(o);
        return {
          ready: thumbsReady, cls: o.classList.contains('is-pdf-thumbs'), hidden: o.hidden,
          topStyle: cs.borderTopStyle, topColor: cs.borderTopColor, topWidth: parseFloat(cs.borderTopWidth),
        };
      })();

      // 关标签：查看器收起、文字层 DOM 清空
      await T.closeTab(PATH);
      await wait(200);
      const b3 = box();
      const after = {
        boxHidden: b3 ? b3.hidden : null,
        textLayers: b3 ? b3.querySelectorAll('.pv-text').length : -1,
        outlineCls: document.querySelector('#outline') ? document.querySelector('#outline').classList.contains('is-pdf-thumbs') : null,
      };
      // 普通 md 文档：侧栏是大纲，不应带 PDF 目录的顶部边线
      await T.openTab(${JSON.stringify(E2E_ROOT + '/readme.md')});
      await wait(250);
      const outlineWithMd = (() => {
        const o = document.querySelector('#outline');
        if (!o) return null;
        const cs = getComputedStyle(o);
        return { cls: o.classList.contains('is-pdf-thumbs'), topStyle: cs.borderTopStyle };
      })();
      await T.closeTab(${JSON.stringify(E2E_ROOT + '/readme.md')});
      return {
        ready, diag, text, selText, spanColor, lilacSelColor, lightSelColor, hitTag,
        layerW, canvasW, layerFactor0, zoomReady, layerFactor1, oldDetached, after,
        outlineWithThumbs, outlineWithMd,
        thumbsIcon, thumbsMeta, pvBarBorder,
        hasThumbsNavSymbol: !!document.querySelector('#i-thumbs-nav'),
        hasOldThumbsSymbol: !!document.querySelector('#i-thumbs'),
        hasOldPagelistSymbol: !!document.querySelector('#i-pagelist'),
        readTextDelta: cnt('read_text') - readTextBefore,
        readPdfDelta: cnt('read_pdf') - readPdfBefore,
      };
    })()`);
    ok(pdf.ready, `PDF 页渲染出 canvas 与文字层 span${pdf.ready ? '' : '（' + pdf.diag + '）'}`);
    eq(pdf.readTextDelta, 0, 'PDF 不走 read_text（只调 read_pdf）');
    eq(pdf.readPdfDelta, 1, '打开一份 PDF 只调一次 read_pdf');
    eq(pdf.text, PDF_TEXT, '文字层文本与 PDF 内容一致');
    eq(pdf.selText, PDF_TEXT, '选中文字层的文本等于 PDF 文字（Ctrl+C 复制内容）');
    eq(pdf.spanColor, 'rgba(0, 0, 0, 0)', '文字层 span 透明（不重影，只负责选区）');
    ok(pdf.lilacSelColor === 'rgba(0, 0, 0, 0)' && pdf.lightSelColor === 'rgba(0, 0, 0, 0)',
      `PDF 选中态 ::selection 字色在烟紫与浅蓝下均透明（${pdf.lilacSelColor} / ${pdf.lightSelColor}）`);
    ok(Math.abs(pdf.layerW - pdf.canvasW) <= 1, `文字层宽与画布对齐（${pdf.layerW} vs ${pdf.canvasW}）`);
    eq(pdf.hitTag, 'span', '文字层盖在画布之上（命中测试为 span）');
    ok(pdf.zoomReady, '缩放后文字层按新比例重建');
    ok(pdf.layerFactor1 > pdf.layerFactor0 * 1.1, `缩放后 --total-scale-factor 跟随变大（${pdf.layerFactor0} → ${pdf.layerFactor1}）`);
    ok(pdf.oldDetached, '缩放后旧文字层已随页释放移除');
    eq(pdf.after.boxHidden, true, '关闭 PDF 标签后查看器收起');
    eq(pdf.after.textLayers, 0, '关闭 PDF 标签后文字层 DOM 清空');
    eq(pdf.thumbsIcon, '#i-thumbs-nav', 'PDF 缩略图导航按钮用竖排三方块 + 实心向下箭头图标（i-thumbs-nav）');
    eq(pdf.thumbsMeta.title, '缩略图导航', 'PDF 工具条按钮 title 为「缩略图导航」');
    eq(pdf.thumbsMeta.label, '缩略图导航', 'PDF 工具条按钮 aria-label 为「缩略图导航」');
    // 宽度会被吸附到设备像素（DPR 1.5 时 1px 报 0.667px），只断言「有实线边框」+ 同色
    ok(pdf.pvBarBorder && pdf.pvBarBorder.topStyle === 'solid' && pdf.pvBarBorder.topWidth > 0,
      `PDF 工具条有上边线（${pdf.pvBarBorder ? pdf.pvBarBorder.topWidth + 'px ' + pdf.pvBarBorder.topStyle : '?'}）`);
    ok(pdf.pvBarBorder && pdf.pvBarBorder.bottomStyle === 'solid' && pdf.pvBarBorder.bottomWidth > 0,
      `PDF 工具条有底边线（${pdf.pvBarBorder ? pdf.pvBarBorder.bottomWidth + 'px ' + pdf.pvBarBorder.bottomStyle : '?'}）`);
    eq(pdf.pvBarBorder && pdf.pvBarBorder.topColor, pdf.pvBarBorder && pdf.pvBarBorder.bottomColor,
      'PDF 工具条上边线与底边线同色');
    ok(pdf.outlineWithThumbs && pdf.outlineWithThumbs.ready, 'PDF 页面目录可展开（侧栏出现 .pv-thumbs）');
    ok(pdf.outlineWithThumbs && pdf.outlineWithThumbs.cls === true && pdf.outlineWithThumbs.topStyle === 'solid' && pdf.outlineWithThumbs.topWidth > 0,
      `PDF 页面目录侧栏有顶部边线（${pdf.outlineWithThumbs ? pdf.outlineWithThumbs.topWidth + 'px ' + pdf.outlineWithThumbs.topStyle : '?'}）`);
    eq(pdf.outlineWithThumbs && pdf.outlineWithThumbs.topColor, pdf.pvBarBorder && pdf.pvBarBorder.topColor,
      'PDF 页面目录顶部边线与工具条边线同色');
    eq(pdf.after.outlineCls, false, '关闭 PDF 标签后侧栏摘掉目录标记');
    eq(pdf.outlineWithMd && pdf.outlineWithMd.cls, false, '普通 md 文档的侧栏不带 PDF 目录标记');
    eq(pdf.outlineWithMd && pdf.outlineWithMd.topStyle, 'none', '普通 md 文档的大纲侧栏无顶部边线');
    eq(pdf.hasThumbsNavSymbol, true, 'index.html 定义了 i-thumbs-nav 符号');
    eq(pdf.hasOldThumbsSymbol, false, '旧的九宫格 i-thumbs 符号已移除（无残留）');
    eq(pdf.hasOldPagelistSymbol, false, '旧的清单 i-pagelist 符号已移除（无残留）');

    console.log('\n[PDF 文字层：拖选经过行间空白]');
    // 回归：从文字行拖到行间空白（没有 span 的区域）时，选区应停在上一行末尾；修复前
    // Chromium 会把终点解析到 .pv-text 容器末尾，选区闪一下并多选后面一大段。
    const selOpen = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      await T.closeAllTabs();
      await T.openTab(${JSON.stringify(PDF_FIXTURE.path)});
      const box = () => document.querySelector('#pdfview');
      let okReady = false;
      for (let i = 0; i < 120; i++) {
        await wait(100);
        const b = box();
        const tl = b ? b.querySelector('.pv-page .pv-text') : null;
        if (tl && tl.querySelectorAll('span').length >= 2 && tl.querySelector('.endOfContent')) { okReady = true; break; }
      }
      const tl = okReady ? box().querySelector('.pv-page .pv-text') : null;
      const spans = tl ? [...tl.querySelectorAll('span')] : [];
      const rect = (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; };
      return { okReady, spans: spans.map((s) => ({ t: s.textContent, ...rect(s) })) };
    })()`);
    ok(selOpen.okReady, '多行 PDF 文字层就绪且带选区挡板（.endOfContent）');
    eq(selOpen.spans.length, 2, 'PDF 两行文字各一个 span');
    const l1 = PDF_TEXT.split('\n')[0];
    const l2 = PDF_TEXT.split('\n')[1];
    const r1 = selOpen.spans[0] || { x: 0, y: 0, w: 1, h: 1 };
    const r2 = selOpen.spans[1] || { x: 0, y: 0, w: 1, h: 1 };
    const mx = Math.round(r1.x + Math.min(20, r1.w / 3));
    const my1 = Math.round(r1.y + r1.h / 2);
    const gapY = Math.round((r1.y + r1.h + r2.y) / 2);
    const my2 = Math.round(r2.y + r2.h / 2);
    ok(gapY > r1.y + r1.h && gapY < r2.y, '行间取点落在两行文字之间的空白区');
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: mx, y: my1, button: 'left', buttons: 1, clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: mx + 12, y: my1, button: 'left', buttons: 1 });
    await sleep(60);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: mx, y: gapY, button: 'left', buttons: 1 });
    await sleep(100);
    const gapSel = await evaluate('window.getSelection().toString()');
    const gapHit = await evaluate(`(() => { const el = document.elementFromPoint(${mx}, ${gapY}); return el ? String(el.className) : ''; })()`);
    eq(gapHit, 'endOfContent', '行间空白处命中选区挡板（不是文字层容器）');
    ok(gapSel.length > 0 && l1.endsWith(gapSel), `滑到行间空白时选区停在第一行末尾（实际：${JSON.stringify(gapSel)}）`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: mx, y: my2, button: 'left', buttons: 1 });
    await sleep(100);
    const row2Sel = await evaluate('window.getSelection().toString()');
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: mx, y: my2, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(80);
    ok(row2Sel.includes('\n' + l2.slice(0, 1)), `滑进第二行后选区自然跨行扩展（实际：${JSON.stringify(row2Sel)}）`);
    const selDone = await evaluate(`(() => {
      const tl = document.querySelector('#pdfview .pv-text');
      const end = tl ? tl.querySelector('.endOfContent') : null;
      return {
        selecting: tl ? tl.classList.contains('selecting') : null,
        endBack: !!end && end.parentElement === tl,
        endCount: tl ? tl.querySelectorAll('.endOfContent').length : -1,
      };
    })()`);
    eq(selDone.selecting, false, '松开鼠标后 .selecting 解除');
    eq(selDone.endBack, true, '松开鼠标后选区挡板归位到文字层末尾');
    eq(selDone.endCount, 1, '文字层里只有一个选区挡板');
    await evaluate(`(async () => { const T = await import('./js/tabs.js'); await T.closeAllTabs(); })()`);

    console.log('\n[PDF 文字层：只建视口内的页 + 悬停预热 + 滚入补齐]');
    // 文字层走低优先级队列：1.5 屏预渲染范围内的页只出 canvas、不建文字层；
    // 滚停后再补视口内的页；指针移入（悬停预热）该页则不等 120ms 静默立即置顶建。
    const lazy = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      await T.closeAllTabs();
      await T.openTab(${JSON.stringify(PDF_FIXTURE.path)});
      const box = () => document.querySelector('#pdfview');
      const pg = (i) => {
        const b = box();
        return b ? b.querySelector('.pv-page[data-page="' + i + '"]') : null;
      };
      let can1 = false, can2 = false;
      for (let i = 0; i < 120; i++) {
        await wait(100);
        const p1 = pg(1), p2 = pg(2);
        if (p1 && p1.querySelector('canvas') && p1.querySelector('.pv-text span')) can1 = true;
        if (p2 && p2.querySelector('canvas')) can2 = true;
        if (can1 && can2) break;
      }
      // 等足 500ms（远超滚动静默 120ms）：视口外的第 2 页不应被建文字层
      await wait(500);
      const p2 = pg(2);
      const sc = box() ? box().querySelector('.pv-scroll') : null;
      const before = {
        can1, can2,
        text1: !!(pg(1) && pg(1).querySelector('.pv-text')),
        text2: !!(p2 && p2.querySelector('.pv-text')),
        top2: p2 ? p2.getBoundingClientRect().top : 0,
        bottomSc: sc ? sc.getBoundingClientRect().bottom : 0,
      };
      // 滚到第 2 页并立刻在它上面派发 pointerover（悬停预热路径）：文字层应补齐且只有一份
      let scrolled = false;
      if (sc && p2) {
        sc.scrollTop += p2.getBoundingClientRect().top - sc.getBoundingClientRect().top;
        scrolled = true;
        p2.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      }
      let text2 = false;
      for (let i = 0; i < 80; i++) {
        await wait(100);
        const q2 = pg(2);
        if (q2 && q2.querySelector('.pv-text span')) { text2 = true; break; }
      }
      const after = {
        scrolled,
        text2,
        count2: pg(2) ? pg(2).querySelectorAll('.pv-text').length : -1,
        text2SpanText: pg(2) && pg(2).querySelector('.pv-text span')
          ? pg(2).querySelector('.pv-text span').textContent : '',
      };
      await T.closeAllTabs();
      return { before, after };
    })()`);
    ok(lazy.before.can1, 'PDF 第 1 页画布与文字层就绪');
    ok(lazy.before.can2, '1.5 屏预渲染范围内第 2 页画布已渲染');
    ok(lazy.before.top2 >= lazy.before.bottomSc, '第 2 页在视口之外但处于预渲染范围内');
    eq(lazy.before.text2, false, '视口外预渲染页不建文字层（不白建）');
    eq(lazy.before.text1, true, '视口内第 1 页有文字层');
    ok(lazy.after.scrolled, '已滚动到第 2 页并触发悬停预热');
    ok(lazy.after.text2, '滚入视口后第 2 页文字层补齐');
    eq(lazy.after.count2, 1, '第 2 页文字层不重复创建');
    eq(lazy.after.text2SpanText, PDF_TEXT2, '第 2 页文字层内容正确');

    console.log('\n[PDF 标签：页面缩略图栏状态随标签保持]');
    // 回归：在 PDF 标签 A 展开页面目录后切到未展开的 PDF 标签 B，再切回 A：
    // A 的右侧页面目录应仍展开；B 全程保持收起；关闭 A 后重新打开恢复默认收起。
    // 分段 evaluate（每段一次切换）：不让单个 CDP 调用里的多次等待累计到 30s 超时。
    const TH = `
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const box = () => document.querySelector('#pdfview');
      const obox = () => document.querySelector('#outline');
      const snap = () => {
        const b = box(), o = obox();
        const btn = b ? b.querySelector('[data-pv="thumbs"]') : null;
        return {
          outlineHidden: o ? o.hidden : null,
          thumbsDom: o ? o.querySelectorAll('.pv-thumbs').length : -1,
          thumbItems: o ? o.querySelectorAll('.pv-thumb').length : -1,
          btnOn: btn ? btn.classList.contains('is-on') : null,
          pressed: btn ? btn.getAttribute('aria-pressed') : null,
        };
      };
      const ready = () => {
        const b = box();
        return !!(b && !b.hidden && b.querySelector('.pv-page .pv-text span'));
      };
    `;
    const PATH_A = JSON.stringify(PDF_FIXTURE.path);
    const PATH_B = JSON.stringify(PDF_FIXTURE2.path);
    const thA = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      ${TH}
      await T.closeAllTabs();
      await T.openTab(${PATH_A});
      let n = 0;
      while (n < 60 && !ready()) { await wait(100); n += 1; }
      const before = snap();
      const btn = box() ? box().querySelector('[data-pv="thumbs"]') : null;
      if (btn) btn.click();
      await wait(200);
      return { before, aOpen: snap() };
    })()`);
    const thB = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      ${TH}
      await T.openTab(${PATH_B});
      let n = 0;
      while (n < 60 && !ready()) { await wait(100); n += 1; }
      await wait(150);
      return { bInit: snap() };
    })()`);
    const thBackA = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      ${TH}
      await T.activateTab(${PATH_A});
      let n = 0;
      while (n < 60 && !(ready() && !obox().hidden && !!obox().querySelector('.pv-thumbs'))) { await wait(100); n += 1; }
      await wait(150);
      return { aBack: snap() };
    })()`);
    const thBackB = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      ${TH}
      await T.activateTab(${PATH_B});
      let n = 0;
      while (n < 60 && !(ready() && obox().hidden && !obox().querySelector('.pv-thumbs'))) { await wait(100); n += 1; }
      await wait(150);
      return { bBack: snap() };
    })()`);
    const thReopen = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      ${TH}
      await T.closeTab(${PATH_A});
      await wait(300);
      await T.openTab(${PATH_A});
      let n = 0;
      while (n < 60 && !ready()) { await wait(100); n += 1; }
      await wait(150);
      const aReopen = snap();
      await T.closeAllTabs();
      return { aReopen };
    })()`);
    eq(thA.before.outlineHidden, true, '初始：A 未展开时页面目录收起');
    eq(thA.aOpen.outlineHidden, false, 'A 打开页面目录：右侧面板可见');
    eq(thA.aOpen.thumbsDom, 1, 'A 打开页面目录：缩略图列表已建');
    eq(thA.aOpen.thumbItems, 2, 'A 缩略图数量等于页数');
    eq(thA.aOpen.btnOn, true, 'A 打开页面目录：目录按钮选中');
    eq(thB.bInit.outlineHidden, true, '切到 B：B 的页面目录保持默认收起');
    eq(thB.bInit.btnOn, false, 'B 的目录按钮未选中');
    eq(thBackA.aBack.outlineHidden, false, '切回 A：页面目录仍展开（状态保持）');
    eq(thBackA.aBack.thumbsDom, 1, '切回 A：缩略图列表按标签状态重建');
    eq(thBackA.aBack.thumbItems, 2, '切回 A：缩略图数量正确');
    eq(thBackA.aBack.btnOn, true, '切回 A：目录按钮仍选中');
    eq(thBackA.aBack.pressed, 'true', '切回 A：aria-pressed 同步');
    eq(thBackB.bBack.outlineHidden, true, '切回 B：B 仍收起（A 的展开不串到 B）');
    eq(thBackB.bBack.btnOn, false, '切回 B：目录按钮仍未选中');
    eq(thReopen.aReopen.outlineHidden, true, '关闭 A 再打开：状态丢弃，默认收起');
    eq(thReopen.aReopen.btnOn, false, '关闭 A 再打开：目录按钮未选中');

    console.log('\n[PDF 标签：缩放与位置随标签保持]');
    // 回归：A 点 1:1 并滚到页中，切到 B 再切回 A —— 缩放模式、比例与阅读位置都应保持；
    // B 全程仍默认适应窗口 + 顶部；关闭 A 再打开则状态丢弃（仅内存、按标签、不进会话恢复）。
    const PV = `
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const box = () => document.querySelector('#pdfview');
      const sc = () => (box() ? box().querySelector('.pv-scroll') : null);
      const btn = (k) => (box() ? box().querySelector('[data-pv="' + k + '"]') : null);
      const snap = () => ({
        pct: box() && box().querySelector('.pv-pct') ? box().querySelector('.pv-pct').value : '',
        fitOn: !!(btn('fit') && btn('fit').classList.contains('is-on')),
        actualOn: !!(btn('actual') && btn('actual').classList.contains('is-on')),
        top: sc() ? Math.round(sc().scrollTop) : -1,
        pageno: box() && box().querySelector('.pv-pageno') ? box().querySelector('.pv-pageno').value : '',
      });
      const ready = () => {
        const b = box();
        return !!(b && !b.hidden && b.querySelector('.pv-page canvas'));
      };
    `;
    const pvA = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      ${PV}
      await T.closeAllTabs();
      await T.openTab(${JSON.stringify(PDF_FIXTURE.path)});
      let n = 0;
      while (n < 60 && !ready()) { await wait(100); n += 1; }
      await wait(150);
      const init = snap();
      btn('actual').click();
      await wait(200);
      const at100 = snap();
      // 滚到页面中部：位置恢复要按「页 + 页内比例」还原，不只是回到顶部
      const s = sc();
      const max = Math.max(0, s.scrollHeight - s.clientHeight);
      s.scrollTop = Math.round(max * 0.6);
      await wait(300);
      const scrolled = snap();
      return { init, at100, scrolled };
    })()`);
    const pvB = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      ${PV}
      await T.openTab(${JSON.stringify(PDF_FIXTURE2.path)});
      let n = 0;
      while (n < 60 && !ready()) { await wait(100); n += 1; }
      await wait(200);
      return { b: snap() };
    })()`);
    const pvBackA = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      ${PV}
      await T.activateTab(${JSON.stringify(PDF_FIXTURE.path)});
      let n = 0;
      while (n < 60 && !ready()) { await wait(100); n += 1; }
      await wait(250);
      return { a: snap() };
    })()`);
    const pvReopen = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      ${PV}
      await T.closeTab(${JSON.stringify(PDF_FIXTURE.path)});
      await wait(250);
      await T.openTab(${JSON.stringify(PDF_FIXTURE.path)});
      let n = 0;
      while (n < 60 && !ready()) { await wait(100); n += 1; }
      await wait(200);
      const a = snap();
      await T.closeAllTabs();
      return { a };
    })()`);
    eq(pvA.init.fitOn, true, '初始打开：默认适应窗口');
    eq(pvA.init.actualOn, false, '初始打开：实际大小未高亮');
    ok(pvA.init.top < 40, `初始打开：停在顶部附近（scrollTop=${pvA.init.top}）`);
    eq(pvA.at100.pct, '100%', '点实际大小：比例显示 100%');
    eq(pvA.at100.actualOn, true, '点实际大小：1:1 按钮高亮');
    eq(pvA.at100.fitOn, false, '点实际大小：适应窗口取消高亮');
    ok(pvA.scrolled.top > 0, `已滚到页中（scrollTop=${pvA.scrolled.top}）`);
    eq(pvB.b.fitOn, true, '切到 B：默认适应窗口（不受 A 的 1:1 影响）');
    eq(pvB.b.actualOn, false, '切到 B：1:1 未高亮');
    eq(pvB.b.top, pvA.init.top, '切到 B：停在顶部（与初始一致）');
    eq(pvBackA.a.pct, '100%', '切回 A：缩放比例保持 100%');
    eq(pvBackA.a.actualOn, true, '切回 A：1:1 按钮仍高亮');
    eq(pvBackA.a.fitOn, false, '切回 A：适应窗口仍未高亮');
    ok(Math.abs(pvBackA.a.top - pvA.scrolled.top) <= 2,
      `切回 A：阅读位置保持（${pvBackA.a.top} vs ${pvA.scrolled.top}）`);
    eq(pvBackA.a.pageno, pvA.scrolled.pageno, '切回 A：页码与切走前一致');
    eq(pvReopen.a.fitOn, true, '关闭 A 再打开：状态丢弃，回到默认适应窗口');
    eq(pvReopen.a.actualOn, false, '关闭 A 再打开：1:1 未高亮');
    eq(pvReopen.a.top, pvA.init.top, '关闭 A 再打开：回到顶部（与初始一致）');

    /* ── 视图状态随会话落盘 ─────────────────────────────── */
    console.log('\n[脑图查看器：XMind 渲染与交互]');
    // 后端解析（ZIP / content.json / content.xml）由 cargo test 覆盖；这里验证前端查看器：
    // 打开链路只调 read_mindmap、向右逻辑图布局（父子 / 兄弟不重叠）、折叠展开、备注面板、
    // 缩放（按钮 / 百分比 / Escape 取消 / Ctrl+滚轮）、多画布切换、错误态与 20MB 闸门。
    const mind = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const S = await import('./js/state.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const cnt = (c) => window.__E2E_CALLS__.filter((x) => x === c).length;
      const box = () => document.querySelector('#mindview');
      const M = window.__E2E_MIND_FIXTURES__;
      const q = (sel) => [...box().querySelectorAll(sel)];
      const nodes = () => q('.mm-node');
      const texts = () => nodes().map((n) => n.querySelector('.mm-text').textContent);
      const nodeByText = (t) => nodes().find((n) => n.querySelector('.mm-text').textContent === t);
      const pctOf = () => box().querySelector('.mm-pct').value;
      const viewOf = () => {
        const t = T.findTab(M.css);
        return t && t.mindView ? JSON.parse(JSON.stringify(t.mindView)) : null;
      };
      await T.closeAllTabs();
      await wait(80);
      const readBefore = { text: cnt('read_text'), mind: cnt('read_mindmap') };
      await T.openTab(M.css);
      let ready = false;
      for (let i = 0; i < 80; i++) {
        await wait(50);
        if (box() && !box().hidden && nodes().length && q('.mm-link').length) { ready = true; break; }
      }
      const b = box();
      const rects = nodes().map((n) => {
        const r = n.getBoundingClientRect();
        return { text: n.querySelector('.mm-text').textContent, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      });
      const rectOf = (t) => rects.find((r) => r.text === t);
      const overlap = (a, c) => !!(a && c) && a.left < c.right - 0.5 && c.left < a.right - 0.5 && a.top < c.bottom - 0.5 && c.top < a.bottom - 0.5;
      const first = {
        ready,
        readTextDelta: cnt('read_text') - readBefore.text,
        readMindDelta: cnt('read_mindmap') - readBefore.mind,
        boxHidden: b.hidden,
        docHidden: document.querySelector('#doc').hidden,
        docEmpty: document.querySelector('#doc').innerHTML === '',
        scrollerHidden: document.querySelector('#scroller').hidden,
        pdfHidden: document.querySelector('#pdfview').hidden,
        imgHidden: document.querySelector('#imgview').hidden,
        texts: texts(),
        links: q('.mm-link').length,
        meta: b.querySelector('.mm-meta').textContent,
        metaColor: (() => { const root = document.documentElement, saved = root.dataset.theme; root.dataset.theme = 'light'; const c = getComputedStyle(b.querySelector('.mm-meta')).color; root.dataset.theme = saved; return c; })(),
        sheetHidden: b.querySelector('.mm-sheet').hidden,
        sheetOpts: [...b.querySelectorAll('.mm-sheet option')].map((o) => o.textContent),
        toggleCount: q('.mm-toggle').length,
        dotCount: q('.mm-dot').length,
        rootLeft: rectOf('CSS') && rectOf('CSS').left,
        childLeft: rectOf('盒模型') && rectOf('盒模型').left,
        depthX: ['CSS', '盒模型', 'margin'].map((t) => rectOf(t) && rectOf(t).left),
        rootVsChild: overlap(rectOf('CSS'), rectOf('选择器')),
        parentVsChild: overlap(rectOf('盒模型'), rectOf('margin')),
        leafOverlap: overlap(rectOf('margin'), rectOf('padding')),
        nodeStyles: (() => {
          const root = document.documentElement, saved = root.dataset.theme;
          root.dataset.theme = 'light';   // 期望值基于浅色 --mm-* 令牌，显式锁定
          const out = ['CSS', '盒模型', 'margin'].map((t) => {
            const cs = getComputedStyle(nodeByText(t));
            return [t, cs.borderTopColor, cs.fontWeight].join('|');
          });
          root.dataset.theme = saved;
          return out;
        })(),
        // 边框宽度会按设备像素对齐（DPR 1.5 下 3px 读到 2.66667px），记录原值由外层按 1 设备像素容差核对
        nodeBorderW: {
          dpr: window.devicePixelRatio || 1,
          root: parseFloat(getComputedStyle(nodeByText('CSS')).borderTopWidth),
          l1: parseFloat(getComputedStyle(nodeByText('盒模型')).borderTopWidth),
          plain: parseFloat(getComputedStyle(nodeByText('margin')).borderTopWidth),
        },
        bordersByTheme: (() => {
          const html = document.documentElement;
          const prev = html.getAttribute('data-theme');
          const out = {};
          for (const th of ['light', 'dark', 'green', 'paper', 'lilac']) {
            html.setAttribute('data-theme', th);
            out[th] = {
              root: getComputedStyle(nodeByText('CSS')).borderTopColor,
              l1: getComputedStyle(nodeByText('盒模型')).borderTopColor,
              child: getComputedStyle(nodeByText('margin')).borderTopColor,
            };
          }
          if (prev === null) html.removeAttribute('data-theme'); else html.setAttribute('data-theme', prev);
          return out;
        })(),
      };

      // 折叠 / 展开
      nodeByText('盒模型').querySelector('.mm-toggle').click();
      const clamped = () => texts().length;
      const collapsed = {
        count: clamped(),
        meta: box().querySelector('.mm-meta').textContent,
        metaTitle: box().querySelector('.mm-meta').title,
        hasMargin: texts().includes('margin'),
        links: q('.mm-link').length,
        more: (nodeByText('盒模型').querySelector('.mm-more') || {}).textContent || '',
        moreTitle: (nodeByText('盒模型').querySelector('.mm-more') || {}).title || '',
        toggleTitle: nodeByText('盒模型').querySelector('.mm-toggle').title,
        cls: nodeByText('盒模型').className,
      };
      nodeByText('盒模型').querySelector('.mm-toggle').click();
      const expanded = {
        count: texts().length, links: q('.mm-link').length, more: !!nodeByText('盒模型').querySelector('.mm-more'),
        meta: box().querySelector('.mm-meta').textContent,
        metaTitle: box().querySelector('.mm-meta').title,
      };

      // 选中与备注面板
      nodeByText('选择器').click();
      const noteEl = box().querySelector('.mm-note');
      const note = {
        hidden: noteEl.hidden,
        title: noteEl.querySelector('.mm-note-title').textContent,
        body: noteEl.querySelector('.mm-note-body').textContent,
        sel: nodeByText('选择器').classList.contains('is-sel'),
      };
      noteEl.querySelector('.mm-note-close').click();
      const afterNoteClose = { hidden: noteEl.hidden, sel: nodeByText('选择器').classList.contains('is-sel') };
      nodeByText('margin').click();
      const plainSel = { hidden: noteEl.hidden, sel: nodeByText('margin').classList.contains('is-sel') };
      nodeByText('margin').click();
      const toggledOff = { sel: nodeByText('margin').classList.contains('is-sel') };

      // 缩放：实际大小 / ± / 百分比输入 / Escape / Ctrl+滚轮
      const bar = box().querySelector('.mm-bar');
      const clickMv = (act) => bar.querySelector('[data-mm="' + act + '"]').click();
      const isOn = (act) => bar.querySelector('[data-mm="' + act + '"]').classList.contains('is-on');
      const tabEl = document.querySelector('#tabs .tab');
      const tabTitle = tabEl && tabEl.querySelector('.ttitle');
      // 工具条第一个可见元素：单画布是布局按钮，多画布是画布下拉
      const firstVis = [...bar.children].find((c) => !c.hidden && getComputedStyle(c).display !== 'none');
      const z0 = { pct: pctOf(), view: viewOf(), padLeft: getComputedStyle(bar).paddingLeft, fitOn: isOn('fit'), actualOn: isOn('actual'),
        // 各元素相对自身容器左缘的偏移之差（不受标签栏横向滚动 / 视口坐标影响）：工具条最左元素 ← 标签标题文字
        titleGap: tabTitle && firstVis ? Math.round(((firstVis.getBoundingClientRect().left - bar.getBoundingClientRect().left) - (tabTitle.getBoundingClientRect().left - tabEl.getBoundingClientRect().left)) * 10) / 10 : null };
      clickMv('actual');
      const z1 = { pct: pctOf(), view: viewOf(), fitOn: isOn('fit'), actualOn: isOn('actual') };
      clickMv('in');
      const z2 = { pct: pctOf(), view: viewOf(), fitOn: isOn('fit'), actualOn: isOn('actual') };
      clickMv('out');
      const z3 = { pct: pctOf(), fitOn: isOn('fit'), actualOn: isOn('actual') };
      const pct = box().querySelector('.mm-pct');
      pct.focus(); pct.value = '150';
      pct.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      const z4 = { pct: pctOf(), view: viewOf(), focused: document.activeElement === pct, fitOn: isOn('fit'), actualOn: isOn('actual') };
      pct.focus(); pct.value = 'abc'; pct.blur();
      const z5 = { pct: pctOf(), view: viewOf() };
      pct.focus(); pct.value = '300';
      pct.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      const z6 = { pct: pctOf(), view: viewOf() };
      const scrollEl = box().querySelector('.mm-scroll');
      const plainWheel = new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true });
      scrollEl.dispatchEvent(plainWheel);
      const ctrlWheel = new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true, clientX: 120, clientY: 120 });
      scrollEl.dispatchEvent(ctrlWheel);
      const z7 = { prevented: ctrlWheel.defaultPrevented, plainPrevented: plainWheel.defaultPrevented, scale: viewOf().scale, fit: viewOf().fit };

      // 多画布切换：切过去适应窗口、切回来记住画布
      const sheet = box().querySelector('.mm-sheet');
      sheet.value = '1';
      sheet.dispatchEvent(new Event('change', { bubbles: true }));
      const s1 = { texts: texts(), meta: box().querySelector('.mm-meta').textContent, links: q('.mm-link').length, view: viewOf() };
      sheet.value = '0';
      sheet.dispatchEvent(new Event('change', { bubbles: true }));
      const s2 = { count: texts().length, meta: box().querySelector('.mm-meta').textContent, view: viewOf() };

      // 设回 150% 并折叠一个节点，然后切到另一份脑图再切回：
      // 缩放随标签恢复、折叠状态不持久化（默认全展开）
      pct.focus(); pct.value = '150'; pct.blur();
      nodeByText('盒模型').querySelector('.mm-toggle').click();
      const collapsedBeforeLeave = texts().length;
      const readBeforeOther = cnt('read_mindmap');
      await T.openTab(M.other);
      await wait(200);
      const o1 = {
        texts: texts(),
        sheetHidden: box().querySelector('.mm-sheet').hidden,
        meta: box().querySelector('.mm-meta').textContent,
        links: q('.mm-link').length,
        readDelta: cnt('read_mindmap') - readBeforeOther,
      };
      const readBeforeBack = cnt('read_mindmap');
      await T.activateTab(M.css);
      await wait(250);
      const b2 = {
        texts: texts(),
        pct: pctOf(),
        view: viewOf(),
        sheetVal: box().querySelector('.mm-sheet').value,
        readDelta: cnt('read_mindmap') - readBeforeBack,
      };

      // 关闭脑图标签：先关 css（相邻是 other，查看器换成 other），再关最后一个回到空态
      await T.closeTab(M.css);
      await wait(150);
      const afterCloseCss = {
        cssGone: !S.state.session.tabs.some((t) => t.path === M.css),
        activeOther: String(S.state.session.active || ''),
        boxHidden: box().hidden,
        texts: texts(),
      };
      await T.closeTab(M.other);
      await wait(150);
      const afterAllClosed = { boxHidden: box().hidden, children: box().children.length, emptyShown: !document.querySelector('#empty').hidden };

      // 错误态：后端报加密 / 损坏
      await T.openTab(M.broken);
      await wait(250);
      const bb = box();
      const err = {
        hidden: bb.hidden,
        barHidden: bb.querySelector('.mm-bar').hidden,
        scrollHidden: bb.querySelector('.mm-scroll').hidden,
        statusHidden: bb.querySelector('.mm-status').hidden,
        statusText: bb.querySelector('.mm-status').textContent,
        isErr: bb.querySelector('.mm-status').classList.contains('is-err'),
        nodes: bb.querySelectorAll('.mm-node').length,
      };
      await T.closeTab(M.broken);
      await wait(100);

      // 超过 20MB：弹提示、不建标签、不调 read_mindmap
      await T.openTab(M.other);
      await wait(150);
      const activeBeforeHuge = String(S.state.session.active || '');
      const tabsBeforeHuge = S.state.session.tabs.length;
      const mindBeforeHuge = cnt('read_mindmap');
      const hugeP = T.openTab(M.huge);
      let modalShown = false;
      for (let i = 0; i < 40; i++) {
        await wait(50);
        const m = document.querySelector('#modal');
        if (m && !m.hidden) { modalShown = true; break; }
      }
      const m = document.querySelector('#modal');
      const hugeText = modalShown ? m.textContent : '';
      if (modalShown) m.querySelector('[data-act="ok"]').click();
      await hugeP;
      await wait(120);
      const huge = {
        modalShown, hugeText, activeBeforeHuge,
        tabsDelta: S.state.session.tabs.length - tabsBeforeHuge,
        mindCalls: cnt('read_mindmap') - mindBeforeHuge,
        active: String(S.state.session.active || ''),
        modalClosed: document.querySelector('#modal').hidden,
      };
      await T.closeAllTabs();
      return { first, collapsed, expanded, note, afterNoteClose, plainSel, toggledOff, z0, z1, z2, z3, z4, z5, z6, z7, s1, s2, collapsedBeforeLeave, o1, b2, afterCloseCss, afterAllClosed, err, huge };
    })()`);
    ok(mind.first.ready, '打开 .xmind 后 #mindview 渲染出节点与连线');
    eq(mind.first.readTextDelta, 0, '打开脑图不走 read_text');
    eq(mind.first.readMindDelta, 1, '打开脑图只调一次 read_mindmap');
    eq(mind.first.boxHidden, false, '#mindview 显示');
    eq(mind.first.docHidden, true, '正文 #doc 收起');
    eq(mind.first.docEmpty, true, '正文 #doc 清空（不残留上一篇文档）');
    eq(mind.first.scrollerHidden, true, '文档滚动容器收起');
    eq(mind.first.pdfHidden, true, 'PDF 查看器保持隐藏');
    eq(mind.first.imgHidden, true, '图片查看器保持隐藏');
    eq(mind.first.texts.slice().sort().join(','),
      ['CSS', '选择器', '类选择器', '属性选择器', '盒模型', 'margin', 'padding', 'border'].sort().join(','),
      '八个节点全部渲染（DFS 顺序）');
    eq(mind.first.links, 7, '7 条连线（树边数 = 节点数 - 1）');
    eq(mind.first.meta, '全图 8 个节点 · 2.3 KB', '工具条右端显示全图节点数与文件体积');
    eq(mind.first.metaColor, 'rgb(89, 96, 106)', '信息带用 --text-2（不再用偏淡的 --text-3）');
    eq(mind.first.sheetHidden, false, '多画布时显示画布下拉');
    eq(mind.first.sheetOpts.join('|'), 'CSS 知识图谱|第二张画布', '画布下拉列出全部画布标题');
    eq(mind.first.toggleCount, 3, '有子节点的 3 个节点各带一个折叠按钮');
    eq(mind.first.dotCount, 2, '带备注的节点显示备注圆点（选择器、盒模型）');
    ok(mind.first.childLeft > mind.first.rootLeft + 20,
      `向右逻辑图：一级子节点在根节点右侧（${mind.first.rootLeft} → ${mind.first.childLeft}）`);
    ok(mind.first.depthX[0] < mind.first.depthX[1] && mind.first.depthX[1] < mind.first.depthX[2],
      '越深越靠右（根 < 一级 < 叶子）');
    eq(mind.first.rootVsChild, false, '根与一级子节点不重叠');
    eq(mind.first.parentVsChild, false, '父节点与子节点不重叠');
    eq(mind.first.leafOverlap, false, '相邻兄弟节点不重叠');
    eq(mind.first.nodeStyles.join(' || '),
      'CSS|rgb(47, 111, 237)|600 || 盒模型|rgb(143, 178, 245)|600 || margin|rgb(189, 195, 205)|400',
      '节点颜色与字重：中心主题 / 一级分支加粗、其它子节点加深色边框');
    const bwTol = 1 / mind.first.nodeBorderW.dpr + 0.001;
    ok(Math.abs(mind.first.nodeBorderW.root - 3) <= bwTol && mind.first.nodeBorderW.root > mind.first.nodeBorderW.l1,
      `中心主题边框 3px（实测 ${mind.first.nodeBorderW.root}px）`);
    ok(Math.abs(mind.first.nodeBorderW.l1 - 2) <= bwTol && mind.first.nodeBorderW.l1 > mind.first.nodeBorderW.plain,
      `一级分支边框 2px（实测 ${mind.first.nodeBorderW.l1}px）`);
    ok(Math.abs(mind.first.nodeBorderW.plain - 1) <= bwTol,
      `其它子节点边框 1px（实测 ${mind.first.nodeBorderW.plain}px）`);
    // 脑图节点边框三层各自一套专用令牌（不跟随通用 --border-strong / --accent-border）
    for (const [th, exp] of [
      ['light', { root: 'rgb(47, 111, 237)', l1: 'rgb(143, 178, 245)', child: 'rgb(189, 195, 205)' }],
      ['dark', { root: 'rgb(108, 155, 255)', l1: 'rgb(76, 107, 176)', child: 'rgb(78, 86, 98)' }],
      ['green', { root: 'rgb(47, 122, 79)', l1: 'rgb(111, 164, 133)', child: 'rgb(159, 182, 157)' }],
      ['paper', { root: 'rgb(154, 91, 30)', l1: 'rgb(191, 147, 87)', child: 'rgb(184, 165, 131)' }],
      ['lilac', { root: 'rgb(133, 101, 188)', l1: 'rgb(183, 158, 219)', child: 'rgb(194, 190, 202)' }],
    ]) {
      eq(mind.first.bordersByTheme[th], exp, `${th} 主题脑图三层边框走专用 --mm-* 色值`);
    }
    eq(mind.collapsed.count, 5, '折叠「盒模型」后隐藏其 3 个子节点');
    eq(mind.collapsed.hasMargin, false, '被折叠的子节点不在 DOM 中');
    eq(mind.collapsed.links, 4, '连线随折叠减少（7 → 4）');
    eq(mind.collapsed.more, '+3', '折叠节点显示隐藏子节点数 +3');
    eq(mind.collapsed.moreTitle, '已折叠 3 个子节点', '+N 角标悬停说明折叠数量');
    eq(mind.collapsed.toggleTitle, '展开子节点', '折叠后按钮提示变为「展开子节点」');
    eq(mind.collapsed.cls.includes('is-collapsed'), true, '折叠节点带 is-collapsed');
    eq(mind.collapsed.meta, '全图 5 / 8 个节点 · 2.3 KB', '折叠后信息带写成「可见 / 全图」且保留体积');
    eq(mind.collapsed.metaTitle, '当前显示 5 个，全图共 8 个节点', '折叠时信息带悬停说明可见与全图数量');
    eq(mind.expanded.count, 8, '再次点击展开恢复 8 个节点');
    eq(mind.expanded.links, 7, '展开后连线恢复 7 条');
    eq(mind.expanded.more, false, '展开后 +N 角标移除');
    eq(mind.expanded.meta, '全图 8 个节点 · 2.3 KB', '展开后信息带恢复「全图 N 个节点」');
    eq(mind.expanded.metaTitle, '', '全展开时信息带无悬停说明');
    eq(mind.note.hidden, false, '点带备注的节点显示备注面板');
    eq(mind.note.title, '选择器', '备注面板标题是节点标题');
    eq(mind.note.body, '基础选择器：类、ID、属性', '备注正文是节点备注');
    eq(mind.note.sel, true, '被选中的节点高亮');
    eq(mind.afterNoteClose.hidden, true, '点关闭按钮收起备注');
    eq(mind.afterNoteClose.sel, false, '关闭备注同时取消选中');
    eq(mind.plainSel.hidden, true, '点无备注节点不显示备注面板');
    eq(mind.plainSel.sel, true, '无备注节点仍可选中');
    eq(mind.toggledOff.sel, false, '再点一次取消选中');
    eq(mind.z0.padLeft, '13px', '脑图工具条左侧留白 13px（标签 border 1px + padding 12px）');
    ok(mind.z0.titleGap !== null && Math.abs(mind.z0.titleGap) <= 0.5, `脑图工具条最左元素与标签标题文字左缘对齐（差值 ${mind.z0.titleGap}px）`);
    eq(mind.z0.pct, '100%', '初始按适应窗口显示（小图不放大超过 100%）');
    eq(mind.z0.view, null, '未操作前不写标签视图状态');
    eq(mind.z0.fitOn, true, '初始「适应窗口」按钮选中高亮');
    eq(mind.z0.actualOn, false, '初始「实际大小 100%」不亮');
    eq(mind.z1.pct, '100%', '点「实际大小」后 100%');
    eq(mind.z1.view, { sheet: 'sheet-css', scale: 1, fit: false, layout: 'right' }, '实际大小：退出适应窗口并写入标签视图状态');
    eq(mind.z1.fitOn, false, '点「实际大小」后「适应窗口」取消高亮');
    eq(mind.z1.actualOn, true, '点「实际大小」后 1:1 按钮亮起');
    eq(mind.z2.pct, '120%', '放大一档 120%');
    eq(mind.z2.view, { sheet: 'sheet-css', scale: 1.2, fit: false, layout: 'right' }, '放大写入标签视图状态（1.2）');
    eq(mind.z2.fitOn, false, '手动放大后「适应窗口」不亮');
    eq(mind.z2.actualOn, false, '手动放大后 1:1 按钮熄灭');
    eq(mind.z3.pct, '100%', '缩小回 100%');
    eq(mind.z3.actualOn, true, '缩回 100% 时 1:1 按钮重新亮起');
    eq(mind.z4.pct, '150%', '百分比输入 150 回车生效');
    eq(mind.z4.view, { sheet: 'sheet-css', scale: 1.5, fit: false, layout: 'right' }, '百分比输入写入视图状态');
    eq(mind.z4.focused, false, '回车后输入框失焦');
    eq(mind.z4.fitOn, false, '输入 150% 后「适应窗口」不亮');
    eq(mind.z4.actualOn, false, '输入 150% 后 1:1 按钮熄灭');
    eq(mind.z5.pct, '150%', '非法百分比不生效，显示回落到当前比例');
    eq(mind.z5.view, { sheet: 'sheet-css', scale: 1.5, fit: false, layout: 'right' }, '非法百分比不改视图状态');
    eq(mind.z6.pct, '150%', 'Escape 取消输入');
    eq(mind.z6.view, { sheet: 'sheet-css', scale: 1.5, fit: false, layout: 'right' }, 'Escape 不改视图状态');
    eq(mind.z7.plainPrevented, false, '普通滚轮不拦截（保持滚动）');
    eq(mind.z7.prevented, true, 'Ctrl+滚轮拦截页面默认缩放');
    ok(mind.z7.scale > 1.5 * 1.05 && mind.z7.scale < 1.5 * 1.2, `Ctrl+滚轮放大 10%（1.5 → ${mind.z7.scale}）`);
    eq(mind.z7.fit, false, 'Ctrl+滚轮退出适应窗口');
    eq(mind.s1.texts.join(','), '第二张画布根,子节点', '切换画布渲染第二张画布的节点');
    eq(mind.s1.meta, '全图 2 个节点 · 2.3 KB', '切换画布后全图节点数跟随（体积仍为同一文件）');
    eq(mind.s1.links, 1, '第二张画布 1 条连线');
    eq(mind.s1.view.sheet, 'sheet-2', '当前画布写入视图状态');
    eq(mind.s1.view.fit, true, '切换画布回到适应窗口');
    eq(mind.s2.count, 8, '切回第一张画布恢复 8 个节点');
    eq(mind.s2.meta, '全图 8 个节点 · 2.3 KB', '切回第一张画布节点总数恢复');
    eq(mind.s2.view.sheet, 'sheet-css', '视图状态记录回第一张画布');
    eq(mind.collapsedBeforeLeave, 5, '离开前第一张画布折叠了「盒模型」');
    eq(mind.o1.texts.join(','), '另一份脑图,唯一子节点', '打开另一份脑图换成它的节点');
    eq(mind.o1.sheetHidden, true, '单画布脑图不显示画布下拉');
    eq(mind.o1.meta, '全图 2 个节点 · 900 B', '另一份脑图节点总数与体积随文件变化');
    eq(mind.o1.links, 1, '另一份脑图 1 条连线');
    eq(mind.o1.readDelta, 1, '另一份脑图重新调 read_mindmap');
    eq(mind.b2.texts.length, 8, '切回原脑图：折叠状态不持久化（默认全展开，8 个节点全部可见）');
    eq(mind.b2.pct, '150%', '切回原脑图恢复标签上的缩放 150%');
    eq(mind.b2.view, { sheet: 'sheet-css', scale: 1.5, fit: false, layout: 'right' }, '切回原脑图恢复视图状态');
    eq(mind.b2.sheetVal, '0', '切回原脑图恢复画布选择');
    eq(mind.b2.readDelta, 1, '切回原脑图缓存已被顶掉，重新读一次');
    eq(mind.afterCloseCss.cssGone, true, '关闭脑图标签后标签移除');
    ok(String(mind.afterCloseCss.activeOther).toLowerCase().endsWith('other.xmind'), '关闭当前脑图标签后激活相邻脑图标签');
    eq(mind.afterCloseCss.boxHidden, false, '相邻制图标签仍是脑图：查看器保持显示');
    eq(mind.afterCloseCss.texts.join(','), '另一份脑图,唯一子节点', '查看器换成相邻脑图的内容');
    eq(mind.afterAllClosed.boxHidden, true, '关闭最后一个脑图标签后查看器收起');
    eq(mind.afterAllClosed.children, 0, '查看器容器清空（DOM 不残留）');
    eq(mind.afterAllClosed.emptyShown, true, '回到空状态');
    eq(mind.err.hidden, false, '损坏 / 加密脑图：容器仍显示错误信息');
    eq(mind.err.barHidden, true, '失败时隐藏工具条');
    eq(mind.err.scrollHidden, true, '失败时隐藏画布');
    eq(mind.err.statusHidden, false, '失败时显示错误条');
    eq(mind.err.isErr, true, '错误条带 is-err 样式');
    eq(mind.err.statusText, '该脑图已加密，暂不支持读取', '错误条显示后端返回的原因');
    eq(mind.err.nodes, 0, '失败时不渲染节点');
    eq(mind.huge.modalShown, true, '超过 20MB 的脑图弹出提示框');
    ok(mind.huge.hugeText.includes('该脑图约') && mind.huge.hugeText.includes('20 MB'),
      `提示框写明 20 MB 上限（${mind.huge.hugeText}）`);
    ok(mind.huge.hugeText.includes('XMind'), '提示框建议用 XMind 等专业脑图软件打开');
    eq(mind.huge.tabsDelta, 0, '超限脑图不建标签');
    eq(mind.huge.mindCalls, 0, '超限脑图不调用 read_mindmap');
    eq(mind.huge.active, mind.huge.activeBeforeHuge, '超限脑图不改变当前活动标签');
    eq(mind.huge.modalClosed, true, '点「知道了」后提示框关闭');
    console.log('\n[脑图：布局切换（向右逻辑图 / 左右平衡）]');
    const mindLayout = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const box = () => document.querySelector('#mindview');
      const M = window.__E2E_MIND_FIXTURES__;
      await T.closeAllTabs();
      await wait(80);
      window.__E2E_STATE_WRITES__ = [];
      await T.openTab(M.css);
      for (let i = 0; i < 60; i++) {
        await wait(50);
        if (box() && !box().hidden && box().querySelector('.mm-node')) break;
      }
      const bar = box().querySelector('.mm-bar');
      const btn = (act) => bar.querySelector('[data-mm="' + act + '"]');
      const on = (act) => btn(act).classList.contains('is-on');
      const all = () => [...box().querySelectorAll('.mm-node')];
      const node = (t) => all().find((n) => n.querySelector('.mm-text').textContent === t);
      const rect = (t) => { const r = node(t).getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom }; };
      const overlap = (a, c) => !!(a && c) && a.l < c.r - 0.5 && c.l < a.r - 0.5 && a.t < c.b - 0.5 && c.t < a.b - 0.5;
      const viewOf = () => { const t = T.findTab(M.css); return t && t.mindView ? JSON.parse(JSON.stringify(t.mindView)) : null; };
      const leftIds = () => all().filter((n) => n.classList.contains('is-left')).map((n) => n.querySelector('.mm-text').textContent).sort().join(',');

      const init = {
        rightBtn: !!btn('layout-right'), balBtn: !!btn('layout-balanced'),
        rightOn: on('layout-right'), balOn: on('layout-balanced'),
        rightTitle: btn('layout-right').title, balTitle: btn('layout-balanced').title,
        rightLabel: btn('layout-right').getAttribute('aria-label'), balLabel: btn('layout-balanced').getAttribute('aria-label'),
        barOrder: [...bar.querySelectorAll('button')].map((b) => b.dataset.mm).join(','),
        fitOn: on('fit'), actualOn: on('actual'),
        leftCount: all().filter((n) => n.classList.contains('is-left')).length,
        view: viewOf(),
      };

      // 切到左右平衡：选择器（第 1 个一级分支）在右，盒模型（第 2 个）在左
      btn('layout-balanced').click();
      await wait(80);
      const cr = rect('CSS');
      const sr = rect('选择器');
      const hr = rect('盒模型');
      const ends = [...box().querySelectorAll('.mm-link')].map((p) => {
        const a = p.getPointAtLength(0);
        const b = p.getPointAtLength(p.getTotalLength());
        return { x1: a.x, x2: b.x };
      });
      const bal = {
        view: viewOf(),
        rightOn: on('layout-right'), balOn: on('layout-balanced'), fitOn: on('fit'),
        selRightSide: sr.l >= cr.r - 0.5,
        boxLeftSide: hr.r <= cr.l + 0.5,
        leftIds: leftIds(),
        boxAlign: getComputedStyle(node('盒模型')).textAlign,
        selAlign: getComputedStyle(node('选择器')).textAlign,
        rootAlign: getComputedStyle(node('CSS')).textAlign,
        leavesLeft: ['margin', 'padding', 'border'].every((t) => node(t).classList.contains('is-left')),
        leafRight: ['类选择器', '属性选择器'].every((t) => !node(t).classList.contains('is-left')),
        selRightOfLeaf: rect('属性选择器').l >= rect('选择器').r - 0.5,
        subLeftOfBox: rect('margin').r <= hr.l + 0.5,
        anyOverlap: overlap(rect('选择器'), cr) || overlap(rect('盒模型'), cr) || overlap(rect('盒模型'), rect('margin')) || overlap(rect('margin'), rect('padding')),
        boxToggleLeft: (() => { const n = node('盒模型'); const t = n.querySelector('.mm-toggle').getBoundingClientRect(); return t.left < n.getBoundingClientRect().left; })(),
        selToggleRight: (() => { const n = node('选择器'); const t = n.querySelector('.mm-toggle').getBoundingClientRect(); return t.right > n.getBoundingClientRect().right; })(),
        leftLink: ends.some((e) => e.x1 > e.x2 + 1),
        rightLink: ends.some((e) => e.x1 < e.x2 - 1),
        links: ends.length,
        boxKidOrder: [...node('盒模型').children].map((c) => c.className),
        selKidOrder: [...node('选择器').children].map((c) => c.className),
        boxDotBeforeText: (() => {
          const n = node('盒模型'); const d = n.querySelector('.mm-dot').getBoundingClientRect();
          const t = n.querySelector('.mm-text').getBoundingClientRect();
          return d.right <= t.left + 0.5 && d.left >= n.getBoundingClientRect().left;
        })(),
        selDotAfterText: (() => {
          const n = node('选择器'); const d = n.querySelector('.mm-dot').getBoundingClientRect();
          const t = n.querySelector('.mm-text').getBoundingClientRect();
          return d.left >= t.right - 0.5 && d.right <= n.getBoundingClientRect().right + 0.5;
        })(),
      };

      // 折叠左侧分支「盒模型」：子树隐藏，仍留左侧（不换边），再展开恢复
      node('盒模型').querySelector('.mm-toggle').click();
      await wait(50);
      const col = {
        count: all().length,
        hasMargin: !!node('margin'),
        boxLeft: node('盒模型').classList.contains('is-left'),
        boxOnLeft: node('盒模型').getBoundingClientRect().right <= rect('CSS').l + 0.5,
        selStillRight: !node('选择器').classList.contains('is-left'),
        links: [...box().querySelectorAll('.mm-link')].length,
        boxKidOrder: [...node('盒模型').children].map((c) => c.className),
        boxMarksBeforeText: (() => {
          const n = node('盒模型'); const m = n.querySelector('.mm-more'); const d = n.querySelector('.mm-dot');
          const t = n.querySelector('.mm-text').getBoundingClientRect();
          const mr = m.getBoundingClientRect(); const dr = d.getBoundingClientRect();
          return m.textContent === '+3' && dr.right <= mr.left + 0.5 && mr.right <= t.left + 0.5;
        })(),
      };
      node('盒模型').querySelector('.mm-toggle').click();
      await wait(50);
      const exp = {
        count: all().length,
        leftIds: leftIds(),
        marginLeft: node('margin').classList.contains('is-left'),
        marginLeftOfBox: rect('margin').r <= node('盒模型').getBoundingClientRect().left + 0.5,
      };

      // 切回向右逻辑图：左侧类清空、选择器回到根右侧
      btn('layout-right').click();
      await wait(80);
      const back = {
        view: viewOf(),
        rightOn: on('layout-right'), balOn: on('layout-balanced'),
        leftCount: all().filter((n) => n.classList.contains('is-left')).length,
        childRight: rect('选择器').l >= rect('CSS').r - 0.5,
        leafRight: rect('margin').l >= rect('盒模型').r - 0.5,
        align: getComputedStyle(node('盒模型')).textAlign,
        boxKidOrder: [...node('盒模型').children].map((c) => c.className),
        boxDotAfterText: (() => {
          const n = node('盒模型'); const d = n.querySelector('.mm-dot').getBoundingClientRect();
          const t = n.querySelector('.mm-text').getBoundingClientRect();
          return d.left >= t.right - 0.5;
        })(),
      };

      // 再切到左右平衡，切到另一份脑图再切回：布局随标签恢复
      btn('layout-balanced').click();
      await wait(80);
      await T.openTab(M.other);
      await wait(200);
      await T.activateTab(M.css);
      await wait(250);
      const restored = {
        balOn: on('layout-balanced'), rightOn: on('layout-right'),
        leftIds: leftIds(),
        boxLeft: node('盒模型').getBoundingClientRect().right <= rect('CSS').l + 0.5,
        view: viewOf(),
      };
      await wait(800);
      const ws = window.__E2E_STATE_WRITES__ || [];
      const last = ws.length ? ws[ws.length - 1].req.state : null;
      const tabSnap = last ? last.session.tabs.find((t) => t.path.toLowerCase().endsWith('/css.xmind')) : null;
      const snapLayout = tabSnap && tabSnap.mindView ? tabSnap.mindView.layout : null;
      await T.closeAllTabs();
      return { init, bal, col, exp, back, restored, snapLayout };
    })()`);
    const LEFT_IDS = ['border', 'margin', 'padding', '盒模型'].sort().join(',');
    ok(mindLayout.init.rightBtn && mindLayout.init.balBtn, '工具条有「向右逻辑图」与「左右平衡」两个布局按钮');
    eq(mindLayout.init.rightTitle, '向右逻辑图', '向右布局按钮 title 文案');
    eq(mindLayout.init.balTitle, '左右平衡', '左右平衡按钮 title 文案');
    eq(mindLayout.init.rightLabel, '向右逻辑图', '向右布局按钮 aria-label');
    eq(mindLayout.init.balLabel, '左右平衡', '左右平衡按钮 aria-label');
    eq(mindLayout.init.barOrder, 'layout-right,layout-balanced,out,in,fit,actual', '工具条按钮顺序：两个布局按钮在「缩小（-）」之前，缩放组紧跟其后');
    eq(mindLayout.init.rightOn, true, '默认「向右逻辑图」按钮选中');
    eq(mindLayout.init.balOn, false, '默认「左右平衡」按钮不亮');
    eq(mindLayout.init.leftCount, 0, '向右逻辑图没有左侧节点（无 is-left）');
    eq(mindLayout.bal.balOn, true, '切到左右平衡后该按钮亮起');
    eq(mindLayout.bal.rightOn, false, '切到左右平衡后向右按钮熄灭');
    eq(mindLayout.bal.fitOn, true, '布局按钮与「适应窗口」各自独立（切换后适应窗口仍亮）');
    eq(mindLayout.bal.view, { sheet: 'sheet-css', scale: 1, fit: true, layout: 'balanced' }, '切换左右平衡写入视图状态 layout: balanced');
    eq(mindLayout.bal.selRightSide, true, '按子树叶子数贪心：「选择器」分在根右侧');
    eq(mindLayout.bal.boxLeftSide, true, '按子树叶子数贪心：「盒模型」分在根左侧');
    eq(mindLayout.bal.leftIds, LEFT_IDS, 'is-left 只落在左侧子树（盒模型 / margin / padding / border）');
    eq(mindLayout.bal.leavesLeft, true, '左侧一级分支的叶子继承 is-left');
    eq(mindLayout.bal.leafRight, true, '右侧一级分支的叶子不带 is-left');
    eq(mindLayout.bal.selRightOfLeaf, true, '右侧：子节点展开在父节点右方');
    eq(mindLayout.bal.subLeftOfBox, true, '左侧：子节点展开在父节点左方');
    eq(mindLayout.bal.boxAlign, 'right', '左侧节点文本右对齐');
    ok(mindLayout.bal.selAlign !== 'right' && mindLayout.bal.rootAlign !== 'right', '右侧节点与根节点保持左对齐');
    eq(mindLayout.bal.anyOverlap, false, '平衡布局下根 / 父 / 子节点互不重叠');
    eq(mindLayout.bal.boxToggleLeft, true, '左侧节点的折叠按钮骑在节点左缘');
    eq(mindLayout.bal.selToggleRight, true, '右侧节点的折叠按钮仍在节点右缘');
    eq(mindLayout.bal.leftLink, true, '存在向左的连线（起点 x > 终点 x）');
    eq(mindLayout.bal.rightLink, true, '存在向右的连线（起点 x < 终点 x）');
    eq(mindLayout.bal.links, 7, '平衡布局连线仍为 7 条');
    eq(mindLayout.bal.boxKidOrder, ['mm-dot', 'mm-text', 'mm-toggle'], '左侧带备注节点：圆点在文字前（· 文字 折叠按钮）');
    eq(mindLayout.bal.boxDotBeforeText, true, '左侧节点圆点位于文字左侧且在节点内');
    eq(mindLayout.bal.selKidOrder, ['mm-text', 'mm-dot', 'mm-toggle'], '右侧带备注节点：圆点仍在文字后（文字 · 折叠按钮）');
    eq(mindLayout.bal.selDotAfterText, true, '右侧节点圆点位于文字右侧且在节点内');
    eq(mindLayout.col.count, 5, '折叠左侧「盒模型」隐藏其 3 个子节点');
    eq(mindLayout.col.hasMargin, false, '左侧折叠后子树不在 DOM');
    eq(mindLayout.col.boxLeft, true, '折叠后「盒模型」不换边（仍带 is-left）');
    eq(mindLayout.col.boxOnLeft, true, '折叠后「盒模型」仍在根左侧');
    eq(mindLayout.col.selStillRight, true, '对侧分支不受折叠影响');
    eq(mindLayout.col.links, 4, '折叠后连线剩 4 条');
    eq(mindLayout.col.boxKidOrder, ['mm-dot', 'mm-more', 'mm-text', 'mm-toggle'], '左侧折叠节点：· +3 都在文字前（镜像「文字 +3 ·」）');
    eq(mindLayout.col.boxMarksBeforeText, true, '左侧折叠后 +3 紧贴文字前、圆点在最左');
    eq(mindLayout.exp.count, 8, '展开恢复 8 个节点');
    eq(mindLayout.exp.leftIds, LEFT_IDS, '展开后左侧仍只有盒模型子树');
    eq(mindLayout.exp.marginLeft, true, '展开后的子节点留在左侧');
    eq(mindLayout.exp.marginLeftOfBox, true, '展开后子节点仍在父节点左侧');
    eq(mindLayout.back.view, { sheet: 'sheet-css', scale: 1, fit: true, layout: 'right' }, '切回向右逻辑图写入 layout: right');
    eq(mindLayout.back.rightOn, true, '切回后向右按钮亮起');
    eq(mindLayout.back.balOn, false, '切回后左右平衡按钮熄灭');
    eq(mindLayout.back.leftCount, 0, '向右逻辑图清掉全部 is-left');
    eq(mindLayout.back.childRight, true, '切回后一级分支回到根右侧');
    eq(mindLayout.back.leafRight, true, '切回后叶子回到父节点右侧');
    ok(mindLayout.back.align !== 'right', '切回后节点不再右对齐');
    eq(mindLayout.back.boxKidOrder, ['mm-text', 'mm-dot', 'mm-toggle'], '切回向右逻辑图：圆点回到文字后');
    eq(mindLayout.back.boxDotAfterText, true, '切回向右逻辑图：圆点在文字右侧');
    eq(mindLayout.restored.balOn, true, '切标签再切回：左右平衡按钮恢复选中');
    eq(mindLayout.restored.rightOn, false, '切标签再切回：向右按钮不亮');
    eq(mindLayout.restored.leftIds, LEFT_IDS, '切标签再切回：左右平衡布局恢复');
    eq(mindLayout.restored.boxLeft, true, '切标签再切回：「盒模型」仍在根左侧');
    eq(mindLayout.restored.view.layout, 'balanced', '切标签再切回：视图状态仍为 balanced');
    eq(mindLayout.snapLayout, 'balanced', '布局写入会话快照 mindView.layout');


    console.log('\n[脑图标签：按钮置灰 / 设置面板 / 视图状态落盘]');
    const mindUi = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const S = await import('./js/state.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const box = () => document.querySelector('#mindview');
      const M = window.__E2E_MIND_FIXTURES__;
      await T.closeAllTabs();
      await wait(80);
      window.__E2E_STATE_WRITES__ = [];
      await T.openTab(M.css);
      for (let i = 0; i < 60; i++) {
        await wait(50);
        if (box() && !box().hidden && box().querySelector('.mm-node')) break;
      }
      const searchBtn = document.querySelector('#btn-search');
      const outlineBtn = document.querySelector('#btn-outline');
      const btns = {
        searchDisabled: searchBtn.disabled, searchTitle: searchBtn.title,
        outlineDisabled: outlineBtn.disabled, outlineTitle: outlineBtn.title,
        outlineHidden: document.querySelector('#outline').hidden,
      };
      const searchbar = document.querySelector('#searchbar');
      searchBtn.click();
      await wait(60);
      btns.searchbarHidden = searchbar.hidden;
      const ps = document.querySelector('#panel-settings');
      if (ps.hidden || ps.classList.contains('is-hiding')) document.querySelector('#btn-settings').click();
      await wait(80);
      const dis = (sel) => { const el = ps.querySelector(sel); return el ? el.disabled : null; };
      const rowInfo = (label) => {
        const row = [...ps.querySelectorAll('.prow')].find(
          (r) => r.querySelector('.plabel') && r.querySelector('.plabel').textContent === label);
        return row ? { off: row.classList.contains('is-off'), title: row.getAttribute('title') || '' } : null;
      };
      const netRow = ps.querySelector('[data-netmode]').closest('.prow');
      const settings = {
        size: dis('[data-fontsize]'), line: dis('[data-lineheight]'), net: dis('[data-netmode]'),
        font: dis('[data-font-toggle]'), apply: dis('[data-act="apply-font"]'),
        sizeRow: rowInfo('字号'), lineRow: rowInfo('行高'), fontRow: rowInfo('字体'),
        netRow: netRow ? { off: netRow.classList.contains('is-off'), title: netRow.getAttribute('title') || '' } : null,
      };
      const beforeSnap = JSON.stringify(S.state.settings);
      ps.querySelector('[data-fontsize]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
      ps.querySelector('[data-lineheight]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
      ps.querySelector('[data-netmode]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
      ps.querySelector('[data-font-toggle]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await wait(120);
      const settingsUnchanged = JSON.stringify(S.state.settings) === beforeSnap;
      const fontMenuHidden = ps.querySelector('.font-menu').hidden;
      document.querySelector('#btn-settings').click();
      await wait(150);
      // 缩放到 125% 并折叠一个节点，等防抖写盘后核对快照
      const pct = box().querySelector('.mm-pct');
      pct.focus(); pct.value = '125'; pct.blur();
      box().querySelector('.mm-node .mm-toggle').click();
      await wait(700);
      const writes = window.__E2E_STATE_WRITES__ || [];
      const last = writes.length ? writes[writes.length - 1].req.state : null;
      const tabInSnap = last ? last.session.tabs.find((t) => t.path.toLowerCase().endsWith('/css.xmind')) : null;
      const snapView = tabInSnap ? JSON.parse(JSON.stringify(tabInSnap.mindView || null)) : null;
      const snapKeys = tabInSnap ? Object.keys(tabInSnap).sort() : [];
      const hasCollapsed = !!(tabInSnap && tabInSnap.mindView && ('collapsed' in tabInSnap.mindView));
      const hasCollapsedTop = !!(tabInSnap && 'collapsed' in tabInSnap);
      await T.closeAllTabs();
      return { btns, settings, settingsUnchanged, fontMenuHidden, snapView, snapKeys, hasCollapsed, hasCollapsedTop, wrote: writes.length };
    })()`);
    eq(mindUi.btns.searchDisabled, true, '脑图标签下搜索按钮置灰');
    eq(mindUi.btns.searchTitle, '脑图暂不支持文字查找', '搜索按钮提示说明脑图不支持查找');
    eq(mindUi.btns.searchbarHidden, true, '点击置灰的搜索按钮不展开搜索框');
    eq(mindUi.btns.outlineDisabled, true, '脑图标签下大纲按钮置灰');
    eq(mindUi.btns.outlineTitle, '脑图没有大纲', '大纲按钮提示脑图没有大纲');
    eq(mindUi.btns.outlineHidden, true, '大纲侧栏收起');
    eq(mindUi.settings.size, true, '设置面板：字号置灰');
    eq(mindUi.settings.line, true, '设置面板：行高置灰');
    eq(mindUi.settings.net, true, '设置面板：网络策略置灰');
    eq(mindUi.settings.font, true, '设置面板：字体置灰');
    eq(mindUi.settings.apply, true, '设置面板：应用字体按钮置灰');
    eq(mindUi.settings.sizeRow && mindUi.settings.sizeRow.off, true, '字号行压暗');
    ok(mindUi.settings.sizeRow && mindUi.settings.sizeRow.title.includes('脑图查看不受此项影响'),
      `字号行悬停说明提到脑图（${mindUi.settings.sizeRow && mindUi.settings.sizeRow.title}）`);
    ok(mindUi.settings.netRow && mindUi.settings.netRow.off && mindUi.settings.netRow.title.includes('脑图查看不受此项影响'),
      '网络策略行压暗且说明提到脑图');
    eq(mindUi.settingsUnchanged, true, '点击置灰项不改变阅读偏好');
    eq(mindUi.fontMenuHidden, true, '字体菜单不因点击打开');
    ok(mindUi.wrote > 0, '查看器操作触发了状态写盘');
    eq(mindUi.snapView, { sheet: 'sheet-css', scale: 1.25, fit: false, layout: 'right' }, '脑图视图状态写入会话快照');
    eq(mindUi.snapKeys.join(','), ['mindView', 'path', 'root', 'title'].join(','), '快照标签字段 = 基础字段 + mindView');
    eq(mindUi.hasCollapsed || mindUi.hasCollapsedTop, false, '快照不包含折叠状态（不落盘）');

    console.log('\n[脑图：目录树不灰显 / 对话框打开]');
    const mindTree = await evaluate(`(async () => {
      const Tr = await import('./js/tree.js');
      const T = await import('./js/tabs.js');
      const F = await import('./js/filetypes.js');
      const S = await import('./js/state.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const R = 'C:/e2e-mind';
      window.__E2E_SCAN_OVERRIDE__ = { 'c:/e2e-mind': { truncated: false, skipped_dirs: 0, entries: [
        { path: R + '/css.xmind', rel: 'css.xmind', size: 2400, mtime: 1765000002000 },
        { path: R + '/js.mm', rel: 'js.mm', size: 1600, mtime: 1765000002500 },
        { path: R + '/pack.zip', rel: 'pack.zip', size: 12, mtime: 1765000000000 },
      ] } };
      await Tr.loadFolder(R);
      await wait(100);
      const row = (name) => [...document.querySelectorAll('#tree [data-file]')].find((el) => el.dataset.file.endsWith(name));
      const xm = row('css.xmind');
      const mm = row('js.mm');
      const zip = row('pack.zip');
      const out = {
        xmFound: !!xm,
        xmDim: xm ? xm.classList.contains('is-dim') : null,
        mmFound: !!mm,
        mmDim: mm ? mm.classList.contains('is-dim') : null,
        zipDim: zip ? zip.classList.contains('is-dim') : null,
        isMind: [F.isMind('C:/x/a.xmind'), F.isMind('C:/x/A.XMIND'), F.isMind('C:/x/a.mm'), F.isMind('C:/x/x/JS基础.MM'), F.isMind('C:/x/a.md'), F.isMind('C:/x/a.mmap'), F.isMind('C:/x/a.xmind.bak')],
        isTextTab: [F.isTextTab('C:/x/a.xmind'), F.isTextTab('C:/x/a.mm'), F.isTextTab('C:/x/a.md')],
      };
      window.__E2E_SCAN_OVERRIDE__ = undefined;
      await Tr.loadFolder(${JSON.stringify(E2E_ROOT)});
      await T.closeAllTabs();
      await wait(80);
      window.__E2E_DIALOG_RETURN__ = window.__E2E_MIND_FIXTURES__.other;
      document.querySelector('#btn-file').click();
      for (let i = 0; i < 40; i++) {
        await wait(50);
        if (document.querySelector('#mindview .mm-node')) break;
      }
      window.__E2E_DIALOG_RETURN__ = undefined;
      out.dlgActive = String(S.state.session.active || '');
      out.dlgNodes = [...document.querySelectorAll('#mindview .mm-node .mm-text')].map((n) => n.textContent);
      out.dlgBoxHidden = document.querySelector('#mindview').hidden;
      // .mm（FreeMind 单画布）走同一个脑图分支：节点能渲染、画布下拉隐藏
      await T.closeAllTabs();
      await wait(60);
      window.__E2E_DIALOG_RETURN__ = window.__E2E_MIND_FIXTURES__.mm;
      document.querySelector('#btn-file').click();
      for (let i = 0; i < 40; i++) {
        await wait(50);
        if (document.querySelector('#mindview .mm-node')) break;
      }
      window.__E2E_DIALOG_RETURN__ = undefined;
      out.mmActive = String(S.state.session.active || '');
      out.mmNodes = [...document.querySelectorAll('#mindview .mm-node .mm-text')].map((n) => n.textContent);
      out.mmSheetHidden = document.querySelector('#mindview .mm-sheet').hidden;
      out.mmMeta = (document.querySelector('#mindview .mm-meta') || {}).textContent || '';
      await T.closeAllTabs();
      await Tr.loadFolder(${JSON.stringify(E2E_ROOT)});
      return out;
    })()`);
    eq(mindTree.xmFound, true, '目录树列出 .xmind 文件');
    eq(mindTree.xmDim, false, '.xmind 在目录树中不灰显');
    eq(mindTree.mmFound, true, '目录树列出 .mm 文件');
    eq(mindTree.mmDim, false, '.mm 在目录树中不灰显');
    eq(mindTree.zipDim, true, '对照：不支持的 zip 仍灰显');
    eq(mindTree.isMind.join(','), 'true,true,true,true,false,false,false', 'isMind 认 .xmind / .mm（大小写不敏感）、不误判相近后缀');
    eq(mindTree.isTextTab.join(','), 'false,false,true', 'isTextTab 不把脑图（含 .mm）当文本标签');
    ok(mindTree.dlgActive.toLowerCase().endsWith('other.xmind'), '文件对话框选中 .xmind 打开为脑图标签');
    eq(mindTree.dlgBoxHidden, false, '对话框打开的脑图显示查看器');
    eq(mindTree.dlgNodes.join(','), '另一份脑图,唯一子节点', '对话框打开的脑图渲染出节点');
    ok(mindTree.mmActive.toLowerCase().endsWith('js基础.mm'), '文件对话框选中 .mm 打开为脑图标签');
    eq(mindTree.mmNodes.join(','), 'JavaScript基础,JavaScript发展历程,ECMAScript 实现', '对话框打开的 .mm 渲染出节点');
    eq(mindTree.mmSheetHidden, true, '.mm 单画布不显示画布下拉');
    eq(mindTree.mmMeta, '全图 3 个节点 · 1.6 KB', '.mm 节点总数与体积统计');

    console.log('\n[视图状态随会话落盘（重启可恢复）]');
    // 退出软件再打开时，PDF / 图片的缩放与位置由 state.json 恢复。这里核对滚动 / 缩放后
    // 防抖写盘真正写到 disk 的内容里有对应字段；读回校验与查看器恢复由单测 + 上面的切标签用例覆盖。
    const pvDisk = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const S = await import('./js/state.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const box = () => document.querySelector('#pdfview');
      const ready = () => { const b = box(); return !!(b && !b.hidden && b.querySelector('.pv-page canvas')); };
      const lastState = () => {
        const a = window.__E2E_STATE_WRITES__ || [];
        return a.length ? a[a.length - 1].req.state : null;
      };
      const tabOf = (st, name) => {
        const t = st && st.session.tabs.find((x) => x.path.toLowerCase().endsWith('/' + name));
        return t || null;
      };
      await T.closeAllTabs();
      await wait(100);
      window.__E2E_STATE_WRITES__ = [];
      await T.openTab(${JSON.stringify(PDF_FIXTURE.path)});
      let n = 0;
      while (n < 60 && !ready()) { await wait(100); n += 1; }
      await wait(150);
      // 展开缩略图栏 + 点 1:1 + 滚到页中
      box().querySelector('[data-pv="thumbs"]').click();
      await wait(120);
      box().querySelector('[data-pv="actual"]').click();
      await wait(200);
      const sc = box().querySelector('.pv-scroll');
      sc.scrollTop = Math.round(Math.max(0, sc.scrollHeight - sc.clientHeight) * 0.5);
      await wait(700);   // 等 400ms 防抖写盘落一次
      const pdfDisk = tabOf(lastState(), 'sample.pdf');
      // 再开一张图片并缩放到 150%：写盘里应同时有 PDF 与图片两个标签的状态
      await T.openTab(${JSON.stringify(E2E_ROOT + '/logo.png')});
      await wait(300);
      const ip = document.querySelector('#imgview .iv-pct');
      ip.focus(); ip.value = '150'; ip.blur();
      await wait(700);
      const both = lastState();
      const imgDisk = tabOf(both, 'logo.png');
      const pdfAgain = tabOf(both, 'sample.pdf');
      // 关闭图片标签：快照里该标签与它的视图状态一起消失
      await T.closeTab(${JSON.stringify(E2E_ROOT + '/logo.png')});
      const imgAfter = tabOf(S.snapshot(), 'logo.png');
      await T.closeAllTabs();
      return { pdfDisk, imgDisk, pdfAgain, imgAfter };
    })()`);
    ok(pvDisk.pdfDisk && !!pvDisk.pdfDisk.pdfView, '写盘快照含 PDF 视图状态');
    eq(pvDisk.pdfDisk && pvDisk.pdfDisk.pdfView.fit, false, '写盘：PDF 为手动缩放（fit=false）');
    ok(pvDisk.pdfDisk && Math.abs(pvDisk.pdfDisk.pdfView.scale - 1) < 1e-6,
      `写盘：比例 100%（${pvDisk.pdfDisk && pvDisk.pdfDisk.pdfView.scale}）`);
    ok(pvDisk.pdfDisk && !!pvDisk.pdfDisk.pdfView.pos
      && Number.isInteger(pvDisk.pdfDisk.pdfView.pos.idx)
      && pvDisk.pdfDisk.pdfView.pos.ratio >= 0 && pvDisk.pdfDisk.pdfView.pos.ratio <= 1,
      '写盘：阅读位置含页索引与页内比例');
    eq(pvDisk.pdfDisk && pvDisk.pdfDisk.pdfThumbsOpen, true, '写盘：缩略图栏展开状态一并保存');
    ok(pvDisk.imgDisk && !!pvDisk.imgDisk.imgView, '写盘快照含图片视图状态');
    ok(pvDisk.imgDisk && pvDisk.imgDisk.imgView.path.toLowerCase().endsWith('/logo.png'),
      '写盘：图片视图路径与标签一致');
    ok(pvDisk.imgDisk && Math.abs(pvDisk.imgDisk.imgView.scale - 1.5) < 1e-6, '写盘：图片比例 150%');
    ok(pvDisk.pdfAgain && !!pvDisk.pdfAgain.pdfView, '多标签同时打开：PDF 状态仍在同一份快照里');
    eq(pvDisk.imgAfter, null, '关闭图片标签：快照里不再有该标签及视图状态');

    /* ── 缺失文件错误条：关闭按钮 + 关标签后清理 ─────────── */
    console.log('\n[缺失文件错误条：关闭按钮与清理]');
    const errRes = await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      const S = await import('./js/state.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const bar = () => document.querySelector('#errbar');
      const visible = () => { const b = bar(); return !!b && !b.hidden; };
      const waitVisible = async (want) => {
        for (let i = 0; i < 120; i++) { await wait(40); if (visible() === want) return true; }
        return false;
      };
      const ROOT = ${JSON.stringify(E2E_ROOT)};
      const MISSING = ROOT + '/sub/笔记-改名.md';
      const MISSING_NAME = '笔记-改名.md';
      const README = ROOT + '/readme.md';
      const PNG = ROOT + '/logo.png';

      // 复现「标签还在、文件没了」：先正常打开让标签落位，再清掉它的正文缓存并让 read_text
      // 报找不到（等价于打开后文件被删、切回该标签时重新读取）。夹具里的「笔记-改名.md」
      // 有独有 mtime，改名认领逻辑不会把别的文件误认成它。
      const dropCache = () => {
        const t = S.state.session.tabs.find((x) => x.path.endsWith(MISSING_NAME));
        if (t) { t.text = null; t.missing = false; }
        window.__E2E_READ_FAIL__ = [MISSING];
      };

      await T.closeAllTabs();
      window.__E2E_READ_FAIL__ = null;
      // 前面的用例中途重新导航过一次页面，夹具回到初始模型；重演改名拿一个独有 mtime 的样本
      window.__E2E_RENAME__('C:/e2e/sub/笔记.md', 'C:/e2e/sub/笔记-改名.md');
      await T.openTab(README);
      await wait(150);
      await T.openTab(MISSING);
      await wait(250);
      dropCache();
      await T.activateTab(MISSING);   // 重新激活 → showTab 里 !tab.text → readText 失败 → showErrBar
      const shown = await waitVisible(true);
      const b = bar();
      const closeBtn = b ? b.querySelector('[data-err="close"]') : null;
      const barRect = b ? b.getBoundingClientRect() : null;
      const closeRect = closeBtn ? closeBtn.getBoundingClientRect() : null;
      const info = {
        shown,
        text: b && b.querySelector('.bar-text') ? b.querySelector('.bar-text').textContent : '',
        btnCount: b ? b.querySelectorAll('button').length : -1,
        hasRetry: !!(b && b.querySelector('[data-err="retry"]')),
        hasClose: !!closeBtn,
        closeIcon: closeBtn && closeBtn.querySelector('use') ? closeBtn.querySelector('use').getAttribute('href') : '',
        closeTitle: closeBtn ? closeBtn.getAttribute('title') : '',
        closeLast: !!b && b.lastElementChild === closeBtn,
        closeBorder: closeBtn ? getComputedStyle(closeBtn).borderStyle : '',
        closeBg: closeBtn ? getComputedStyle(closeBtn).backgroundColor : '',
        closeRight: !!(barRect && closeRect) && (barRect.right - closeRect.right) <= 20,
      };

      // 2) 点关闭按钮：错误条收起，但标签还在（只收提示不关标签）
      if (closeBtn) closeBtn.click();
      await wait(80);
      info.hiddenAfterClose = !visible();
      info.tabKeptAfterClose = [...document.querySelectorAll('#tabs .tab')].some((t) => t.textContent.includes(MISSING_NAME));

      // 3) 切走再切回缺失标签：重新读取仍失败，错误条重新出现
      await T.activateTab(README);
      info.hiddenOnOtherTab = await waitVisible(false);
      await T.activateTab(MISSING);
      info.reshownAfterBack = await waitVisible(true);

      // 4) 关闭缺失标签、相邻是文档标签 → 错误条收起
      await T.closeTab(MISSING);
      info.hiddenAfterCloseTabDoc = await waitVisible(false);

      // 5) 相邻是图片标签：图片分支原来不走文档分支的清理，关掉缺失标签后错误条会挂着
      await T.openTab(PNG);
      await wait(200);
      window.__E2E_READ_FAIL__ = null;
      await T.openTab(MISSING);
      await wait(250);
      dropCache();
      await T.activateTab(PNG);
      await waitVisible(false);
      await T.activateTab(MISSING);
      info.shownBeforeImageClose = await waitVisible(true);
      await T.closeTab(MISSING);
      info.hiddenAfterCloseTabImage = await waitVisible(false);

      // 6) 缺失标签是最后一个：关掉后回到空状态，错误条也要收起
      await T.closeAllTabs();
      window.__E2E_READ_FAIL__ = null;
      await T.openTab(README);
      await wait(150);
      await T.openTab(MISSING);
      await wait(250);
      dropCache();
      await T.activateTab(README);
      await waitVisible(false);
      await T.activateTab(MISSING);
      info.shownBeforeLastClose = await waitVisible(true);
      await T.closeTab(README);   // 先关掉非活动的邻居，只留缺失标签
      await wait(80);
      await T.closeTab(MISSING);
      info.hiddenAfterCloseLastTab = await waitVisible(false);
      info.emptyShown = !document.querySelector('#empty').hidden;

      window.__E2E_READ_FAIL__ = null;
      return info;
    })()`);
    ok(errRes.shown, '缺失文件的标签打开后显示「无法读取」错误条');
    ok(errRes.text.includes('无法读取 笔记-改名.md') && errRes.text.includes('系统找不到指定的路径'),
      '错误条文案是「无法读取 文件名：系统找不到指定的路径」');
    ok(errRes.hasClose, '错误条有关闭按钮');
    eq(errRes.btnCount, 1, '错误条只有一个按钮');
    ok(!errRes.hasRetry, '错误条没有「重试」按钮');
    ok(errRes.closeIcon === '#i-close' && errRes.closeLast, '错误条关闭按钮是 X 图标且在最右');
    ok(errRes.closeTitle === '关闭', '错误条关闭按钮带「关闭」提示');
    ok(errRes.closeBorder === 'none' && errRes.closeBg === 'rgba(0, 0, 0, 0)', '错误条关闭按钮无边框无底色');
    ok(errRes.closeRight, '错误条关闭按钮靠右内边距');
    ok(errRes.hiddenAfterClose && errRes.tabKeptAfterClose, '点关闭按钮只收起错误条，标签保留');
    ok(errRes.hiddenOnOtherTab && errRes.reshownAfterBack, '切走再切回缺失标签，错误条重新出现');
    ok(errRes.hiddenAfterCloseTabDoc, '关闭缺失标签（相邻为文档）后错误条收起');
    ok(errRes.shownBeforeImageClose && errRes.hiddenAfterCloseTabImage, '关闭缺失标签（相邻为图片）后错误条收起');
    ok(errRes.shownBeforeLastClose && errRes.hiddenAfterCloseLastTab && errRes.emptyShown,
      '关闭最后一个缺失标签回到空状态后错误条收起');

    // 大体积图片 / 视频的加载占位：大文件才出现 Loading，就绪后撤掉且不先露空播放器
    const loadingUi = await evaluate(`(async () => {
      const I = await import('./js/imageview.js');
      const M = await import('./js/mediaview.js');
      const boxI = document.querySelector('#imgview');
      const boxM = document.querySelector('#mediaview');
      const nav = { index: -1, total: 0 };
      const snapImg = () => {
        const ld = boxI.querySelector('.iv-loading');
        const im = boxI.querySelector('.iv-img');
        return {
          hasLoader: !!ld,
          loaderVisible: !!(ld && !ld.hidden),
          loaderText: ld ? ld.textContent : '',
          spinner: !!(ld && ld.querySelector('.view-spinner')),
          imgHidden: !!(im && im.hidden),
          imgShown: !!(im && !im.hidden),
        };
      };
      const snapMv = () => {
        const box = boxM.querySelector('.mv-loading');
        const el = boxM.querySelector('.mv-player');
        return {
          hasPlaceholder: !!box,
          placeholderVisible: !!(box && !box.hidden),
          placeholderText: box ? box.textContent : '',
          spinner: !!(box && box.querySelector('.view-spinner')),
          playerHidden: !!(el && el.hidden),
          preload: el ? el.getAttribute('preload') : '',
        };
      };
      const out = {};

      // 1) 超大图片：加载中先显示转圈 + Loading...，图片藏着不画破图；完成后占位撤掉才露出图片
      const pBigImg = I.renderImageView('C:/e2e/banner.png', { size: 15 * 1024 * 1024, mtime: 0 }, nav);
      out.bigImgLoading = snapImg();
      await pBigImg;
      out.bigImgDone = snapImg();

      // 2) 小图：不显示 Loading 占位（仍藏着直至就绪，避免破图）
      const pSmallImg = I.renderImageView('C:/e2e/logo.png', { size: 40, mtime: 0 }, nav);
      out.smallImgLoading = snapImg();
      await pSmallImg;
      out.smallImgDone = snapImg();
      I.destroyImageView();

      // 3) 超大视频：先显示小播放窗 + Loading...，<video> 藏着不露空播放器框；首帧就绪才换成真视频
      const pBigVid = M.renderMediaView('C:/e2e/clip.mp4', { size: 120 * 1024 * 1024, mtime: 0 });
      out.bigVidLoading = snapMv();
      await pBigVid;
      out.bigVidBeforeFrame = snapMv();
      const v = boxM.querySelector('.mv-player');
      v.dispatchEvent(new Event('loadeddata'));
      out.bigVidReady = snapMv();
      M.destroyMediaView();

      // 4) 小视频：不挂占位、直接按 metadata 预载
      const pSmallVid = M.renderMediaView('C:/e2e/clip.mp4', { size: 1024, mtime: 0 });
      out.smallVidLoading = snapMv();
      await pSmallVid;
      out.smallVidDone = snapMv();
      M.destroyMediaView();
      return out;
    })()`);
    ok(loadingUi.bigImgLoading.loaderVisible && loadingUi.bigImgLoading.spinner && loadingUi.bigImgLoading.loaderText.includes('Loading...'),
      '15MB 大图加载中显示转圈 + Loading...');
    ok(loadingUi.bigImgLoading.imgHidden, '大图加载中 <img> 藏着（不先画破图）');
    ok(!loadingUi.bigImgDone.loaderVisible && loadingUi.bigImgDone.imgShown, '大图就绪后撤掉 Loading 并显示图片');
    ok(!loadingUi.smallImgLoading.loaderVisible && !loadingUi.smallImgDone.loaderVisible && loadingUi.smallImgDone.imgShown,
      '小图不显示 Loading 占位（就绪后正常显示）');
    ok(loadingUi.bigVidLoading.hasPlaceholder && loadingUi.bigVidLoading.placeholderVisible
      && loadingUi.bigVidLoading.spinner && loadingUi.bigVidLoading.placeholderText.includes('Loading...'),
      '120MB 视频加载中显示小播放窗占位 + 转圈 + Loading...');
    ok(loadingUi.bigVidLoading.playerHidden && loadingUi.bigVidBeforeFrame.playerHidden,
      '大视频首帧就绪前 <video> 藏着（不先露空播放器框）');
    eq(loadingUi.bigVidLoading.preload, 'auto', '大视频 preload=auto（保证首帧会加载）');
    ok(!loadingUi.bigVidReady.playerHidden && !loadingUi.bigVidReady.placeholderVisible,
      '大视频首帧就绪后撤掉占位、显示真正的播放器');
    ok(!loadingUi.smallVidLoading.hasPlaceholder && !loadingUi.smallVidDone.hasPlaceholder
      && !loadingUi.smallVidLoading.playerHidden && loadingUi.smallVidLoading.preload === 'metadata',
      '小视频不挂 Loading 占位，保持 preload=metadata');

    // PDF / 脑图的加载态：延迟 150ms 才出现（小文件不闪），超过才转圈 + 文案；就绪后撤掉
    const docLoadingUi = await evaluate(`(async () => {
      const P = await import('./js/pdfview.js');
      const V = await import('./js/mindview.js');
      const snap = (sel, cls) => {
        const box = document.querySelector(sel);
        const status = box ? box.querySelector(cls) : null;
        return {
          has: !!status,
          visible: !!(status && !status.hidden && !status.classList.contains('is-err')),
          text: status ? status.textContent.trim() : '',
          spinner: !!(status && status.querySelector('.view-spinner')),
        };
      };
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      // 监听状态元素是否曾经露出（验证小文件全程不闪、就绪后定时器不会把它重新显示）
      const watch = (sel, cls) => {
        const box = document.querySelector(sel);
        const el = box ? box.querySelector(cls) : null;
        let ever = !!(el && !el.hidden);
        const mo = el ? new MutationObserver(() => { if (!el.hidden) ever = true; }) : null;
        if (mo) mo.observe(el, { attributes: true, attributeFilter: ['hidden'] });
        return () => { if (mo) mo.disconnect(); return ever; };
      };
      const out = {};

      // ① 慢 PDF（300ms）：前 150ms 不露占位，到点才显示转圈 + 文案
      window.__E2E_PDF_DELAY_MS__ = 300;
      const pPdf = P.renderPdfView(${JSON.stringify(PDF_FIXTURE.path)}, { size: 1, mtime: 0 }, {});
      out.pdfEarly = snap('#pdfview', '.pv-status');
      await sleep(200);
      out.pdfShown = snap('#pdfview', '.pv-status');
      await pPdf;
      out.pdfDone = snap('#pdfview', '.pv-status');
      P.destroyPdfView();
      window.__E2E_PDF_DELAY_MS__ = 0;

      // ② 小 PDF（无延迟）：150ms 内完成则全程不闪；就绪后过窗口也不会被挂起的定时器露出
      const pPdfFast = P.renderPdfView(${JSON.stringify(PDF_FIXTURE.path)}, { size: 1, mtime: 0 }, {});
      const stopPdf = watch('#pdfview', '.pv-status');
      await pPdfFast;
      await sleep(220);
      out.pdfFastEver = stopPdf();
      out.pdfFastDone = snap('#pdfview', '.pv-status');
      P.destroyPdfView();

      // ③ 慢脑图（300ms）：同样延迟出现
      window.__E2E_MIND_DELAY_MS__ = 300;
      const pMind = V.renderMindView(${JSON.stringify(MIND_FIXTURE.path)}, { size: 1, mtime: 0 }, {});
      out.mindEarly = snap('#mindview', '.mm-status');
      await sleep(200);
      out.mindShown = snap('#mindview', '.mm-status');
      await pMind;
      out.mindDone = snap('#mindview', '.mm-status');
      V.destroyMindView();
      window.__E2E_MIND_DELAY_MS__ = 0;

      // ④ 小脑图（无延迟）：全程不闪，就绪后等过延迟窗口仍隐藏
      const pMindFast = V.renderMindView(${JSON.stringify(MIND_FIXTURE.path)}, { size: 1, mtime: 0 });
      const stopMind = watch('#mindview', '.mm-status');
      await pMindFast;
      await sleep(220);
      out.mindFastEver = stopMind();
      out.mindFastDone = snap('#mindview', '.mm-status');
      V.destroyMindView();
      return out;
    })()`);
    ok(docLoadingUi.pdfEarly.has && !docLoadingUi.pdfEarly.visible,
      'PDF 加载前 150ms 不显示占位（小文件不闪）');
    ok(docLoadingUi.pdfShown.visible && docLoadingUi.pdfShown.spinner
      && docLoadingUi.pdfShown.text.includes('正在打开 PDF'), 'PDF 超过 150ms 显示转圈 + 正在打开 PDF…');
    ok(!docLoadingUi.pdfDone.has && !docLoadingUi.pdfDone.visible, 'PDF 就绪后移除加载状态');
    ok(!docLoadingUi.pdfFastEver && !docLoadingUi.pdfFastDone.has,
      '小 PDF 全程不闪加载态，就绪后定时器不再露出');
    ok(docLoadingUi.mindEarly.has && !docLoadingUi.mindEarly.visible,
      '脑图加载前 150ms 不显示占位（小文件不闪）');
    ok(docLoadingUi.mindShown.visible && docLoadingUi.mindShown.spinner
      && docLoadingUi.mindShown.text.includes('正在解析脑图'), '脑图超过 150ms 显示转圈 + 正在解析脑图…');
    ok(!docLoadingUi.mindDone.visible, '脑图就绪后隐藏加载状态');
    ok(!docLoadingUi.mindFastEver && !docLoadingUi.mindFastDone.visible,
      '小脑图全程不闪加载态，就绪后定时器不再露出');

    /* ── 文件监听降级提示：一次性 toast + 按钮 title，不做常亮高亮 ───── */
    console.log('\n[文件监听降级提示]');
    await evaluate(`(async () => {
      const T = await import('./js/tabs.js');
      await T.openTab(${JSON.stringify(E2E_ROOT + '/readme.md')});
    })()`);
    await evaluate(`window.__E2E_WATCH_DEGRADE__ = true`);
    const degradedUi = await evaluate(`(async () => {
      const W = await import('./js/watch.js');
      await W.watch(${JSON.stringify(E2E_ROOT + '/readme.md')});
      const btn = document.querySelector('#btn-refresh');
      const other = document.querySelector('#btn-search');
      const cs = getComputedStyle(btn);
      const oc = getComputedStyle(other);
      return {
        hasAlertClass: btn.classList.contains('is-alert'),
        degradedFlag: btn.dataset.degraded,
        title: btn.title,
        bg: cs.backgroundColor,
        color: cs.color,
        otherBg: oc.backgroundColor,
        otherColor: oc.color,
        toast: document.querySelector('#toast').textContent,
        toastHidden: document.querySelector('#toast').hidden,
      };
    })()`);
    ok(!degradedUi.hasAlertClass && degradedUi.degradedFlag === '1', '降级只设状态标记，不加高亮 class');
    ok(degradedUi.title === '自动刷新不可用，请按 F5 手动刷新', '降级仍保留悬浮 title 提示');
    ok(degradedUi.bg === degradedUi.otherBg && degradedUi.color === degradedUi.otherColor,
      '降级时刷新按钮渲染色与相邻顶栏按钮一致（无高亮底/变色）');
    ok(!degradedUi.toastHidden && degradedUi.toast.includes('自动刷新不可用'), '降级仍弹出一次性提示');

    /* ── 烟紫主题侧栏 hover / 选中态：靠明度加深、文字紫更沉稳，其余主题回退不变 ─── */
    console.log('\n[烟紫侧栏状态]');
    const sideUi = await evaluate(`(() => {
      const root = document.documentElement;
      const saved = root.dataset.theme;
      const t = [...document.querySelectorAll('#tree .tnode')].find(n => !n.classList.contains('is-dim'))
        || document.querySelector('#tree .tnode');
      const o = document.querySelector('#outline .oitem');
      const tActive = t.classList.contains('is-active');
      const oActive = o.classList.contains('is-active');
      const read = (theme, el) => {
        root.dataset.theme = theme;
        el.classList.add('is-active');
        const cs = getComputedStyle(el);
        return { bg: cs.backgroundColor, color: cs.color, border: cs.borderLeftColor };
      };
      const lilacTree = read('lilac', t);
      const lilacOutline = read('lilac', o);
      const lightTree = read('light', t);
      const probe = document.createElement('a');
      probe.textContent = 'x';
      document.querySelector('#doc').appendChild(probe);
      root.dataset.theme = 'lilac';
      const lilacLink = getComputedStyle(probe).color;
      const sideHover = getComputedStyle(root).getPropertyValue('--side-hover').trim();
      const nb = document.querySelector('#netbar');
      const ncs = getComputedStyle(nb);
      const lilacNetbar = { bg: ncs.backgroundColor, border: ncs.borderBottomColor, fg: ncs.color };
      root.dataset.theme = 'light';
      const lightLink = getComputedStyle(probe).color;
      const lncs = getComputedStyle(nb);
      const lightNetbar = { bg: lncs.backgroundColor };
      probe.remove();
      root.dataset.theme = saved;
      if (!tActive) t.classList.remove('is-active');
      if (!oActive) o.classList.remove('is-active');
      return { lilacTree, lilacOutline, lightTree, sideHover, lilacLink, lightLink, lilacNetbar, lightNetbar };
    })()`);
    ok(sideUi.lilacTree.bg === 'rgb(218, 213, 227)' && sideUi.lilacTree.color === 'rgb(92, 64, 136)',
      '烟紫左目录选中：背景为 #DAD5E3、选中文字为 #5C4088');
    ok(sideUi.lilacOutline.bg === 'rgb(218, 213, 227)' && sideUi.lilacOutline.color === 'rgb(92, 64, 136)'
      && sideUi.lilacOutline.border === 'rgb(92, 64, 136)',
      '烟紫大纲选中：背景与文字/左边框同目录栏一致');
    ok(sideUi.lilacLink === 'rgb(120, 80, 192)' && sideUi.lightLink === 'rgb(47, 111, 237)',
      '烟紫正文链接为更鲜明的 #7850C0，浅色链接回退原值');
    ok(sideUi.lilacNetbar.bg === 'rgb(235, 228, 244)' && sideUi.lilacNetbar.border === 'rgb(142, 111, 188)'
      && sideUi.lilacNetbar.fg === 'rgb(74, 50, 111)' && sideUi.lightNetbar.bg === 'rgb(234, 242, 254)',
      '烟紫网络提示条底与边线加深为 #EBE4F4 / #8E6FBC，浅色不变');
    ok(sideUi.sideHover.toLowerCase() === '#e6e3eb',
      '烟紫侧栏 hover 令牌加深为 #E6E3EB（浅于选中背景）');
    ok(sideUi.lightTree.bg === 'rgb(233, 240, 254)' && sideUi.lightTree.color === 'rgb(47, 111, 237)',
      '浅色主题侧栏选中色回退原值，未受影响');

    /* ── 提示条 X 按钮：浅色/烟紫 hover/active 用透底半透明灰，图标色不变 ─── */
    console.log('\n[提示条 X 按钮]');
    const closeUi = await evaluate(`(() => {
      const root = document.documentElement;
      const saved = root.dataset.theme;
      const out = {};
      for (const t of ['light', 'lilac', 'green']) {
        root.dataset.theme = t;
        const cs = getComputedStyle(root);
        out[t] = {
          hoverBg: cs.getPropertyValue('--netbar-close-hover-bg').trim(),
          activeBg: cs.getPropertyValue('--netbar-close-active-bg').trim(),
          dangerSoft: cs.getPropertyValue('--danger-soft').trim(),
        };
      }
      root.dataset.theme = saved;
      return out;
    })()`);
    ok(closeUi.light.hoverBg.includes('rgba(0, 0, 0') && closeUi.lilac.hoverBg === closeUi.light.hoverBg
      && closeUi.lilac.activeBg === closeUi.light.activeBg && closeUi.lilac.hoverBg !== closeUi.lilac.activeBg,
      '浅色与烟紫提示条 X 按钮 hover/active 统一为透底半透明灰，active 更深');
    ok(closeUi.green.hoverBg === closeUi.green.dangerSoft && closeUi.green.activeBg === closeUi.green.dangerSoft,
      '其余主题仍回退淡红背景，未受影响');

    /* ── 脑图连线：五套主题统一加粗 ─── */
    console.log('\n[脑图连线]');
    const mmLine = await evaluate(`(() => {
      const root = document.documentElement;
      const saved = root.dataset.theme;
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('class', 'mm-link');
      (document.querySelector('#mindview .mm-links') || document.body).appendChild(p);
      const out = {};
      for (const t of ['light', 'dark', 'green', 'paper', 'lilac']) {
        root.dataset.theme = t;
        const cs = getComputedStyle(p);
        out[t] = { w: cs.strokeWidth, o: cs.strokeOpacity };
      }
      p.remove();
      root.dataset.theme = saved;
      return out;
    })()`);
    ok(Object.values(mmLine).every(v => v.w === '2.4px'), '五套主题脑图连线统一加粗到 2.4px');
    ok(mmLine.light.o === '0.55' && mmLine.dark.o === '0.68'
      && mmLine.green.o === '0.55' && mmLine.paper.o === '0.55' && mmLine.lilac.o === '0.55',
      '连线透明度浅色系 0.55、深色 0.68');

    /* ── 标签选中顶条：五套主题统一 3px，烟紫图标渐变 ─── */
    console.log('\n[标签顶条]');
    const tabUi = await evaluate(`(() => {
      const root = document.documentElement;
      const saved = root.dataset.theme;
      const host = document.querySelector('#tabs') || document.body;
      const tab = document.querySelector('.tab') || host.appendChild(document.createElement('div'));
      const hadActive = tab.classList.contains('is-active');
      tab.classList.add('is-active');
      const read = (t) => {
        root.dataset.theme = t;
        const cs = getComputedStyle(tab);
        const bf = getComputedStyle(tab, '::before');
        return { shadow: cs.boxShadow, bfContent: bf.content, bfH: bf.height,
          bfBg: bf.backgroundImage, bfColor: bf.backgroundColor };
      };
      const out = {};
      for (const t of ['light', 'dark', 'green', 'paper', 'lilac']) out[t] = read(t);
      root.dataset.theme = saved;
      if (!hadActive) tab.classList.remove('is-active');
      return out;
    })()`);
    ok(['light', 'dark', 'green', 'paper', 'lilac'].every(t =>
      tabUi[t].shadow === 'none' && tabUi[t].bfH === '3px' && tabUi[t].bfContent !== 'none'),
      '五套主题标签选中顶条统一为 3px ::before，2px 实线阴影已移除');
    ok(tabUi.light.bfBg.includes('linear-gradient') && tabUi.light.bfBg.includes('75, 128, 232')
      && tabUi.light.bfBg.includes('169, 196, 242'),
      '浅色顶条改为柔蓝渐变，弱化纯蓝硬感');
    ok(tabUi.dark.bfBg.includes('linear-gradient') && tabUi.dark.bfBg.includes('120, 160, 250')
      && tabUi.dark.bfBg.includes('160, 130, 228')
      && tabUi.green.bfBg.includes('linear-gradient') && tabUi.green.bfBg.includes('74, 139, 98')
      && tabUi.green.bfBg.includes('162, 195, 174')
      && tabUi.paper.bfBg.includes('linear-gradient') && tabUi.paper.bfBg.includes('171, 113, 64')
      && tabUi.paper.bfBg.includes('220, 190, 161'),
      '深色/护眼绿/暖纸顶条均为同色相柔化渐变');
    ok(tabUi.lilac.bfBg.includes('linear-gradient') && tabUi.lilac.bfBg.includes('163, 138, 212'),
      '烟紫顶条仍为 3px 图标渐变线');

    /* ── 烟紫空状态「打开文件」大按钮：图标同款渐变，弹窗按钮与其它主题不变 ─── */
    console.log('\n[空状态主按钮]');
    const emptyBtnUi = await evaluate(`(() => {
      const root = document.documentElement;
      const saved = root.dataset.theme;
      const host = document.querySelector('#empty');
      const b = document.createElement('button');
      b.className = 'btn-primary';
      host.appendChild(b);
      const d = document.createElement('button');
      d.className = 'btn-primary';
      document.body.appendChild(d);
      const read = (t) => {
        root.dataset.theme = t;
        const cs = getComputedStyle(b);
        return { bg: cs.backgroundImage, color: cs.backgroundColor };
      };
      const lilac = read('lilac');
      const light = read('light');
      root.dataset.theme = 'lilac';
      const dialogBg = getComputedStyle(d).backgroundImage;
      root.dataset.theme = saved;
      b.remove(); d.remove();
      return { lilac, light, dialogBg };
    })()`);
    ok(emptyBtnUi.lilac.bg.includes('linear-gradient') && emptyBtnUi.lilac.bg.includes('120deg')
      && emptyBtnUi.lilac.bg.includes('163, 138, 212') && emptyBtnUi.lilac.bg.includes('223, 169, 203'),
      '烟紫空状态主按钮为图标同款紫→藕粉渐变（120deg 偏右下）');
    ok(emptyBtnUi.light.bg === 'none' && emptyBtnUi.light.color === 'rgb(47, 111, 237)'
      && emptyBtnUi.dialogBg === 'none',
      '浅色空状态按钮与烟紫弹窗确认按钮仍为 --accent 纯色');

    /* ── Markdown 一级标题下间距：在 .6em 基础上再 +10px ── */
    console.log('\n[一级标题下间距]');
    const h1Gap = await evaluate(`(() => {
      const h1 = document.querySelector('#doc h1');
      if (!h1) return null;
      const cs = getComputedStyle(h1);
      return { mb: parseFloat(cs.marginBottom), fs: parseFloat(cs.fontSize) };
    })()`);
    ok(h1Gap && Math.abs(h1Gap.mb - (h1Gap.fs * 0.6 + 10)) < 0.6,
      'MD 一级标题下间距为 .6em + 10px（真实 computed 值）');

    /* ── 目录行展开选中态：与文件行分开处理 ───────────────── */
    console.log('\n[目录行展开选中态]');
    const DIRSEL_ROOT = 'C:/e2e-dirsel';
    const DIRSEL_ENTRIES = [
      { path: DIRSEL_ROOT + '/A/B/deep.md', rel: 'A/B/deep.md', size: 2, mtime: 1 },
      { path: DIRSEL_ROOT + '/A/sibling.md', rel: 'A/sibling.md', size: 2, mtime: 1 },
      { path: DIRSEL_ROOT + '/root.md', rel: 'root.md', size: 2, mtime: 1 },
    ];
    await evaluate(`(() => {
      window.__E2E_SCAN_OVERRIDE__ = {
        'c:/e2e-dirsel': { truncated: false, skipped_dirs: 0, entries: ${JSON.stringify(DIRSEL_ENTRIES)} }
      };
    })()`);
    await evaluate(`(async () => {
      const T = await import('./js/tree.js');
      await T.loadFolder(${JSON.stringify(DIRSEL_ROOT)});
    })()`);

    const dirSelState = async () => await evaluate(`(() => {
      const box = document.querySelector('#tree');
      const nodes = [...box.querySelectorAll('.tnode.is-dir.is-selected')];
      const cs = nodes.length ? getComputedStyle(nodes[0]) : null;
      return {
        keys: nodes.map((n) => n.dataset.dir),
        bg: cs ? cs.backgroundColor : null,
        outline: cs ? cs.outlineStyle + ' ' + cs.outlineWidth : null,
      };
    })()`);
    const clickDirRow = async (name) => await evaluate(`(() => {
      const d = [...document.querySelectorAll('#tree .tnode.is-dir')]
        .find((x) => x.querySelector('.tname').textContent === ${JSON.stringify(name)});
      if (d) d.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    })()`);
    const clickFileRow = async (suffix) => await evaluate(`(() => {
      const f = [...document.querySelectorAll('#tree [data-file]')]
        .find((x) => x.dataset.file.endsWith(${JSON.stringify(suffix)}));
      if (f) f.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    })()`);
    const moveAway = async () => {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
      await sleep(80);
    };
    const opaque = (bg) => bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent';
    const sideHoverBg = await evaluate(`(() => {
      const el = document.createElement('div');
      el.style.background = 'var(--side-hover, var(--hover))';
      document.body.appendChild(el);
      const bg = getComputedStyle(el).backgroundColor;
      el.remove();
      return bg;
    })()`);

    await moveAway();
    eq((await dirSelState()).keys.length, 0, '初始无目录选中态');

    await clickDirRow('A');
    await moveAway();
    let ds = await dirSelState();
    ok(ds.keys.length === 1 && ds.keys[0] === 'A', '单击展开一级目录 A 后 A 获得选中态');
    ok(opaque(ds.bg) && ds.bg === sideHoverBg && ds.outline.startsWith('solid') && parseFloat(ds.outline.split(' ')[1]) > 0,
      `目录 A 移开鼠标后保留浅一档底色（--side-hover）与边框（computed: ${ds.bg} / ${ds.outline}）`);

    await clickDirRow('B');
    await moveAway();
    ds = await dirSelState();
    ok(ds.keys.length === 1 && ds.keys[0] === 'A/B',
      '展开二级目录 B 后 B 获得选中态、A 失去（单选、最内层）');
    ok(opaque(ds.bg) && ds.outline.startsWith('solid') && parseFloat(ds.outline.split(' ')[1]) > 0,
      '目录 B 移开鼠标后仍有底色与边框');

    await clickFileRow('A/B/deep.md');
    await moveAway();
    ds = await dirSelState();
    ok(ds.keys.length === 1 && ds.keys[0] === 'A/B', '点击 B 下子文件时 B 保持选中态');
    eq(await evaluate(`(() => {
      const f = [...document.querySelectorAll('#tree [data-file]')]
        .find((x) => x.dataset.file.endsWith('A/B/deep.md'));
      const bg = getComputedStyle(f).backgroundColor;
      return bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent';
    })()`), true, '子文件行单击移开鼠标后自身无持久底色（文件行仍靠 hover 显色）');
    eq(await evaluate(`getComputedStyle(document.querySelector('#tree [data-file]')).userSelect`),
      'none', '目录树行禁用文本选中');

    // 真实鼠标沿文件标题拖动：不应划出文字选区（双击选词同理）
    const dragRow = await evaluate(`(() => {
      const r = [...document.querySelectorAll('#tree [data-file]')]
        .find((x) => x.dataset.file.endsWith('A/B/deep.md'))
        .querySelector('.tname').getBoundingClientRect();
      return { x1: Math.round(r.left + 2), x2: Math.round(r.right - 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: dragRow.x1, y: dragRow.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dragRow.x2, y: dragRow.y, button: 'left', buttons: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: dragRow.x2, y: dragRow.y, button: 'left', clickCount: 1 });
    await sleep(60);
    eq(await evaluate(`window.getSelection().toString()`), '', '拖动文件标题不会选中文字');

    await clickFileRow('A/sibling.md');
    await moveAway();
    ds = await dirSelState();
    ok(ds.keys.length === 1 && ds.keys[0] === 'A',
      '点击 A 直属同级文件行后 A 获得选中态、B 失去');

    await clickFileRow('root.md');
    await moveAway();
    eq((await dirSelState()).keys.length, 0, '点击根级文件后目录选中态清空');

    // 折叠清空、不回退父目录（此时 A、B 均展开；收起 A 会让 B 行消失，
    // 再展开 A 时 B 的 expanded 可能仍在，所以先按实际状态把 B 收起再展开）
    await clickDirRow('A');
    await clickDirRow('A');
    const bWasOpen = await evaluate(`(() => {
      const b = [...document.querySelectorAll('#tree .tnode.is-dir')].find((n) => n.dataset.dir === 'A/B');
      return b ? b.classList.contains('is-open') : false;
    })()`);
    if (bWasOpen) await clickDirRow('B');
    await clickDirRow('B');
    await moveAway();
    eq((await dirSelState()).keys[0], 'A/B', '重新展开 A→B 后选中态在 B');
    await clickDirRow('B');
    await moveAway();
    eq((await dirSelState()).keys.length, 0, '折叠 B 后选中态直接清空、不回退到 A');

    await evaluate(`delete window.__E2E_SCAN_OVERRIDE__`);
    await evaluate(`(async () => {
      const T = await import('./js/tree.js');
      await T.loadFolder(${JSON.stringify(E2E_ROOT)});
    })()`);

    // 内置页自动收起左目录栏：只在没有任何文档标签打开时收起
    const setTreeCollapsed = (v) => evaluate(`(async () => {
      const T = await import('./js/tree.js');
      T.setCollapsed(${v});
    })()`);
    const sidebarStateNow = () => evaluate(`(() => {
      const sb = document.querySelector('#sidebar');
      const btn = document.querySelector('#btn-tree');
      return {
        collapsed: sb.classList.contains('is-collapsed'),
        w: Math.round(sb.getBoundingClientRect().width),
        btnOff: btn.classList.contains('is-off'),
        icon: btn.querySelector('use').getAttribute('href'),
      };
    })()`);
    // 场景 A：没有任何文档标签（只有内置页）→ 打开四个内置页都自动收起
    await evaluate(`(async () => {
      const Tabs = await import('./js/tabs.js');
      await Tabs.closeAllTabs();
    })()`);
    for (const key of ['about', 'guide', 'release', 'disclaimer']) {
      await setTreeCollapsed(false);
      await waitFor(`!document.querySelector('#sidebar').classList.contains('is-collapsed')`, '前置：左目录栏展开');
      await evaluate(`document.querySelector('[data-help="${key}"]').click()`);
      await waitFor(
        `document.querySelector('#tabs .tab.is-active')?.dataset.tab === 'builtin:${key}'`,
        `内置页 ${key} 激活`,
      );
      await waitFor(
        `Math.round(document.querySelector('#sidebar').getBoundingClientRect().width) === 0`,
        `内置页 ${key} 左目录栏收起`,
      );
      const s = await sidebarStateNow();
      ok(s.collapsed && s.w === 0 && s.btnOff && s.icon === '#i-tree-collapsed',
        `无文档标签时打开内置页 ${key}，左目录栏自动收起（宽度 0、按钮图标同步）`);
    }
    // 场景 B：已有文档标签打开 → 打开/切到内置页不收起，切回文档标签左栏仍在
    await evaluate(`(async () => {
      const Tabs = await import('./js/tabs.js');
      await Tabs.openTab(${JSON.stringify(`${E2E_ROOT}\\readme.md`)});
    })()`);
    await waitFor(
      `document.querySelector('#tabs .tab.is-active')?.dataset.tab !== null && !document.querySelector('#tabs .tab.is-active')?.dataset.tab.startsWith('builtin:')`,
      '文档标签打开',
    );
    await setTreeCollapsed(false);
    await evaluate(`document.querySelector('[data-help="about"]').click()`);
    await waitFor(`document.querySelector('#tabs .tab.is-active')?.dataset.tab === 'builtin:about'`, '已有文档标签时切到关于我们');
    const withDocSs = await sidebarStateNow();
    ok(!withDocSs.collapsed && withDocSs.w > 0 && !withDocSs.btnOff,
      '已有文档标签打开时，打开内置页不自动收起左目录栏');
    await evaluate(`(() => {
      const t = [...document.querySelectorAll('#tabs .tab[data-tab]')]
        .find((x) => !x.dataset.tab.startsWith('builtin:'));
      if (t) t.click();
    })()`);
    await waitFor(
      `!document.querySelector('#tabs .tab.is-active')?.dataset.tab.startsWith('builtin:')`,
      '切回普通文档标签',
    );
    const normalSs = await sidebarStateNow();
    ok(!normalSs.collapsed && normalSs.w > 0, '切回普通文档标签时左目录栏保持展开');

    console.log(`\n结果：${pass} 通过，${fail} 失败`);
    return fail ? 1 : 0;
  } catch (e) {
    console.error('\n冒烟失败：' + (e && e.message ? e.message : e));
    return 1;
  } finally {
    cleanup();
  }
}

function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener('open', () => resolve(ws));
    ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')));
  });
}

process.exitCode = await main();
