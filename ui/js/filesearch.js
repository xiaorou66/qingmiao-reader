// 全目录检索（PRD 4.7 扩展）：在当前文件夹的所有文档里找一个词。
//
// 为什么单独做一层：文档内搜索只能看「已经打开的这一份」，而笔记库最常见的用法是
// 「我记得写过这个，但忘了在哪篇」。目录树筛选只能搜文件名，搜不到正文。
//
// 边界（明确写死，避免误以为能当全文索引）：
//  - 只搜当前 root 下的 Markdown 与代码 / 配置 / 纯文本（图片不搜），最多 300 份、
//    单文件 2MB、命中上限 500 处；名额不够时 **Markdown 优先**，代码只吃剩余；
//  - 每份文档最多列 3 段上下文，点到即打开该文档并进入文档内搜索；
//  - 不做索引、不缓存结果——文件随时被外部改动，缓存只会给出过时答案。

import { state } from './state.js';
import { readText } from './ipc.js';
import { isText, isMarkdown } from './filetypes.js';
import { openTab, findTab } from './tabs.js';
import { openSearch } from './search.js';
import { $, esc, baseName, toast, relDirName } from './dom.js';
import { log } from './log.js';

const MAX_FILES = 300;
const MAX_BYTES = 2 * 1024 * 1024;
const CONCURRENCY = 4;
const MAX_SNIPPETS = 3;
const MAX_MATCHES = 500;
const SNIPPET_PAD = 36;

let gen = 0;
let query = '';
let results = [];
let running = false;
let renderQueued = false;

function panel() {
  return $('#fsearch');
}

/** 一段上下文：压掉换行与多余空白，两侧留 SNIPPET_PAD 个字符。 */
function snippetOf(text, at, len) {
  const start = Math.max(0, at - SNIPPET_PAD);
  const end = Math.min(text.length, at + len + SNIPPET_PAD);
  const body = text.slice(start, end).replace(/\s+/g, ' ').trim();
  return (start > 0 ? '…' : '') + body + (end < text.length ? '…' : '');
}

/** 高亮命中词。先切段再逐段 esc，避免把用户正文当 HTML 解析。 */
function markedHtml(text, q) {
  const lower = text.toLowerCase();
  const ql = q.toLowerCase();
  const out = [];
  let pos = 0;
  let at = lower.indexOf(ql);
  while (at >= 0) {
    out.push(esc(text.slice(pos, at)));
    out.push('<mark>' + esc(text.slice(at, at + q.length)) + '</mark>');
    pos = at + q.length;
    at = lower.indexOf(ql, pos);
  }
  out.push(esc(text.slice(pos)));
  return out.join('');
}

function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    renderResults();
  });
}

function renderResults() {
  const box = panel();
  if (!box || box.hidden) return;
  const total = results.reduce((n, r) => n + r.count, 0);
  // 关闭按钮放在滚动体之外：结果多时只有 .fs-scroll 滚动，按钮始终钉在面板右上角。
  // X 图标与 hover/active 两态沿用搜索栏的 sbtn-close，两处关闭手势视觉一致。
  const closeBtn =
    `<button class="fs-close" data-fs="close" title="关闭（Esc）" aria-label="关闭查找">` +
    `<svg class="ico"><use href="#i-close"/></svg></button>`;
  const head = running
    ? `<div class="fs-head"><span>正在检索… 已找到 ${total} 处</span></div>`
    : `<div class="fs-head"><span>在 ${results.length} 份文件中找到 ${total} 处「${esc(query)}」${total >= MAX_MATCHES ? '（已达上限）' : ''}</span></div>`;

  if (!results.length) {
    box.innerHTML = closeBtn + '<div class="fs-scroll">' + head + (running
      ? '<div class="fs-empty">检索中…</div>'
      : '<div class="fs-empty">没有找到。检索范围：当前文件夹下的 Markdown 与代码 / 配置 / 纯文本，最多 300 份（名额不足时 Markdown 优先）/ 单份 2MB。</div>') + '</div>';
    return;
  }

  box.innerHTML = closeBtn + '<div class="fs-scroll">' + head + results.map((r) => {
    const snips = r.snips.map((s) => `<span class="fr-snip">${markedHtml(s, query)}</span>`).join('');
    return (
      `<button class="fr-item" type="button" data-fpath="${esc(r.path)}">` +
      `<span class="fr-line"><span class="fr-name">${esc(r.name)}</span>` +
      `<span class="fr-dir">${esc(relDirName(r.rel))}</span>` +
      `<span class="fr-count">${r.count} 处</span></span>` +
      snips +
      `</button>`
    );
  }).join('') + '</div>';
}

/** 取正文：已打开的标签直接用缓存，没开过的读盘。读失败在该文件上记 0 处并跳过。 */
async function textOf(entry) {
  const open = findTab(entry.path);
  if (open && open.text) return open.text;
  if (Number(entry.size) > MAX_BYTES) return null;   // 超大文件跳过，宁缺勿慢
  try {
    const p = await readText(entry.path);
    return p.text;
  } catch {
    return null;
  }
}

function collectHits(path, rel, text, q) {
  const lower = text.toLowerCase();
  const ql = q.toLowerCase();
  const snips = [];
  let count = 0;
  let at = lower.indexOf(ql);
  while (at >= 0) {
    count += 1;
    if (snips.length < MAX_SNIPPETS) snips.push(snippetOf(text, at, q.length));
    if (count >= MAX_MATCHES) break;
    at = lower.indexOf(ql, at + q.length);
  }
  return count ? { path, rel, name: baseName(rel), count, snips } : null;
}

/**
 * 执行一次全目录检索。
 * @param {string} q 关键词
 */
export async function runFolderSearch(q) {
  const box = panel();
  const input = $('#search-input');
  const term = String(q === undefined ? (input ? input.value : '') : q).trim();
  if (!box) return false;
  if (!state.session.root) {
    toast('请先打开文件夹，再使用全目录查找', 'warn');
    return false;
  }
  if (!term) {
    toast('请先在输入框里输入要查找的词', 'warn');
    return false;
  }

  gen += 1;
  const my = gen;
  query = term;
  results = [];
  running = true;
  box.hidden = false;
  renderResults();

  // 搜 markdown + 代码 / 配置 / 纯文本（isText）；图片里没有可搜文本，不进范围。
  //
  // 排序：**Markdown 优先**，其次才是代码 / 配置 / 纯文本，组内按 rel。
  //
  // 为什么必须分组：MAX_FILES 是「取前 300 份」，而候选是按 rel 排序的。范围只有 md 时
  // 这个顺序没问题；纳入代码后，lib/ 这类目录里几百个 .py 会把 notes/ 下的 .md 整个挤出
  // 前 300 份——实测 500 个 .py + 40 份 .md 的目录里 md 一份都搜不到，而面板只会提示
  // 「只检索了前 300 份」，用户想不到 md 被完全跳过了。
  // md 优先保证「改动前能搜到的 md，改动后一定还搜得到」；代码只吃剩余名额。
  const rank = (e) => (isMarkdown(e.path) ? 0 : 1);
  const all = state.entries
    .filter((e) => isText(e.path))
    .sort((a, b) => rank(a) - rank(b) || String(a.rel).localeCompare(String(b.rel), 'zh-CN'));
  const files = all.slice(0, MAX_FILES);
  let done = 0;
  let hitsTotal = 0;
  let cursor = 0;

  const head = () => {
    if (my !== gen) return;
    done += 1;
    const box2 = panel();
    if (box2 && !box2.hidden && running) {
      const h = box2.querySelector('.fs-head span');
      if (h) h.textContent = `正在检索… 已查 ${done}/${files.length} 份，找到 ${hitsTotal} 处`;
    }
    scheduleRender();
  };

  const worker = async () => {
    while (my === gen) {
      const i = cursor;
      cursor += 1;
      if (i >= files.length) return;
      const e = files[i];
      const text = await textOf(e);
      if (my !== gen) return;
      if (text) {
        const hit = collectHits(e.path, e.rel, text, term);
        if (hit) {
          results.push(hit);
          hitsTotal += hit.count;
          if (hitsTotal >= MAX_MATCHES) cursor = files.length;   // 到上限就不再读盘
        }
      }
      head();
    }
  };

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (my !== gen) return true;

  running = false;
  const truncated = all.length > MAX_FILES;
  log.info('fsearch', `全目录检索 关键词长度=${term.length} 文件=${files.length} 命中=${hitsTotal}${truncated ? ' 已截断' : ''}`);
  renderResults();
  if (truncated) {
    const box2 = panel();
    if (box2) {
      // 截断提示必须说清「漏掉的是哪一类」。分组之后前 300 份不再等于「前 300 个路径」，
      // 沿用旧文案会让用户以为只是后面的目录没搜到，看不出 md 可能也被切掉了。
      const mdAll = all.filter((e) => isMarkdown(e.path)).length;
      const mdDone = files.filter((e) => isMarkdown(e.path)).length;
      const codeAll = all.length - mdAll;
      const codeDone = files.length - mdDone;
      const cut = mdDone < mdAll
        ? `Markdown 检索了 ${mdDone}/${mdAll} 份，代码 / 配置 / 纯文本检索了 ${codeDone}/${codeAll} 份`
        : `Markdown 已全部检索；代码 / 配置 / 纯文本检索了 ${codeDone}/${codeAll} 份`;
      box2.insertAdjacentHTML('beforeend',
        `<div class="fs-empty">本目录共 ${all.length} 份可搜文件，只检索了前 ${MAX_FILES} 份（${cut}）。</div>`);
    }
  }
  return true;
}

export function closeFolderSearch() {
  gen += 1;              // 让在跑的检索立刻停手
  running = false;
  const box = panel();
  if (box) {
    box.hidden = true;
    box.innerHTML = '';
  }
  syncFolderBtn();
}

function syncFolderBtn() {
  const btn = document.querySelector('[data-search="folder"]');
  if (!btn) return;
  const box = panel();
  btn.classList.toggle('is-on', !!box && !box.hidden);
  btn.disabled = !state.session.root;
  btn.title = state.session.root ? '在当前文件夹的所有文件中查找' : '请先打开文件夹';
}

export function initFolderSearch() {
  const box = panel();
  if (!box) return;
  syncFolderBtn();

  box.addEventListener('click', async (e) => {
    const close = e.target.closest('[data-fs="close"]');
    if (close) { closeFolderSearch(); return; }
    const item = e.target.closest('[data-fpath]');
    if (!item) return;
    const path = item.dataset.fpath;
    const q = query;
    closeFolderSearch();
    const ok = await openTab(path);
    if (!ok) return;
    // 打开后把词带进文档内搜索：直接停在第一处命中，不用再手打一遍
    openSearch(q);
  });

  const bar = $('#searchbar');
  if (bar) {
    bar.addEventListener('click', (e) => {
      if (!e.target.closest('[data-search="folder"]')) return;
      const input = $('#search-input');
      runFolderSearch(input ? input.value : '').catch((err) => log.warn('fsearch', '全目录检索异常：' + err));
    });
  }

  // 目录变了 / 没目录了：结果不再对应当前 root，直接收起
  window.addEventListener('qingmiaoreader:root-changed', () => {
    syncFolderBtn();
    const b = panel();
    if (b && !b.hidden) closeFolderSearch();
  });
}
