// Markdown 渲染管线与后处理（PLAN 3.6）。
// 管线顺序不可调换：marked → DOMPurify → netguard 字符串改写 → 插入 DOM → 后处理 → 位置恢复。

import { marked, DOMPurify, hljs, footnote } from '../vendor/deps.js';
import { readImage, imageSrc, readMedia, mediaSrc, fileStat, trimMemory, errText } from './ipc.js';
import { MEDIA_FALLBACK_MAX, MEDIA_DEFAULT_VOLUME } from './mediaview.js';
import { rewriteRemote, applyPlaceholders, restoreBlocked, isRemote } from './netguard.js';
import { renderMath, renderMermaid } from './diagram.js';
import { splitTopLevel } from './htmlsplit.js';
import {
  repairLinkDestinations, extractMath, splitHeadingId, slugify,
} from './mdprep.js';
import { log } from './log.js';
import { state, isNetAllowed } from './state.js';
import { codeLang, isProseText } from './filetypes.js';
import { $, esc, icon, baseName, toast, safeDecode, confirmDialog, fmtSize } from './dom.js';

// 脚注扩展：在模块顶层注册一次即可（ESM 模块只求值一次），语法为 [^1] / [^1]: 内容
marked.use(footnote());

/* ── 分块渲染参数（DEV 8.1） ────────────────────────────── */

/** 起分块的门槛：HTML 小于这个体积就一次插入（常见文档不走分块，零额外开销） */
const CHUNK_MIN = 2 * 1024 * 1024;
/** 单块目标大小。块越小让出主线程越频繁；content-visibility 也按块跳布局，
 *  块越小滚动/恢复位置时单次布局越轻（15MB 样例：800KB 块 ≈330ms、200KB 块 ≈60ms），
 *  实测总刷新耗时两者相当，所以取 200KB。 */
const CHUNK_BYTES = 200 * 1024;
/** 单次渲染允许高亮的总字符数，超出后代码块退化为纯文本（仍带行号与复制按钮） */
const HL_BUDGET = 1024 * 1024;
/** 单个代码块超过这个长度就不做语法分析，直接纯文本（highlightAuto 是正则回溯大户） */
const HL_BLOCK_MAX = 64 * 1024;
/**
 * 代码 / 配置文件整篇是**一个**代码块，且语言由扩展名已知（不跑 highlightAuto），
 * 所以单块阈值可以比 markdown 里的宽松得多——否则 70KB 的 json 就没有颜色了。
 * 已知语言的 highlight 是线性扫描，512KB 实测在几百毫秒内，不会钉死主线程。
 */
const HL_CODE_MAX = 512 * 1024;
/**
 * 代码视图逐行建 DOM 的上限。超长行软换行要求「一行一个 div + 行号由伪元素生成」，
 * 十万行级的文件（实测 huge.py 约 11 万行）逐行建 DOM 会明显拖慢布局与内存，
 * 所以超过这个行数就退回「整篇一个代码块 + 独立行号列 + 不换行」的旧结构。
 */
const CODE_LINES_MAX = 20000;

/* ── 本地路径解析（DEV 7.6） ─────────────────────────────── */

function normalizeSegments(p) {
  const segs = p.split('/');
  const out = [];
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (i === 0 && /^[a-zA-Z]:$/.test(s)) { out.push(s); continue; }
    if (s === '' || s === '.') continue;
    if (s === '..') {
      if (out.length && !/^[a-zA-Z]:$/.test(out[out.length - 1])) out.pop();
      continue;
    }
    out.push(s);
  }
  if (!out.length) return p;
  if (/^[a-zA-Z]:$/.test(out[0])) {
    return out.length === 1 ? out[0] + '/' : out[0] + '/' + out.slice(1).join('/');
  }
  return out.join('/');
}

/** 把 md 里的相对图片路径按**文档所在目录**解析成绝对路径，处理 `../` 与 URL 编码。 */
export function resolveLocalPath(docPath, rel) {
  let r = safeDecode(String(rel));
  r = r.replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(r) || r.startsWith('/')) return normalizeSegments(r);
  const dir = String(docPath).replace(/\\/g, '/').replace(/\/[^/]*$/, '');
  return normalizeSegments(dir + '/' + r);
}

/* ── 后处理各步骤 ───────────────────────────────────────── */

function highlightAll(root, budget, blockMax = HL_BLOCK_MAX) {
  for (const code of root.querySelectorAll('pre > code')) {
    const m = /(?:language|lang)-([\w+#-]+)/.exec(code.className || '');
    const lang = m ? m[1] : '';
    if (lang === 'mermaid') continue;   // 交给 renderMermaid，别做无意义的高亮
    const src = code.textContent || '';
    // 预算控制：超大文档里逐块 highlightAuto 会把主线程钉死，超预算就退化成纯文本。
    // 行号与复制按钮照旧，不影响可读性，只是没有配色。
    const overBudget = !budget || budget.left < src.length || src.length > blockMax;
    let html;
    try {
      if (overBudget) {
        html = esc(src);
      } else if (lang && hljs.getLanguage(lang)) {
        html = hljs.highlight(src, { language: lang, ignoreIllegals: true }).value;
      } else {
        html = hljs.highlightAuto(src).value;
      }
    } catch {
      html = esc(src);
    }
    if (budget && !overBudget) budget.left -= src.length;
    code.innerHTML = html;
    code.classList.add('hljs');

    // 行号列：与代码同字体/字号/行高才能逐行对齐；重渲染时先清旧列，避免累积
    const pre = code.parentElement;
    const old = pre.querySelector(':scope > .code-gutter');
    if (old) old.remove();
    if (!src) continue;                       // 空代码块不加行号
    const n = src.split('\n').length;
    const nums = new Array(n);
    for (let i = 0; i < n; i++) nums[i] = String(i + 1);
    const gutter = document.createElement('div');
    gutter.className = 'code-gutter';
    gutter.setAttribute('aria-hidden', 'true');
    gutter.textContent = nums.join('\n');
    pre.insertBefore(gutter, code);

    wrapWithCopyBtn(pre, src);
  }
}

/** 复制按钮：包一层定位外壳（不随 pre 的横向滚动移动），复制的是高亮前的纯文本 src。
 *  幂等：重渲染时若已套过外壳就复用，避免重复包裹。 */
function wrapWithCopyBtn(pre, src) {
  let wrap = pre.parentElement;
  if (!wrap || !wrap.classList.contains('code-wrap')) {
    wrap = document.createElement('div');
    wrap.className = 'code-wrap';
    pre.replaceWith(wrap);
    wrap.appendChild(pre);
  }
  if (wrap.querySelector(':scope > .code-copy')) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'code-copy';
  btn.textContent = '复制';
  let resetTimer = null;
  btn.addEventListener('click', () => {
    navigator.clipboard
      .writeText(src)
      .then(() => {
        btn.textContent = '已复制';
        toast('已复制代码', 'ok');
        clearTimeout(resetTimer);
        resetTimer = setTimeout(() => { btn.textContent = '复制'; }, 1200);
      })
      .catch(() => toast('复制失败', 'warn'));
  });
  wrap.appendChild(btn);
}

/**
 * 把高亮后的 HTML 按 \n 拆成逐行片段。跨行的 <span>（多行注释 / 多行字符串）必须在
 * 行尾闭合、行首重开，否则一个未闭合的标签会把后面所有行染成同一个颜色。
 * hljs 的输出只含 <span class="...">，正文里的 < 已被转义成 &lt;，
 * 所以 `<[^>]+>` 只可能匹配到标签本身，不会切到文本里的尖括号。
 */
function splitHtmlLines(html) {
  const lines = [];
  const open = [];
  let cur = '';
  let last = 0;
  const re = /<[^>]+>|\n/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    cur += html.slice(last, m.index);
    last = re.lastIndex;
    const tok = m[0];
    if (tok === '\n') {
      lines.push(cur + open.map((t) => `</${t.name}>`).join(''));
      cur = open.map((t) => t.tok).join('');
    } else if (tok[1] === '/') {
      open.pop();
      cur += tok;
    } else if (tok.endsWith('/>')) {
      cur += tok;
    } else {
      const nm = /^<([a-zA-Z][\w-]*)/.exec(tok);
      if (nm) open.push({ name: nm[1], tok });
      cur += tok;
    }
  }
  cur += html.slice(last);
  lines.push(cur + open.map((t) => `</${t.name}>`).join(''));
  return lines;
}

function wrapTables(root) {
  for (const t of root.querySelectorAll('table')) {
    const p = t.parentElement;
    if (p && p.classList.contains('table-wrap')) continue;
    const w = document.createElement('div');
    w.className = 'table-wrap';
    t.replaceWith(w);
    w.appendChild(t);
  }
}

/** 去掉标题末尾的 `{#id}` 标记：从后往前找文本节点，只动承载标记的那一个。 */
function stripCustomIdMarker(h) {
  const walker = document.createTreeWalker(h, NodeFilter.SHOW_TEXT);
  let last = null;
  let n;
  while ((n = walker.nextNode())) last = n;
  if (!last) return;
  last.nodeValue = String(last.nodeValue || '').replace(/\s*\{#[^\s{}]+\}\s*$/, '');
}

/**
 * 同名标题去重。只在重名时补后缀：第一个用纯 id，第二个 -2、第三个 -3……
 * 这是 GitHub / VS Code 的规则，也是 md 目录 `[标题](#标题)` 能跳转的前提——
 * 若第一个也带后缀，标准锚点就永远找不到目标。手写 id 同样走这里去重。
 */
function uniqueHeadingId(id, ctx) {
  if (!ctx.ids.has(id)) {
    ctx.ids.add(id);
    return id;
  }
  let k = 2;
  while (ctx.ids.has(`${id}-${k}`)) k += 1;
  const out = `${id}-${k}`;
  ctx.ids.add(out);
  return out;
}

/**
 * 给标题定 id 并收集大纲项。
 * 优先级：元素自带 id（原文 HTML 写了 `<h2 id="x">`）> 手写 `{#x}` > 按文本生成。
 * 手写 id 支持的是「点 md 里的 `#x` 能跳过去」——以前只认标题元素已有 id，
 * 于是 `## 概述 {#intro}` 这类写法既跳不过去，还会把 `{#intro}` 原样显示在标题里。
 */
function assignHeadingIds(root, ctx) {
  for (const h of root.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
    if (h.closest('.footnotes')) continue;   // 脚注区的无障碍标题（Footnotes）不进大纲
    const raw = h.textContent || '';
    const custom = splitHeadingId(raw);
    if (!h.id && custom.id) {
      h.id = uniqueHeadingId(custom.id, ctx);
      stripCustomIdMarker(h);
    } else if (!h.id) {
      h.id = uniqueHeadingId(slugify(custom.text), ctx);
    } else {
      ctx.ids.add(h.id);
    }
    ctx.headings.push({
      id: h.id,
      level: Number(h.tagName.slice(1)),
      text: custom.id ? custom.text : raw.trim(),
    });
  }
}

/* ── 折叠块（<details>）开合状态 ──────────────────────────
   刷新 / 切回来都会整篇重渲染，DOM 一换，用户自己点开的折叠块就全合上了。
   状态按「文档内第 n 个 details」记，切标签时随标签对象一起带走。 */

/** 采集当前开合状态：按文档顺序的布尔数组。 */
export function captureDetails(root) {
  if (!root) return [];
  return Array.from(root.querySelectorAll('details')).map((d) => !!d.open);
}

/** 回填开合状态。数量对不上（文档被改过）时只回填前 n 个，不多不少。 */
export function applyDetails(root, list) {
  if (!root || !Array.isArray(list) || !list.length) return;
  const nodes = Array.from(root.querySelectorAll('details'));
  nodes.forEach((d, i) => {
    if (i < list.length) d.open = !!list[i];
  });
}

function freezeTaskLists(root) {
  for (const c of root.querySelectorAll('input[type="checkbox"]')) {
    c.disabled = true;                      // 任务列表只读展示，不可勾选
    c.setAttribute('aria-disabled', 'true');
  }
}

/* ── 本地图片 / 媒体：并发上限与协议降级 ────────────────── */

/**
 * 同时在途的读取请求上限。200 张图一起发 IPC，会把后端线程池、base64 编码与
 * 图片解码线程同时打满，而用户第一屏其实只要最前面几张。
 */
const IO_CONCURRENCY = 6;
let ioActive = 0;
const ioWait = [];

/** 排队执行一次异步读取。用计数 + 等待队列，而不是 Promise.all（那等于不限并发）。 */
function withSlot(run) {
  return new Promise((resolve, reject) => {
    const start = () => {
      ioActive += 1;
      run()
        .then(resolve, reject)
        .finally(() => {
          ioActive -= 1;
          const next = ioWait.shift();
          if (next) next();
        });
    };
    if (ioActive < IO_CONCURRENCY) start();
    else ioWait.push(start);
  });
}

function errPlaceholder(text) {
  const ph = document.createElement('div');
  ph.className = 'ph is-err';
  ph.innerHTML = `${icon('warn', 'ico ph-ico')}<span class="ph-text">${text}</span>`;
  return ph;
}

/**
 * 本地图片：优先走 `imagesrc` 协议（浏览器按字节读、可缓存，不生成 base64 字符串）；
 * 协议不可用时回落到 `read_image` data URL，显示行为与旧版完全一致。
 *
 * `loading=lazy` 只让浏览器延迟「请求」，登记 URL 本身很轻；真正吃内存的是把整张图
 * 编码成 base64 塞进 src，那条路现在只在降级时走。
 */
function loadLocalImages(root, docPath, seq) {
  const imgs = Array.from(root.querySelectorAll('img[data-local-src]'));
  // 一律懒加载：浏览器只解码视口附近的图，视口外的大位图不占内存。
  // 旧判据「>200 张才 lazy」漏掉了 61 张大图这种场景——张数不多但每张解码后好几 MB。
  imgs.forEach((im) => im.setAttribute('loading', 'lazy'));
  for (const im of imgs) {
    const raw = im.getAttribute('data-local-src') || '';
    im.removeAttribute('data-local-src');
    if (!raw || isRemote(raw) || raw.startsWith('data:')) continue;
    // 渲染已被后来的切标签顶掉：连请求都不发——省下的正是「切走之后旧图还在排队读盘」
    if (seq !== renderSeq) return;
    const abs = resolveLocalPath(docPath, raw);
    if (!im.getAttribute('alt')) im.setAttribute('alt', baseName(abs));
    attachImage(im, abs, seq);
  }
}

function attachImage(im, abs, seq) {
  const fail = (e) => {
    if (seq !== renderSeq) return;
    im.replaceWith(errPlaceholder(`图片无法读取：${esc(abs)}（${esc(errText(e))}）`));
  };
  const fallback = () => {
    // 只降一次：data URL 再失败就直接报错，不能来回切（与媒体同构）
    if (im.dataset.imgFallback === '1') return;
    im.dataset.imgFallback = '1';
    withSlot(() => readImage(abs))
      .then((url) => { if (seq === renderSeq) im.src = url; })
      .catch(fail);
  };
  // error 不冒泡，必须挂在元素本身
  im.addEventListener('error', fallback, { once: true });
  imageSrc(abs)
    .then((url) => { if (seq === renderSeq) im.src = url; })
    .catch(fallback);
}

/**
 * 本地音视频：优先走 `mediasrc://` 协议——可拖进度、不吃内存；
 * 播放失败（协议不可用 / 被 CSP 拦）时回落到 data URL，行为等同老版本。
 */
function loadLocalMedia(root, docPath, seq) {
  const nodes = Array.from(root.querySelectorAll('video[data-local-src],audio[data-local-src],source[data-local-src]'));
  for (const m of nodes) {
    const raw = m.getAttribute('data-local-src') || '';
    m.removeAttribute('data-local-src');
    if (!raw || isRemote(raw) || raw.startsWith('data:')) continue;
    if (seq !== renderSeq) return;
    attachMedia(m, resolveLocalPath(docPath, raw), seq);
  }
}

function attachMedia(m, abs, seq) {
  const setSrc = (url) => {
    m.src = url;
    // <source> 的 src 改变后需让父级媒体重新加载候选源
    if (m.tagName === 'SOURCE' && m.parentElement) m.parentElement.load();
  };
  const fail = (e) => {
    if (seq !== renderSeq) return;
    m.replaceWith(errPlaceholder(`媒体无法读取：${esc(abs)}（${esc(errText(e))}）`));
  };
  const fallback = () => {
    // 只降一次：data URL 再失败就直接报错，不能来回切
    if (m.dataset.mediaFallback === '1') return;
    m.dataset.mediaFallback = '1';
    // 与媒体标签同一口径（MEDIA_FALLBACK_MAX）：回落要把整份文件读成 base64 塞进 src，
    // 大文件会带来数百 MB 内存峰值——只对小文件降级，大文件直接报错提示用专业播放器。
    withSlot(() => fileStat(abs))
      .then((st) => {
        if (seq !== renderSeq) return null;
        if (st.size > MEDIA_FALLBACK_MAX) {
          throw new Error(`文件约 ${fmtSize(st.size)}，超过 ${fmtSize(MEDIA_FALLBACK_MAX)} 不走降级读取，请用专业播放器打开`);
        }
        return withSlot(() => readMedia(abs));
      })
      .then((url) => { if (url && seq === renderSeq) setSrc(url); })
      .catch(fail);
  };
  // error 不冒泡，必须挂在元素本身；<source> 的失败由父级 <video> 报
  const host = m.tagName === 'SOURCE' ? m.parentElement || m : m;
  // 默认音量 30%（与媒体标签同口径）：防止源文件本身很响、一播放就吓人
  host.volume = MEDIA_DEFAULT_VOLUME;
  host.addEventListener('error', fallback, { once: true });
  mediaSrc(abs)
    .then((url) => {
      if (seq === renderSeq) setSrc(url);
    })
    .catch(fallback);
}

/* ── 渲染前文本处理 ─────────────────────────────────────── */
// 链接目标空格修复 / 公式抽取 / 标题手写 id 全在 mdprep.js（纯函数，可单测）。
// 这里只保留调用点，规则本身不要搬回来——搬回来 test:state 就够不着了。

/* ── 主入口 ─────────────────────────────────────────────── */

/**
 * 渲染序号：每次 renderInto 自增。分块渲染会跨多帧，期间用户切标签/切文件的
 * 新渲染必须让旧的那次立刻停手，否则两边会往同一个 #doc 里塞内容。
 */
let renderSeq = 0;

function nextFrame() {
  return new Promise((r) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => r());
    else setTimeout(r, 16);
  });
}

/** 大文档渲染进度条（只有块数 > 1 时才出现） */
function showProgress(done, total) {
  const bar = $('#renderbar');
  if (!bar) return;
  const pct = total ? Math.round((done / total) * 100) : 0;
  bar.hidden = false;
  const text = bar.querySelector('.bar-text');
  const fill = bar.querySelector('.bar-track > i');
  if (text) text.textContent = `正在渲染大文档… ${pct}%`;
  if (fill) fill.style.width = `${pct}%`;
}

function hideProgress() {
  const bar = $('#renderbar');
  if (!bar) return;
  bar.hidden = true;
  const fill = bar.querySelector('.bar-track > i');
  if (fill) fill.style.width = '0';
}

/**
 * 临时内存测量（大文档 OOM 排查用）：把 JS 堆与 DOM 节点数写成一行，定位内存花在
 * JS 堆还是 DOM 上。仅大文档（分块路径）才调用，正常文档零开销。排查完可删。
 */
function memLine(el) {
  const m = performance.memory;
  const heap = m
    ? `JS堆=${Math.round(m.usedJSHeapSize / 1048576)}MB/${Math.round(m.totalJSHeapSize / 1048576)}MB`
    : 'JS堆=n/a';
  const nodes = el ? el.getElementsByTagName('*').length : 0;
  const docNodes = document.getElementsByTagName('*').length;
  return `${heap} 阅读区节点=${nodes} 文档总节点=${docNodes}`;
}

/**
 * 把 markdown 文本渲染进 el。
 * 返回 { counts, headings, aborted }：counts 是被拦截的远程资源分类计数；
 * aborted=true 表示渲染途中被后来的一次渲染顶掉，调用方不要再改大纲/滚动位置。
 */
export async function renderInto(el, docPath, text) {
  const seq = ++renderSeq;
  const t0 = performance.now();
  const { md, store } = extractMath(repairLinkDestinations(text));
  const rawHtml = marked.parse(md, { gfm: true, breaks: false });
  const tParse = performance.now();

  // 净化（DOMPurify）与远程改写（DOMParser）各自都会把入参解析成一棵完整 DOM。
  // 15MB 文档是 38 万节点——整篇做一次，等于在旧 DOM 之外再造两棵整篇 DOM，
  // 刷新时就可能把渲染进程顶到 OOM。所以大文档先按顶层边界切开，再逐块净化+改写：
  // 峰值只有一块（约 800KB / 3 万节点），最终结果与整篇处理一致。
  const SANITIZE = {
    ADD_TAGS: ['iframe'],
    // `data` 是 <object> 的地址属性（不是 data-*）。当前 DOMPurify 会把 <object> 整块剥掉，
    // 所以这一项现在用不上；一旦哪天上游放宽 object，netguard 的 object 分支要靠它拿到地址。
    ADD_ATTR: ['srcset', 'loading', 'allowfullscreen', 'sandbox', 'data'],
  };
  let chunks;
  let counts = { img: 0, video: 0, audio: 0, frame: 0, other: 0 };
  let progressTotal = 0;   // 进度条单位数：分块文档 = 净化 × 1 + 建树 × 1
  let progressBase = 0;    // 建树开始前已完成的单位数
  let prevH = 0;
  let prevChars = 0;
  if (rawHtml.length > CHUNK_MIN) {
    // 先切块再动旧 DOM：切成单块说明整篇只有一个顶层元素（一整张大表格 / 一个超长代码块），
    // 分块与 content-visibility 都无从下手。这类文档按原路径渲染就是整篇布局的 OOM 峰值，
    // 所以直接拒绝渲染，只显示提示（仍保留标签，用户可关闭）。
    const pieces = splitTopLevel(rawHtml, CHUNK_BYTES);
    const giant = pieces.find((p) => p.length > CHUNK_MIN);
    if (giant) {
      hideProgress();
      el.classList.remove('large-doc');
      delete el.dataset.ppc;
      delete el.dataset.ppcKey;
      delete el.dataset.chars;
      el.innerHTML =
        '<div class="block-note">' +
        '<div class="bn-title">这份文档无法完整展示</div>' +
        '<p>整篇是一个超大内容块（例如一张大表格或一个超长代码块），无法完整分块渲染。</p>' +
        '<p class="bn-sub">轻瞄是一个轻量阅读器，专注查看 AI 工作流中的 Markdown、PDF、脑图、代码、图片与音视频；大文件请用 VS Code、Typora 等专业工具打开。</p>' +
        '</div>';
      log.info('render', `大文档单块无法分块 HTML=${rawHtml.length} 单块=${giant.length} 已拒绝渲染`);
      await confirmDialog(
        '这份文档是单个超大内容块（整篇一张大表格或一个代码块），无法完整分块渲染。',
        {
          okText: '知道了',
          subText: '轻瞄是一个轻量阅读器，专注查看 AI 工作流中的 Markdown、PDF、脑图、代码、图片与音视频；大文件请用 VS Code、Typora 等专业工具打开。',
        }
      );
      return { counts, headings: [], aborted: seq !== renderSeq, blocked: true };
    }
    // 分块文档：先读旧高度再清空旧 DOM，然后才开始净化。
    // 旧 38 万节点和新块同时驻留是刷新 OOM 的峰值来源；而且旧文档在 DOM 里时，
    // 进度条每更新一次都要顺带重排它（实测 +20ms/帧）。清空后刷新期间是空白+进度条。
    prevH = el.offsetHeight;
    prevChars = Number(el.dataset.chars || 0);
    el.innerHTML = '';
    chunks = [];
    progressTotal = pieces.length * 2;
    progressBase = pieces.length;
    showProgress(0, progressTotal);
    for (let i = 0; i < pieces.length; i++) {
      // 净化改写是纯 CPU 同步活（15MB 文档合计 1~2 秒），不分帧的话这段时间
      // 界面完全没有响应、进度条都不出来——看着就是卡死。逐块做、块间让一帧。
      if (seq !== renderSeq) {
        hideProgress();
        return { counts, headings: [], aborted: true };
      }
      const clean = DOMPurify.sanitize(pieces[i], SANITIZE);
      const r = rewriteRemote(clean);
      chunks.push(r.html);
      for (const k of Object.keys(counts)) counts[k] += r.counts[k] || 0;
      showProgress(i + 1, progressTotal);
      if (i < pieces.length - 1) await nextFrame();
    }
  } else {
    const clean = DOMPurify.sanitize(rawHtml, SANITIZE);
    const r = rewriteRemote(clean);
    chunks = [r.html];
    counts = r.counts;
  }
  const tRewrite = performance.now();

  // 大文档分块：块间让出一帧，主线程不被一次占满（DEV 8.1）
  if (chunks.length > 1) {
    const ms = (a, b) => Math.round(b - a);
    log.info(
      'render',
      `大文档内存 阶段=解析净化后 块=${chunks.length} ${memLine(null)}` +
        ` 解析=${ms(t0, tParse)}ms 净化改写=${ms(tParse, tRewrite)}ms`
    );
  }
  const ctx = { headings: [], ids: new Set(), budget: { left: HL_BUDGET } };

  // 分块文档的「每字符高度」估算（content-visibility 未渲染块的占位高度用）。
  // 占位高度必须接近真实，否则估算总高只有几千像素，全部块都挤进第一屏——
  // content-visibility 等于没生效，恢复滚动位置时十几块同时布局（实测单次 2.5 秒），
  // 而且按比例恢复位置会被严重低估的总高带偏。
  // 口径统一按「净化后 HTML 字符数」：刷新同一份文档时 HTML 总长不变，用上一轮实测的
  // 总高/总字符数估算，误差只剩未渲染块的量级；首次打开没有旧值，按经验密度 0.6px/字符
  // （15px 字号/1.6 行高，正文约 0.6、表格代码更密）。
  const totalHtml = chunks.reduce((a, c) => a + c.length, 0) || 1;
  // 同一份文档（HTML 总长不变）沿用上次的密度，不拿渲染后的 offsetHeight 反推：
  // 已渲染块是真实高度、未渲染块是估算，反推出来的密度一轮比一轮大，
  // 总高和滚动位置就会慢慢漂。换文档时才用上一轮的 总高/总字符 重新估一次。
  // 字号 / 行高改了但文档没换：按字号、行高的比例缩放旧密度（高度与两者近似线性），
  // 否则未渲染块仍按旧字号占位，滚动条总高会偏小一截（14 号 → 20 号差约 40%）。
  const curKey = `${state.settings.fontSize}|${state.settings.lineHeight}`;
  const oldKey = el.dataset.ppcKey || '';
  let pxPerChar = Number(el.dataset.ppc || 0);
  let needBase = !pxPerChar || prevChars !== totalHtml;
  if (!needBase && oldKey && oldKey !== curKey) {
    const [ofs, olh] = oldKey.split('|').map(Number);
    const nfs = Number(state.settings.fontSize) || 14;
    const nlh = Number(state.settings.lineHeight) || 2;
    if (ofs > 0 && olh > 0) pxPerChar *= (nfs / ofs) * (nlh / olh);
    else needBase = true;
  }
  if (needBase) {
    pxPerChar = prevH > 0 && prevChars > 0 ? prevH / prevChars : 0.6;
  }
  el.dataset.ppc = String(pxPerChar);
  el.dataset.ppcKey = curKey;
  el.dataset.chars = String(totalHtml);

  el.innerHTML = '';
  // 大文档模式（HTML > 2MB，即走分块路径的那批）：让屏幕外的块跳过布局与绘制，
  // 把渲染进程的 Blink 内存压下来（实测 15MB 文档降约一半）。普通文档不启用。
  el.classList.toggle('large-doc', chunks.length > 1);
  if (chunks.length > 1) showProgress(progressBase, progressTotal);
  const tInsert = performance.now();

  // 分块解析与后处理放在**游离 fragment** 里做，最后一次性挂到 el 上。
  //
  // 为什么不是每块直接 append 到 el：挂载即触发布局，而布局是对整篇文档做的。
  // 22 块各自挂一次 = 把整篇重排 22 遍，实测 15MB 文档从 0.8s 涨到 22.4s。
  // 一次性挂载只重排一次，其余收益（进度条能走、主线程能让出来）都还在。
  const acc = document.createDocumentFragment();

  for (let n = 0; n < chunks.length; n++) {
    if (seq !== renderSeq) {
      hideProgress();
      return { counts, headings: [], aborted: true };
    }

    // 用 <template> 解析成游离 fragment：后处理在离屏状态做完，最后一次性挂上，
    // 避免「插入一半的元素已被布局」造成的抖动。
    const tpl = document.createElement('template');
    tpl.innerHTML = chunks[n];
    const frag = tpl.content;

    // 网络策略：block 一律换成占位；ask 换成「占位 + 单条加载按钮」；allow 直接还原。
    // 以前 block 与 ask 走同一分支，设置里那两个选项其实是摆设。
    // 「加载本次」按文档记住（state.netAllowed），刷新同一份文档不再重点一次。
    if (state.settings.net === 'allow' || isNetAllowed(docPath)) restoreBlocked(frag);
    else applyPlaceholders(frag, { ask: state.settings.net === 'ask' });
    highlightAll(frag, ctx.budget);
    wrapTables(frag);
    assignHeadingIds(frag, ctx);
    freezeTaskLists(frag);
    loadLocalImages(frag, docPath, seq);
    loadLocalMedia(frag, docPath, seq);

    // 分块文档每块包一层 .chunk：content-visibility 只加在块容器上（11 个），
    // 而不是 #doc 的 5.5 万个顶层子元素——否则每次布局都要遍历 5.5 万个 containment 根
    // （实测每次 ≈120ms），刷新时几十次布局累积 6 秒以上，主线程看起来就是卡死。
    if (chunks.length > 1) {
      const box = document.createElement('div');
      box.className = 'chunk';
      const est = Math.max(80, Math.round(chunks[n].length * pxPerChar));
      box.dataset.len = String(chunks[n].length);   // 字号/行高变化时按此重算估算高度（theme.js reflowLargeDoc）
      box.style.containIntrinsicSize = `auto ${est}px`;
      box.appendChild(frag);
      acc.appendChild(box);
    } else {
      acc.appendChild(frag);
    }

    if (chunks.length > 1) {
      showProgress(progressBase + n + 1, progressTotal);
      await nextFrame();          // 让出主线程：进度条能走，输入不卡
    }
  }

  if (seq !== renderSeq) {
    hideProgress();
    return { counts, headings: [], aborted: true };
  }
  const tBuild = performance.now();
  if (chunks.length > 1) {
    log.info(
      'render',
      `大文档内存 阶段=分块建树 ${memLine(null)} 片段节点=${acc.querySelectorAll('*').length}`
    );
  }
  el.appendChild(acc);            // 唯一一次挂载 = 唯一一次布局
  if (chunks.length > 1) {
    log.info('render', `大文档内存 阶段=挂载后 ${memLine(el)}`);
  }

  // 公式与图表要在全部块到位后再跑：占位符可能跨块，KaTeX/Mermaid 各只需一次全量扫描
  await renderMath(el, store);
  if (chunks.length > 1) {
    log.info('render', `大文档内存 阶段=公式后 ${memLine(el)}`);
  }
  await renderMermaid(el);
  hideProgress();

  // 大文档留一条流水：分阶段计时，卡顿时能一眼看出瓶颈在哪一段
  // （解析 / 净化 / 插入 / 公式图表），而不是只知道「总共很慢」。
  if (chunks.length > 1) {
    const tEnd = performance.now();
    const ms = (a, b) => Math.round(b - a);
    log.info(
      'render',
      `大文档分块 chunks=${chunks.length} 源=${text.length} HTML=${rawHtml.length}` +
        ` 解析=${ms(t0, tParse)}ms 净化改写=${ms(tParse, tRewrite)}ms` +
        ` 分块建树=${ms(tInsert, tBuild)}ms 收尾=${ms(tBuild, tEnd)}ms 合计=${ms(t0, tEnd)}ms` +
        ` ${memLine(el)}`
    );
    // 请 WebView2 回收本轮产生的不可达 DOM（净化壳、DOMParser 文档、被替换的旧 #doc）。
    // 不回收的话每次重渲染渲染进程都会多留几百 MB，连续刷新几次就会 OOM。
    trimMemory().catch(() => {});
  }

  return { counts, headings: ctx.headings, aborted: false };
}

/**
 * 把代码 / 配置 / 纯文本整篇渲染进 el（第 4 步）。
 *
 * 与 `renderInto` **并列**而不是塞进去：markdown 管线会把 `<`、`#`、表格标记当语法解析，
 * 代码文件过一遍就被改坏（标签被吃掉、`#` 变标题、`|` 变表格）。
 * 这里只做三件事：整篇包成一个 `<pre><code class="language-x">`、交给 `highlightAll`
 * （高亮 + 行号 + 复制按钮 + 预算）、其余 markdown 后处理全部不做
 * （净化 / 网络改写 / 标题 id / 公式图表 / 分块对代码都没有意义）。
 *
 * 安全性比 markdown 管线更简单：`textContent` 天然转义，**不需要 DOMPurify**，
 * 也没有任何远程资源或 HTML 注入面——轻瞄只显示代码，从不执行。
 *
 * @returns {{ counts: null, headings: [], aborted: boolean }} 与 renderInto 同形，
 *   方便 tabs.js 用同一套分流；counts 恒为 null（代码文件没有远程资源可统计）。
 */
export function renderCodeInto(el, path, text) {
  const seq = ++renderSeq;
  const lang = codeLang(path) || 'plaintext';
  // 文档正文类纯文本（txt / rst / mdx）不显示行号、行高与内边距更松；log / env 保持紧凑带行号
  const prose = isProseText(path);
  // 代码视图不参与 markdown 的分块与密度估算：整篇只有一个 <pre>，
  // 留着上一份文档的 large-doc 与估算值会让占位高度和滚动条算错。
  el.classList.remove('large-doc');
  delete el.dataset.ppc;
  delete el.dataset.ppcKey;
  delete el.dataset.chars;
  el.innerHTML = '';

  const view = document.createElement('div');
  // 纯文本视图额外带 is-plain：字体跟随正文字体选择（CSS 见 #doc .code-view.is-plain code）；
  // 文档正文类（txt / rst / mdx）再加 is-prose：无行号 + 行高 2 / 内边距 20×24
  view.className = 'code-view'
    + (lang === 'plaintext' ? ' is-plain' : '')
    + (prose ? ' is-prose' : '');
  const pre = document.createElement('pre');
  const code = document.createElement('code');
  code.className = 'language-' + lang;
  // CRLF 归一：Windows 上的文件读出来带 \r，在 <pre> 里会占位，
  // 与按 \n 计数的行号错位。tab 不动（缩进靠它）。
  const src = String(text || '').replace(/\r\n?/g, '\n');
  pre.appendChild(code);
  view.appendChild(pre);
  el.appendChild(view);

  const lineCount = src.split('\n').length;
  if (lineCount > CODE_LINES_MAX) {
    // 十万行级：逐行建 DOM 会拖慢布局，退回整篇一个代码块 + 独立行号列（不换行，横向滚动）
    code.textContent = src;
    highlightAll(view, { left: HL_BUDGET }, HL_CODE_MAX);
    // 超长行退路是整篇 .code-gutter 列；文档正文类同样不要行号
    if (prose) view.querySelectorAll('.code-gutter').forEach((g) => g.remove());
    return { counts: null, headings: [], aborted: seq !== renderSeq };
  }

  // 高亮口径与 highlightAll 一致：超过 512KB 退化为纯文本（不把主线程钉死）
  let html;
  try {
    if (src.length > HL_CODE_MAX) {
      html = esc(src);
    } else if (lang && hljs.getLanguage(lang)) {
      html = hljs.highlight(src, { language: lang, ignoreIllegals: true }).value;
    } else {
      html = hljs.highlightAuto(src).value;
    }
  } catch {
    html = esc(src);
  }

  // 逐行 DOM + 软换行：超长行折行显示而不是被截断（横向滚动条在长文件里远在文末，等于没有）。
  // 行号交给每行 ::before 的计数器（CSS 在 .code-line 上 counter-increment），
  // 这样折行后行号仍与源行首对齐——整篇共用一个 .code-gutter 列时做不到。
  const lines = splitHtmlLines(html);
  code.innerHTML = lines
    .map((h) => `<div class="code-line"><span class="code-text">${h}</span></div>`)
    .join('');
  code.classList.add('hljs');
  // 行号列宽按总行数的位数写死，保证所有行的行号列等宽、右对齐后不跳动
  pre.classList.add('is-lined');
  // 文档正文类保留 is-lined 的逐行折行结构，由 .is-prose 的 CSS 关掉每行 ::before 的行号列
  if (!prose) pre.style.setProperty('--ln-w', `${String(lines.length).length}ch`);
  wrapWithCopyBtn(pre, src);
  return { counts: null, headings: [], aborted: seq !== renderSeq };
}
