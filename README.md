# 轻瞄阅读器（Qingmiao Reader）


轻瞄阅读器 Qingmiao Reader，简称 **QM Reader**，QM 也寓意 Quick Markdown。
轻瞄一眼，只读不写。

本软件主打 Markdown文档的阅览，软件轻量化，不重载重型编辑器，只做阅读功能。
后续可按需加载「淡写」插件，补充编辑能力。


面向 AI 时代大量产生的 Markdown 文档，主打「只读、快速、排版舒服」。渲染库与字体全部打进安装包，**零 CDN、零遥测、无后台更新检查**。

软件本体**不主动发起**任何网络请求——不检查更新、不上报使用数据、不拉取远程配置。唯一联接网络的是文档中可能引用的网络图片 / 视频等资源。网络资源都默认被拦截，以占位块显示，只有用户点「加载网络资源」或设置本软件默认加载网络资源时，才会自动获得网络资源，选择权在用户手中。

> 当前版本：v1.0.0 · Windows x64 · 安装包约 8.8 MB

---

## 功能

- **只读浏览**：目录树 + 多标签，一次翻开多篇文档；不提供任何写文件能力，源文件哈希不变。文件被重命名 / 另存后标签自动跟随，不用重开
- **筛选定位**：左栏按文件名实时筛选（漏斗图标），可拖宽目录树或整体收起；目录树支持键盘操作（`↑↓` 走、`←→` 收起展开、`Enter` 打开）
- **收藏夹**：常用文件夹一键收藏（最多 20 个，可自定义别名），顶栏收藏夹弹层直接打开（列表只显示名称，鼠标悬停看完整路径）；标题右侧垃圾桶图标可一键清空全部收藏（先确认，不移除文件夹）；路径栏星标收藏当前目录，确认后生效
- **舒适排版**：四套主题（浅色 / 深色 / 护眼绿 / 暖纸）、字号四档（14 / 16 / 18 / 20）、正文行高三档；可选系统字体与两款打包字体
- **文档内查找**：`Ctrl+F` 或顶栏搜索图标；带选中文字时自动预填，命中即滚动定位
- **全目录查找**：在当前文件夹内搜正文（最多 300 份），点结果直接跳到原文并带词
- **大纲导航**：标题生成大纲，随正文滚动高亮当前章节；支持手写锚点 `## 标题 {#自定义id}`
- **完整渲染**：表格、代码块（行号 + 复制按钮）、公式（KaTeX）、流程图（Mermaid）、脚注、折叠块（展开状态刷新后仍保留）
- **本地优先**：远程图片默认拦截，是否加载由你决定（可只放行单处，放行后本次会话内刷新不再重拦）；阅读位置只存在本机
- **细节手感**：空状态的最近打开列表带打开日期（今天 / 昨天 / 月-日，悬停看完整时间）；弹层渐隐、回顶按钮、窗口尺寸位置记忆、原生标题栏随系统明暗、窗口标题显示当前文档名
- **系统托盘**：关窗隐藏到托盘，右键「退出轻瞄」；左键只把窗口显示 / 置前，已显示时点它保持原状，要收回请用窗口自己的关闭按钮；不开机自启

## 快捷键

| 按键 | 作用 |
|---|---|
| `Ctrl+O` | 打开文件 |
| `Ctrl+B` | 收起 / 展开目录树 |
| `Ctrl+F` | 在文档中查找（也可点顶栏搜索图标） |
| `Ctrl+Tab` | 下一个标签 |
| `Ctrl+W` | 关闭当前标签 |
| `Ctrl+Shift+W` | 关闭全部标签 |
| `Ctrl+Shift+T` | 恢复刚关闭的标签（最近 20 个） |
| `Ctrl+\` | 展开 / 收起大纲 |
| `F5` | 刷新当前文档 |
| `Ctrl+R` | 刷新当前目录（左栏文件列表） |
| `Esc` | 关闭弹层 / 查找框 / 全目录查找面板 |

---

## 安装与使用

1. 到 [Releases](../../releases) 下载 `QingmiaoReader_x.x.x_x64-setup.exe`
2. 双击安装（简体中文向导，可选「仅我 / 所有用户」、是否创建桌面快捷方式）
3. 启动后点顶栏**打开文件夹**或**打开文件**，也可把文件夹 / `.md` 拖进窗口，或在路径框输入路径后回车（`.markdown` 与 `.md` 同等对待）
4. 装好后想**双击 `.md` 就用本应用打开**：在资源管理器里右键任意 `.md` →「打开方式」→「选择其他应用」→ 选 QingmiaoReader 并勾「始终使用此应用打开 `.md` 文件」。安装器只把本应用登记为候选项，**不抢你的默认程序**——没主动选之前，`.md` 仍由你原来的默认程序打开。设为默认后，`.md` 会显示自己的文档图标（白纸 + 折角 + 青绿 M），一眼分清「这是文档」和「这是程序」；程序已经开着时双击会在现有窗口里新开标签，不会多开一个进程。

**卸载会清除本机阅读痕迹**：最近打开的文件路径、已开标签、窗口位置、设置与运行日志都存放在应用数据目录，卸载时一并删除，不残留"读过哪些本地文件"的记录。

需要 Windows 10 / 11 x64（Win7 / 8 / 8.1 不在支持范围）。Win11 内置 WebView2 Runtime；Win10 上若缺失，安装向导会自动下载并静默安装引导程序——**这一步需要联网**，离线机器需预先装好 Runtime。应用运行期间读文档不联网。

---

## 本地开发

### 环境要求

| 组件 | 要求 |
|---|---|
| 操作系统 | Windows 10 / 11，x64 |
| Node.js | ≥ 18 |
| WebView2 Runtime | 运行时必需（Win11 内置） |
| MSVC C++ 生成工具 + Windows SDK | Visual Studio Installer 勾选「使用 C++ 的桌面开发」，Tauri 硬前置 |
| Rust 工具链 | rustup stable，目标 `x86_64-pc-windows-msvc` |
| 磁盘空间 | ≥ 15GB（工具链 + 依赖 + 产物） |

`node -v`、`rustc --version`、`cargo --version` 均有输出即就绪。不要用 MinGW 代替 MSVC。

### 常用命令

| 命令 | 作用 |
|---|---|
| `npm install` | 安装前端依赖 |
| `npm run vendor` | 用 esbuild 把依赖打进 `ui/vendor/`（改依赖后需重跑） |
| `npm run notices` | 重新生成第三方许可声明（依赖版本变化后需重跑；`npm run dist` 会自动执行） |
| `npm start` | 开发模式启动（用 `tauri.dev.conf.json`，数据隔离，带沙箱兼容参数） |
| `npm run icon` | 重新生成应用图标 |
| `npm run sync-version` | 按 `package.json` 同步版本到各源文件 |
| `npm test` | 快速回归：配置迁移 / 渲染前文本层 / HTML 切分 127 项 + 产物断言 77 项 |
| `npm run test:state` | 只跑配置迁移与异常日志出口（stub 浏览器环境，驱动真实模块） |
| `npm run test:artifact` | 只跑打包产物断言的分支 |
| `npm run test:e2e` | 端到端冒烟：真实 `ui/` 跑在无头 Edge 里，mock 掉 Tauri 后端，329 条断言（需已装 Edge，可用 `CHROME_PATH` 指定） |
| `npm run test:all` | 三层串跑（127 + 77 + 329） |
| `node scripts/make-big-md.mjs` | 生成大文档样本（默认 15MB 写到 `.tmp/`；`--shape table` 生成整篇一张大表格），用于测大文档渲染与体积边界 |
| `npm run dist` | 一键打包：校验工作区 → 构建 NSIS → **产物断言** → 拷产物 → 更新 CHANGELOG → 提交发布元数据 |

`package.json` 的 `version` 是唯一版本源；`ui/js/build-info.js` 由同步脚本生成，勿手改。

---

## 目录结构

```
QingmiaoReader/
├─ ui/                    前端（Tauri frontendDist 指向 ../ui）
│  ├─ index.html          入口（SVG 图标符号表 + 首帧脚本）
│  ├─ styles.css          样式（主题令牌 + Markdown 排版）
│  ├─ js/                 前端模块（state / tree / tabs / render / search 等）
│  ├─ fonts/              内置字体子集（瞄楷 / 瞄宋，OFL 1.1）
│  └─ vendor/             esbuild 产物（不进版本库）
├─ src-tauri/             Tauri 工程
│  ├─ src/                 Rust 命令（文件读取、图片、窗口状态、日志）
│  ├─ nsis/                NSIS 语言文件与安装器 hooks
│  ├─ capabilities/       权限配置
│  ├─ THIRD-PARTY-NOTICES.txt  第三方许可声明（随安装包分发，由脚本生成）
│  └─ tauri.*.conf.json   开发 / 发布 / 默认配置
├─ scripts/               vendor / 字体子集 / 许可声明 / 图标 / 版本同步 / 打包
├─ testdocs/              测试素材（各专项测试 md、图片、音视频）
├─ docs/                  公开文档
│  ├─ CHANGELOG.md        版本更新记录
│  └─ legal/              许可证正文（OFL、MIT、BSD、Apache、EPL）
├─ LICENSE                软件许可全文（PolyForm Noncommercial 1.0.0）
├─ NOTICE                 版权与 Required Notice 声明
├─ release-*/             历史打包产物
└─ README.md
```

前端单独收进 `ui/` 是硬要求：Tauri 的 codegen 用裸 `WalkDir` 遍历 `frontendDist`，不支持忽略规则，指向仓库根会扫到 `node_modules` 与构建目录而编译失败。

---

## 文档索引

| 文档 | 内容 |
|---|---|
| [docs/CHANGELOG.md](docs/CHANGELOG.md) | 各版本更新记录与安装包路径 |
| [testdocs/](testdocs/) | Markdown 全元素与专项测试文档 |
| [docs/legal/](docs/legal/) | 第三方许可证正文（OFL 1.1、MIT、BSD-3、Apache-2.0、EPL-2.0） |

> 产品需求、开发说明、开发计划、人工测试用例等内部设计文档不在公开仓库中。

---

## 许可

> Required Notice: Copyright (c) 2026 maxiaorou

本项目**源码公开**（source-available），但不是 OSI 定义的开源软件——开源许可要求允许商业使用，而本项目不允许。

本软件按 [PolyForm Noncommercial License 1.0.0](LICENSE) 授权（[官方页面](https://polyformproject.org/licenses/noncommercial/1.0.0/)）：

- **免费使用**：个人学习、研究、爱好、娱乐等非商业用途，以及教育机构、慈善组织、公共科研机构、政府机构等非商业组织，可免费使用、修改和分发
- **商业用途**：任何以商业利益或报酬为目的的使用，须另行取得作者授权 
- **再分发**：必须附带 [LICENSE](LICENSE) 全文与 [NOTICE](NOTICE) 中的版权 / Required Notice 声明，不得移除
- **第三方组件**：内置字体与前端库仍按各自许可授权，见下节；软件许可与第三方声明会随安装包一起安装到程序目录

---

## 第三方许可

内置两款正文字体是子集化字体，按 SIL Open Font License 1.1 分发：

| 界面名 | 基于 | 上游版权 |
|---|---|---|
| 瞄楷 | LXGW WenKai 1.530 | Copyright 2021-2026 LXGW；声明保留字体名 `霞鹜` / `LXGW` 等 |
| 瞄宋 | Source Han Serif CN 2.003 | © 2017-2024 Adobe；声明保留字体名 `Source` |

子集化属于 OFL 定义的「修改版」，而两款上游字体都声明了保留字体名，OFL 第 3 条禁止修改版沿用保留名。因此包内字体名已改为自有名称（注册名 MiaoReader WenKai / MiaoReader Serif SC，界面标「瞄楷 / 瞄宋」），字体内部的版权行与 OFL 声明原样保留；`scripts/build-fonts.py` 在生成时会自检「主名里不含任何保留名」。界面上标「霞鹜文楷子集 / 思源宋体子集」是在说明来源，不是把上游字体名当作本字体名使用。

前端渲染库（marked、highlight.js、KaTeX、Mermaid、DOMPurify 及其传递依赖，含 EPL-2.0 的 elkjs）的版权行与各许可全文，随包发布在安装目录的 `THIRD-PARTY-NOTICES.txt`（`npm run notices` 生成，`npm run dist` 自动重跑）。安装向导的许可页展示本软件许可（PolyForm Noncommercial 1.0.0），并指向 `THIRD-PARTY-NOTICES.txt`；该文件与 `LICENSE.txt` 都会随安装包安装到程序目录。字体与库全部内置、不联网获取，所以许可正文本身也必须随包走。

---

## 已知边界

- 目前只扫描、渲染 `.md` / `.markdown`；其他文本格式尚未接入
- 本地音视频上限 200MB（`mp4` `webm` `ogv` `mp3` `m4a` `wav` `ogg` `flac`）；播放不自动开始
- 目录很大时（如误选盘根）扫描期间界面不卡，但**没有百分比进度**，只显示「已达扫描上限」这类结果
- 查找命中上限 2000 处；跨标签分隔的词（如跨 `<strong>`）无法匹配；流程图与公式里的文字不参与查找
- 全目录查找上限 300 份文件、单份 2MB、每份最多列 3 处上下文；只搜正文，不搜文件名（文件名走左栏筛选）
- 被标签分隔的词与超大文档的分块渲染是文本节点遍历的固有边界
- 打包字体是 ASCII + GB2312 的子集（7552 字），生僻字会逐字回退到系统字体（同一段落里字体可能不完全一致）；子集版字体名与上游不同（OFL 保留字体名条款，见上节）
- 重命名跟随只在同一个根目录内找：跨文件夹移动、或同目录里恰好另有一份「大小 + 修改时间完全相同」的文件时不猜，仍按「文件已不存在」提示（手动重开即可）
- 导出 PDF / Word / HTML 不在范围内，应用内不提供打印或另存为入口
- 端到端测试跑在 mock 后端上，权限被拒、媒体协议在 WebView2 里的真实表现测不到，需打包后真机确认
- 数据源自本地文件，不做云同步；阅读位置存在本机

---

## 致谢

感谢以下项目的开发者，有你们的开源，才促成了轻瞄的诞生。

| 项目 | 功能 |
|---|---|
| **marked** 与 **marked-footnote** |  把 Markdown 解析成 HTML，连脚注一起 |
| **DOMPurify** |  替我挡住文档里夹带的脚本，我不用自己再写一套过滤 |
| **highlight.js** |  代码高亮，让代码块看起来像代码 |
| **KaTeX** |  数学公式，按 TeX 的规矩排 |
| **Mermaid** |  写几行文字就能出来流程图和时序图 |
| **Tauri** |  应用外壳，窗口、文件对话框、单实例都是它给的 |
| **WebView2** |  界面交给系统自带的内核渲染，安装包才能只有几 MB |

- marked: https://github.com/markedjs/marked
- marked-footnote: https://github.com/bent10/marked-extensions
- DOMPurify: https://github.com/cure53/DOMPurify
- highlight.js: https://highlightjs.org/
- KaTeX: https://github.com/KaTeX/KaTeX
- Mermaid: https://github.com/mermaid-js/mermaid
- Tauri: https://github.com/tauri-apps/tauri
- WebView2: https://learn.microsoft.com/microsoft-edge/webview2/（微软提供的系统运行时，非开源）
- 霞鹜文楷 LXGW WenKai: https://github.com/lxgw/LxgwWenKai
- 思源宋体 Source Han Serif: https://github.com/adobe-fonts/source-han-serif
