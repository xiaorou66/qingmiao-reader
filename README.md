# 轻瞄阅读器（Qingmiao Reader）

轻瞄阅读器 Qingmiao Reader 简称 QM Reader。**轻瞄一眼，只看不写...**

QM 也寓意 Quick Markdown —— A lightweight Markdown reader, quick to view, read-only.

**轻瞄是一个轻量阅读器，体积不到 10 MB，启动快、占用小，专注查看 AI 工作流中的 Markdown、代码、配置、文本、图片与音视频。**

在轻瞄中不支持预览的文件在目录树里灰显可见。

软件本体**不主动发起**任何网络请求——不检查更新、不上报使用数据、不拉取远程配置。唯一连接网络的是文档中可能引用的网络图片 / 视频等资源。网络资源默认被拦截，以占位块显示；只有用户点击占位块的「加载本次」或「始终允许」，或把设置里的「网络资源加载策略」改为始终允许时才会加载，**选择权在用户手中**。

![界面预览-默认效果](docs/images/默认预览效果.png)

![界面预览-暗黑色主题](docs/images/查看skill效果-深色.png)

![界面预览-视频播放](docs/images/视频播放.png)

![界面预览-图片预览](docs/images/图片预览.png)


---

## 主要功能

- **只读浏览**：目录树 + 多标签，一次翻开多份文件；不提供任何写文件能力，源文件哈希不变。文件在资源管理器里被重命名或移动后标签自动跟随，不用重开
- **多类型文件**：Markdown 之外，图片（png / jpg / jpeg / gif / webp / svg / bmp / ico / avif）、音视频（mp4 / webm / ogv / mp3 / m4a / wav / ogg / oga / flac）与代码 / 配置 / 纯文本（py / js / ts / sh / ps1 / json / yaml / html / css / txt 等 46 种）都能直接打开；打不开的文件在目录树里置灰显示
- **图片查看**：打开图片时按尺寸自动适配窗口，可手动缩放、拖动、双击切换显示状态，同一目录的图片可左右翻页（箭头或 `←` `→`），图片预览背景采用棋盘格底，方便查看各类透明图片
- **音视频播放**：音视频可在标签页中播放，默认不自动播放，最多同时打开 10 个
- **代码视图**：整篇按扩展名做语法高亮，带行号与复制按钮；不做任何执行，纯文本（txt / rst / log / env / mdx）不上色
- **筛选定位**：左栏按文件名实时筛选（漏斗图标），可拖宽目录树或整体收起；目录树支持键盘操作（`↑↓` 文件上下选中、`←→` 子目录收起展开、`Enter` 打开）
- **收藏夹**：点击路径区右侧小五角星图标即可一键收藏当前目录（最多可收藏 20 个），点击右上角五星图标打开收藏列表，可重命名、单独取消收藏，也可一键清空
- **舒适排版**：四套主题（浅色 / 深色 / 护眼绿 / 暖纸）、字号四档（14 / 16 / 18 / 20）、正文行高三档，目前有 5 种字体可选
- **文件内查找**：`Ctrl+F` 或点击顶栏搜索图标可在当前文件中查找；点击**全目录查找**时，会搜索当前目录中的 Markdown 与代码 / 配置 / 纯文本文件（图片、音视频不搜）
- **内容大纲导航**：Markdown 文档的标题会自动生成大纲，显示在右侧，大纲栏可展开收起，随正文滚动高亮当前章节
- **完整渲染**：支持Markdown中的表格、代码块（行号 + 复制按钮）、公式（KaTeX）、流程图（Mermaid）、脚注、折叠块的正常渲染
- **系统托盘**：关窗隐藏到托盘，右键「退出轻瞄」，左键把窗口显示 / 置前

## 快捷键

| 按键 | 作用 |
|---|---|
| `Ctrl+O` | 打开文件 |
| `Ctrl+B` | 收起 / 展开目录树 |
| `Ctrl+F` | 在文件中查找（也可点顶栏搜索图标） |
| `Ctrl+Tab` | 下一个标签 |
| `Ctrl+W` | 关闭当前标签 |
| `Ctrl+Shift+W` | 关闭全部标签 |
| `Ctrl+Shift+T` | 恢复刚关闭的标签 |
| `Ctrl+\` | 展开 / 收起大纲 |
| `F5` | 刷新当前文件 |
| `Ctrl+R` | 刷新当前目录（左栏文件列表） |
| `Esc` | 关闭弹层 / 查找框 / 全目录查找结果 |

图片标签下另有 `←` `→` 翻到同目录的上一张 / 下一张（焦点在输入框时不生效，不抢打字）。

---

## 安装与使用

1. 到 [Releases](../../releases) 下载 `QingmiaoReader_x.x.x_x64-setup.exe`
2. 双击安装（简体中文向导，可选「仅我 / 所有用户」、是否创建桌面快捷方式）
3. 启动后点顶栏**打开文件夹**或**打开文件**，也可把文件夹 / 单个文件拖进窗口，或在路径框输入路径后回车
4. 若想把轻瞄设为某类文件的默认打开方式（双击即用轻瞄打开）：右键该类型的任意文件（如 `.md`）→「打开方式」→「选择其他应用」→ 选 QingmiaoReader 并勾选「始终使用此应用打开 `.md` 文件」。轻瞄**不会主动抢默认程序**；想换回其他程序，同样在右键「打开方式」里选回并设为始终即可。设为默认后文件图标按类别显示轻瞄自带的文件类型图标（代码 / 配置 / 文本 / 文档 / 图片 / 视频 / 音频），不会变成程序图标。

**卸载会清除本机阅读痕迹**：最近打开的文件路径、已开标签、收藏的文件夹、阅读位置记录、窗口位置、设置与运行日志都存放在应用数据目录，卸载时一并删除，不残留「读过哪些本地文件」的记录。

仅支持在 Windows 10 / 11 x64 上安装。Win11 内置 WebView2 Runtime；Win10 上若缺失，安装向导会自动下载并静默安装引导程序——**这一步需要联网**，离线机器需预先装好 Runtime。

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
| `node scripts/make-filetype-icons.js` | 重新生成 16 类文件类型图标（`src-tauri/icons/filetype/`，供文件关联的 `DefaultIcon` 引用） |
| `npm run sync-version` | 按 `package.json` 同步版本到各源文件 |
| `npm run bump patch\|minor` | 递增 `package.json` 的版本号（patch / minor）并自动同步各源文件（内部调用 sync-version） |
| `npm test` | 快速回归测试 |
| `npm run test:state` | 只跑配置迁移与异常日志出口 |
| `npm run test:artifact` | 只跑打包产物断言 |
| `npm run test:e2e` | 端到端冒烟测试（需已装 Edge，可用 `CHROME_PATH` 指定） |
| `npm run test:all` | 三层测试串跑 |
| `npm run dist` | 一键打包：构建 NSIS 并做产物断言 |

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
│  ├─ resources/help/      内置帮助页随包 md（关于 / 帮助中心 / 更新日志 / 免责声明 + img/）
│  ├─ nsis/                NSIS 语言文件与安装器 hooks
│  ├─ capabilities/       权限配置
│  ├─ THIRD-PARTY-NOTICES.txt  第三方许可声明（随安装包分发，由脚本生成）
│  └─ tauri.*.conf.json   开发 / 发布 / 默认配置
├─ scripts/               vendor / 字体子集 / 许可声明 / 图标 / 版本同步 / 打包
├─ docs/                  公开文档
│  ├─ images/             README 截图
│  └─ legal/              许可证正文（OFL、MIT、BSD、Apache、EPL）
├─ LICENSE                软件许可全文（PolyForm Noncommercial 1.0.0）
├─ NOTICE                 版权与 Required Notice 声明
└─ README.md
```

---

## 文档索引

| 文档 | 内容 |
|---|---|
| [docs/legal/](docs/legal/) | 第三方许可证正文（OFL 1.1、MIT、BSD-3、Apache-2.0、EPL-2.0） |

> 产品需求、开发说明、开发计划、人工测试用例等内部设计文档不在公开仓库中。

---

## 许可

> Required Notice: Copyright (c) 2026 maxiaorou

本项目**源码公开**（source-available），但不是 OSI 定义的开源软件。

本软件按 [PolyForm Noncommercial License 1.0.0](LICENSE) 授权（[官方页面](https://polyformproject.org/licenses/noncommercial/1.0.0/)）：

- **免费使用**：个人学习、研究、爱好、娱乐等非商业用途，以及教育机构、慈善组织、公共科研机构、政府机构等非商业组织，可免费使用、修改和分发
- **商业用途**：任何以商业利益或报酬为目的的使用，须另行取得作者授权
- **再分发**：必须附带 [LICENSE](LICENSE) 全文与 [NOTICE](NOTICE) 中的版权 / Required Notice 声明，不得移除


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
