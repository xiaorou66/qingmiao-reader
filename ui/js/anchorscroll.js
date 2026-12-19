// 页内滚动定位：脚注跳转 / 回跳、大纲、搜索结果统一走这里。
//
// 关键：只能改 #scroller 的 scrollTop。
// 用 el.scrollIntoView() 会把「所有可滚祖先」一路滚下去 —— 由于顶栏与标签栏挡在
// #scroller 上方，目标永远到不了视口顶端，浏览器便继续滚动 body，导致整个应用
// 被推上去一截（顶栏出界、正文错位、且无法自行滚回）。

function getScroller() {
  return document.getElementById('scroller');
}

/**
 * 展开目标所在的收起折叠块。
 * 收起状态下 <details> 内元素不参与布局，位置是 0，直接滚动会落到文档开头。
 * 嵌套折叠需逐层向外展开。
 */
export function revealInCollapsed(el) {
  let closed = el.closest('details:not([open])');
  while (closed) {
    closed.open = true;
    const up = closed.parentElement;
    closed = up ? up.closest('details:not([open])') : null;
  }
}

/**
 * 把元素滚到阅读区可见位置。只动 #scroller，不动祖先容器。
 * @param {Element} el 目标元素
 * @param {{center?: boolean, smooth?: boolean}} opts center=居中（搜索结果），默认贴顶
 */
export function scrollElementIntoView(el, { center = false, smooth = true } = {}) {
  if (!el) return;
  const sc = getScroller();
  if (!sc) {
    el.scrollIntoView({ block: center ? 'center' : 'start' });
    return;
  }
  const scRect = sc.getBoundingClientRect();
  const elRect = el.getBoundingClientRect();
  let top = sc.scrollTop + (elRect.top - scRect.top);
  if (center) top -= (sc.clientHeight - elRect.height) / 2;
  sc.scrollTo({ top: Math.max(0, Math.round(top)), behavior: smooth ? 'smooth' : 'auto' });
}

/**
 * 按 id 在当前文档内定位。
 * 除 id 之外还认 `<a name="x">`——Markdown 里手写锚点最常用的就是这种写法
 * （`<a name="toc"></a>` 或 `<a id="toc"></a>`），只查 `[id=…]` 会让前者点了没反应。
 * @returns {boolean} 目标是否存在
 */
export function scrollToAnchor(id, opts = {}) {
  const root = document.getElementById('doc');
  if (!root || !id) return false;
  // 用 document.getElementById 而不是属性选择器：id 里可能有引号 / 空白，
  // CSS.escape 转义的是标识符，不保证在带引号的属性选择器里合法。
  let el = document.getElementById(id);
  if (!el || !root.contains(el)) el = namedAnchor(root, id);
  if (!el) return false;
  revealInCollapsed(el);
  scrollElementIntoView(el, opts);
  return true;
}

/** 找 `<a name="id">`。只能遍历比对：Element 上没有 getElementsByName。 */
function namedAnchor(doc, id) {
  for (const el of doc.querySelectorAll('a[name]')) {
    if (el.getAttribute('name') === id) return el;
  }
  return null;
}
