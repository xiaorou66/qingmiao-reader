// 图片查看器：图片标签的正文渲染分支。
//
// 为什么独立成模块、不塞进 render.js：markdown 管线（解析 → 净化 → 分块 → 公式图表）
// 对图片全部没有意义，而标签系统需要的只是「把 #doc 换成 #imgview」这一个分流点。
// 拆开之后 render.js 一行不用改，两条渲染路径也不会互相污染。
//
// 图片不走 readText：二进制读成文本只会得到乱码。显示链路复用正文图片那套——
// `image_src` 协议 URL 优先（浏览器按字节读、可缓存、不占 base64 内存），
// 失败再降级到 `read_image` data URL，与 render.js 的 attachImage 同构。

import { imageSrc, readImage, errText } from './ipc.js';
import { $, baseName, fmtSize, icon, toast } from './dom.js';

const MIN_SCALE = 0.25;
const MAX_SCALE = 8;
const WHEEL_STEP = 1.12;

/** 超过该体积才显示 Loading 占位：小图秒开，闪一下占位反而比空白更晃眼。 */
export const IMAGE_LOADING_MIN = 5 * 1024 * 1024;

/** 当前挂着的查看器；同一时刻只有一个（一个标签占一次正文区）。 */
let cur = null;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** 收起查看器并释放监听。切到别的标签 / 回到空状态时必须调，否则 resize 监听会一直挂着。 */
export function destroyImageView() {
  if (cur) {
    cur.dispose();
    cur = null;
  }
  const box = $('#imgview');
  if (box) {
    box.hidden = true;
    box.replaceChildren();
  }
}

/**
 * 把一张图片渲染进查看器。
 * @param {string} path
 * @param {object} stat
 * @param {{index:number,total:number,onStep?:(delta:number)=>void,
 *          view?:object,onView?:(v:object)=>void}} [nav]
 *        nav.index 为 -1 表示当前图不在扫描序列里（图片在扫描根之外），箭头全部置灰。
 *        onStep / onGo 由 tabs.js 注入——查看器不反向 import tabs，否则成环。
 *        view / onView：视图状态（缩放 / 平移 / 模式），由调用方按标签记忆（随会话落盘），
 *        切回标签 / 重启软件时恢复，关闭标签即丢。
 * @returns {Promise<boolean>} false 表示渲染途中被后来的渲染顶掉，调用方应立即收手
 *                             （与 renderInto 的 aborted 语义一致）
 */
export async function renderImageView(path, stat, nav) {
  destroyImageView();
  const box = $('#imgview');
  if (!box) return false;
  const view = createView(box, path, stat, nav);
  cur = view;
  box.hidden = false;
  view.syncToast();
  await view.load();
  return cur === view;
}

function createView(box, path, stat, nav) {
  box.replaceChildren();

  const stage = document.createElement('div');
  stage.className = 'iv-stage';

  const img = document.createElement('img');
  img.className = 'iv-img';
  img.alt = baseName(path);
  img.draggable = false;
  // 就绪前先藏着：无 src 的 <img> 会先画出破图图标 + alt，正是「先破图再展开」的来源。
  img.hidden = true;

  // 大图加载占位（小图不建，避免闪一下占位）：转圈 + Loading...
  const big = !!(stat && stat.size >= IMAGE_LOADING_MIN);
  const loading = document.createElement('div');
  loading.className = 'view-loading iv-loading';
  loading.innerHTML = '<div class="view-spinner"></div><div>Loading...</div>';
  if (!big) loading.hidden = true;

  const info = document.createElement('div');
  info.className = 'iv-info';
  // 文件名单独一段：字号比元信息大 2px、颜色深一档（与音视频信息条同一套层级）
  const nameEl = document.createElement('span');
  nameEl.className = 'iv-name';
  nameEl.textContent = baseName(path);
  const metaEl = document.createElement('span');
  metaEl.className = 'iv-meta';
  info.append(nameEl, metaEl);
  /** 元信息段：统一以「 · 」开头，随加载阶段补体积 / 宽高。 */
  const setMeta = (text) => { metaEl.textContent = text ? ` · ${text}` : ''; };

  // 翻页箭头：只在有序列时可用。到头禁用，不循环——绕回会让人以为漏看了中间某张。
  const info2 = nav && nav.index >= 0 ? nav : null;
  const canPrev = !!info2 && info2.index > 0;
  const canNext = !!info2 && info2.index < info2.total - 1;

  const prev = document.createElement('button');
  prev.type = 'button';
  prev.className = 'iv-nav iv-prev';
  prev.dataset.iv = 'prev';
  prev.title = canPrev ? '上一张（←）' : (info2 ? '已经是第一张' : '没有可翻的相邻图片');
  prev.setAttribute('aria-label', '上一张');
  prev.disabled = !canPrev;
  prev.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>';

  const next = document.createElement('button');
  next.type = 'button';
  next.className = 'iv-nav iv-next';
  next.dataset.iv = 'next';
  next.title = canNext ? '下一张（→）' : (info2 ? '已经是最后一张' : '没有可翻的相邻图片');
  next.setAttribute('aria-label', '下一张');
  next.disabled = !canNext;
  next.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';

  const bar = document.createElement('div');
  bar.className = 'iv-bar';
  bar.innerHTML =
    `<button type="button" class="iv-ico-btn" data-iv="fit" aria-label="适应窗口" title="适应窗口">${icon('fit-width', 'iv-ico')}</button>` +
    `<button type="button" class="iv-ico-btn" data-iv="one" aria-label="1:1" title="1:1">${icon('actual', 'iv-ico')}</button>` +
    '<span class="iv-sep"></span>' +
    `<button type="button" class="iv-ico-btn" data-iv="out" aria-label="缩小" title="缩小">${icon('minus', 'iv-ico')}</button>` +
    `<input class="iv-pct" type="text" inputmode="decimal" aria-label="缩放百分比" ` +
      `title="输入百分比后回车（${Math.round(MIN_SCALE * 100)}–${Math.round(MAX_SCALE * 100)}%）" ` +
      `value="100%" spellcheck="false" autocomplete="off">` +
    `<button type="button" class="iv-ico-btn" data-iv="in" aria-label="放大" title="放大">${icon('plus', 'iv-ico')}</button>` +
    '<span class="iv-sep"></span>' +
    `<button type="button" class="iv-ico-btn" data-iv="reset" aria-label="还原" title="还原">${icon('restore', 'iv-ico')}</button>` +
    // 位置计数只在有序列时显示；没有序列时留空而不是显示 1/1（那是假信息）。
    // 当前序号可输入（回车/失焦跳到对应图片），与百分比输入框同口径。
    (info2
      ? `<span class="iv-sep"></span><span class="iv-pos">` +
        `<input class="iv-pageno" type="text" inputmode="numeric" aria-label="图片序号" ` +
        `title="输入序号后回车跳到对应图片（1–${info2.total}）" value="${info2.index + 1}" spellcheck="false" autocomplete="off">` +
        `<span class="iv-total">/ ${info2.total}</span></span>`
      : '');

  stage.append(img, loading);
  box.append(stage, info, bar, prev, next);

  const pct = bar.querySelector('.iv-pct');
  const pageno = bar.querySelector('.iv-pageno');
  const btnFit = bar.querySelector('[data-iv="fit"]');
  const btnOne = bar.querySelector('[data-iv="one"]');

  // mode 只用于两件事：工具条高亮、窗口 resize 时要不要重算适应比例。
  // auto 表示「当前视图是打开时自动判断的结果」——窗口变了要重新判断。
  // 一旦用户手动缩放 / 拖动 / 点按钮，auto 转 false 且 mode 转 free：resize 不该覆盖用户刚调好的视图。
  // 初值与 load() 里的自动判断在尺寸未知时的结果保持一致（'one'），
  // 否则图片加载完成前工具条会短暂高亮错按钮。
  const st = { scale: 1, tx: 0, ty: 0, mode: 'one', auto: true, natW: 0, natH: 0, dead: false };
  let ready = false;   // 图片加载完才允许回写视图状态，避免初始化态覆盖标签上存的

  /** 把当前视图状态回写给调用方记到标签上（path / 尺寸一起带上，换图或换文件即失效）。 */
  function saveView() {
    if (!ready || !nav || typeof nav.onView !== 'function') return;
    nav.onView({
      path, scale: st.scale, tx: st.tx, ty: st.ty,
      mode: st.mode, auto: st.auto, natW: st.natW, natH: st.natH,
    });
  }

  function apply() {
    img.style.transform = `translate(${st.tx}px, ${st.ty}px) scale(${st.scale})`;
    // 聚焦输入时不覆盖用户正在敲的内容；失焦后由 onPctBlur 回显真实比例
    if (document.activeElement !== pct) pct.value = fmtPct(st.scale);
    btnFit.classList.toggle('is-on', st.mode === 'fit');
    btnOne.classList.toggle('is-on', st.mode === 'one');
    saveView();
  }

  function fmtPct(s) {
    return Math.round(s * 100) + '%';
  }

  /**
   * 应用百分比输入框里的值（与 PDF 工具条同口径）：`100`、`100%`、` 150 %` 都认。
   * 25%–800% 之外不止夹紧，还弹 toast 说明范围——否则用户敲了 1000 只看到自己跳回 800，
   * 不知道是上限而不是没生效。四舍五入到整数百分比后再设，显示值就是用户输的那个数。
   */
  function commitPct() {
    const n = parseFloat(pct.value.trim().replace(/%$/, ''));
    if (!Number.isFinite(n)) return;
    const lo = Math.round(MIN_SCALE * 100);
    const hi = Math.round(MAX_SCALE * 100);
    let want = Math.round(n);
    if (n < lo || n > hi) {
      want = clamp(want, lo, hi);
      toast(`缩放比例范围为 ${lo}%–${hi}%，已调整为 ${want}%`, 'warn', 2500);
    }
    // 未改动（只聚焦后失焦 / Esc 还原 / 输入的就是当前四舍五入值）：不动比例，也不退出当前模式
    if (want === Math.round(st.scale * 100)) return;
    zoomCenter((want / 100) / st.scale);
  }

  function onPctKey(e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      pct.blur();             // 失焦即提交（见 onPctBlur）
    } else if (e.key === 'Escape') {
      pct.value = fmtPct(st.scale);
      pct.blur();
    }
  }

  function onPctFocus() {
    pct.select();
  }

  function onPctBlur() {
    commitPct();
    pct.value = fmtPct(st.scale);   // 非法输入或越界夹紧后回显真实比例
  }

  /**
   * 序号输入框（与百分比输入框同口径）：输入第几张后回车/失焦跳到那张。
   * 超出 1–total 先 toast 说明再夹紧；非数字还原回显当前；已在当前张不动。
   * 实际跳转交给 tabs.js 注入的 onGo（查看器不反向 import tabs，避免成环）。
   */
  function commitPage() {
    if (!info2 || !pageno) return;
    const cur = info2.index + 1;
    const n = parseInt(pageno.value.trim(), 10);
    if (!Number.isFinite(n)) { pageno.value = String(cur); return; }
    let want = n;
    if (n < 1 || n > info2.total) {
      want = clamp(n, 1, info2.total);
      toast(`图片序号范围为 1–${info2.total}，已调整为第 ${want} 张`, 'warn', 2500);
    }
    pageno.value = String(cur);   // 回显当前；成功跳转后由新视图显示目标序号
    if (want === cur || typeof nav.onGo !== 'function') return;
    nav.onGo(want);
  }

  function onPageKey(e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      pageno.blur();            // 失焦即提交（见 onPageBlur）
    } else if (e.key === 'Escape') {
      pageno.value = String(info2.index + 1);
      pageno.blur();
    }
  }

  function onPageFocus() {
    pageno.select();
  }

  function onPageBlur() {
    commitPage();
  }

  /**
   * 适应窗口的缩放比。留出工具条与信息牌的高度，否则大图会被工具条压住底部。
   *
   * 这里**不设下限**：自动适应要的是「整张看得见」，超大图被 MIN_SCALE 夹住就还是溢出
   * （10000×10000 的图在 900 宽的窗口里需要 0.065 倍，夹到 0.25 仍超出 3 倍）。
   * 手动缩小（按钮 / 滚轮）仍受 MIN_SCALE 保护，不会把图缩到看不见。
   */
  function fitScale() {
    if (!st.natW || !st.natH) return 1;
    const r = stage.getBoundingClientRect();
    const availW = Math.max(40, r.width - 176);
    const availH = Math.max(40, r.height - 96);
    return Math.min(availW / st.natW, availH / st.natH, MAX_SCALE);
  }

  /**
   * 打开时的默认模式：图比显示区小就 1:1，比显示区大就适应窗口。
   *
   * 小图放大会糊成一片；大图 1:1 会被截断，而图片视图里没有横向滚动条，
   * 等于要用户自己拖——两种都要避免。判据用 fitScale() >= 1，
   * 它等价于「宽高都放得进显示区」，且与实际 fit 的口径完全一致。
   */
  function autoMode() {
    if (!st.natW || !st.natH) return 'one';   // 尺寸未知（无内在尺寸的 SVG）：按原样，不猜
    return fitScale() >= 1 ? 'one' : 'fit';
  }

  function setMode(mode, auto = false) {
    st.mode = mode;
    st.auto = auto;
    st.tx = 0;
    st.ty = 0;
    st.scale = mode === 'one' ? 1 : fitScale();
    apply();
  }

  /** 回到自动判断（打开时 / 点「还原」时用）。 */
  function applyAuto() {
    setMode(autoMode(), true);
  }

  /** 以屏幕上某点为锚缩放：光标下的那个像素在缩放前后停在原地。 */
  function zoomAt(cx, cy, k) {
    // 下限取 min(MIN_SCALE, 当前值)：超大图自动适应后比例可能远低于 0.25，
    // 此时点「放大」不该被下限一把拽回 0.25（那会一次跳 4 倍，锚点也保不住）。
    const lo = Math.min(MIN_SCALE, st.scale);
    const next = clamp(st.scale * k, lo, MAX_SCALE);
    if (next === st.scale) return;
    const r = img.getBoundingClientRect();
    const dx = cx - (r.left + r.width / 2);
    const dy = cy - (r.top + r.height / 2);
    const ratio = next / st.scale;
    st.tx += dx - dx * ratio;
    st.ty += dy - dy * ratio;
    st.scale = next;
    st.mode = 'free';
    st.auto = false;
    apply();
  }

  /** 以视图中心缩放（工具条按钮用，没有光标位置可用）。 */
  function zoomCenter(k) {
    const r = stage.getBoundingClientRect();
    zoomAt(r.left + r.width / 2, r.top + r.height / 2, k);
  }

  function onWheel(e) {
    e.preventDefault();
    zoomAt(e.clientX, e.clientY, e.deltaY < 0 ? WHEEL_STEP : 1 / WHEEL_STEP);
  }

  let drag = null;

  function onDown(e) {
    if (e.button !== 0) return;
    drag = { x: e.clientX, y: e.clientY, tx: st.tx, ty: st.ty };
    try { stage.setPointerCapture(e.pointerId); } catch { /* 指针已失效，忽略 */ }
    stage.classList.add('is-dragging');
  }

  function onMove(e) {
    if (!drag) return;
    st.tx = drag.tx + (e.clientX - drag.x);
    st.ty = drag.ty + (e.clientY - drag.y);
    st.mode = 'free';
    st.auto = false;
    apply();
  }

  function onUp(e) {
    if (!drag) return;
    drag = null;
    stage.classList.remove('is-dragging');
    try { stage.releasePointerCapture(e.pointerId); } catch { /* 未捕获过，忽略 */ }
  }

  function onDblClick() {
    setMode(st.mode === 'one' ? 'fit' : 'one');
  }

  /**
   * 工具条 ± 按钮单步缩放。已经贴到上下限时（按一次不会再变）弹 toast 说明——
   * 不与滚轮共用：滚轮在触控板连发下提示会刷屏，而且手感上「推到头」本身有反馈。
   */
  function zoomStep(k) {
    const lo = Math.min(MIN_SCALE, st.scale);
    const next = clamp(st.scale * k, lo, MAX_SCALE);
    if (next === st.scale) {
      toast(k > 1
        ? `已达到最大缩放比例 ${Math.round(MAX_SCALE * 100)}%`
        : `已达到最小缩放比例 ${Math.round(lo * 100)}%`, 'warn', 2000);
      return;
    }
    zoomCenter(k);
  }

  function onBarClick(e) {
    const b = e.target.closest('[data-iv]');
    if (!b) return;
    const act = b.dataset.iv;
    if (act === 'fit' || act === 'one') setMode(act);
    // 还原 = 回到打开时的自动判断（小图 1:1 / 大图适应），而不是强行回到适应窗口——
    // 「还原」的自然含义是回到刚打开的样子。
    else if (act === 'reset') applyAuto();
    else if (act === 'in') zoomStep(WHEEL_STEP);
    else if (act === 'out') zoomStep(1 / WHEEL_STEP);
  }

  /** 翻页：交给 tabs.js 注入的回调。查看器不自己改标签状态。 */
  function step(delta) {
    if (!nav || typeof nav.onStep !== 'function' || !info2) return;
    if (delta < 0 ? !canPrev : !canNext) return;
    nav.onStep(delta);
  }

  function onPrev() { step(-1); }
  function onNext() { step(1); }

  /**
   * 方向键翻页。绑在 window 上而不是 stage 上——焦点可能在正文区外。
   *
   * 守卫两条：① 输入框里不抢（左树筛选框、路径框、搜索框）；② 焦点在左树时不抢，
   * 左树自己用方向键移动行，两边都响应会一次按键干两件事。
   */
  function onKey(e) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const t = e.target;
    if (t && t.tagName) {
      const tag = t.tagName.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || t.isContentEditable) return;
      if (t.closest && t.closest('#tree')) return;
    }
    e.preventDefault();
    step(e.key === 'ArrowLeft' ? -1 : 1);
  }

  let resizeRaf = 0;

  /**
   * 窗口变了：自动判断的视图要**重新判断**（窗口放大后，原本放不下的大图可能就放得下了，
   * 该从「适应」退回「1:1」）；显式点过「适应窗口」的仍跟着窗口走。
   * free / 显式 1:1 不动——那是用户自己调好的视图。
   *
   * 用 rAF 节流：拖窗口时 resize 事件很密，而每次重算都要读 stage 的布局，
   * 一帧算一次就够。
   */
  function onResize() {
    if (!st.auto && st.mode !== 'fit') return;
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      if (st.dead) return;
      if (st.auto) applyAuto();
      else setMode('fit');
    });
  }

  /**
   * 图片预览期间让全局 toast 以图片容器为中心：左目录栏展开时窗口中心在视觉上偏左。
   * 只写一个水平偏移变量给 .toast 用（见 styles.css），其它场景不设它、维持窗口居中；
   * 容器尺寸/位置变化（左栏开合、拖拽、窗口缩放、右侧大纲）由 ResizeObserver 实时跟进，
   * 离开图片预览时在 dispose 里清掉。
   */
  let toastRo = null;
  function syncToast() {
    if (st.dead || box.hidden) return;
    const r = box.getBoundingClientRect();
    if (!r.width) return;
    const dx = r.left + r.width / 2 - window.innerWidth / 2;
    document.documentElement.style.setProperty('--toast-dx', `${dx.toFixed(1)}px`);
  }

  stage.addEventListener('wheel', onWheel, { passive: false });
  stage.addEventListener('pointerdown', onDown);
  stage.addEventListener('pointermove', onMove);
  stage.addEventListener('pointerup', onUp);
  stage.addEventListener('pointercancel', onUp);
  stage.addEventListener('dblclick', onDblClick);
  bar.addEventListener('click', onBarClick);
  pct.addEventListener('keydown', onPctKey);
  pct.addEventListener('focus', onPctFocus);
  pct.addEventListener('blur', onPctBlur);
  prev.addEventListener('click', onPrev);
  next.addEventListener('click', onNext);
  if (pageno) {
    pageno.addEventListener('keydown', onPageKey);
    pageno.addEventListener('focus', onPageFocus);
    pageno.addEventListener('blur', onPageBlur);
  }
  window.addEventListener('keydown', onKey);
  window.addEventListener('resize', onResize);

  if (typeof ResizeObserver === 'function') {
    toastRo = new ResizeObserver(syncToast);
    toastRo.observe(box);
  }

  function showError(msg) {
    stage.replaceChildren();
    const el = document.createElement('div');
    el.className = 'iv-err';
    el.textContent = '图片无法显示：' + msg;
    stage.appendChild(el);
    bar.hidden = true;
    info.textContent = '';
    // 这张图读不出来，但左右两张可能好的——箭头留着，用户能翻过去而不是卡在这张
  }

  /** 探针先加载：拿到 naturalWidth/Height 之后再交给真正的 <img>，避免半张图就参与布局。 */
  function probe(url) {
    return new Promise((resolve, reject) => {
      const p = new Image();
      p.onload = () => resolve(p);
      p.onerror = () => reject(new Error('图片无法解码或格式不受支持'));
      p.src = url;
    });
  }

  async function load() {
    setMeta(stat ? fmtSize(stat.size) : '');
    let ok;
    let url;
    try {
      url = await imageSrc(path);
      ok = await probe(url);
    } catch (e1) {
      // 协议不可用时降级到 data URL，只降一次（与正文图片的降级口径一致）
      try {
        url = await readImage(path);
        ok = await probe(url);
      } catch (e2) {
        if (!st.dead) showError(errText(e2) || errText(e1));
        return;
      }
    }
    if (st.dead) return;
    img.src = url;
    // 等真正解码完成、并把默认视图的 transform 算好之后再露出来：
    // 否则「src 已挂、transform 还是 1:1」的首帧会先画一次原始尺寸再跳成适应窗口。
    try { await img.decode(); } catch { /* decode 不被支持/拒绝时以 probe 的结果为准 */ }
    if (st.dead) return;
    st.natW = ok.naturalWidth;
    st.natH = ok.naturalHeight;
    if (!st.natW || !st.natH) {
      // 无内在尺寸的 SVG：按原始大小显示，不猜「适应窗口」——猜错就是糊一片
      setMeta((stat ? `${fmtSize(stat.size)} · ` : '') + '宽高 由内容决定');
      setMode('one');
      reveal();
      return;
    }
    setMeta((stat ? `${fmtSize(stat.size)} · ` : '') + `宽高 ${st.natW} × ${st.natH}`);
    // 默认模式按图片与显示区的大小关系自动判断：小图 1:1（放大只会糊），
    // 大图适应窗口（1:1 会被截断，而图片视图里没有横向滚动条可救）。
    // 切回同一张图（路径 + 像素尺寸都一致）时恢复上次的视图；换图 / 换文件一律回到自动判断。
    const sv = nav && nav.view;
    const same = sv && typeof sv === 'object' && sv.path === path
      && sv.natW === st.natW && sv.natH === st.natH
      && Number.isFinite(sv.scale) && sv.scale > 0;
    if (same && sv.mode === 'free') {
      // free 模式（滚轮 / 拖动 / 输入比例之后的视图）：比例与平移量原样还原
      st.scale = clamp(sv.scale, MIN_SCALE, MAX_SCALE);
      st.tx = Number.isFinite(sv.tx) ? sv.tx : 0;
      st.ty = Number.isFinite(sv.ty) ? sv.ty : 0;
      st.mode = 'free';
      st.auto = !!sv.auto;
      apply();
    } else if (same && (sv.mode === 'one' || sv.mode === 'fit')) {
      // 1:1 / 适应窗口：比例按当前舞台重算（窗口尺寸可能已变），平移归零
      setMode(sv.mode, !!sv.auto);
    } else {
      applyAuto();
    }
    reveal();
  }

  /** 布局（模式 / transform）就绪后才把图片露出来，同时撤掉 Loading 占位。 */
  function reveal() {
    ready = true;
    loading.hidden = true;
    img.hidden = false;
    saveView();
  }

  function dispose() {
    saveView();   // 离开标签前把视图状态回写到标签
    st.dead = true;
    if (resizeRaf) { cancelAnimationFrame(resizeRaf); resizeRaf = 0; }
    stage.removeEventListener('wheel', onWheel);
    stage.removeEventListener('pointerdown', onDown);
    stage.removeEventListener('pointermove', onMove);
    stage.removeEventListener('pointerup', onUp);
    stage.removeEventListener('pointercancel', onUp);
    stage.removeEventListener('dblclick', onDblClick);
    bar.removeEventListener('click', onBarClick);
    pct.removeEventListener('keydown', onPctKey);
    pct.removeEventListener('focus', onPctFocus);
    pct.removeEventListener('blur', onPctBlur);
    prev.removeEventListener('click', onPrev);
    next.removeEventListener('click', onNext);
    if (pageno) {
      pageno.removeEventListener('keydown', onPageKey);
      pageno.removeEventListener('focus', onPageFocus);
      pageno.removeEventListener('blur', onPageBlur);
    }
    window.removeEventListener('keydown', onKey);
    window.removeEventListener('resize', onResize);
    if (toastRo) { toastRo.disconnect(); toastRo = null; }
    document.documentElement.style.removeProperty('--toast-dx');
  }

  apply();
  return { load, dispose, syncToast };
}
