// 状态单例与持久化。
// 分工（DEV 6）：阅读位置等高频零散数据写 localStorage；
// 设置 / 会话 / 最近打开写 state.json（唯一的写操作，路径由后端固定）。

import { readState, writeState, errKind } from './ipc.js';
import { log, errMsg } from './log.js';
import { isOpenable } from './filetypes.js';
import { toast, toFwdPath, samePath, pathKey } from './dom.js';
import { DEFAULT_DOC_FONT, fontStack, isDocFont } from './fonts.js';

const LS_POS = 'qingmiaoreader.positions';
const LS_THEME = 'qingmiaoreader.theme';
const LS_FONT = 'qingmiaoreader.fontSize';
const LS_LINE = 'qingmiaoreader.lineHeight';
const LS_DOC_FONT = 'qingmiaoreader.docFont';


export const RECENT_MAX = 5;
/** 收藏文件夹上限。列表只显示名称，完整路径放悬浮提示，可容纳更多常用目录。 */
export const FAV_MAX = 20;
/** 收藏别名上限：按显示宽度计，中文算 2、其余算 1，40 即 20 个中文或 40 个英文。 */
export const FAV_ALIAS_MAX = 40;

/** 单字符宽度：中文（CJK 汉字）算 2，其余算 1。 */
function charWidth(ch) {
  return /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(ch) ? 2 : 1;
}

/** 别名显示宽度，用于输入校验，与提示文案保持一致。 */
export function aliasWidth(s) {
  let w = 0;
  for (const ch of String(s)) w += charWidth(ch);
  return w;
}

/** 按显示宽度截断，不切断字符。 */
function truncateAlias(s, maxWidth) {
  let out = '', w = 0;
  for (const ch of String(s)) {
    const cw = charWidth(ch);
    if (w + cw > maxWidth) break;
    out += ch;
    w += cw;
  }
  return out;
}

/** 别名归一：去首尾空白 / 压平换行、按宽度截断到上限；空值或等于目录原名时存空串（显示时回退原名）。
 *  maxWidth 传 Infinity 用于加载旧存档：保留存量别名原样，不因新规则静默截短。 */
function normAlias(raw, normPath, maxWidth = FAV_ALIAS_MAX) {
  if (typeof raw !== 'string') return '';
  const a = truncateAlias(raw.replace(/[\r\n\t]+/g, ' ').trim(), maxWidth).trim();
  if (!a) return '';
  const base = normPath.split('/').filter(Boolean).pop() || '';
  return a === base ? '' : a;
}
/** 文档标签上限。定义在这里是为了加载存档时能校验（tab 数量、active 一致性），
 *  tabs.js 从这里导入并再导出，避免出现两份各自为政的上限值。 */
export const TAB_LIMIT = 20;
/** 主题 id 白名单。与 theme.js 的 THEMES 必须一致——theme.js 反过来依赖本模块，
 *  这里导入会成环，所以只放 id；test:state 有一条断言核对两边（见 3.x）。 */
export const THEME_IDS = ['lilac', 'dark', 'light', 'green', 'paper'];
/**
 * 档位 [值, 面板文案] 的唯一事实源：读档校验与设置面板的按钮都从这里取。
 * 以前两边各写一份，改档位时漏一处不会报错，只会「按钮不亮 / 静默回退默认值」。
 */
export const FONT_SIZE_OPTS = [[14, '14'], [16, '16'], [18, '18'], [20, '20']];
export const LINE_HEIGHT_OPTS = [[1.8, '紧凑'], [2, '标准'], [2.2, '宽松']];
export const NET_OPTS = [['block', '默认不加载'], ['ask', '每次询问'], ['allow', '始终允许']];
/** 档位命中判定：只比值，不比文案。 */
const inOpts = (opts, v) => opts.some(([x]) => x === v);
/** 左树宽度范围（像素）。 */
export const TREE_W_MIN = 200;
export const TREE_W_MAX = 420;

/**
 * 配置结构版本。只在「字段废弃 / 改名 / 语义变更」时 +1，并在 MIGRATIONS 补一档。
 * 与 package.json 的应用版本无关：应用发多少次版，配置结构可能一次都没变。
 */
export const CONFIG_VERSION = 2;

/**
 * 逐版本迁移表：MIGRATIONS[n] 把处于版本 n 的 settings 升到 n+1，就地改写并返回。
 *
 * 为什么要有这张表：以前每废弃一个字段就在 loadState 里插一行 delete，
 * 时间久了那段变成一串没人敢删的墓碑，且无法表达「字段还在但含义变了」。
 * 有了版本号，旧存档能被明确识别，迁移只跑一次，且顺序由键保证。
 *
 * 只做「结构迁移」，不做「取值校验」——校验（行高档位、字体 id 白名单）
 * 留在 loadState 里，因为它防的是用户手改坏存档，跟版本无关，每次都要跑。
 */
const MIGRATIONS = {
  // 1 → 2：v0.1.6 起删除「跟随系统」开关（原生标题栏由 Tauri 自动跟随系统，
  // 内容区皮肤由用户所选决定）；行宽改为纯 CSS 自适应，不再存字段。
  1: (s) => {
    delete s.lineWidth;
    delete s.followSystem;
    return s;
  },
};

/** 内置页面（帮助 / 关于等）使用保留前缀，不对应真实文件。 */
export const BUILTIN_PREFIX = 'builtin:';
export function isBuiltin(path) {
  return typeof path === 'string' && path.startsWith(BUILTIN_PREFIX);
}

/* ── 本次放行（网络资源） ────────────────────────────────── */

function netKey(path) {
  return pathKey(path);
}

/** 这份文档在本次运行内是否已被「加载本次」放行。 */
export function isNetAllowed(path) {
  return !!path && state.netAllowed.has(netKey(path));
}

export function allowNetFor(path) {
  if (path) state.netAllowed.add(netKey(path));
}

/** 关闭标签 / 换网络策略时清掉；不传 path 则全部清空。 */
export function clearNetAllowed(path) {
  if (path) state.netAllowed.delete(netKey(path));
  else state.netAllowed.clear();
}

export const DEFAULT_SETTINGS = {
  theme: 'lilac',
  fontSize: 14,        // 14 / 16 / 18 / 20（默认 14）
  lineHeight: 2,       // 正文行高：1.8 / 2 / 2.2（默认 2）
  docFont: DEFAULT_DOC_FONT,  // 正文优先字体 id：msyh / deng / simsun / lxgw / source
  treeWidth: 268,      // 200–420
  treeCollapsed: true, // 首次启动收起目录栏；打开文件/文件夹时自动展开，之后按存档恢复
  outline: false,      // 大纲属 P1，这里只留位
  net: 'block',        // block 默认不加载 / ask 每次询问 / allow 始终允许
};

/** 全局唯一状态。运行期字段（entries / filter 等）不持久化。 */
export const state = {
  settings: { ...DEFAULT_SETTINGS },
  session: { root: null, tabs: [], active: null },
  recent: [],
  /** 收藏的文件夹：{ path, alias }，path 为归一过的正斜杠路径，alias 空串表示沿用目录原名；按收藏先后排列（旧 → 新，弹层倒序显示），最多 FAV_MAX 个。 */
  favorites: [],
  // —— 运行期 ——
  entries: [],
  skippedDirs: 0,
  truncated: false,
  filter: '',
  netCounts: null,
  netDismissed: false,
  /**
   * 本次运行内已放行网络资源的文档（PRD 4.14「加载本次」）。
   * 只存内存、不落盘：用户点的是「本次」，重启后仍应按设置里的策略来。
   * 刷新同一份文档时按这个集合放行，不用每刷一次就重点一遍「加载本次」。
   */
  netAllowed: new Set(),
};

/**
 * 极简钩子：让 tabs / refresh 在激活或刷新文档后通知目录树刷新高亮，
 * 而不必让 tabs 反向 import tree（避免循环依赖）。不是事件总线，只有一个回调位。
 */
export const hooks = {
  onActiveChanged: null,
  onRootChange: null,
  onRootCleared: null,   // 切到内置页时清空左树与路径框
  onFileOpened: null,    // 用户成功打开文件时通知目录栏同步展开
};

/* ── 持久化：state.json ─────────────────────────────────── */

/* ── 视图状态（缩放 / 阅读位置）的读入校验 ────────────────
 * 存档可能被手改、也可能是旧版本写的；非法字段一律丢弃，让查看器按默认状态打开，
 * 不能因为一份坏存档让标签打不开。上下限与 pdfview.js / imageview.js 的 MIN_SCALE / MAX_SCALE 保持一致。 */
const PDF_SCALE_MIN = 0.3;
const PDF_SCALE_MAX = 4;
const IMG_SCALE_MIN = 0.25;
const IMG_SCALE_MAX = 8;
const MIND_SCALE_MIN = 0.02;
const MIND_SCALE_MAX = 4;

function clampNum(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

/** PDF 视图：{ fit, scale, pos:{ idx, ratio } }；结构不对返回 null（按默认打开）。 */
export function cleanPdfView(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const scale = Number(v.scale);
  if (!Number.isFinite(scale) || scale <= 0) return null;
  let pos = null;
  if (v.pos && typeof v.pos === 'object') {
    const idx = Number(v.pos.idx);
    const ratio = Number(v.pos.ratio);
    if (Number.isInteger(idx) && idx >= 0 && Number.isFinite(ratio)) {
      pos = { idx, ratio: clampNum(ratio, 0, 1) };
    }
  }
  return { fit: v.fit === true, scale: clampNum(scale, PDF_SCALE_MIN, PDF_SCALE_MAX), pos };
}

/** 图片视图：{ path, scale, tx, ty, mode, auto, natW, natH }；结构不对返回 null（按自动判断打开）。 */
/** 脑图视图：{ sheet, scale, fit, layout }；结构不对返回 null（按默认「适应窗口」+ 向右逻辑图打开）。
 *  layout 只认 'right' / 'balanced'，其它值回落 'right'。折叠状态按约定不落盘
 *  （只存缩放、当前画布与布局），所以这里没有折叠字段。 */
export function cleanMindView(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const scale = Number(v.scale);
  if (!Number.isFinite(scale) || scale <= 0) return null;
  return {
    sheet: typeof v.sheet === 'string' ? v.sheet : '',
    scale: clampNum(scale, MIND_SCALE_MIN, MIND_SCALE_MAX),
    fit: v.fit === true,
    layout: v.layout === 'balanced' ? 'balanced' : 'right',
  };
}

export function cleanImgView(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  if (typeof v.path !== 'string' || !v.path) return null;
  if (v.mode !== 'free' && v.mode !== 'one' && v.mode !== 'fit') return null;
  const scale = Number(v.scale);
  if (!Number.isFinite(scale) || scale <= 0) return null;
  const tx = Number(v.tx);
  const ty = Number(v.ty);
  const natW = Number(v.natW);
  const natH = Number(v.natH);
  return {
    path: toFwdPath(v.path),
    scale: clampNum(scale, IMG_SCALE_MIN, IMG_SCALE_MAX),
    tx: Number.isFinite(tx) ? tx : 0,
    ty: Number.isFinite(ty) ? ty : 0,
    mode: v.mode,
    auto: v.auto === true,
    // 尺寸未知 / 非法记 0：查看器加载后比对不一致会自动退回默认判断
    natW: Number.isInteger(natW) && natW > 0 ? natW : 0,
    natH: Number.isInteger(natH) && natH > 0 ? natH : 0,
  };
}

export function snapshot() {
  return {
    version: CONFIG_VERSION,
    settings: state.settings,
    session: {
      root: state.session.root,
      tabs: state.session.tabs.map((t) => {
        const out = { path: t.path, title: t.title, root: t.root || null };
        // 视图状态（缩放 / 阅读位置）与缩略图栏展开状态随标签落盘，重启软件后恢复；
        // 关闭标签即随标签消失。字段缺席 = 按默认状态打开（老存档同样走这条）。
        if (t.pdfThumbsOpen) out.pdfThumbsOpen = true;
        if (t.pdfView) out.pdfView = t.pdfView;
        if (t.imgView) out.imgView = t.imgView;
        if (t.mindView) out.mindView = t.mindView;
        return out;
      }),
      active: state.session.active,
    },
    recent: state.recent,
    favorites: state.favorites,
  };
}

export async function loadState() {
  let raw = {};
  try {
    raw = await readState();
  } catch (e) {
    // 「读不出来」不等于「没有配置」。损坏 / 无权限 / 被占用，都会让 read_state 报错，
    // 这里若静默按空状态启动，下一次 saveState 就会把原文件整份覆盖，
    // 会话、设置、最近打开一次性丢光且没有任何备份。所以必须分清并向用户说出来。
    raw = {};
    if (errKind(e) === 'state_corrupt') {
      log.error('state', 'state.json 损坏，按默认设置启动 ' + errMsg(e));
      toast('配置文件已损坏，本次按默认设置启动；原文件会另存为 state.corrupt-*.json 备份', 'warn', 6000);
    } else {
      log.error('state', 'read_state 失败，按默认设置启动 ' + errMsg(e));
      toast('无法读取配置文件（可能被占用或无权限），本次按默认设置启动，保存时会覆盖原文件：' + errMsg(e), 'warn', 6000);
    }
  }
  if (raw && typeof raw === 'object') {
    // 版本闸门：按 MIGRATIONS 逐档升级。缺 version 或 version 非法的按 1 处理
    // （v0.1.6 之前的存档没写 version，被手改坏的存档也走这条）。
    // 迁移在展开默认值之前跑：迁移处理的是「存档里存在什么」，不是「合并默认值后是什么」，
    // 以后若有字段改名，必须基于原始存档判断，合并后就分不清了。
    let s = raw.settings || {};
    let ver = Number(raw.version);
    if (!Number.isInteger(ver) || ver < 1) ver = 1;
    while (ver < CONFIG_VERSION && MIGRATIONS[ver]) {
      s = MIGRATIONS[ver](s) || s;
      ver++;
    }
    // 存档版本比当前程序新（用户降级安装）：不阻断，未知字段原样带过去，
    // 只在日志留一条，避免旧版程序静默把新字段写没却无人知道。
    if (ver > CONFIG_VERSION) {
      log.warn('state', `存档 version=${ver} 高于当前 ${CONFIG_VERSION}，按兼容模式加载`);
    }
    state.settings = { ...DEFAULT_SETTINGS, ...s };
    // 行高档位校验：老存档可能存了已废弃的值（如旧的 1.9），
    // 不在合法档位则回退默认标准 2，避免设置面板三个按钮全不亮。
    const lh = Number(state.settings.lineHeight);
    state.settings.lineHeight = inOpts(LINE_HEIGHT_OPTS, lh) ? lh : DEFAULT_SETTINGS.lineHeight;
    // 字体 id 校验：非法/老存档值回退默认，避免 fontStack 查不到而正文无字体
    if (!isDocFont(state.settings.docFont)) state.settings.docFont = DEFAULT_SETTINGS.docFont;
    // 主题 / 字号 / 左树宽度 / 网络策略：存档可能是手改的，也可能是旧版本留下的废值。
    // 不校验的后果不是报错，而是「设置面板所有按钮都不亮」「正文宽度为 0」这类无声异常，
    // 用户以为程序坏了却拿不到任何提示。
    if (!THEME_IDS.includes(state.settings.theme)) state.settings.theme = DEFAULT_SETTINGS.theme;
    const fsPx = Number(state.settings.fontSize);
    state.settings.fontSize = inOpts(FONT_SIZE_OPTS, fsPx) ? fsPx : DEFAULT_SETTINGS.fontSize;
    const tw = Number(state.settings.treeWidth);
    state.settings.treeWidth = Number.isFinite(tw)
      ? Math.min(TREE_W_MAX, Math.max(TREE_W_MIN, Math.round(tw)))
      : DEFAULT_SETTINGS.treeWidth;
    if (!inOpts(NET_OPTS, state.settings.net)) {
      state.settings.net = DEFAULT_SETTINGS.net;
    }
    if (typeof state.settings.treeCollapsed !== 'boolean') {
      state.settings.treeCollapsed = DEFAULT_SETTINGS.treeCollapsed;
    }
    const ses = raw.session || {};
    // 读入即规范：早期版本可能把反斜杠路径写进存档（对话框 / 左树给的原始写法），
    // 而内存里所有路径比较都按正斜杠进行。在唯一入口统一一次，旧存档自动跟着修正。
    state.session.root = typeof ses.root === 'string' ? toFwdPath(ses.root) : null;
    const seenTab = new Set();
    state.session.tabs = (Array.isArray(ses.tabs) ? ses.tabs : [])
      .filter((t) => t && typeof t.path === 'string' && t.path)
      .map((t) => {
        const p = toFwdPath(t.path);
        const iv = cleanImgView(t.imgView);
        return {
          path: p,
          title: typeof t.title === 'string' && t.title ? t.title : p,
          root: typeof t.root === 'string' && t.root ? toFwdPath(t.root) : null,
          missing: false,
          text: null,
          stat: null,
          touched: 0,
          // 视图状态与缩略图栏展开状态：非法 / 缺席一律按默认打开
          pdfView: cleanPdfView(t.pdfView),
          // 图片视图必须属于当前这张图：路径对不上就丢弃（换图后不能沿用上一张的缩放）
          imgView: iv && samePath(iv.path, p) ? iv : null,
          mindView: cleanMindView(t.mindView),
          pdfThumbsOpen: t.pdfThumbsOpen === true,
        };
      })
      // 去重：手改过的存档里可能出现同一文件的两种写法，留着就是两个标签抢同一份文件
      .filter((t) => {
        const k = t.path.toLowerCase();
        if (seenTab.has(k)) return false;
        seenTab.add(k);
        return true;
      })
      // 超上限只留前 TAB_LIMIT 个：否则一个 40 标签的存档会突破上限，且再也关不回合规状态
      .slice(0, TAB_LIMIT);
    state.session.active = typeof ses.active === 'string' ? toFwdPath(ses.active) : null;
    // active 必须真在标签里：存档被改过 / 标签被去重截断时，否则界面停在空文档、
    // 顶栏却显示一份「打开着」的文档，点哪都不对。
    if (state.session.active &&
        !state.session.tabs.some((t) => samePath(t.path, state.session.active))) {
      state.session.active = state.session.tabs.length ? state.session.tabs[0].path : null;
    }
    // 「最近打开」只收合法路径且可打开的文件（图片同样算打开过的文件），
    // 数量不超过上限；手改坏的存档不能带进非法项。
    state.recent = Array.isArray(raw.recent)
      ? raw.recent
          .filter((r) => r && typeof r.path === 'string' && isOpenable(r.path))
          .slice(0, RECENT_MAX)
      : [];
    // 收藏文件夹：逐项校验（空值 / 非字符串丢弃）、正斜杠归一、按 samePath 去重、截断到上限。
    // 老存档没有这个字段 = 空收藏夹；手改坏的存档不能让收藏夹里出现重复项或超长列表。
    const favs = [];
    if (Array.isArray(raw.favorites)) {
      for (const item of raw.favorites) {
        const p = typeof item === 'string'
          ? item
          : (item && typeof item.path === 'string' ? item.path : '');
        const norm = toFwdPath(p.trim());
        if (!norm) continue;
        if (favs.some((x) => samePath(x.path, norm))) continue;
        const alias = item && typeof item === 'object' ? normAlias(item.alias, norm, Infinity) : '';
        favs.push({ path: norm, alias });
        if (favs.length >= FAV_MAX) break;
      }
    }
    state.favorites = favs;
  }
  mirrorTypography();
  return state;
}

let saveTimer = null;

/** 400ms 防抖写盘（DEV / PLAN 3.1）。 */
export function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { flushState(); }, 400);
}

/**
 * 立即写盘并把结果交还调用方。
 * 主题、网络策略这类要给用户「成功 / 失败」反馈的操作读返回值；
 * 防抖写盘与退出兜底不关心结果，忽略即可。
 */
export async function persistNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try {
    await writeState(snapshot());
    return { ok: true };
  } catch (e) {
    log.error('state', 'write_state 失败 ' + errMsg(e));
    console.error('write_state 失败', e);
    return { ok: false, err: errMsg(e) };
  }
}

/** 退出前兜底等不关心结果的场景；与 persistNow 是同一个实现。 */
export const flushState = persistNow;

/* ── 持久化：localStorage（阅读位置 + 主题镜像） ─────────── */

/** 阅读位置最多保留的条数；超出时淘汰最早写入的记录（对象键顺序即写入先后）。 */
export const POSITION_MAX = 2000;

/** 写入失败的提示只弹一次，直到某次写入成功后重新武装，避免滚动时反复弹提示。 */
let posWriteWarned = false;

export function readPositions() {
  try {
    const v = JSON.parse(localStorage.getItem(LS_POS));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/**
 * 写入阅读位置；超限先裁剪再写。
 * @returns {boolean} 是否写入成功（配额满时为 false）
 */
export function writePositions(obj) {
  const keys = Object.keys(obj);
  if (keys.length > POSITION_MAX) {
    for (const k of keys.slice(0, keys.length - POSITION_MAX)) delete obj[k];
  }
  try {
    localStorage.setItem(LS_POS, JSON.stringify(obj));
    posWriteWarned = false;
    return true;
  } catch {
    if (!posWriteWarned) {
      posWriteWarned = true;
      toast('阅读位置保存失败：本地存储空间不足', 'warn', 3500);
    }
    return false;
  }
}

/** 把主题 / 字号镜像到 localStorage，供 <head> 内联脚本同步读取（防首帧闪白）。 */
export function mirrorTypography() {
  try {
    localStorage.setItem(LS_THEME, state.settings.theme);
    localStorage.setItem(LS_FONT, String(state.settings.fontSize));
    localStorage.setItem(LS_LINE, String(state.settings.lineHeight));
    localStorage.setItem(LS_DOC_FONT, fontStack(state.settings.docFont));
  } catch { /* 忽略 */ }
}

/* ── 最近打开（最多 5 个，最近使用置顶，不重复） ─────────── */

/** 记录最近打开的单个 .md 文件（由 activateTab 统一调用）。 */
export function pushRecent(path) {
  const p = toFwdPath(path);
  const name = String(p).split('/').pop() || p;
  state.recent = [
    { path: p, name, openedAt: Date.now() },
    ...state.recent.filter((r) => !samePath(r.path, p)),
  ].slice(0, RECENT_MAX);
  saveState();
}

export function removeRecent(path) {
  state.recent = state.recent.filter((r) => !samePath(r.path, path));
  saveState();
}

export function clearRecent() {
  state.recent = [];
  saveState();
}

/* ── 收藏文件夹（最多 FAV_MAX 个，按收藏顺序排列，不重复） ── */

export function isFavorite(path) {
  return typeof path === 'string' && state.favorites.some((it) => samePath(it.path, path));
}

/** 取某个目录的收藏项（{ path, alias }），未收藏返回 null。 */
export function getFavorite(path) {
  if (typeof path !== 'string') return null;
  return state.favorites.find((it) => samePath(it.path, path)) || null;
}

/** 收藏一个目录，可带自定义别名（空 / 等于原名时不存别名）。返回 'ok' | 'exists' | 'full' | 'invalid'；成功时写盘。 */
export function addFavorite(path, alias = '') {
  if (typeof path !== 'string' || !path.trim()) return 'invalid';
  const norm = toFwdPath(path.trim());
  if (!norm) return 'invalid';
  if (state.favorites.some((it) => samePath(it.path, norm))) return 'exists';
  if (state.favorites.length >= FAV_MAX) return 'full';
  state.favorites.push({ path: norm, alias: normAlias(alias, norm) });
  saveState();
  return 'ok';
}

/** 修改收藏别名。空 / 等于目录原名时存空串（沿用原名）。返回 'ok' | 'notfound' | 'unchanged'；有变化时写盘。 */
export function renameFavorite(path, alias = '') {
  if (typeof path !== 'string') return 'notfound';
  const it = state.favorites.find((f) => samePath(f.path, path));
  if (!it) return 'notfound';
  const next = normAlias(alias, it.path);
  if (next === it.alias) return 'unchanged';
  it.alias = next;
  saveState();
  return 'ok';
}

/** 取消收藏（只改收藏列表，不碰磁盘上的文件夹）。 */
export function removeFavorite(path) {
  const before = state.favorites.length;
  state.favorites = state.favorites.filter((it) => !samePath(it.path, path));
  const removed = state.favorites.length !== before;
  if (removed) saveState();
  return removed;
}

/** 清空全部收藏（只清收藏列表，不碰磁盘）。返回清掉的条数；本来为空不写盘。 */
export function clearFavorites() {
  const n = state.favorites.length;
  if (!n) return 0;
  state.favorites = [];
  saveState();
  return n;
}

/** 恢复全部设置为默认值；不动会话 / 最近打开 / 阅读位置。 */
export function resetSettings() {
  state.settings = { ...DEFAULT_SETTINGS };
  saveState();
}
