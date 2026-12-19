// 依赖打包入口：首屏同步加载的三个依赖。
// 增删依赖只改这里，然后 `npm run vendor` 重跑。
// KaTeX / Mermaid 属 P1，届时各自加一个入口并单独成包（走动态 import()）。
export { marked } from 'marked';
export { default as footnote } from 'marked-footnote';
export { default as DOMPurify } from 'dompurify';
export { default as hljs } from 'highlight.js/lib/common';
