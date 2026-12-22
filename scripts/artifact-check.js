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

/** 独立卸载时才置 1：强制清除应用数据（含 state.json 与 WebView2 数据）。 */
const UNINSTALL_HOOK_MARK = 'StrCpy $DeleteAppDataCheckboxState 1';

/**
 * 升级安装保数据，但尊重用户显式勾选：覆盖安装时安装器的重装页默认先调用旧卸载器，
 * 调用形式是原地执行（`uninstall.exe _?=<安装目录>`，不带 /UPDATE），会弹出确认页，
 * 用户的「删除应用程序数据」勾选由 un.ConfirmLeave 写进 $DeleteAppDataCheckboxState。
 * 钩子规则：/UPDATE 置 0；独立卸载（无 _?= 且 $EXEDIR != $INSTDIR）置 1；
 * 原地升级不重置，保留用户勾选。注意 `0` 必须出现在判断 `_?=` 之后——
 * 若在之前无条件置 0，用户勾选会被吞掉（勾了也不删）；若无条件置 1，升级又会误删
 * （v1.1.1 修过的真实事故）。
 */
const UNINSTALL_GUARD_CLEAR_MARK = 'StrCpy $DeleteAppDataCheckboxState 0';
const UNINSTALL_GUARD_INPLACE_MARK = 'GetOptions} $CMDLINE "_?="';
const UNINSTALL_GUARD_UPDATE_MARK = 'If} $UpdateMode = 1';
const UNINSTALL_GUARD_EXEDIR_MARK = '$EXEDIR != $INSTDIR';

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
 * 分类 ProgID：图片 / 文本代码 / 视频 / 音频各一个，DefaultIcon 指向 Windows 自带的
 * 文件类型图标（与 pngfile / cssfile / WMP11.AssocFile.* 的 DefaultIcon 同源），
 * 这样经「打开方式」设为默认后文件图标仍是系统默认样式，而不是 exe 内嵌的 icon.ico。
 * 为什么不能只靠 Applications\qingmiaoreader.exe：它按 exe 共用、只能放一个图标，
 * 不同文件类型无法区分（放文档图标会让图片也变成文档图标）。
 *
 * 扩展名必须与 ui/js/filetypes.js 的 IMAGE_EXTS / CODE_EXTS / VIDEO_EXTS / AUDIO_EXTS
 * 一致（test-artifact 有对照断言）。钩子要给每个扩展名写 OpenWithProgids 候选：
 * 只有登记了候选，用户从「打开方式」选轻瞄时 Windows 才会把默认程序记到分类 ProgID，
 * 而不是落到 Applications\qingmiaoreader.exe。md/markdown 仍用 Tauri 的
 * QingMiaoReader.Markdown（覆盖其 DefaultIcon 为文本图标，保持既有默认记录可用）。
 */
const CATEGORY_PROGIDS = [
  {
    id: 'QingMiaoReader.Image', desc: '图片文件', icon: 'imageres.dll,-83',
    exts: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif'],
  },
  {
    id: 'QingMiaoReader.Text', desc: '文本文件', icon: 'shell32.dll,-151',
    exts: [
      'py', 'js', 'mjs', 'cjs', 'ts', 'ps1', 'sh', 'bash', 'zsh', 'rs', 'go', 'java',
      'c', 'h', 'cpp', 'cc', 'hpp', 'cs', 'rb', 'php', 'sql', 'kt', 'swift', 'lua', 'r', 'pl',
      'diff', 'patch', 'json', 'yaml', 'yml', 'toml', 'ini', 'xml', 'wxml', 'html', 'htm',
      'css', 'scss', 'less', 'wxss', 'txt', 'rst', 'log', 'env', 'mdx',
    ],
  },
  {
    id: 'QingMiaoReader.Video', desc: '视频文件', icon: 'wmploc.dll,-730',
    exts: ['mp4', 'webm', 'ogv'],
  },
  {
    id: 'QingMiaoReader.Audio', desc: '音频文件', icon: 'wmploc.dll,-732',
    exts: ['mp3', 'm4a', 'wav', 'ogg', 'oga', 'flac'],
  },
];
const TEXT_FILE_ICON = 'shell32.dll,-151';
const MD_ICON_MARK = `WriteRegStr SHELL_CONTEXT "Software\\Classes\\${FILE_ASSOC_MARK}\\DefaultIcon" "" "$WINDIR\\System32\\${TEXT_FILE_ICON}"`;
const catDefaultIconMark = (c) => `WriteRegStr SHELL_CONTEXT "Software\\Classes\\${c.id}\\DefaultIcon" "" "$WINDIR\\System32\\${c.icon}"`;
const catCommandMark = (c) => `WriteRegStr SHELL_CONTEXT "Software\\Classes\\${c.id}\\shell\\open\\command" "" '"$INSTDIR\\qingmiaoreader.exe" "%1"'`;
const catOpenWithMark = (c, ext) => `WriteRegStr SHELL_CONTEXT "Software\\Classes\\.${ext}\\OpenWithProgids" "${c.id}" ""`;
const catOpenWithCleanMark = (c, ext) => `DeleteRegValue SHELL_CONTEXT "Software\\Classes\\.${ext}\\OpenWithProgids" "${c.id}"`;
const catKeyCleanMark = (c) => `DeleteRegKey SHELL_CONTEXT "Software\\Classes\\${c.id}"`;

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

      // 独立卸载才强制清数据；覆盖升级原地调用时保留用户在确认页的勾选。
      // 位置判定（顺序必须为 _?= → /UPDATE → 置 0 → $EXEDIR 判断 → 置 1）：
      // - 置 0 在 `_?=` 判断之前 = 无条件先清零，用户勾选被吞（勾了也不删，171929 前的问题）；
      // - 置 0 不在 /UPDATE 分支里（在 `_?=` 之后、/UPDATE 判断之前）= 同样吞掉勾选；
      // - 置 1 不在 $EXEDIR 判断之后 = 可能无视原地调用强制删除（旧版升级误删数据）。
      const iInplace = hookText.indexOf(UNINSTALL_GUARD_INPLACE_MARK);
      const iUpdate = hookText.indexOf(UNINSTALL_GUARD_UPDATE_MARK);
      const iClear = hookText.indexOf(UNINSTALL_GUARD_CLEAR_MARK);
      const iExedir = hookText.indexOf(UNINSTALL_GUARD_EXEDIR_MARK);
      const iOne = hookText.indexOf(UNINSTALL_HOOK_MARK);
      const hasGuardMarks = iInplace >= 0 && iUpdate >= 0 && iClear >= 0 && iExedir >= 0 && iOne >= 0;
      const guardOrderOk = hasGuardMarks
        && iInplace < iUpdate && iUpdate < iClear
        && iExedir < iOne;
      if (guardOrderOk) {
        notes.push('卸载钩子独立卸载时清数据、原地升级保留用户勾选（覆盖升级默认保留收藏 / 设置 / 阅读位置）');
      } else if (hasGuardMarks) {
        errors.push(
          '卸载钩子三态分支顺序不对（应为 判断 _?= → /UPDATE 分支置 0 → $EXEDIR 判断后置 1）：'
          + '置 0 不在 /UPDATE 分支里会吞掉用户勾选的「删除应用程序数据」，置 1 不在 $EXEDIR 判断后会误删升级数据'
        );
      } else {
        errors.push(
          '卸载钩子缺少升级保护：未区分独立卸载、原地升级与 /UPDATE 更新'
          + '——覆盖安装时旧卸载器会删掉 state.json（收藏夹 / 设置 / 会话）与阅读位置，或无法按勾选删除'
        );
      }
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

    // 5b) 安装钩子必须定义 POSTINSTALL 宏：恢复 .md 默认关联与「打开方式」候选登记
    //     都在这里；缺了宏体，APP_ASSOCIATE 的抢默认行为不会被撤销。
    if (!hookText.includes(POSTINSTALL_HOOK_MARK)) {
      errors.push(
        '安装钩子源文件中未定义 !macro NSIS_HOOK_POSTINSTALL：恢复 .md 默认关联与「打开方式」候选登记不会执行'
      );
    } else {
      notes.push('安装钩子已定义 NSIS_HOOK_POSTINSTALL（恢复 .md 默认关联与「打开方式」候选登记）');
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

    // 5d) 分类 ProgID：DefaultIcon 用系统自带文件图标 + 每个扩展名登记「打开方式」候选 + 卸载清理。
    //     缺任何一环，用户从「打开方式」选轻瞄后记录的仍是按 exe 共用的 Applications ProgID，
    //     图标回退 icon.ico；或卸载后留下指向不存在 ProgID 的候选。
    {
      const missing = [];
      if (!hookText.includes(MD_ICON_MARK)) missing.push('.md 默认图标覆盖');
      for (const c of CATEGORY_PROGIDS) {
        if (!hookText.includes(catDefaultIconMark(c))) missing.push(`${c.id} 系统图标`);
        if (!hookText.includes(catCommandMark(c))) missing.push(`${c.id} 打开命令`);
        if (!hookText.includes(catKeyCleanMark(c))) missing.push(`${c.id} 卸载清理`);
        for (const ext of c.exts) {
          if (!hookText.includes(catOpenWithMark(c, ext))) missing.push(`.${ext} 候选登记`);
          if (!hookText.includes(catOpenWithCleanMark(c, ext))) missing.push(`.${ext} 候选清理`);
        }
      }
      if (missing.length) {
        errors.push(
          `分类 ProgID 配置不完整（缺 ${missing.length} 项：${missing.slice(0, 6).join('、')}${missing.length > 6 ? ' 等' : ''}）：`
          + '文件关联会回退到按 exe 共用的 Applications\\qingmiaoreader.exe，文件图标变成程序图标 icon.ico'
        );
      } else {
        notes.push('分类 ProgID（图片 / 文本代码 / 视频 / 音频）使用系统默认文件图标，并登记「打开方式」候选与卸载清理');
      }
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
  UNINSTALL_HOOK_MARK, UNINSTALL_GUARD_CLEAR_MARK, UNINSTALL_GUARD_INPLACE_MARK, UNINSTALL_GUARD_UPDATE_MARK, UNINSTALL_GUARD_EXEDIR_MARK,
  DEFAULT_RESTORE_MARK, BACKUP_KEY_MARK, OPEN_WITH_MARK, OPEN_WITH_CLEAN_MARK,
  CATEGORY_PROGIDS, TEXT_FILE_ICON, MD_ICON_MARK,
  catDefaultIconMark, catCommandMark, catOpenWithMark, catOpenWithCleanMark, catKeyCleanMark,
  INSTALLER_DISPLAY_NAME, NAME_LANG_MARK, NAME_DA_LANG_MARK,
  RESERVED_FONT_NAMES, UI_ALLOWED,
};
