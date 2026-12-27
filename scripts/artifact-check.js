// 产物断言（纯函数）：输入是已经采集好的事实，输出是错误 / 告警清单。
// 采集（stat / 读 PE 版本 / 读 nsi / 读文本）留在 dist.js，判定全在本文件，
// 于是每个分支都能用普通 node 断言跑，不需要打包一次。
// 踩坑：v0.1.6 同版本重打包把旧版本路径改坏，脚本一路绿灯——产物层必须有断言。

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

/** 随包分发的第三方许可声明文件名（bundle.resources 里的条目）。 */
const NOTICES_FILE = 'THIRD-PARTY-NOTICES.txt';

/**
 * 产品身份锚：tauri.conf.json 的 productName 决定安装目录、卸载登记、开始菜单快捷方式、
 * 安装包文件名与 exe 版本资源的 ProductName / FileDescription。固定为英文名不动，
 * 中文显示名交给安装界面 ^Name / ^NameDA 与「打开方式」FriendlyAppName，
 * 这样中英文版共用同一套安装身份，改显示语言不会连带改安装包名与升级路径。
 */
const PRODUCT_IDENTITY_NAME = 'QingmiaoReader';

/**
 * 安装界面显示名：在 MUI_LANGUAGE 之后 include 的自定义语言文件里覆盖 NSIS 内置字符串，
 * 分别被标题栏 "$(^Name) 安装" 与欢迎 / 许可证 / 完成页的 "$(^NameDA)" 引用。
 */
const INSTALLER_DISPLAY_NAME = '轻瞄阅读器';
const NAME_LANG_MARK = `LangString ^Name \${LANG_SIMPCHINESE} "${INSTALLER_DISPLAY_NAME}"`;
const NAME_DA_LANG_MARK = `LangString ^NameDA \${LANG_SIMPCHINESE} "${INSTALLER_DISPLAY_NAME}"`;

/**
 * Windows「打开方式」/「默认应用」界面显示的应用友好名：写在 Applications\qingmiaoreader.exe，
 * 优先级高于 exe 版本资源的 FileDescription；与 DefaultIcon 同键，图标路径不变，
 * 也不影响 productName / 安装包名 / 安装目录 / 卸载登记，便于按语言切换显示名。
 * 卸载时仅当值完全一致才删，避免误删其它程序写的值。
 */
const FRIENDLY_APP_NAME_MARK = 'WriteRegStr SHELL_CONTEXT "Software\\Classes\\Applications\\qingmiaoreader.exe" "FriendlyAppName" "轻瞄阅读器"';
const FRIENDLY_APP_NAME_CLEAN_MARK = 'ReadRegStr $R5 SHELL_CONTEXT "Software\\Classes\\Applications\\qingmiaoreader.exe" "FriendlyAppName"';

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
 * 随包附带的文件类型图标（src-tauri/icons/filetype/<名>.ico，由
 * scripts/make-filetype-icons.js 生成），每个类别的 DefaultIcon 指向其中一张。
 * 注意：ProgID 没有 DefaultIcon 时，Windows 会回退到 shell\open\command 里 exe 的内嵌图标。
 */
const FILETYPE_ICONS = [
  'code', 'config', 'text', 'markdown', 'image', 'video', 'audio', 'fallback',
  'css', 'json', 'yaml', 'js', 'py', 'java', 'c', 'web', 'pdf', 'mindmap',
];

/** 图标在安装目录里的路径（DefaultIcon 写成 `<路径>,0`）。 */
const filetypeIconPath = (name) => `$INSTDIR\\icons\\filetype\\${name}.ico,0`;
/** bundle.resources 里对应的源路径。 */
const filetypeIconResource = (name) => `icons/filetype/${name}.ico`;

/**
 * 分类 ProgID：通用类别（代码 / 配置 / 文本 / 图片 / 视频 / 音频）与带专属图标的类型
 * （CSS / JSON / YAML / JS / Python / Java / C / 网页 / PDF）各一个，DefaultIcon 指向随包图标，
 * 并登记进各扩展名的 OpenWithProgids——用户从「打开方式」选轻瞄时，Windows 记录的默认
 * ProgID 就是分类 ProgID，图标按类别显示。
 * 约束：Applications\qingmiaoreader.exe 按 exe 共用、只能放一个图标，无法按文件类型区分。
 *
 * 扩展名集合必须与 ui/js/filetypes.js 的 CODE_LANG / IMAGE_EXTS / VIDEO_EXTS / AUDIO_EXTS
 * 一致（test-artifact 有对照断言）。.md / .markdown 也是这里的普通一项：
 * 不用 Tauri 的 fileAssociations（它会抢默认程序、DefaultIcon 写死成 exe）。
 */
const CATEGORY_PROGIDS = [
  {
    id: 'QingMiaoReader.Markdown', desc: 'Markdown 文档', icon: 'markdown',
    exts: ['md', 'markdown'],
  },
  {
    id: 'QingMiaoReader.Code', desc: '代码文件', icon: 'code',
    exts: [
      'ts', 'ps1', 'sh', 'bash', 'zsh', 'rs', 'go', 'cs', 'rb', 'php', 'sql',
      'kt', 'swift', 'lua', 'r', 'pl', 'diff', 'patch',
    ],
  },
  {
    id: 'QingMiaoReader.Config', desc: '配置与标记文件', icon: 'config',
    exts: ['toml', 'ini', 'xml'],
  },
  {
    id: 'QingMiaoReader.Text', desc: '纯文本文件', icon: 'text',
    exts: ['txt', 'rst', 'log', 'env', 'mdx'],
  },
  {
    id: 'QingMiaoReader.Image', desc: '图片文件', icon: 'image',
    exts: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif'],
  },
  {
    id: 'QingMiaoReader.Video', desc: '视频文件', icon: 'video',
    exts: ['mp4', 'webm', 'ogv'],
  },
  {
    id: 'QingMiaoReader.Audio', desc: '音频文件', icon: 'audio',
    exts: ['mp3', 'm4a', 'wav', 'ogg', 'oga', 'flac'],
  },
  {
    id: 'QingMiaoReader.Css', desc: '样式表文件', icon: 'css',
    exts: ['css', 'scss', 'less', 'wxss'],
  },
  {
    id: 'QingMiaoReader.Json', desc: 'JSON 文件', icon: 'json',
    exts: ['json'],
  },
  {
    id: 'QingMiaoReader.Yaml', desc: 'YAML 文件', icon: 'yaml',
    exts: ['yaml', 'yml'],
  },
  {
    id: 'QingMiaoReader.Js', desc: 'JavaScript 文件', icon: 'js',
    exts: ['js', 'mjs', 'cjs'],
  },
  {
    id: 'QingMiaoReader.Py', desc: 'Python 文件', icon: 'py',
    exts: ['py'],
  },
  {
    id: 'QingMiaoReader.Java', desc: 'Java 文件', icon: 'java',
    exts: ['java'],
  },
  {
    id: 'QingMiaoReader.C', desc: 'C / C++ 文件', icon: 'c',
    exts: ['c', 'h', 'cpp', 'cc', 'hpp'],
  },
  {
    id: 'QingMiaoReader.Web', desc: '网页文件', icon: 'web',
    exts: ['html', 'htm', 'wxml'],
  },
  {
    id: 'QingMiaoReader.Pdf', desc: 'PDF 文档', icon: 'pdf',
    exts: ['pdf'],
  },
  {
    id: 'QingMiaoReader.Mind', desc: '脑图（XMind / FreeMind）', icon: 'mindmap',
    exts: ['xmind', 'mm'],
  },
];

const catDefaultIconMark = (c) => `WriteRegStr SHELL_CONTEXT "Software\\Classes\\${c.id}\\DefaultIcon" "" "${filetypeIconPath(c.icon)}"`;
const catCommandMark = (c) => `WriteRegStr SHELL_CONTEXT "Software\\Classes\\${c.id}\\shell\\open\\command" "" '"$INSTDIR\\qingmiaoreader.exe" "%1"'`;
const catOpenWithMark = (c, ext) => `WriteRegStr SHELL_CONTEXT "Software\\Classes\\.${ext}\\OpenWithProgids" "${c.id}" ""`;
const catOpenWithCleanMark = (c, ext) => `DeleteRegValue SHELL_CONTEXT "Software\\Classes\\.${ext}\\OpenWithProgids" "${c.id}"`;
const catKeyCleanMark = (c) => `DeleteRegKey SHELL_CONTEXT "Software\\Classes\\${c.id}"`;

/**
 * 兜底：未列入类别的新文件类型被交给轻瞄时，Windows 把默认程序记在按 exe 共用的
 * Applications 键上，该键没有 DefaultIcon 就回落到 exe 内嵌的眼睛；给它一张通用文件图标。
 */
const FALLBACK_ICON_MARK = `WriteRegStr SHELL_CONTEXT "Software\\Classes\\Applications\\qingmiaoreader.exe\\DefaultIcon" "" "${filetypeIconPath('fallback')}"`;
const FALLBACK_ICON_CLEAN_MARK = 'DeleteRegValue SHELL_CONTEXT "Software\\Classes\\Applications\\qingmiaoreader.exe\\DefaultIcon" ""';

/**
 * <ext>_auto_file 兜底：用户在「打开方式」里直接选 exe 时 Windows 自建的 ProgID，
 * 只有打开命令、没有 DefaultIcon。宏按已知扩展名逐个直读（不枚举 Software\Classes：
 * NSIS 的 EnumRegKey 每次调用都要重开父键，HKLM 下 5000+ 子键会让安装拖到十分钟量级），
 * 只在命令指向本安装时补该扩展名所属类别的图标；HKCU 与 HKLM 都要读（per-machine 安装写 HKLM，
 * 而 auto_file 常在 HKCU）。宏缺失或漏掉某个扩展名，那个类型就会回落成 exe 的眼睛。
 * 调用标记带尾随换行：否则 `..._ICON c` 会被 `..._ICON css` 误匹配而漏检。
 */
const AUTOFILE_ICON_BY_EXT = [
  ...CATEGORY_PROGIDS.flatMap((c) => c.exts.map((e) => [e, c.icon])),
];
const AUTOFILE_EXTS = AUTOFILE_ICON_BY_EXT.map(([e]) => e);
const AUTOFILE_ICON_MACRO_MARK = '!macro QM_AUTOFILE_ICON ';
const AUTOFILE_CLEAN_MACRO_MARK = '!macro QM_AUTOFILE_CLEAN ';
/** 宏体写入的图标路径：<ext>_auto_file 按扩展名所属类别取图标，不是统一 fallback。 */
const AUTOFILE_ICON_BODY_MARK = '$INSTDIR\\icons\\filetype\\${ICON}.ico,0';
/** 旧版本统一写 fallback.ico；卸载必须一并清掉，否则升级后留下指向已删文件的值。 */
const AUTOFILE_CLEAN_LEGACY_MARK = '${OrIf} $R5 == "$INSTDIR\\icons\\filetype\\fallback.ico,0"';
const AUTOFILE_ICON_CALL_MARKS = AUTOFILE_ICON_BY_EXT.map(([e, i]) => `!insertmacro QM_AUTOFILE_ICON ${e} ${i}\n`);
const AUTOFILE_CLEAN_CALL_MARKS = AUTOFILE_ICON_BY_EXT.map(([e, i]) => `!insertmacro QM_AUTOFILE_CLEAN ${e} ${i}\n`);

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
 * 声明 'Source'），修改版沿用保留名会让授权直接终止。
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
 * 任何放进 ui/ 的文件都会装进用户电脑。
 *
 * 踩坑：曾有一个 ComfyUI 的 `server.py`（1224 行，GPL-3.0）被误粘进 `ui/`，
 * 与本项目的 PolyForm Noncommercial 是许可冲突，而打包期没有任何检查能发现它。
 *
 * 白名单只列「已知的入口文件与目录」而不是「已知文件类型」：按扩展名放行挡不住
 * `.py` / `.rs` 这类源码。新增前端文件时必须同步这里。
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
 * @param {string|null} input.productName tauri.conf.json 的 productName；决定安装目录 / 卸载项 / 快捷方式 / exe 属性
 * @param {string|null} input.noticesText THIRD-PARTY-NOTICES.txt 内容；null 表示文件不存在
 * @param {string[]|null} input.resources tauri.conf.json 的 bundle.resources；null 表示读不到
 * @param {string[]|null} input.filetypeIcons src-tauri/icons/filetype/ 下实际存在的 .ico 文件名；null 表示目录读不到
 * @param {string|null} input.cssText     ui/styles.css 内容；null 表示读不到
 * @param {boolean[]|null} input.acceleratorKeys [主配置, dev 配置] 各自的
 *        app.windows[0].browserAcceleratorKeys；null 表示配置读不到，undefined 元素表示漏写
 * @param {string[]|null} input.uiEntries ui/ 顶层的条目名；null 表示读不到
 * @returns {{errors: string[], warnings: string[], notes: string[]}}
 */
function checkArtifacts(input) {
  const {
    version, files = [], sizeMB = null, fileVersion = null,
    nsiText: nsiRaw = null, hookText: hookRaw = null, langText: langRaw = null,
    noticesText: noticesRaw = null, resources = null, productName = null,
    cssText: cssRaw = null, acceleratorKeys = null, uiEntries = null, filetypeIcons = null,
  } = input;
  // Windows 检出（core.autocrlf）读到的文本是 CRLF，而标记按 LF 编写且部分带尾随换行
  // （如 AUTOFILE_ICON_CALL_MARKS），不归一化就会把整套钩子判成缺调用（dist 在 Windows 必挂）。
  const lf = (s) => (typeof s === 'string' ? s.replace(/\r\n?/g, '\n') : s);
  const nsiText = lf(nsiRaw);
  const hookText = lf(hookRaw);
  const langText = lf(langRaw);
  const noticesText = lf(noticesRaw);
  const cssText = lf(cssRaw);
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

    // 5) 安装钩子必须定义 POSTINSTALL 宏：分类 ProgID、候选登记与图标都在这里写。
    if (!hookText.includes(POSTINSTALL_HOOK_MARK)) {
      errors.push(
        '安装钩子源文件中未定义 !macro NSIS_HOOK_POSTINSTALL：分类 ProgID 与「打开方式」候选登记不会执行'
      );
    } else {
      notes.push('安装钩子已定义 NSIS_HOOK_POSTINSTALL（分类 ProgID 与「打开方式」候选登记）');
    }

    // 5b) 分类 ProgID：DefaultIcon 指向随包图标 + 每个扩展名登记「打开方式」候选 + 卸载清理
    //     + 未知类型兜底图标 + 「打开方式」中文友好应用名（FriendlyAppName）。
    //     缺任何一环，用户从「打开方式」选轻瞄后记录的仍是按 exe 共用的 Applications ProgID，
    //     图标回退 icon.ico；或卸载后留下指向不存在 ProgID 的候选。
    {
      const missing = [];
      if (!hookText.includes(FALLBACK_ICON_MARK)) missing.push('Applications 兜底图标');
      if (!hookText.includes(FALLBACK_ICON_CLEAN_MARK)) missing.push('Applications 兜底图标清理');
      if (!hookText.includes(FRIENDLY_APP_NAME_MARK)) missing.push('打开方式友好应用名');
      if (!hookText.includes(FRIENDLY_APP_NAME_CLEAN_MARK)) missing.push('打开方式友好应用名卸载清理');
      if (!hookText.includes(AUTOFILE_ICON_MACRO_MARK)) missing.push('auto_file 兜底宏');
      if (!hookText.includes(AUTOFILE_CLEAN_MACRO_MARK)) missing.push('auto_file 兜底清理宏');
      if (!hookText.includes(AUTOFILE_ICON_BODY_MARK)) missing.push('auto_file 类别图标写入');
      if (!hookText.includes(AUTOFILE_CLEAN_LEGACY_MARK)) missing.push('auto_file 旧兜底图标清理');
      AUTOFILE_ICON_CALL_MARKS.forEach((m, i) => {
        if (!hookText.includes(m)) missing.push(`auto_file 图标调用（${AUTOFILE_EXTS[i]}）`);
      });
      AUTOFILE_CLEAN_CALL_MARKS.forEach((m, i) => {
        if (!hookText.includes(m)) missing.push(`auto_file 图标清理调用（${AUTOFILE_EXTS[i]}）`);
      });
      for (const c of CATEGORY_PROGIDS) {
        if (!hookText.includes(catDefaultIconMark(c))) missing.push(`${c.id} 图标`);
        if (!hookText.includes(catCommandMark(c))) missing.push(`${c.id} 打开命令`);
        if (!hookText.includes(catKeyCleanMark(c))) missing.push(`${c.id} 卸载清理`);
        for (const ext of c.exts) {
          if (!hookText.includes(catOpenWithMark(c, ext))) missing.push(`.${ext} 候选登记`);
          if (!hookText.includes(catOpenWithCleanMark(c, ext))) missing.push(`.${ext} 候选清理`);
        }
      }
      if (missing.length) {
        errors.push(
          `文件类型图标配置不完整（缺 ${missing.length} 项：${missing.slice(0, 6).join('、')}${missing.length > 6 ? ' 等' : ''}）：`
          + '部分类型会回退到 exe 内嵌图标（眼睛），或卸载后留下指向不存在 ProgID 的候选'
        );
      } else {
        notes.push('分类 ProgID 使用随包文件类型图标，并登记「打开方式」候选、兜底图标与卸载清理');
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

  // 6b) 产品身份锚与安装界面显示名：productName 决定安装目录 / 卸载登记 / 快捷方式 /
  //     安装包名 / exe 版本资源，必须固定为英文身份锚；中文显示名由自定义语言文件的
  //     ^Name / ^NameDA 与 5b 的 FriendlyAppName 承担，改显示语言不连带改安装身份。
  if (productName === null) {
    warnings.push('读不到 tauri.conf.json 的 productName，跳过产品身份校验');
  } else if (productName !== PRODUCT_IDENTITY_NAME) {
    errors.push(
      `productName 为「${productName}」：会连带改变安装包名 / 安装目录 / 卸载登记 / 快捷方式 / exe 属性，应固定为「${PRODUCT_IDENTITY_NAME}」；中文显示名请通过 FriendlyAppName 与安装界面语言文件实现`
    );
  } else {
    notes.push(`productName 保持「${PRODUCT_IDENTITY_NAME}」（安装身份锚不变）`);
  }
  if (langText === null) {
    warnings.push('读不到自定义语言文件，跳过安装界面显示名校验');
  } else if (!langText.includes(NAME_LANG_MARK) || !langText.includes(NAME_DA_LANG_MARK)) {
    errors.push(
      `自定义语言文件未把 ^Name / ^NameDA 覆盖为「${INSTALLER_DISPLAY_NAME}」：安装界面会显示 productName`
    );
  } else {
    notes.push(`安装界面显示名为「${INSTALLER_DISPLAY_NAME}」`);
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

  // 7b) 文件类型图标必须真的随包：钩子的 DefaultIcon 指向 $INSTDIR\icons\filetype\<名>.ico，
  //     缺文件或没进包时安装后才会暴露。三处都要对：磁盘上有文件、
  //     bundle.resources 声明了、生成的 installer.nsi 里有 File 指令。
  {
    const names = FILETYPE_ICONS.map((n) => `${n}.ico`);
    const missingOnDisk = filetypeIcons === null
      ? null
      : names.filter((n) => !filetypeIcons.includes(n));
    const missingInConf = resources === null
      ? null
      : FILETYPE_ICONS.filter((n) => !resources.includes(filetypeIconResource(n)));
    // Tauri 生成的 File 指令里源路径用反斜杠，统一成正斜杠再比对
    const nsiFlat = nsiText === null ? null : nsiText.replace(/\\/g, '/');
    const missingInNsi = nsiFlat === null
      ? null
      : FILETYPE_ICONS.filter((n) => !nsiFlat.includes(filetypeIconResource(n)));
    const problems = [];
    if (missingOnDisk === null) warnings.push('读不到 src-tauri/icons/filetype/，跳过图标文件存在性校验');
    else if (missingOnDisk.length) problems.push(`磁盘缺少 ${missingOnDisk.join('、')}`);
    if (missingInConf && missingInConf.length) problems.push(`bundle.resources 未声明 ${missingInConf.map(filetypeIconResource).join('、')}`);
    if (missingInNsi && missingInNsi.length) problems.push(`installer.nsi 中没有 ${missingInNsi.map(filetypeIconResource).join('、')} 的 File 指令`);
    if (problems.length) {
      errors.push(`文件类型图标未随包（${problems.join('；')}）：安装后这些类型的图标会回退成 exe 内嵌的眼睛图标`);
    } else if (missingOnDisk && missingInConf && missingInNsi) {
      notes.push(`${names.length} 个文件类型图标已随包（${names.join(' / ')}）`);
    }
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
  MIN_SIZE_MB, NOTICES_FILE,
  POSTINSTALL_HOOK_MARK, PREUNINSTALL_HOOK_MARK,
  UNINSTALL_HOOK_MARK, UNINSTALL_GUARD_CLEAR_MARK, UNINSTALL_GUARD_INPLACE_MARK, UNINSTALL_GUARD_UPDATE_MARK, UNINSTALL_GUARD_EXEDIR_MARK,
  CATEGORY_PROGIDS, FILETYPE_ICONS,
  FALLBACK_ICON_MARK, FALLBACK_ICON_CLEAN_MARK,
  AUTOFILE_ICON_MACRO_MARK, AUTOFILE_CLEAN_MACRO_MARK,
  AUTOFILE_ICON_BODY_MARK, AUTOFILE_CLEAN_LEGACY_MARK, AUTOFILE_ICON_BY_EXT,
  AUTOFILE_ICON_CALL_MARKS, AUTOFILE_CLEAN_CALL_MARKS, AUTOFILE_EXTS,
  filetypeIconPath, filetypeIconResource,
  catDefaultIconMark, catCommandMark, catOpenWithMark, catOpenWithCleanMark, catKeyCleanMark,
  INSTALLER_DISPLAY_NAME, PRODUCT_IDENTITY_NAME, NAME_LANG_MARK, NAME_DA_LANG_MARK,
  FRIENDLY_APP_NAME_MARK, FRIENDLY_APP_NAME_CLEAN_MARK,
  RESERVED_FONT_NAMES, UI_ALLOWED,
};
