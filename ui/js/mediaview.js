// 音视频查看器：媒体标签的正文渲染分支。
//
// 与 imageview.js 同一套路：独立模块 + 独立容器（#mediaview），不进 markdown 管线。
// 比图片查看器简单得多——没有缩放 / 平移 / 翻页工具条，只挂原生 `<video controls>` /
// `<audio controls>` 播放器，其余交给浏览器内核。
//
// 显示链路与正文内嵌媒体一致：`media_src` 协议 URL 优先（按字节读、可拖进度、不吃内存），
// 失败回落 `read_media` 的 data URL（只降一次）。回落有体积上限：200MB 文件转成 base64
// 是 267MB 字符串，再进 JS 会吃掉数百 MB 内存——超过 20MB 直接报错，不回落。

import { mediaSrc, readMedia, errText } from './ipc.js';
import { $, baseName, fmtSize } from './dom.js';
import { isVideo } from './filetypes.js';

/** data URL 回落上限：超过这个体积不整份读入（协议通道失败时直接提示用专业播放器）。 */
export const MEDIA_FALLBACK_MAX = 20 * 1024 * 1024;

/** 超过该体积的视频才先显示「小播放窗 + Loading」，就绪后再露出真正播放器；
 *  小视频秒开，不需要这层占位。 */
export const VIDEO_LOADING_MIN = 20 * 1024 * 1024;

/** 默认音量 30%：有些源文件本身很响，直接以系统音量 100% 播放会吓到人。
 *  独立媒体标签与正文内嵌媒体共用这份默认值；用户可随时在原生控制条上调。 */
export const MEDIA_DEFAULT_VOLUME = 0.3;

/** 当前挂着的查看器；同一时刻只有一个（只有一个正文区）。 */
let cur = null;

/** 收起查看器并释放媒体元素。切到别的标签 / 回到空状态时必须调——否则视频会继续占着解码器与声音。 */
export function destroyMediaView() {
  if (cur) {
    cur.dispose();
    cur = null;
  }
  const box = $('#mediaview');
  if (box) {
    box.hidden = true;
    box.replaceChildren();
  }
}

/** 当前媒体是否正在播放（自动刷新据此决定要不要跳过，避免播放中途被重置）。 */
export function isMediaPlaying() {
  return !!(cur && cur.playing());
}

/**
 * 把一个本地音视频渲染进查看器。
 * @param {string} path
 * @param {object} stat { size, mtime }
 * @returns {Promise<boolean>} false 表示渲染途中被后来的渲染顶掉（与 renderImageView 同语义）
 */
export async function renderMediaView(path, stat) {
  destroyMediaView();
  const box = $('#mediaview');
  if (!box) return false;
  const view = createView(box, path, stat);
  cur = view;
  box.hidden = false;
  await view.load();
  return cur === view;
}

/** 时长单位表：以后做多语言只往这里补语言（例如 en: { h: 'hr', m: 'min', s: 'sec' }），
    显示时统一按「数值 + 空格 + 单位」拼接，不把汉字写死在格式化逻辑里。 */
const DURATION_UNITS = {
  zh: { h: '小时', m: '分', s: '秒' },
};
const DURATION_LANG = 'zh';

/** 秒数 → { h, m, s }；无效值（直播流 / 尚未拿到元数据）返回 null。 */
function durationParts(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return null;
  const total = Math.round(sec);
  return { h: Math.floor(total / 3600), m: Math.floor((total % 3600) / 60), s: total % 60 };
}

/**
 * 秒数 → 带单位的可读时长：`5 秒` / `1 分 5 秒` / `1 小时 2 分 5 秒`。
 * 只显示非零的高位单位（`1 分`、`1 小时`），无效值返回空串。
 * 单位取自 DURATION_UNITS，按 lang 取；目前只有中文，英文以后只补表。
 */
export function fmtDuration(sec, lang = DURATION_LANG) {
  const p = durationParts(sec);
  if (!p) return '';
  const u = DURATION_UNITS[lang] || DURATION_UNITS[DURATION_LANG];
  const out = [];
  if (p.h) out.push(`${p.h} ${u.h}`);
  if (p.m) out.push(`${p.m} ${u.m}`);
  if (p.s || (!p.h && !p.m)) out.push(`${p.s} ${u.s}`);
  return out.join(' ');
}

function createView(box, path, stat) {
  box.replaceChildren();

  const video = isVideo(path);
  const stage = document.createElement('div');
  stage.className = 'mv-stage';

  const el = document.createElement(video ? 'video' : 'audio');
  el.className = 'mv-player ' + (video ? 'mv-video' : 'mv-audio');
  el.controls = true;
  el.volume = MEDIA_DEFAULT_VOLUME;
  if (video) el.playsInline = true;
  el.draggable = false;

  // 大视频：先不露 <video>（否则是一个空的黑色播放器框），改挂小播放窗占位；
  // 等首帧数据就绪（loadeddata / canplay）再整块换成真正的视频。
  // preload 用 auto 保证首帧真的会来，metadata 在部分内核下不触发 loadeddata。
  const big = !!(video && stat && stat.size >= VIDEO_LOADING_MIN);
  el.preload = big ? 'auto' : 'metadata';
  let placeholder = null;
  if (big) {
    el.hidden = true;
    placeholder = document.createElement('div');
    placeholder.className = 'mv-loading';
    placeholder.innerHTML = '<div class="view-loading"><div class="view-spinner"></div><div>Loading...</div></div>';
  }

  const info = document.createElement('div');
  info.className = 'mv-info';
  // 文件名单独一个 span：字号比「类型 / 体积 / 时长」大 2px、颜色深一档（CSS 见 .mv-name / .mv-meta）
  const nameEl = document.createElement('span');
  nameEl.className = 'mv-name';
  nameEl.textContent = baseName(path);
  const metaEl = document.createElement('span');
  metaEl.className = 'mv-meta';
  const meta = ` · ${video ? '视频' : '音频'}` + (stat ? ` · ${fmtSize(stat.size)}` : '');
  metaEl.textContent = meta;
  info.append(nameEl, metaEl);
  info.title = path;

  const errBox = document.createElement('div');
  errBox.className = 'mv-err';
  errBox.hidden = true;

  stage.appendChild(el);
  if (placeholder) stage.appendChild(placeholder);
  box.append(stage, info, errBox);

  const st = { dead: false, fallback: false };

  /** 大视频首帧就绪：露出真正播放器并撤掉占位。小视频/音频不走这里。 */
  function showPlayer() {
    if (st.dead || !big) return;
    el.hidden = false;
    if (placeholder) placeholder.hidden = true;
  }

  function setSrc(url) {
    el.src = url;
    // 命中缓存时 readyState 可能已经够高、不再补发事件
    if (big && el.readyState >= 2) showPlayer();
  }

  function setInfo(extra) {
    metaEl.textContent = meta + (extra ? ` · ${extra}` : '');
  }

  function showError(msg) {
    if (st.dead) return;
    stage.hidden = true;
    errBox.hidden = false;
    errBox.textContent = msg;
    setInfo('');
  }

  function pauseAndClear() {
    try { el.pause(); } catch { /* 尚未加载：忽略 */ }
    try {
      el.removeAttribute('src');
      el.load();
    } catch { /* 环境不支持 load：忽略 */ }
  }

  // 只降一次：协议失败 → 回落 data URL（≤ MEDIA_FALLBACK_MAX）；回落再失败 → 错误态。
  // error 事件不冒泡，只能挂在元素本身。
  let errs = 0;
  el.addEventListener('error', () => {
    if (st.dead) return;
    errs += 1;
    if (errs === 1 && !st.fallback) {
      st.fallback = true;
      if (stat && stat.size > MEDIA_FALLBACK_MAX) {
        showError('无法播放该文件：过大的文件不走降级读取（上限 20 MB），可能是播放通道不可用，或编码不受系统支持。请用专业播放器打开。');
        return;
      }
      readMedia(path)
        .then((url) => { if (!st.dead) setSrc(url); })
        .catch((e) => {
          showError('无法播放该文件：' + (errText(e) || '请用专业播放器打开'));
        });
      return;
    }
    showError('无法播放该文件：编码可能不受系统支持，请用专业播放器打开。');
  });

  el.addEventListener('loadedmetadata', () => {
    if (st.dead) return;
    const d = fmtDuration(el.duration);
    if (d) setInfo(`时长 ${d}`);
  });

  if (big) {
    el.addEventListener('loadeddata', showPlayer);
    el.addEventListener('canplay', showPlayer);
  }

  async function load() {
    try {
      const url = await mediaSrc(path);
      if (st.dead) return;
      setSrc(url);
    } catch (e) {
      // 协议登记本身失败（通道不可用 / 读取被拒）：同口径走回落
      if (st.dead) return;
      if (stat && stat.size > MEDIA_FALLBACK_MAX) {
        showError('无法播放该文件：' + (errText(e) || '内置媒体通道不可用') + '（超过 20 MB 不走降级读取，请用专业播放器打开）');
        return;
      }
      st.fallback = true;
      try {
        const url = await readMedia(path);
        if (st.dead) return;
        setSrc(url);
      } catch (e2) {
        showError('无法播放该文件：' + (errText(e2) || errText(e) || '请用专业播放器打开'));
      }
    }
  }

  function playing() {
    return !el.paused && !el.ended;
  }

  function dispose() {
    st.dead = true;
    pauseAndClear();
  }

  return { load, dispose, playing };
}
