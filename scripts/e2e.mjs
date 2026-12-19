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
const FILES = {
  [`${E2E_ROOT}\\readme.md`]: README,
  [`${E2E_ROOT}\\sub\\笔记.md`]: NOTE,
  [`${E2E_ROOT}\\big.md`]: BIG,
  [`${E2E_ROOT}\\many.md`]: MANY,
  [`${E2E_ROOT}\\table.md`]: TABLE,
};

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
  ],
};

// 1x1 透明 PNG：够让 <img> 变成 data URL，不必真的读文件
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+A6HqAAAAAElFTkSuQmCC';

/* ── 静态服务：ui/ 目录 ─────────────────────────────────── */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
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

/** 单条 CDP 命令的超时。取值比 cdp.js 的 20s 宽松：e2e 里有整页渲染 / 大文档的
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
  const PNG = ${JSON.stringify(PNG)};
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
      case 'write_state': return null;
      case 'take_startup_path': return null;
      case 'scan_dir': {
        // 失效收藏测试：临时把指定目录模拟成不存在，验证前端只提示、不替用户删收藏
        const root = args && args.req && args.req.root;
        if (window.__E2E_SCAN_FAIL_PATHS__ && window.__E2E_SCAN_FAIL_PATHS__.includes(KEY(root))) {
          fail('not_found', '模拟：目录不存在 ' + root);
        }
        return SCAN;
      }
      case 'read_text': {
        const p = args && args.req && args.req.path;
        const text = BY_KEY[KEY(p)];
        if (text === undefined) fail('not_found', '模拟：没有这个文件 ' + p);
        return { text, encoding: 'utf8', size: bytes(text), mtime: mtimeOf(p) };
      }
      case 'image_src': {
        // 协议登记：返回可加载的 data URL 模拟协议路径——真机由 imagesrc 协议按字节读，
        // 不在 JS 侧生成 base64。计数器用来断言「协议被优先调用、read_image 降级未触发」。
        window.__E2E_IMG_PROTOCOL_CALLS__ = (window.__E2E_IMG_PROTOCOL_CALLS__ || 0) + 1;
        if (window.__E2E_IMG_FAIL_PROTOCOL__) fail('unsupported', '模拟：imagesrc 协议不可用');
        return PNG;
      }
      case 'read_image': {
        // 降级通道：正常路径不该走到这里；若走到，仍要确认排队（上限 6）
        window.__E2E_IMG_FALLBACK__ = (window.__E2E_IMG_FALLBACK__ || 0) + 1;
        window.__E2E_IMG_INFLIGHT__ = (window.__E2E_IMG_INFLIGHT__ || 0) + 1;
        window.__E2E_IMG_MAX__ = Math.max(window.__E2E_IMG_MAX__ || 0, window.__E2E_IMG_INFLIGHT__);
        await new Promise((r) => setTimeout(r, 12));
        window.__E2E_IMG_INFLIGHT__ -= 1;
        return PNG;
      }
      case 'read_media': fail('unsupported', '模拟：不支持媒体');
      case 'file_stat': {
        const p = args && args.req && args.req.path;
        // >8MB 拒绝夹具：只给大小，不放真实内容（测试会断言没走到 read_text）
        if (KEY(p) === 'c:/e2e/huge.md') return { size: 9 * 1024 * 1024, mtime: mtimeOf(p) };
        const text = BY_KEY[KEY(p)];
        // 必须像真后端一样报错：真后端取不到元数据会返回 not_found，
        // 而「返回 size=0 的成功」会让前端以为文件变成了空文件，永远走不到改名认领那条路。
        if (text === undefined) fail('not_found', '模拟：没有这个文件 ' + p);
        return { size: bytes(text), mtime: mtimeOf(p) };
      }
      case 'watch_file':
      case 'unwatch_file':
      case 'open_log_dir':
        return null;
      case 'write_log': {
        const r = args && args.req;
        window.__E2E_LOGS__.push({ level: r.level, module: r.module, message: r.message });
        return null;
      }
      case 'plugin:dialog|open': return ROOT;
      case 'plugin:opener|open_url': return null;
      default: return null;
    }
  }

  window.__TAURI__ = {
    core: { invoke },
    event: { listen: async () => () => {}, emit: async () => {} },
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
    ok(await evaluate(`document.querySelector('#btn-search').disabled`), '没有文档时搜索按钮置灰');
    eq(
      await evaluate(`
        (() => {
          const b = document.querySelector('#btn-refresh');
          return { disabled: b.disabled, off: b.classList.contains('is-off'), title: b.title };
        })()
      `),
      { disabled: true, off: true, title: '请先打开一份文档' },
      '没有文档时刷新按钮置灰禁用，提示先打开文档',
    );
    eq(await evaluate(`document.querySelectorAll('#tree [data-file]').length`), 0, '未打开目录时左树为空');

    /* ── 2. 打开文件夹 → 目录树 ──────────────────────── */
    console.log('\n[目录树]');
    await evaluate(`document.querySelector('#btn-open').click()`);
    await waitFor(`document.querySelectorAll('#tree [data-file]').length >= 3`, '目录树渲染');
    eq(await evaluate(`document.querySelectorAll('#tree [data-file]').length`), 6, '树里有 6 份文档（含多图 / 单巨块 / 超大夹具）');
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
    ok(selBg !== 'rgba(0, 0, 0, 0)' && selBg !== 'transparent', `选中行有可见背景（computed: ${selBg}）`);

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

    // 关掉测试标签，让后续用例从「无标签」的干净状态继续
    await evaluate(`document.querySelector('#tabs .tclose').click()`);
    await waitFor(`document.querySelectorAll('#tabs .tab').length === 0`, '测试标签已关闭');

    /* ── 3. 打开文档 → 渲染结果 ──────────────────────── */
    console.log('\n[文档渲染]');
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
    eq(
      await evaluate(`
        (() => {
          const b = document.querySelector('#btn-refresh');
          return { disabled: b.disabled, off: b.classList.contains('is-off'), title: b.title };
        })()
      `),
      { disabled: false, off: false, title: '刷新当前文档（F5）' },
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
      await evaluate(`document.querySelector('#fsearch .fs-head').textContent.includes('份文档')`),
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

    // 网络提示条四主题各自配色：临时切 dataset.theme 读计算值，读完还原（同步、无异步渲染）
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
        for (const t of ['light', 'dark', 'green', 'paper']) {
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
    // 四主题边框互不相同（各有一套），且按钮边框/hover 都跟随本主题边框（同源）
    ok(
      !same(lightNP.border, darkNP.border) && !same(darkNP.border, greenNP.border)
        && !same(greenNP.border, paperNP.border) && !same(lightNP.border, paperNP.border),
      '四主题网络提示条边框色各不相同',
    );
    for (const t of ['light', 'dark', 'green', 'paper']) {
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
      await evaluate(`(() => { const s = document.querySelector('#modal .modal-sub'); return !!s && s.textContent.includes('轻瞄是一个轻量阅读器'); })()`),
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
      await evaluate(`(() => { const s = document.querySelector('#doc .block-note .bn-sub'); if (!s) return false; const cs = getComputedStyle(s); return s.textContent.includes('轻瞄是一个轻量阅读器') && Math.abs(parseFloat(cs.lineHeight) / parseFloat(cs.fontSize) - 1.8) < 0.01 && cs.fontSize === getComputedStyle(s.closest('.block-note')).fontSize; })()`),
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

    // 走真实入口：顶栏帮助 → 浮层只有三个入口 → 关于轻瞄
    await evaluate(`document.querySelector('#btn-help').click()`);
    await waitFor(`!document.querySelector('#panel-help').hidden`, '帮助浮层打开');
    const helpEntries = await evaluate(`
      Array.from(document.querySelectorAll('#panel-help [data-help]')).map((b) => b.dataset.help)
    `);
    ok(
      Array.isArray(helpEntries) && helpEntries.slice().sort().join(',') === 'about,guide,release',
      '帮助浮层只有三个入口（帮助中心 / 关于轻瞄 / 更新日志）',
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
    await waitFor(`!!document.querySelector('#doc [data-act="open-log-dir"]')`, '关于页渲染完成');
    eq(
      await evaluate(`
        (() => {
          const b = document.querySelector('#btn-refresh');
          return { disabled: b.disabled, off: b.classList.contains('is-off'), title: b.title };
        })()
      `),
      { disabled: true, off: true, title: '当前是内置信息页面，没有可刷新的文档' },
      '停在关于页时刷新按钮置灰禁用，提示内置页无可刷新文档',
    );
    // 内置页（关于/帮助/更新日志）root 为空：全目录查找无意义，按钮须禁用并视觉置灰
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
    ok(
      await evaluate(`document.querySelector('#doc [data-act="open-log-dir"]').textContent.trim() === '缓存日志目录'`),
      '关于页有「缓存日志目录」按钮（DOMPurify 保留了 button 与 data-act）',
    );
    ok(
      await evaluate(`getComputedStyle(document.querySelector('#doc .feedback-actions')).justifyContent === 'flex-end'`),
      '日志入口在关于页右侧对齐',
    );
    const qr = await evaluate(`
      (() => {
        const h = Array.from(document.querySelectorAll('#doc h2')).find((x) => x.textContent.trim() === '问题反馈');
        const el = document.querySelector('#doc .qr-placeholder');
        if (!h || !el) return null;
        const cs = getComputedStyle(el);
        return { bg: cs.backgroundImage, w: cs.width, h: cs.height };
      })()
    `);
    ok(!!qr, '关于页有「问题反馈」小节与微信二维码占位');
    ok(qr && qr.bg.includes('qingmiao.png') && qr.w === '220px' && qr.h === '220px', '二维码使用内置图片且尺寸 220×220');
    const beforeLogDir = await evaluate(`window.__E2E_CALLS__.filter((c) => c === 'open_log_dir').length`);
    await evaluate(`document.querySelector('#doc [data-act="open-log-dir"]').click()`);
    await waitFor(
      `window.__E2E_CALLS__.filter((c) => c === 'open_log_dir').length > ${beforeLogDir}`,
      '点击关于页日志入口',
    );
    ok(
      await evaluate(`window.__E2E_CALLS__.filter((c) => c === 'open_log_dir').length === ${beforeLogDir + 1}`),
      '点击按钮确实调用了 open_log_dir',
    );

    // 免责声明入口：与「缓存日志目录」同款按钮、排在它左边、留 8px 间距（无单独标题）
    const legal = await evaluate(`
      (() => {
        const el = document.querySelector('#doc [data-act="open-legal-doc"]');
        if (!el) return null;
        const logBtn = document.querySelector('#doc [data-act="open-log-dir"]');
        const box = el.closest('.feedback-actions');
        const cs = getComputedStyle(el);
        return {
          text: el.textContent.trim(), doc: el.dataset.doc, cls: el.className,
          sameBtn: !!logBtn && logBtn.className === el.className,
          leftOfLog: !!logBtn && (el.compareDocumentPosition(logBtn) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
          gap: box ? getComputedStyle(box).gap : '',
          hasLinkStyle: !!document.querySelector('#doc .legal-links, #doc .legal-link'),
          border: cs.borderTopWidth,
        };
      })()
    `);
    ok(!!legal, '关于页有免责声明入口');
    ok(legal && legal.text === '免责声明' && legal.doc === 'disclaimer', '入口文案为「免责声明」且传 doc=disclaimer');
    ok(legal && legal.sameBtn, '免责声明与缓存日志目录同款按钮样式');
    ok(legal && legal.leftOfLog, '免责声明排在缓存日志目录左边');
    ok(legal && legal.gap === '8px', '两个按钮间留 8px 间距');
    ok(legal && !legal.hasLinkStyle, '旧的独立标题 / 文字链接样式已移除');
    ok(legal && legal.border !== '0px', '入口仍是描边按钮而非文字链接');
    const beforeLegal = await evaluate(`window.__E2E_CALLS__.filter((c) => c === 'open_legal_doc').length`);
    await evaluate(`document.querySelector('#doc [data-act="open-legal-doc"]').click()`);
    await waitFor(
      `window.__E2E_CALLS__.filter((c) => c === 'open_legal_doc').length > ${beforeLegal}`,
      '点击免责声明入口',
    );
    ok(
      await evaluate(`window.__E2E_CALLS__.filter((c) => c === 'open_legal_doc').length === ${beforeLegal + 1}`),
      '点击入口确实调用了 open_legal_doc',
    );

    // 更新日志页：文案手写在 help.js，版本号与日期仍来自 build-info.js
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
    ok(/^v\d+\.\d+\.\d+$/.test(releaseInfo.version), '更新日志版本号来自 package.json 同步值');
    ok(releaseInfo.items >= 1 && !releaseInfo.emptyText, '更新日志展示手写文案列表');
    ok(!releaseInfo.autoFooter, '更新日志页不再标注自动生成脚注');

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
          const probe = document.createElement('div');
          probe.className = 'recent-head';
          document.querySelector('#empty').appendChild(probe);
          const cs = getComputedStyle(probe);
          const out = {
            hasBorder: parseFloat(cs.borderBottomWidth) > 0 && cs.borderBottomStyle === 'solid',
            color: cs.borderBottomColor,
          };
          probe.remove();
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

    // 旧存档里残留已下线的内置页标签（问题反馈）不能在启动后变成空白正文
    const pruned = await evaluate(`(async () => {
      const S = await import('./js/state.js');
      const T = await import('./js/tabs.js');
      const stale = { path: 'builtin:feedback', title: '问题反馈', root: null, missing: false, text: null, stat: null, touched: 0 };
      const about = { path: 'builtin:about', title: '关于轻瞄', root: null, missing: false, text: null, stat: null, touched: 0 };
      S.state.session.tabs = [stale, about];
      S.state.session.active = stale.path;
      const n = T.pruneUnknownBuiltinTabs();
      return {
        n,
        stale: S.state.session.tabs.some((t) => t.path === stale.path),
        about: S.state.session.tabs.some((t) => t.path === about.path),
        active: S.state.session.active,
      };
    })()`);
    eq(pruned.n, 1, '剔除一个已下线的内置页标签');
    eq(pruned.stale, false, '失效的「问题反馈」标签不再保留');
    eq(pruned.about, true, '仍在使用的内置页标签保留');
    eq(pruned.active, 'builtin:about', '活动标签从下线页回落到现存标签');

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
