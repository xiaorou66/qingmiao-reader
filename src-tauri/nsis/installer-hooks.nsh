; NSIS 安装界面字体。
; 这段必须在 MUI_LANGUAGE 展开之前被 include（Tauri 模板在文件顶部 !include installerHooks），
; 因为 MUI2 的 CreateFont 用的是 ^Font / ^FontSize，定义太晚就不会生效，会回落到系统默认宋体。
; 语言 ID 用 0（当前语言，即 SimpChinese），与 Tauri 生成脚本里的写法一致。
LangString ^Font 0 "Microsoft YaHei"
LangString ^FontSize 0 "10"

; ── 显示名（中文版）────────────────────────────────────────────────────
; 用户可见的安装器名称统一引用此常量（语言文件与本文件宏）；productName 是安装身份锚
; （安装目录 / 卸载键 / 安装包名 / exe 名），不随显示语言改，做英文版时只换这里。
!define QM_APP_NAME "轻瞄阅读器"

; 只覆写卸载登记的 Publisher 显示值。不配 bundle.publisher：它会改 MANUFACTURER 与
; Software\<厂商>\QingmiaoReader 键，而老版本升级靠该键找旧安装目录，改了「卸载前安装」会找不到。
!define QM_PUBLISHER "maxiarou"

; 下面几个宏在展开点才用到模板的 shortcuts.nsh / shell.nsh，只能被展开在它们 include 之后。
Var QmShortcutMatches
Var QmShortcutTarget
Var QmShortcutState

; 读快捷方式的目标路径，结果放进 OUTVAR（读不到时为空串）。
; 和 shell.nsh 的 IsShortcutTarget 一样用 $0-$2 寄存器，调用方不要依赖它们的值。
!macro QM_GET_SHORTCUT_TARGET SHORTCUT OUTVAR
  StrCpy ${OUTVAR} ""
  !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r0 ""
  ${If} $0 P<> 0
    ${IUnknown::QueryInterface} $0 '("${IID_IPersistFile}", .r1)'
    ${If} $1 P<> 0
      ${IPersistFile::Load} $1 '("${SHORTCUT}", ${STGM_READ})'
      System::Alloc ${MAX_PATH}
      Pop $2
      ${IShellLink::GetPath} $0 '(.r2, ${MAX_PATH}, 0, ${SLGP_RAWPATH})'
      StrCpy ${OUTVAR} $2
      System::Free $2
      ${IUnknown::Release} $1 ""
    ${EndIf}
    ${IUnknown::Release} $0 ""
  ${EndIf}
!macroend

; 把模板按身份名（${PRODUCTNAME}.lnk）建的英文快捷方式迁成显示名（${QM_APP_NAME}.lnk）。
; 不直接 Rename：开始菜单按 .lnk 路径索引，改名会留下点不开的失效缓存项。
; 仅当英文项确指本安装 exe 才处理；中文名已存在时按目标分三种：
;   本安装 exe → 只删英文重复项；
;   已失效路径或其它目录的 qingmiaoreader.exe（旧安装残留）→ 删旧建新；
;   其它仍存在的程序 → 视为用户自建，不覆盖，保留英文项。
; 勿退回「看到中文名文件就删英文项」的写法：失效的旧中文项会顶掉刚建的有效快捷方式（2026-12-28）。
!macro QM_MIGRATE_SHORTCUT DIR
  !insertmacro IsShortcutTarget "${DIR}\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
  Pop $QmShortcutMatches
  ${If} $QmShortcutMatches == 1
    StrCpy $QmShortcutTarget ""
    ${If} ${FileExists} "${DIR}\${QM_APP_NAME}.lnk"
      !insertmacro QM_GET_SHORTCUT_TARGET "${DIR}\${QM_APP_NAME}.lnk" $QmShortcutTarget
    ${EndIf}

    ; 0 = 需要新建中文快捷方式；1 = 中文项已是本安装的有效快捷方式；2 = 同名文件属于别的程序
    StrCpy $QmShortcutState 0
    ${If} ${FileExists} "${DIR}\${QM_APP_NAME}.lnk"
      ${If} $QmShortcutTarget == "$INSTDIR\${MAINBINARYNAME}.exe"
        StrCpy $QmShortcutState 1
      ${ElseIf} ${FileExists} "$QmShortcutTarget"
        ; 注意参数顺序：FileFunc 的 GetFileName 是 (路径, 输出变量)。
        ${GetFileName} "$QmShortcutTarget" $0
        ${If} $0 != "${MAINBINARYNAME}.exe"
          StrCpy $QmShortcutState 2
        ${EndIf}
      ${EndIf}
    ${EndIf}

    ${If} $QmShortcutState == 1
      Delete "${DIR}\${PRODUCTNAME}.lnk"
    ${ElseIf} $QmShortcutState == 0
      ${If} ${FileExists} "${DIR}\${QM_APP_NAME}.lnk"
        Delete "${DIR}\${QM_APP_NAME}.lnk"
      ${EndIf}
      CreateShortcut "${DIR}\${QM_APP_NAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "${DIR}\${QM_APP_NAME}.lnk"
      ${If} ${FileExists} "${DIR}\${QM_APP_NAME}.lnk"
        Delete "${DIR}\${PRODUCTNAME}.lnk"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

; 卸载补删中文显示名快捷方式：模板只按身份名删 ${PRODUCTNAME}.lnk；目标一致才删，防误删。
!macro QM_DELETE_SHORTCUT DIR
  !insertmacro IsShortcutTarget "${DIR}\${QM_APP_NAME}.lnk" "$INSTDIR\qingmiaoreader.exe"
  Pop $QmShortcutMatches
  ${If} $QmShortcutMatches == 1
    !insertmacro UnpinShortcut "${DIR}\${QM_APP_NAME}.lnk"
    Delete "${DIR}\${QM_APP_NAME}.lnk"
  ${EndIf}
!macroend

; 完成页的「创建桌面快捷方式」是点击完成时才回调模板的 CreateOrUpdateDesktopShortcut，
; 那时 POSTINSTALL 钩子已执行完，所以换掉回调函数：先让模板建，再立刻迁成中文名。
!macro NSIS_HOOK_PREFINISHPAGE
  !undef MUI_FINISHPAGE_SHOWREADME_FUNCTION
  !define MUI_FINISHPAGE_SHOWREADME_FUNCTION QmCreateOrUpdateDesktopShortcut

  Function QmCreateOrUpdateDesktopShortcut
    Call CreateOrUpdateDesktopShortcut
    !insertmacro QM_MIGRATE_SHORTCUT "$DESKTOP"
    ; 桌面快捷方式是在完成页点击「完成」时才新建的，补一次外壳通知让图标立刻出现。
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  FunctionEnd
!macroend

; ── 文件关联与文件图标 ────────────────────────────────────────────────
;
; 默认程序由用户自己选，轻瞄只登记为「打开方式」候选；设为默认后文件图标按类别显示。
;
; 随包附带 17 个类别图标（scripts/make-filetype-icons.js 生成，装到
; $INSTDIR\icons\filetype\），每个 ProgID 的 DefaultIcon 指向其中一张；
; fallback.ico 给未列入类别的新类型兜底。
; 注意：ProgID 没有 DefaultIcon 时，Windows 会回退到 shell\open\command 里 exe 的内嵌图标。
;
; 每个类别注册专属 ProgID 并登记进各扩展名的 OpenWithProgids：
; Applications\qingmiaoreader.exe 按 exe 共用、只能带一个 DefaultIcon，无法按文件类型区分。
;
; <ext>_auto_file（用户在「打开方式」里直接选 exe 时 Windows 自建的 ProgID）同样没有
; DefaultIcon，由 QM_AUTOFILE_ICON 按已知扩展名逐个直读补上该扩展名所属类别的图标。
;
; 所有类型（含 .md / .markdown）都由本钩子自建 ProgID，不用 Tauri 的 fileAssociations：
; 它的 APP_ASSOCIATE 会抢默认程序、DefaultIcon 写死成 exe，为它写的补偿逻辑是长期维护负担。
; 用 SHELL_CONTEXT 而不是 SHCTX：固定 currentUser 安装，文件关联统一落到 HKCU。
;
; 已知限制（无法通过注册表消除）：大图标及以上视图里，图片与音视频显示缩略图，
;   右下角会叠加「默认打开程序」的角标，取的是 shell\open\command 里的 exe 图标。
;   任何程序被设为默认都会这样（交给 PotPlayer 就是 PotPlayer 的图标）。

; ── <ext>_auto_file 兜底图标 ───────────────────────────────────────────
; 用户在「打开方式」里直接选 exe 时，Windows 自建 <ext>_auto_file 作为 ProgID：
; 只有打开命令、没有 DefaultIcon，图标回落到 exe 内嵌图标。
; 条件写入：只有打开命令正是本安装的 exe 才补，别的程序建的同名键不动。
; 图标用该扩展名所属类别的那张（ICON 参数）；未列入 67 个的类型由 Applications 键的 fallback 兜底。
; 按已知扩展名逐个直读，不枚举 Software\Classes：NSIS 的 EnumRegKey 每次调用
; 都要重开一次父键，HKLM 下 5000+ 个子键会把安装拖到十分钟量级。
!macro QM_AUTOFILE_ICON EXT ICON
  ClearErrors
  ReadRegStr $R5 HKCU "Software\Classes\${EXT}_auto_file\shell\open\command" ""
  ${If} $R5 == '"$INSTDIR\qingmiaoreader.exe" "%1"'
    WriteRegStr HKCU "Software\Classes\${EXT}_auto_file\DefaultIcon" "" "$INSTDIR\icons\filetype\${ICON}.ico,0"
  ${EndIf}
  ClearErrors
  ReadRegStr $R5 HKLM "Software\Classes\${EXT}_auto_file\shell\open\command" ""
  ${If} $R5 == '"$INSTDIR\qingmiaoreader.exe" "%1"'
    WriteRegStr HKLM "Software\Classes\${EXT}_auto_file\DefaultIcon" "" "$INSTDIR\icons\filetype\${ICON}.ico,0"
  ${EndIf}
  ClearErrors
!macroend

; 卸载：只删本安装补的 DefaultIcon（值完全一致才删），<ext>_auto_file 键本身留给 Windows。
; 旧版本统一写的是 fallback.ico，升级后卸载要一并清掉，否则留下指向已删文件的值。
!macro QM_AUTOFILE_CLEAN EXT ICON
  ClearErrors
  ReadRegStr $R5 HKCU "Software\Classes\${EXT}_auto_file\DefaultIcon" ""
  ${If} $R5 == "$INSTDIR\icons\filetype\${ICON}.ico,0"
  ${OrIf} $R5 == "$INSTDIR\icons\filetype\fallback.ico,0"
    DeleteRegKey HKCU "Software\Classes\${EXT}_auto_file\DefaultIcon"
  ${EndIf}
  ClearErrors
  ReadRegStr $R5 HKLM "Software\Classes\${EXT}_auto_file\DefaultIcon" ""
  ${If} $R5 == "$INSTDIR\icons\filetype\${ICON}.ico,0"
  ${OrIf} $R5 == "$INSTDIR\icons\filetype\fallback.ico,0"
    DeleteRegKey HKLM "Software\Classes\${EXT}_auto_file\DefaultIcon"
  ${EndIf}
  ClearErrors
!macroend

; 卸载：仅当扩展名键的 (Default) 无名值仍精确指向本安装的分类 ProgID 时清掉它。
; 用户把轻瞄设为默认后，Windows 可能把 HKCU\Software\Classes\.md 的 (Default) 写成
; QingMiaoReader.Markdown；只清这一条自己留下的登记，绝不碰其它程序的值，也不改
; 受哈希保护的 HKCU\...\FileExts\.md\UserChoice（重装后默认复活属系统机制限制）。
!macro QM_CLEAR_EXT_DEFAULT EXT PROGID
  ClearErrors
  ReadRegStr $R5 SHELL_CONTEXT "Software\Classes\.${EXT}" ""
  ${If} $R5 == "${PROGID}"
    DeleteRegValue SHELL_CONTEXT "Software\Classes\.${EXT}" ""
  ${EndIf}
  ClearErrors
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; 1) 分类 ProgID：每个类别一张随包图标 + 打开命令（.md / .markdown 与其它类型完全同构）。
  ;    约束：DefaultIcon 挂在 ProgID 上、一个 ProgID 只能有一张图标，
  ;    所以按语言显示不同图标必须按语言拆 ProgID。

  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Markdown" "" "Markdown 文档"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Markdown\DefaultIcon" "" "$INSTDIR\icons\filetype\markdown.ico,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Markdown\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Markdown\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Code" "" "代码文件"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Code\DefaultIcon" "" "$INSTDIR\icons\filetype\code.ico,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Code\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Code\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Config" "" "配置与标记文件"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Config\DefaultIcon" "" "$INSTDIR\icons\filetype\config.ico,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Config\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Config\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Text" "" "纯文本文件"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Text\DefaultIcon" "" "$INSTDIR\icons\filetype\text.ico,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Text\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Text\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Image" "" "图片文件"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Image\DefaultIcon" "" "$INSTDIR\icons\filetype\image.ico,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Image\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Image\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Video" "" "视频文件"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Video\DefaultIcon" "" "$INSTDIR\icons\filetype\video.ico,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Video\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Video\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Audio" "" "音频文件"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Audio\DefaultIcon" "" "$INSTDIR\icons\filetype\audio.ico,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Audio\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Audio\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Css" "" "样式表文件"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Css\DefaultIcon" "" "$INSTDIR\icons\filetype\css.ico,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Css\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Css\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Json" "" "JSON 文件"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Json\DefaultIcon" "" "$INSTDIR\icons\filetype\json.ico,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Json\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Json\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Yaml" "" "YAML 文件"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Yaml\DefaultIcon" "" "$INSTDIR\icons\filetype\yaml.ico,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Yaml\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Yaml\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Js" "" "JavaScript 文件"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Js\DefaultIcon" "" "$INSTDIR\icons\filetype\js.ico,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Js\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Js\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Py" "" "Python 文件"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Py\DefaultIcon" "" "$INSTDIR\icons\filetype\py.ico,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Py\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Py\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Java" "" "Java 文件"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Java\DefaultIcon" "" "$INSTDIR\icons\filetype\java.ico,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Java\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Java\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.C" "" "C / C++ 文件"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.C\DefaultIcon" "" "$INSTDIR\icons\filetype\c.ico,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.C\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.C\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Web" "" "网页文件"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Web\DefaultIcon" "" "$INSTDIR\icons\filetype\web.ico,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Web\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Web\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Pdf" "" "PDF 文档"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Pdf\DefaultIcon" "" "$INSTDIR\icons\filetype\pdf.ico,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Pdf\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Pdf\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Mind" "" "脑图（XMind / FreeMind）"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Mind\DefaultIcon" "" "$INSTDIR\icons\filetype\mindmap.ico,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Mind\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Mind\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  ; 2) 各扩展名的「打开方式」候选登记（默认程序仍由用户自己选）。
  ; QingMiaoReader.Markdown
  WriteRegStr SHELL_CONTEXT "Software\Classes\.md\OpenWithProgids" "QingMiaoReader.Markdown" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.markdown\OpenWithProgids" "QingMiaoReader.Markdown" ""
  ; QingMiaoReader.Code
  WriteRegStr SHELL_CONTEXT "Software\Classes\.ts\OpenWithProgids" "QingMiaoReader.Code" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.ps1\OpenWithProgids" "QingMiaoReader.Code" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.sh\OpenWithProgids" "QingMiaoReader.Code" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.bash\OpenWithProgids" "QingMiaoReader.Code" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.zsh\OpenWithProgids" "QingMiaoReader.Code" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.rs\OpenWithProgids" "QingMiaoReader.Code" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.go\OpenWithProgids" "QingMiaoReader.Code" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.cs\OpenWithProgids" "QingMiaoReader.Code" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.rb\OpenWithProgids" "QingMiaoReader.Code" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.php\OpenWithProgids" "QingMiaoReader.Code" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.sql\OpenWithProgids" "QingMiaoReader.Code" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.kt\OpenWithProgids" "QingMiaoReader.Code" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.swift\OpenWithProgids" "QingMiaoReader.Code" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.lua\OpenWithProgids" "QingMiaoReader.Code" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.r\OpenWithProgids" "QingMiaoReader.Code" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.pl\OpenWithProgids" "QingMiaoReader.Code" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.diff\OpenWithProgids" "QingMiaoReader.Code" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.patch\OpenWithProgids" "QingMiaoReader.Code" ""
  ; QingMiaoReader.Config
  WriteRegStr SHELL_CONTEXT "Software\Classes\.toml\OpenWithProgids" "QingMiaoReader.Config" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.ini\OpenWithProgids" "QingMiaoReader.Config" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.xml\OpenWithProgids" "QingMiaoReader.Config" ""
  ; QingMiaoReader.Text
  WriteRegStr SHELL_CONTEXT "Software\Classes\.txt\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.rst\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.log\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.env\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.mdx\OpenWithProgids" "QingMiaoReader.Text" ""
  ; QingMiaoReader.Image
  WriteRegStr SHELL_CONTEXT "Software\Classes\.png\OpenWithProgids" "QingMiaoReader.Image" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.jpg\OpenWithProgids" "QingMiaoReader.Image" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.jpeg\OpenWithProgids" "QingMiaoReader.Image" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.gif\OpenWithProgids" "QingMiaoReader.Image" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.webp\OpenWithProgids" "QingMiaoReader.Image" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.svg\OpenWithProgids" "QingMiaoReader.Image" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.bmp\OpenWithProgids" "QingMiaoReader.Image" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.ico\OpenWithProgids" "QingMiaoReader.Image" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.avif\OpenWithProgids" "QingMiaoReader.Image" ""
  ; QingMiaoReader.Video
  WriteRegStr SHELL_CONTEXT "Software\Classes\.mp4\OpenWithProgids" "QingMiaoReader.Video" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.webm\OpenWithProgids" "QingMiaoReader.Video" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.ogv\OpenWithProgids" "QingMiaoReader.Video" ""
  ; QingMiaoReader.Audio
  WriteRegStr SHELL_CONTEXT "Software\Classes\.mp3\OpenWithProgids" "QingMiaoReader.Audio" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.m4a\OpenWithProgids" "QingMiaoReader.Audio" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.wav\OpenWithProgids" "QingMiaoReader.Audio" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.ogg\OpenWithProgids" "QingMiaoReader.Audio" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.oga\OpenWithProgids" "QingMiaoReader.Audio" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.flac\OpenWithProgids" "QingMiaoReader.Audio" ""
  ; QingMiaoReader.Css
  WriteRegStr SHELL_CONTEXT "Software\Classes\.css\OpenWithProgids" "QingMiaoReader.Css" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.scss\OpenWithProgids" "QingMiaoReader.Css" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.less\OpenWithProgids" "QingMiaoReader.Css" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.wxss\OpenWithProgids" "QingMiaoReader.Css" ""
  ; QingMiaoReader.Json
  WriteRegStr SHELL_CONTEXT "Software\Classes\.json\OpenWithProgids" "QingMiaoReader.Json" ""
  ; QingMiaoReader.Yaml
  WriteRegStr SHELL_CONTEXT "Software\Classes\.yaml\OpenWithProgids" "QingMiaoReader.Yaml" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.yml\OpenWithProgids" "QingMiaoReader.Yaml" ""
  ; QingMiaoReader.Js
  WriteRegStr SHELL_CONTEXT "Software\Classes\.js\OpenWithProgids" "QingMiaoReader.Js" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.mjs\OpenWithProgids" "QingMiaoReader.Js" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.cjs\OpenWithProgids" "QingMiaoReader.Js" ""
  ; QingMiaoReader.Py
  WriteRegStr SHELL_CONTEXT "Software\Classes\.py\OpenWithProgids" "QingMiaoReader.Py" ""
  ; QingMiaoReader.Java
  WriteRegStr SHELL_CONTEXT "Software\Classes\.java\OpenWithProgids" "QingMiaoReader.Java" ""
  ; QingMiaoReader.C
  WriteRegStr SHELL_CONTEXT "Software\Classes\.c\OpenWithProgids" "QingMiaoReader.C" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.h\OpenWithProgids" "QingMiaoReader.C" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.cpp\OpenWithProgids" "QingMiaoReader.C" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.cc\OpenWithProgids" "QingMiaoReader.C" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.hpp\OpenWithProgids" "QingMiaoReader.C" ""
  ; QingMiaoReader.Web
  WriteRegStr SHELL_CONTEXT "Software\Classes\.html\OpenWithProgids" "QingMiaoReader.Web" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.htm\OpenWithProgids" "QingMiaoReader.Web" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.wxml\OpenWithProgids" "QingMiaoReader.Web" ""
  ; QingMiaoReader.Pdf
  WriteRegStr SHELL_CONTEXT "Software\Classes\.pdf\OpenWithProgids" "QingMiaoReader.Pdf" ""
  ; QingMiaoReader.Mind
  WriteRegStr SHELL_CONTEXT "Software\Classes\.xmind\OpenWithProgids" "QingMiaoReader.Mind" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.mm\OpenWithProgids" "QingMiaoReader.Mind" ""

  ; 3) 兜底：未列入上述类别的新类型被交给轻瞄时，Windows 把默认程序记在按 exe 共用的
  ;    Applications\qingmiaoreader.exe 上，该键没有 DefaultIcon；这里给它一张通用文件图标。
  ;    同时写 FriendlyAppName：Win11「打开方式」/「默认应用」界面优先读它作为应用显示名，
  ;    优先级高于 exe 版本资源的 FileDescription，双保险避免显示英文名。
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\qingmiaoreader.exe\DefaultIcon" "" "$INSTDIR\icons\filetype\fallback.ico,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\qingmiaoreader.exe" "FriendlyAppName" "${QM_APP_NAME}"

  ; 4) 类别图标补给 <ext>_auto_file（Win11 右键菜单不枚举 OpenWithProgids，用户只能选到裸 exe，
  ;    这条是主路径）。已知扩展名逐个处理，两个 hive 都读：per-machine 安装写 HKLM，auto_file 常在 HKCU。
  !insertmacro QM_AUTOFILE_ICON ts code
  !insertmacro QM_AUTOFILE_ICON ps1 code
  !insertmacro QM_AUTOFILE_ICON sh code
  !insertmacro QM_AUTOFILE_ICON bash code
  !insertmacro QM_AUTOFILE_ICON zsh code
  !insertmacro QM_AUTOFILE_ICON rs code
  !insertmacro QM_AUTOFILE_ICON go code
  !insertmacro QM_AUTOFILE_ICON cs code
  !insertmacro QM_AUTOFILE_ICON rb code
  !insertmacro QM_AUTOFILE_ICON php code
  !insertmacro QM_AUTOFILE_ICON sql code
  !insertmacro QM_AUTOFILE_ICON kt code
  !insertmacro QM_AUTOFILE_ICON swift code
  !insertmacro QM_AUTOFILE_ICON lua code
  !insertmacro QM_AUTOFILE_ICON r code
  !insertmacro QM_AUTOFILE_ICON pl code
  !insertmacro QM_AUTOFILE_ICON diff code
  !insertmacro QM_AUTOFILE_ICON patch code
  !insertmacro QM_AUTOFILE_ICON toml config
  !insertmacro QM_AUTOFILE_ICON ini config
  !insertmacro QM_AUTOFILE_ICON xml config
  !insertmacro QM_AUTOFILE_ICON txt text
  !insertmacro QM_AUTOFILE_ICON rst text
  !insertmacro QM_AUTOFILE_ICON log text
  !insertmacro QM_AUTOFILE_ICON env text
  !insertmacro QM_AUTOFILE_ICON mdx text
  !insertmacro QM_AUTOFILE_ICON png image
  !insertmacro QM_AUTOFILE_ICON jpg image
  !insertmacro QM_AUTOFILE_ICON jpeg image
  !insertmacro QM_AUTOFILE_ICON gif image
  !insertmacro QM_AUTOFILE_ICON webp image
  !insertmacro QM_AUTOFILE_ICON svg image
  !insertmacro QM_AUTOFILE_ICON bmp image
  !insertmacro QM_AUTOFILE_ICON ico image
  !insertmacro QM_AUTOFILE_ICON avif image
  !insertmacro QM_AUTOFILE_ICON mp4 video
  !insertmacro QM_AUTOFILE_ICON webm video
  !insertmacro QM_AUTOFILE_ICON ogv video
  !insertmacro QM_AUTOFILE_ICON mp3 audio
  !insertmacro QM_AUTOFILE_ICON m4a audio
  !insertmacro QM_AUTOFILE_ICON wav audio
  !insertmacro QM_AUTOFILE_ICON ogg audio
  !insertmacro QM_AUTOFILE_ICON oga audio
  !insertmacro QM_AUTOFILE_ICON flac audio
  !insertmacro QM_AUTOFILE_ICON css css
  !insertmacro QM_AUTOFILE_ICON scss css
  !insertmacro QM_AUTOFILE_ICON less css
  !insertmacro QM_AUTOFILE_ICON wxss css
  !insertmacro QM_AUTOFILE_ICON json json
  !insertmacro QM_AUTOFILE_ICON yaml yaml
  !insertmacro QM_AUTOFILE_ICON yml yaml
  !insertmacro QM_AUTOFILE_ICON js js
  !insertmacro QM_AUTOFILE_ICON mjs js
  !insertmacro QM_AUTOFILE_ICON cjs js
  !insertmacro QM_AUTOFILE_ICON py py
  !insertmacro QM_AUTOFILE_ICON java java
  !insertmacro QM_AUTOFILE_ICON c c
  !insertmacro QM_AUTOFILE_ICON h c
  !insertmacro QM_AUTOFILE_ICON cpp c
  !insertmacro QM_AUTOFILE_ICON cc c
  !insertmacro QM_AUTOFILE_ICON hpp c
  !insertmacro QM_AUTOFILE_ICON html web
  !insertmacro QM_AUTOFILE_ICON htm web
  !insertmacro QM_AUTOFILE_ICON wxml web
  !insertmacro QM_AUTOFILE_ICON md markdown
  !insertmacro QM_AUTOFILE_ICON markdown markdown
  !insertmacro QM_AUTOFILE_ICON pdf pdf
  !insertmacro QM_AUTOFILE_ICON xmind mindmap
  !insertmacro QM_AUTOFILE_ICON mm mindmap

  ; 6) 显示名统一：模板按身份名建的快捷方式迁成显示名；卸载列表显示名 / 发布者覆写为显示值。
  ;    DisplayName / Publisher 只覆写显示值，卸载键名与升级检测仍按身份锚。
  ;    完成页新建的桌面快捷方式在 POSTINSTALL 之后才出现，由 PREFINISHPAGE 的回调函数补迁。
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayName" "${QM_APP_NAME}"
  WriteRegStr SHCTX "${UNINSTKEY}" "Publisher" "${QM_PUBLISHER}"
  !insertmacro QM_MIGRATE_SHORTCUT "$SMPROGRAMS"
  !insertmacro QM_MIGRATE_SHORTCUT "$DESKTOP"

  ; 7) SHCNE_ASSOCCHANGED = 0x08000000；后两个参数是 PIDL 与名称，本节场景无意义，传 0。
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

; ── 卸载 ──────────────────────────────────────────────────────────────
; Tauri 2.13 卸载器内置「删除应用程序数据」，会删掉
;   $APPDATA\com.qingmiaoreader.app       （state.json 最近打开路径/标签/设置/收藏夹、window.json、logs/）
;   $LOCALAPPDATA\com.qingmiaoreader.app  （WebView2 用户数据，含 localStorage 里的阅读位置）
; 该复选框默认不勾选；这里按安装方式设置 $DeleteAppDataCheckboxState（见下）。
; 更新模式（/UPDATE）下内置块本身会跳过，不会误删升级用户的数据。
!macro NSIS_HOOK_PREUNINSTALL
  ; 应用数据（state.json：最近打开 / 标签 / 收藏 / 设置，window.json，logs，WebView2 阅读位置）
  ; 是否删除只由卸载确认页的「删除应用程序数据」勾选框决定：模板的 un.ConfirmLeave 把勾选状态
  ; 写进 $DeleteAppDataCheckboxState（默认未勾 = 0 = 保留）。独立卸载与覆盖安装都按勾选，
  ; 钩子不再强制置 1（2026-12-28 改：此前独立卸载无论勾不勾都删，用户不勾也会丢数据）。
  ; 唯一强制的是 /UPDATE 更新路径：一律保留（置 0），防更新器误删。
  ; 注意：置 0 必须只在 /UPDATE 分支内——写在判断外会无条件清零，吞掉用户勾选（勾了也不删）。
  ${If} $UpdateMode = 1
    StrCpy $DeleteAppDataCheckboxState 0
  ${EndIf}

  ; 清理分类 ProgID 与对应「打开方式」候选：不清理的话，卸载后「打开方式」里会留下
  ; 指向不存在程序的幽灵项。
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.Markdown"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.Code"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.Config"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.Text"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.Image"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.Video"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.Audio"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.Css"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.Json"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.Yaml"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.Js"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.Py"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.Java"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.C"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.Web"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.Pdf"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.Mind"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.md\OpenWithProgids" "QingMiaoReader.Markdown"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.markdown\OpenWithProgids" "QingMiaoReader.Markdown"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.ts\OpenWithProgids" "QingMiaoReader.Code"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.ps1\OpenWithProgids" "QingMiaoReader.Code"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.sh\OpenWithProgids" "QingMiaoReader.Code"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.bash\OpenWithProgids" "QingMiaoReader.Code"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.zsh\OpenWithProgids" "QingMiaoReader.Code"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.rs\OpenWithProgids" "QingMiaoReader.Code"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.go\OpenWithProgids" "QingMiaoReader.Code"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.cs\OpenWithProgids" "QingMiaoReader.Code"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.rb\OpenWithProgids" "QingMiaoReader.Code"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.php\OpenWithProgids" "QingMiaoReader.Code"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.sql\OpenWithProgids" "QingMiaoReader.Code"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.kt\OpenWithProgids" "QingMiaoReader.Code"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.swift\OpenWithProgids" "QingMiaoReader.Code"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.lua\OpenWithProgids" "QingMiaoReader.Code"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.r\OpenWithProgids" "QingMiaoReader.Code"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.pl\OpenWithProgids" "QingMiaoReader.Code"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.diff\OpenWithProgids" "QingMiaoReader.Code"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.patch\OpenWithProgids" "QingMiaoReader.Code"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.toml\OpenWithProgids" "QingMiaoReader.Config"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.ini\OpenWithProgids" "QingMiaoReader.Config"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.xml\OpenWithProgids" "QingMiaoReader.Config"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.txt\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.rst\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.log\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.env\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.mdx\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.png\OpenWithProgids" "QingMiaoReader.Image"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.jpg\OpenWithProgids" "QingMiaoReader.Image"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.jpeg\OpenWithProgids" "QingMiaoReader.Image"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.gif\OpenWithProgids" "QingMiaoReader.Image"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.webp\OpenWithProgids" "QingMiaoReader.Image"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.svg\OpenWithProgids" "QingMiaoReader.Image"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.bmp\OpenWithProgids" "QingMiaoReader.Image"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.ico\OpenWithProgids" "QingMiaoReader.Image"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.avif\OpenWithProgids" "QingMiaoReader.Image"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.mp4\OpenWithProgids" "QingMiaoReader.Video"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.webm\OpenWithProgids" "QingMiaoReader.Video"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.ogv\OpenWithProgids" "QingMiaoReader.Video"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.mp3\OpenWithProgids" "QingMiaoReader.Audio"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.m4a\OpenWithProgids" "QingMiaoReader.Audio"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.wav\OpenWithProgids" "QingMiaoReader.Audio"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.ogg\OpenWithProgids" "QingMiaoReader.Audio"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.oga\OpenWithProgids" "QingMiaoReader.Audio"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.flac\OpenWithProgids" "QingMiaoReader.Audio"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.css\OpenWithProgids" "QingMiaoReader.Css"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.scss\OpenWithProgids" "QingMiaoReader.Css"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.less\OpenWithProgids" "QingMiaoReader.Css"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.wxss\OpenWithProgids" "QingMiaoReader.Css"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.json\OpenWithProgids" "QingMiaoReader.Json"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.yaml\OpenWithProgids" "QingMiaoReader.Yaml"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.yml\OpenWithProgids" "QingMiaoReader.Yaml"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.js\OpenWithProgids" "QingMiaoReader.Js"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.mjs\OpenWithProgids" "QingMiaoReader.Js"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.cjs\OpenWithProgids" "QingMiaoReader.Js"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.py\OpenWithProgids" "QingMiaoReader.Py"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.java\OpenWithProgids" "QingMiaoReader.Java"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.c\OpenWithProgids" "QingMiaoReader.C"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.h\OpenWithProgids" "QingMiaoReader.C"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.cpp\OpenWithProgids" "QingMiaoReader.C"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.cc\OpenWithProgids" "QingMiaoReader.C"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.hpp\OpenWithProgids" "QingMiaoReader.C"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.html\OpenWithProgids" "QingMiaoReader.Web"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.htm\OpenWithProgids" "QingMiaoReader.Web"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.wxml\OpenWithProgids" "QingMiaoReader.Web"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.pdf\OpenWithProgids" "QingMiaoReader.Pdf"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.xmind\OpenWithProgids" "QingMiaoReader.Mind"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.mm\OpenWithProgids" "QingMiaoReader.Mind"

  ; 兜底图标指向安装目录里的 fallback.ico，卸载后文件已不存在——只在值是我们写的时删掉。
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "Software\Classes\Applications\qingmiaoreader.exe\DefaultIcon" ""
  StrCpy $R1 "$INSTDIR\icons\filetype\fallback.ico,0"
  ${If} $R0 == $R1
    DeleteRegValue SHELL_CONTEXT "Software\Classes\Applications\qingmiaoreader.exe\DefaultIcon" ""
  ${EndIf}
  ClearErrors

  ; 同理清理 <ext>_auto_file 上由本安装补的类别图标（含旧版本写的 fallback）。
  !insertmacro QM_AUTOFILE_CLEAN ts code
  !insertmacro QM_AUTOFILE_CLEAN ps1 code
  !insertmacro QM_AUTOFILE_CLEAN sh code
  !insertmacro QM_AUTOFILE_CLEAN bash code
  !insertmacro QM_AUTOFILE_CLEAN zsh code
  !insertmacro QM_AUTOFILE_CLEAN rs code
  !insertmacro QM_AUTOFILE_CLEAN go code
  !insertmacro QM_AUTOFILE_CLEAN cs code
  !insertmacro QM_AUTOFILE_CLEAN rb code
  !insertmacro QM_AUTOFILE_CLEAN php code
  !insertmacro QM_AUTOFILE_CLEAN sql code
  !insertmacro QM_AUTOFILE_CLEAN kt code
  !insertmacro QM_AUTOFILE_CLEAN swift code
  !insertmacro QM_AUTOFILE_CLEAN lua code
  !insertmacro QM_AUTOFILE_CLEAN r code
  !insertmacro QM_AUTOFILE_CLEAN pl code
  !insertmacro QM_AUTOFILE_CLEAN diff code
  !insertmacro QM_AUTOFILE_CLEAN patch code
  !insertmacro QM_AUTOFILE_CLEAN toml config
  !insertmacro QM_AUTOFILE_CLEAN ini config
  !insertmacro QM_AUTOFILE_CLEAN xml config
  !insertmacro QM_AUTOFILE_CLEAN txt text
  !insertmacro QM_AUTOFILE_CLEAN rst text
  !insertmacro QM_AUTOFILE_CLEAN log text
  !insertmacro QM_AUTOFILE_CLEAN env text
  !insertmacro QM_AUTOFILE_CLEAN mdx text
  !insertmacro QM_AUTOFILE_CLEAN png image
  !insertmacro QM_AUTOFILE_CLEAN jpg image
  !insertmacro QM_AUTOFILE_CLEAN jpeg image
  !insertmacro QM_AUTOFILE_CLEAN gif image
  !insertmacro QM_AUTOFILE_CLEAN webp image
  !insertmacro QM_AUTOFILE_CLEAN svg image
  !insertmacro QM_AUTOFILE_CLEAN bmp image
  !insertmacro QM_AUTOFILE_CLEAN ico image
  !insertmacro QM_AUTOFILE_CLEAN avif image
  !insertmacro QM_AUTOFILE_CLEAN mp4 video
  !insertmacro QM_AUTOFILE_CLEAN webm video
  !insertmacro QM_AUTOFILE_CLEAN ogv video
  !insertmacro QM_AUTOFILE_CLEAN mp3 audio
  !insertmacro QM_AUTOFILE_CLEAN m4a audio
  !insertmacro QM_AUTOFILE_CLEAN wav audio
  !insertmacro QM_AUTOFILE_CLEAN ogg audio
  !insertmacro QM_AUTOFILE_CLEAN oga audio
  !insertmacro QM_AUTOFILE_CLEAN flac audio
  !insertmacro QM_AUTOFILE_CLEAN css css
  !insertmacro QM_AUTOFILE_CLEAN scss css
  !insertmacro QM_AUTOFILE_CLEAN less css
  !insertmacro QM_AUTOFILE_CLEAN wxss css
  !insertmacro QM_AUTOFILE_CLEAN json json
  !insertmacro QM_AUTOFILE_CLEAN yaml yaml
  !insertmacro QM_AUTOFILE_CLEAN yml yaml
  !insertmacro QM_AUTOFILE_CLEAN js js
  !insertmacro QM_AUTOFILE_CLEAN mjs js
  !insertmacro QM_AUTOFILE_CLEAN cjs js
  !insertmacro QM_AUTOFILE_CLEAN py py
  !insertmacro QM_AUTOFILE_CLEAN java java
  !insertmacro QM_AUTOFILE_CLEAN c c
  !insertmacro QM_AUTOFILE_CLEAN h c
  !insertmacro QM_AUTOFILE_CLEAN cpp c
  !insertmacro QM_AUTOFILE_CLEAN cc c
  !insertmacro QM_AUTOFILE_CLEAN hpp c
  !insertmacro QM_AUTOFILE_CLEAN html web
  !insertmacro QM_AUTOFILE_CLEAN htm web
  !insertmacro QM_AUTOFILE_CLEAN wxml web
  !insertmacro QM_AUTOFILE_CLEAN md markdown
  !insertmacro QM_AUTOFILE_CLEAN markdown markdown
  !insertmacro QM_AUTOFILE_CLEAN pdf pdf
  !insertmacro QM_AUTOFILE_CLEAN xmind mindmap
  !insertmacro QM_AUTOFILE_CLEAN mm mindmap

  ; 只删本安装写的 FriendlyAppName（值完全一致才删），不影响其它程序写的值。
  ClearErrors
  ReadRegStr $R5 SHELL_CONTEXT "Software\Classes\Applications\qingmiaoreader.exe" "FriendlyAppName"
  ${If} $R5 == "${QM_APP_NAME}"
    DeleteRegValue SHELL_CONTEXT "Software\Classes\Applications\qingmiaoreader.exe" "FriendlyAppName"
  ${EndIf}
  ClearErrors

  ; 模板只删英文身份名快捷方式；中文显示名快捷方式在这里补删（含取消固定）。
  !insertmacro QM_DELETE_SHORTCUT "$SMPROGRAMS"
  !insertmacro QM_DELETE_SHORTCUT "$DESKTOP"

  ; 8) 仅清扩展名 (Default) 中指向本安装分类 ProgID 的值（不碰 UserChoice 与其它程序的值）。
  !insertmacro QM_CLEAR_EXT_DEFAULT md QingMiaoReader.Markdown
  !insertmacro QM_CLEAR_EXT_DEFAULT markdown QingMiaoReader.Markdown
  !insertmacro QM_CLEAR_EXT_DEFAULT ts QingMiaoReader.Code
  !insertmacro QM_CLEAR_EXT_DEFAULT ps1 QingMiaoReader.Code
  !insertmacro QM_CLEAR_EXT_DEFAULT sh QingMiaoReader.Code
  !insertmacro QM_CLEAR_EXT_DEFAULT bash QingMiaoReader.Code
  !insertmacro QM_CLEAR_EXT_DEFAULT zsh QingMiaoReader.Code
  !insertmacro QM_CLEAR_EXT_DEFAULT rs QingMiaoReader.Code
  !insertmacro QM_CLEAR_EXT_DEFAULT go QingMiaoReader.Code
  !insertmacro QM_CLEAR_EXT_DEFAULT cs QingMiaoReader.Code
  !insertmacro QM_CLEAR_EXT_DEFAULT rb QingMiaoReader.Code
  !insertmacro QM_CLEAR_EXT_DEFAULT php QingMiaoReader.Code
  !insertmacro QM_CLEAR_EXT_DEFAULT sql QingMiaoReader.Code
  !insertmacro QM_CLEAR_EXT_DEFAULT kt QingMiaoReader.Code
  !insertmacro QM_CLEAR_EXT_DEFAULT swift QingMiaoReader.Code
  !insertmacro QM_CLEAR_EXT_DEFAULT lua QingMiaoReader.Code
  !insertmacro QM_CLEAR_EXT_DEFAULT r QingMiaoReader.Code
  !insertmacro QM_CLEAR_EXT_DEFAULT pl QingMiaoReader.Code
  !insertmacro QM_CLEAR_EXT_DEFAULT diff QingMiaoReader.Code
  !insertmacro QM_CLEAR_EXT_DEFAULT patch QingMiaoReader.Code
  !insertmacro QM_CLEAR_EXT_DEFAULT toml QingMiaoReader.Config
  !insertmacro QM_CLEAR_EXT_DEFAULT ini QingMiaoReader.Config
  !insertmacro QM_CLEAR_EXT_DEFAULT xml QingMiaoReader.Config
  !insertmacro QM_CLEAR_EXT_DEFAULT txt QingMiaoReader.Text
  !insertmacro QM_CLEAR_EXT_DEFAULT rst QingMiaoReader.Text
  !insertmacro QM_CLEAR_EXT_DEFAULT log QingMiaoReader.Text
  !insertmacro QM_CLEAR_EXT_DEFAULT env QingMiaoReader.Text
  !insertmacro QM_CLEAR_EXT_DEFAULT mdx QingMiaoReader.Text
  !insertmacro QM_CLEAR_EXT_DEFAULT png QingMiaoReader.Image
  !insertmacro QM_CLEAR_EXT_DEFAULT jpg QingMiaoReader.Image
  !insertmacro QM_CLEAR_EXT_DEFAULT jpeg QingMiaoReader.Image
  !insertmacro QM_CLEAR_EXT_DEFAULT gif QingMiaoReader.Image
  !insertmacro QM_CLEAR_EXT_DEFAULT webp QingMiaoReader.Image
  !insertmacro QM_CLEAR_EXT_DEFAULT svg QingMiaoReader.Image
  !insertmacro QM_CLEAR_EXT_DEFAULT bmp QingMiaoReader.Image
  !insertmacro QM_CLEAR_EXT_DEFAULT ico QingMiaoReader.Image
  !insertmacro QM_CLEAR_EXT_DEFAULT avif QingMiaoReader.Image
  !insertmacro QM_CLEAR_EXT_DEFAULT mp4 QingMiaoReader.Video
  !insertmacro QM_CLEAR_EXT_DEFAULT webm QingMiaoReader.Video
  !insertmacro QM_CLEAR_EXT_DEFAULT ogv QingMiaoReader.Video
  !insertmacro QM_CLEAR_EXT_DEFAULT mp3 QingMiaoReader.Audio
  !insertmacro QM_CLEAR_EXT_DEFAULT m4a QingMiaoReader.Audio
  !insertmacro QM_CLEAR_EXT_DEFAULT wav QingMiaoReader.Audio
  !insertmacro QM_CLEAR_EXT_DEFAULT ogg QingMiaoReader.Audio
  !insertmacro QM_CLEAR_EXT_DEFAULT oga QingMiaoReader.Audio
  !insertmacro QM_CLEAR_EXT_DEFAULT flac QingMiaoReader.Audio
  !insertmacro QM_CLEAR_EXT_DEFAULT css QingMiaoReader.Css
  !insertmacro QM_CLEAR_EXT_DEFAULT scss QingMiaoReader.Css
  !insertmacro QM_CLEAR_EXT_DEFAULT less QingMiaoReader.Css
  !insertmacro QM_CLEAR_EXT_DEFAULT wxss QingMiaoReader.Css
  !insertmacro QM_CLEAR_EXT_DEFAULT json QingMiaoReader.Json
  !insertmacro QM_CLEAR_EXT_DEFAULT yaml QingMiaoReader.Yaml
  !insertmacro QM_CLEAR_EXT_DEFAULT yml QingMiaoReader.Yaml
  !insertmacro QM_CLEAR_EXT_DEFAULT js QingMiaoReader.Js
  !insertmacro QM_CLEAR_EXT_DEFAULT mjs QingMiaoReader.Js
  !insertmacro QM_CLEAR_EXT_DEFAULT cjs QingMiaoReader.Js
  !insertmacro QM_CLEAR_EXT_DEFAULT py QingMiaoReader.Py
  !insertmacro QM_CLEAR_EXT_DEFAULT java QingMiaoReader.Java
  !insertmacro QM_CLEAR_EXT_DEFAULT c QingMiaoReader.C
  !insertmacro QM_CLEAR_EXT_DEFAULT h QingMiaoReader.C
  !insertmacro QM_CLEAR_EXT_DEFAULT cpp QingMiaoReader.C
  !insertmacro QM_CLEAR_EXT_DEFAULT cc QingMiaoReader.C
  !insertmacro QM_CLEAR_EXT_DEFAULT hpp QingMiaoReader.C
  !insertmacro QM_CLEAR_EXT_DEFAULT html QingMiaoReader.Web
  !insertmacro QM_CLEAR_EXT_DEFAULT htm QingMiaoReader.Web
  !insertmacro QM_CLEAR_EXT_DEFAULT wxml QingMiaoReader.Web
  !insertmacro QM_CLEAR_EXT_DEFAULT pdf QingMiaoReader.Pdf
  !insertmacro QM_CLEAR_EXT_DEFAULT xmind QingMiaoReader.Mind
  !insertmacro QM_CLEAR_EXT_DEFAULT mm QingMiaoReader.Mind

  ; 9) 通知 Explorer 文件关联已变更、刷新图标缓存（与安装钩子第 7 步一致）。
  ;    否则卸载后「设为默认」的扩展名仍显示已删除的类别 .ico（双击已回退，图标却留旧位图）。
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend
