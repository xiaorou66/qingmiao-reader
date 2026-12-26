// 文档内搜索（PRD 4.7 / DEV 7.1）。
// WebView2 不提供页内查找能力，Tauri 侧也未暴露 find API，必须自写。

import { state } from './state.js';
import { $ } from './dom.js';
import { isImage, isMedia, isPdf, isMind } from './filetypes.js';
import { scrollElementIntoView } from './anchorscroll.js';

const MAX_HITS = 2000;
const DEBOUNCE_MS = 120;

let hits = [];
let cur = -1;
let timer = null;
let overflow = false;

function updateCount() {
  const el = $('#search-count');
  if (!el) return;
  if (overflow) {
    el.textContent = `命中过多，仅高亮前 ${MAX_HITS} 处`;
  } else if (!hits.length) {
    el.textContent = '无匹配';
  } else {
    el.textContent = `第 ${cur + 1} / 共 ${hits.length} 处`;
  }
}

function focusHit() {
  for (const m of hits) m.classList.remove('is-current');
  const m = hits[cur];
  if (!m) return;
  m.classList.add('is-current');
  scrollElementIntoView(m, { center: true, smooth: false });
  updateCount();
}

/** 清除高亮：先用文本节点替换 mark，再 normalize() 合并 —— 不逐个 removeChild（会破坏引用）。 */
export function clearMarks() {
  const doc = $('#doc');
  if (!doc) return;
  const marks = doc.querySelectorAll('mark');
  if (marks.length) {
    for (const m of marks) {
      const p = m.parentNode;
      if (p) p.replaceChild(document.createTextNode(m.textContent || ''), m);
    }
    doc.normalize();
  }
  hits = [];
  cur = -1;
  overflow = false;
}

function run(query) {
  clearMarks();
  const doc = $('#doc');
  if (!doc) return;
  const q = String(query || '');
  if (!q) {
    updateCount();
    return;
  }
  const lower = q.toLowerCase();

  const walker = document.createTreeWalker(doc, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      if (!n.nodeValue || !n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
      const p = n.parentElement;
      if (p && /^(SCRIPT|STYLE|MARK)$/.test(p.tagName)) return NodeFilter.FILTER_REJECT;
      // 图表 / 公式的文本节点长在 SVG（Mermaid 输出）与 MathML 里：
      // 往里插 <mark> 会破坏图形结构（Mermaid 的节点文本一改，连线就错位），
      // 而且这些文字本来也不是「可搜的正文」。整棵子树跳过。
      if (p && p.closest('svg, math')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const nodes = [];
  let n;
  while ((n = walker.nextNode())) nodes.push(n);

  for (const node of nodes) {
    const text = node.nodeValue || '';
    const lt = text.toLowerCase();
    let idx = lt.indexOf(lower);
    if (idx < 0) continue;

    const frag = document.createDocumentFragment();
    let pos = 0;
    while (idx >= 0 && hits.length < MAX_HITS) {
      frag.appendChild(document.createTextNode(text.slice(pos, idx)));
      const m = document.createElement('mark');
      m.textContent = text.slice(idx, idx + q.length);
      frag.appendChild(m);
      hits.push(m);
      pos = idx + q.length;
      idx = lt.indexOf(lower, pos);
    }
    if (idx >= 0) overflow = true;
    frag.appendChild(document.createTextNode(text.slice(pos)));
    node.parentNode.replaceChild(frag, node);

    if (hits.length >= MAX_HITS) {
      overflow = true;
      break;
    }
  }

  if (hits.length) {
    cur = 0;
    focusHit();
  } else {
    updateCount();
  }
}

function step(delta) {
  if (!hits.length) return;
  cur = (cur + delta + hits.length) % hits.length;
  focusHit();
}

/** 打开搜索栏。initialQuery 非空时预填（Ctrl+F 带选中文字）并定位到命中处。 */
export function openSearch(initialQuery) {
  const bar = $('#searchbar');
  const input = $('#search-input');
  if (!bar || !input) return;
  if (initialQuery) input.value = initialQuery;
  bar.hidden = false;
  input.focus();
  input.select();
  if (input.value) run(input.value);
  else updateCount();
}

/** 同步顶栏搜索按钮：无活动文档时置灰，随 renderTabs 在文档开关/切换时调用。
 *  图片 / 音视频 / PDF / 脑图标签同样置灰——它们没有可搜的文本（PDF 首版只渲染页面、无文字层；
 *  脑图是独立查看器，不在 #doc 内），放行只会得到一条永远 0 命中的搜索栏。 */
export function syncSearchBtn() {
  const btn = $('#btn-search');
  if (!btn) return;
  const active = state.session.active;
  const hasDoc = !!active;
  const image = hasDoc && isImage(active);
  const media = hasDoc && isMedia(active);
  const pdf = hasDoc && isPdf(active);
  const mind = hasDoc && isMind(active);
  btn.disabled = !hasDoc || image || media || pdf || mind;
  btn.title = !hasDoc
    ? '请先打开一份文件'
    : (image ? '图片没有可查找的文字'
      : (media ? '音视频没有可查找的文字'
        : (pdf ? 'PDF 暂不支持文字查找'
          : (mind ? '脑图暂不支持文字查找' : '在文件中查找（Ctrl+F）'))));
}

export function closeSearch() {
  clearMarks();
  const bar = $('#searchbar');
  if (bar) bar.hidden = true;
  updateCount();
}

export function initSearch() {
  const bar = $('#searchbar');
  const input = $('#search-input');
  if (!bar || !input) return;
  syncSearchBtn();

  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => run(input.value), DEBOUNCE_MS);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      step(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeSearch();
    }
  });

  bar.addEventListener('click', (e) => {
    const b = e.target.closest('[data-search]');
    if (!b) return;
    const a = b.dataset.search;
    if (a === 'prev') step(-1);
    else if (a === 'next') step(1);
    else if (a === 'close') closeSearch();
  });
}
