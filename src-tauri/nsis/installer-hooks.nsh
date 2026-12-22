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
;   3) 把 .md 的 ProgID 默认图标改成 Windows 文本文件图标；
;   4) 为图片 / 文本代码 / 视频 / 音频各注册一个分类 ProgID，图标取 Windows 自带的
;      文件类型图标，并登记进各扩展名的 OpenWithProgids——这样用户自己把轻瞄设为
;      默认后，文件图标仍是系统默认样式，不会变成程序图标（详见下方第 4 段注释）；
;   5) 通知 shell 刷新关联缓存，让「打开方式」列表立刻出现本应用。
; 本安装包不随包附带任何独立的文件类型图标，图标全部指向系统自带的资源。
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

  ; 3) .md 的 ProgID（Tauri APP_ASSOCIATE 生成）DefaultIcon 指向 exe，会把 .md
  ;    也显示成程序图标；覆盖为 Windows 文本文件图标，保持系统默认文件图标样式。
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Markdown\DefaultIcon" "" "$WINDIR\System32\shell32.dll,-151"

  ; 4) 分类 ProgID（图片 / 文本代码 / 视频 / 音频）：
  ;    为什么需要：经「打开方式 → 始终使用」选到 exe 时，Windows 会把默认程序记在
  ;    Applications\qingmiaoreader.exe 上——它按 exe 共用、只能带一个 DefaultIcon，
  ;    没有 DefaultIcon 就回退到 exe 自带的 icon.ico，无法按文件类型区分。
  ;    这里为每类注册专属 ProgID，DefaultIcon 指向 Windows 自带的文件类型图标，
  ;    并把 ProgID 登记进各扩展名的 OpenWithProgids；用户自己从「打开方式」里选轻瞄
  ;    后，Windows 记录的默认 ProgID 就是分类 ProgID，文件图标保持系统默认样式。
  ;    不写各扩展名的默认值、不碰 UserChoice——默认程序仍由用户自己选择。
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Image" "" "图片文件"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Image\DefaultIcon" "" "$WINDIR\System32\imageres.dll,-83"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Image\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Image\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Text" "" "文本文件"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Text\DefaultIcon" "" "$WINDIR\System32\shell32.dll,-151"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Text\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Text\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Video" "" "视频文件"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Video\DefaultIcon" "" "$WINDIR\System32\wmploc.dll,-730"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Video\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Video\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Audio" "" "音频文件"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Audio\DefaultIcon" "" "$WINDIR\System32\wmploc.dll,-732"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Audio\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "Software\Classes\QingMiaoReader.Audio\shell\open\command" "" '"$INSTDIR\qingmiaoreader.exe" "%1"'

  ; QingMiaoReader.Image 的「打开方式」候选登记
  WriteRegStr SHELL_CONTEXT "Software\Classes\.png\OpenWithProgids" "QingMiaoReader.Image" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.jpg\OpenWithProgids" "QingMiaoReader.Image" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.jpeg\OpenWithProgids" "QingMiaoReader.Image" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.gif\OpenWithProgids" "QingMiaoReader.Image" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.webp\OpenWithProgids" "QingMiaoReader.Image" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.svg\OpenWithProgids" "QingMiaoReader.Image" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.bmp\OpenWithProgids" "QingMiaoReader.Image" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.ico\OpenWithProgids" "QingMiaoReader.Image" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.avif\OpenWithProgids" "QingMiaoReader.Image" ""

  ; QingMiaoReader.Text 的「打开方式」候选登记
  WriteRegStr SHELL_CONTEXT "Software\Classes\.py\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.js\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.mjs\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.cjs\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.ts\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.ps1\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.sh\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.bash\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.zsh\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.rs\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.go\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.java\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.c\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.h\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.cpp\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.cc\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.hpp\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.cs\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.rb\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.php\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.sql\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.kt\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.swift\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.lua\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.r\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.pl\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.diff\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.patch\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.json\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.yaml\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.yml\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.toml\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.ini\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.xml\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.wxml\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.html\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.htm\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.css\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.scss\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.less\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.wxss\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.txt\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.rst\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.log\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.env\OpenWithProgids" "QingMiaoReader.Text" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.mdx\OpenWithProgids" "QingMiaoReader.Text" ""

  ; QingMiaoReader.Video 的「打开方式」候选登记
  WriteRegStr SHELL_CONTEXT "Software\Classes\.mp4\OpenWithProgids" "QingMiaoReader.Video" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.webm\OpenWithProgids" "QingMiaoReader.Video" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.ogv\OpenWithProgids" "QingMiaoReader.Video" ""

  ; QingMiaoReader.Audio 的「打开方式」候选登记
  WriteRegStr SHELL_CONTEXT "Software\Classes\.mp3\OpenWithProgids" "QingMiaoReader.Audio" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.m4a\OpenWithProgids" "QingMiaoReader.Audio" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.wav\OpenWithProgids" "QingMiaoReader.Audio" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.ogg\OpenWithProgids" "QingMiaoReader.Audio" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.oga\OpenWithProgids" "QingMiaoReader.Audio" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\.flac\OpenWithProgids" "QingMiaoReader.Audio" ""


  ; 5) SHCNE_ASSOCCHANGED = 0x08000000；后两个参数是 PIDL 与名称，本节场景无意义，传 0。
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
  ; 升级安装默认要保留用户数据，但用户主动勾选时也要能删。覆盖安装时安装器的
  ; 重装页调用旧卸载器（`uninstall.exe _?=<旧安装目录>`，不带 /UPDATE），过程会
  ; 弹出卸载确认页，$DeleteAppDataCheckboxState 由 un.ConfirmLeave 按用户勾选写入：
  ; 勾了「删除应用程序数据」= 1，没勾 = 0。所以这里绝不能无条件重置它（旧版无条件
  ; 置 1 导致升级误删；只修成「先置 0」又吞掉了用户的勾选）。仅两种情况由钩子强制：
  ;   /UPDATE：更新器路径，一律保留（置 0）；
  ;   独立卸载：$EXEDIR 是临时目录（NSIS 把卸载器拷到 %TEMP% 再执行）且命令行无 _?=，
  ;             无论复选框是否勾选都清痕（置 1）。
  ClearErrors
  ${GetOptions} $CMDLINE "_?=" $R0
  ${If} $UpdateMode = 1
    StrCpy $DeleteAppDataCheckboxState 0
  ${ElseIf} ${Errors}
  ${AndIf} $EXEDIR != $INSTDIR
    StrCpy $DeleteAppDataCheckboxState 1
  ${EndIf}
  ClearErrors

  ; APP_UNASSOCIATE 只删 ProgID 树、恢复 .md 默认值，不碰 OpenWithProgids。
  ; 不清理的话，卸载后「打开方式」列表里会留下一个指向不存在程序的幽灵候选项。
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.md\OpenWithProgids" "QingMiaoReader.Markdown"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.markdown\OpenWithProgids" "QingMiaoReader.Markdown"

  ; 清理分类 ProgID 与对应「打开方式」候选：不清理的话，卸载后「打开方式」里会留下
  ; 指向不存在程序的幽灵项。
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.Image"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.Text"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.Video"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\QingMiaoReader.Audio"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.png\OpenWithProgids" "QingMiaoReader.Image"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.jpg\OpenWithProgids" "QingMiaoReader.Image"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.jpeg\OpenWithProgids" "QingMiaoReader.Image"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.gif\OpenWithProgids" "QingMiaoReader.Image"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.webp\OpenWithProgids" "QingMiaoReader.Image"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.svg\OpenWithProgids" "QingMiaoReader.Image"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.bmp\OpenWithProgids" "QingMiaoReader.Image"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.ico\OpenWithProgids" "QingMiaoReader.Image"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.avif\OpenWithProgids" "QingMiaoReader.Image"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.py\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.js\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.mjs\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.cjs\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.ts\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.ps1\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.sh\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.bash\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.zsh\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.rs\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.go\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.java\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.c\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.h\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.cpp\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.cc\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.hpp\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.cs\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.rb\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.php\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.sql\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.kt\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.swift\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.lua\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.r\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.pl\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.diff\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.patch\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.json\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.yaml\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.yml\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.toml\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.ini\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.xml\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.wxml\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.html\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.htm\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.css\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.scss\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.less\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.wxss\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.txt\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.rst\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.log\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.env\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.mdx\OpenWithProgids" "QingMiaoReader.Text"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.mp4\OpenWithProgids" "QingMiaoReader.Video"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.webm\OpenWithProgids" "QingMiaoReader.Video"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.ogv\OpenWithProgids" "QingMiaoReader.Video"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.mp3\OpenWithProgids" "QingMiaoReader.Audio"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.m4a\OpenWithProgids" "QingMiaoReader.Audio"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.wav\OpenWithProgids" "QingMiaoReader.Audio"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.ogg\OpenWithProgids" "QingMiaoReader.Audio"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.oga\OpenWithProgids" "QingMiaoReader.Audio"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.flac\OpenWithProgids" "QingMiaoReader.Audio"

!macroend
