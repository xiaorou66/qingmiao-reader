// 大纲侧栏（PRD 4.6 / DEV 7.8）。
// 标题 id 由 render.js 生成并带序号后缀（AI 文档常多个同名标题）。

import { state, saveState } from './state.js';
import { $, esc } from './dom.js';
import { scrollToAnchor } from './anchorscroll.js';
import { isImage, isMedia, isPdf, isMind, isCode } from './filetypes.js';

let observer = null;

function highlight(id) {
  const box = $('#outline');
  if (!box) return;
  for (const b of box.querySelectorAll('.oitem')) {
    b.classList.toggle('is-active', b.dataset.target === id);
  }
}

function setupObserver() {
  if (observer) {
    observer.disconnect();
    observer = null;
  }
  const sc = $('#scroller');
  const doc = $('#doc');
  if (!sc || !doc) return;
  const hs = Array.from(doc.querySelectorAll('h1,h2,h3,h4,h5,h6'));
  if (!hs.length) return;
  observer = new IntersectionObserver(
    (entries) => {
      const vis = entries.filter((e) => e.isIntersecting).map((e) => e.target);
      if (vis.length) highlight(vis[0].id);
    },
    { root: sc, rootMargin: '0px 0px -70% 0px', threshold: 0 }
  );
  for (const h of hs) observer.observe(h);
}

/** 清空大纲内容与滚动监听（关闭文档 / 切换文档时调用）。 */
export function clearOutline() {
  if (observer) {
    observer.disconnect();
    observer = null;
  }
  const box = $('#outline');
  if (box) {
    box.innerHTML = '';
    // 换回 MD 大纲 / 清空侧栏时摘掉 PDF 目录的顶部边线标记（见 pdfview.js buildThumbs）
    box.classList.remove('is-pdf-thumbs');
  }
}

/** 渲染完成后由 tabs / refresh 调用。文档无标题时入口置灰。 */
export function renderOutline(headings) {
  const box = $('#outline');
  const btn = $('#btn-outline');
  const list = Array.isArray(headings) ? headings : [];
  if (!box) return;
  clearOutline();

  if (!list.length) {
    box.innerHTML = '<div class="oempty">本文档没有标题</div>';
    if (btn) {
      btn.disabled = true;
      btn.classList.add('is-off');
      btn.title = '本文档没有标题';
    }
    applyOutline();
    return;
  }

  if (btn) {
    btn.disabled = false;
    btn.classList.remove('is-off');
    btn.title = '文档大纲（Ctrl+\\）';
  }
  // 不再显示「大纲」标题：右侧栏本身就是大纲，标题是重复信息
  box.innerHTML =
    list.map((h) =>
      `<button class="oitem" data-target="${esc(h.id)}" ` +
      `style="padding-left:${8 + (h.level - 1) * 12}px" title="${esc(h.text)}">${esc(h.text)}</button>`
    ).join('');
  setupObserver();
  applyOutline();
}

export function setOutline(v) {
  state.settings.outline = !!v;
  applyOutline();
  saveState();
}

/**
 * 大纲是「当前文档」的导航：无活动文档、当前是图片 / 音视频 / 代码文件时一律隐藏。
 *
 * 这些标签下强制隐藏但**不改 `state.settings.outline`**：那是个人的长期偏好，
 * 打开一张图或一个脚本不该把它改掉——切回文档时用户原来的开关状态必须原样恢复。
 * 按钮在这些标签下置灰，按了没意义（都没有标题可导航）。
 *
 * PDF 例外：右侧面板与页面目录共用（缩略图），显隐由 PDF 工具条的目录按钮控制、
 * 默认收起（见 pdfview.js setThumbs / dispose），这里不碰 box.hidden，只把顶部大纲按钮置灰。
 */
export function applyOutline() {
  const box = $('#outline');
  const btn = $('#btn-outline');
  const active = state.session.active;
  const onImage = !!active && isImage(active);
  const onMedia = !!active && isMedia(active);
  const onPdf = !!active && isPdf(active);
  const onMind = !!active && isMind(active);
  const onCode = !!active && isCode(active);
  const noOutline = onImage || onMedia || onPdf || onMind || onCode;
  if (box && !onPdf) {
    box.hidden = !state.settings.outline || !active || noOutline;
    box.classList.remove('is-pdf-thumbs');
  }
  if (btn && (!active || noOutline)) {
    btn.disabled = true;
    btn.classList.add('is-off');
    btn.title = onImage ? '图片没有大纲' : onMedia ? '音视频没有大纲' : onPdf ? 'PDF 没有大纲' : onMind ? '脑图没有大纲' : onCode ? '代码文件没有大纲' : '请先打开一份文件';
  }
}

export function initOutline() {
  const box = $('#outline');
  if (box) {
    box.addEventListener('click', (e) => {
      const b = e.target.closest('[data-target]');
      if (!b) return;
      scrollToAnchor(b.dataset.target);
    });
  }
  const btn = $('#btn-outline');
  if (btn) btn.addEventListener('click', () => setOutline(!state.settings.outline));
}
