// 阅读位置：记录 / 恢复 / 清理（PRD 4.8 / DEV 7.4）。
// 记比例而不是像素：窗口尺寸、行宽、字号变化后总高度会变，比例仍然准确。

import { state, readPositions, writePositions, isBuiltin } from './state.js';
import { $, samePath, pathKey } from './dom.js';

export function currentRatio() {
  const sc = $('#scroller');
  if (!sc) return 0;
  const max = sc.scrollHeight - sc.clientHeight;
  return max <= 0 ? 0 : sc.scrollTop / max;
}

export function applyRatio(ratio) {
  const sc = $('#scroller');
  if (!sc) return;
  const r = Math.min(1, Math.max(0, Number(ratio) || 0));
  requestAnimationFrame(() => {
    const max = sc.scrollHeight - sc.clientHeight;
    sc.scrollTop = Math.round(max * r);
  });
}

/* ── 块锚点：大文档（.chunk + content-visibility）的精确位置记录 ─────
   大文档的未渲染块只有估算高度（contain-intrinsic-size），scrollHeight 会随
   「哪块被渲染过」变化；按全篇比例算出来的位置每次刷新都会漂，内容对不上。
   锚点记的是「第几块 · 块内第几个顶层元素 · 元素内比例 · 视口内偏移」，
   完全不依赖高度估算，只依赖文档结构（同一份文件重建后结构不变）。 */

/** 元素在滚动容器内容坐标系里的顶边 */
function contentTop(sc, node) {
  return node.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop;
}

/**
 * 采集当前位置锚点。
 * 普通文档（没有 .chunk）退回全篇比例，保持原行为。
 * @returns {{ratio:number}|{chunk:number, elem:number, inner:number, vp:number}|null}
 */
export function captureAnchor() {
  const sc = $('#scroller');
  if (!sc) return null;
  const chunks = document.querySelectorAll('#doc > .chunk');
  if (!chunks.length) return { ratio: currentRatio() };

  const scRect = sc.getBoundingClientRect();
  // 在视口上部取一点当锚（避开顶部固定栏，也避开首行贴着边缘的情况）
  const x = scRect.left + Math.max(10, Math.min(scRect.width / 2, scRect.width - 20));
  const y = scRect.top + Math.min(60, Math.max(8, scRect.height / 3));
  const hit = document.elementFromPoint(x, y);
  if (!hit || !sc.contains(hit)) return { ratio: currentRatio() };

  // 向上找到块内顶层元素（.chunk 的直接子元素）
  let topEl = hit;
  while (topEl && topEl.parentElement && !topEl.parentElement.classList.contains('chunk')) {
    topEl = topEl.parentElement;
  }
  const chunk = topEl && topEl.parentElement;
  if (!chunk || !chunk.classList.contains('chunk')) return { ratio: currentRatio() };
  const chunkIdx = Array.prototype.indexOf.call(chunks, chunk);
  const elemIdx = Array.prototype.indexOf.call(chunk.children, topEl);
  if (chunkIdx < 0 || elemIdx < 0) return { ratio: currentRatio() };

  const r = topEl.getBoundingClientRect();
  const inner = r.height > 0 ? Math.max(0, Math.min(1, (y - r.top) / r.height)) : 0;
  return { chunk: chunkIdx, elem: elemIdx, inner, vp: y - scRect.top };
}

/** 等一帧（让滚动/布局真正落地后再量尺寸） */
function frame() {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
    else setTimeout(resolve, 16);
  });
}

/**
 * 按锚点恢复滚动位置。
 * 分两步：先滚到目标块起点（让该块被 content-visibility 渲染、得到真实高度），
 * 再按块内元素的真实布局做精确定位——同一份文档刷新/重开后看到的是同一段内容。
 */
export async function applyAnchor(anchor) {
  const sc = $('#scroller');
  if (!sc) return;
  if (!anchor || typeof anchor.chunk !== 'number') {
    applyRatio(anchor && typeof anchor.ratio === 'number' ? anchor.ratio : 0);
    await frame();
    return;
  }
  const chunks = document.querySelectorAll('#doc > .chunk');
  const chunk = chunks[anchor.chunk];
  if (!chunk) { applyRatio(0); await frame(); return; }

  // 第一步：滚到该块起点，触发它渲染（之前它可能只是估算高度）
  sc.scrollTop = Math.max(0, Math.round(contentTop(sc, chunk)));
  await frame();
  await frame();

  // 第二步：块已渲染，按块内元素的真实布局定位
  const list = document.querySelectorAll('#doc > .chunk');
  const block = list[anchor.chunk];
  const el = block && block.children[anchor.elem];
  if (!el) return;
  const vp = typeof anchor.vp === 'number' ? anchor.vp : 0;
  const r = el.getBoundingClientRect();
  const target = contentTop(sc, el) + (anchor.inner || 0) * r.height - vp;
  sc.scrollTop = Math.max(0, Math.round(target));
  await frame();
}

/**
 * 当前滚动条里的内容属于哪份文档。
 * 由 showTab 在渲染真正落地（未被 aborted 顶掉）后写入，用来给 recordNow 做归属校验。
 */
let renderedPath = null;

/** 标记「#doc 现在的 DOM 是哪份文档的」。只有 showTab 该调它。 */
export function noteRendered(path) {
  renderedPath = path;
}

/** 当前 #doc 里装的到底是哪份文档（折叠块状态这类「属于某份文档」的临时状态要靠它认领）。 */
export function getRenderedPath() {
  return renderedPath;
}

/**
 * 立即记录某份文档的当前位置（切换标签、关闭标签、退出程序时调用）。
 * @param {string} [path] 要记录的文档；不传则用当前活动文档。
 *
 * 必须校验归属：快速连按 Ctrl+Tab 时，上一次渲染还没落地，active 已经换了，
 * 而滚动条里仍是旧文档的内容——此时按新路径记下来，就会把旧位置写到新文档头上，
 * 下次打开新文档直接跳到错误位置。归属对不上就不记（宁缺勿错）。
 */
export function recordNow(path) {
  const p = path || state.session.active;
  if (!p || isBuiltin(p)) return;
  if (!samePath(p, renderedPath)) return;
  const a = captureAnchor();
  if (!a) return;
  const pos = readPositions();
  // 大文档存块锚点对象（不受估算高度影响）；普通文档仍存纯数字比例，与旧存档一致
  const value = typeof a.chunk === 'number' ? a : Math.round((a.ratio || 0) * 10000) / 10000;
  // 先删再写：键顺序代表写入先后（超限时淘汰最早的），重读的文件要排到最新
  delete pos[p];
  pos[p] = value;
  writePositions(pos);
}

let scrollTimer = null;

/** 滚动停止 250ms 后记录；窗口尺寸变化期间暂停记录，避免被动滚动污染存档。 */
export function initPositionRecorder() {
  const sc = $('#scroller');
  if (!sc) return;
  let resizing = false;
  let resizeSeq = 0;
  let resizeTimer = null;
  /** 用户最后一次主动停稳的位置（只存内存，不写盘）+ 文档归属。
   *  resize 事件到达时浏览器可能已经夹过 scrollTop，现场采集会拿到被污染的位置，
   *  所以必须由「resize 之前」的主动滚动提供锚点；带 path 防止切标签后套错文档。
   *  @type {{path:string, anchor:object}|null} */
  let lastStableAnchor = null;
  let anchorBeforeResize = null;

  sc.addEventListener('scroll', () => {
    if (resizing) return;
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      recordNow();
      lastStableAnchor = { path: renderedPath, anchor: captureAnchor() };
    }, 250);
  }, { passive: true });

  window.addEventListener('resize', () => {
    const my = ++resizeSeq;
    if (!anchorBeforeResize && samePath(state.session.active, renderedPath)) {
      // 首次进入连续 resize：优先用 resize 之前采好的同文档锚点，否则现场采一次兜底
      anchorBeforeResize = (lastStableAnchor && samePath(lastStableAnchor.path, renderedPath))
        ? lastStableAnchor.anchor
        : captureAnchor();
    }
    resizing = true;
    clearTimeout(scrollTimer);
    clearTimeout(resizeTimer);
    // 只在拖窗结束后做一次重定位：大文档按块锚点钉回原段落，
    // 普通文档按同一比例恢复（比例法本身无法精确到段落，但至少不会被 resize 改写存档）。
    resizeTimer = setTimeout(async () => {
      if (my !== resizeSeq) return;
      const anchor = anchorBeforeResize;
      anchorBeforeResize = null;
      if (anchor && samePath(state.session.active, renderedPath)) {
        await applyAnchor(anchor);
      }
      if (my !== resizeSeq) return;
      resizing = false;
      clearTimeout(scrollTimer);   // applyAnchor 自身引发的 scroll 不再重复写盘
    }, 250);
  });
}

/**
 * 取某文档的记录比例；无记录返回 null。
 * 键名按规范化后比对，覆盖分隔符 / 大小写 / `\\?\` 前缀差异（PRD 4.8 的"路径变更"）。
 * 注意：文件夹整体移动（跨目录）不匹配——PLAN R3 记录了该缺口，待产品侧确认后补。
 */
export function resolvePosition(path) {
  const pos = readPositions();
  if (pos[path] !== undefined) return pos[path];   // 数字（旧存档/普通文档）或块锚点对象
  const target = pathKey(path);
  for (const k of Object.keys(pos)) {
    if (pathKey(k) === target) {
      const v = pos[k];
      if (k !== path) {          // 键名迁移，避免同一份文档的记录重复堆积
        delete pos[k];
        pos[path] = v;
        writePositions(pos);
      }
      return v;
    }
  }
  return null;
}

/** 渲染完成后恢复位置；含图片则等图片加载完（或 2 秒超时）再校正一次。 */
export async function restoreFor(path) {
  const r = resolvePosition(path);
  if (r === null) {
    applyRatio(0);
    return;
  }
  // 块锚点按结构恢复（大文档）；旧存档和普通文档是数字比例，照旧
  const isAnchor = r && typeof r === 'object' && typeof r.chunk === 'number';
  if (isAnchor) await applyAnchor(r);
  else applyRatio(r);
  const doc = $('#doc');
  if (!doc) return;
  const imgs = Array.from(doc.querySelectorAll('img'));
  if (!imgs.length) return;
  await new Promise((resolve) => {
    let left = imgs.length;
    let finished = false;
    const finish = () => { if (!finished) { finished = true; resolve(); } };
    const tick = () => { left -= 1; if (left <= 0) finish(); };
    for (const im of imgs) {
      if (im.complete) tick();
      else {
        im.addEventListener('load', tick, { once: true });
        im.addEventListener('error', tick, { once: true });
      }
    }
    setTimeout(finish, 2000);
  });
  // 等图片期间可能已切到别的文档（并发 6，200 张图必超 2s）；
  // 归属对不上就不校正，否则会把新文档滚到旧文档的位置。
  if (!samePath(path, renderedPath)) return;
  if (isAnchor) await applyAnchor(r);
  else applyRatio(r);
}

/**
 * 启动时清理孤儿记录（PRD 4.8）。
 * 只清**当前 root 前缀下**的键——否则其他 root 下开过的文档记录会被全部误删（PLAN R4）。
 * 只改 localStorage，不动任何文件。
 */
export function cleanupOrphans(root, entries) {
  if (!root) return 0;
  // 扫描触顶 / 被取消时 entries 是**残缺**的：此时把「不在列表里」当成「文件已删」，
  // 会把列表外那些文档的阅读位置全部清掉——用户下次打开全从顶部开始，
  // 而且没有任何提示。宁可不清理，也不能按半份名单清。
  if (state.truncated) return 0;
  const prefix = pathKey(root) + '/';
  const known = new Set(entries.map((e) => pathKey(e.path)));
  const pos = readPositions();
  let removed = 0;
  for (const k of Object.keys(pos)) {
    const kk = pathKey(k);
    if (!kk.startsWith(prefix)) continue;
    if (!known.has(kk)) {
      delete pos[k];
      removed += 1;
    }
  }
  if (removed) writePositions(pos);
  return removed;
}

/**
 * 文件被重命名 / 移动后，把它的阅读位置一起搬到新路径。
 * 不搬的话：标签跟着改名了，用户点开却发现从顶部开始——位置像是被重置了。
 */
export function renamePosition(oldPath, newPath) {
  if (!oldPath || !newPath) return false;
  const pos = readPositions();
  let from = null;
  for (const k of Object.keys(pos)) {
    if (pathKey(k) === pathKey(oldPath)) { from = k; break; }
  }
  if (from === null) return false;
  pos[newPath] = pos[from];
  delete pos[from];
  writePositions(pos);
  return true;
}

export function clearPositions() {
  writePositions({});
}
