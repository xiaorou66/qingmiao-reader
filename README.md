# 轻瞄阅读器（Qingmiao Reader）


轻瞄阅读器 Qingmiao Reader —— **轻瞄一眼，只读不写...**

****轻瞄是一个轻量的本地文件阅读器，安装包约 13 MB，启动快、占用小，专注查看 AI 工作流中的 Markdown、PDF、脑图、代码、配置、文本、图片和音视频。****

轻瞄只负责阅读，不做编辑、不替代 IDE。左侧目录和右侧大纲均可收起；两栏全部收起后，只保留安静的内容窗口，让阅读更专注。。

软件本体不主动发起任何网络请求：不检查更新、不上报使用数据、不拉取远程配置。文档中引用的网络图片、视频等资源默认拦截，以占位块显示。只有当你点击「加载本次」「始终允许」，或在设置中把网络资源加载策略改为「始终允许」时，才会加载。

**是否联网，由你决定。**

## 界面展示

**让我轻轻的瞄一眼，然后慢慢的靠近你...**

![界面预览-启动首页](docs/images/启动首页.png)

![界面预览-默认效果](docs/images/默认预览效果.png)

![界面预览-其它四个主题色](docs/images/其它四个主题色.png)

![界面预览-专注阅读模式](docs/images/专注阅读模式.png)

![界面预览-专注阅读模式-深色](docs/images/专注阅读模式-深色.png)

![界面预览-暗黑色主题](docs/images/查看skill效果-深色.png)

![界面预览-视频播放](docs/images/视频播放.png)

![界面预览-图片预览](docs/images/图片预览.png)

![界面预览-PDF预览](docs/images/PDF预览.png)

![界面预览-脑图预览](docs/images/脑图预览.png)



---

## 主要功能

- **文件管理**：目录树、多标签、文件名筛选、目录收藏
- **专注阅读**：目录和大纲可收起，正文独占窗口、正文独占窗口、主题与排版可自定义
- **内容检索**：正文搜索、大纲导航、当前章节高亮
- **多格式预览**：支持 Markdown、PDF、脑图、代码、配置、文本、图片、音视频
- **Markdown 查看**：内容区可调整字号、行高和字体
- **PDF 查看**：本地渲染，支持缩放、翻页、缩略图和文本复制
- **脑图查看**：可切换布局、缩放、折叠节点和查看备注
- **代码视图**：语法高亮、行号、复制，只预览不执行
- **图片与媒体**：图片可缩放、拖动、翻页、音视频标签播放
- **本地优先**：默认不加载网络资源，阅读记录仅存本地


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
2. 双击安装，简体中文向导，可创建创建桌面快捷方式
3. 启动后点顶栏**打开文件夹**或**打开文件**，也可把文件夹 / 单个文件拖进窗口，或在路径框输入路径后回车
4. **设为默认打开工具**：在文件上右键 →「打开方式」→「选择其他应用」→ 选择 “轻瞄阅读器”，并勾选「始终使用此应用打开」。轻瞄不会主动抢占默认程序，可随时在系统设置中改回；设置后文件会显示对应类型图标。

**卸载时可选择是否清除本机阅读痕迹**：最近打开的文件路径、已开标签、收藏的文件夹、阅读位置记录、窗口位置、设置与运行日志都存放在应用数据目录；在卸载确认页勾选「删除应用程序数据」即一并删除，默认不勾选，数据保留。

仅支持在 Windows 10 / 11 x64 上安装。Win11 内置 WebView2 Runtime；Win10 上若缺失，安装向导会自动下载并静默安装引导程序——**这一步需要联网**，离线机器需预先装好 Runtime。

---

## 支持文件格式

| 类别 | 扩展名（不含点） | 数量 |
| --- | --- | --- |
| Markdown 文档 | `md` `markdown` | 2 |
| 图片 | `png` `jpg` `jpeg` `gif` `webp` `svg` `bmp` `ico` `avif` | 9 |
| 音视频 | `mp4` `webm` `ogv` `mp3` `m4a` `wav` `ogg` `oga` `flac` | 9 |
| PDF 文档 | `pdf` | 1 |
| 脑图 | `xmind` `mm` | 2 |
| 脚本与编程 | `py` `js` `mjs` `cjs` `ts` `ps1` `sh` `bash` `zsh` `rs` `go` `java` `c` `h` `cpp` `cc` `hpp` `cs` `rb` `php` `sql` `kt` `swift` `lua` `r` `pl` `diff` `patch` | 28 |
| 配置与标记 | `json` `yaml` `yml` `toml` `ini` `xml` `wxml` `html` `htm` `css` `scss` `less` `wxss` | 13 |
| 纯文本 | `txt` `rst` `log` `env` `mdx` | 5 |

未知扩展名不做文本兜底，不支持的文件在目录树里灰显。

---

## 文档索引

| 文档 | 内容 |
|---|---|
| [docs/legal/](docs/legal/) | 第三方许可证正文（OFL 1.1、MIT、BSD-3、Apache-2.0、EPL-2.0） |

---

## 许可

> Required Notice: Copyright (c) 2026 maxiaorou

本项目**源码公开**（source-available），但不是 OSI 定义的开源软件。

本软件按 [PolyForm Noncommercial License 1.0.0](LICENSE) 授权（[官方页面](https://polyformproject.org/licenses/noncommercial/1.0.0/)）：非商业用途免费；商业用途须另行取得作者授权。再分发须保留 [LICENSE](LICENSE) 与 [NOTICE](NOTICE) 中的 Required Notice 声明。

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
| **PDF.js** |  在本地把 PDF 每页渲染成画布，不联网、不上传 |
| **Tauri** |  应用外壳，窗口、文件对话框、单实例都是它给的 |
| **WebView2** |  界面交给系统自带的内核渲染，安装包才能只有几 MB |

- marked: https://github.com/markedjs/marked
- marked-footnote: https://github.com/bent10/marked-extensions
- DOMPurify: https://github.com/cure53/DOMPurify
- highlight.js: https://highlightjs.org/
- KaTeX: https://github.com/KaTeX/KaTeX
- Mermaid: https://github.com/mermaid-js/mermaid
- PDF.js（pdfjs-dist）: https://github.com/mozilla/pdf.js
- Tauri: https://github.com/tauri-apps/tauri
- WebView2: https://learn.microsoft.com/microsoft-edge/webview2/（微软提供的系统运行时，非开源）
- 霞鹜文楷 LXGW WenKai: https://github.com/lxgw/LxgwWenKai
- 思源宋体 Source Han Serif: https://github.com/adobe-fonts/source-han-serif
