// Mermaid 与 KaTeX（PRD 4.5 / DEV 7.9）。
// 两者都按需动态 import()，文档不含对应内容时完全不加载（DEV 5 / 风险 R5）。

import { $, toast } from './dom.js';
import { log, errMsg } from './log.js';
import { MATH_OPEN } from './mdprep.js';

// 公式占位符的定界符定义在 mdprep.js（替换方），这里只负责把它们换回 KaTeX 输出。
// 不能用 NUL（\u0000）：marked 18 会把它替换成 U+FFFD，占位就再也找不回来。
// 用 Unicode 私用区字符，marked 与 DOMPurify 都不会动它，正文里也几乎不可能出现。
const MATH_TOKEN_RE = /(\uE000MATH\d+\uE001)/;
const MATH_PARSE_RE = /^\uE000MATH(\d+)\uE001$/;

let mermaidPromise = null;
let katexPromise = null;
let mermaidReady = false;

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

// vendor 打包产物是命名导出（export { X as katex }），不是 default，两种都兼容
function loadMermaid() {
  if (!mermaidPromise) {
    mermaidPromise = import('../vendor/mermaid.js').then((m) => m.mermaid || m.default || m);
  }
  return mermaidPromise;
}

function loadKatex() {
  if (!katexPromise) {
    katexPromise = import('../vendor/katex.js').then((m) => m.katex || m.default || m);
  }
  return katexPromise;
}

function ensureKatexCss() {
  if (document.getElementById('katex-css')) return;
  const link = document.createElement('link');
  link.id = 'katex-css';
  link.rel = 'stylesheet';
  link.href = 'vendor/katex/katex.min.css';   // 本地文件，字体也是本地打包，零 CDN
  document.head.appendChild(link);
}

/* ── KaTeX ─────────────────────────────────────────────── */

/**
 * 把渲染前抽出来的公式占位（\uE000MATH<n>\uE001）换成 KaTeX 输出。
 * 渲染失败时回退为代码原文并提示，不白屏。
 */
export async function renderMath(root, store) {
  if (!store || !store.length) return 0;
  let katex;
  try {
    katex = await loadKatex();
  } catch (e) {
    log.error('katex', 'KaTeX 加载失败 ' + errMsg(e));
    console.error('KaTeX 加载失败', e);
    return 0;
  }
  ensureKatexCss();

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let n;
  while ((n = walker.nextNode())) {
    if (n.nodeValue && n.nodeValue.indexOf(MATH_OPEN + 'MATH') >= 0) nodes.push(n);
  }

  let done = 0;
  for (const node of nodes) {
    const parts = node.nodeValue.split(MATH_TOKEN_RE);
    const frag = document.createDocumentFragment();
    for (const part of parts) {
      const m = MATH_PARSE_RE.exec(part);
      if (!m) {
        if (part) frag.appendChild(document.createTextNode(part));
        continue;
      }
      const item = store[Number(m[1])];
      const span = document.createElement('span');
      try {
        span.innerHTML = katex.renderToString(item.tex, {
          displayMode: item.display,
          throwOnError: false,
        });
        done += 1;
      } catch (e) {
        span.className = 'ph is-err';
        span.textContent = '公式渲染失败：' + item.tex;
      }
      frag.appendChild(span);
    }
    node.parentNode.replaceChild(frag, node);
  }
  return done;
}

/* ── Mermaid ───────────────────────────────────────────── */

async function ensureMermaid() {
  const mermaid = await loadMermaid();
  if (!mermaidReady) {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'base',
      // 让图跟随应用主题：色值直接取当前主题的 CSS 变量
      themeVariables: {
        background: cssVar('--bg'),
        primaryColor: cssVar('--accent-soft'),
        primaryTextColor: cssVar('--text'),
        primaryBorderColor: cssVar('--accent-border'),
        lineColor: cssVar('--text-2'),
        secondaryColor: cssVar('--surface-2'),
        tertiaryColor: cssVar('--surface'),
        fontFamily: cssVar('--font-ui') || 'sans-serif',
      },
    });
    mermaidReady = true;
  }
  return mermaid;
}

/**
 * 把 ```mermaid 代码块渲染成 SVG。
 * 原始源码必须在渲染前保存 —— 渲染成 SVG 后 DOM 里就没有了（PRD A21）。
 * 渲染失败时回退为代码块原文，源码保持可见。
 */
export async function renderMermaid(root) {
  const blocks = Array.from(
    root.querySelectorAll('pre > code.language-mermaid, pre > code.lang-mermaid')
  );
  if (!blocks.length) return 0;

  let mermaid;
  try {
    mermaid = await ensureMermaid();
  } catch (e) {
    log.error('mermaid', 'Mermaid 加载失败 ' + errMsg(e));
    console.error('Mermaid 加载失败', e);
    return 0;
  }

  let n = 0;
  for (let i = 0; i < blocks.length; i++) {
    const code = blocks[i];
    const src = code.textContent || '';
    const pre = code.parentElement;
    const wrap = document.createElement('div');
    wrap.className = 'mermaid-wrap';
    wrap.setAttribute('data-src', src);
    const id = 'mmd-' + Date.now() + '-' + i;
    try {
      const { svg } = await mermaid.render(id, src);
      const box = document.createElement('div');
      box.className = 'mermaid-box';
      box.innerHTML = svg;
      wrap.appendChild(box);

      const btn = document.createElement('button');
      btn.className = 'mermaid-copy';
      btn.textContent = '复制源码';
      btn.addEventListener('click', () => {
        navigator.clipboard
          .writeText(src)
          .then(() => toast('已复制 Mermaid 源码', 'ok'))
          .catch(() => toast('复制失败', 'warn'));
      });
      wrap.appendChild(btn);

      pre.replaceWith(wrap);
      n += 1;
    } catch (e) {
      pre.classList.add('mermaid-failed');   // 保留代码块原文，不白屏
      // mermaid 渲染失败时会在 body 里留下临时容器，清掉避免残留节点
      for (const junk of document.querySelectorAll('#d' + id + ', #' + id)) junk.remove();
    }
  }
  return n;
}

async function rerenderAll() {
  const doc = $('#doc');
  if (!doc) return;
  const wraps = Array.from(doc.querySelectorAll('.mermaid-wrap'));
  if (!wraps.length) return;
  for (const w of wraps) {
    const src = w.getAttribute('data-src') || '';
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.className = 'language-mermaid';
    code.textContent = src;
    pre.appendChild(code);
    w.replaceWith(pre);
  }
  mermaidReady = false;
  await renderMermaid(doc);
}

export function initDiagram() {
  // 主题切换后图的配色要跟着变：重置初始化并重渲染（主题由 theme.js 派发事件）
  document.addEventListener('qingmiaoreader:theme-changed', () => { rerenderAll(); });
}
