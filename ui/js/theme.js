// 主题系统（PRD 4.10 / DEV 7.5）。
// 新增一套主题：① styles.css 末尾复制一个 [data-theme="xxx"] 块并改色值
//                ② 在下面 THEMES 数组加一行。零 JS 逻辑改动。

import { state, persistNow, mirrorTypography } from './state.js';
import { $, esc } from './dom.js';
import { captureAnchor, applyAnchor } from './position.js';
import { fontStack, fontName, isDocFont, DOC_FONTS } from './fonts.js';

/** sw 是主题面板色块预览用的三个代表色（背景 / 面板 / 强调色）。 */
export const THEMES = [
  { id: 'lilac', name: '烟紫', sw: ['#FFFFFF', '#F7F8FA', '#8565BC'] },
  { id: 'dark', name: '深色', sw: ['#1B1E23', '#202429', '#6C9BFF'] },
  { id: 'light', name: '浅蓝', sw: ['#FFFFFF', '#F7F8FA', '#2F6FED'] },
  { id: 'green', name: '护眼绿', sw: ['#EAF2E8', '#E2ECE0', '#2F7A4F'] },
  { id: 'paper', name: '暖纸', sw: ['#F7F1E3', '#F1E9D7', '#9A5B1E'] },
];

/** 内容区皮肤始终由用户所选决定，不受系统深浅色影响。 */
export function effectiveTheme() {
  return state.settings.theme;
}

/** 切换只改 documentElement.dataset.theme 这一个属性（DEV 7.5）。 */
export function applyTheme() {
  const root = document.documentElement;
  root.dataset.theme = effectiveTheme();
  root.style.setProperty('--doc-font-size', state.settings.fontSize + 'px');
  root.style.setProperty('--doc-line-height', String(state.settings.lineHeight));
  root.style.setProperty('--doc-font-family', fontStack(state.settings.docFont));
  // 左栏文档标题 / 右侧大纲：字号 14→12px，16/18→13px，20→14px（路径小字与空提示不受此变量影响）
  const fs = Number(state.settings.fontSize);
  const sideFont = fs >= 20 ? '14px' : fs > 14 ? '13px' : '12px';
  root.style.setProperty('--side-font-size', sideFont);
  mirrorTypography();
  // 通知 Mermaid 图重渲染（配色取自当前主题的 CSS 变量）
  document.dispatchEvent(new CustomEvent('qingmiaoreader:theme-changed'));
}

/**
 * 手动选定主题。立即写盘，把结果交还调用方去提示用户。
 * @returns {Promise<{ok:boolean, err?:string, name?:string}>}
 */
export async function setTheme(id) {
  const t = THEMES.find((x) => x.id === id);
  if (!t) return { ok: false, err: '未知主题：' + id };
  state.settings.theme = id;
  applyTheme();
  renderThemePanel();
  const r = await persistNow();
  return { ...r, name: t.name };
}

/**
 * 字号 / 行高变化前先留现场：旧 key 与视口块锚点。
 * 只有分块大文档（large-doc）才需要锚点，普通文档所有块都是真实高度，重排即可。
 */
function beforeTypographyChange() {
  const el = $('#doc');
  const prevKey = `${state.settings.fontSize}|${state.settings.lineHeight}`;
  const isLarge = !!el && el.classList.contains('large-doc');
  return { prevKey, anchor: isLarge ? captureAnchor() : null };
}

/**
 * 字号 / 行高变了之后，大文档（分块 + content-visibility）需要两件事才对得上：
 * ① 未渲染块的 contain-intrinsic-size 是渲染时按当时字号写死的，要按新比例重算，
 *    否则滚动条总高仍按旧字号估算；
 * ② 已渲染块已按新字号重排变高，同一个 scrollTop 会落到别的段落上，要用块锚点
 *    把视口钉回原来那段内容。
 */
async function reflowLargeDoc(prevKey, anchor) {
  const el = $('#doc');
  if (!el || !el.classList.contains('large-doc')) return;
  const curKey = `${state.settings.fontSize}|${state.settings.lineHeight}`;
  if (prevKey === curKey) return;
  const oldPpc = Number(el.dataset.ppc || 0);
  const [ofs, olh] = prevKey.split('|').map(Number);
  const nfs = Number(state.settings.fontSize) || 14;
  const nlh = Number(state.settings.lineHeight) || 2;
  if (!(oldPpc > 0) || !(ofs > 0) || !(olh > 0)) return;
  const newPpc = oldPpc * (nfs / ofs) * (nlh / olh);
  for (const box of document.querySelectorAll('#doc > .chunk')) {
    const len = Number(box.dataset.len || 0);
    if (len > 0) box.style.containIntrinsicSize = `auto ${Math.max(80, Math.round(len * newPpc))}px`;
  }
  // 同步密度与 key，否则下一次 renderInto 会把这次缩放再乘一遍
  el.dataset.ppc = String(newPpc);
  el.dataset.ppcKey = curKey;
  await applyAnchor(anchor);
}

/** 改字号：立即生效 + 立即写盘，把结果交还调用方去提示用户。 */
export async function setFontSize(px) {
  const { prevKey, anchor } = beforeTypographyChange();
  state.settings.fontSize = px;
  applyTheme();
  await reflowLargeDoc(prevKey, anchor);
  const r = await persistNow();
  return { ...r, px };
}

/** 改行高：立即生效 + 立即写盘，把结果交还调用方去提示用户。 */
export async function setLineHeight(v) {
  const { prevKey, anchor } = beforeTypographyChange();
  state.settings.lineHeight = v;
  applyTheme();
  await reflowLargeDoc(prevKey, anchor);
  const r = await persistNow();
  return { ...r, v };
}

/**
 * 内置字体应用前，确认 woff2 真能加载。用中文字触发实际字形加载，
 * 避免只看 document.fonts.check() 在 swap 期误判为可用。
 */
async function canLoadBundledFont(f) {
  const family = f.stack.split(',')[0].trim().replace(/^["']|["']$/g, '');
  const spec = '16px "' + family + '"';
  try {
    await document.fonts.load(spec, '中文');
    return document.fonts.check(spec, '中文');
  } catch {
    return false;
  }
}

/**
 * 改正文字体：由「应用字体」按钮触发，改状态 → 生效 → 写盘。
 * 注意与字号/行高不同——下拉选中只是暂存，不调用本函数就不会生效。
 * @returns {Promise<{ok:boolean, err?:string, name?:string, reason?:string}>}
 */
export async function setDocFont(id) {
  if (!isDocFont(id)) return { ok: false, err: '未知字体：' + id };
  // 内置字体加载失败：不改状态、不写盘、不生效，交回调用方提示并保持原字体。
  const f = DOC_FONTS.find((x) => x.id === id);
  if (f && f.group === 'bundled' && !(await canLoadBundledFont(f))) {
    return { ok: false, reason: 'font-load', name: f.name, err: '字体文件加载失败' };
  }
  state.settings.docFont = id;
  applyTheme();
  const r = await persistNow();
  return { ...r, name: fontName(id) };
}

export function initTheme() {
  applyTheme();
}

export function renderThemePanel() {
  const p = $('#panel-theme');
  if (!p) return;
  const cur = effectiveTheme();
  p.innerHTML =
    `<div class="psec"><h3>主题皮肤</h3>` +
    THEMES.map((t) =>
      `<button class="theme-item${t.id === cur ? ' is-active' : ''}" data-theme-id="${t.id}">` +
      `<span class="theme-sw">${t.sw.map((c) => `<i style="background:${c}"></i>`).join('')}</span>` +
      `<span class="theme-name">${esc(t.name)}</span>` +
      (t.id === cur ? '<span class="theme-check">✓</span>' : '') +
      `</button>`
    ).join('') +
    `</div>`;
}
