// Markdown 渲染前的文本层处理（纯函数，无 DOM / 无 vendor 依赖）。
//
// 单独成文件的原因：这些规则全是「正则与边界」，最容易被后续改动碰坏，
// 而它们又跑在 vendor 依赖加载之前，无法在 Node 里 import render.js 验证。
// 放到这里之后，test:state 可以直接对真实源码断言（见 scripts/test-state.mjs）。

/* ── 公式占位符定界符 ───────────────────────────────────────
   不能用 NUL（\u0000）：marked 18 会把它替换成 U+FFFD，占位就再也找不回来。
   用 Unicode 私用区字符，marked 与 DOMPurify 都不会动它，正文里也几乎不可能出现。 */
export const MATH_OPEN = '\uE000';
export const MATH_CLOSE = '\uE001';

const MATH_TOKEN = (i) => `${MATH_OPEN}MATH${i}${MATH_CLOSE}`;

/**
 * 修复链接目标里的空格。
 *
 * CommonMark 规定链接目标不能含空格，所以 `![](./图片 1.png)` 会被 marked
 * 当成普通文本、整张图消失。AI 生成的文档里图片名带空格很常见，
 * 这里把这类目标包成 `<...>` 形式（CommonMark 允许尖括号目标含空格）。
 * 保守策略：跳过围栏代码块与行内代码，目标里出现引号时（疑似带 title）不动。
 */
export function repairLinkDestinations(md) {
  const lines = String(md).split('\n');
  let inFence = false;
  const out = lines.map((line) => {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      return line;
    }
    if (inFence) return line;

    const spans = [];
    let masked = line.replace(/`[^`\n]*`/g, (m) => {
      spans.push(m);
      return `\u0000${spans.length - 1}\u0000`;
    });

    masked = masked.replace(/(!?\[[^\]]*\])\(([^()\n]*)\)/g, (m, label, dest) => {
      const d = dest.trim();
      if (!d || d.startsWith('<') || !/\s/.test(d)) return m;
      if (/["'(]/.test(d)) return m;      // 疑似 "url \"title\"" 形式，不动
      return `${label}(<${d}>)`;
    });

    return masked.replace(/\u0000(\d+)\u0000/g, (m, i) => spans[Number(i)] || m);
  });
  return out.join('\n');
}

/**
 * 抽取公式，换成占位符，避免 marked 破坏 `_` / `\` 等 LaTeX 语法。
 *
 * 行内公式的识别规则（比「找到一对 $」严得多，都是为了不把价格当公式）：
 *  - 开 $ 后紧跟非空白、非 $（`$ 100` 不是公式）
 *  - 收 $ 前一个字符非空白（`$a + b $` 不是公式）
 *  - 收 $ 后不能紧跟数字（`$3.5$5` 是货币写法）
 *  - 内容若是纯数字 / 千分位（`9.99`、`1,299`）按货币处理，不收
 * 修复的典型场景：`价格 $9.99 到 $19.99` 以前会把「9.99 到 」当成行内公式，
 * 正文里那段文字被 KaTeX 吃掉，显示成一段红色公式错误。
 *
 * 块级 `$$...$$` 不受上述限制（它本来就该跨行、可含空白）。
 * 围栏代码块与行内代码整体跳过。
 */
export function extractMath(md) {
  const store = [];
  const text = String(md);
  // 用捕获组切段：奇数段是围栏代码块，原样保留
  const parts = text.split(/^(\s*(?:```|~~~)[^\n]*\n[\s\S]*?^\s*(?:```|~~~)[^\n]*)$/m);

  const out = parts.map((seg, i) => {
    if (i % 2 === 1) return seg;
    let s = seg.replace(/\$\$([\s\S]+?)\$\$/g, (m, tex) => {
      if (!tex.trim()) return m;
      store.push({ tex, display: true });
      return MATH_TOKEN(store.length - 1);
    });
    const spans = [];
    s = s.replace(/`[^`\n]*`/g, (m) => {
      spans.push(m);
      return `\uE002${spans.length - 1}\uE003`;
    });
    s = s.replace(/(^|[^\\$])\$(?=[^\s$])([^\n$]*?[^\s$])\$(?!\d)/g, (m, pre, tex) => {
      const t = tex.trim();
      // 纯数字按货币处理：$9.99$ / $1,299$ 这类写法在中文技术文里也有，宁可不渲染
      if (!t || /^\d[\d,.]*$/.test(t)) return m;
      store.push({ tex: t, display: false });
      return `${pre}${MATH_TOKEN(store.length - 1)}`;
    });
    return s.replace(/\uE002(\d+)\uE003/g, (m, k) => spans[Number(k)] || m);
  });

  return { md: out.join(''), store };
}

/* ── 标题 id ────────────────────────────────────────────── */

/** 手写锚点语法：`## 概述 {#intro}`（Pandoc / Typora / 部分 AI 输出都用这一套）。 */
const CUSTOM_ID_RE = /\s*\{#([^\s{}]+)\}\s*$/;

/** 把标题文本拆成「显示文本 + 手写 id」；没有手写 id 时 id 为空串。 */
export function splitHeadingId(text) {
  const s = String(text || '');
  const m = CUSTOM_ID_RE.exec(s);
  if (!m) return { text: s.trim(), id: '' };
  return { text: s.replace(CUSTOM_ID_RE, '').trim(), id: m[1] };
}

/**
 * 由标题文本生成 id 的「基础部分」，不含重名后缀。
 *
 * 必须与 GitHub / VS Code 的锚点规则一致：第一个同名标题就是纯文本 id，
 * 只有重名的才由 render.js 的 uniqueHeadingId 加 -2 / -3。
 * 早先这里无条件拼 `-序号`（`标题1` → `标题1-1`），导致标准目录链接
 * `[标题1](#标题1)` 解码后找不到目标，点了没反应。
 * 保留中文，其余符号剔除——只作为锚点用，不必与 GitHub 完全一致。
 */
export function slugify(text) {
  const s = String(text)
    .trim()
    .toLowerCase()
    .replace(/[^\w\u4e00-\u9fa5\- ]+/g, '')
    .replace(/\s+/g, '-')
    .slice(0, 60);
  return s || 'section';
}
