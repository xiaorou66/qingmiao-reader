// 轻瞄阅读器 —— Rust 侧。
//
// 两条硬约束（DEV 1.1）：
// 1. 零写回：这里不实现任何写源文件的命令。唯一的写操作是 `write_state`，
//    写入路径固定为应用数据目录下的 state.json，**不接受任何路径参数**。
// 2. 读文件一律走自写命令，不引入 tauri-plugin-fs 的宽泛目录读权限
//    （那等于把整盘读权限交给前端）。
//
// 约定：每个命令只接收一个 `req` 结构体，且结构体带 `deny_unknown_fields`——
// 前端多传任何字段（例如试图塞进一个 path）都会被拒绝。

// 生产构建隐藏 Windows 控制台窗口（默认 console 子系统会额外弹一个黑窗）。
// debug 构建保留控制台，方便看报错日志。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, State, WebviewUrl, WebviewWindowBuilder,
};

// ── 通用 ────────────────────────────────────────────────────

/// 命令错误：kind 供前端分支处理，message 供显示。
#[derive(Debug, Serialize)]
struct CmdError {
    kind: &'static str,
    message: String,
}

fn err(kind: &'static str, message: impl Into<String>) -> CmdError {
    CmdError { kind, message: message.into() }
}

fn io_err(e: std::io::Error, path: &Path) -> CmdError {
    let kind = match e.kind() {
        ErrorKind::NotFound => "not_found",
        ErrorKind::PermissionDenied => "permission_denied",
        _ => "io",
    };
    err(kind, format!("{}：{}", path.display(), e))
}

fn mtime_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 把同步 IO 挪到阻塞线程池。
///
/// 这些命令都是「一次读完」：50MB 文本要读盘 + UTF-8/GBK 解码，20MB 图片与 200MB 媒体
/// 还要各自过一次 base64。全在 IPC 主线程上做，就是一次几百毫秒到几秒的整窗卡顿
/// （拖动、滚动、点关闭全无响应）。命令改成 `async` 后，主线程只负责收发。
async fn blocking<T, F>(f: F) -> Result<T, CmdError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, CmdError> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| err("join", format!("后台任务异常终止：{e}")))?
}

/// 当前时间（毫秒）。只用于备份文件的命名，不参与任何业务判断。
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

mod logger;
mod mindmap;
mod redact;

/// 绝对化但不解析符号链接，且**不产生 `\\?\` 前缀**（std::path::absolute 的行为）。
/// 这避开了 PRD 4.8 提到的路径规范化差异。
fn abs_path(input: &str) -> Result<PathBuf, CmdError> {
    std::path::absolute(Path::new(input)).map_err(|e| io_err(e, Path::new(input)))
}

/// 把可能带 Windows 长路径前缀的路径还原成普通路径，供返回给前端展示 / 拼接。
/// Tauri 的 resource_dir() 在安装态可能给出带 `\\?\` 前缀的路径；前缀是 IO 方言，
/// 不是路径身份，更不能与前端拼出的 `/` 混用——verbatim 路径不认正斜杠，
/// 一旦拼成 `\\?\C:\...\help/about.md`，读盘直接报 os error 123。
fn plain_path(p: &Path) -> String {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return rest.to_string();
    }
    s.into_owned()
}

/// 长路径：Windows 的 MAX_PATH 是 260，超了 `fs::read` / `fs::read_dir` 一律
/// `The filename or extension is too long`（os error 206）。`\\?\` 前缀把它绕开。
///
/// **只在真正的 IO 调用处加，不加到返回给前端的路径上**：前缀一旦进了标签路径，
/// 用户看到的、存进 state.json 的、跟旧存档比的全都变形，还会破坏「零写回」之外
/// 的所有路径同一性判断。前缀是 IO 方言，不是路径身份。
///
/// 阈值取 240 而不是 260：多段路径在拼接后还会再加文件名，留出余量。
fn io_path(p: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = p.as_os_str().to_string_lossy();
        // verbatim 路径（`\\?\` 前缀）不接受正斜杠：混进 `/` 会报 os error 123。
        // 前端从 help_dir 拿到目录后按 `dir/file` 拼过正斜杠，这里统一收回反斜杠。
        if raw.starts_with(r"\\?\") {
            return PathBuf::from(raw.replace('/', "\\"));
        }
        if raw.chars().count() < 240 {
            return p.to_path_buf();
        }
        let s = raw.replace('/', "\\");
        // UNC（\\server\share）必须走 \??\UNC\ 形式，否则前缀后仍是错的
        if let Some(rest) = s.strip_prefix(r"\\") {
            return PathBuf::from(format!(r"\\?\UNC\{rest}"));
        }
        return PathBuf::from(format!(r"\\?\{s}"));
    }
    #[cfg(not(windows))]
    {
        p.to_path_buf()
    }
}

// ── 2.1 scan_dir ────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ScanReq {
    root: String,
    /// 跳过的目录名（前端配置传入，便于将来做成设置项）
    skip: Vec<String>,
    /// 前端自增的扫描代际。旧前端不带该字段时按 0 处理。
    #[serde(default)]
    gen: u64,
}

#[derive(Debug, Serialize)]
struct MdEntry {
    /// 绝对路径（Windows 原生分隔符）
    path: String,
    /// 相对 root 的路径，统一用 `/`
    rel: String,
    size: u64,
    /// 修改时间，毫秒时间戳
    mtime: u64,
}

#[derive(Debug, Serialize)]
struct ScanResp {
    entries: Vec<MdEntry>,
    /// 因超出上限而停止扫描
    truncated: bool,
    /// 被跳过规则排除的目录个数
    skipped_dirs: usize,
    /// 被新一次扫描取代而提前退出（此时 entries 不完整，调用方必须丢弃）
    cancelled: bool,
}

/// 可作为文档打开的扩展名。扫描本身**不再按扩展名过滤**——目录树要看得见整个
/// 文件夹（含代码、配置、图片），才能判断「这个 skill 里有什么」；能否打开由前端
/// 按扩展名决定并把不支持的灰显。`classify_open_args` 仍用它判定启动参数：
/// 命中即直接打开，未命中但文件存在则交给前端提示「不支持」。
const MD_EXTS: [&str; 2] = ["md", "markdown"];
/// 代码 / 配置 / 纯文本扩展名：与前端 `ui/js/filetypes.js` 的 `CODE_LANG` 键**一一对应**
/// （顺序也一致，便于逐项核对）。只用于放行启动参数，不登记文件关联。
/// 用切片而不是定长数组：将来加扩展名时不必同步改长度，写错长度会直接编译失败。
const CODE_EXTS: &[&str] = &[
    "py", "js", "mjs", "cjs", "ts", "ps1", "sh", "bash", "zsh", "rs", "go", "java", "c", "h",
    "cpp", "cc", "hpp", "cs", "rb", "php", "sql", "kt", "swift", "lua", "r", "pl", "diff", "patch",
    "json", "yaml", "yml", "toml", "ini", "xml", "wxml", "html", "htm", "css", "scss", "less",
    "wxss", "txt", "rst", "log", "env", "mdx",
];
/// 安全上限：一次扫描最多返回 10 万个文件，避免误选磁盘根目录时跑不完
const SCAN_CAP: usize = 100_000;
/// 目录递归深度上限：链接去重之外的第二道保险（去重靠 canonical 路径，深度防病态目录树）
const MAX_SCAN_DEPTH: usize = 64;

/// 扫描代际。前端每发一次扫描就写一个新值，旧扫描在下一个检查点自觉退出。
/// 用全局静态而不是 `State`：扫描跑在阻塞线程池里，从那里取 `State` 要额外的生命周期束缚。
static SCAN_GEN: AtomicU64 = AtomicU64::new(0);

fn is_md(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| MD_EXTS.iter().any(|x| e.eq_ignore_ascii_case(x)))
        .unwrap_or(false)
}

fn is_code(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| CODE_EXTS.iter().any(|x| e.eq_ignore_ascii_case(x)))
        .unwrap_or(false)
}

/// 启动参数能否直接打开：目录、Markdown 文档、代码 / 配置 / 纯文本、图片、本地音视频、PDF、XMind 脑图。
///
/// 图片复用 `mime_of` 判定、音视频复用 `media_mime_of` 判定、PDF 复用 `pdf_mime_of` 判定、
/// 脑图复用 `mindmap_mime_of` 判定，而不是另列一张表——这几张表分别是图片 / 媒体 / PDF / 脑图
/// 类型的唯一事实源（`image_src` / `read_image`、`media_src` / `read_media`、`read_pdf`、
/// `read_mindmap` 都按它们准入），另列一份必然与它们分叉，
/// 分叉的表现是「命令行能打开、点开却报不支持」。
///
/// 注意这只影响**命令行 / 第二实例转发**。系统双击图片 / 音视频 / PDF / 脑图仍走系统默认程序：
/// 文件关联（tauri.conf.json 与安装钩子）按类别登记的是「打开方式」候选，不会被本应用抢走。
fn is_openable_arg(path: &Path) -> bool {
    is_md(path)
        || is_code(path)
        || mime_of(path).is_some()
        || media_mime_of(path).is_some()
        || pdf_mime_of(path).is_some()
        || mindmap_mime_of(path).is_some()
}

/// 递归扫描。返回 true 表示应停止（达到上限，或被新一次扫描取代）。
/// 读不了的目录静默跳过（单个目录无权限不应让整个扫描失败）。
#[allow(clippy::too_many_arguments)]
fn scan_rec(
    dir: &Path,
    root: &Path,
    skip: &HashSet<String>,
    visited: &mut HashSet<PathBuf>,
    depth: usize,
    gen: u64,
    out: &mut Vec<MdEntry>,
    skipped_dirs: &mut usize,
    // 已遍历的目录项总数，**跨整棵扫描树累计**（由调用方持有、层层传入）
    seen: &mut usize,
) -> bool {
    if depth > MAX_SCAN_DEPTH {
        *skipped_dirs += 1;
        return false;
    }
    let rd = match fs::read_dir(io_path(dir)) {
        Ok(rd) => rd,
        Err(_) => return false,
    };
    for entry in rd.flatten() {
        if out.len() >= SCAN_CAP {
            return true;
        }
        // 每 512 项查一次代际：查得太密等于每项一次原子读，太疏则用户换了目录还在扫旧盘。
        // 计数必须跨整棵树累计：若每个目录各自从 0 数起，「一堆小目录」组成的树里没有哪个
        // 目录凑得够 512 项，检查点永不触发，用户换了目录后旧扫描会一路跑完整个上限。
        *seen += 1;
        if *seen % 512 == 0 && SCAN_GEN.load(Ordering::Relaxed) != gen {
            return true;
        }
        // file_type 不跟随符号链接，所以链接目录的 is_dir() 为 false——早先版本
        // 因此直接跳过（注释写的是「避免环」），代价是用 junction 组织的笔记库整个扫不到。
        // 现在改为「跟随 + canonical 去重」：同一处只进一次，真环也会在撞上 visited 时停下。
        let ft = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => continue,
        };
        let path = entry.path();
        let is_link = ft.is_symlink();
        let follows_dir = if ft.is_dir() {
            true
        } else if is_link {
            fs::metadata(io_path(&path)).map(|m| m.is_dir()).unwrap_or(false)
        } else {
            false
        };
        if follows_dir {
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if skip.contains(&name) {
                *skipped_dirs += 1;
                continue;
            }
            if is_link {
                match fs::canonicalize(&path) {
                    Ok(c) => {
                        if !visited.insert(c) {
                            continue;
                        }
                    }
                    Err(_) => continue,
                }
            }
            if scan_rec(&path, root, skip, visited, depth + 1, gen, out, skipped_dirs, seen) {
                return true;
            }
        } else if ft.is_file() || is_link {
            // 元数据取不到（超长路径 / 扫描途中被删）也照收：文件在树里看得见、点得开，
            // 比「树里没有、用户以为丢了」好。size=0 只是少显示一个数字。
            let (size, mtime) = match fs::metadata(io_path(&path)) {
                Ok(m) => (m.len(), mtime_ms(&m)),
                Err(_) => (0, 0),
            };
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            out.push(MdEntry {
                path: path.to_string_lossy().into_owned(),
                rel,
                size,
                mtime,
            });
        }
    }
    false
}

/// 扫描是**阻塞**的：误选磁盘根目录时 10 万文件能跑好几秒。
/// 命令本身是 `async` + `spawn_blocking`，跑在阻塞线程池上，主线程（WebView 的 IPC
/// 处理与 UI）不被占住——否则这段时间窗口是真的无响应，连「取消」都点不动。
#[tauri::command]
async fn scan_dir(req: ScanReq) -> Result<ScanResp, CmdError> {
    SCAN_GEN.store(req.gen, Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || scan_blocking(req))
        .await
        .map_err(|e| err("join", format!("扫描任务异常终止：{e}")))?
}

fn scan_blocking(req: ScanReq) -> Result<ScanResp, CmdError> {
    let root = abs_path(&req.root)?;
    // 登记为日志脱敏的根：之后该目录下的路径只记相对部分
    logger::add_root(&root);
    if !root.is_dir() {
        logger::error("scan", format!("scan_dir 失败 root={} 原因=不是文件夹", root.display()));
        return Err(err("not_a_dir", format!("{} 不是文件夹", root.display())));
    }
    let skip: HashSet<String> = req.skip.iter().map(|s| s.to_lowercase()).collect();
    let mut entries = Vec::new();
    let mut skipped_dirs = 0usize;
    let mut seen = 0usize;
    // 根目录先登记：若某个 junction 指回根，第二次就会撞上 visited
    let mut visited = HashSet::new();
    if let Ok(c) = fs::canonicalize(&root) {
        visited.insert(c);
    }
    let t0 = std::time::Instant::now();
    let truncated = scan_rec(
        &root,
        &root,
        &skip,
        &mut visited,
        0,
        req.gen,
        &mut entries,
        &mut skipped_dirs,
        &mut seen,
    );
    let cancelled = SCAN_GEN.load(Ordering::SeqCst) != req.gen;
    let ms = t0.elapsed().as_millis();
    logger::info(
        "scan",
        format!(
            "root={} 命中={} 跳过目录={} truncated={} cancelled={} 耗时={}ms",
            root.display(),
            entries.len(),
            skipped_dirs,
            truncated,
            cancelled,
            ms
        ),
    );
    if ms > 1000 {
        logger::warn("scan", format!("扫描偏慢 {}ms root={}", ms, root.display()));
    }
    Ok(ScanResp { entries, truncated, skipped_dirs, cancelled })
}

// ── 2.2 read_text ───────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PathReq {
    path: String,
}

#[derive(Debug, Serialize)]
struct TextPayload {
    text: String,
    encoding: &'static str,
    size: u64,
    mtime: u64,
}

/// 单文件上限 50MB（DEV 8：超过则拒绝打开）
const MAX_TEXT: u64 = 50 * 1024 * 1024;

fn strip_bom(bytes: &[u8]) -> &[u8] {
    bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes)
}

/// 按指定字节序解 UTF-16。必须用 `decode_without_bom_handling`：`decode()` 自带
/// BOM 嗅探，会在已经确定字节序之后再改用别的编码。
fn decode_utf16(bytes: &[u8], enc: &'static encoding_rs::Encoding) -> Option<String> {
    let (cow, had_errors) = enc.decode_without_bom_handling(bytes);
    if had_errors {
        return None;
    }
    Some(cow.into_owned())
}

/// 无 BOM 的 UTF-16 探测。带 BOM 的能一眼认出，但 Windows 上不带 BOM 的 UTF-16 很常见
/// （部分工具写文件时不写 BOM），而纯 ASCII 的 UTF-16 **会被 UTF-8「成功」解码**——
/// 结果是一屏夹着 NUL 的乱码，且没有任何提示。这正是最需要防的一种。
///
/// 判据是「高位字节为 0 的占比够高，且另一侧几乎没有 0」。两个条件同时成立才认：
/// 误判的代价是把正常文件解成乱码，宁可漏判也不能误判。
/// 只看前 4KB：够判定，也避免为 50MB 的文件多扫一遍。
fn sniff_utf16(bytes: &[u8]) -> Option<(&'static encoding_rs::Encoding, &'static str)> {
    let n = bytes.len().min(4096) & !1; // 取偶数长度，按码元对齐
    if n < 2 {
        return None;
    }
    let pairs = n / 2;
    let mut even_nul = 0usize;
    let mut odd_nul = 0usize;
    for i in 0..pairs {
        if bytes[i * 2] == 0 {
            even_nul += 1;
        }
        if bytes[i * 2 + 1] == 0 {
            odd_nul += 1;
        }
    }
    // 小端：高位字节在奇数位；大端：高位字节在偶数位。
    // 「占比 ≥30%」+「比另一侧多 3 倍以上」——正常文本几乎不含 NUL，不会撞上。
    if odd_nul * 10 >= pairs * 3 && odd_nul > even_nul * 3 {
        return Some((encoding_rs::UTF_16LE, "utf-16le"));
    }
    if even_nul * 10 >= pairs * 3 && even_nul > odd_nul * 3 {
        return Some((encoding_rs::UTF_16BE, "utf-16be"));
    }
    None
}

/// 按 DEV 3.3 解码：UTF-16（BOM / 探测）→ UTF-8（剥 BOM）→ GBK 兜底 → 都失败返回 `not_text`。
///
/// UTF-16 必须排在 UTF-8 前面：它的 ASCII 内容是合法的 UTF-8 字节序列，
/// 放到后面就永远轮不到。
///
/// GBK 是 ASCII 的超集，所以 UTF-8 与 GBK 之间必须是「先 UTF-8 再 GBK」——反过来会把所有
/// UTF-8 中文文档当成 GBK 解出乱码。
fn decode_text(bytes: &[u8]) -> Result<(String, &'static str), CmdError> {
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        return decode_utf16(rest, encoding_rs::UTF_16LE)
            .map(|s| (s, "utf-16le"))
            .ok_or_else(|| err("not_text", "文件是 UTF-16 编码，但内容已损坏"));
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        return decode_utf16(rest, encoding_rs::UTF_16BE)
            .map(|s| (s, "utf-16be"))
            .ok_or_else(|| err("not_text", "文件是 UTF-16 编码，但内容已损坏"));
    }
    if let Some((enc, name)) = sniff_utf16(bytes) {
        // 再加一道：解出来必须干净且不含 NUL，否则说明猜错了，回到原链路。
        // 这样任何原本能正常打开的文件，都不会被这道探测改坏。
        if let Some(s) = decode_utf16(bytes, enc) {
            if !s.contains('\0') {
                return Ok((s, name));
            }
        }
    }
    if let Ok(s) = std::str::from_utf8(strip_bom(bytes)) {
        return Ok((s.to_string(), "utf-8"));
    }
    let (cow, _, had_errors) = encoding_rs::GBK.decode(bytes);
    if had_errors {
        return Err(err("not_text", "既不是 UTF-8、GBK，也不是 UTF-16 编码"));
    }
    Ok((cow.into_owned(), "gbk"))
}

#[tauri::command]
async fn read_text(req: PathReq) -> Result<TextPayload, CmdError> {
    blocking(move || read_text_blocking(req)).await
}

/// 读盘前的准入校验：存在 → 是文件 → 未超上限。
///
/// 错误码与文案由调用方传入，必须与抽取前逐字一致——前端 errKind() 按
/// not_a_file / too_large / unsupported_* 分支，措辞漂移会让前端走错分支。
fn admit_file(
    path: &Path,
    tag: &'static str,
    name: &str,
    max: u64,
    limit: &str,
    noun: &str,
) -> Result<fs::Metadata, CmdError> {
    let meta = fs::metadata(io_path(path)).map_err(|e| {
        logger::error(tag, format!("{name} 失败 path={} 原因={e}", path.display()));
        io_err(e, path)
    })?;
    if !meta.is_file() {
        logger::error(tag, format!("{name} 失败 path={} 原因=不是文件", path.display()));
        return Err(err("not_a_file", format!("{} 不是文件", path.display())));
    }
    if meta.len() > max {
        logger::error(
            tag,
            format!("{name} 拒绝 path={} 原因=超过 {limit} 上限 size={}", path.display(), meta.len()),
        );
        return Err(err("too_large", format!("{noun} {} 字节，超过 {limit} 上限", meta.len())));
    }
    Ok(meta)
}

/// admit_file + 类型白名单，返回 (meta, mime)。
fn admit_typed(
    path: &Path,
    tag: &'static str,
    name: &str,
    max: u64,
    limit: &str,
    noun: &str,
    code: &'static str,
    label: &str,
    mime_fn: fn(&Path) -> Option<&'static str>,
) -> Result<(fs::Metadata, &'static str), CmdError> {
    let meta = admit_file(path, tag, name, max, limit, noun)?;
    let mime = mime_fn(path).ok_or_else(|| {
        logger::error(tag, format!("{name} 拒绝 path={} 原因=不支持的{label}类型", path.display()));
        err(code, format!("不支持的{label}类型：{}", path.display()))
    })?;
    Ok((meta, mime))
}

/// 读盘 + 失败日志。各调用方的成功日志措辞不同，故只统一失败分支。
fn read_bytes(path: &Path, tag: &'static str, name: &str) -> Result<Vec<u8>, CmdError> {
    fs::read(io_path(path)).map_err(|e| {
        logger::error(tag, format!("{name} 失败 path={} 原因={e}", path.display()));
        io_err(e, path)
    })
}

fn read_text_blocking(req: PathReq) -> Result<TextPayload, CmdError> {
    let path = abs_path(&req.path)?;
    let t0 = std::time::Instant::now();
    let meta = admit_file(&path, "read", "read_text", MAX_TEXT, "50MB", "文件")?;
    let bytes = read_bytes(&path, "read", "read_text")?;
    let (text, encoding) = decode_text(&bytes).map_err(|e| {
        logger::error("read", format!("read_text 解码失败 path={} 原因={}", path.display(), e.message));
        e
    })?;
    let ms = t0.elapsed().as_millis();
    logger::debug(
        "read",
        format!("read_text path={} size={} encoding={} 耗时={}ms", path.display(), meta.len(), encoding, ms),
    );
    if ms > 500 {
        logger::warn("read", format!("读取偏慢 {}ms path={}", ms, path.display()));
    }
    Ok(TextPayload {
        text,
        encoding,
        size: meta.len(),
        mtime: mtime_ms(&meta),
    })
}

// ── 2.3 read_image ──────────────────────────────────────────

/// 单张图片上限 20MB
const MAX_IMAGE: u64 = 20 * 1024 * 1024;

fn mime_of(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        _ => return None,
    })
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { B64[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64[n as usize & 63] as char } else { '=' });
    }
    out
}

/// 单个媒体文件上限 200MB（视频普遍比图片大）
const MAX_MEDIA: u64 = 200 * 1024 * 1024;

/// 本地音视频的 MIME 白名单；不在名单内的扩展名一律拒绝
fn media_mime_of(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "ogv" => "video/ogg",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "flac" => "audio/flac",
        _ => return None,
    })
}

// ── 2.3b 本地媒体：自定义协议，不塞 base64 ──────────────────
//
// 早先把整个文件读成 base64 data URL 交给 `<video src>`，三个问题：
// ① 200MB 文件变成 267MB 字符串，Rust 侧一份、JS 侧再一份（JS 字符串按 2 字节/字符），
//    峰值到过 1GB 量级；
// ② data URL 没有字节范围，`<video>` 拖不动进度条，只能从头放到尾；
// ③ 整份常驻内存，切标签也不释放。
//
// 改为：前端先问 `media_src` 换一个不透明 id，再把协议 URL 当 src。处理器只服务
// 「登记过的 id」，**文件系统路径不出现在 URL 里**，前端因此拿不到任意读取能力——
// 与命令层同一信任级别，不用给前端任何 fs 权限。
//
// `read_media` 保留为**降级通道**：协议在个别环境不可用时，前端从 error 事件回落
// 到 data URL，行为等同老版本（能放、不能拖）。

struct MediaEntry {
    path: PathBuf,
    mime: &'static str,
    /// 登记时的文件修改时间。图片的 URL id 按 (路径, mtime) 分配：
    /// 文件没改 → 同 id → 浏览器缓存命中；文件改了 → 新 id → 不会显示旧图。
    /// 媒体侧恒传 0（no-store 本就不缓存，mtime 无意义）。
    mtime: u64,
}

/// 已登记媒体/图片的表。上限 2048 条，按登记顺序淘汰最老的——
/// 图片密集文档可能有上百张，256 会把还在视口里的图挤掉；2048 留足余量，
/// 同时不至于把「打开过的所有图片」无限挂在内存里。
///
/// 同一路径重复登记返回同一个 id：切标签反复渲染同一篇文档时，URL 保持稳定，
/// 浏览器缓存才能命中，不会每次重渲染都换一批 id、让旧图 404。
struct MediaRegistry {
    map: HashMap<u64, MediaEntry>,
    /// 键是 (路径, mtime)：图片文件被修改后 mtime 变化，会分配新 id、新 URL，
    /// 浏览器拿到的是新地址，不会吃 max-age 缓存里的旧图。
    by_path: HashMap<(PathBuf, u64), u64>,
    order: std::collections::VecDeque<u64>,
    next: u64,
    cap: usize,
}

impl Default for MediaRegistry {
    fn default() -> Self {
        Self {
            map: HashMap::new(),
            by_path: HashMap::new(),
            order: std::collections::VecDeque::new(),
            next: 0,
            cap: 2048,
        }
    }
}

impl MediaRegistry {
    fn insert(&mut self, path: PathBuf, mime: &'static str, mtime: u64) -> u64 {
        let key = (path.clone(), mtime);
        if let Some(&id) = self.by_path.get(&key) {
            return id;
        }
        if self.next == 0 {
            self.next = 1;
        }
        let id = self.next;
        self.next += 1;
        self.map.insert(id, MediaEntry { path: path.clone(), mime, mtime });
        self.by_path.insert(key, id);
        self.order.push_back(id);
        while self.order.len() > self.cap {
            if let Some(old) = self.order.pop_front() {
                // 反向索引必须同步删，否则下次登记同一路径会拿到已失效的 id
                if let Some(e) = self.map.remove(&old) {
                    self.by_path.remove(&(e.path, e.mtime));
                }
            }
        }
        id
    }
}

/// 媒体 URL 的平台差异：Windows / Android 把自定义 scheme 映射成
/// `http://<scheme>.localhost`，macOS / Linux 仍是 `<scheme>://localhost`。
/// CSP 的 `media-src` 两个形态都要放行。
fn media_url(id: u64) -> String {
    if cfg!(windows) {
        format!("http://mediasrc.localhost/{id}")
    } else {
        format!("mediasrc://localhost/{id}")
    }
}

/// 图片协议 URL，平台差异同媒体：Windows 映射成 http scheme，其余用自定义 scheme。
fn image_url(id: u64) -> String {
    if cfg!(windows) {
        format!("http://imagesrc.localhost/{id}")
    } else {
        format!("imagesrc://localhost/{id}")
    }
}

/// 解析 `Range: bytes=a-b`，返回闭区间。只支持单区间——媒体元素只会发这一种。
/// 解析不出来或越界返回 None，调用方按整份返回（HTTP 允许服务端忽略 `Range`）。
fn parse_range(h: &str, len: u64) -> Option<(u64, u64)> {
    if len == 0 {
        return None;
    }
    let spec = h.trim().strip_prefix("bytes=")?;
    let (a, b) = spec.split_once('-')?;
    let (a, b) = (a.trim(), b.trim());
    if a.is_empty() {
        // `bytes=-N`：最后 N 字节
        let n: u64 = b.parse().ok()?;
        if n == 0 {
            return None;
        }
        return Some((len.saturating_sub(n), len - 1));
    }
    let start: u64 = a.parse().ok()?;
    if start >= len {
        return None;
    }
    let end = if b.is_empty() { len - 1 } else { b.parse::<u64>().ok()?.min(len - 1) };
    if end < start {
        return None;
    }
    Some((start, end))
}

/// 读指定区间并组响应；`range` 为空返回 200 整份。
///
/// 不做「每次只返回若干 MB」的分片上限：Tauri 的协议响应体只能是内存里的
/// `Cow<'static, [u8]>`，拿不到流式 body；若把 206 的 Content-Range 截短，
/// 个别播放内核不会续请求，表现是「播到某处静音停住」而不是报错——比整份读更糟。
fn media_body(
    path: &Path,
    mime: &str,
    range: Option<&str>,
    cache_control: &str,
) -> tauri::http::Response<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    let mk = |code: u16| {
        tauri::http::Response::builder().status(code).body(Vec::new()).expect("空响应总能构造")
    };
    let mut f = match fs::File::open(io_path(path)) {
        Ok(f) => f,
        Err(_) => return mk(404),
    };
    let len = match f.metadata() {
        Ok(m) => m.len(),
        Err(_) => return mk(404),
    };
    if len == 0 {
        return tauri::http::Response::builder()
            .status(200)
            .header("Content-Type", mime)
            .header("Content-Length", "0")
            .body(Vec::new())
            .expect("空响应总能构造");
    }
    let asked = range.and_then(|h| parse_range(h, len));
    let (start, end) = asked.unwrap_or((0, len - 1));
    let n = (end - start + 1) as usize;
    let mut buf = vec![0u8; n];
    if f.seek(SeekFrom::Start(start)).is_err() || f.read_exact(&mut buf).is_err() {
        return mk(500);
    }
    let mut b = tauri::http::Response::builder()
        .status(if asked.is_some() { 206 } else { 200 })
        .header("Content-Type", mime)
        .header("Accept-Ranges", "bytes")
        .header("Content-Length", n.to_string())
        .header("Cache-Control", cache_control);
    if asked.is_some() {
        b = b.header("Content-Range", format!("bytes {start}-{end}/{len}"));
    }
    b.body(buf).expect("响应头合法")
}

/// 协议处理器：只认登记过的数字 id，其余一律 404。
/// 路径穿越在这里天然不可能——URL 里没有路径，只有一个数。
fn handle_media_request(
    app: &AppHandle,
    uri_path: &str,
    range: Option<&str>,
) -> tauri::http::Response<Vec<u8>> {
    let id: u64 = uri_path.trim_start_matches('/').parse().unwrap_or(0);
    let got = app
        .state::<Mutex<MediaRegistry>>()
        .lock()
        .ok()
        .and_then(|g| g.map.get(&id).map(|e| (e.path.clone(), e.mime)));
    match got {
        Some((p, mime)) => media_body(&p, mime, range, "no-store"),
        None => tauri::http::Response::builder().status(404).body(Vec::new()).expect("空响应"),
    }
}

/// 图片协议处理器：与媒体共用登记表与响应体逻辑，但图片 URL 稳定（同路径同 id），
/// 允许浏览器强缓存——切标签/回滚不要每次重新解码。媒体拖动进度必须 no-store，两者只差这一项。
fn handle_image_request(
    app: &AppHandle,
    uri_path: &str,
    range: Option<&str>,
) -> tauri::http::Response<Vec<u8>> {
    let id: u64 = uri_path.trim_start_matches('/').parse().unwrap_or(0);
    let got = app
        .state::<Mutex<MediaRegistry>>()
        .lock()
        .ok()
        .and_then(|g| g.map.get(&id).map(|e| (e.path.clone(), e.mime)));
    match got {
        Some((p, mime)) => media_body(&p, mime, range, "public, max-age=3600"),
        None => tauri::http::Response::builder().status(404).body(Vec::new()).expect("空响应"),
    }
}

/// 登记一个本地媒体，返回可直接给 `<video src>` 用的 URL。
/// 校验口径与 `read_media` 完全一致——协议只服务这里登记过的路径，这道校验就是唯一准入。
#[tauri::command]
async fn media_src(
    req: PathReq,
    reg: State<'_, Mutex<MediaRegistry>>,
) -> Result<String, CmdError> {
    let path = abs_path(&req.path)?;
    let (_, mime) = admit_typed(
        &path,
        "media",
        "media_src",
        MAX_MEDIA,
        "200MB",
        "媒体",
        "unsupported_media",
        "媒体",
        media_mime_of,
    )?;
    let mut g = reg.lock().map_err(|_| err("internal", "媒体登记表已损坏"))?;
    // 媒体 no-store，mtime 不参与 id；同一路径始终同一个 id。
    let id = g.insert(path, mime, 0);
    logger::debug("media", format!("media_src id={id} uri={}", media_url(id)));
    Ok(media_url(id))
}

/// 降级通道：返回 base64 data URL。协议路径不可用时前端回落到这里。
#[tauri::command]
async fn read_media(req: PathReq) -> Result<String, CmdError> {
    blocking(move || read_media_blocking(req)).await
}

fn read_media_blocking(req: PathReq) -> Result<String, CmdError> {
    let path = abs_path(&req.path)?;
    let (_, mime) = admit_typed(
        &path,
        "media",
        "read_media",
        MAX_MEDIA,
        "200MB",
        "媒体",
        "unsupported_media",
        "媒体",
        media_mime_of,
    )?;
    let bytes = read_bytes(&path, "media", "read_media")?;
    logger::debug("media", format!("read_media path={} size={}", path.display(), bytes.len()));
    Ok(format!("data:{};base64,{}", mime, base64(&bytes)))
}

/// 登记本地图片，返回可直接给 `<img src>` 用的协议 URL。
/// 校验口径与 `read_image` 完全一致——协议只服务这里登记过的路径，这道校验是唯一准入；
/// 文件系统路径不出现在 URL 里，前端拿不到任意读取能力。`read_image` 保留为降级通道。
#[tauri::command]
async fn image_src(req: PathReq, reg: State<'_, Mutex<MediaRegistry>>) -> Result<String, CmdError> {
    let path = abs_path(&req.path)?;
    let (meta, mime) = admit_typed(
        &path,
        "image",
        "image_src",
        MAX_IMAGE,
        "20MB",
        "图片",
        "unsupported_image",
        "图片",
        mime_of,
    )?;
    let mut g = reg.lock().map_err(|_| err("internal", "图片登记表已损坏"))?;
    let id = g.insert(path, mime, mtime_ms(&meta));
    logger::debug("image", format!("image_src id={id} uri={}", image_url(id)));
    Ok(image_url(id))
}

#[tauri::command]
async fn read_image(req: PathReq) -> Result<String, CmdError> {
    blocking(move || read_image_blocking(req)).await
}

fn read_image_blocking(req: PathReq) -> Result<String, CmdError> {
    let path = abs_path(&req.path)?;
    let (_, mime) = admit_typed(
        &path,
        "image",
        "read_image",
        MAX_IMAGE,
        "20MB",
        "图片",
        "unsupported_image",
        "图片",
        mime_of,
    )?;
    let bytes = read_bytes(&path, "image", "read_image")?;
    logger::debug("image", format!("read_image path={} size={}", path.display(), bytes.len()));
    Ok(format!("data:{};base64,{}", mime, base64(&bytes)))
}

// ── 2.3c read_pdf ──────────────────────────────────────────
//
// PDF 由前端 PDF.js 渲染，后端只负责「校验 + 读字节」，返回裸字节（ArrayBuffer）而不是
// base64：50MB PDF 转 base64 是 67MB 字符串，JS 侧按 2 字节/字符再翻一倍，峰值太浪费内存。
// 不另开协议通道：PDF.js 走 fetch 读 URL 会受 CSP connect-src 约束，且每次 Range 请求
// 都要整段读入内存再返回；一次性读入 50MB 内文件更简单、可控。

/// 单个 PDF 上限 50MB（与 read_text 的 50MB 对齐）
const MAX_PDF: u64 = 50 * 1024 * 1024;

/// PDF 扩展名白名单；仅供 `read_pdf` 准入与启动参数判定复用。
fn pdf_mime_of(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    if ext == "pdf" {
        Some("application/pdf")
    } else {
        None
    }
}

#[tauri::command]
async fn read_pdf(req: PathReq) -> Result<tauri::ipc::Response, CmdError> {
    blocking(move || read_pdf_blocking(req)).await
}

fn read_pdf_blocking(req: PathReq) -> Result<tauri::ipc::Response, CmdError> {
    let path = abs_path(&req.path)?;
    let (meta, _) = admit_typed(
        &path,
        "pdf",
        "read_pdf",
        MAX_PDF,
        "50MB",
        "PDF 文件",
        "unsupported_pdf",
        "PDF",
        pdf_mime_of,
    )?;
    let bytes = read_bytes(&path, "pdf", "read_pdf")?;
    logger::debug("pdf", format!("read_pdf path={} size={}", path.display(), meta.len()));
    Ok(tauri::ipc::Response::new(bytes))
}

// ── 2.3d read_mindmap ──────────────────────────────────────
//
// 脑图不走「后端只读字节、前端解析」的 PDF 模式：ZIP 解包与 XML / JSON 解析都有安全边界
// （解压体积、节点数、树深），放在 Rust 侧由 mindmap.rs 统一限流，前端只拿归一化 JSON 树。
// 返回值是普通 JSON（几十 KB ~ 几 MB），不是二进制字节。

/// 单个脑图文件上限 20MB（正常 `.xmind` / `.mm` 远到不了这个量级；与图片的 20MB 对齐，
/// 脑图会被整棵解析进内存，不套文本 50MB）
const MAX_MIND: u64 = 20 * 1024 * 1024;

/// 脑图扩展名白名单；仅供 `read_mindmap` 准入与启动参数判定复用。
/// 支持 `.xmind`（XMind Zen / 8，ZIP）与 `.mm`（FreeMind / Freeplane，纯 XML）；
/// `.opml` 是后续候选，`.mmap` / `.emmx` 等私有格式不碰。实际格式由 `mindmap::parse` 按内容嗅探。
fn mindmap_mime_of(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "xmind" => Some("application/x-xmind"),
        "mm" => Some("application/x-freemind"),
        _ => None,
    }
}

#[tauri::command]
async fn read_mindmap(req: PathReq) -> Result<mindmap::MindDoc, CmdError> {
    blocking(move || read_mindmap_blocking(req)).await
}

fn read_mindmap_blocking(req: PathReq) -> Result<mindmap::MindDoc, CmdError> {
    let path = abs_path(&req.path)?;
    let t0 = std::time::Instant::now();
    let (meta, _) = admit_typed(
        &path,
        "mind",
        "read_mindmap",
        MAX_MIND,
        "20MB",
        "脑图文件",
        "unsupported_mindmap",
        "脑图",
        mindmap_mime_of,
    )?;
    let bytes = read_bytes(&path, "mind", "read_mindmap")?;
    // .mm 这类没有 sheet 概念的格式用文件名当单画布标题（XMind 不消费这个参数）
    let name_hint = path.file_stem().and_then(|s| s.to_str()).map(str::to_string);
    let doc = mindmap::parse(&bytes, name_hint.as_deref()).map_err(|e| {
        logger::error(
            "mind",
            format!("read_mindmap 解析失败 path={} kind={} 原因={}", path.display(), e.kind, e.message),
        );
        e
    })?;
    let sheets = doc.sheets.len();
    let nodes = doc.sheets.iter().map(|s| mindmap::count_nodes(&s.root)).sum::<usize>();
    logger::debug(
        "mind",
        format!(
            "read_mindmap path={} size={} sheets={} nodes={} 耗时={}ms",
            path.display(),
            meta.len(),
            sheets,
            nodes,
            t0.elapsed().as_millis()
        ),
    );
    Ok(doc)
}

// ── 2.4 file_stat ───────────────────────────────────────────

#[derive(Debug, Serialize)]
struct StatPayload {
    size: u64,
    mtime: u64,
}

#[tauri::command]
async fn file_stat(req: PathReq) -> Result<StatPayload, CmdError> {
    blocking(move || {
        let path = abs_path(&req.path)?;
        let meta = fs::metadata(io_path(&path)).map_err(|e| io_err(e, &path))?;
        if !meta.is_file() {
            return Err(err("not_a_file", format!("{} 不是文件", path.display())));
        }
        Ok(StatPayload { size: meta.len(), mtime: mtime_ms(&meta) })
    })
    .await
}

// ── 2.5 watch_file / unwatch_file ───────────────────────────
// 第二层刷新（DEV 7.3）：只对**已打开标签**的文件响应，300ms 防抖在前端。
//
// 用自写 notify 而非 tauri-plugin-fs 的 watch：后者要给前端授 fs 权限，
// 违反本文件开头第 2 条硬约束。notify 只在 Rust 侧使用，前端拿不到任何新权限。
//
// 监听的是**父目录**（非递归）而不是文件本身：编辑器普遍用「写临时文件 + rename」
// 的原子写入，直接监听文件会在 rename 后丢句柄。事件回来后按已登记路径过滤，
// 所以仍然只对已打开的文件有反应（DEV 7.3「不监听整个目录」的意图不变）。

struct WatchState {
    /// 已登记文件：规范化键 → 它的父目录
    files: HashMap<String, PathBuf>,
    /// 已挂上监听的目录
    dirs: HashSet<PathBuf>,
    watcher: Option<RecommendedWatcher>,
    /// 创建 watcher 失败后不再重试，避免每开一个标签都卡一下
    broken: bool,
}

impl Default for WatchState {
    fn default() -> Self {
        WatchState { files: HashMap::new(), dirs: HashSet::new(), watcher: None, broken: false }
    }
}

#[derive(Default)]
struct WatchRegistry(Mutex<WatchState>);

/// 事件推送用的载荷
#[derive(Clone, Serialize)]
struct FileChanged {
    path: String,
}

/// 比对用的规范化键：去掉 `\\?\` 前缀，Windows 下不区分大小写。
/// notify 回报的路径形态与 `abs_path` 的结果可能不一致，必须归一后再比。
fn watch_key(p: &Path) -> String {
    let s = p.to_string_lossy();
    let s = s.strip_prefix(r"\\?\").unwrap_or(&s);
    if cfg!(windows) { s.to_lowercase() } else { s.to_string() }
}

/// 只有内容真的会变的几类事件才推给前端；访问类事件（读文件）直接丢掉。
fn is_content_event(kind: &EventKind) -> bool {
    matches!(kind, EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_))
}

/// 懒创建 watcher。返回是否可用。
fn ensure_watcher(app: &AppHandle, st: &mut WatchState) -> bool {
    if st.watcher.is_some() { return true; }
    if st.broken { return false; }

    let handle = app.clone();
    let made = RecommendedWatcher::new(
        move |res: Result<Event, notify::Error>| {
            let Ok(ev) = res else { return };
            if !is_content_event(&ev.kind) { return; }
            let Some(reg) = handle.try_state::<WatchRegistry>() else { return };
            // 先在锁内收集命中路径，释放锁后再 emit —— emit 可能阻塞，别抱着锁发事件
            let hits: Vec<String> = {
                let Ok(st) = reg.0.lock() else { return };
                ev.paths
                    .iter()
                    .filter(|p| st.files.contains_key(&watch_key(p)))
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect()
            };
            for path in hits {
                logger::debug("watch", format!("文件变更事件 path={path}"));
                let _ = handle.emit("file-changed", FileChanged { path });
            }
        },
        notify::Config::default(),
    );

    match made {
        Ok(w) => { st.watcher = Some(w); true }
        Err(e) => {
            logger::error("watch", format!("watcher 创建失败，自动刷新不可用：{e}"));
            st.broken = true;
            false
        }
    }
}

#[derive(Debug, Serialize)]
struct WatchResp {
    path: String,
    registered: bool,
    /// 是否真的在接收文件系统事件。false 时前端提示「自动刷新不可用，请按 F5 手动刷新」
    events_enabled: bool,
}

#[tauri::command]
fn watch_file(
    app: AppHandle,
    req: PathReq,
    reg: State<'_, WatchRegistry>,
) -> Result<WatchResp, CmdError> {
    let path = abs_path(&req.path)?;
    let key = path.to_string_lossy().into_owned();
    let dir = path.parent().map(|p| p.to_path_buf());
    let mut st = reg.0.lock().unwrap();

    let mut events_enabled = false;
    if ensure_watcher(&app, &mut st) {
        if let Some(d) = dir.as_ref() {
            if st.dirs.contains(d) {
                events_enabled = true;
            } else if let Some(w) = st.watcher.as_mut() {
                match w.watch(d, RecursiveMode::NonRecursive) {
                    Ok(()) => { st.dirs.insert(d.clone()); events_enabled = true; }
                    Err(e) => logger::error("watch", format!("watch 目录失败 dir={} 原因={e}", d.display())),
                }
            }
        }
    }

    st.files.insert(watch_key(&path), dir.clone().unwrap_or_default());
    logger::debug("watch", format!("watch_file path={key} events_enabled={events_enabled}"));
    if !events_enabled {
        logger::warn("watch", format!("自动刷新不可用，需手动 F5：path={key}"));
    }
    Ok(WatchResp { path: key, registered: true, events_enabled })
}

#[tauri::command]
fn unwatch_file(req: PathReq, reg: State<'_, WatchRegistry>) -> Result<WatchResp, CmdError> {
    let path = abs_path(&req.path)?;
    let key = path.to_string_lossy().into_owned();
    let mut st = reg.0.lock().unwrap();
    let removed = st.files.remove(&watch_key(&path)).is_some();

    // 不再有已打开文件落在某个目录里，就把那个目录的监听摘掉
    let still_used: HashSet<PathBuf> = st.files.values().cloned().collect();
    let orphan: Vec<PathBuf> = st.dirs.difference(&still_used).cloned().collect();
    for dir in orphan {
        if let Some(w) = st.watcher.as_mut() {
            let _ = w.unwatch(&dir);
        }
        st.dirs.remove(&dir);
    }

    logger::debug("watch", format!("unwatch_file path={key} removed={removed}"));
    Ok(WatchResp { path: key, registered: removed, events_enabled: st.watcher.is_some() })
}

// ── 2.6 read_state / write_state ────────────────────────────

/// state.json 上限 1MB，防止异常写入
const MAX_STATE: usize = 1024 * 1024;

fn state_path(app: &AppHandle) -> Result<PathBuf, CmdError> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| err("no_app_dir", format!("取不到应用数据目录：{e}")))?;
    Ok(dir.join("state.json"))
}

#[tauri::command]
fn read_state(app: AppHandle) -> Result<Value, CmdError> {
    let path = state_path(&app)?;
    match fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| {
            logger::error("state", format!("state.json 解析失败 path={} 原因={e}", path.display()));
            // 坏档先留一份再交回「按默认设置启动」：否则下一次 write_state 会把它整份覆盖，
            // 用户连「看看坏在哪、手工捞回几个路径」的机会都没有。
            // 只写在应用自己的数据目录里，与「零写回源文件」不冲突。
            let bak = path.with_file_name(format!("state.corrupt-{}.json", now_ms()));
            match fs::copy(&path, &bak) {
                Ok(_) => logger::warn("state", format!("坏档已备份 path={}", bak.display())),
                Err(ce) => logger::warn("state", format!("坏档备份失败 原因={ce}")),
            }
            err("state_corrupt", format!("state.json 解析失败：{e}"))
        }),
        Err(e) if e.kind() == ErrorKind::NotFound => {
            logger::info("state", "state.json 不存在，按空状态启动");
            Ok(Value::Object(serde_json::Map::new()))
        }
        Err(e) => {
            logger::error("state", format!("state.json 读取失败 path={} 原因={e}", path.display()));
            Err(io_err(e, &path))
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct WriteStateReq {
    state: Value,
}

#[tauri::command]
fn write_state(app: AppHandle, req: WriteStateReq) -> Result<(), CmdError> {
    if !req.state.is_object() {
        return Err(err("invalid_state", "state 必须是 JSON 对象"));
    }
    let json = serde_json::to_vec_pretty(&req.state)
        .map_err(|e| err("serialize", format!("序列化失败：{e}")))?;
    if json.len() > MAX_STATE {
        return Err(err("too_large", format!("state.json {} 字节，超过 1MB 上限", json.len())));
    }
    let path = state_path(&app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| io_err(e, parent))?;
    }
    // 原子写：先写临时文件再改名，避免写一半时程序被关掉留下坏文件
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, &json).map_err(|e| {
        logger::error("state", format!("state.json 写临时文件失败 path={} 原因={e}", tmp.display()));
        io_err(e, &tmp)
    })?;
    fs::rename(&tmp, &path).map_err(|e| {
        logger::error("state", format!("state.json 改名失败 path={} 原因={e}", path.display()));
        io_err(e, &path)
    })?;
    logger::debug("state", format!("write_state path={} size={}", path.display(), json.len()));
    Ok(())
}

// ── 2.7 运行日志 ────────────────────────────────────────────

fn log_dir(app: &AppHandle) -> Result<PathBuf, CmdError> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| err("no_app_dir", format!("取不到应用数据目录：{e}")))?;
    Ok(dir.join("logs"))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct LogReq {
    level: String,
    module: String,
    message: String,
}

/// 前端日志落盘。前端只有 console，release 版没有 DevTools 可看。
#[tauri::command]
fn write_log(app: AppHandle, req: LogReq) -> Result<(), CmdError> {
    // 配置里的窗口可能先于 setup 起来，这时补做一次初始化
    if logger::dir().is_none() {
        if let Ok(dir) = log_dir(&app) {
            logger::init(dir);
        }
    }
    let level = logger::Level::parse(&req.level)
        .ok_or_else(|| err("invalid_level", format!("未知日志级别：{}", req.level)))?;
    logger::write(level, &req.module, &req.message);
    Ok(())
}

/// 让 WebView2 立即回收不可达的 DOM / 布局内存。
///
/// 大文档每次重新渲染都会产生大量「已经不可达但还没被回收」的 Blink 垃圾
/// （旧 #doc 子树、DOMPurify 的净化壳、rewriteRemote 的 DOMParser 文档）。
/// 实测 15MB 文档刷新一次渲染进程就多留 ~400-500MB，连刷几次就 OOM。
/// 做法：把 MemoryUsageTargetLevel 设为 Low 触发回收，短暂等待后恢复 Normal
/// （长期停在 Low 会影响滚动与缓存），旧版 WebView2 运行时没有该接口时静默忽略。
#[tauri::command]
fn trim_memory(app: AppHandle) {
    #[cfg(windows)]
    {
        let Some(win) = app.get_webview_window("main") else {
            return;
        };
        if let Err(e) = set_webview_memory_level(&win, true) {
            logger::debug("webview", format!("trim_memory 失败：{e}"));
            return;
        }
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(400));
            if let Some(w) = win.app_handle().get_webview_window("main") {
                let _ = set_webview_memory_level(&w, false);
            }
        });
    }
    #[cfg(not(windows))]
    {
        let _ = app;
    }
}

#[cfg(windows)]
fn set_webview_memory_level(
    win: &tauri::WebviewWindow,
    low: bool,
) -> Result<(), String> {
    win.with_webview(move |wv| {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        use windows_core::Interface;
        let controller = wv.controller();
        let core = match unsafe { controller.CoreWebView2() } {
            Ok(c) => c,
            Err(_) => return,
        };
        let c19 = match core.cast::<ICoreWebView2_19>() {
            Ok(c) => c,
            Err(_) => return,
        };
        let level = if low {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
        } else {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
        };
        unsafe {
            let _ = c19.SetMemoryUsageTargetLevel(level);
        }
    })
    .map_err(|e| e.to_string())
}

/// 内置帮助文档目录：关于我们 / 帮助中心 / 更新日志 / 免责声明四份 md 与 img/ 图片。
/// 打包态在资源目录（bundle.resources 带进来的 resources/help）；开发态优先用源码
/// `src-tauri/resources/help`，改完 md 切回帮助页就能看到新内容，不必重新编译。
/// 前端拿到目录后与普通文档一样走 read_text 与相对图片解析（imagesrc 协议）。
#[tauri::command]
fn help_dir(app: AppHandle) -> Result<String, CmdError> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if cfg!(debug_assertions) {
        candidates.push(
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("resources")
                .join("help"),
        );
    }
    if let Ok(res) = app.path().resource_dir() {
        candidates.push(res.join("resources").join("help"));
        candidates.push(res.join("help"));
    }
    for dir in &candidates {
        if dir.join("about.md").is_file() {
            // 不把 \\?\ 前缀交给前端（见 plain_path）
            return Ok(plain_path(dir));
        }
    }
    let tried = candidates
        .iter()
        .map(|p| p.display().to_string())
        .collect::<Vec<_>>()
        .join("；");
    Err(err("not_found", format!("找不到内置帮助文档目录，已尝试：{tried}")))
}

/// 是否开发构建（`cfg!(debug_assertions)`）。
/// `npm start` 跑 debug 构建返回 true，`npm run dist` 的正式包恒为 false；
/// 前端据此只在开发态显示「缓存目录」入口（帮助浮层末尾），正式包界面干净。
#[tauri::command]
fn is_dev() -> bool {
    cfg!(debug_assertions)
}

/// 打开应用数据目录（`%APPDATA%/com.qingmiaoreader.app[.dev]` 的上一级，其下含 logs / state.json）。
/// 仅开发态可用：正式包前端不渲染入口，命令层再用 debug_assertions 拦一道，
/// 避免正式包被手动调用打开目录。与界面文案「缓存目录」对应。
#[tauri::command]
fn open_cache_dir(app: AppHandle) -> Result<String, CmdError> {
    if !cfg!(debug_assertions) {
        return Err(err("forbidden", "缓存目录入口仅在开发版可用"));
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| err("no_app_dir", format!("取不到应用数据目录：{e}")))?;
    if !dir.is_dir() {
        fs::create_dir_all(&dir).map_err(|e| io_err(e, &dir))?;
    }
    #[cfg(windows)]
    {
        std::process::Command::new("explorer")
            .arg(&dir)
            .spawn()
            .map_err(|e| err("io", format!("打开资源管理器失败：{e}")))?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&dir)
            .spawn()
            .map_err(|e| err("io", format!("打开访达失败：{e}")))?;
    }
    logger::info("app", format!("打开缓存目录 dir={}", dir.display()));
    Ok(dir.to_string_lossy().into_owned())
}

// ── 入口 ────────────────────────────────────────────────────

// ── 6.5 窗口状态记忆 ────────────────────────────────────────
// 尺寸 / 位置 / 是否最大化记在应用数据目录下的 window.json，与前端自己写的
// state.json 分开——两边都写同一个文件会互相覆盖。
//
// 不用 tauri-plugin-window-state：它的依赖链在当前 tauri 版本下解析冲突
// （webkit2gtk 选不出版本），自写只有几十行。
//
// 一律存物理像素（原生单位），应用时也用物理单位，这样缩放比例不变时 round-trip 一致。

// `serde(default)`：window.json 缺字段或只写了一半时读成默认值，
// 而不是让 `load_win_state` 静默返回 None（窗口状态无声丢失）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct WinState {
    width: u32,
    height: u32,
    x: i32,
    y: i32,
    maximized: bool,
}

// Moved / Resized 每秒触发几十次，每次都同步写 window.json 会拖慢拖动。
// 节流：距上次写入不足 500ms 就跳过；关闭时强制写一次兜底，保证最终状态不丢。
struct WinSaveGate(Mutex<Option<std::time::Instant>>);

impl Default for WinSaveGate {
    fn default() -> Self {
        Self(Mutex::new(None))
    }
}

fn window_state_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("window.json"))
}

fn load_win_state(app: &AppHandle) -> Option<WinState> {
    let s = fs::read_to_string(window_state_path(app)?).ok()?;
    serde_json::from_str(&s).ok()
}

fn save_win_state(app: &AppHandle, st: &WinState) {
    let Some(p) = window_state_path(app) else { return };
    if let Some(dir) = p.parent() {
        let _ = fs::create_dir_all(dir);
    }
    if let Ok(s) = serde_json::to_string_pretty(st) {
        // 原子写：先写临时文件再改名。直接 fs::write 若在写入途中被关机 / 强杀，
        // 留下的是半截 JSON，下次启动静默回落到默认窗口——用户只会觉得「窗口位置又忘了」，
        // 而且没有任何报错可查。
        let tmp = p.with_extension("json.tmp");
        if fs::write(&tmp, s).is_ok() {
            let _ = fs::rename(&tmp, &p);
        }
    }
}

/// 单个显示器信息，物理像素。
/// `w`/`h` 是整块屏幕，用于判断窗口有没有打到屏幕上；
/// `work_w`/`work_h` 是扣掉任务栏后的可用区域，用于把过大的记忆尺寸收敛回来。
#[derive(Clone, Copy)]
struct MonitorInfo {
    x: i32,
    y: i32,
    w: u32,
    h: u32,
    work_w: u32,
    work_h: u32,
}

/// 标题栏带高度（物理像素，约等于 100% 缩放下的 40 逻辑像素）。
/// 必须单独看标题栏：抓不到标题栏，用户就没法把窗口拖回来。
const TITLEBAR_H: u32 = 40;

/// 标题栏至少要露出这么多宽度才算「抓得住」——够放下鼠标指针并按住拖动。
const GRAB_MIN_W: u32 = 80;

/// 窗口是否处于「用户看得见、也抓得回来」的状态。
///
/// 判据是**标题栏带**与某块屏幕有足够重叠，而不是「窗口任何部分与屏幕相交」。
/// 反例很典型：拔掉右侧副屏后窗口只剩 2px 露在主屏边缘，矩形相交成立，于是被判定为
/// 可见、照常 set_position；用户看到的是一个任务栏里有、屏幕上却拖不动的窗口，
/// 比完全在屏幕外更难受（完全在外反而会走居中分支）。窗口顶部跑到屏幕上沿之外
/// 同理——主体露着，但标题栏抓不到。
///
/// 单位统一物理像素：window.json 存的是原生单位，`Monitor` 返回的也是物理像素。
/// 取不到显示器列表时返回 true，维持原有恢复行为（宁可不管，不可误拦）。
fn position_visible(st: &WinState, monitors: &[MonitorInfo]) -> bool {
    if monitors.is_empty() {
        return true;
    }
    let x0 = st.x as i64;
    let x1 = x0 + st.width as i64;
    let y0 = st.y as i64;
    // 标题栏带的底边；窗口本身比标题栏还矮时以窗口底边为准
    let tb1 = y0 + st.height.min(TITLEBAR_H) as i64;
    monitors.iter().any(|m| {
        let mx0 = m.x as i64;
        let mx1 = mx0 + m.w as i64;
        let my0 = m.y as i64;
        let my1 = my0 + m.h as i64;
        let v_overlap = y0 < my1 && tb1 > my0;
        let h_overlap = x1.min(mx1) - x0.max(mx0);
        v_overlap && h_overlap >= GRAB_MIN_W as i64
    })
}

/// 把记忆尺寸收敛到当前最大的一块可用区域（work_area 已扣掉任务栏）。
/// 4K 外接屏上拉出来的大窗口搬回笔记本屏时，位置可能还在屏内，但窗口大幅超出，
/// 用户得手动往回拉；收敛后至少是个能一眼看全、也能继续调的窗口。
/// 不留百分比余量，直接贴可用区域上限——这个场景等价于最大化，可预测、无魔法系数。
fn clamp_size(w: u32, h: u32, monitors: &[MonitorInfo]) -> (u32, u32) {
    let (mut max_w, mut max_h) = (0u32, 0u32);
    for m in monitors {
        max_w = max_w.max(m.work_w);
        max_h = max_h.max(m.work_h);
    }
    if max_w == 0 || max_h == 0 {
        return (w, h);
    }
    (w.min(max_w), h.min(max_h))
}

/// 最大化时只改标记，保留上次非最大化的尺寸与位置。
///
/// `prev` 为 None（window.json 不存在或已损坏）时必须返回 None、不写回：
/// 若用 `unwrap_or_default()` 造一份全 0 状态写回，下次启动会走 `maximized=true`
/// 分支直接最大化，用户看到的就是「删了 window.json 也没回到默认尺寸」。
fn maximized_snapshot(prev: Option<WinState>) -> Option<WinState> {
    let mut st = prev?;
    st.maximized = true;
    Some(st)
}

fn snapshot_win(window: &tauri::Window) -> Option<WinState> {
    if window.is_maximized().unwrap_or(false) {
        // 最大化时尺寸/位置没有恢复价值：保留上次非最大化的值，只改标记，
        // 这样取消最大化后还能回到原来的大小与位置。
        return maximized_snapshot(load_win_state(window.app_handle()));
    }
    // 尺寸必须存 inner_size：Tauri 的 set_size 设的也是 inner size。
    // 若存 outer_size（含边框 + 标题栏），每次重启窗口都会大一圈——累积漂移。
    // 位置相反：set_position 对应的是 outer_position（窗口左上角）。
    let size = window.inner_size().ok()?;
    let pos = window.outer_position().ok()?;
    Some(WinState { width: size.width, height: size.height, x: pos.x, y: pos.y, maximized: false })
}

// ── 启动参数：双击 .md / 命令行带路径 ──────────────────────

/// 冷启动或第二实例传入、尚未被前端取走的待打开路径。
///
/// 取走即清空（`Option::take`），不是读到就一直留着：否则用户关掉这份文档、
/// 关窗、再启动，会莫名其妙又自动打开同一篇。
///
/// 两个槽位分开存：`path` 是可打开的，`rejected` 是「存在但类型不支持」的——
/// 后者必须传到前端弹提示，静默丢弃的表现是「应用启动了、什么都没发生」。
#[derive(Default)]
struct PendingOpen {
    path: Mutex<Option<String>>,
    rejected: Mutex<Option<String>>,
}

impl PendingOpen {
    fn from_args<I: IntoIterator<Item = String>>(args: I) -> Self {
        let c = classify_open_args(args);
        PendingOpen { path: Mutex::new(c.accept), rejected: Mutex::new(c.reject) }
    }
}

/// 命令行参数的分类结果。
#[derive(Default)]
struct OpenArgs {
    /// 可直接打开的路径（目录或受支持类型），取第一个
    accept: Option<String>,
    /// 真实存在但类型不支持的文件，取第一个
    reject: Option<String>,
}

/// 路径是否就是本进程自己的 exe。
///
/// argv[0] 永远存在且打不开，不排除的话每次启动都会被当成「不支持的文件」弹一次提示。
fn is_self_exe(p: &Path) -> bool {
    let Ok(cur) = std::env::current_exe() else { return false };
    match (fs::canonicalize(p), fs::canonicalize(cur)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// 把命令行参数分成「可打开」与「存在但不支持」两类。
///
/// 三分判定：
/// - `-` 开头 / 路径不存在 / 本进程 exe → 忽略（安装器临时参数、argv[0] 不该弹提示）
/// - 目录或可打开类型 → `accept`
/// - 存在的文件但类型不支持 → `reject`
///
/// 路径统一成正斜杠，与拖拽、最近打开、标签路径的既有写法保持一致。
fn classify_open_args<I: IntoIterator<Item = String>>(args: I) -> OpenArgs {
    let mut out = OpenArgs::default();
    for a in args {
        if a.starts_with('-') {
            continue;
        }
        let p = Path::new(&a);
        if p.is_dir() || (p.is_file() && is_openable_arg(p)) {
            if out.accept.is_none() {
                out.accept = Some(a.replace('\\', "/"));
            }
        } else if p.is_file() && !is_self_exe(p) && out.reject.is_none() {
            out.reject = Some(a.replace('\\', "/"));
        }
    }
    out
}

/// 从命令行参数里挑出可打开的路径。
///
/// 不按位置取——各平台/各调用方是否附带 argv[0] 并不一致，按位置取会时对时错。
/// 改为按内容认：必须真实存在，且是目录或受支持类型。
/// 生产路径统一走 `classify_open_args`，这里只给测试用（断言 accept 侧口径）。
#[cfg(test)]
fn pick_open_path<I: IntoIterator<Item = String>>(args: I) -> Option<String> {
    classify_open_args(args).accept
}

/// 前端启动时调用一次，取走待打开路径。取走后即清空。
#[tauri::command]
fn take_startup_path(state: State<'_, PendingOpen>) -> Option<String> {
    state.path.lock().ok().and_then(|mut g| g.take())
}

/// 前端启动时调用一次，取走「存在但类型不支持」的路径。取走后即清空。
#[tauri::command]
fn take_startup_rejected(state: State<'_, PendingOpen>) -> Option<String> {
    state.rejected.lock().ok().and_then(|mut g| g.take())
}

/// 关窗时是否藏进托盘。托盘没建起来必须返回 false（退出），
/// 否则窗口藏进一个不存在的图标，用户再也唤不回来——比直接退出严重得多。
fn should_hide_on_close(tray_ready: bool) -> bool {
    tray_ready
}

/// 把主窗口唤到前台：单实例回调、托盘左键共用。
/// 三步缺一不可——最小化状态要先还原，否则 show + set_focus 也不可见。
/// 只负责「显示/置前」，绝不隐藏：窗口已显示时再点托盘左键保持原状。
fn show_main_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

// ── 自绘托盘菜单 ────────────────────────────────────────────
// 系统原生菜单（muda）由 Windows 绘制，字号与行高无法用代码指定。
// 主人要求字号 14、上下留白加大，故改用无边框小窗口自绘；坐标按光标物理像素定位。

/// 菜单窗口逻辑尺寸（CSS 像素），与 traymenu.html 的实际布局一致。
const MENU_W: f64 = 150.0;
const MENU_H: f64 = 48.0;

/// 计算菜单窗口左上角物理坐标。抽成纯函数便于单测锁住边界行为。
///
/// - `icon_rect`: 托盘图标的物理矩形 (x, y, width, height)。优先使用：
///   菜单水平居中于图标、垂直在图标上方留 gap，定位不再随右键瞬间光标漂移。
/// - `cursor`: 右键时光标物理坐标，仅在 `icon_rect` 缺失或尺寸为 0 时回退，
///   保持右下对齐光标的旧行为。
/// - `scale`: 目标显示器缩放比，逻辑尺寸 × scale 才是物理像素
/// - `area`: 目标显示器工作区 (x, y, width, height)，均为物理像素
///
/// 空间不够时翻到锚点下方，并始终 clamp 在工作区内，
/// 避免多屏 / 任务栏在顶部时菜单跑出屏幕。
fn tray_menu_position(
    icon_rect: Option<(f64, f64, f64, f64)>,
    cursor: (f64, f64),
    scale: f64,
    area: (i32, i32, u32, u32),
) -> (f64, f64) {
    let mw = MENU_W * scale;
    let mh = MENU_H * scale;
    let gap = 6.0 * scale;
    let (ax, ay, aw, ah) = area;
    let (lo_x, lo_y) = (ax as f64, ay as f64);
    let (hi_x, hi_y) = (lo_x + aw as f64, lo_y + ah as f64);

    let valid_rect = icon_rect.filter(|(_, _, iw, ih)| *iw > 0.0 && *ih > 0.0);
    let (mut x, anchor_y) = match valid_rect {
        // 图标正上方居中：x 以图标中心为锚点向两侧展开，y 在图标上边缘上方留 gap。
        Some((ix, iy, iw, _)) => (ix + iw / 2.0 - mw / 2.0, iy),
        // 回退：右下角对齐光标。
        None => (cursor.0 - mw, cursor.1),
    };
    let mut y = anchor_y - mh - gap;
    // 上方空间不足则翻到锚点下方。
    if y < lo_y {
        y = anchor_y + gap;
    }
    // 始终夹在工作区内（含菜单自身尺寸）。
    if x < lo_x {
        x = lo_x;
    }
    if x + mw > hi_x {
        x = hi_x - mw;
    }
    if y + mh > hi_y {
        y = hi_y - mh;
    }
    (x, y)
}

/// 把自绘菜单弹到托盘图标正上方。菜单窗口不存在时静默返回——它和托盘同批创建，
/// 缺失只可能是窗口创建失败，此时托盘左键仍可显示主窗口，不至于卡死。
fn popup_tray_menu(app: &AppHandle, cursor: PhysicalPosition<f64>, rect: tauri::Rect) {
    let Some(w) = app.get_webview_window("tray-menu") else {
        logger::warn("app", "自绘菜单窗口不存在，托盘右键未响应");
        return;
    };
    // tray 事件的 rect 可能是物理或逻辑单位，先统一换算为物理像素。
    let initial_scale = w.scale_factor().unwrap_or(1.0);
    let pos = rect.position.to_physical::<f64>(initial_scale);
    let size = rect.size.to_physical::<f64>(initial_scale);
    let icon_rect = if size.width > 0.0 && size.height > 0.0 {
        Some((pos.x, pos.y, size.width, size.height))
    } else {
        None
    };
    logger::info(
        "app",
        format!(
            "托盘右键 @({:.0},{:.0})，图标 {:?}，弹出自绘菜单",
            cursor.x, cursor.y, icon_rect
        ),
    );
    // 按图标中心找所在显示器，避免隐藏窗口的默认显示器与任务栏不在同一屏时缩放/工作区取错。
    let anchor_point = icon_rect
        .map(|(ix, iy, iw, ih)| (ix + iw / 2.0, iy + ih / 2.0))
        .unwrap_or((cursor.x, cursor.y));
    let monitor = w
        .monitor_from_point(anchor_point.0, anchor_point.1)
        .ok()
        .flatten()
        .or_else(|| w.current_monitor().ok().flatten());
    let scale = monitor
        .as_ref()
        .map(|m| m.scale_factor())
        .unwrap_or(initial_scale);
    let area = monitor
        .as_ref()
        .map(|m| {
            let wa = m.work_area();
            (wa.position.x, wa.position.y, wa.size.width, wa.size.height)
        })
        .unwrap_or((0, 0, 1920, 1080)); // 取不到监视器时的安全兜底
    let (x, y) = tray_menu_position(icon_rect, (cursor.x, cursor.y), scale, area);
    let _ = w.set_position(PhysicalPosition::new(x, y));
    let _ = w.show();
    let _ = w.set_focus();
}

/// 退出前保存一次窗口状态，让下次启动能回到当前尺寸位置。
/// 自绘菜单命令与关窗退出都走这里，保证「保存→退出」只有一个事实源。
fn quit_app_with_state(app: &AppHandle, reason: &str) {
    if let Some(w) = app.get_webview_window("main") {
        if w.is_visible().unwrap_or(false) {
            let win = w.as_ref().window();
            if let Some(st) = snapshot_win(&win) {
                save_win_state(app, &st);
            }
        }
    }
    logger::info("app", reason);
    app.exit(0);
}

/// 自绘托盘菜单「退出轻瞄」的入口。自定义命令无需 ACL 授权。
#[tauri::command]
fn tray_menu_quit(app: AppHandle) {
    quit_app_with_state(&app, "托盘菜单退出");
}

fn main() {
    // 单实例保护：Tauri 默认允许多开，而 state.json / window.json 是整文件覆盖写，
    // 两个进程各持一份内存副本、谁后写谁生效，会互相覆盖对方的标签、阅读位置和设置。
    // 这里锁在应用标识符上（com.qingmiaoreader.app），第二个实例会被插件拦下并立即退出，
    // 退出前回调本闭包，把已有窗口唤到前台——用户双击两次图标时看到的是「窗口跳出来」，
    // 而不是「多了一个窗口，关掉后配置乱了」。
    // 注意 dev 用的是 com.qingmiaoreader.app.dev，与正式版锁不同，两条线仍可同时调试。
    // 插件必须最先注册（官方要求），否则可能已创建窗口资源后才判定为第二实例。
    let mut builder = tauri::Builder::default();
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // 第二实例最常见的来源是「双击了一个 .md」或「拖文件到图标上」：
            // 必须把路径转交给已运行的实例，否则用户看到窗口跳到前台、文件却没打开。
            // 存一份 + emit 一份：emit 覆盖前端已就绪的常态，存的那份兜住
            // 「第二实例来得太快、前端还没建立监听」的窗口期。
            let classified = classify_open_args(args);
            if let Some(p) = classified.accept {
                if let Some(state) = app.try_state::<PendingOpen>() {
                    if let Ok(mut g) = state.path.lock() {
                        *g = Some(p.clone());
                    }
                }
                let _ = app.emit("open-path", p);
            }
            // 不支持的类型也要告知前端：否则用户只看到窗口跳到前台、文件没开也没说为什么。
            if let Some(r) = classified.reject {
                if let Some(state) = app.try_state::<PendingOpen>() {
                    if let Ok(mut g) = state.rejected.lock() {
                        *g = Some(r.clone());
                    }
                }
                let _ = app.emit("open-path-rejected", r);
            }
            show_main_window(app);
            logger::info("app", "检测到第二个实例启动，已切换到已有窗口");
        }));
    }

    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(WatchRegistry::default())
        .manage(WinSaveGate::default())
        .manage(Mutex::new(MediaRegistry::default()))
        // 本地媒体的协议通道。异步处理器 + 独立线程：读 200MB 文件不能占着
        // 协议回调线程，否则那段时间 WebView 的其他资源请求也一起卡住。
        .register_asynchronous_uri_scheme_protocol("mediasrc", |ctx, req, responder| {
            let app = ctx.app_handle().clone();
            let uri_path = req.uri().path().to_string();
            let range = req
                .headers()
                .get(tauri::http::header::RANGE)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_string());
            std::thread::spawn(move || {
                responder.respond(handle_media_request(&app, &uri_path, range.as_deref()));
            });
        })
        // 本地图片的协议通道：与媒体同构，不塞 base64。登记过的 id 才服务，
        // 同路径同 id 可缓存；单独 scheme 便于 CSP 与媒体分别放行。
        .register_asynchronous_uri_scheme_protocol("imagesrc", |ctx, req, responder| {
            let app = ctx.app_handle().clone();
            let uri_path = req.uri().path().to_string();
            let range = req
                .headers()
                .get(tauri::http::header::RANGE)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_string());
            std::thread::spawn(move || {
                responder.respond(handle_image_request(&app, &uri_path, range.as_deref()));
            });
        })
        // 冷启动时先把命令行里的路径记下来，等前端启动完成后取走
        .manage(PendingOpen::from_args(std::env::args()))
        .invoke_handler(tauri::generate_handler![
            scan_dir,
            read_text,
            read_image,
            image_src,
            read_pdf,
            read_mindmap,
            media_src,
            read_media,
            file_stat,
            watch_file,
            unwatch_file,
            read_state,
            write_state,
            write_log,
            help_dir,
            is_dev,
            open_cache_dir,
            trim_memory,
            take_startup_path,
            take_startup_rejected,
            tray_menu_quit
        ])
        .setup(|app| {
            // 日志必须先于任何业务初始化，panic hook 也尽早装上
            match log_dir(app.handle()) {
                Ok(dir) => {
                    if let Some(data) = dir.parent() {
                        logger::add_app_data(data);
                    }
                    logger::init(dir.clone());
                    logger::install_panic_hook();
                    logger::info(
                        "app",
                        format!(
                            "启动 version={} build={} os={} arch={} log_dir={}",
                            env!("CARGO_PKG_VERSION"),
                            if cfg!(debug_assertions) { "debug" } else { "release" },
                            std::env::consts::OS,
                            std::env::consts::ARCH,
                            dir.display()
                        ),
                    );
                }
                Err(e) => eprintln!("[qingmiaoreader] 日志目录不可用：{}", e.message),
            }

            // 6.5：恢复上次的窗口尺寸 / 位置 / 最大化状态。
            // 配置里 visible=false：先在隐藏状态下调好尺寸位置，最后统一 show()，
            // 避免「默认尺寸先显示、再跳到记忆尺寸」的可见跳变与 WebView 二次全量布局。
            let win = app.get_webview_window("main");
            match (win.as_ref(), load_win_state(app.handle())) {
                (Some(win), Some(st)) => {
                    if st.maximized {
                        let _ = win.maximize();
                        logger::info("window", "窗口状态已恢复 maximized=true");
                    } else if st.width > 0 && st.height > 0 {
                        // 显示器信息先取：尺寸收敛和位置判定都要用。
                        let monitors: Vec<MonitorInfo> = win
                            .available_monitors()
                            .unwrap_or_default()
                            .iter()
                            .map(|m| {
                                let p = m.position();
                                let s = m.size();
                                let wa = m.work_area();
                                MonitorInfo {
                                    x: p.x,
                                    y: p.y,
                                    w: s.width,
                                    h: s.height,
                                    work_w: wa.size.width,
                                    work_h: wa.size.height,
                                }
                            })
                            .collect();
                        // 先按当前可用区域收敛尺寸，再用收敛后的尺寸判位置——
                        // 否则拿原始大尺寸判定会把「其实能装下」的情况误判成越界。
                        let (w, h) = clamp_size(st.width, st.height, &monitors);
                        let _ = win.set_size(tauri::PhysicalSize::new(w, h));
                        let placed = WinState {
                            width: w,
                            height: h,
                            x: st.x,
                            y: st.y,
                            maximized: false,
                        };
                        if position_visible(&placed, &monitors) {
                            let _ = win.set_position(tauri::PhysicalPosition::new(st.x, st.y));
                            logger::info(
                                "window",
                                format!("窗口状态已恢复 {}x{} @({},{})", w, h, st.x, st.y),
                            );
                        } else {
                            // 不能指望配置里的 center=true 兜底：它只在窗口创建时生效，
                            // 上面已经 set_size 过，左上角不会自己动。必须显式居中。
                            // 失败要留痕：这条路径的目的就是「别让窗口消失」，静默失败等于没修。
                            if let Err(e) = win.center() {
                                logger::warn("window", format!("越界后居中失败：{e}"));
                            }
                            logger::warn(
                                "window",
                                format!(
                                    "窗口位置 @({},{}) 的标题栏不在当前 {} 个显示器可用范围内，改为居中显示 {}x{}",
                                    st.x, st.y, monitors.len(), w, h
                                ),
                            );
                        }
                    } else {
                        logger::info("window", "window.json 无有效尺寸，使用默认窗口");
                    }
                }
                _ => logger::info("window", "无 window.json 记录，使用默认窗口"),
            }
            // 所有分支（含无记录的默认窗口）最后都要显示，否则 visible=false 会让窗口一直藏着
            if let Some(win) = win {
                if let Err(e) = win.show() {
                    logger::warn("window", format!("窗口显示失败：{e}"));
                }
            }

            // 自绘托盘菜单窗口：无边框、透明、置顶、不进任务栏，初始隐藏。
            // 原生菜单（muda）字号/行高由 Windows 绘制、代码改不了；主人要求
            // 字号 14 且上下留白加大，故用独立小窗口承载，右键托盘时定位弹出。
            // 建好无需 manage——WebviewWindow 由 runtime 持有，不会被 drop 销毁。
            //
            // additional_browser_args 必须与主窗口完全一致：Windows 上多个 WebView
            // 共享同一浏览器进程，环境选项不同会以 0x8007139F 拒绝创建第二个窗口。
            // dev 主窗口带 --no-sandbox --disable-gpu-sandbox，正式版没有，故从配置读取。
            let main_browser_args = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == "main")
                .and_then(|w| w.additional_browser_args.clone());
            let mut menu_builder = WebviewWindowBuilder::new(
                app,
                "tray-menu",
                WebviewUrl::App("traymenu.html".into()),
            )
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .visible(false)
            .inner_size(MENU_W, MENU_H);
            if let Some(ref args) = main_browser_args {
                menu_builder = menu_builder.additional_browser_args(args);
            }
            let menu_ok = match menu_builder.build() {
                Ok(_) => {
                    logger::info("app", "自绘托盘菜单窗口已创建");
                    true
                }
                Err(e) => {
                    // 少数环境（如 OneDrive 同步目录）共享浏览器进程下建第二个 WebView 会失败。
                    // 此时退回原生菜单，保证右键托盘总有「退出」入口，不让窗口藏进托盘后无法退出。
                    logger::warn("app", format!("自绘托盘菜单窗口创建失败，改用原生菜单：{e}"));
                    false
                }
            };

            // 系统托盘：左键只显示/置前主窗口（已显示时保持原状，不隐藏），右键弹出自绘菜单。
            // 建好交给 app.manage 持有——TrayIcon 被 drop 就等于图标从托盘消失。
            // 失败不致命：托盘没建起来时 try_state::<TrayIcon>() 为 None，
            // 关窗仍走原来的「退出」，不会把窗口藏进一个不存在的托盘。
            let tray_result: Result<tauri::tray::TrayIcon, String> = (|| {
                let icon = app
                    .default_window_icon()
                    .cloned()
                    .ok_or_else(|| "应用图标缺失，无法创建托盘".to_string())?;
                // 仅自绘菜单不可用时建原生菜单兜底；正常路径不挂，避免两套菜单同时弹。
                let fallback_menu = if menu_ok {
                    None
                } else {
                    let quit = tauri::menu::MenuItem::with_id(
                        app, "quit", "退出轻瞄", true, None::<&str>,
                    )
                    .map_err(|e| e.to_string())?;
                    Some(tauri::menu::Menu::with_items(app, &[&quit]).map_err(|e| e.to_string())?)
                };
                let mut builder = tauri::tray::TrayIconBuilder::new()
                    .icon(icon)
                    .tooltip(if cfg!(debug_assertions) {
                        "轻瞄阅读器（开发版）"
                    } else {
                        "轻瞄阅读器"
                    })
                    .on_tray_icon_event(move |tray, event| {
                        let h = tray.app_handle();
                        // 只在「抬起」时动作，避免按下与抬起各触发一次导致闪切 / 弹两次菜单。
                        if let TrayIconEvent::Click {
                            button,
                            button_state: MouseButtonState::Up,
                            position,
                            rect,
                            ..
                        } = event
                        {
                            match button {
                                // 左键只负责唤出/置前，不切换隐藏：跟多数软件一致，
                                // 窗口已显示时再点保持原状，要收回就点窗口自己的关闭按钮。
                                MouseButton::Left => show_main_window(h),
                                // 自绘可用时弹自绘窗口；否则交给原生菜单（不重复弹）。
                                MouseButton::Right if menu_ok => popup_tray_menu(h, position, rect),
                                _ => {}
                            }
                        }
                    })
                    .on_menu_event(|app, event| {
                        // 仅原生菜单兜底路径会触发；正常自绘路径由 tray_menu_quit 命令处理。
                        if event.id() == "quit" {
                            quit_app_with_state(app, "托盘菜单退出（原生兜底）");
                        }
                    });
                if let Some(ref m) = fallback_menu {
                    builder = builder.menu(m);
                }
                // 原生菜单挂在 TrayIcon 上，TrayIcon 由 app.manage 持有，菜单随之存活。
                builder.build(app).map_err(|e| e.to_string())
            })();
            match tray_result {
                Ok(tray) => {
                    app.manage(tray);
                    logger::info("app", "系统托盘已创建");
                }
                Err(e) => {
                    logger::warn("app", format!("系统托盘创建失败：{e}；关窗将直接退出"));
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // 自绘菜单：失去焦点即收起（点菜单外任意位置 / 切到别的程序）。
            // 必须放在 main 判断之前——该窗口 label 是 "tray-menu"。
            if window.label() == "tray-menu" {
                if let tauri::WindowEvent::Focused(false) = event {
                    let _ = window.hide();
                }
                return;
            }
            if window.label() != "main" {
                return;
            }
            match event {
                tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                    // 节流：拖动 / 缩放每秒触发几十次，距上次写入不足 500ms 就跳过，
                    // 避免高频同步写 window.json 拖慢拖动。
                    let gate = window.state::<WinSaveGate>();
                    let mut last = gate.0.lock().unwrap_or_else(|e| e.into_inner());
                    let now = std::time::Instant::now();
                    let due = last.map_or(true, |t| {
                        now.duration_since(t) >= std::time::Duration::from_millis(500)
                    });
                    if due {
                        *last = Some(now);
                        drop(last); // 不持锁做磁盘 IO
                        if let Some(st) = snapshot_win(window) {
                            save_win_state(window.app_handle(), &st);
                        }
                    }
                }
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    // 关闭时强制写一次：节流跳过的最后一次拖动结果也要留下
                    if let Some(st) = snapshot_win(window) {
                        save_win_state(window.app_handle(), &st);
                    }
                    // 托盘就绪时「关窗」= 藏进托盘，进程继续跑；
                    // 创建失败时维持原行为「关窗即退出」，绝不让窗口藏进一个不存在的托盘。
                    let tray_ready = window
                        .app_handle()
                        .try_state::<tauri::tray::TrayIcon>()
                        .is_some();
                    if should_hide_on_close(tray_ready) {
                        api.prevent_close();
                        let _ = window.hide();
                        logger::info("app", "窗口关闭，隐藏到托盘");
                    } else {
                        logger::info("app", "窗口关闭，退出（托盘不可用）");
                    }
                }
                _ => {}
            }
        })
        .run(tauri::generate_context!())
        .expect("运行 Tauri 应用失败");
}

// ── 测试 ────────────────────────────────────────────────────

#[cfg(test)]
mod tests;
