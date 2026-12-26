// 共享 DOM 小工具：选择器、HTML 转义、图标、轻提示、确认框、错误条、路径与体积格式化。
// 单独成文件是为了让 tree / tabs / render / refresh 之间不产生循环依赖。

import { officeLabel } from './filetypes.js';

// 没有 document 时返回 null（Node 里跑纯逻辑测试会走到这里），
// 让 toast / 面板这类纯 UI 副作用在无 DOM 环境下安静跳过，而不是整段崩掉。
export const $ = (sel) => (typeof document === 'undefined' ? null : document.querySelector(sel));

/** 解码可能带非法百分号编码的串（如 `#100%`），失败按原样返回。 */
export function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

export function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

/** 引用 index.html 里内联定义的图标，零远程资源。 */
export function icon(id, cls = 'ico') {
  return `<svg class="${cls}"><use href="#i-${id}"/></svg>`;
}

export function baseName(p) {
  const s = String(p).replace(/[\\/]+$/, '');
  return s.split(/[\\/]/).pop() || s;
}

/**
 * 父目录（绝对路径）：先统一成正斜杠再取；没有父级时返回原路径。
 * 返回值要当真实路径用（传给后端 / 存进状态），所以保留大小写——不能走 pathKey。
 */
export function dirName(p) {
  const n = toFwdPath(p);
  const i = n.lastIndexOf('/');
  return i > 0 ? n.slice(0, i) : n;
}

/**
 * 父目录（相对路径，如 a/b/c.md → a/b）：没有父级时返回空串。
 * 与 dirName 的差别是语义而非写法——左树 / 检索结果里的 rel 本来就可能没有父级，
 * 那种情况要的是「空」而不是「原样返回」，所以刻意分成两个函数。
 */
export function relDirName(rel) {
  const s = String(rel);
  const i = s.lastIndexOf('/');
  return i < 0 ? '' : s.slice(0, i);
}

/**
 * 统一路径写法：正斜杠 + 去掉末尾斜杠。
 * 后端 scan_dir 返回的是 Windows 原生分隔符，而拖入 / 对话框 / 启动参数都统一成正斜杠；
 * 凡是「路径要参与比较或存进状态」的地方，一律先过这里，否则同一份文件会出现两种写法。
 */
export function toFwdPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * 路径比较键：正斜杠 + 去末尾斜杠 + 去扩展长度前缀 + 小写。
 * 全项目「这两条路径是不是同一份」的判断一律走这里（或 samePath），不要再各写一份 norm。
 * 返回值只用于比较，绝不能拿去当路径用（会丢大小写）——要保留大小写请用 toFwdPath。
 */
export function pathKey(p) {
  let s = String(p || '');
  // 扩展长度前缀：\\?\UNC\server\share 还原成 \\server\share，普通 \\?\C:\x 直接去掉前缀。
  if (s.startsWith('\\\\?\\UNC\\')) s = '\\\\' + s.slice(8);
  else if (s.startsWith('\\\\?\\')) s = s.slice(4);
  return s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** 路径同一性：忽略分隔符与大小写（Windows 文件系统语义），用于标签 / 左树 / 最近打开的比对。 */
export function samePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return pathKey(a) === pathKey(b);
}

/**
 * 显示用写法：把内部统一的正斜杠还原成 Windows 原生反斜杠。
 * 只用于路径框等「给人看 / 给人复制」的地方，绝不参与比较或存盘——
 * 内部一律 toFwdPath，两套写法只在这一层转换一次。
 */
export function toDisplayPath(p) {
  return typeof p === 'string' ? p.replace(/\//g, '\\') : '';
}

export function fmtSize(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  if (b < 1024 * 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + ' MB';
  return (b / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

/* ── 轻提示 ─────────────────────────────────────────────── */
// kind：'info' 白字（默认）/ 'warn' 敬告红字 / 'ok' 成功绿字。
// 位置固定在窗口上半部分（中心 26%），背景固定深色，不随主题反色。
// 默认停留 2 秒：操作反馈类文案短，够读完；失败类由调用方传 3500ms。
// 退场不是直接 display:none，而是先加 .is-out 淡出，FADE_MS 后再置 hidden。
// FADE_MS 必须 ≥ styles.css 里 .toast 的 transition 时长（.28s），否则会提前被切掉。
const FADE_MS = 300;
let toastTimer = null;
let toastHideTimer = null;
export function toast(msg, kind = 'info', ms = 2000) {
  const t = $('#toast');
  if (!t) return;
  t.textContent = msg;
  t.className = 'toast' + (kind === 'warn' ? ' warn' : kind === 'ok' ? ' ok' : '');
  clearTimeout(toastTimer);
  clearTimeout(toastHideTimer);   // 上一次淡出还没走完就被新提示打断：取消它的收尾
  if (t.hidden) t.hidden = false; // 从隐藏恢复可见时，入场 animation 会自动重播
  toastTimer = setTimeout(() => {
    t.classList.add('is-out');
    toastHideTimer = setTimeout(() => {
      t.hidden = true;
      t.classList.remove('is-out');
    }, FADE_MS);
  }, ms);
}

/* ── 确认框 ─────────────────────────────────────────────── */
export function confirmDialog(text, opts = {}) {
  const { okText = '确定', danger = false, subText = '' } = opts;
  return new Promise((resolve) => {
    const m = $('#modal');
    if (!m) return resolve(false);
    m.innerHTML =
      `<div class="modal-box">` +
      `<button class="modal-close" type="button" data-act="cancel" title="关闭（Esc）" aria-label="关闭弹窗">${icon('close')}</button>` +
      `<div class="modal-text">${esc(text)}</div>` +
      (subText ? `<div class="modal-sub">${esc(subText)}</div>` : '') +
      `<div class="modal-actions">` +
      `<button class="${danger ? 'btn-danger' : 'btn-primary'}" style="padding:6px 14px;font-size:13px" data-act="ok">${esc(okText)}</button>` +
      `</div></div>`;
    m.hidden = false;
    const done = (v) => { m.hidden = true; m.innerHTML = ''; m.onclick = null; resolve(v); };
    m.onclick = (e) => {
      const act = e.target.closest('[data-act]');
      if (act) return done(act.dataset.act === 'ok');
      if (e.target === m) done(false);
    };
  });
}

/**
 * 办公文档专用提示：不按普通「不支持」一刀切，说明轻瞄不解析办公排版，
 * 并引导用办公软件打开。所有入口（目录树 / 拖入 / 路径框 / 对话框 / 第二实例）
 * 共用这一份文案，避免各写各的。
 */
export function officeDialog(path) {
  // 类别取自扩展名分组（Word 文档 / 表格文档 / …）；拿不到类别时退回「办公文档」兜底
  const label = officeLabel(path) || '办公文档';
  const name = baseName(path);
  return confirmDialog(`「${name}」是${label}，建议用 WPS Office 或 Microsoft Office 查看。`, {
    okText: '知道了',
    subText: '轻瞄是一个轻量阅读器，专注查看 AI 工作流中的 Markdown、PDF、脑图、代码、图片与音视频，不解析 Word / Excel / PPT 的版式、字体和表格。',
  });
}

/**
 * 带单行输入框的确认对话框。
 * 返回 Promise<string | null>：确认时为输入框当前文本（可能为空串），取消 / 点遮罩 / Esc 为 null。
 * 打开即聚焦并全选预填文本（直接打字即覆盖）；Enter 确认，Esc 取消（阻止冒泡，不触发全局快捷键）。
 */
export function promptDialog(text, opts = {}) {
  const {
    okText = '确定', value = '', placeholder = '', maxLength = 40, subText = '',
    limitText = '', counter = (s) => s.length,
  } = opts;
  return new Promise((resolve) => {
    const m = $('#modal');
    if (!m) return resolve(null);
    m.innerHTML =
      `<div class="modal-box modal-box-prompt">` +
      `<button class="modal-close" type="button" data-act="cancel" title="关闭（Esc）" aria-label="关闭弹窗">${icon('close')}</button>` +
      `<div class="modal-text">${esc(text)}</div>` +
      `<input class="modal-input" type="text" ` +
      `value="${esc(value)}" placeholder="${esc(placeholder)}" aria-label="${esc(text)}" spellcheck="false" autocomplete="off">` +
      (limitText ? `<div class="modal-limit" data-limit="${Number(maxLength) || 40}">${esc(limitText)}</div>` : '') +
      (subText ? `<div class="modal-sub">${esc(subText)}</div>` : '') +
      `<div class="modal-actions">` +
      `<button class="btn-primary" type="button" style="padding:6px 14px;font-size:13px" data-act="ok">${esc(okText)}</button>` +
      `</div></div>`;
    m.hidden = false;
    const input = m.querySelector('.modal-input');
    const done = (v) => {
      m.hidden = true; m.innerHTML = '';
      m.onclick = null; m.onkeydown = null;
      resolve(v);
    };
    if (input) { input.focus(); input.select(); }
    const limit = m.querySelector('.modal-limit');
    // 超限：不关闭弹层、不 resolve，显示淡红提示并聚焦输入框；返回 true 表示已拦截。
    // 计数交给可选 counter（默认按字符数），收藏别名传按中/英加权的函数。
    const overLimit = () => {
      if (!limit || !input || counter(input.value) <= Number(limit.dataset.limit)) return false;
      limit.classList.add('is-over');
      input.focus();
      return true;
    };
    // 输入时实时同步告警态：没超限就隐藏提示，超限就显示。文案固定由调用方传入，不再改写。
    if (input && limit) {
      input.addEventListener('input', () => {
        limit.classList.toggle('is-over', counter(input.value) > Number(limit.dataset.limit));
      });
    }
    m.onclick = (e) => {
      const act = e.target.closest('[data-act]');
      if (act) {
        if (act.dataset.act === 'ok' && overLimit()) return;
        return done(act.dataset.act === 'ok' ? (input ? input.value : '') : null);
      }
      if (e.target === m) done(null);
    };
    m.onkeydown = (e) => {
      if (e.isComposing) return; // 输入法候选态的回车不算确认
      if (e.key === 'Enter') {
        e.preventDefault(); e.stopPropagation();
        if (overLimit()) return;
        done(input ? input.value : '');
      } else if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation();
        done(null);
      }
    };
  });
}

/* ── 文档区错误条（读取失败时用，不白屏）：只提供关闭按钮 ───────────────── */
export function showErrBar(msg) {
  const b = $('#errbar');
  if (!b) return;
  b.innerHTML = `${icon('warn', 'ico bar-ico')}<span class="bar-text">${esc(msg)}</span>` +
    `<button class="bar-btn bar-close" data-err="close" title="关闭" aria-label="关闭">${icon('close')}</button>`;
  b.hidden = false;
  b.onclick = (e) => {
    if (e.target.closest('[data-err="close"]')) hideErrBar();
  };
}

export function hideErrBar() {
  const b = $('#errbar');
  // 错误条平时就是 hidden 且内容为空（index.html 初始状态 + 上次 hide 清过），
  // 每次切标签都会走到这里，已收起时直接返回，不做任何 DOM 写入。
  if (!b || b.hidden) return;
  b.hidden = true;
  b.innerHTML = '';
  b.onclick = null;
}
