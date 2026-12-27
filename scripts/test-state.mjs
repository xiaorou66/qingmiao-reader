// 前端纯逻辑回归测试：配置迁移闸门 + 异常兜底出口（npm run test:state）。
//
// 为什么要单独一份：ui/js 是浏览器 ESM，直接 node 跑会找不到 window。
// 这里把 ui/js 复制到临时目录、写一个 {"type":"module"} 的 package.json，
// 再用 stub 的 window.__TAURI__ / localStorage 驱动真实模块。
// 复制而不是 mock 掉模块，是为了让断言跑在**真实源码**上，改坏了立刻红。
//
// 只覆盖无 DOM 依赖的部分（state / log）。render、search 那些需要 DOM 的另说。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ── 沙箱：复制真实源码到临时目录 ─────────────────────────── */

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qingmiaoreader-state-'));
fs.cpSync(path.join(ROOT, 'ui/js'), path.join(tmpRoot, 'js'), { recursive: true });
fs.writeFileSync(path.join(tmpRoot, 'package.json'), '{"type":"module"}');

/* ── stub 浏览器环境 ─────────────────────────────────────── */

let kv = {};
globalThis.localStorage = {
  getItem: (k) => (k in kv ? kv[k] : null),
  setItem: (k, v) => { kv[k] = String(v); },
  removeItem: (k) => { delete kv[k]; },
};

// read_state 返回当前设定的存档；write_log 把日志收进数组供断言。
let stateFromDisk = {};
const logs = [];

globalThis.window = {
  __TAURI__: {
    core: {
      invoke: async (cmd, args) => {
        if (cmd === 'read_state') return stateFromDisk;
        if (cmd === 'write_log') { logs.push({ cmd, args }); return null; }
        return null;
      },
    },
  },
};

const {
  loadState, snapshot, DEFAULT_SETTINGS, CONFIG_VERSION,
  state, FAV_MAX, FAV_ALIAS_MAX, aliasWidth, isFavorite, getFavorite, addFavorite, removeFavorite, renameFavorite, clearFavorites,
  POSITION_MAX, readPositions, writePositions,
} = await import(
  pathToFileURL(path.join(tmpRoot, 'js/state.js')).href
);
const { swallow } = await import(pathToFileURL(path.join(tmpRoot, 'js/log.js')).href);

/* ── 断言框架 ───────────────────────────────────────────── */

let pass = 0;
let fail = 0;

function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a === b) { pass++; console.log(`  ok   ${label}`); }
  else { fail++; console.log(`  FAIL ${label}\n         期望 ${b}\n         实际 ${a}`); }
}

function ok(cond, label) { eq(!!cond, true, label); }

async function load(raw) {
  stateFromDisk = raw;
  kv = {};
  return loadState();
}

/* ── 1. 配置迁移闸门 ─────────────────────────────────────── */

console.log('\n[配置迁移]');

// v0.1.6 之前的存档：没写 version，带已废弃的 followSystem / lineWidth
let s = await load({
  settings: { theme: 'dark', fontSize: 18, followSystem: true, lineWidth: 900, lineHeight: 1.9 },
});
eq('followSystem' in s.settings, false, '无 version 的旧存档：followSystem 被迁移删除');
eq('lineWidth' in s.settings, false, '无 version 的旧存档：lineWidth 被迁移删除');
eq(s.settings.theme, 'dark', '用户设置 theme 保留');
eq(s.settings.fontSize, 18, '用户设置 fontSize 保留');
eq(s.settings.lineHeight, DEFAULT_SETTINGS.lineHeight, '非法档位 1.9 回退默认 2');
eq(snapshot().version, CONFIG_VERSION, `写盘 version 升到 ${CONFIG_VERSION}`);

// 显式 version=1
s = await load({ version: 1, settings: { followSystem: false, theme: 'light' } });
eq('followSystem' in s.settings, false, 'version=1 的存档：followSystem 被迁移删除');

// 已是当前版本：不重复迁移，取值原样
s = await load({ version: CONFIG_VERSION, settings: { theme: 'green', docFont: 'lxgw', lineHeight: 2.2 } });
eq(s.settings.theme, 'green', '当前版本的存档：theme 原样');
eq(s.settings.docFont, 'lxgw', '当前版本的存档：docFont 原样');
eq(s.settings.lineHeight, 2.2, '当前版本的存档：lineHeight 原样');

// 存档版本高于程序（用户降级安装）：不崩，设置照读
s = await load({ version: CONFIG_VERSION + 1, settings: { theme: 'paper', futureField: 'x' } });
eq(s.settings.theme, 'paper', '存档版本更高时按兼容模式加载');
eq(s.settings.futureField, 'x', '未知字段原样保留，不静默丢弃');

// 非法 version（手改坏存档）：按 1 处理
s = await load({ version: 'abc', settings: { followSystem: true, fontSize: 20 } });
eq('followSystem' in s.settings, false, '非法 version 仍走迁移');
eq(s.settings.fontSize, 20, '非法 version 不影响其它设置');

// 空存档
s = await load({});
eq(s.settings.theme, DEFAULT_SETTINGS.theme, '空存档用默认主题');
eq(snapshot().version, CONFIG_VERSION, '空存档写盘 version 正确');

/* ── 1.1 收藏文件夹 ──────────────────────────────────────── */
// 收藏夹的路径同样是外部输入（会被手改、老存档没有该字段），
// 不校验的后果是「收藏夹里出现空项 / 重复项 / 超过上限的列表」。

console.log('\n[收藏文件夹]');
eq(FAV_MAX, 20, '收藏上限为 20');

// 老存档没有 favorites 字段：空收藏夹，不报错
s = await load({ version: CONFIG_VERSION, settings: {} });
eq(s.favorites, [], '老存档无 favorites 字段 → 空收藏夹');
eq(snapshot().favorites, [], 'snapshot 输出 favorites 字段');

// 加载校验：旧版字符串 / {path} / {path, alias} 都认；空值与非法项丢弃；\\ 归一；忽略大小写去重；截断上限；
// 别名去首尾空白、压平换行、截断到上限、与目录原名相同或非字符串时存空串
s = await load({
  version: CONFIG_VERSION,
  favorites: [
    'D:\\notes\\SKILL\\',
    { path: 'D:/notes/skill' },
    '',
    '   ',
    123,
    null,
    { path: 42 },
    { path: 'D:/notes/typo', alias: '  我的技能  ' },
    { path: 'D:/notes/same', alias: 'same' },
    { path: 'D:/notes/long', alias: '长'.repeat(50) },
    { path: 'D:/notes/badalias', alias: 99 },
    'E:/docs/qingmiao/',
    ...Array.from({ length: 20 }, (_, i) => `F:/pad/${i}`),
  ],
});
eq(s.favorites.slice(0, 2), [{ path: 'D:/notes/SKILL', alias: '' }, { path: 'D:/notes/typo', alias: '我的技能' }], '旧字符串与对象收藏项归一成正斜杠并去重，别名去首尾空格');
eq(s.favorites[2], { path: 'D:/notes/same', alias: '' }, '别名与目录原名相同 → 存空（沿用原名）');
eq(s.favorites[3], { path: 'D:/notes/long', alias: '长'.repeat(50) }, '加载旧存档保留超长别名原样，不因新上限静默截短');
eq(aliasWidth('中'.repeat(15)), 30, '15 个中文宽度为 30');
eq(aliasWidth('a'.repeat(30)), 30, '30 个英文宽度为 30');
eq(aliasWidth('中'.repeat(20)), FAV_ALIAS_MAX, '20 个中文宽度等于上限 40');
eq(aliasWidth('中a中'), 5, '中英混合按各自宽度累加');
eq(s.favorites[4], { path: 'D:/notes/badalias', alias: '' }, '非字符串别名忽略');
eq(s.favorites.length, FAV_MAX, `收藏超过上限截断到 ${FAV_MAX}`);
ok(s.favorites.every((it) => it && typeof it.path === 'string' && it.path && !it.path.includes('\\') && typeof it.alias === 'string'), '收藏项全部是 { path, alias } 且路径非空正斜杠');

// 增删与上限
await load({ version: CONFIG_VERSION });
eq(isFavorite('D:/notes/SKILL'), false, '空收藏夹：任意目录都未收藏');
eq(addFavorite('D:\\notes\\SKILL', '  技能库  '), 'ok', '收藏新目录并自定义别名');
ok(isFavorite('d:/notes/skill'), '收藏判据忽略大小写与分隔符');
eq(getFavorite('d:/notes/skill').alias, '技能库', 'getFavorite 忽略大小写取回收藏项与别名');
eq(getFavorite('D:/not/fav'), null, '未收藏目录 getFavorite 返回 null');
eq(addFavorite('D:/notes/SKILL'), 'exists', '重复收藏返回 exists');
eq(addFavorite('D:/notes/other', 'other'), 'ok', '别名等于目录名时也可收藏');
eq(getFavorite('D:/notes/other').alias, '', '别名等于目录原名 → 不存别名');
eq(addFavorite('D:/notes/blank', '   '), 'ok', '别名留空也可收藏');
eq(getFavorite('D:/notes/blank').alias, '', '别名留空 → 不存别名');
eq(snapshot().favorites, [
  { path: 'D:/notes/SKILL', alias: '技能库' },
  { path: 'D:/notes/other', alias: '' },
  { path: 'D:/notes/blank', alias: '' },
], '收藏（含别名）写入 snapshot');
// 重命名别名：沿用 addFavorite 的归一化（清空 / 等于原名 → 存空串）
eq(renameFavorite('d:/NOTES/skill', '  新名字  '), 'ok', '重命名收藏（忽略大小写与首尾空格）');
eq(getFavorite('D:/notes/SKILL').alias, '新名字', '改名后取回新别名');
eq(renameFavorite('D:/notes/SKILL', '新名字'), 'unchanged', '改成相同名字返回 unchanged');
eq(renameFavorite('D:/notes/SKILL', 'SKILL'), 'ok', '改成目录原名也能写入');
eq(getFavorite('D:/notes/SKILL').alias, '', '别名等于原名 → 存空（沿用目录原名）');
eq(renameFavorite('D:/notes/SKILL', ''), 'unchanged', '已为空再清空返回 unchanged');
eq(renameFavorite('D:/not/fav', 'x'), 'notfound', '未收藏目录返回 notfound');
// 新增/改名按显示宽度截断（UI 已软拦截，这里验证 state 层兜底）
eq(addFavorite('D:/notes/wide', '中'.repeat(21)), 'ok', '新增收藏传入超宽别名');
eq(getFavorite('D:/notes/wide').alias, '中'.repeat(FAV_ALIAS_MAX / 2), '新增别名按宽度截断到 20 中文');
eq(renameFavorite('D:/notes/wide', 'a'.repeat(41)), 'ok', '改名传入超长英文别名');
eq(getFavorite('D:/notes/wide').alias, 'a'.repeat(FAV_ALIAS_MAX), '改名别名按宽度截断到 40 英文');

removeFavorite('D:/notes/other'); removeFavorite('D:/notes/blank');
for (let i = 1; i < FAV_MAX; i++) addFavorite(`F:/f/${i}`);
eq(state.favorites.length, FAV_MAX, `收藏数到达上限 ${FAV_MAX}`);
eq(addFavorite('F:/overflow'), 'full', '超过上限返回 full');
eq(removeFavorite('d:/notes/skill'), true, '取消收藏（写法不同也能命中）');
ok(!isFavorite('D:/notes/SKILL'), '取消后不再已收藏');
eq(state.favorites.length, FAV_MAX - 1, '取消后数量减一');
eq(removeFavorite('F:/not-there'), false, '取消不存在的收藏返回 false');
const beforeClear = state.favorites.length;
eq(clearFavorites(), beforeClear, '清空全部收藏返回清掉的条数');
eq(state.favorites, [], '清空后收藏夹为空');
eq(snapshot().favorites, [], '清空全部收藏写入 snapshot');
eq(clearFavorites(), 0, '空收藏夹再清空返回 0');
eq(addFavorite('F:/again'), 'ok', '清空后可重新收藏');

/* ── 2. 异常兜底出口 swallow ─────────────────────────────── */

console.log('\n[异常兜底]');
logs.length = 0;
swallow('refresh', '自动刷新异常：')(new Error('boom'));
await new Promise((r) => setTimeout(r, 30));   // send 是异步 fire-and-forget
const hit = logs.find((l) => l.cmd === 'write_log');
ok(hit, 'swallow 会把异常写进日志（不再是无痕吞掉）');
eq(hit && hit.args.req.level, 'warn', '级别为 warn（不打扰用户，但要留痕）');
ok(hit && hit.args.req.message.includes('自动刷新异常：') && hit.args.req.message.includes('boom'),
  '日志含上下文前缀与原始错误信息');

/* ── 3. 路径判据（dom.js） ───────────────────────────────── */
//
// 标签、左树、最近打开、阅读位置全靠这套判据认「是不是同一份文件」。
// 它一旦判错，表现是「同一个文件开两个标签 / 左树不高亮 / 位置记到别的文档」，
// 都是不报错的静默错，所以规则本身必须有单测。

console.log('\n[路径判据]');

const { toFwdPath, samePath, toDisplayPath } = await import(
  pathToFileURL(path.join(tmpRoot, 'js/dom.js')).href
);
eq(toFwdPath('C:\\notes\\a.md'), 'C:/notes/a.md', '反斜杠统一成正斜杠');
eq(toFwdPath('C:/notes/'), 'C:/notes', '去掉末尾斜杠');
ok(samePath('C:\\notes\\a.md', 'C:/notes/a.md'), '分隔符不同视为同一份文件');
ok(samePath('C:/Notes/A.md', 'c:/notes/a.md'), '大小写不同视为同一份文件');
ok(!samePath('C:/notes/a.md', 'C:/notes/b.md'), '不同文件不相等');
ok(!samePath('C:/notes2/a.md', 'C:/notes/a.md'), '前缀相似但目录不同不相等');
ok(!samePath(null, 'C:/notes/a.md'), '非字符串不参与比较');
eq(toDisplayPath('C:/notes/a.md'), 'C:\\notes\\a.md', '路径框显示还原成 Windows 写法');
eq(toDisplayPath(null), '', '空路径显示为空串');

/* ── 3.1 存档字段校验（加载闸门） ─────────────────────────── */
//
// 存档是「外部输入」：可能被手改、也可能是旧版本写的废值。任何一项没校验，
// 表现都不是报错，而是「设置面板按钮全不亮」「正文宽度 0」「顶栏有路径、正文空白」。
// 这类静默异常最难从用户口述里复现，所以逐项钉住。

console.log('\n[存档字段校验]');

s = await load({ version: CONFIG_VERSION, settings: { theme: 'neon' } });
eq(s.settings.theme, DEFAULT_SETTINGS.theme, '未知主题回退默认');
s = await load({ version: CONFIG_VERSION, settings: { fontSize: 15 } });
eq(s.settings.fontSize, DEFAULT_SETTINGS.fontSize, '非档位字号回退默认');
s = await load({ version: CONFIG_VERSION, settings: { fontSize: 20 } });
eq(s.settings.fontSize, 20, '合法字号原样保留');
s = await load({ version: CONFIG_VERSION, settings: { treeWidth: 10 } });
eq(s.settings.treeWidth, 200, '左树宽度下限夹到 200');
s = await load({ version: CONFIG_VERSION, settings: { treeWidth: 9999 } });
eq(s.settings.treeWidth, 420, '左树宽度上限夹到 420');
s = await load({ version: CONFIG_VERSION, settings: { treeWidth: 'abc' } });
eq(s.settings.treeWidth, DEFAULT_SETTINGS.treeWidth, '宽度非数字回退默认');
s = await load({ version: CONFIG_VERSION, settings: { net: 'always' } });
eq(s.settings.net, DEFAULT_SETTINGS.net, '未知网络策略回退 block');
s = await load({ version: CONFIG_VERSION, settings: { treeCollapsed: 'yes' } });
eq(s.settings.treeCollapsed, DEFAULT_SETTINGS.treeCollapsed, '非布尔的折叠标记回退默认（true）');

// 标签数量超上限：只留前 20 个，否则打开一个 40 标签的存档就再也关不回合规状态
const manyTabs = Array.from({ length: 40 }, (_, i) => ({ path: `C:/n/${i}.md`, title: `${i}.md` }));
s = await load({ version: CONFIG_VERSION, session: { root: 'C:/n', tabs: manyTabs, active: 'C:/n/39.md' } });
eq(s.session.tabs.length, 20, '标签数截断到上限 20');
eq(s.session.active, s.session.tabs[0].path, 'active 不在裁剪后的标签里时落到第一个');

// 同一文件两种写法：去重，否则两个标签抢同一份文件
s = await load({
  version: CONFIG_VERSION,
  session: {
    root: 'C:/n',
    tabs: [{ path: 'C:/n/a.md' }, { path: 'C:\\n\\A.md' }],
    active: 'C:/n/a.md',
  },
});
eq(s.session.tabs.length, 1, '同一路径不同写法在加载时去重');

// 视图状态（缩放 / 阅读位置 / 缩略图栏展开状态）随标签落盘：重启后交回查看器恢复。
// 读入逐项校验：坏值宁可丢弃按默认打开，也不能带坏数据进查看器让标签打不开。
console.log('\n[视图状态的存取与校验]');
const PDFP = 'C:/n/Sample.pdf';
const IMGP = 'C:/n/pics/logo.png';
const IMG_VIEW = { path: IMGP, scale: 1.5, tx: 12, ty: -8, mode: 'free', auto: false, natW: 800, natH: 600 };
s = await load({
  version: CONFIG_VERSION,
  session: {
    root: 'C:/n',
    tabs: [
      { path: PDFP, title: 'Sample.pdf', pdfThumbsOpen: true,
        pdfView: { fit: false, scale: 1.25, pos: { idx: 3, ratio: 0.4 } } },
      { path: IMGP, title: 'logo.png', imgView: IMG_VIEW },
    ],
    active: PDFP,
  },
});
let vsnap = snapshot();
eq(vsnap.session.tabs[0].pdfView, { fit: false, scale: 1.25, pos: { idx: 3, ratio: 0.4 } }, 'PDF 视图状态写入快照（往返一致）');
eq(vsnap.session.tabs[0].pdfThumbsOpen, true, '缩略图栏展开状态写入快照');
eq(vsnap.session.tabs[1].imgView, IMG_VIEW, '图片视图状态写入快照（往返一致）');

// 没设过视图状态 / 缩略图栏收起的标签：不写多余字段（存档不膨胀，老版本程序也能照读）
s = await load({ version: CONFIG_VERSION, session: { root: 'C:/n', tabs: [{ path: 'C:/n/a.md' }], active: 'C:/n/a.md' } });
vsnap = snapshot();
eq(Object.keys(vsnap.session.tabs[0]), ['path', 'title', 'root'], '未设过：快照里只有基础字段');
eq(s.session.tabs[0].pdfView, null, '老存档没字段：PDF 视图为空（按默认打开）');
eq(s.session.tabs[0].imgView, null, '老存档没字段：图片视图为空');
eq(s.session.tabs[0].pdfThumbsOpen, false, '老存档没字段：缩略图栏默认收起');

// 越界夹紧 / 坏值丢弃
s = await load({ version: CONFIG_VERSION, session: { root: 'C:/n', tabs: [
  { path: PDFP, pdfView: { fit: false, scale: 99, pos: { idx: 2, ratio: 9 } } },
] } });
eq(s.session.tabs[0].pdfView, { fit: false, scale: 4, pos: { idx: 2, ratio: 1 } }, 'PDF 视图越界：比例夹到 400% / 位置比例夹到 1');
s = await load({ version: CONFIG_VERSION, session: { root: 'C:/n', tabs: [
  { path: PDFP, pdfView: { fit: true, scale: 'abc' } },
  { path: 'C:/n/b.pdf', pdfView: 'broken' },
  { path: 'C:/n/c.pdf', pdfView: { fit: true, scale: 1, pos: { idx: -1, ratio: 0.5 } } },
] } });
eq(s.session.tabs[0].pdfView, null, 'PDF 视图非法比例：整个丢弃');
eq(s.session.tabs[1].pdfView, null, 'PDF 视图不是对象：丢弃');
eq(s.session.tabs[2].pdfView, { fit: true, scale: 1, pos: null }, '位置索引为负：只丢 pos，缩放保留');
s = await load({ version: CONFIG_VERSION, session: { root: 'C:/n', tabs: [
  { path: IMGP, imgView: { path: 'C:/n/other.png', scale: 2, mode: 'free', natW: 10, natH: 10 } },
  { path: 'C:/n/pics/b.png', imgView: { path: 'C:/n/pics/b.png', scale: 2, mode: 'weird' } },
  { path: 'C:/n/pics/c.png', imgView: { path: 'C:/n/pics/c.png', scale: 2, mode: 'free', natW: 'x' } },
] } });
eq(s.session.tabs[0].imgView, null, '图片视图路径与标签不一致：丢弃（不把别的图的缩放带过来）');
eq(s.session.tabs[1].imgView, null, '图片视图未知模式：丢弃');
eq(s.session.tabs[2].imgView, { path: 'C:/n/pics/c.png', scale: 2, tx: 0, ty: 0, mode: 'free', auto: false, natW: 0, natH: 0 }, '图片视图坏尺寸记 0，其余字段保留');

// 脑图视图：只存当前 sheet + 缩放 + 是否适应窗口 + 布局（折叠状态不落盘）；读入逐项校验
const MINDP = 'C:/n/CSS知识图谱-向右逻辑图.xmind';
s = await load({ version: CONFIG_VERSION, session: { root: 'C:/n', tabs: [
  { path: MINDP, title: 'CSS知识图谱-向右逻辑图.xmind', mindView: { sheet: 'sheet-1', scale: 1.25, fit: false } },
] } });
eq(s.session.tabs[0].mindView, { sheet: 'sheet-1', scale: 1.25, fit: false, layout: 'right' }, '脑图视图状态写入快照（旧状态缺布局补 right）');
eq(snapshot().session.tabs[0].mindView, { sheet: 'sheet-1', scale: 1.25, fit: false, layout: 'right' }, '脑图视图状态随标签落盘');
s = await load({ version: CONFIG_VERSION, session: { root: 'C:/n', tabs: [{ path: MINDP }] } });
eq(s.session.tabs[0].mindView, null, '老存档没字段：脑图视图为空（按默认适应窗口打开）');
s = await load({ version: CONFIG_VERSION, session: { root: 'C:/n', tabs: [
  { path: MINDP, mindView: { sheet: 's1', scale: 99, fit: true, collapsed: ['n1', 'n2'], layout: 'weird' } },
  { path: 'C:/n/b.xmind', mindView: { sheet: 's1', scale: 'abc' } },
  { path: 'C:/n/c.xmind', mindView: 'broken' },
  { path: 'C:/n/d.xmind', mindView: { sheet: 123, scale: 0.5 } },
  { path: 'C:/n/e.xmind', mindView: { sheet: 's2', scale: 1.5, fit: false, layout: 'balanced' } },
] } });
eq(s.session.tabs[0].mindView, { sheet: 's1', scale: 4, fit: true, layout: 'right' }, '脑图视图越界夹到 400%、非法布局回落 right，折叠字段不落盘');
eq(s.session.tabs[1].mindView, null, '脑图视图非法比例：整条丢弃');
eq(s.session.tabs[2].mindView, null, '脑图视图不是对象：丢弃');
eq(s.session.tabs[3].mindView, { sheet: '', scale: 0.5, fit: false, layout: 'right' }, '脑图 sheet 非字符串归空串，其余保留');
eq(s.session.tabs[4].mindView, { sheet: 's2', scale: 1.5, fit: false, layout: 'balanced' }, '脑图布局 balanced 随标签落盘并保留');

// 主题 id 白名单必须与 theme.js 的 THEMES 对齐——两边各写一份，漂移了就是「选了主题没反应」
const themeSrc = fs.readFileSync(path.join(ROOT, 'ui/js/theme.js'), 'utf8');
const themeIds = [...themeSrc.matchAll(/id:\s*'([a-z]+)'/g)].map((m) => m[1]);
const { THEME_IDS } = await import(pathToFileURL(path.join(tmpRoot, 'js/state.js')).href);
eq(themeIds, THEME_IDS, 'THEME_IDS 与 theme.js 的 THEMES 完全一致');

/* ── 4. 字体注册一致性 ───────────────────────────────────── */
//
// 内置字体在 CSS 里的注册名必须与 fonts.js 的 stack 对得上，否则 @font-face 不被命中，
// 正文静默回退系统字体——字体文件在、代码没错、就是显示不对，最难查的一类。
// 同时守住「不得用上游保留字体名注册」（OFL 第 3 条：子集版属修改版）。

console.log('\n[字体注册]');

const { DOC_FONTS } = await import(pathToFileURL(path.join(tmpRoot, 'js/fonts.js')).href);
const cssText = fs.readFileSync(path.join(ROOT, 'ui/styles.css'), 'utf8');
const faces = (cssText.match(/@font-face\s*\{[^}]*\}/g) || []).map((block) => ({
  family: (block.match(/font-family\s*:\s*([^;}]+)/) || [, ''])[1].trim().replace(/^["']|["']$/g, ''),
  files: [...block.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)].map((m) => m[1]),
}));
const byFamily = new Map(faces.map((f) => [f.family, f]));

const bundled = DOC_FONTS.filter((f) => f.group === 'bundled');
eq(bundled.length, 2, '内置字体共 2 款');

for (const f of bundled) {
  const primary = f.stack.split(',')[0].trim().replace(/^["']|["']$/g, '');
  const face = byFamily.get(primary);
  ok(face, `${f.id}：stack 主名「${primary}」在 styles.css 有对应的 @font-face`);
  if (!face) continue;
  const file = face.files.find((x) => x.endsWith('.woff2'));
  ok(file && fs.existsSync(path.join(ROOT, 'ui', file)), `${f.id}：@font-face 引用的 woff2 实际存在（${file}）`);
}

const reserved = ['LXGW WenKai', '霞鹜文楷', '霞鶩文楷', 'Source Han Serif', '思源宋体'];
const occupied = faces.filter((f) => reserved.some((r) => f.family.toLowerCase().includes(r.toLowerCase())));
eq(occupied.map((f) => f.family), [], '@font-face 没有占用上游保留字体名');

// 老存档里的 docFont 是 lxgw / source，id 不能随改名一起动
eq(DOC_FONTS.filter((f) => ['lxgw', 'source'].includes(f.id)).length, 2, '改名后字体 id 保持 lxgw / source（老配置不失效）');

/* ── 3.2 渲染前文本处理（mdprep） ────────────────────────── */
//
// 这些规则全是正则边界，且跑在 vendor 依赖加载之前——放进 render.js 就没法在 Node 里
// 断言了。价格被当成公式、标题里的 {#id} 原样显示，都是「看起来只是排版不对」
// 但用户会当成 bug 报上来的问题，所以逐条钉住。

console.log('\n[渲染前文本]');

const {
  repairLinkDestinations, extractMath, splitHeadingId, slugify,
} = await import(pathToFileURL(path.join(tmpRoot, 'js/mdprep.js')).href);

// 货币写法不能被当成行内公式（D 组：$9.99 到 $19.99 曾被 KaTeX 吃掉半句话）
let r = extractMath('这本书价格 $9.99 到 $19.99 元，另一本 $5 起。');
eq(r.store.length, 0, '价格区间 $9.99 到 $19.99 不当作公式');
eq(r.md, '这本书价格 $9.99 到 $19.99 元，另一本 $5 起。', '不匹配时正文逐字不变');
eq(extractMath('原价 $1,299，现价 $999').store.length, 0, '千分位价格不当作公式');

// 真正的行内公式仍然要认
r = extractMath('质能方程 $E = mc^2$ 很有名');
eq(r.store, [{ tex: 'E = mc^2', display: false }], '行内公式被抽出（含空格）');
ok(r.md.includes('\uE000MATH0\uE001'), '正文里留下占位符');

r = extractMath('$a+b$ 与 $c$');
eq(r.store.length, 2, '同一行两个公式都能抽出');

// 纯数字公式（$100$）按货币处理，宁可不渲染也不误吃正文
eq(extractMath('标价 $100$ 元').store.length, 0, '纯数字不当作公式');

// 转义、行内代码、围栏代码里的 $ 都不算
eq(extractMath('这是 \\$x$ 转义').store.length, 0, '转义美元符号不当作公式');
eq(extractMath('行内代码 `$x$` 不渲染').store.length, 0, '行内代码里的 $ 不当作公式');
eq(extractMath('```\n$x$\n```').store.length, 0, '围栏代码块里的 $ 不当作公式');

// 块级公式保留空格与换行
r = extractMath('前\n$$\n\\frac{1}{2}\n$$\n后');
eq(r.store.length, 1, '块级公式抽出 1 个');
eq(r.store[0].display, true, '块级公式标记为 display');
ok(r.store[0].tex.includes('\\frac{1}{2}'), '块级公式内容完整');

// 标题手写 id：能识别、能从显示文本里去掉、能生成
eq(splitHeadingId('概述 {#intro}'), { text: '概述', id: 'intro' }, '标题 {#id} 被拆出');
eq(splitHeadingId('没有手写 id'), { text: '没有手写 id', id: '' }, '普通标题不误判');
eq(slugify('Hello World'), 'hello-world', '英文标题生成纯 id（不带序号，标准锚点才能对上）');
eq(slugify('中文 标题'), '中文-标题', '中文标题保留汉字且不带序号');
eq(slugify('!!!'), 'section', '全是符号时回退 section');

// 链接目标里的空格：必须补成尖括号目标，否则图片整张消失
eq(
  repairLinkDestinations('![图](./图片 1.png)'),
  '![图](<./图片 1.png>)',
  '含空格的图片目标被包成尖括号'
);
eq(
  repairLinkDestinations('![图](./a.png "标题")'),
  '![图](./a.png "标题")',
  '带 title 的目标不动（避免改坏）'
);
eq(
  repairLinkDestinations('```\n![图](./图片 1.png)\n```'),
  '```\n![图](./图片 1.png)\n```',
  '围栏代码块里的链接不修'
);

/* ── 4. HTML 分块（大文档渲染的地基） ───────────────────── */

console.log('\n[HTML 分块]');

const { splitTopLevel } = await import(pathToFileURL(path.join(tmpRoot, 'js/htmlsplit.js')).href);

// 小块整体返回：不引入额外的插入次数
eq(splitTopLevel('<p>hello</p>', 400), ['<p>hello</p>'], '小于阈值时不分块');

// 顶层元素边界切分：拼回去必须与原文逐字一致（否则就是切坏了）
const many = Array.from({ length: 40 }, (_, i) => `<p>段落 ${i} 内容内容内容</p>`).join('');
const cs = splitTopLevel(many, 200);
ok(cs.length > 1, `超过阈值会分块（${cs.length} 块）`);
eq(cs.join(''), many, '分块拼回与原文逐字一致');
ok(cs.every((c) => c.length > 0), '不产生空块');
ok(cs.every((c) => c.startsWith('<p>') && c.endsWith('</p>')), '每块都是完整的顶层元素');

// 不能切在 <pre> 内部的换行/尖括号上
const pre = `<pre><code class="language-js">${'const a = 1;\n'.repeat(60)}</code></pre>`.repeat(6);
const preChunks = splitTopLevel(pre, 300);
eq(preChunks.join(''), pre, '含 <pre> 的文档分块后仍逐字一致');
ok(preChunks.every((c) => (c.match(/<pre>/g) || []).length === (c.match(/<\/pre>/g) || []).length), '没有把 <pre> 切开');

// 表格不能被切成半张（半个 table 会让渲染结果错乱）
const table = ('<table><thead><tr><th>列</th></tr></thead><tbody>' + '<tr><td>值</td></tr>'.repeat(30) + '</tbody></table>').repeat(4);
const tc = splitTopLevel(table, 300);
eq(tc.join(''), table, '含表格的文档分块后仍逐字一致');
ok(tc.every((c) => (c.match(/<table>/g) || []).length === (c.match(/<\/table>/g) || []).length), '没有把表格切开');

// 属性值里的 '>' 不是标签结束
const attr = '<p><img alt="a>b" src="x.png"></p>'.repeat(30);
const ac = splitTopLevel(attr, 200);
eq(ac.join(''), attr, '属性里含 > 时仍能正确切分');

// 注释 / doctype 不参与深度计算
const withComment = ('<!-- 一段注释 --><p>正文</p>').repeat(30) + '<!DOCTYPE html>';
const cc = splitTopLevel(withComment, 200);
eq(cc.join(''), withComment, '含注释与 doctype 时仍逐字一致');

// void 元素不制造深度
const voids = ('<hr><p>a<br>b</p>').repeat(30);
eq(splitTopLevel(voids, 200).join(''), voids, 'void 元素（hr/br）不影响切分');

// 严重不平衡的 HTML：宁可整段不切，也不能切出半个元素
const broken = '<div><p>没有闭合';
eq(splitTopLevel(broken, 4), [broken], '无法回到顶层时整段返回，不做危险切分');

/* ── 5. 阅读位置存储（上限、淘汰、写失败提示） ───────────── */

console.log('\n[阅读位置]');

eq(POSITION_MAX, 2000, '阅读位置上限为 2000 条');

// 正常写入与读回
kv = {};
eq(writePositions({ 'C:/docs/a.md': 0.25, 'C:/docs/b.md': { chunk: 1, elem: 0, inner: 0.5, vp: 40 } }), true,
  '正常写入返回 true');
eq(readPositions(), {
  'C:/docs/a.md': 0.25,
  'C:/docs/b.md': { chunk: 1, elem: 0, inner: 0.5, vp: 40 },
}, '按原样读回（数字比例与块锚点对象）');

// 恰好上限：一条不淘汰
kv = {};
const exact = {};
for (let i = 0; i < POSITION_MAX; i++) exact['C:/docs/e' + i + '.md'] = i / POSITION_MAX;
writePositions(exact);
let stored = readPositions();
eq(Object.keys(stored).length, POSITION_MAX, '恰好 2000 条时不淘汰');
ok(stored['C:/docs/e0.md'] !== undefined && stored['C:/docs/e1999.md'] !== undefined, '最早与最新的记录都在');

// 超过上限：保留最新 2000 条，淘汰最早写入的 5 条
kv = {};
const over = {};
for (let i = 0; i < POSITION_MAX + 5; i++) over['C:/docs/g' + i + '.md'] = i / (POSITION_MAX + 5);
writePositions(over);
stored = readPositions();
eq(Object.keys(stored).length, POSITION_MAX, '超过上限时裁剪到 2000 条');
eq(Object.keys(stored).slice(0, 2), ['C:/docs/g5.md', 'C:/docs/g6.md'], '最早写入的 5 条被淘汰（新序列从 g5 开始）');
ok(!('C:/docs/g4.md' in stored), 'g4 及更早的记录已不在存储中');
ok(stored['C:/docs/g2004.md'] !== undefined, '最后写入的记录仍在');

// 写失败（配额满）：返回 false + 警告提示；连续失败不重复弹，成功一次后重新武装
{
  let notifyCount = 0;
  const toastEl = {
    _text: '', className: '', hidden: true,
    classList: { add() {}, remove() {} },
    get textContent() { return this._text; },
    set textContent(v) { this._text = v; notifyCount += 1; },
  };
  globalThis.document = { querySelector: (sel) => (sel === '#toast' ? toastEl : null) };
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = () => 0;
  globalThis.clearTimeout = () => {};
  const realSetItem = globalThis.localStorage.setItem;
  globalThis.localStorage.setItem = () => { throw new Error('QuotaExceededError'); };

  eq(writePositions({ 'C:/docs/x.md': 0.1 }), false, '配额写满时写入返回 false');
  eq(notifyCount, 1, '写入失败弹一次警告提示');
  ok(toastEl.textContent.includes('阅读位置保存失败') && toastEl.className.includes('warn'),
    '提示文案与样式明确指出保存失败');
  writePositions({ 'C:/docs/y.md': 0.2 });
  eq(notifyCount, 1, '连续写入失败不重复弹提示（避免滚动时刷屏）');

  globalThis.localStorage.setItem = realSetItem;
  eq(writePositions({ 'C:/docs/z.md': 0.3 }), true, '恢复可写后写入成功');
  globalThis.localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
  writePositions({ 'C:/docs/w.md': 0.4 });
  eq(notifyCount, 2, '成功一次后再失败会重新提示');

  globalThis.localStorage.setItem = realSetItem;
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
  delete globalThis.document;
}

/* ── 收尾 ───────────────────────────────────────────────── */

fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
