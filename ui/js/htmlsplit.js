// 把渲染出来的 HTML 字符串切成块，供分块插入 DOM（DEV 8.1）。
//
// 为什么需要：`el.innerHTML = 30MB` 是一次同步任务——解析、建 DOM、布局全挤在一个
// 事件循环里，主线程被钉死几秒，窗口表现为「未响应」，首屏也出不来。
// 切成块后每块插一次、中间让一帧，进度条和已渲染的部分先可见。
//
// 切分必须落在**顶层元素边界**，否则会切出半个 <table> 或半个 <pre>；所以这里做一次
// 轻量标签扫描，只在深度回到 0 时下刀。纯函数、不碰 DOM，便于 node 直接测。

/** HTML 里没有闭合标签的元素：不参与深度计数 */
const VOID = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

/** 内容可能含 `<` 的原始文本元素：直接把内容跳到闭合标签，不做标签解析 */
const RAW_TEXT = new Set(['pre', 'script', 'style', 'textarea']);

/**
 * 从 i（指向 '<'）找标签结束的 '>'，跳过引号内的内容——
 * `<img alt="a>b">` 里的 '>' 不是标签结束。找不到返回 -1。
 */
function findTagEnd(s, i) {
  let quote = 0;
  for (let j = i + 1; j < s.length; j++) {
    const c = s[j];
    if (quote) {
      if (c === quote) quote = 0;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === '>') return j;
  }
  return -1;
}

/**
 * 按顶层元素边界切分。
 * @param {string} html 已净化的完整 HTML
 * @param {number} target 目标块大小（字符数），实际块会在最近的顶层边界收口，可大可小
 * @returns {string[]} 拼回去与入参完全一致的若干块
 */
export function splitTopLevel(html, target = 400 * 1024) {
  const s = String(html || '');
  if (!s) return [''];
  if (s.length <= target) return [s];

  const chunks = [];
  let depth = 0;
  let start = 0;
  let i = 0;

  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt < 0) break;

    // 注释、doctype、处理指令：整段跳过，不参与深度
    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4);
      i = end < 0 ? s.length : end + 3;
      continue;
    }
    if (s.startsWith('<!', lt) || s.startsWith('<?', lt)) {
      const end = s.indexOf('>', lt);
      i = end < 0 ? s.length : end + 1;
      continue;
    }

    const tagEnd = findTagEnd(s, lt);
    if (tagEnd < 0) break;                     // 残缺标签：剩下的当文本，不再切
    const raw = s.slice(lt + 1, tagEnd);
    const closing = raw[0] === '/';
    const m = /^\s*\/?\s*([a-zA-Z][\w:-]*)/.exec(raw);
    const name = m ? m[1].toLowerCase() : '';
    const selfClose = /\/\s*$/.test(raw) || VOID.has(name);

    if (closing) {
      if (depth > 0) depth -= 1;
    } else if (!selfClose) {
      depth += 1;
    }
    i = tagEnd + 1;

    // 原始文本元素：内容里可能全是 `<`，跳过内容直到闭合标签，避免把内容里的
    // `<` 当标签解析（深度会算错，切口就落到了元素内部）
    if (!closing && !selfClose && RAW_TEXT.has(name)) {
      const close = s.indexOf(`</${name}`, i);
      if (close > 0) i = close;
    }

    if (depth === 0 && i - start >= target) {
      chunks.push(s.slice(start, i));
      start = i;
    }
  }

  if (start < s.length) chunks.push(s.slice(start));
  return chunks;
}
