// 网络资源拦截（PRD 4.14 / DEV 7.2）。
// 关键时序：改写必须在**字符串层面**完成——<img> 一旦插入 DOM 就立即发请求。

import { state, persistNow, isNetAllowed, allowNetFor } from './state.js';
import { $, esc, icon, toast } from './dom.js';

/* 协议相对地址（`//cdn.example.com/x.png`）与 `https://` 一样会发请求——
   浏览器会拿当前页面的协议补全它，所以必须一并拦。少这一条，「默认不加载」
   就有一个不需要写协议就能绕过的口子。 */
const REMOTE_RE = /^(?:https?:)?\/\//i;
const RES_TAGS = 'img,video,audio,iframe,source,embed,object,track';

/* 还原媒体时必须原样带回的属性：少了 controls，视频只剩一帧、音频 0×0 完全不可见。
   刻意不存 autoplay —— 文档一打开就出声是明确的禁忌。 */
const MEDIA_VAL_ATTRS = ['poster', 'preload', 'type'];
const MEDIA_BOOL_ATTRS = ['controls', 'loop', 'muted', 'playsinline'];

/** 媒体元素的属性快照（占位与还原共用同一份，避免两边各写一遍走样）。 */
function mediaInfo(n) {
  const info = {
    alt: n.getAttribute('alt') || '',
    title: n.getAttribute('title') || '',
    width: n.getAttribute('width') || '',
    height: n.getAttribute('height') || '',
  };
  for (const k of MEDIA_VAL_ATTRS) info[k] = n.getAttribute(k) || '';
  for (const k of MEDIA_BOOL_ATTRS) info[k] = n.hasAttribute(k);
  return info;
}

export function isRemote(u) {
  return typeof u === 'string' && REMOTE_RE.test(u.trim());
}

/** B 站外链播放器默认可能一加载就播；统一补 autoplay=0，已显式指定的不覆盖。 */
function normalizeBiliPlayer(src) {
  if (typeof src !== 'string' || !/player\.bilibili\.com\/player\.html/i.test(src)) return src;
  try {
    const u = new URL(src);
    if (!u.searchParams.has('autoplay')) u.searchParams.set('autoplay', '0');
    return u.toString();
  } catch {
    return src;
  }
}

function stripRemoteCss(css) {
  return String(css)
    .replace(/@import\s+(?:url\()?['"]?(?:https?:)?\/\/[^;]*/gi, '')
    .replace(/url\(\s*['"]?(?:https?:)?\/\/[^)]*\)/gi, 'none');
}

function kindOf(tag) {
  if (tag === 'img') return 'img';
  if (tag === 'video') return 'video';
  if (tag === 'audio') return 'audio';
  if (tag === 'iframe' || tag === 'embed' || tag === 'object') return 'frame';
  return 'other';
}

/* 属性级远程引用：这些属性不叫 src，但浏览器同样会立刻发请求。
   只堵 src / srcset 等于给「默认不加载」留了侧门——一张远程封面、一张
   远程底图、一个 `<object data>`、SVG 里的 `<image href>` 都能把请求发出去。 */
const URL_ATTR_MAP = [
  ['poster', 'data-remote-poster'],
  ['background', 'data-remote-bg'],
  ['href', 'data-remote-href'],
  ['xlink:href', 'data-remote-xhref'],
  ['action', 'data-remote-action'],
];

/** 摘掉远程 URL 属性的值并留档（键名与属性名分开存，恢复时一一对应）。 */
function stripRemoteUrlAttrs(doc, counts) {
  const take = (el, attr, key, bucket) => {
    const v = el.getAttribute(attr);
    if (!isRemote(v)) return false;
    el.setAttribute(key, v);
    el.removeAttribute(attr);
    counts[bucket] += 1;
    return true;
  };

  // 视频封面：视频本身可能只是本地文件，封面却是远程图
  for (const v of doc.body.querySelectorAll('video[poster]')) take(v, 'poster', 'data-remote-poster', 'video');
  // 老式 background 属性（table / td / th / body）：浏览器仍会去取图
  for (const t of doc.body.querySelectorAll('[background]')) take(t, 'background', 'data-remote-bg', 'other');
  // <body> 自身不在 querySelectorAll 的结果集里，单独看一眼
  take(doc.body, 'background', 'data-remote-bg', 'other');
  // 内联 SVG 的 image / use：href（SVG2）与 xlink:href（SVG1.1）都是请求通道
  for (const s of doc.body.querySelectorAll('image, use')) {
    if (!take(s, 'href', 'data-remote-href', 'other')) take(s, 'xlink:href', 'data-remote-xhref', 'other');
  }
  // 表单目标：即使不提交，action 也是外发通道；提交动作另由 app.js 的 initLinks 拦
  for (const f of doc.body.querySelectorAll('form[action]')) take(f, 'action', 'data-remote-action', 'other');
}

/** 与上面成对：用户点了「加载本次 / 始终允许」后才把属性值放回去。 */
function restoreRemoteUrlAttrs(root) {
  for (const [attr, key] of URL_ATTR_MAP) {
    for (const el of root.querySelectorAll('[' + key + ']')) {
      el.setAttribute(attr, el.getAttribute(key));
      el.removeAttribute(key);
    }
  }
}

/**
 * 在字符串层面改写：
 *  - 远程 src / srcset / `object[data]` → 标记为被拦截，属性摘掉（占位由 applyPlaceholders 生成）
 *  - 远程 URL 属性（video poster、background、SVG image/use 的 href、form action）→ 摘掉并留档
 *  - 协议相对地址 `//host/x` 与 `https://` 同等对待
 *  - 本地相对路径 img → 摘掉 src 存进 data-local-src，避免插入 DOM 时发出一次无效请求
 *  - `<style>` 内的 @import 与内联 style 的 `url(…)` → 移除
 * 返回改写后的 HTML 与各类远程资源计数。
 */
export function rewriteRemote(html) {
  const doc = new DOMParser().parseFromString('<body>' + html + '</body>', 'text/html');
  const counts = { img: 0, video: 0, audio: 0, frame: 0, other: 0 };

  // 先处理「媒体元素自身没有 src、远程地址写在 <source> 子节点里」的写法。
  // 否则 <source> 会被单独换成占位块塞在 <video> 内部——占位块在媒体元素里不渲染，
  // 视频区域一片空白；还原时也没有父级 load()，照样播不了。
  for (const m of doc.body.querySelectorAll('video,audio')) {
    if (isRemote(m.getAttribute('src'))) continue;    // 有独立 src 的交给下面的通用循环
    const srcs = Array.from(m.querySelectorAll('source')).filter((x) => isRemote(x.getAttribute('src')));
    if (!srcs.length) continue;
    const mtag = m.tagName.toLowerCase();
    counts[kindOf(mtag)] += 1;
    m.setAttribute('data-blocked', '1');
    m.setAttribute('data-remote-info', JSON.stringify({
      ...mediaInfo(m),
      tag: mtag,
      src: null,
      srcset: null,
      allowfullscreen: false,
      sources: srcs.map((x) => ({ src: x.getAttribute('src'), type: x.getAttribute('type') || '' })),
    }));
    srcs.forEach((x) => x.remove());
  }

  for (const n of doc.body.querySelectorAll(RES_TAGS)) {
    const tag = n.tagName.toLowerCase();
    const src = n.getAttribute('src');
    const srcset = n.getAttribute('srcset');
    const remoteSrc = isRemote(src);
    const remoteSet = !!srcset && srcset.split(',').some((p) => isRemote(p.trim().split(/\s+/)[0]));
    // <object> 的地址在 data 属性上，不是 src——只看 src 会漏掉整类。
    // 注：当前 DOMPurify 会把 <object> 整块剥掉，此分支是上游放宽时的兜底（见 render.js 的 ADD_ATTR）。
    const objData = tag === 'object' ? n.getAttribute('data') : null;
    const remoteData = isRemote(objData);

    if (remoteSrc || remoteSet || remoteData) {
      counts[kindOf(tag)] += 1;
      n.setAttribute('data-blocked', '1');
      // B 站 iframe 强制关自动播放：改写存档 src，占位显示与后续还原用同一份
      const savedSrc = remoteSrc ? (tag === 'iframe' ? normalizeBiliPlayer(src) : src) : null;
      n.setAttribute('data-remote-info', JSON.stringify({
        tag,
        src: savedSrc,
        srcset: remoteSet ? srcset : null,
        dataAttr: remoteData ? objData : null,
        allowfullscreen: n.hasAttribute('allowfullscreen'),
        ...mediaInfo(n),
      }));
      n.removeAttribute('src');
      n.removeAttribute('srcset');
      if (remoteData) n.removeAttribute('data');
      continue;
    }

    // 本地图片 / 音视频都按文档目录解析：先摘掉 src 存进 data-local-src，
    // 避免插入 DOM 时发出一次按页面目录解析的无效请求（由 render.js 的 loadLocal* 接管）
    if ((tag === 'img' || tag === 'video' || tag === 'audio' || tag === 'source')
        && src && !src.startsWith('data:')) {
      n.setAttribute('data-local-src', src);
      n.removeAttribute('src');
    }
  }

  stripRemoteUrlAttrs(doc, counts);

  for (const st of doc.body.querySelectorAll('style')) {
    st.textContent = stripRemoteCss(st.textContent);
  }
  for (const n of doc.body.querySelectorAll('[style]')) {
    const v = n.getAttribute('style');
    if (v && /url\(\s*['"]?(?:https?:)?\/\//i.test(v)) n.setAttribute('style', stripRemoteCss(v));
  }

  return { html: doc.body.innerHTML, counts };
}

function readInfo(el) {
  try { return JSON.parse(el.getAttribute('data-remote-info') || '{}'); } catch { return {}; }
}

/**
 * 占位块上显示的地址：去掉协议、长度封顶。
 *
 * 以前整条 URL 原样铺在占位块里，长查询串（B 站 / 图床带签名参数的）会把一行文字
 * 撑成几行，阅读区跟着抖动；签名参数里的 token 也没必要一直摆在屏幕上。
 * 完整地址放到 title 里，需要核对时悬停即可。
 */
function briefUrl(u) {
  const s = String(u || '').replace(/^(?:https?:)?\/\//i, '');
  return s.length > 56 ? s.slice(0, 55) + '…' : s;
}

/** 把被拦截的元素换成占位块（PRD 4.14：带图标，hover 提示"未加载的网络资源"）。 */
export function applyPlaceholders(root, { ask = false } = {}) {
  for (const n of Array.from(root.querySelectorAll('[data-blocked="1"]'))) {
    const info = readInfo(n);
    const full = info.src || info.srcset || info.dataAttr || '';
    const ph = document.createElement('div');
    ph.className = 'ph';
    ph.setAttribute('data-blocked', '1');
    ph.setAttribute('data-remote-info', n.getAttribute('data-remote-info') || '{}');
    ph.title = '未加载的网络资源：' + full;
    const size = info.width && info.height ? `（${info.width}×${info.height}）` : '';
    ph.innerHTML =
      `${icon('blocked', 'ico ph-ico')}` +
      `<span class="ph-text">未加载的网络资源：${esc(briefUrl(full))}${esc(size)}</span>` +
      // 「每次询问」模式下每条资源自带一个加载入口：用户想看的往往只有一张图，
      // 没必要为了它把整篇文档的远程资源全部放进来。
      (ask ? '<button class="ph-btn" type="button" data-net-one="1">加载</button>' : '');
    if (info.width && /^\d+$/.test(String(info.width))) ph.style.width = info.width + 'px';
    n.replaceWith(ph);
  }
}

/** 媒体加载失败（链接失效 / 断网 / 被拦）后换成错误占位，不留一块黑框让人猜。 */
function watchMedia(el, info) {
  const url = info.src
    || (Array.isArray(info.sources) && info.sources[0] && info.sources[0].src) || '';
  let done = false;
  const fail = () => {
    if (done || !el.isConnected) return;
    done = true;
    const ph = document.createElement('div');
    ph.className = 'ph is-err';
    ph.innerHTML =
      `${icon('warn', 'ico ph-ico')}` +
      `<span class="ph-text">媒体加载失败：${esc(url)}</span>`;
    el.replaceWith(ph);
  };
  el.addEventListener('error', fail, { once: true });

  // 只有 <source> 候选源时，Chromium 把 error 派发在各 source 上、媒体元素本身不一定报错；
  // 等最后一个候选源也失败，才算真的播不了。
  const srcs = Array.from(el.querySelectorAll('source'));
  let failed = 0;
  for (const s of srcs) {
    s.addEventListener('error', () => {
      failed += 1;
      if (failed >= srcs.length) fail();
    }, { once: true });
  }
}

/** 由占位块还原出一个真实元素（单条加载与整篇加载共用这套属性映射）。 */
function buildRestored(ph) {
  const info = readInfo(ph);
  const tag = info.tag || 'img';
  const el = document.createElement(tag);
  if (info.src) el.setAttribute('src', info.src);
  if (info.srcset) el.setAttribute('srcset', info.srcset);
  if (info.dataAttr) el.setAttribute('data', info.dataAttr);   // <object> 的地址在 data 上
  if (info.alt) el.setAttribute('alt', info.alt);
  if (info.title) el.setAttribute('title', info.title);
  if (info.width) el.setAttribute('width', info.width);
  if (info.height) el.setAttribute('height', info.height);
  for (const k of MEDIA_VAL_ATTRS) if (info[k]) el.setAttribute(k, info[k]);
  for (const k of MEDIA_BOOL_ATTRS) if (info[k]) el.setAttribute(k, '');   // controls 等是布尔属性
  if (Array.isArray(info.sources)) {
    for (const src of info.sources) {
      const so = document.createElement('source');
      if (src.src) so.setAttribute('src', src.src);
      if (src.type) so.setAttribute('type', src.type);
      el.appendChild(so);
    }
  }
  if (tag === 'iframe') {
    if (info.allowfullscreen) el.setAttribute('allowfullscreen', '');
    el.setAttribute('sandbox', 'allow-scripts allow-same-origin');
  }
  if (tag === 'video' || tag === 'audio') watchMedia(el, info);
  el.setAttribute('data-restored', '1');
  return { el, info, tag };
}

/** 把一个占位块换成真实元素并接上媒体（单条加载与整篇加载共用这一份）。 */
function mountRestored(ph) {
  const { el, info, tag } = buildRestored(ph);
  ph.replaceWith(el);
  // 候选源只有在入 DOM 之后才会重新挑选；少了这一步，还原后依旧不播
  if (Array.isArray(info.sources)) el.load();
  else if (tag === 'source' && el.parentElement) el.parentElement.load();
}

/** 只还原一个占位块（「每次询问」模式下用户点单条「加载」）。 */
export function restoreOne(ph) {
  if (!ph || !ph.isConnected) return;
  mountRestored(ph);
}

/** 用户点「加载本次」/「始终允许」后，把占位还原为真实元素。 */
export function restoreBlocked(root) {
  restoreRemoteUrlAttrs(root);   // 属性级拦截的元素没被换成占位，单独放回
  for (const ph of Array.from(root.querySelectorAll('[data-blocked="1"]'))) mountRestored(ph);
}

/* ── 提示层（非模态浮层，不阻断滚动） ───────────────────── */

export function updateNetBar() {
  const bar = $('#netbar');
  if (!bar) return;
  const c = state.netCounts;
  const total = c ? c.img + c.video + c.audio + c.frame + c.other : 0;
  if (!total || state.netDismissed || state.settings.net === 'allow'
      || isNetAllowed(state.session.active)) {
    bar.hidden = true;
    bar.innerHTML = '';
    return;
  }
  const parts = [];
  if (c.img) parts.push(`图片 ${c.img} 个`);
  if (c.video) parts.push(`视频 ${c.video} 个`);
  if (c.audio) parts.push(`音频 ${c.audio} 个`);
  if (c.frame) parts.push(`内嵌页面 ${c.frame} 个`);
  if (c.other) parts.push(`其他 ${c.other} 个`);
  const head = state.settings.net === 'ask'
    ? `本文档包含 ${total} 个网络资源（${parts.join('、')}），是否加载？`
    : `本文档包含 ${total} 个网络资源（${parts.join('、')}），默认未加载`;
  bar.innerHTML =
    `${icon('info', 'ico bar-ico')}` +
    `<span class="bar-text">${head}</span>` +
    `<button class="bar-btn" data-net="once">加载本次</button>` +
    `<button class="bar-btn" data-net="always">始终允许</button>` +
    `<button class="bar-btn bar-close" data-net="close" title="${state.settings.net === 'ask' ? '不加载' : '关闭'}">${icon('close')}</button>`;
  bar.hidden = false;
}

export function initNetBar(onSettingsChanged) {
  const bar = $('#netbar');
  if (!bar) return;
  bar.addEventListener('click', (e) => {
    const b = e.target.closest('[data-net]');
    if (!b) return;
    const act = b.dataset.net;
    if (act === 'once') {
      restoreBlocked($('#doc'));
      allowNetFor(state.session.active);   // 记住「这份文档本次放行」，刷新后不再重点一次
      state.netDismissed = true;
    } else if (act === 'always') {
      state.settings.net = 'allow';
      restoreBlocked($('#doc'));
      state.netDismissed = true;
      // 与设置面板同一语义：立即写盘，失败要让用户知道（防抖写盘失败只记日志，用户毫无察觉）
      persistNow().then((r) => {
        if (!r.ok) toast('已允许加载远程资源，但设置保存失败：' + r.err, 'warn', 3500);
      });
      if (onSettingsChanged) onSettingsChanged();
    } else {
      state.netDismissed = true;   // 本次不加载且不再提示，占位保持
    }
    updateNetBar();
  });

  // 「每次询问」模式下的单条加载：占位块长在 #doc 里，会被整篇重渲染换掉，
  // 所以用文档级委托，不绑在具体按钮上。
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-net-one]');
    if (!b) return;
    const ph = b.closest('.ph[data-blocked="1"]');
    if (!ph) return;
    restoreOne(ph);
  });
}
