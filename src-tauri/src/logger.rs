// 运行日志：写文件、按天分文件、超限轮转、保留最近 7 份。
//
// 设计取舍：
// 1. **日志失败绝不影响主流程**——建目录/开文件/写失败一律静默降级，
//    唯一例外是 `open_log_dir` 命令，它要把失败如实报给前端。
// 2. **单行文本**，便于 grep：`2026-12-10 14:52:03.120 [INFO ] [scan] root=... 命中=12`
// 3. **默认 INFO**，设环境变量 `QINGMIAOREADER_LOG=debug` 才记 DEBUG（文件变更事件等高频项）。
// 4. 不用 tauri-plugin-log：它会引入额外依赖链，且我们需要按自己的格式控制轮转与保留份数。
// 5. **写盘前一律脱敏**（见 `redact.rs`）：日志里只出现相对根目录的路径或文件名，
//    不出现 `C:\Users\<姓名>\...` 这类绝对路径——日志常被贴出去排障。
//
// 文件位置：`<应用数据目录>/logs/qingmiaoreader-YYYY-MM-DD.log`，
// 同一文件超过 5MB 后顺延到 `qingmiaoreader-YYYY-MM-DD.1.log`、`.2.log`……

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use chrono::Local;

use crate::redact;

/// 单文件上限 5MB
const MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;
/// 最多保留 7 个日志文件（含当天）
const KEEP_FILES: usize = 7;
/// 单行上限，防止某个异常对象把整篇内容写进日志
const MAX_LINE: usize = 4000;

/// 新日志文件头部的固定说明：解释级别、模块与默认不记录的 DEBUG 流水账。
/// 只在新建（或空）文件时写一次，以 # 开头便于 grep -v '^#' 过滤。
const LOG_HEADER: &str = r#"# Qingmiao Reader 运行日志
# 格式: 时间 [级别] [模块] 内容
# 级别: ERROR=错误  WARN=警告  INFO=关键事件  DEBUG=调试(需 QINGMIAOREADER_LOG=debug)
# 模块:
#   app    启动 / 退出
#   boot   会话恢复（上次打开的目录和标签）
#   window 窗口尺寸 / 位置
#   scan   目录扫描汇总（命中数 / 跳过目录 / 耗时）
#   read   read_text  读 Markdown 文档
#   image  read_image 读图片
#   media  read_media 读音视频
#   state  write_state 写状态文件 state.json
#   watch  watch_file / unwatch_file 注册与注销文件监听
#   panic  程序崩溃
# 说明: 成功的 read_text / read_image / read_media / watch_file / unwatch_file / write_state 记为 DEBUG，
#       默认不写；失败记为 ERROR，默认就写。想看逐条流水账设 QINGMIAOREADER_LOG=debug。
# 路径: 已脱敏。`<root>/a/b.md` = 相对当前打开的文件夹；`…/b.md` = 不在任何已打开的
#       文件夹下，只留文件名；`<appdata>` = 应用数据目录（state.json、本日志所在处）。
#       日志里不会出现盘符、用户名或上层目录名。
# --------------------------------------------------------------
"#;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Level {
    Error = 0,
    Warn = 1,
    Info = 2,
    Debug = 3,
}

impl Level {
    fn tag(self) -> &'static str {
        match self {
            Level::Error => "ERROR",
            Level::Warn => "WARN ",
            Level::Info => "INFO ",
            Level::Debug => "DEBUG",
        }
    }

    pub fn parse(s: &str) -> Option<Level> {
        match s.to_ascii_lowercase().as_str() {
            "error" => Some(Level::Error),
            "warn" => Some(Level::Warn),
            "info" => Some(Level::Info),
            "debug" => Some(Level::Debug),
            _ => None,
        }
    }
}

struct Sink {
    dir: PathBuf,
    /// 当前文件所属日期（`YYYY-MM-DD`），跨天时重开
    day: String,
    file: Option<File>,
    size: u64,
}

static SINK: Mutex<Option<Sink>> = Mutex::new(None);
static LEVEL: OnceLock<Level> = OnceLock::new();

/// 初始化：建目录、清理旧文件、就绪。失败则日志静默关闭。
pub fn init(dir: PathBuf) {
    let level = std::env::var("QINGMIAOREADER_LOG")
        .ok()
        .and_then(|v| Level::parse(&v))
        .unwrap_or(Level::Info);
    let _ = LEVEL.set(level);

    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    prune(&dir);
    let mut guard = SINK.lock().unwrap_or_else(|e| e.into_inner());
    *guard = Some(Sink { dir, day: String::new(), file: None, size: 0 });
}

/// 日志目录（未初始化时返回 None）
pub fn dir() -> Option<PathBuf> {
    SINK.lock().ok().and_then(|g| g.as_ref().map(|s| s.dir.clone()))
}

pub fn error(module: &str, msg: impl AsRef<str>) {
    write(Level::Error, module, msg.as_ref());
}

pub fn warn(module: &str, msg: impl AsRef<str>) {
    write(Level::Warn, module, msg.as_ref());
}

pub fn info(module: &str, msg: impl AsRef<str>) {
    write(Level::Info, module, msg.as_ref());
}

pub fn debug(module: &str, msg: impl AsRef<str>) {
    write(Level::Debug, module, msg.as_ref());
}

/// 登记阅读根目录：之后写日志时，该目录下的路径压成 `<root>/相对路径`。
pub fn add_root(dir: &Path) {
    redact::add_root(dir);
}

/// 登记应用数据目录别名：日志、state.json 的路径压成 `<appdata>/...`。
pub fn add_app_data(dir: &Path) {
    redact::add_alias(dir, "<appdata>");
}

pub fn write(level: Level, module: &str, msg: &str) {
    // init 之前（配置里的窗口先于 setup 起来）按 INFO 处理，避免最早的日志被丢
    let max = LEVEL.get().copied().unwrap_or(Level::Info);
    if level > max {
        return;
    }

    let now = Local::now();
    let day = now.format("%Y-%m-%d").to_string();
    let line = format!(
        "{} [{}] [{}] {}\n",
        now.format("%Y-%m-%d %H:%M:%S%.3f"),
        level.tag(),
        module,
        redact::scrub(&sanitize(msg))
    );

    let Ok(mut guard) = SINK.lock() else { return };
    let Some(sink) = guard.as_mut() else { return };

    if sink.file.is_none() || sink.day != day {
        open_for(sink, &day);
    }
    if sink.size + line.len() as u64 > MAX_FILE_BYTES {
        // 当前文件已满：丢掉句柄，open_for 会顺延到下一个序号
        sink.file = None;
        open_for(sink, &day);
    }
    if let Some(f) = sink.file.as_mut() {
        if f.write_all(line.as_bytes()).is_ok() {
            let _ = f.flush();
            sink.size += line.len() as u64;
        }
    }

    // 开发态同时打到终端，方便边跑边看
    #[cfg(debug_assertions)]
    eprint!("[qingmiaoreader] {line}");
}

/// 打开当天可写的日志文件：已存在且未满则追加，否则顺延序号。
fn open_for(sink: &mut Sink, day: &str) {
    for n in 0..=99 {
        let name = if n == 0 {
            format!("qingmiaoreader-{day}.log")
        } else {
            format!("qingmiaoreader-{day}.{n}.log")
        };
        let path = sink.dir.join(name);
        let existing = fs::metadata(&path).ok();
        if let Some(m) = &existing {
            if m.len() >= MAX_FILE_BYTES {
                continue;
            }
        }
        let opened = OpenOptions::new().create(true).append(true).open(&path);
        if let Ok(mut f) = opened {
            let mut size = existing.map(|m| m.len()).unwrap_or(0);
            // 只在新建（或空）文件写一次头部说明；写失败不影响后续日志
            if size == 0 && f.write_all(LOG_HEADER.as_bytes()).is_ok() {
                let _ = f.flush();
                size = LOG_HEADER.len() as u64;
            }
            sink.size = size;
            sink.file = Some(f);
            sink.day = day.to_string();
        }
        return;
    }
}

/// 只保留最近 KEEP_FILES 个日志文件，其余删除。
fn prune(dir: &Path) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if !(name.starts_with("qingmiaoreader-") && name.ends_with(".log")) {
                return None;
            }
            let mtime = e.metadata().ok()?.modified().ok()?;
            Some((mtime, e.path()))
        })
        .collect();
    files.sort_by(|a, b| b.0.cmp(&a.0)); // 新的在前
    for (_, path) in files.into_iter().skip(KEEP_FILES) {
        let _ = fs::remove_file(path);
    }
}

/// 压成单行并限长，避免日志被多行文本撑爆。
fn sanitize(msg: &str) -> String {
    let one_line = msg.replace(['\r', '\n'], " ");
    if one_line.chars().count() <= MAX_LINE {
        return one_line;
    }
    let mut out: String = one_line.chars().take(MAX_LINE).collect();
    out.push_str(" …(截断)");
    out
}

/// panic 也要落盘：先写日志，再交给原有 hook（终端仍能看到）。
pub fn install_panic_hook() {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        error("panic", format!("{info}"));
        prev(info);
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn level_parse_is_case_insensitive_and_rejects_unknown() {
        assert!(matches!(Level::parse("ERROR"), Some(Level::Error)));
        assert!(matches!(Level::parse("warn"), Some(Level::Warn)));
        assert!(matches!(Level::parse("Info"), Some(Level::Info)));
        assert!(matches!(Level::parse("debug"), Some(Level::Debug)));
        assert!(Level::parse("trace").is_none());
        assert!(Level::parse("").is_none());
    }

    #[test]
    fn level_order_filters_debug_by_default() {
        // 默认阈值 INFO：DEBUG 应被过滤掉
        assert!(Level::Debug > Level::Info);
        assert!(Level::Error < Level::Warn);
    }

    #[test]
    fn header_written_once_on_new_file() {
        let dir = std::env::temp_dir().join(format!("qingmiaoreader-log-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        init(dir.clone());
        info("test", "first");
        info("test", "second");
        let path = fs::read_dir(&dir).unwrap().flatten().next().unwrap().path();
        let content = fs::read_to_string(&path).unwrap();
        assert!(content.starts_with("# Qingmiao Reader 运行日志"));
        assert_eq!(content.matches("# Qingmiao Reader 运行日志").count(), 1);
        assert_eq!(content.lines().filter(|l| l.contains("[INFO ] [test]")).count(), 2);
        // 模拟重启：同一目录再 init，头部不应重复写
        init(dir.clone());
        info("test", "third");
        let content = fs::read_to_string(&path).unwrap();
        assert_eq!(content.matches("# Qingmiao Reader 运行日志").count(), 1);
        assert_eq!(content.lines().filter(|l| l.contains("[INFO ] [test]")).count(), 3);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sanitize_collapses_newlines_and_truncates() {
        assert_eq!(sanitize("a\nb\r\nc"), "a b  c");
        let long = "x".repeat(MAX_LINE + 10);
        let out = sanitize(&long);
        assert!(out.ends_with("…(截断)"));
        assert_eq!(out.chars().count(), MAX_LINE + " …(截断)".chars().count());
    }
}
