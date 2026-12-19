// 收藏夹：顶栏收藏夹弹层 + 路径栏收藏星标。
//
// 交互约定（已与产品确认）：
//  - 右上角收藏夹图标（刷新与主题之间）→ 弹层列出已收藏文件夹，最多 FAV_MAX 个；
//  - 路径框最右端星标 → 收藏当前目录（先弹带输入框的确认层，可自定义别名；不输入则保留目录原名）；
//    已收藏则实心显示，再点只 toast 提示；
//  - 取消收藏只能在弹层列表 hover 出现的 × 上操作（同样先确认）；
//  - 弹层标题右侧垃圾桶图标可清空全部收藏（先确认；空列表时禁用）；
//  - 路径为空（内置页 / 未打开目录）时不显示操作星标；
//  - 达到上限后再点星标直接提示、不弹确认层。
//
// 依赖方向：本模块不导入 app.js——openFolder 与关闭面板由 initFavorites 注入；
// tree.js 导入 syncFavIcons，让星标状态随目录树重渲染统一同步。

import { state, FAV_MAX, FAV_ALIAS_MAX, aliasWidth, isFavorite, getFavorite, addFavorite, removeFavorite, renameFavorite, clearFavorites } from './state.js';
import { $, esc, baseName, toDisplayPath, toast, confirmDialog, promptDialog } from './dom.js';
import { fileStat, errKind } from './ipc.js';
import { log, errMsg } from './log.js';

let openDirFn = null;       // 由 app.js 注入：走统一的 openFolder 流程
let closeFavPanelFn = null; // 由 app.js 注入：关闭全部面板（与主题/设置/帮助互斥）

/** 右上角收藏夹弹层的内容渲染（由 app.js 的 togglePanel 在展开时调用）。 */
export function renderFavoritesPanel() {
  const p = $('#panel-fav');
  if (!p) return;
  // 存档按添加顺序存（旧 → 新），弹层倒序显示：最新收藏排最上方。
  // 用 slice() 复制再 reverse，不改 state 里的原始顺序（存档 / snapshot 仍保持添加顺序）。
  const rows = state.favorites.slice().reverse().map((it) => {
    const path = it.path;
    const disp = toDisplayPath(path);
    const tip = it.alias ? `${it.alias} — ${disp}` : disp;
    return (
      `<div class="fav-item" data-fav-open="${esc(path)}" title="${esc(tip)}">` +
        `<span class="fav-name">${esc(it.alias || baseName(path))}</span>` +
        `<button type="button" class="fav-edit" data-fav-edit="${esc(path)}" title="修改名称" aria-label="修改收藏名称">` +
          `<svg class="ico"><use href="#i-edit"/></svg>` +
        `</button>` +
        `<button type="button" class="fav-del" data-fav-del="${esc(path)}" title="取消收藏" aria-label="取消收藏">` +
          `<svg class="ico"><use href="#i-close"/></svg>` +
        `</button>` +
      `</div>`
    );
  }).join('');
  const n = state.favorites.length;
  p.innerHTML =
    `<h3 class="fav-title"><span>收藏夹</span><span class="fav-tools">` +
      `<button type="button" class="fav-clear" data-fav-clear title="清空全部收藏" aria-label="清空全部收藏"${n ? '' : ' disabled'}>` +
        `<svg class="ico"><use href="#i-trash"/></svg>` +
      `</button>` +
    `</span></h3>` +
    (rows ? `<div class="fav-list">${rows}</div>` : `<div class="fav-empty">暂无收藏<br>（用户最多可收藏${FAV_MAX}个文件夹）</div>`) +
    `<div class="fav-hint">打开文件夹后，点路径栏右侧的星标即可收藏</div>`;
}

/**
 * 同步路径栏收藏星标：显隐 + 空心/实心。
 * 路径为空（内置页、未打开任何目录）时隐藏操作图标；当前目录已收藏时换实心星。
 */
export function syncFavIcons() {
  const star = $('#root-star');
  if (!star) return;
  const root = state.session.root;
  const show = typeof root === 'string' && root.length > 0;
  star.hidden = !show;
  const fav = show && isFavorite(root);
  star.classList.toggle('is-fav', fav);
  const use = star.querySelector('use');
  if (use) use.setAttribute('href', fav ? '#i-star' : '#i-star-line');
  const tip = !show ? '' : fav ? '已收藏此目录' : '收藏当前文件夹';
  star.title = tip;
  star.setAttribute('aria-label', tip);
  star.setAttribute('aria-pressed', fav ? 'true' : 'false');
}

let favPulseTimer = null;

/**
 * 收藏成功后：右上角收藏夹图标由线条变实心、闪动两下再恢复线条，
 * 提示用户「刚收藏的数据在右上角这个入口里」。
 */
function pulseFavButton() {
  const btn = $('#btn-fav');
  const use = btn && btn.querySelector('use');
  if (!btn || !use) return;
  if (favPulseTimer) clearTimeout(favPulseTimer);
  btn.classList.remove('is-pulse');
  void btn.offsetWidth; // 强制重排：连续触发也能从动画开头重播
  use.setAttribute('href', '#i-star');
  btn.classList.add('is-pulse');
  favPulseTimer = setTimeout(() => {
    favPulseTimer = null;
    btn.classList.remove('is-pulse');
    use.setAttribute('href', '#i-star-line');
  }, 720); // 与 styles.css 的 .36s × 2 闪动时长一致
}

/** 面板展开时内容有变（收藏 / 移除）就地重渲染；未展开时不碰 DOM。 */
function refreshPanelIfOpen() {
  const p = $('#panel-fav');
  if (p && !p.hidden) renderFavoritesPanel();
}

/** 目录是否仍存在：对目录 file_stat 抛 not_a_file，其它错误视为不存在 / 不可访问。 */
async function dirExists(path) {
  try {
    await fileStat(path);
    return false; // 存在但是文件，不是目录
  } catch (e) {
    return errKind(e) === 'not_a_file';
  }
}

async function onStarClick() {
  const root = state.session.root;
  if (!root) return;
  if (isFavorite(root)) {
    toast('此目录已经收藏');
    return;
  }
  if (state.favorites.length >= FAV_MAX) {
    toast(`最多收藏 ${FAV_MAX} 个文件夹，请先在收藏夹中移除不需要的`, 'warn', 3000);
    return;
  }
  const name = baseName(root);
  const input = await promptDialog('收藏当前文件夹', {
    value: name, okText: '确认收藏', maxLength: FAV_ALIAS_MAX,
    placeholder: name, subText: toDisplayPath(root),
    limitText: '请不要超过20个中文字符或40个英文字符', counter: aliasWidth,
  });
  if (input === null) return;
  // 确认期间状态可能已变（例如列表被另一处改动），按返回值统一分流
  const r = addFavorite(root, input);
  if (r === 'ok') {
    log.info('fav', `收藏目录 ${root}`);
    syncFavIcons();
    refreshPanelIfOpen();
    pulseFavButton();
    toast('已收藏当前文件夹', 'ok');
  } else if (r === 'exists') {
    syncFavIcons();
    toast('此目录已经收藏');
  } else if (r === 'full') {
    toast(`最多收藏 ${FAV_MAX} 个文件夹，请先在收藏夹中移除不需要的`, 'warn', 3000);
  }
}

async function onEditClick(path) {
  const it = getFavorite(path);
  if (!it) return;
  const disp = toDisplayPath(path);
  const current = it.alias || baseName(path);
  const input = await promptDialog('修改收藏名称', {
    value: current, okText: '确认修改', maxLength: FAV_ALIAS_MAX,
    placeholder: current, subText: disp,
    limitText: '请不要超过20个中文字符或40个英文字符', counter: aliasWidth,
  });
  if (input === null) return;
  const r = renameFavorite(path, input);
  if (r === 'notfound') return;
  log.info('fav', `重命名收藏 ${path} → ${input || '（目录原名）'}`);
  renderFavoritesPanel();
  toast(r === 'unchanged' ? '名称未变化' : '已修改收藏名称', 'ok');
}

async function onDeleteClick(path) {
  const it = getFavorite(path);
  const name = it ? (it.alias || baseName(it.path)) : baseName(path);
  const ok = await confirmDialog(
    `移除当前收藏的文件夹「${name}」？`,
    { okText: '确认移除', danger: true, subText: '只在本阅读器的收藏列表中移除，不会删除文件夹本身' }
  );
  if (!ok) return;
  if (!removeFavorite(path)) return;
  log.info('fav', `取消收藏 ${path}`);
  renderFavoritesPanel();
  syncFavIcons();
  toast('已取消收藏', 'ok');
}

async function onClearClick() {
  const n = state.favorites.length;
  if (!n) return;
  const ok = await confirmDialog(
    `确认清空全部 ${n} 个收藏吗？`,
    { okText: '确认清空', danger: true, subText: '只清空本阅读器中的收藏列表，不会删除文件夹本身' }
  );
  if (!ok) return;
  const removed = clearFavorites();
  if (!removed) return;
  log.info('fav', `清空全部收藏（${removed} 个）`);
  renderFavoritesPanel();
  syncFavIcons();
  toast('已清空全部收藏', 'ok');
}

async function onOpenClick(path) {
  if (closeFavPanelFn) closeFavPanelFn();
  if (!openDirFn) return;
  let ok = false;
  try {
    ok = !!(await openDirFn(path));
  } catch (e) {
    log.warn('fav', `打开收藏目录异常 ${errMsg(e)}`);
    ok = false;
  }
  if (ok) return;
  // 打开失败：先确认目录是不是真的没了（可能是并发扫描被取代等瞬时失败）
  const exists = await dirExists(path).catch(() => true);
  if (exists) {
    toast('无法打开该收藏文件夹，请稍后重试', 'warn', 3000);
    return;
  }
  // 目录已不存在也保留收藏项：删除是用户自己的决定，工具不替用户清理。
  log.info('fav', `收藏目录已不存在，保留收藏项 ${path}`);
  toast('该收藏文件夹不存在，请手动取消收藏', 'warn', 3000);
}

/** 绑定路径栏星标与收藏夹弹层的点击事件。须在 boot 阶段调用一次。 */
export function initFavorites(opts = {}) {
  openDirFn = typeof opts.openDir === 'function' ? opts.openDir : null;
  closeFavPanelFn = typeof opts.closeFavPanel === 'function' ? opts.closeFavPanel : null;

  const star = $('#root-star');
  if (star) {
    star.addEventListener('click', (e) => {
      e.stopPropagation();
      onStarClick().catch((err) => log.warn('fav', `收藏操作异常 ${errMsg(err)}`));
    });
  }

  const p = $('#panel-fav');
  if (p) {
    p.addEventListener('click', (e) => {
      const clear = e.target.closest('[data-fav-clear]');
      if (clear) {
        e.stopPropagation();
        if (clear.disabled) return;
        onClearClick().catch((err) => log.warn('fav', `清空收藏异常 ${errMsg(err)}`));
        return;
      }
      const del = e.target.closest('[data-fav-del]');
      if (del) {
        e.stopPropagation();
        onDeleteClick(del.dataset.favDel).catch((err) => log.warn('fav', `取消收藏异常 ${errMsg(err)}`));
        return;
      }
      const edit = e.target.closest('[data-fav-edit]');
      if (edit) {
        e.stopPropagation();
        onEditClick(edit.dataset.favEdit).catch((err) => log.warn('fav', `修改收藏名称异常 ${errMsg(err)}`));
        return;
      }
      const row = e.target.closest('[data-fav-open]');
      if (row) {
        e.stopPropagation();
        onOpenClick(row.dataset.favOpen).catch((err) => log.warn('fav', `打开收藏异常 ${errMsg(err)}`));
      }
    });
  }

  syncFavIcons();
}
