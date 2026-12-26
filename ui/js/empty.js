// 空状态（PRD 4.13）：大按钮 + 拖入提示 + 最近打开列表。

import { state } from './state.js';
import { $, esc, baseName, hideErrBar } from './dom.js';
import { clearOutline, applyOutline } from './outline.js';
import { updateNetBar } from './netguard.js';
import { destroyImageView } from './imageview.js';
import { destroyMediaView } from './mediaview.js';
import { destroyPdfView } from './pdfview.js';
import { destroyMindView } from './mindview.js';

export function showEmpty() {
  const doc = $('#doc');
  const empty = $('#empty');
  const tabs = $('#tabs');
  if (doc) { doc.hidden = true; doc.innerHTML = ''; }
  // 最后一个标签关掉后，代码视图的文件名标题条也要收起
  const codeTitle = $('#code-title');
  if (codeTitle) {
    codeTitle.hidden = true;
    codeTitle.textContent = '';
    codeTitle.removeAttribute('title');
  }
  if (tabs) tabs.hidden = true;
  // 关掉最后一个标签时若它是图片 / 音视频 / PDF：查看器必须收起，否则空状态被它盖住、
  // resize 监听一直挂着、视频还会继续出声（没有任何标签会再调 destroy*View）
  destroyImageView();
  destroyMediaView();
  destroyPdfView();
  destroyMindView();
  const scroller = $('#scroller');
  if (scroller) scroller.hidden = false;
  if (empty) empty.hidden = false;
  clearOutline();
  applyOutline();
  // 无文档显示时清掉网络资源计数并收起提示层：否则关闭含网络图片的文档后，
  // 弹层仍挂着上一个文档的 netCounts 不消失（showTab 是唯一设置计数的入口，关闭不经过它）
  state.netCounts = null;
  updateNetBar();
  // 错误条同理：关闭最后一个（缺失的）标签后回到空状态，错误条若留着会一直挂在顶部
  hideErrBar();
  renderEmpty();
}

/** 最近打开的日期标签：今天 / 昨天 / MM-DD；返回 null 表示无有效时间（旧存档）。 */
export function recentDateLabel(openedAt) {
  if (!Number.isFinite(openedAt) || openedAt <= 0) return null;
  const d = new Date(openedAt);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n) => String(n).padStart(2, '0');
  const full = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const today = new Date();
  const dayStart = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = dayStart(today) - dayStart(d);
  if (diff === 0) return { short: '今天', full };
  if (diff === 86400000) return { short: '昨天', full };
  return { short: `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, full };
}

export function renderEmpty() {
  const empty = $('#empty');
  if (!empty) return;
  let html =
    `<div class="empty-title">轻瞄阅读器</div>` +
    `<div class="empty-sub">轻瞄一眼，只看不写...</div>` +
    `<button class="btn-primary" data-act="open-file">打开文件</button>` +
    `<div class="empty-hint">轻瞄是一个轻量阅读器，专注查看 AI 工作流中的 Markdown、PDF、脑图、代码、图片与音视频<br>支持查看 md / pdf / py / js / json / html / txt / png / jpg / webp / svg / mp4 / mp3 / xmind / mm 等格式文件</div>`;

  if (state.recent.length) {
    html +=
      `<div class="recent">` +
      `<div class="recent-head"><span>最近打开的文件</span>` +
      `<button class="recent-clear" data-act="clear-recent">清除列表</button></div>` +
      state.recent.map((r) => {
        const full = r.name || baseName(r.path);
        // 拆出末尾扩展名，让 .md 在标题截断时始终保留（text-overflow 只能截整体）
        const m = /^(.*)(\.[^.]*)$/.exec(full);
        const base = m && m[1] ? m[1] : full;
        const ext = m && m[1] ? m[2] : '';
        const when = recentDateLabel(r.openedAt);
        return (
          `<button class="recent-item" data-recent="${esc(r.path)}" title="${esc(r.path)}${when ? `\n打开于 ${when.full}` : ''}">` +
          `<span class="rname"><span class="rname-base">${esc(base)}</span>${ext ? `<span class="rname-ext">${esc(ext)}</span>` : ''}</span>` +
          `<span class="rpath">${esc(r.path)}</span>` +
          (when ? `<span class="rdate">${when.short}</span>` : '') +
          `</button>`
        );
      }).join('') +
      `</div>`;
  }
  empty.innerHTML = html;
}
