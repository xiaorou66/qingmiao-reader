// 产物断言的分支测试（npm run test:artifact）。
// 纯函数不需要打包一次就能验，这是把它从 dist.js 里拆出来的全部理由。

const {
  checkArtifacts, fontFaceFamilies,
  MIN_SIZE_MB, FILE_ASSOC_MARK, NOTICES_FILE, DISCLAIMER_FILE, DISCLAIMER_MARK,
  POSTINSTALL_HOOK_MARK, PREUNINSTALL_HOOK_MARK,
  DOCTYPE_ICON_FILE, DOCTYPE_ICON_RES, DOCTYPE_ICON_DEST, DOCTYPE_ICON_MARK,
  DEFAULT_RESTORE_MARK, BACKUP_KEY_MARK, OPEN_WITH_MARK, OPEN_WITH_CLEAN_MARK,
  INSTALLER_DISPLAY_NAME, NAME_LANG_MARK, NAME_DA_LANG_MARK,
} = require('./artifact-check');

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
const HOOK_OK = '!include "installer-hooks.nsh"\n'
  + `!macro ${POSTINSTALL_HOOK_MARK.slice(7)}\n`
  + `  ReadRegStr $R0 SHELL_CONTEXT "Software\\Classes\\.md" "${BACKUP_KEY_MARK}"\n`
  + '  WriteRegStr SHELL_CONTEXT "Software\\Classes\\.md" "" "$R0"\n'
  + `  WriteRegStr SHELL_CONTEXT "Software\\Classes\\.md\\OpenWithProgids" "${FILE_ASSOC_MARK}" ""\n`
  + `  WriteRegStr SHELL_CONTEXT "Software\\Classes\\${FILE_ASSOC_MARK}\\DefaultIcon" "" "$INSTDIR\\${DOCTYPE_ICON_DEST},0"\n`
  + '!macroend\n'
  + `!macro ${PREUNINSTALL_HOOK_MARK.slice(7)}\n`
  + '  StrCpy $DeleteAppDataCheckboxState 1\n'
  + `  DeleteRegValue SHELL_CONTEXT "Software\\Classes\\.md\\OpenWithProgids" "${FILE_ASSOC_MARK}"\n`
  + '!macroend';

/** 免责声明 HTML 样本：只需带判定层要求的标题标记。 */
const DISCLAIMER_OK = `<!DOCTYPE html>\n<h1>免责声明</h1>\n<p>本软件按现状提供</p>`;

/** 自定义语言文件样本：覆盖 NSIS 内置显示名，productName 不改。 */
const LANG_OK = `${NAME_LANG_MARK}\n${NAME_DA_LANG_MARK}\n`
  + `LangString MUI_TEXT_WELCOME_INFO_TEXT \${LANG_SIMPCHINESE} "此程序将引导你完成 $(^NameDA) 的安装。"`;

/** 安装脚本样本：只有 !include 引用与两条 File 指令，不含宏体。 */
const NSI_OK = '!include "C:\\some\\path\\installer-hooks.nsh"\n'
  + 'Section Install\n'
  + `  !insertmacro APP_ASSOCIATE "md" "${FILE_ASSOC_MARK}"\n`
  + `  File /a "/oname=${NOTICES_FILE}" "..\\THIRD-PARTY-NOTICES.txt"\n`
  + `  File /a "/oname=${DISCLAIMER_FILE}" "..\\${DISCLAIMER_FILE}"\n`
  + `  File /a "/oname=${DOCTYPE_ICON_DEST}" "..\\${DOCTYPE_ICON_RES}"\n`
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
    disclaimerText: DISCLAIMER_OK,
    resources: [NOTICES_FILE, DISCLAIMER_FILE, DOCTYPE_ICON_RES],
    cssText: '@font-face {\n  font-family: "MiaoReader WenKai";\n'
      + '  src: local("LXGW WenKai"), url("fonts/miaoreader-wenkai.woff2") format("woff2");\n}',
    acceleratorKeys: [false, false],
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

r = checkArtifacts(base({ fileVersion: null }));
eq(r.errors, [], '版本资源读不到 → 不报错');
eq(r.warnings.length, 1, '版本资源读不到 → 1 条告警');

// —— 钩子与关联相关分支 ——

// nsi 里没有 !include：钩子宏体再完整也不会被执行
r = checkArtifacts(base({
  nsiText: 'Section Install\nSectionEnd',
}));
eq(r.errors.length, 5, 'nsi 极简串：未引入钩子 + 关联/图标/许可/免责声明 File 全缺 → 5 条错误');
eq(/未 !include/.test(r.errors[0]), true, '错误信息指明 nsi 未引入钩子');

// POSTINSTALL 宏缺失：DefaultIcon 覆盖无从执行，但 File 已随包 → 1 条错误
r = checkArtifacts(base({
  hookText: HOOK_OK.replace(`!macro ${POSTINSTALL_HOOK_MARK.slice(7)}`, '!macro SOMETHING_ELSE'),
}));
eq(r.errors.length, 1, 'POSTINSTALL 宏未定义 → 1 条错误');
eq(/NSIS_HOOK_POSTINSTALL/.test(r.errors[0]), true, '错误信息指明缺哪个宏');

// 关联没写进 nsi
r = checkArtifacts(base({ nsiText: NSI_OK.replace(FILE_ASSOC_MARK, 'OTHER.ProgID') }));
eq(r.errors.length, 1, 'nsi 侧关联 ProgID 丢失 → 1 条错误');
eq(/双击 \.md/.test(r.errors[0]), true, '错误信息说明双击打开会失效');

// —— 文档图标相关分支 ——

// 钩子没覆盖 DefaultIcon：图标文件在，但 .md 仍显示主程序图标
r = checkArtifacts(base({
  hookText: HOOK_OK.replace(DOCTYPE_ICON_MARK, 'DefaultIcon" "" "$INSTDIR\\QingMiaoReader.exe,0'),
}));
eq(r.errors.length, 1, 'DefaultIcon 未被钩子覆盖 → 1 条错误');
eq(/仍会显示主程序图标/.test(r.errors[0]), true, '错误信息说明症状（还是程序图标）');

// 路径不对齐：钩子写根目录（旧 bug），图标实际在 icons\filetype 子目录 → 报两处不一致
r = checkArtifacts(base({
  hookText: HOOK_OK.replace(DOCTYPE_ICON_DEST, 'markdown.ico'),
}));
eq(r.errors.length, 1, '钩子路径与 File 落点不一致 → 1 条错误');
eq(/仍会显示主程序图标/.test(r.errors[0]), true, '按 DefaultIcon 未覆盖处理');

// 图标文件没随包：DefaultIcon 那行本身含文件名，若用 includes(文件名) 判 File 会漏掉
r = checkArtifacts(base({ nsiText: NSI_OK.replace(/  File \/a "\/oname=icons\\filetype\\markdown\.ico"[^\n]*\n?/, '') }));
eq(r.errors.length, 1, '图标未随包（DefaultIcon 行含文件名也不放过）→ 1 条错误');
eq(/白纸/.test(r.errors[0]), true, '错误信息说明后果（图标变白纸）');

// 资源配置漏登记：错误要指向 tauri.conf.json，而不是安装脚本
r = checkArtifacts(base({ resources: [NOTICES_FILE, DISCLAIMER_FILE] }));
eq(r.errors.length, 1, 'bundle.resources 未登记文档图标 → 1 条错误');
eq(/bundle\.resources 未包含文档图标/.test(r.errors[0]), true, '错误信息指向 tauri.conf.json 配置项');

// —— 「不抢默认程序」相关分支 ——

// 钩子没把默认关联写回：APP_ASSOCIATE 的静默接管没被撤销
r = checkArtifacts(base({
  hookText: HOOK_OK.replace(DEFAULT_RESTORE_MARK, 'WriteRegStr SHELL_CONTEXT "Software\\Classes\\.md" "" "QingMiaoReader.Markdown"'),
}));
eq(r.errors.length, 1, '默认关联未写回原值（仍在抢默认）→ 1 条错误');
eq(/抢走 \.md/.test(r.errors[0]), true, '错误信息说明会抢走 .md 默认程序');

// 没读 APP_ASSOCIATE 留下的备份 → 拿不到原值，同样视为抢默认
r = checkArtifacts(base({
  hookText: HOOK_OK.replace(BACKUP_KEY_MARK, 'OTHER_backup'),
}));
eq(r.errors.length, 1, '未读备份键 → 1 条错误（与默认写回是同一条断言）');

// 没登记「打开方式」候选：用户无法主动选它
r = checkArtifacts(base({
  hookText: HOOK_OK.replace(OPEN_WITH_MARK, 'SOMETHING_ELSE'),
}));
eq(r.errors.length, 1, '未写 OpenWithProgids 登记行 → 1 条错误');
eq(/无法主动选它/.test(r.errors[0]), true, '错误信息说明用户无法主动选择');

// 卸载没清理候选：留下指向不存在程序的幽灵项
r = checkArtifacts(base({
  hookText: HOOK_OK.split(OPEN_WITH_CLEAN_MARK).join('SOMETHING_ELSE'),
}));
eq(r.errors.length, 1, '卸载未清理 OpenWithProgids → 1 条错误');
eq(/幽灵/.test(r.errors[0]), true, '错误信息说明会留幽灵项');

r = checkArtifacts(base({ hookText: null }));
eq(r.errors, [], '钩子文件读不到 → 不报错');
eq(r.warnings.length, 1, '钩子文件读不到 → 1 条告警');

r = checkArtifacts(base({ nsiText: null }));
eq(r.errors, [], 'installer.nsi 不存在 → 不报错');
eq(r.warnings.length, 1, 'installer.nsi 不存在 → 1 条告警');

r = checkArtifacts(base({ resources: null }));
eq(r.errors, [], 'resources 读不到 → 不报错（图标与许可都不重复刷）');
eq(r.warnings.length, 1, 'resources 读不到 → 只 1 条告警');

// —— 免责声明随包相关分支 ——

r = checkArtifacts(base({ disclaimerText: null }));
eq(r.errors.length, 1, '免责声明 HTML 不存在 → 1 条错误');
eq(/缺少 disclaimer\.html/.test(r.errors[0]), true, '错误信息指出缺哪个文件');

r = checkArtifacts(base({ disclaimerText: '<html><body>空页面</body></html>' }));
eq(r.errors.length, 1, '免责声明只有空壳 → 1 条错误');
eq(/内容不完整/.test(r.errors[0]), true, '错误信息说明内容不完整');

r = checkArtifacts(base({ resources: [NOTICES_FILE, DOCTYPE_ICON_RES] }));
eq(r.errors.length, 1, 'bundle.resources 未登记免责声明 → 1 条错误');
eq(/bundle\.resources 未包含 disclaimer\.html/.test(r.errors[0]), true, '错误指向 tauri.conf.json');

r = checkArtifacts(base({ nsiText: NSI_OK.replace(/  File \/a "\/oname=disclaimer\.html"[^\n]*\n?/, '') }));
eq(r.errors.length, 1, 'installer.nsi 未放免责声明 → 1 条错误');
eq(/关于页入口会失效/.test(r.errors[0]), true, '错误信息说明用户点击会失效');

// —— 第三方许可相关分支 ——

r = checkArtifacts(base({ resources: ['other.txt'] }));
eq(r.errors.length, 3, 'bundle.resources 漏了声明文件、免责声明与文档图标 → 3 条错误');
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

// —— 安装界面显示名（只改 NSIS 文案，productName 保持不变）——

r = checkArtifacts(base({ langText: LANG_OK.replace(NAME_DA_LANG_MARK, 'LangString ^NameDA ${LANG_SIMPCHINESE} "QingMiaoReader"') }));
eq(r.errors.length, 1, '欢迎页用的 ^NameDA 没覆盖为「轻瞄」→ 1 条错误');
eq(/QingMiaoReader|轻瞄/.test(r.errors[0]), true, '错误信息说明显示名会退回 productName');

r = checkArtifacts(base({ langText: LANG_OK.replace(NAME_LANG_MARK, 'LangString ^Name ${LANG_SIMPCHINESE} "QingMiaoReader"') }));
eq(r.errors.length, 1, '标题栏用的 ^Name 没覆盖为「轻瞄」→ 1 条错误');

r = checkArtifacts(base({ langText: null }));
eq(r.errors, [], '语言文件读不到 → 不报错');
eq(r.warnings.length, 1, '语言文件读不到 → 1 条告警');

// 多项同时坏：错误要全部列出，不是只报第一条
r = checkArtifacts(base({
  files: [], sizeMB: 2, fileVersion: '0.0.9', nsiText: 'x', hookText: 'x',
  noticesText: null, resources: [],
  cssText: '@font-face{font-family:"Source Han Serif SC";src:url("a.woff2")}',
}));
eq(r.errors.length, 16, '多项异常时十六条错误全部列出');

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
