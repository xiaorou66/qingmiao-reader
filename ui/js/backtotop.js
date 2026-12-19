// 回到顶部：内容区滚动离开顶部后显示浮动箭头，点击平滑滚回文档开头。
// 与 anchorscroll.js / position.js 同一约束：只操作 #scroller，不动任何祖先容器。

import { $ } from './dom.js';

const SHOW_AT = 80; // 超过该像素才显示，避免轻微滚动就闪现

export function initBackToTop() {
  const sc = $('#scroller');
  const btn = $('#back-top');
  if (!sc || !btn) return;

  const sync = () => {
    btn.classList.toggle('is-visible', sc.scrollTop > SHOW_AT);
  };

  sc.addEventListener('scroll', sync, { passive: true });
  btn.addEventListener('click', () => {
    sc.scrollTo({ top: 0, behavior: 'smooth' });
  });
  sync();
}
