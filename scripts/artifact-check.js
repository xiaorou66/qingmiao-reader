// 产物断言（纯函数）：输入是已经采集好的事实，输出是错误 / 告警清单。
//
// 为什么不直接写进 dist.js：文件存在、文件名带版本，都不代表包是对的。
// v0.1.6 出现过「同版本重打包把旧版本路径改坏」——脚本一路绿灯、产物看着正常，
// 只能靠人眼或用户发现。产物层没有断言，等于发布没有闸门。
//
// 这里刻意不做 IO：采集（stat / 读 PE 版本 / 读 nsi / 读文本）留在 dist.js，
// 判定全在本文件，于是每个分支都能用普通 node 断言跑，不需要打包一次。

/** 安装包体积下限（MB）。当前约 8.3MB，取 5MB 留足正常增删余量。 */
const MIN_SIZE_MB = 5;

/** 卸载钩子展开后必然出现的语句，用来确认钩子真的进了安装脚本。 */
const UNINSTALL_HOOK_MARK = 'StrCpy $DeleteAppDataCheckboxState 1';

/**
 * 文件关联注册必然出现的 ProgID，取自 tauri.conf.json 的
 * `bundle.fileAssociations[0].name`。Tauri 的 APP_ASSOCIATE 会写
 * `Software\Classes\<ProgID>` 与 `<ProgID>\shell\open\command`——这个串不在，
 * 即使用户把本应用设为默认，双击 .md 也无程序可用。
 * 注意：APP_ASSOCIATE 并不写 OpenWithProgids，也不该让它决定默认程序归属。
 */
const FILE_ASSOC_MARK = 'QingMiaoReader.Markdown';

/** 随包分发的第三方许可声明文件名（bundle.resources 里的条目）。 */
const NOTICES_FILE = 'THIRD-PARTY-NOTICES.txt';

/**
 * 安装界面显示名。只改 NSIS 文案，不改 productName：后者还决定安装目录、卸载登记、
 * 快捷方式、安装包文件名与文件关联 ProgID，改它会让老用户升级变成"新装"。
 * 这两条 LangString 必须在 MUI_LANGUAGE 之后 include 的自定义语言文件里覆盖，
 * 它们分别被 NSIS 内置的标题栏 "$(^Name) 安装" 与欢迎 / 许可证 / 完成页的 "$(^NameDA)" 引用。
 */
const INSTALLER_DISPLAY_NAME = '轻瞄阅读器';
const NAME_LANG_MARK = `LangString ^Name \${LANG_SIMPCHINESE} "${INSTALLER_DISPLAY_NAME}"`;
const NAME_DA_LANG_MARK = `LangString ^NameDA \${LANG_SIMPCHINESE} "${INSTALLER_DISPLAY_NAME}"`;

/**
 * 安装钩子源文件（src-tauri/nsis/installer-hooks.nsh）的宏标记。
 * 为什么不从 installer.nsi 找钩子：Tauri 只在该文件里 `!include` 钩子路径，
 * NSIS 在编译期才展开宏，installer.nsi 源文本里只有 `!insertmacro` 引用。
 * 早期版本用模板自带的 `StrCpy $DeleteAppDataCheckboxState 1` 当标记是假阳性——
 * 那行 Tauri 模板本来就有，钩子整个删掉也照样过。
 */
const POSTINSTALL_HOOK_MARK = '!macro NSIS_HOOK_POSTINSTALL';
const PREUNINSTALL_HOOK_MARK = '!macro NSIS_HOOK_PREUNINSTALL';

/**
 * 文档类型图标（.md 在资源管理器里显示的那张）。两个前提缺一不可：
 * - 进安装目录：bundle.resources 登记了它，安装脚本里才有 File 指令；
 * - DefaultIcon 指向它：安装钩子覆盖了 Tauri 默认写的 exe 图标。
 * 只做一件的后果分别是「图标变白纸」和「仍显示主程序图标」，都很隐蔽。
 */
// Tauri 的 bundle.resources 不做摊平：写 `icons/filetype/markdown.ico`，装完就在
// $INSTDIR\icons\filetype\markdown.ico。三处必须同时对齐这一相对路径，错一处就是
// 「指向不存在的路径（白纸）」或「断言永远找不到（打包被误中止）」。
const DOCTYPE_ICON_FILE = 'markdown.ico';
const DOCTYPE_ICON_RES = 'icons/filetype/markdown.ico';        // tauri.conf.json 里的写法
const DOCTYPE_ICON_DEST = 'icons\\filetype\\markdown.ico';     // 安装目录里的相对路径（NSIS 反斜杠）

/** DefaultIcon 覆盖语句的唯一标记（钩子源文本里必然出现的字面量）。 */
const DOCTYPE_ICON_MARK = `DefaultIcon" "" "$INSTDIR\\${DOCTYPE_ICON_DEST}`;

/**
 * 「不抢默认程序」的三条钩子标记。Tauri 的 APP_ASSOCIATE 会把 `.md` 默认值改成
 * ProgID（静默接管从没选过默认程序的机器），且它不写 OpenWithProgids。要把它改回
 * 「只登记为候选、由用户自己选默认」，钩子必须做三件事，缺一件就退回抢默认或留幽灵项：
 * - 读 APP_ASSOCIATE 留下的 `_backup` 并写回 .md 默认值（撤销接管）；
 * - 写 `.md\OpenWithProgids\<ProgID>`（登记为「打开方式」候选）；
 * - 卸载时删掉该 OpenWithProgids 项（否则留下指向不存在程序的幽灵候选）。
 */
const DEFAULT_RESTORE_MARK = `WriteRegStr SHELL_CONTEXT "Software\\Classes\\.md" "" "$R0"`;
const BACKUP_KEY_MARK = `${FILE_ASSOC_MARK}_backup`;
// 必须带 WriteRegStr 前缀：裸 `OpenWithProgids" "ProgID"` 在卸载清理行也会出现，
// 那样「装时没登记、卸载行还在」会被误判成已登记。
const OPEN_WITH_MARK = `WriteRegStr SHELL_CONTEXT "Software\\Classes\\.md\\OpenWithProgids" "${FILE_ASSOC_MARK}"`;
const OPEN_WITH_CLEAN_MARK = `DeleteRegValue SHELL_CONTEXT "Software\\Classes\\.md\\OpenWithProgids" "${FILE_ASSOC_MARK}"`;

/**
 * 第三方声明必须覆盖的几件事。缺任何一条，说明文件在但在「说空话」：
 * - OFL 全文：两款内置字体的授权基础
 * - 两款字体的上游版权行：OFL 要求随字体附带版权声明
 * - 修改版改名说明：子集化 + 保留字体名条款，是这次合规整改的核心
 * - Apache / EPL 全文：渲染链里 copyleft 与专利授权条款的落点
 */
const NOTICES_REQUIRED = [
  { mark: 'SIL OPEN FONT LICENSE', why: '缺少 OFL 1.1 全文' },
  { mark: 'with Reserved Font Name', why: '缺少上游字体的版权行（含保留字体名声明）' },
  { mark: 'MiaoReader WenKai', why: '缺少内置字体瞄楷的条目' },
  { mark: 'MiaoReader Serif SC', why: '缺少内置字体瞄宋的条目' },
  { mark: 'Apache License', why: '缺少 Apache-2.0 全文（DOMPurify / chevrotain）' },
  { mark: 'ECLIPSE PUBLIC LICENSE', why: '缺少 EPL-2.0 全文（elkjs）' },
];

/**
 * @font-face 的 font-family 不得使用这些名字：包内字体是子集化的修改版，
 * 而上游声明了 OFL 保留字体名（LXGW WenKai 声明 '霞鹜'/'LXGW'，Source Han Serif
 * 声明 'Source'）。修改版沿用保留名会让授权直接终止，且用户会以为这是原版字体。
 * 注意 local() 探测不在此列——那是使用用户自己安装的原版，不是再分发。
 */
const RESERVED_FONT_NAMES = ['LXGW WenKai', '霞鹜文楷', '霞鶩文楷', 'Source Han Serif', '思源宋体'];

/** 取出所有 @font-face 块里的 font-family 值（只看注册名，不看 src）。 */
function fontFaceFamilies(cssText) {
  const out = [];
  const blocks = cssText.match(/@font-face\s*\{[^}]*\}/g) || [];
  for (const block of blocks) {
    const m = block.match(/font-family\s*:\s*([^;}]+)/);
    if (m) out.push(m[1].trim().replace(/^["']|["']$/g, ''));
  }
  return out;
}

/**
 * `ui/` 顶层允许出现的条目。Tauri 的 `frontendDist: "../ui"` 会把整个目录嵌进程序，
 * 所以**任何放进 ui/ 的文件都会跟着装进用户电脑**——包括误粘进来的第三方源码。
 *
 * 起因：曾有一个 ComfyUI 的 `server.py`（1224 行，GPL-3.0）被误粘进 `ui/`，
 * 与本项目的 PolyForm Noncommercial 是实打实的许可冲突，而打包期没有任何检查能发现它。
 *
 * 白名单刻意只列「已知的入口文件与目录」而不是「已知文件类型」：
 * 按扩展名放行挡不住 `.py` / `.rs` 这类源码，而它们恰恰是许可风险最高的一类。
 * 新增前端文件时必须同步这里——这是闸门的代价，也是它的作用：
 * 逼人确认「这个文件确实该装进用户电脑」。
 */
const UI_ALLOWED = ['index.html', 'traymenu.html', 'traymenu.js', 'styles.css', 'fonts', 'js', 'vendor'];

/**
 * @param {object} input
 * @param {string} input.version      package.json 里的版本号，如 "0.1.6"
 * @param {string[]} input.files      NSIS 产物文件名列表
 * @param {number|null} input.sizeMB  安装包体积（MB）；null 表示取不到
 * @param {string|null} input.fileVersion  安装包 PE 版本资源；null 表示读不到
 * @param {string|null} input.nsiText     生成的 installer.nsi 内容；null 表示文件不存在
 * @param {string|null} input.hookText    src-tauri/nsis/installer-hooks.nsh 内容；钩子宏体在这里，
 *                                       installer.nsi 只有 !include 引用，判定钩子必须读它
 * @param {string|null} input.langText    src-tauri/nsis/SimpChinese.nsh 内容；安装界面显示名在这里覆盖
 * @param {string|null} input.noticesText THIRD-PARTY-NOTICES.txt 内容；null 表示文件不存在
 * @param {string[]|null} input.resources tauri.conf.json 的 bundle.resources；null 表示读不到
 * @param {string|null} input.cssText     ui/styles.css 内容；null 表示读不到
 * @param {boolean[]|null} input.acceleratorKeys [主配置, dev 配置] 各自的
 *        app.windows[0].browserAcceleratorKeys；null 表示配置读不到，undefined 元素表示漏写
 * @param {string[]|null} input.uiEntries ui/ 顶层的条目名；null 表示读不到
 * @returns {{errors: string[], warnings: string[], notes: string[]}}
 */
function checkArtifacts(input) {
  const {
    version, files = [], sizeMB = null, fileVersion = null,
    nsiText = null, hookText = null, langText = null, noticesText = null, resources = null,
    cssText = null, acceleratorKeys = null, uiEntries = null,
  } = input;
  const errors = [];
  const warnings = [];
  const notes = [];

  // 1) 必须有一个 exe 安装包
  if (!files.some((f) => f.endsWith('.exe'))) {
    errors.push('产物中没有 .exe 安装包');
  }

  // 2) 体积下限：字体 / 渲染库 / 前端资源没打进去，最直接的症状就是包变小
  if (sizeMB === null) {
    warnings.push('取不到安装包体积，跳过体积校验');
  } else if (sizeMB < MIN_SIZE_MB) {
    errors.push(`安装包仅 ${sizeMB.toFixed(2)}MB，低于 ${MIN_SIZE_MB}MB 下限，疑似资源未打全`);
  } else {
    notes.push(`产物体积 ${sizeMB.toFixed(2)}MB`);
  }

  // 3) 版本资源：安装包属性里的版本必须与构建版本一致。
  //    不同步时用户右键属性看到的是旧版本号，代码里怎么改都看不出来。
  //    开发包版本是 x.y.z-dev（semver 预发布）：PE 版本资源只保留数字段（1.0.0.0），
  //    所以用去掉 -后缀 的数字版本做前缀比对；正式包无后缀，行为与原先一致。
  const numericVersion = String(version).split('-')[0];
  if (!fileVersion) {
    warnings.push('读不到安装包 FileVersion，跳过版本资源校验');
  } else if (!fileVersion.startsWith(numericVersion)) {
    errors.push(`安装包版本资源为 ${fileVersion}，与构建版本 ${version} 不一致`);
  } else {
    notes.push(`版本资源 ${fileVersion} 与构建版本一致`);
  }

  // 4) 钩子：宏体在 installer-hooks.nsh，installer.nsi 只有 !include 引用。
  //    必须读钩子源文本判定，且在 nsi 里确认 !include 真的把它引进来了——
  //    只查 nsi 会把模板自带的同名语句误当成钩子（假阳性，见 UNINSTALL_HOOK_MARK 注释）。
  //    钩子被改名、宏名拼错、或 !include 被去掉时，「卸载清痕迹」与「文档图标」都会静默失效。
  if (nsiText === null || hookText === null) {
    warnings.push('未找到生成的 installer.nsi 或安装钩子文件，跳过钩子与安装脚本校验');
  } else {
    // 4) 与 5) 是两件独立的事：钩子没了不影响关联，关联没了也不影响钩子。
    //    写成嵌套会让前者失败时静默跳过后者，等于少检一项。
    if (hookText.includes(PREUNINSTALL_HOOK_MARK)
        && nsiText.includes('installer-hooks.nsh')) {
      notes.push('卸载钩子已在源文件中定义且被 installer.nsi 引入');
    } else {
      errors.push('卸载钩子未定义（installer-hooks.nsh 缺 !macro NSIS_HOOK_PREUNINSTALL）'
        + '或 installer.nsi 未 !include 它：卸载时不会清除应用数据');
    }

    // 5) 文件关联：配置写了 fileAssociations 不代表它进了安装脚本——
    //    模板变更、扩展名拼错都会让「双击 .md 用本应用打开」静默失效，
    //    而这类失效在开发机上完全看不出来（得装一遍才暴露）。
    if (nsiText.includes(FILE_ASSOC_MARK)) {
      notes.push('文件关联已写入安装脚本');
    } else {
      errors.push(
        `installer.nsi 中未找到文件关联 ProgID（${FILE_ASSOC_MARK}），双击 .md 不会用本应用打开`
      );
    }

    // 5b) 文档图标：两件事独立、缺一不可，且失败后果不同——
    //     ① DefaultIcon 被安装钩子覆盖：没有就仍显示主程序图标；
    //     ② 图标文件真的随包进了安装目录：没有就指向不存在的路径，图标变白纸。
    //     两者在开发机上完全看不出来，必须装一遍才暴露。
    //     注意 ② 不能用 includes(文件名) 判：① 那行本身就含文件名，会被误判成文件已进包。
    if (!hookText.includes(POSTINSTALL_HOOK_MARK)) {
      errors.push('安装钩子源文件中未定义 !macro NSIS_HOOK_POSTINSTALL：文档图标覆盖无从执行');
    } else if (hookText.includes(DOCTYPE_ICON_MARK)) {
      notes.push('安装钩子已覆盖文件关联的 DefaultIcon');
    } else {
      errors.push(
        `installer-hooks.nsh 中未找到 DefaultIcon 覆盖（${DOCTYPE_ICON_MARK}），`
        + '.md 仍会显示主程序图标'
      );
    }

    if (nsiText.includes(`/oname=${DOCTYPE_ICON_DEST}`)) {
      notes.push(`文档图标已随包进入安装目录（${DOCTYPE_ICON_DEST}）`);
    } else {
      errors.push(
        `installer.nsi 中未找到 ${DOCTYPE_ICON_DEST} 的 File 指令：安装目录没有该文件，`
        + 'DefaultIcon 指向空路径，图标会显示为白纸'
      );
    }

    // 路径不对齐比「没写」更隐蔽：注册表写了、File 也有，但两处相对路径不同，
    // 结果就是 DefaultIcon 指向一个装完并不存在的路径。单独钉死这一致性。
    if (hookText.includes(DOCTYPE_ICON_MARK)
        && nsiText.includes(`/oname=${DOCTYPE_ICON_DEST}`)) {
      notes.push('文档图标的注册表路径与随包落点一致');
    }

    // 5c) 「不抢默认程序」：APP_ASSOCIATE 会把 .md 默认值改成 QingMiaoReader（静默接管
    //     从没选过默认程序的机器），且它不写 OpenWithProgids。钩子必须把默认值写回、
    //     登记候选、卸载时清理候选。这三条在正常开发中完全看不出来——装一遍、刚好
    //     用户选过默认程序，也会误以为行为正确，因此静态钉死。
    if (hookText.includes(BACKUP_KEY_MARK) && hookText.includes(DEFAULT_RESTORE_MARK)) {
      notes.push('安装钩子已把 .md 默认关联写回原值（不静默接管默认程序）');
    } else {
      errors.push('安装钩子未恢复 .md 默认关联：会从没选过默认程序的机器抢走 .md');
    }

    if (hookText.includes(OPEN_WITH_MARK)) {
      notes.push('QingMiaoReader 已登记为「打开方式」候选（默认程序仍由用户选择）');
    } else {
      errors.push(
        `安装钩子未写 ${OPEN_WITH_MARK}：QingMiaoReader 不会出现在「打开方式」列表，用户无法主动选它`
      );
    }

    if (hookText.includes(OPEN_WITH_CLEAN_MARK)) {
      notes.push('卸载钩子会清理「打开方式」候选，不留幽灵项');
    } else {
      errors.push('卸载钩子未删除 OpenWithProgids 候选：卸载后「打开方式」里留幽灵项');
    }

    // 6) 第三方许可真的进包：bundle.resources 写了但安装脚本里没有 File 指令，
    //    用户装完在安装目录找不到声明文件，等于没随包走。
    if (nsiText.includes(NOTICES_FILE)) {
      notes.push(`第三方许可声明已写入安装脚本（${NOTICES_FILE}）`);
    } else {
      errors.push(
        `installer.nsi 中未找到 ${NOTICES_FILE}：安装目录不会出现许可声明，OFL 等义务未履行`
      );
    }
  }

  // 6b) 安装界面显示名：productName 仍用于目录 / 卸载项 / 快捷方式 / ProgID，
  //     只在自定义语言文件里覆盖 NSIS 的 ^Name / ^NameDA。少了任一条，
  //     标题栏或欢迎页就会退回 QingMiaoReader，而这在装完之前看不出来。
  if (langText === null) {
    warnings.push('读不到自定义语言文件，跳过安装界面显示名校验');
  } else if (!langText.includes(NAME_LANG_MARK) || !langText.includes(NAME_DA_LANG_MARK)) {
    errors.push(
      `自定义语言文件未把 ^Name / ^NameDA 覆盖为「${INSTALLER_DISPLAY_NAME}」：安装界面会显示 productName`
    );
  } else {
    notes.push(`安装界面显示名为「${INSTALLER_DISPLAY_NAME}」（productName 不变）`);
  }

  // 7) bundle.resources 配置项：与 6) 独立——配置漏了，nsi 里自然也没有，
  //    但报错要指向真正该改的地方（tauri.conf.json）。
  if (resources === null) {
    warnings.push('读不到 tauri.conf.json 的 bundle.resources，跳过配置校验');
  } else if (!resources.includes(NOTICES_FILE)) {
    errors.push(`tauri.conf.json 的 bundle.resources 未包含 ${NOTICES_FILE}`);
  } else {
    notes.push('bundle.resources 已声明第三方许可声明');
  }

  // 7a) 文档图标的配置项：resources 漏了它，安装脚本里自然也没有 File，
  //     但报错要指向真正该改的地方（tauri.conf.json 的 bundle.resources）。
  //     resources === null 已在 7) 告警过，这里不重复刷。
  if (resources !== null && !resources.includes(DOCTYPE_ICON_RES)) {
    errors.push(`tauri.conf.json 的 bundle.resources 未包含文档图标 ${DOCTYPE_ICON_RES}`);
  } else if (resources !== null) {
    notes.push('bundle.resources 已声明文档图标');
  }

  // 8) 声明文件本体：存在且在说该说的事。文件被清空、只留标题、漏抄某份全文，
  //    都是「看起来有文件」但没履行义务。
  if (noticesText === null) {
    errors.push(`缺少 ${NOTICES_FILE}（先跑 npm run notices 生成）`);
  } else {
    const missing = NOTICES_REQUIRED.filter((r) => !noticesText.includes(r.mark));
    if (missing.length) {
      for (const m of missing) errors.push(`${NOTICES_FILE} ${m.why}`);
    } else {
      notes.push(`第三方许可声明内容齐全（${NOTICES_REQUIRED.length} 项要点）`);
    }
  }

  // 9) 字体注册名：包内字体是修改版，@font-face 用保留名等于违反 OFL 第 3 条。
  //    这条在开发机上完全看不出来（字体照样能渲染），只有合规审查才会暴露。
  if (cssText === null) {
    warnings.push('读不到 ui/styles.css，跳过字体注册名校验');
  } else {
    const bad = fontFaceFamilies(cssText)
      .filter((name) => RESERVED_FONT_NAMES.some((r) => name.toLowerCase().includes(r.toLowerCase())));
    if (bad.length) {
      errors.push(
        `styles.css 的 @font-face 仍以保留字体名注册（${bad.join('、')}）：`
        + '子集版属 OFL 修改版，沿用保留名会终止字体授权'
      );
    } else {
      notes.push('内置字体未占用上游保留字体名');
    }
  }

  // 10) WebView2 浏览器加速键：Tauri 默认 true，F5 / Ctrl+R / Ctrl+F / Ctrl+P 会被
  //     浏览器进程吞掉做整页 reload，页面 keydown 根本收不到——F5 刷新文档、
  //     Ctrl+R 刷新目录会静默失效。主配置与 dev 配置都要显式关掉，漏一个就漏一种运行方式。
  if (acceleratorKeys === null) {
    warnings.push('读不到 tauri.conf.json 的 browserAcceleratorKeys，跳过快捷键校验');
  } else {
    const names = ['tauri.conf.json', 'tauri.dev.conf.json'];
    for (let i = 0; i < names.length; i++) {
      if (acceleratorKeys[i] !== false) {
        errors.push(
          `${names[i]} 未设 browserAcceleratorKeys=false：WebView2 会吞掉 F5 / Ctrl+R，刷新快捷键失效`
        );
      }
    }
    if (acceleratorKeys.every((v) => v === false)) {
      notes.push('已禁用 WebView2 浏览器加速键（F5 / Ctrl+R 交回页面快捷键处理）');
    }
  }

  // 11) ui/ 顶层不得有陌生文件：frontendDist 会把整个目录嵌进安装包，
  //     误粘进来的第三方源码会一路装进用户电脑，且可能带许可冲突（见 UI_ALLOWED 注释）。
  //     白名单之外的条目一律报错而不是告警——这类东西漏出去是分发物层面的问题，
  //     打包期不拦就再也没有第二道门。
  if (uiEntries === null) {
    warnings.push('读不到 ui/ 目录内容，跳过前端目录白名单校验');
  } else {
    const strangers = uiEntries.filter((e) => !UI_ALLOWED.includes(e));
    if (strangers.length) {
      errors.push(
        `ui/ 顶层出现白名单之外的文件（${strangers.join('、')}）：`
        + 'frontendDist 会把它嵌进安装包分发出去，确认无误请加进 artifact-check.js 的 UI_ALLOWED，'
        + '否则请移出 ui/'
      );
    } else {
      notes.push(`ui/ 顶层只有已知入口文件与目录（${uiEntries.length} 项）`);
    }
  }

  return { errors, warnings, notes };
}

module.exports = {
  checkArtifacts, fontFaceFamilies,
  MIN_SIZE_MB, FILE_ASSOC_MARK, NOTICES_FILE,
  POSTINSTALL_HOOK_MARK, PREUNINSTALL_HOOK_MARK,
  DOCTYPE_ICON_FILE, DOCTYPE_ICON_RES, DOCTYPE_ICON_DEST, DOCTYPE_ICON_MARK,
  DEFAULT_RESTORE_MARK, BACKUP_KEY_MARK, OPEN_WITH_MARK, OPEN_WITH_CLEAN_MARK,
  INSTALLER_DISPLAY_NAME, NAME_LANG_MARK, NAME_DA_LANG_MARK,
  RESERVED_FONT_NAMES, UI_ALLOWED,
};
