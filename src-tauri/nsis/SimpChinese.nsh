; 安装界面与提示文案的显示名统一引用 installer-hooks.nsh 顶部的 QM_APP_NAME 常量。
; productName 保持 QingmiaoReader 作安装身份锚：安装目录、卸载键、安装包文件名、exe 名与
; 文件关联 ProgID 都依赖它，不随显示语言变。
; 本文件在 MUI_LANGUAGE 之后 include，且排在 installer-hooks.nsh 之后，所以能引用该常量。
; ^Name / ^NameDA 是 NSIS 内置字符串，标题栏 "$(^Name) 安装"、欢迎页 / 许可证页 / 完成页
; 的 "$(^NameDA)" 都取它们的值；升级 / 运行中 / 卸载选项文案同样引用 QM_APP_NAME。
LangString ^Name ${LANG_SIMPCHINESE} "${QM_APP_NAME}"
LangString ^NameDA ${LANG_SIMPCHINESE} "${QM_APP_NAME}"

LangString addOrReinstall ${LANG_SIMPCHINESE} "添加/重新安装组件"
LangString alreadyInstalled ${LANG_SIMPCHINESE} "已安装"
LangString alreadyInstalledLong ${LANG_SIMPCHINESE} "${QM_APP_NAME} ${VERSION} 已经安装了。选择你想要执行的操作后点击下一步以继续。"
LangString appRunning ${LANG_SIMPCHINESE} "${QM_APP_NAME} 正在运行！请关闭后再试。"
LangString noPermissionToCloseApp ${LANG_SIMPCHINESE} "权限不足，无法关闭 ${QM_APP_NAME}，请关闭后再试"
LangString appRunningOkKill ${LANG_SIMPCHINESE} "${QM_APP_NAME} 正在运行！$\n点击确定以终止运行。"
LangString chooseMaintenanceOption ${LANG_SIMPCHINESE} "选择要执行的维护操作。"
LangString chooseHowToInstall ${LANG_SIMPCHINESE} "选择你想要安装 ${QM_APP_NAME} 的方式。"
LangString createDesktop ${LANG_SIMPCHINESE} "创建桌面快捷方式"
LangString dontUninstall ${LANG_SIMPCHINESE} "请勿卸载"
LangString dontUninstallDowngrade ${LANG_SIMPCHINESE} "请勿卸载（此安装程序禁止未卸载就进行版本降级的操作）"
LangString failedToKillApp ${LANG_SIMPCHINESE} "无法终止 ${QM_APP_NAME}。请关闭后再试。"
LangString installingWebview2 ${LANG_SIMPCHINESE} "正在安装 WebView2..."
LangString newerVersionInstalled ${LANG_SIMPCHINESE} "有一个更新版本的 ${QM_APP_NAME} 已经安装了！不推荐你安装旧的版本。如果你真的想要安装这个旧的版本，推荐先卸载当前版本。选择你想要执行的操作后点击下一步以继续。"
LangString older ${LANG_SIMPCHINESE} "旧的"
LangString olderOrUnknownVersionInstalled ${LANG_SIMPCHINESE} "系统中已存在版本为 $ExistingVersionKind 的 ${QM_APP_NAME}。推荐先卸载当前版本后再进行安装。选择你想要执行的操作后点击下一步以继续。"
LangString silentDowngrades ${LANG_SIMPCHINESE} "降级操作在此安装程序上已禁用，无法进行安静安装，请使用图形操作界面。$\n"
LangString unableToUninstall ${LANG_SIMPCHINESE} "无法卸载！"
LangString uninstallApp ${LANG_SIMPCHINESE} "卸载 ${QM_APP_NAME}"
LangString uninstallBeforeInstalling ${LANG_SIMPCHINESE} "安装前卸载"
LangString unknown ${LANG_SIMPCHINESE} "未知"
LangString webview2AbortError ${LANG_SIMPCHINESE} "无法安装 WebView2！没有它，此应用就无法运行。尝试重启安装程序。"
LangString webview2DownloadError ${LANG_SIMPCHINESE} "错误：无法下载 WebView2 - $Webview2DownloadResult"
LangString webview2DownloadSuccess ${LANG_SIMPCHINESE} "WebView2 引导程序下载成功"
LangString webview2Downloading ${LANG_SIMPCHINESE} "正在下载 WebView2 引导程序..."
LangString webview2InstallError ${LANG_SIMPCHINESE} "错误：安装 WebView2 时失败，错误代码：$Webview2InstallExitCode"
LangString webview2InstallSuccess ${LANG_SIMPCHINESE} "成功安装 WebView2"
LangString deleteAppData ${LANG_SIMPCHINESE} "删除应用程序数据（含阅读记录、收藏与设置）"

; 覆盖 NSIS 内置 MUI 文案：段落之间插入空行，缓解界面文字拥挤。
; 自定义语言文件在 MUI_LANGUAGE 之后 include，可覆盖内置同名字符串。
LangString MUI_TEXT_WELCOME_INFO_TEXT ${LANG_SIMPCHINESE} "此程序将引导你完成 $(^NameDA) 的安装。$\r$\n$\r$\n在安装之前，请先关闭其他所有应用程序。这将确保安装程序能够更新所需的系统文件，从而避免在安装后重新启动计算机。$\r$\n$\r$\n$_CLICK"
LangString MUI_TEXT_FINISH_INFO_TEXT ${LANG_SIMPCHINESE} "$(^NameDA) 已经成功安装到本机。$\r$\n$\r$\n点击 [完成(F)] 关闭安装程序。"
LangString MUI_TEXT_INSTALLING_TITLE ${LANG_SIMPCHINESE} "正在安装 $(^NameDA)"
LangString MUI_TEXT_INSTALLING_SUBTITLE ${LANG_SIMPCHINESE} "请稍候，正在完成 $(^NameDA) 的安装。"
