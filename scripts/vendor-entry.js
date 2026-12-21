// 依赖打包入口：首屏同步加载的三个依赖。
// 增删依赖只改这里，然后 `npm run vendor` 重跑。
// KaTeX / Mermaid 属 P1，届时各自加一个入口并单独成包（走动态 import()）。
import hljsCommon from 'highlight.js/lib/common';
// common 语言包里**没有 powershell**，而 skill 里 .ps1 很常见。
// 单独注册一个语言包（约 +15KB）；不注册的话 .ps1 只能走纯文本或被 highlightAuto 误判成 bash。
// 注意：语言包只负责「给文字上色」，是纯字符串处理，与执行代码无关。
import powershell from 'highlight.js/lib/languages/powershell';

hljsCommon.registerLanguage('powershell', powershell);

export { hljsCommon as hljs };
export { marked } from 'marked';
export { default as footnote } from 'marked-footnote';
export { default as DOMPurify } from 'dompurify';
