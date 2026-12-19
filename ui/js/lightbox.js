// 正文图片点击放大：事件委托绑在 #doc（正文为 innerHTML 动态替换，不能逐图绑定）。
// 放大层复用 img 的当前 src（本地图为 data URL，远程图为其 URL），不触发新的文件读取。

const $ = (s) => document.querySelector(s);

function close() {
  const box = $('#lightbox');
  if (!box || box.hidden) return false;
  box.hidden = true;
  box.replaceChildren();
  return true;
}

export function closeLightbox() { return close(); }

export function initLightbox() {
  const doc = $('#doc');
  const box = $('#lightbox');
  if (!doc || !box) return;

  doc.addEventListener('click', (e) => {
    const im = e.target.closest('img');
    if (!im || !im.src) return;
    // 图片优先于链接处理器：阻止冒泡后的同节点其它监听器继续处理
    e.preventDefault();
    e.stopImmediatePropagation();

    const img = document.createElement('img');
    img.src = im.src;
    img.alt = im.alt || '';

    const btn = document.createElement('button');
    btn.className = 'lb-close';
    btn.textContent = '×';
    btn.setAttribute('aria-label', '关闭');

    const cap = document.createElement('div');
    cap.className = 'lb-cap';
    cap.textContent = im.alt || '点击图片或按 Esc 关闭';

    box.replaceChildren(btn, img, cap);
    box.hidden = false;
    btn.focus();
  });

  box.addEventListener('click', (e) => {
    // 点遮罩、图片本身或关闭按钮都收起；img 上不单独提供缩放操作
    if (e.target === box || e.target.tagName === 'IMG' || e.target.closest('.lb-close')) close();
  });
}
