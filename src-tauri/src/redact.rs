// 日志脱敏：写盘前把绝对路径压成「相对根目录的路径」或「纯文件名」。
//
// 为什么需要：日志是给排障用的，但里面有 `C:\Users\<姓名>\Documents\私密\a.md`
// 这样的绝对路径——一份日志贴到 issue 里，等于公开了本机用户名、盘符和文件夹结构。
// 口径（主人指定）：只记文件名 + 相对根目录的路径。
//
// 三条规则，按优先级：
// 1. 别名：应用数据目录 → `<appdata>`。日志、state.json 都在这里，绝对路径没有诊断价值。
// 2. 根目录：已打开的文件夹 → `<root>`，剩下的是相对路径（`<root>/docs/a.md`）。
// 3. 兜底：其它绝对路径（拖入单个文件、命令行参数）→ `…/a.md`。
//
// 匹配与大小写、分隔符无关：Windows 上 `C:\X` 与 `c:/x` 是同一个目录，
// 前端传来的路径还可能带正斜杠（scan_dir 的 rel 就是 `/`）。
//
// 注意：只脱敏**写进日志的文本**。返回给前端的错误信息保留完整路径——用户需要看到
// 「到底哪个文件打不开」，那是界面，不是落盘记录。

use std::path::Path;
use std::sync::{Mutex, OnceLock};

/// 最多记住多少个根目录（同时打开的标签可能来自不同根，但不需要无限增长）
const MAX_ROOTS: usize = 8;
/// 兜底替换后的前缀
const ELLIPSIS: &str = "…/";

/// 路径前缀 → 替换标签。前缀按长度降序排列，嵌套根目录时优先命中更具体的那个。
pub struct Rules {
    entries: Vec<(Vec<char>, String)>,
}

impl Default for Rules {
    fn default() -> Self {
        Self::new()
    }
}

impl Rules {
    pub fn new() -> Self {
        Rules { entries: Vec::new() }
    }

    fn push(&mut self, prefix: &Path, label: &str) {
        // 统一成反斜杠、去掉尾部分隔符（根目录 `C:\` 例外，保留三个字符）
        let mut s = prefix.to_string_lossy().replace('/', "\\");
        while s.len() > 3 && s.ends_with('\\') {
            s.pop();
        }
        if s.is_empty() {
            return;
        }
        let chars: Vec<char> = s.chars().collect();
        if self.entries.iter().any(|(p, _)| p == &chars) {
            return;
        }
        self.entries.push((chars, label.to_string()));
        self.entries.sort_by(|a, b| b.0.len().cmp(&a.0.len()));
    }

    /// 别名前缀（应用数据目录这类「有名字的」位置）
    pub fn alias(&mut self, dir: &Path, label: &str) {
        self.push(dir, label);
    }

    /// 登记一个阅读根目录。超过上限时挤掉最早登记的那个。
    pub fn root(&mut self, dir: &Path) {
        let roots = self.entries.iter().filter(|(_, l)| l == "<root>").count();
        if roots >= MAX_ROOTS {
            if let Some(i) = self.entries.iter().position(|(_, l)| l == "<root>") {
                self.entries.remove(i);
            }
        }
        self.push(dir, "<root>");
    }

    pub fn scrub(&self, msg: &str) -> String {
        let chars: Vec<char> = msg.chars().collect();
        let mut out = String::with_capacity(msg.len());
        let mut i = 0;

        while i < chars.len() {
            // 规则 1 / 2：命中已知前缀
            if let Some((len, label)) = self.match_entry(&chars, i) {
                out.push_str(label);
                let mut j = i + len;
                // 前缀之后是相对部分，逐字搬过去（分隔符统一成 `/`）。
                // 遇到空白就停：路径里带空格时剩下的部分会原样留在后面，
                // 结果仍是可读的（`<root>/My Notes/a.md`），而不会把无关文字吞进来。
                let mut prev_sep = false;
                while j < chars.len() && !is_path_end(chars[j]) {
                    let c = chars[j];
                    if c == '\\' || c == '/' {
                        if !prev_sep {
                            out.push('/');
                            prev_sep = true;
                        }
                    } else {
                        out.push(c);
                        prev_sep = false;
                    }
                    j += 1;
                }
                if prev_sep {
                    out.pop(); // 前缀本身就是根目录时，别留一个多余的 `/`
                }
                i = j;
                continue;
            }

            // 规则 3：兜底的绝对路径
            if let Some(end) = abs_path_end(&chars, i) {
                // `file:///C:/x` 这类：连同前面的 scheme 一起换掉，别留半截 URL
                if out.ends_with("file:///") {
                    out.truncate(out.len() - "file:///".len());
                } else if out.ends_with("file://") {
                    out.truncate(out.len() - "file://".len());
                }
                let token = &chars[i..end];
                match last_segment(token) {
                    Some(name) => {
                        out.push_str(ELLIPSIS);
                        out.push_str(&name);
                    }
                    None => out.push('…'),
                }
                i = end;
                continue;
            }

            out.push(chars[i]);
            i += 1;
        }

        out
    }

    fn match_entry(&self, text: &[char], at: usize) -> Option<(usize, &str)> {
        for (prefix, label) in &self.entries {
            if at + prefix.len() > text.len() {
                continue;
            }
            // 前缀前面必须是词首，避免把 `x=C:\a` 里的 `C:\a` 当根，也避免
            // 命中「另一个更长的绝对路径」的中段
            if at > 0 && !is_token_start(text[at - 1]) {
                continue;
            }
            let hit = prefix
                .iter()
                .zip(&text[at..at + prefix.len()])
                .all(|(a, b)| chars_eq(*a, *b));
            if !hit {
                continue;
            }
            // 前缀后面必须是分隔符或结尾，`C:\a` 不能命中 `C:\abc`
            let after = at + prefix.len();
            if after < text.len() && !is_path_end(text[after]) && text[after] != '\\' && text[after] != '/' {
                continue;
            }
            return Some((prefix.len(), label.as_str()));
        }
        None
    }
}

fn chars_eq(a: char, b: char) -> bool {
    if a == b {
        return true;
    }
    let norm = |c: char| if c == '/' { '\\' } else { c };
    let (a, b) = (norm(a), norm(b));
    a == b || a.eq_ignore_ascii_case(&b)
}

/// 词首判定：行首、空白，或这些符号之后
fn is_token_start(c: char) -> bool {
    c.is_whitespace()
        || matches!(c, '=' | ':' | '"' | '\'' | '(' | '[' | '<' | ',' | ';' | '|' | '/' | '\\')
}

/// 路径结束判定（不含 `=`：文件名里可以有）
fn is_path_end(c: char) -> bool {
    c.is_whitespace() || matches!(c, '"' | '\'' | '(' | ')' | '[' | ']' | '<' | '>' | ',' | ';' | '|')
}

/// 从 `at` 开始如果能识别成一个绝对路径，返回它的结束下标。
/// 认三种：`C:\x`、`C:/x`、`\\server\share\x`。
fn abs_path_end(text: &[char], at: usize) -> Option<usize> {
    let n = text.len();
    let head_ok = at == 0 || is_token_start(text[at - 1]);
    if !head_ok {
        return None;
    }
    let start_ok = (text[at].is_ascii_alphabetic()
        && at + 2 < n
        && text[at + 1] == ':'
        && (text[at + 2] == '\\' || text[at + 2] == '/'))
        || (text[at] == '\\' && at + 1 < n && text[at + 1] == '\\');
    if !start_ok {
        return None;
    }
    let mut j = at;
    while j < n && !is_path_end(text[j]) {
        j += 1;
    }
    Some(j)
}

/// 取路径的最后一段（文件名）；只有根（`C:\`）时返回 None。
fn last_segment(token: &[char]) -> Option<String> {
    let s: String = token.iter().collect();
    let t = s.trim_end_matches(['\\', '/']);
    let name = t.rsplit(['\\', '/']).next().unwrap_or("").trim();
    // `C:` 这种只有盘符的不算文件名
    if name.is_empty() || (name.len() == 2 && name.ends_with(':')) {
        None
    } else {
        Some(name.to_string())
    }
}

static RULES: OnceLock<Mutex<Rules>> = OnceLock::new();

fn rules() -> &'static Mutex<Rules> {
    RULES.get_or_init(|| Mutex::new(Rules::new()))
}

/// 登记阅读根目录（scan_dir 成功后调用）。
pub fn add_root(dir: &Path) {
    if let Ok(mut g) = rules().lock() {
        g.root(dir);
    }
}

/// 登记别名前缀。
pub fn add_alias(dir: &Path, label: &str) {
    if let Ok(mut g) = rules().lock() {
        g.alias(dir, label);
    }
}

/// 脱敏一条日志。加锁失败时原样返回——宁可日志里出现路径，也不能让日志把主流程带走。
pub fn scrub(msg: &str) -> String {
    match rules().lock() {
        Ok(g) => g.scrub(msg),
        Err(_) => msg.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules() -> Rules {
        let mut r = Rules::new();
        r.root(Path::new(r"C:\Users\admin\notes"));
        r.alias(Path::new(r"C:\Users\admin\AppData\Roaming\com.qingmiaoreader.app"), "<appdata>");
        r
    }

    #[test]
    fn path_under_root_becomes_relative() {
        let r = rules();
        assert_eq!(
            r.scrub(r"read_text 失败 path=C:\Users\admin\notes\docs\a.md 原因=not_found"),
            "read_text 失败 path=<root>/docs/a.md 原因=not_found"
        );
    }

    #[test]
    fn root_itself_and_trailing_separator() {
        let r = rules();
        assert_eq!(r.scrub(r"root=C:\Users\admin\notes 命中=3"), "root=<root> 命中=3");
        assert_eq!(
            r.scrub(r"C:\Users\admin\notes\"),
            "<root>"
        );
    }

    #[test]
    fn case_and_separator_insensitive() {
        let r = rules();
        assert_eq!(
            r.scrub(r"path=c:/users/ADMIN/notes/b.md"),
            "path=<root>/b.md"
        );
        assert_eq!(r.scrub(r"path=C:/Users/admin/notes/b.md"), "path=<root>/b.md");
    }

    #[test]
    fn prefix_must_stop_at_separator() {
        let r = rules();
        // `notes2` 不是 `notes` 的子路径，不能被当成根
        assert_eq!(r.scrub(r"path=C:\Users\admin\notes2\a.md"), "path=…/a.md");
    }

    #[test]
    fn unknown_abs_path_keeps_only_filename() {
        let r = rules();
        assert_eq!(r.scrub(r"path=D:\临时\私密\合同.md 原因=x"), "path=…/合同.md 原因=x");
    }

    #[test]
    fn appdata_alias_wins() {
        let r = rules();
        assert_eq!(
            r.scrub(r"state.json 解析失败 path=C:\Users\admin\AppData\Roaming\com.qingmiaoreader.app\state.json 原因=EOF"),
            "state.json 解析失败 path=<appdata>/state.json 原因=EOF"
        );
    }

    #[test]
    fn text_without_path_is_untouched() {
        let r = rules();
        assert_eq!(r.scrub("窗口状态已恢复 maximized=true"), "窗口状态已恢复 maximized=true");
        assert_eq!(r.scrub(""), "");
    }

    #[test]
    fn urls_are_untouched() {
        let r = rules();
        assert_eq!(
            r.scrub("https://example.com/a/b.md 与 https://x.y/z"),
            "https://example.com/a/b.md 与 https://x.y/z"
        );
    }

    #[test]
    fn file_url_is_masked() {
        let r = rules();
        assert_eq!(r.scrub("file:///C:/tmp/x.md"), "…/x.md");
        assert_eq!(r.scrub(r"file:///D:/a/b/c.md"), "…/c.md");
    }

    #[test]
    fn nested_roots_prefer_the_longer_one() {
        let mut r = Rules::new();
        r.root(Path::new(r"C:\work"));
        r.root(Path::new(r"C:\work\proj"));
        assert_eq!(r.scrub(r"C:\work\proj\a.md"), "<root>/a.md");
        assert_eq!(r.scrub(r"C:\work\other\a.md"), "<root>/other/a.md");
    }

    #[test]
    fn path_with_space_keeps_the_tail_readable() {
        let r = Rules::new();
        assert_eq!(
            r.scrub(r"path=D:\我的 笔记\a.md"),
            r"path=…/我的 笔记\a.md"
        );
    }

    #[test]
    fn unc_path_is_masked() {
        let r = Rules::new();
        assert_eq!(r.scrub(r"path=\\nas\share\a.md"), "path=…/a.md");
    }

    #[test]
    fn root_registry_is_bounded() {
        let mut r = Rules::new();
        for i in 0..(MAX_ROOTS + 3) {
            r.root(Path::new(&format!(r"C:\r{i}")));
        }
        assert_eq!(r.entries.iter().filter(|(_, l)| l == "<root>").count(), MAX_ROOTS);
    }
}
