; NSIS 安装界面字体。
; 这段必须在 MUI_LANGUAGE 展开之前被 include（Tauri 模板在文件顶部 !include installerHooks），
; 因为 MUI2 的 CreateFont 用的是 ^Font / ^FontSize，定义太晚就不会生效，会回落到系统默认宋体。
; 语言 ID 用 0（当前语言，即 SimpChinese），与 Tauri 生成脚本里的写法一致。
LangString ^Font 0 "Microsoft YaHei"
LangString ^FontSize 0 "10"

; 文件关联：只登记为「打开方式」候选，不抢用户的默认程序。
;
; Tauri 的 APP_ASSOCIATE 宏（FileAssociation.nsh 第 68–80 行）做了两件事：
;   ① 把安装前的 .md 原关联备份到 `.md\QingMiaoReader.Markdown_backup`；
;   ② 把 `.md` 的默认值直接写成 QingMiaoReader.Markdown —— 这是「抢默认」。
; 它并没有写 OpenWithProgids（早期断言注释写错了，已更正）。
;
; 后果分两种机器：用户已显式选过默认程序时 UserChoice 优先，写入被忽略；
; 但从没选过的机器会被静默接管，双击 .md 直接变成 QingMiaoReader。这不属于安全问题，
; 却违背了「默认程序由用户自己选」的原则。所以这里在 POSTINSTALL 里：
;   1) 把 ① 的备份写回默认值，撤销 ② 的接管；原值为空即「无默认程序」，
;      Windows 会在双击时让用户选，或用系统既有默认；
;   2) 写 OpenWithProgids，让 QingMiaoReader 出现在右键「打开方式」列表里；
;   3) 覆盖 DefaultIcon —— 仅当用户后来主动设为默认时才会看到这张文档图标，
;      此时它才生效，不会影响默认程序归属；
;   4) 通知 shell 刷新关联缓存，让「打开方式」列表立刻出现本应用。
;
; 必须放在 POSTINSTALL：APP_ASSOCIATE 在 Section Install 里、顺序在 PREINSTALL
; 钩子之后，写在 PREINSTALL 里会被它自己那条 WriteRegStr 盖回去。
; 用 SHELL_CONTEXT 而不是 SHCTX：FileAssociation.nsh 里 APP_ASSOCIATE 写的就是
; SHELL_CONTEXT，跟着它才能保证覆盖到同一个 hive（per-user / per-machine 都成立）。
;
!macro NSIS_HOOK_POSTINSTALL
  ; 1) 撤销 APP_ASSOCIATE 对默认值的接管，恢复安装前的关联。
  ;    覆盖安装时备份可能已是旧版写入的 QingMiaoReader.Markdown（旧版没有这段恢复），
  ;    此时写回等于维持用户当前的现状，不是抢新选择。
  ReadRegStr $R0 SHELL_CONTEXT "Software\Classes\.md" "QingMiaoReader.Markdown_backup"
  WriteRegStr SHELL_CONTEXT "Software\Classes\.md" "" "$R0"
  ReadRegStr $R0 SHELL_CONTEXT "Software\Classes\.markdown" "QingMiaoReader.Markdown_backup"
  WriteRegStr SHELL_CONTEXT "Software\Classes\.markdown" "" "$R0"

  ; 2) 只登记为候选：出现在「打开方式」列表，但不改变默认程序。
  WriteRegStr SHELL_CONTEXT "Software\Classes\.md\OpenWithProgids" "QingMiaoReader.Markdown" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.markdown\OpenWithProgids" "QingMiaoReader.Markdown" ""

  ; 3) 文档图标随包落在 $INSTDIR\icons\filetype\ 下（Tauri 保留 resources 的相对路径，
  ;    不会摊平到根目录）。只有用户主动设为默认后才会显示。
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Markdown\DefaultIcon" "" "$INSTDIR\icons\filetype\markdown.ico,0"

  ; 4) SHCNE_ASSOCCHANGED = 0x08000000；后两个参数是 PIDL 与名称，本节场景无意义，传 0。
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

; 卸载时清除本机阅读痕迹。
; Tauri 2.13 卸载器内置「删除应用程序数据」，会删掉
;   $APPDATA\com.qingmiaoreader.app       （state.json 最近打开路径/标签/设置/收藏夹、window.json、logs/）
;   $LOCALAPPDATA\com.qingmiaoreader.app  （WebView2 用户数据，含 localStorage 里的阅读位置）
; 但该复选框默认不勾选，通常无人手动勾，导致卸载后痕迹残留。
; 这里在 Section Uninstall 开头强制启用内置删除逻辑；更新模式（/UPDATE）下
; 内置块本身会跳过，不会误删升级用户的数据。
!macro NSIS_HOOK_PREUNINSTALL
  StrCpy $DeleteAppDataCheckboxState 1

  ; APP_UNASSOCIATE 只删 ProgID 树、恢复 .md 默认值，不碰 OpenWithProgids。
  ; 不清理的话，卸载后「打开方式」列表里会留下一个指向不存在程序的幽灵候选项。
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.md\OpenWithProgids" "QingMiaoReader.Markdown"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.markdown\OpenWithProgids" "QingMiaoReader.Markdown"
!macroend
