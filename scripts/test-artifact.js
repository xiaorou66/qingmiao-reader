// 产物断言的分支测试（npm run test:artifact）。
// 纯函数不需要打包一次就能验，这是把它从 dist.js 里拆出来的全部理由。

const {
  checkArtifacts, fontFaceFamilies,
  MIN_SIZE_MB, NOTICES_FILE,
  POSTINSTALL_HOOK_MARK, PREUNINSTALL_HOOK_MARK,
  UNINSTALL_FORCE_DELETE_MARK, UNINSTALL_GUARD_CLEAR_MARK, UNINSTALL_GUARD_UPDATE_MARK,
  CATEGORY_PROGIDS, FILETYPE_ICONS,
  FALLBACK_ICON_MARK, FALLBACK_ICON_CLEAN_MARK,
  AUTOFILE_ICON_MACRO_MARK, AUTOFILE_CLEAN_MACRO_MARK,
  AUTOFILE_ICON_BODY_MARK, AUTOFILE_CLEAN_LEGACY_MARK,
  AUTOFILE_ICON_CALL_MARKS, AUTOFILE_CLEAN_CALL_MARKS, AUTOFILE_EXTS,
  filetypeIconPath, filetypeIconResource,
  catDefaultIconMark, catCommandMark, catOpenWithMark, catOpenWithCleanMark, catKeyCleanMark,
  INSTALLER_DISPLAY_NAME, PRODUCT_IDENTITY_NAME, NAME_LANG_MARK, NAME_DA_LANG_MARK,
  DISPLAY_NAME_DEFINE_MARK, PUBLISHER_DEFINE_MARK, PUBLISHER_OVERRIDE_MARK, DISPLAY_NAME_OVERRIDE_MARK,
  PREFINISHPAGE_HOOK_MARK, FINISH_DESKTOP_FN_MARK,
  MIGRATE_SHORTCUT_MACRO_MARK, MIGRATE_DESKTOP_MARK, MIGRATE_STARTMENU_MARK,
  SHORTCUT_TARGET_MACRO_MARK, SHORTCUT_TARGET_USE_MARK,
  DELETE_SHORTCUT_MACRO_MARK, DELETE_DESKTOP_MARK, DELETE_STARTMENU_MARK,
  FRIENDLY_APP_NAME_MARK, FRIENDLY_APP_NAME_CLEAN_MARK,
  UI_ALLOWED,
} = require('./artifact-check');

const path = require('path');

let pass = 0;
let fail = 0;

function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a === b) { pass++; console.log(`  ok   ${label}`); }
  else { fail++; console.log(`  FAIL ${label}\n         期望 ${b}\n         实际 ${a}`); }
}

/** 声明文件的样本内容：包含判定层要求的六项要点。 */
const NOTICES_OK = [
  'SIL OPEN FONT LICENSE Version 1.1',
  "Copyright 2021-2026 LXGW (…), with Reserved Font Name '霞鹜'",
  '1. 瞄楷（字体名 MiaoReader WenKai）',
  '2. 瞄宋（字体名 MiaoReader Serif SC）',
  'Apache License',
  'ECLIPSE PUBLIC LICENSE - v 2.0',
].join('\n');

/**
 * 安装钩子样本。宏体在 installer-hooks.nsh，不在 installer.nsi——
 * 这正是本次修复的核心：断言必须分别读两个文件，不能只扫 nsi。
 */
const CAT_LINES = CATEGORY_PROGIDS.map((c) => [
  catDefaultIconMark(c),
  catCommandMark(c),
  ...c.exts.map((e) => catOpenWithMark(c, e)),
].join('\n')).join('\n');
const CAT_CLEAN_LINES = CATEGORY_PROGIDS.map((c) => [
  catKeyCleanMark(c),
  ...c.exts.map((e) => catOpenWithCleanMark(c, e)),
].join('\n')).join('\n');

const HOOK_OK = '!include "installer-hooks.nsh"\n'
  + `${DISPLAY_NAME_DEFINE_MARK}\n${PUBLISHER_DEFINE_MARK}\n`
  + `${SHORTCUT_TARGET_MACRO_MARK}SHORTCUT OUTVAR\n!macroend\n`
  + `${MIGRATE_SHORTCUT_MACRO_MARK}DIR\n  ${SHORTCUT_TARGET_USE_MARK}\n!macroend\n`
  + `${DELETE_SHORTCUT_MACRO_MARK}DIR\n!macroend\n`
  + `!macro ${PREFINISHPAGE_HOOK_MARK.slice(7)}\n  ${FINISH_DESKTOP_FN_MARK}\n!macroend\n`
  + AUTOFILE_ICON_MACRO_MARK + 'EXT ICON\n  WriteRegStr HKCU "Software\\Classes\\${EXT}_auto_file\\DefaultIcon" "" "' + AUTOFILE_ICON_BODY_MARK + '"\n  ClearErrors\n!macroend\n'
  + AUTOFILE_CLEAN_MACRO_MARK + 'EXT ICON\n  ReadRegStr $R5 HKCU "Software\\Classes\\${EXT}_auto_file\\DefaultIcon" ""\n  ' + AUTOFILE_CLEAN_LEGACY_MARK + '\n  ${EndIf}\n  ClearErrors\n!macroend\n'
  + `!macro ${POSTINSTALL_HOOK_MARK.slice(7)}\n`
  + `  ${CAT_LINES}\n`
  + `  ${FALLBACK_ICON_MARK}\n`
  + `  ${FRIENDLY_APP_NAME_MARK}\n`
  + `  ${DISPLAY_NAME_OVERRIDE_MARK}\n  ${PUBLISHER_OVERRIDE_MARK}\n`
  + `  ${MIGRATE_STARTMENU_MARK}\n  ${MIGRATE_DESKTOP_MARK}\n`
  + AUTOFILE_ICON_CALL_MARKS.map((m) => '  ' + m).join('')
  + '!macroend\n'
  + `!macro ${PREUNINSTALL_HOOK_MARK.slice(7)}\n`
  + `  ${UNINSTALL_GUARD_UPDATE_MARK}\n`
  + `  ${UNINSTALL_GUARD_CLEAR_MARK}\n`
  + `  ${CAT_CLEAN_LINES}\n`
  + `  ${FALLBACK_ICON_CLEAN_MARK}\n`
  + `  ${FRIENDLY_APP_NAME_CLEAN_MARK}\n`
  + `  ${DELETE_STARTMENU_MARK}\n  ${DELETE_DESKTOP_MARK}\n`
  + AUTOFILE_CLEAN_CALL_MARKS.map((m) => '  ' + m).join('')
  + '!macroend';

/** 自定义语言文件样本：覆盖 NSIS 内置显示名，productName 保持英文身份锚不变。 */
const LANG_OK = `${NAME_LANG_MARK}\n${NAME_DA_LANG_MARK}\n`
  + `LangString MUI_TEXT_WELCOME_INFO_TEXT \${LANG_SIMPCHINESE} "此程序将引导你完成 $(^NameDA) 的安装。"`;

/** 安装脚本样本：只有 !include 引用与两条 File 指令，不含宏体。 */
const NSI_OK = '!include "C:\\some\\path\\installer-hooks.nsh"\n'
  + 'Section Install\n'
  + `  File /a "/oname=${NOTICES_FILE}" "..\\THIRD-PARTY-NOTICES.txt"\n`
  + FILETYPE_ICONS.map((n) => `  File /a "/oname=icons\\filetype\\${n}.ico" "..\\icons\\filetype\\${n}.ico"\n`).join('')
  + 'SectionEnd';

/** 一份全绿的基准输入，各用例只改需要坏掉的那一项。 */
function base(over) {
  return {
    version: '0.1.6',
    files: ['QingMiaoReader_0.1.6_x64-setup.exe'],
    sizeMB: 8.29,
    fileVersion: '0.1.6',
    nsiText: NSI_OK,
    hookText: HOOK_OK,
    langText: LANG_OK,
    noticesText: NOTICES_OK,
    resources: [NOTICES_FILE, ...FILETYPE_ICONS.map(filetypeIconResource)],
    productName: PRODUCT_IDENTITY_NAME,
    filetypeIcons: FILETYPE_ICONS.map((n) => `${n}.ico`),
    cssText: '@font-face {\n  font-family: "MiaoReader WenKai";\n'
      + '  src: local("LXGW WenKai"), url("fonts/miaoreader-wenkai.woff2") format("woff2");\n}',
    acceleratorKeys: [false, false],
    uiEntries: [...UI_ALLOWED],
    ...over,
  };
}

console.log('\n[产物断言]');

let r = checkArtifacts(base());
eq(r.errors, [], '全部正常：无错误');
eq(r.warnings, [], '全部正常：无告警');
eq(r.notes.length, 18, '全部正常：十八项检查都留下了通过记录');

r = checkArtifacts(base({ files: ['QingMiaoReader_0.1.6_x64.nsis.zip'] }));
eq(r.errors.length, 1, '缺少 exe 安装包 → 1 条错误');
eq(/没有 \.exe/.test(r.errors[0]), true, '错误信息指明缺少 exe');

r = checkArtifacts(base({ sizeMB: MIN_SIZE_MB - 1.2 }));
eq(r.errors.length, 1, '体积低于下限 → 1 条错误');
eq(/低于 5MB 下限/.test(r.errors[0]), true, '错误信息写出实际体积与下限');

r = checkArtifacts(base({ sizeMB: null }));
eq(r.errors, [], '体积取不到 → 不报错');
eq(r.warnings.length, 1, '体积取不到 → 1 条告警');

r = checkArtifacts(base({ fileVersion: '0.1.5' }));
eq(r.errors.length, 1, '版本资源不一致 → 1 条错误');
eq(/0\.1\.5.*0\.1\.6/.test(r.errors[0]), true, '错误信息同时写出包内版本与 package.json 版本');

r = checkArtifacts(base({ fileVersion: '0.1.6.0' }));
eq(r.errors, [], '四段式版本 0.1.6.0 视为一致（前缀匹配）');

r = checkArtifacts(base({ version: '1.0.0-dev', files: ['QingmiaoReader_1.0.0-dev_x64-setup.exe'], fileVersion: '1.0.0.0' }));
eq(r.errors, [], '开发包 1.0.0-dev 与 PE 数字版本 1.0.0.0 视为一致');

r = checkArtifacts(base({ version: '1.0.0-dev', files: ['QingmiaoReader_1.0.0-dev_x64-setup.exe'], fileVersion: '1.0.1.0' }));
eq(r.errors.length, 1, '开发包 1.0.0-dev 的 PE 版本数字段不符 → 1 条错误');

r = checkArtifacts(base({ fileVersion: null }));
eq(r.errors, [], '版本资源读不到 → 不报错');
eq(r.warnings.length, 1, '版本资源读不到 → 1 条告警');

// —— 钩子与关联相关分支 ——

// nsi 里没有 !include：钩子宏体再完整也不会被执行
r = checkArtifacts(base({
  nsiText: 'Section Install\nSectionEnd',
}));
eq(r.errors.length, 3, 'nsi 极简串：未引入钩子 + 许可 File 全缺 + 图标未随包 → 3 条错误');
eq(/未 !include/.test(r.errors[0]), true, '错误信息指明 nsi 未引入钩子');

// POSTINSTALL 宏缺失：DefaultIcon 覆盖无从执行，但 File 已随包 → 1 条错误
r = checkArtifacts(base({
  hookText: HOOK_OK.replace(`!macro ${POSTINSTALL_HOOK_MARK.slice(7)}`, '!macro SOMETHING_ELSE'),
}));
eq(r.errors.length, 1, 'POSTINSTALL 宏未定义 → 1 条错误');
eq(/NSIS_HOOK_POSTINSTALL/.test(r.errors[0]), true, '错误信息指明缺哪个宏');

// 卸载勾选：应用数据是否删除只由确认页勾选决定——钩子不得在勾选框之外强制置 1
r = checkArtifacts(base({
  hookText: HOOK_OK.replace(
    `  ${UNINSTALL_GUARD_UPDATE_MARK}\n`,
    `  ${UNINSTALL_FORCE_DELETE_MARK}\n  ${UNINSTALL_GUARD_UPDATE_MARK}\n`
  ),
}));
eq(r.errors.length, 1, '卸载钩子在勾选框之外强制置 1 → 1 条错误');
eq(/不勾选/.test(r.errors[0]) && /也会被删/.test(r.errors[0]), true, '错误信息说明用户不勾选也会被删');

// /UPDATE 路径的保护（置 0）缺失 → 更新时可能误删数据
r = checkArtifacts(base({
  hookText: HOOK_OK.split(UNINSTALL_GUARD_CLEAR_MARK).join('SOMETHING_ELSE'),
}));
eq(r.errors.length, 1, '卸载钩子缺少 /UPDATE 保留分支（置 0）→ 1 条错误');
eq(/\/UPDATE/.test(r.errors[0]) && /保留/.test(r.errors[0]), true, '错误信息指明 /UPDATE 保留保护缺失');

r = checkArtifacts(base({
  hookText: HOOK_OK.split(UNINSTALL_GUARD_UPDATE_MARK).join('SOMETHING_ELSE'),
}));
eq(r.errors.length, 1, '卸载钩子缺少 /UPDATE 判断 → 1 条错误');

// 回归：置 0 写在 /UPDATE 判断之前（无条件清零）→ 吞掉用户勾选，勾了也不删
r = checkArtifacts(base({
  hookText: HOOK_OK.replace(
    `  ${UNINSTALL_GUARD_UPDATE_MARK}\n`,
    `  ${UNINSTALL_GUARD_CLEAR_MARK}\n  ${UNINSTALL_GUARD_UPDATE_MARK}\n`
  ),
}));
eq(r.errors.length, 1, '置 0 写在 /UPDATE 判断之前 → 1 条错误');
eq(/吞掉/.test(r.errors[0]) && /勾选/.test(r.errors[0]), true, '错误信息说明用户勾选会被吞掉');

// —— 文件类型图标：设为默认打开方式后按类别显示，绝不回退成 exe 的眼睛图标 ——

// 兜底图标缺失 → 未列入类别的新类型回落到 exe 的眼睛图标
r = checkArtifacts(base({ hookText: HOOK_OK.replace(FALLBACK_ICON_MARK, 'SOMETHING_ELSE') }));
eq(r.errors.length, 1, '缺 Applications 兜底图标 → 1 条错误');
r = checkArtifacts(base({ hookText: HOOK_OK.replace(FALLBACK_ICON_CLEAN_MARK, 'SOMETHING_ELSE') }));
eq(r.errors.length, 1, '卸载未清理兜底图标 → 1 条错误');

// auto_file 兜底：宏缺失、只扫一个 hive 都要拦下——否则用户直接选 exe 的类型回落成眼睛
r = checkArtifacts(base({ hookText: HOOK_OK.replace(AUTOFILE_ICON_MACRO_MARK, '!macro SOMETHING_ELSE') }));
eq(r.errors.length, 1, '缺 auto_file 兜底宏 → 1 条错误');
r = checkArtifacts(base({ hookText: HOOK_OK.replace(AUTOFILE_CLEAN_MACRO_MARK, '!macro SOMETHING_ELSE') }));
eq(r.errors.length, 1, '缺 auto_file 兜底清理宏 → 1 条错误');
r = checkArtifacts(base({ hookText: HOOK_OK.replace(AUTOFILE_ICON_BODY_MARK, 'SOMETHING_ELSE') }));
eq(r.errors.length, 1, 'auto_file 未按类别写图标 → 1 条错误');
r = checkArtifacts(base({ hookText: HOOK_OK.replace(AUTOFILE_CLEAN_LEGACY_MARK, 'SOMETHING_ELSE') }));
eq(r.errors.length, 1, '卸载未清旧版 fallback 图标 → 1 条错误');
for (const m of [...AUTOFILE_ICON_CALL_MARKS, ...AUTOFILE_CLEAN_CALL_MARKS]) {
  r = checkArtifacts(base({ hookText: HOOK_OK.replace(m, 'SOMETHING_ELSE') }));
  eq(r.errors.length, 1, `auto_file 兜底漏调 ${m.trim().split(' ').pop()} → 1 条错误`);
}

// Windows 检出（core.autocrlf）读到的文本是 CRLF：标记按 LF 编写，判定层读入前要归一化，
// 否则真实的钩子文件会被判成缺 134 项调用（dist 在 Windows 检出的工作区上直接中止）。
{
  const crlf = (s) => s.replace(/\n/g, '\r\n');
  const b = base();
  r = checkArtifacts({
    ...b,
    hookText: crlf(b.hookText),
    nsiText: crlf(b.nsiText),
    langText: crlf(b.langText),
    noticesText: crlf(b.noticesText),
    cssText: crlf(b.cssText),
  });
  eq(r.errors, [], 'CRLF 换行的钩子 / 安装脚本不误报（Windows 检出）');
}

// 分类 ProgID 缺图标（或打开命令）→ 关联后回退 exe 图标
for (const c of CATEGORY_PROGIDS) {
  r = checkArtifacts(base({ hookText: HOOK_OK.replace(catDefaultIconMark(c), 'SOMETHING_ELSE') }));
  eq(r.errors.length, 1, `${c.id} 缺 DefaultIcon → 1 条错误`);
  r = checkArtifacts(base({ hookText: HOOK_OK.replace(catCommandMark(c), 'SOMETHING_ELSE') }));
  eq(r.errors.length, 1, `${c.id} 缺打开命令 → 1 条错误`);
  r = checkArtifacts(base({ hookText: HOOK_OK.replace(catKeyCleanMark(c), 'SOMETHING_ELSE') }));
  eq(r.errors.length, 1, `${c.id} 卸载未清理 ProgID → 1 条错误`);
  for (const ext of c.exts) {
    r = checkArtifacts(base({ hookText: HOOK_OK.replace(catOpenWithMark(c, ext), 'SOMETHING_ELSE') }));
    eq(r.errors.length, 1, `.${ext} 未登记 ${c.id} 候选 → 1 条错误`);
    r = checkArtifacts(base({ hookText: HOOK_OK.replace(catOpenWithCleanMark(c, ext), 'SOMETHING_ELSE') }));
    eq(r.errors.length, 1, `.${ext} 卸载未清理 ${c.id} 候选 → 1 条错误`);
  }
}

// 图标必须真的随包：磁盘有文件 + bundle.resources 声明 + installer.nsi 有 File 指令
r = checkArtifacts(base({ filetypeIcons: FILETYPE_ICONS.filter((n) => n !== 'image').map((n) => `${n}.ico`) }));
eq(r.errors.length, 1, '磁盘缺 image.ico → 1 条错误');
eq(/未随包/.test(r.errors[0]), true, '错误信息说明图标没随包');
r = checkArtifacts(base({ resources: [NOTICES_FILE, ...FILETYPE_ICONS.filter((n) => n !== 'audio').map(filetypeIconResource)] }));
eq(r.errors.length, 1, 'bundle.resources 漏了 audio.ico → 1 条错误');
r = checkArtifacts(base({ nsiText: NSI_OK.split('\n').filter((l) => !l.includes('code.ico')).join('\n') }));
eq(r.errors.length, 1, 'installer.nsi 里没有 code.ico 的 File 指令 → 1 条错误');
r = checkArtifacts(base({ filetypeIcons: null }));
eq(r.errors, [], '图标目录读不到 → 不报错');
eq(r.warnings.length, 1, '图标目录读不到 → 1 条告警');

// 分类清单必须与 ui/js/filetypes.js 的单一事实源一致（钩子多写/漏写扩展名都算漂移）
{
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'js', 'filetypes.js'), 'utf8');
  const list = (name) => {
    const m = src.match(new RegExp(`export const ${name} = \\[([^\\]]*)\\]`));
    return m ? [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : [];
  };
  const codeBody = (src.match(/export const CODE_LANG = \{([\s\S]*?)\n\};/) || [])[1] || '';
  const codeExts = [...codeBody.matchAll(/([a-z0-9]+)\s*:\s*'/g)].map((x) => x[1]);
  const byId = Object.fromEntries(CATEGORY_PROGIDS.map((c) => [c.id, c.exts]));
  // 比集合而不是比顺序：钩子里的扩展名按类别分组，顺序不再等于 CODE_LANG 键序。
  const TEXT_FAMILY = CATEGORY_PROGIDS
    .filter((c) => !['QingMiaoReader.Markdown', 'QingMiaoReader.Image', 'QingMiaoReader.Video', 'QingMiaoReader.Audio', 'QingMiaoReader.Pdf', 'QingMiaoReader.Mind'].includes(c.id))
    .flatMap((c) => c.exts);
  eq([...TEXT_FAMILY].sort(), [...codeExts].sort(),
    '代码 / 配置 / 文本与各专属语言类的扩展名并集与 filetypes.js CODE_LANG 一致');
  eq(new Set(TEXT_FAMILY).size, TEXT_FAMILY.length, '同一扩展名没有被登记进两个 ProgID');
  eq(byId['QingMiaoReader.Image'], list('IMAGE_EXTS'), '图片类扩展名与 filetypes.js IMAGE_EXTS 一致');
  eq(byId['QingMiaoReader.Video'], list('VIDEO_EXTS'), '视频类扩展名与 filetypes.js VIDEO_EXTS 一致');
  eq(byId['QingMiaoReader.Audio'], list('AUDIO_EXTS'), '音频类扩展名与 filetypes.js AUDIO_EXTS 一致');
  eq(byId['QingMiaoReader.Markdown'], list('MD_EXTS'), 'md / markdown 与 filetypes.js MD_EXTS 一致');
  eq(byId['QingMiaoReader.Pdf'], list('PDF_EXTS'), 'PDF 扩展名与 filetypes.js PDF_EXTS 一致');
  eq(byId['QingMiaoReader.Mind'], list('MIND_EXTS'), 'XMind 脑图扩展名与 filetypes.js MIND_EXTS 一致');
}

r = checkArtifacts(base({ hookText: null }));
eq(r.errors, [], '钩子文件读不到 → 不报错');
eq(r.warnings.length, 1, '钩子文件读不到 → 1 条告警');

r = checkArtifacts(base({ nsiText: null }));
eq(r.errors, [], 'installer.nsi 不存在 → 不报错');
eq(r.warnings.length, 1, 'installer.nsi 不存在 → 1 条告警');

r = checkArtifacts(base({ resources: null }));
eq(r.errors, [], 'resources 读不到 → 不报错（许可不重复刷）');
eq(r.warnings.length, 1, 'resources 读不到 → 只 1 条告警');

// —— 第三方许可相关分支 ——

r = checkArtifacts(base({ resources: [...FILETYPE_ICONS.map(filetypeIconResource), 'other.txt'] }));
eq(r.errors.length, 1, 'bundle.resources 漏了声明文件 → 1 条错误');
eq(/bundle\.resources 未包含/.test(r.errors[0]), true, '错误信息指向 tauri.conf.json 配置项');

r = checkArtifacts(base({ noticesText: null }));
eq(r.errors.length, 1, '声明文件不存在 → 1 条错误');
eq(/npm run notices/.test(r.errors[0]), true, '错误信息给出生成方式');

// 文件在但内容缺项：只留标题的「空壳声明」必须被拦下
r = checkArtifacts(base({ noticesText: 'QingMiaoReader 第三方组件许可声明' }));
eq(r.errors.length, 6, '空壳声明 → 六项要点全部报缺失');
eq(/缺少 OFL 1\.1 全文/.test(r.errors.join()), true, '错误信息逐项说明缺什么');

r = checkArtifacts(base({ noticesText: NOTICES_OK.replace('ECLIPSE PUBLIC LICENSE', 'EPL') }));
eq(r.errors.length, 1, '漏了 EPL 全文 → 只报这一项');
eq(/EPL-2\.0 全文/.test(r.errors[0]), true, '错误信息指明缺 EPL-2.0');

// 字体注册名占用保留名
r = checkArtifacts(base({
  cssText: '@font-face {\n  font-family: "LXGW WenKai";\n  src: url("a.woff2");\n}',
}));
eq(r.errors.length, 1, '@font-face 用保留名注册 → 1 条错误');
eq(/保留字体名/.test(r.errors[0]), true, '错误信息说明违反 OFL 条款');

r = checkArtifacts(base({
  cssText: '@font-face {\n  font-family: "思源宋体";\n  src: url("a.woff2");\n}',
}));
eq(r.errors.length, 1, '中文保留名（思源宋体）同样拦下');

// local() 探测上游名是允许的：用用户自己装的字体不构成再分发
r = checkArtifacts(base({
  cssText: '@font-face {\n  font-family: "MiaoReader Serif SC";\n'
    + '  src: local("Source Han Serif SC"), local("思源宋体"), url("b.woff2");\n}',
}));
eq(r.errors, [], 'src 的 local() 探测上游名 → 不算违规');

r = checkArtifacts(base({ cssText: null }));
eq(r.errors, [], 'styles.css 读不到 → 不报错');
eq(r.warnings.length, 1, 'styles.css 读不到 → 1 条告警');

// fontFaceFamilies 只取注册名，不把 src 里的 local() 算进去
eq(fontFaceFamilies('@font-face{font-family:"A";src:local("B")}'), ['A'], '@font-face 解析只取 font-family');

// —— WebView2 浏览器加速键（F5 / Ctrl+R 交回页面）——

r = checkArtifacts(base({ acceleratorKeys: [true, false] }));
eq(r.errors.length, 1, '主配置未禁用浏览器加速键 → 1 条错误');
eq(/F5/.test(r.errors[0]) && /tauri\.conf\.json/.test(r.errors[0]), true, '错误信息指明主配置且说明 F5 失效');

// 漏写字段时 Tauri 默认 true，同样必须拦下，不能当成「读不到」
r = checkArtifacts(base({ acceleratorKeys: [false, undefined] }));
eq(r.errors.length, 1, 'dev 配置漏写 browserAcceleratorKeys → 1 条错误');
eq(/tauri\.dev\.conf\.json/.test(r.errors[0]), true, '错误信息指明 dev 配置');

r = checkArtifacts(base({ acceleratorKeys: [true, undefined] }));
eq(r.errors.length, 2, '两份配置都坏 → 2 条错误分别列出');

r = checkArtifacts(base({ acceleratorKeys: null }));
eq(r.errors, [], '配置读不到 → 不报错');
eq(r.warnings.length, 1, '配置读不到 → 1 条告警');

// —— 产品名与「打开方式」友好应用名 ——

r = checkArtifacts(base({ productName: '轻瞄阅读器' }));
eq(r.errors.length, 1, 'productName 改成中文 → 1 条错误（会连带改安装包名等安装身份）');
eq(/productName/.test(r.errors[0]), true, '错误信息指出 productName');

r = checkArtifacts(base({ productName: null }));
eq(r.errors, [], '读不到 productName → 不报错');
eq(r.warnings.length, 1, '读不到 productName → 1 条告警');

r = checkArtifacts(base({ hookText: HOOK_OK.replace(FRIENDLY_APP_NAME_MARK, '') }));
eq(r.errors.length, 1, '钩子未写 FriendlyAppName → 1 条错误');
eq(/打开方式友好应用名/.test(r.errors[0]), true, '错误信息点名友好应用名');

r = checkArtifacts(base({ hookText: HOOK_OK.replace(FRIENDLY_APP_NAME_CLEAN_MARK, '') }));
eq(r.errors.length, 1, '钩子未清理 FriendlyAppName → 1 条错误');
eq(/卸载清理/.test(r.errors[0]), true, '错误信息点名卸载清理');

// —— 安装界面显示名（自定义语言文件覆盖 NSIS 内置 ^Name / ^NameDA）——

r = checkArtifacts(base({ langText: LANG_OK.replace(NAME_DA_LANG_MARK, 'LangString ^NameDA ${LANG_SIMPCHINESE} "QingMiaoReader"') }));
eq(r.errors.length, 1, '欢迎页用的 ^NameDA 没覆盖为「轻瞄」→ 1 条错误');
eq(/QingMiaoReader|轻瞄/.test(r.errors[0]), true, '错误信息说明显示名会退回 productName');

r = checkArtifacts(base({ langText: LANG_OK.replace(NAME_LANG_MARK, 'LangString ^Name ${LANG_SIMPCHINESE} "QingMiaoReader"') }));
eq(r.errors.length, 1, '标题栏用的 ^Name 没引用 QM_APP_NAME → 1 条错误');

r = checkArtifacts(base({ langText: LANG_OK + '\nLangString alreadyInstalledLong ${LANG_SIMPCHINESE} "${PRODUCTNAME} ${VERSION} 已经安装了。"' }));
eq(r.errors.length, 1, '升级对话框文案仍用 ${PRODUCTNAME} → 1 条错误');
eq(/productName/.test(r.errors[0]), true, '错误信息说明会显示英文 productName');

r = checkArtifacts(base({ langText: LANG_OK + '\nLangString appRunning ${LANG_SIMPCHINESE} "{{product_name}} 正在运行！"' }));
eq(r.errors.length, 1, '运行中提示仍用 {{product_name}} 占位 → 1 条错误');

r = checkArtifacts(base({ langText: null }));
eq(r.errors, [], '语言文件读不到 → 不报错');
eq(r.warnings.length, 1, '语言文件读不到 → 1 条告警');

// —— 安装器显示名统一：常量、快捷方式迁移 / 卸载清理、卸载列表与发布者覆写 ——

r = checkArtifacts(base({ hookText: HOOK_OK.replace(DISPLAY_NAME_DEFINE_MARK, '') }));
eq(r.errors.length, 1, '缺 QM_APP_NAME 常量定义 → 1 条错误');
eq(/QM_APP_NAME/.test(r.errors[0]), true, '错误信息点名 QM_APP_NAME');

r = checkArtifacts(base({ hookText: HOOK_OK.replace(PUBLISHER_DEFINE_MARK, '') }));
eq(r.errors.length, 1, '缺 QM_PUBLISHER 常量定义 → 1 条错误');
eq(/QM_PUBLISHER/.test(r.errors[0]), true, '错误信息点名 QM_PUBLISHER');

r = checkArtifacts(base({ hookText: HOOK_OK.replace(PREFINISHPAGE_HOOK_MARK, '!macro NSIS_HOOK_PREFINISH_OFF') }));
eq(r.errors.length, 1, '缺完成页钩子 → 1 条错误（完成页新建快捷方式不会迁成中文）');
eq(/完成页快捷方式钩子/.test(r.errors[0]), true, '错误信息点名完成页快捷方式钩子');

r = checkArtifacts(base({ hookText: HOOK_OK.replace(FINISH_DESKTOP_FN_MARK, '') }));
eq(r.errors.length, 1, '缺完成页自定义快捷方式函数 → 1 条错误');

r = checkArtifacts(base({ hookText: HOOK_OK.replace(SHORTCUT_TARGET_MACRO_MARK, '!macro QM_GET_SHORTCUT_TARGET_OFF ') }));
eq(r.errors.length, 1, '缺中文快捷方式目标校验 → 1 条错误（旧逻辑会把有效快捷方式删掉）');
eq(/目标校验/.test(r.errors[0]), true, '错误信息点名中文快捷方式目标校验');

r = checkArtifacts(base({ hookText: HOOK_OK.replace(MIGRATE_DESKTOP_MARK, '') }));
eq(r.errors.length, 1, '缺桌面快捷方式迁移调用 → 1 条错误');
eq(/桌面快捷方式迁移调用/.test(r.errors[0]), true, '错误信息点名桌面快捷方式迁移');

r = checkArtifacts(base({ hookText: HOOK_OK.replace(MIGRATE_STARTMENU_MARK, '') }));
eq(r.errors.length, 1, '缺开始菜单快捷方式迁移调用 → 1 条错误');

r = checkArtifacts(base({ hookText: HOOK_OK.replace(DELETE_SHORTCUT_MACRO_MARK, '!macro QM_DELETE_SHORTCUT_OFF ') }));
eq(r.errors.length, 1, '缺中文快捷方式清理宏 → 1 条错误');
eq(/卸载未清理/.test(r.errors[0]), true, '错误信息说明卸载后会留下失效快捷方式');

r = checkArtifacts(base({ hookText: HOOK_OK.replace(DELETE_DESKTOP_MARK, '') }));
eq(r.errors.length, 1, '缺桌面中文快捷方式卸载清理调用 → 1 条错误');

r = checkArtifacts(base({ hookText: HOOK_OK.replace(DELETE_STARTMENU_MARK, '') }));
eq(r.errors.length, 1, '缺开始菜单中文快捷方式卸载清理调用 → 1 条错误');

r = checkArtifacts(base({ hookText: HOOK_OK.replace(DISPLAY_NAME_OVERRIDE_MARK, '') }));
eq(r.errors.length, 1, '未覆写「应用和功能」DisplayName → 1 条错误');
eq(/DisplayName/.test(r.errors[0]), true, '错误信息点名 DisplayName');

r = checkArtifacts(base({ hookText: HOOK_OK.replace(PUBLISHER_OVERRIDE_MARK, '') }));
eq(r.errors.length, 1, '未覆写发布者 Publisher → 1 条错误');
eq(/Publisher/.test(r.errors[0]), true, '错误信息点名 Publisher');

// 多项同时坏：错误要全部列出，不是只报第一条
r = checkArtifacts(base({
  files: [], sizeMB: 2, fileVersion: '0.0.9', nsiText: 'x', hookText: 'x',
  noticesText: null, resources: [], productName: null,
  cssText: '@font-face{font-family:"Source Han Serif SC";src:url("a.woff2")}',
}));
eq(r.errors.length, 14, '多项异常时十四条错误全部列出');

// —— ui/ 顶层白名单（frontendDist 会把整个目录嵌进安装包）——

// 误粘进来的第三方源码：ComfyUI 的 server.py 就是这样混进分发物的（GPL-3.0 冲突）
r = checkArtifacts(base({ uiEntries: [...UI_ALLOWED, 'server.py'] }));
eq(r.errors.length, 1, 'ui/ 出现白名单外文件 → 1 条错误');
eq(/server\.py/.test(r.errors[0]), true, '错误信息列出具体文件名');
eq(/frontendDist|安装包/.test(r.errors[0]), true, '错误信息说明它会被嵌进安装包分发出去');

r = checkArtifacts(base({ uiEntries: [...UI_ALLOWED, 'a.py', 'b.rs'] }));
eq(r.errors.length, 1, '多个陌生文件合并成 1 条错误（不逐个刷屏）');
eq(/a\.py、b\.rs/.test(r.errors[0]), true, '错误信息列出全部陌生文件');

r = checkArtifacts(base({ uiEntries: null }));
eq(r.errors, [], 'ui/ 读不到 → 不报错');
eq(r.warnings.length, 1, 'ui/ 读不到 → 1 条告警');

// 白名单本身不能被悄悄改松：少一项也要能测出来
eq(Array.isArray(UI_ALLOWED) && UI_ALLOWED.includes('index.html'), true, '白名单含入口 index.html');
eq(UI_ALLOWED.includes('styles.css'), true, '白名单含 styles.css');

// —— 开发包模式（dev 分支预览包；纯函数，不需要真打包）——

const { resolveBuildMode, devVersionOf, outDirName, outDirPath, matchesVersionFile } = require('./dist');

eq(resolveBuildMode([], 'main').mode, 'release', 'main 分支无参数 → 正式发布模式');
eq(resolveBuildMode([], 'dev').mode, 'dev', 'dev 分支无参数 → 开发包模式');
eq(resolveBuildMode(['--dev'], 'main').mode, 'dev', 'main 分支显式 --dev → 开发包模式');
eq(resolveBuildMode(['--release'], 'main').mode, 'release', 'main 分支显式 --release → 正式发布模式');
eq(!!resolveBuildMode(['--release'], 'dev').error, true, 'dev 分支 --release → 拒绝（正式包只能在 main 打）');
eq(!!resolveBuildMode(['--dev', '--release'], 'main').error, true, '--dev 与 --release 同用 → 报错');
eq(devVersionOf('1.0.0'), '1.0.0-dev', '开发包版本号 = 当前版本 + -dev');
eq(outDirName('20261221-153000', 'dev'), 'release-20261221-153000-dev', '开发包产物目录带 -dev 后缀');
eq(outDirName('20261221-153000', 'release'), 'release-20261221-153000', '正式包产物目录不带后缀');
eq(outDirPath('20261221-153000', 'dev'), path.join('release', 'release-20261221-153000-dev'), '产物目录统一位于 release/ 下（开发包）');
eq(outDirPath('20261221-153000', 'release'), path.join('release', 'release-20261221-153000'), '产物目录统一位于 release/ 下（正式包）');

eq(matchesVersionFile('QingmiaoReader_1.0.0_x64-setup.exe', '1.0.0'), true, '正式包产物名匹配正式版本 1.0.0');
eq(matchesVersionFile('QingmiaoReader_1.0.0-dev_x64-setup.exe', '1.0.0'), false, '正式版本 1.0.0 不误匹配残留的 1.0.0-dev 安装包');
eq(matchesVersionFile('QingmiaoReader_1.0.0-dev_x64-setup.exe', '1.0.0-dev'), true, '开发包产物名匹配 1.0.0-dev');

// —— 正式发版 tag 占用校验 ——

const { checkReleaseTagFree } = require('./dist');

eq(checkReleaseTagFree('1.1.0', ['v1.0.0']), null, '版本号未被已有 tag 占用 → 通过');

eq(/v1\.0\.0/.test(checkReleaseTagFree('1.0.0', ['v1.0.0']) || ''), true, '版本号与已有 tag 同名 → 报错并指明 tag');
eq(/bump patch\|minor/.test(checkReleaseTagFree('1.0.0', ['v1.0.0']) || ''), true, '错误信息提示先升版本号（npm run bump patch|minor）');
eq(checkReleaseTagFree('1.1.0', []), null, '没有任何 tag → 通过');

// —— 版本号递增（npm run bump patch|minor）——

const { bumpVersion } = require('./bump');

eq(bumpVersion('1.1.0', 'patch'), '1.1.1', 'bump patch：1.1.0 → 1.1.1');
eq(bumpVersion('1.1.0', 'minor'), '1.2.0', 'bump minor：1.1.0 → 1.2.0（修订号归零）');
{
  let msg = '';
  try { bumpVersion('1.1.0', 'feature'); } catch (e) { msg = e.message; }
  eq(/patch\|minor/.test(msg), true, 'bump 不支持的参数 → 报错并给出用法');
}
{
  let msg = '';
  try { bumpVersion('1.1.0-dev', 'patch'); } catch (e) { msg = e.message; }
  eq(/x\.y\.z/.test(msg), true, 'package.json 版本号不是三段式 → 拒绝递增');
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
