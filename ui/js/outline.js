// 大纲侧栏（PRD 4.6 / DEV 7.8）。
// 标题 id 由 render.js 生成并带序号后缀（AI 文档常多个同名标题）。

import { state, saveState } from './state.js';
import { $, esc } from './dom.js';
import { scrollToAnchor } from './anchorscroll.js';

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
  if (box) box.innerHTML = '';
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

/** 大纲是「当前文档」的导航：无活动文档时一律隐藏，但保留开关值供下次打开恢复。 */
export function applyOutline() {
  const box = $('#outline');
  const btn = $('#btn-outline');
  if (box) box.hidden = !state.settings.outline || !state.session.active;
  if (btn && !state.session.active) {
    btn.disabled = true;
    btn.classList.add('is-off');
    btn.title = '请先打开一份文档';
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
