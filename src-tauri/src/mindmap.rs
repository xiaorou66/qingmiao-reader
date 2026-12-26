// XMind 脑图解析（只读）：ZIP → content.json / content.xml → 归一化树。
//
// 为什么解析放在后端而不是前端：
//   · ZIP 解压与 XML 解析都有安全边界要守（解压体积、节点数、树深、文字总量），
//     放 Rust 侧能直接复用 read_* 的准入与错误模型（CmdError { kind, message }）；
//   · 前端只拿一份归一化 JSON 渲染，不需要 vendor 解压库，也不需要把 DOM 构建改成
//     XML / JSON 两套解析器——二期支持其它脑图格式时仍只动这一个文件。
//
// 格式事实（XMind 没有公开的格式文档，以真实样本为准）：
//   · XMind Zen / 2020+：ZIP 内 content.json，顶层是 sheet 数组，每个 sheet 有 rootTopic；
//     节点标题在 text（字符串，或 { text } 对象）或 title；子节点在 children.attached。
//   · XMind 8 及更早：ZIP 内 content.xml（xmap-content → sheet → topic 嵌套），
//     标题在 <title>，备注在 <notes><plain> / <notes><html>。
//   · 加密文件：内容不是可识别的 JSON / XML，或 ZIP 条目带加密标志 → 明确报「已加密」，
//     不尝试解密（也不把密文当损坏去猜）。
//
// 安全边界（全部是硬上限，超过直接报错而不是静默截断，唯一例外是备注超长按字数截断加省略号）：
//   · 只读白名单条目 content.json / content.xml，不写到磁盘、不执行任何内容；
//   · 解压前核对声明大小，解压中用 take(limit + 1) 限流，防「声明小、实际大」的 zip 炸弹；
//   · 节点数 / 层级 / 单节点标题长度 / 文字总量都有上限，防畸形文件把 IPC 与界面拖死。

use std::io::Read;

use flate2::read::DeflateDecoder;
use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{err, CmdError};

/// 单个内容条目（content.json / content.xml）解压后的上限：10MB。
/// 实测样本：230 节点的 XML 约 40KB、1000 节点的 XML 约 175KB，10MB 余量很足。
pub const MAX_MIND_ENTRY: usize = 10 * 1024 * 1024;
/// 整份脑图的节点总数上限（跨 sheet 累计）。
pub const MAX_MIND_NODES: usize = 20_000;
/// 树深上限（根为第 0 层）。XMind 真实脑图很少超过 10 层，100 层已足够宽松；
/// 它与下方 JSON 嵌套预扫（MAX_JSON_NESTING）配套：每层节点约占 4 层 JSON 结构。
pub const MAX_MIND_DEPTH: usize = 100;
/// 单个节点标题的字数上限（按 Unicode 字符计，不是字节）。
pub const MAX_TITLE_CHARS: usize = 2000;
/// 单个节点备注的字数上限；超出截断并补省略号（备注是附属内容，不该让整份脑图打不开）。
pub const MAX_NOTE_CHARS: usize = 10_000;
/// 全部节点标题 + 备注的文字总量上限：防 2 万节点 × 2 千字的理论上限把 JSON 撑到几十 MB。
pub const MAX_MIND_TEXT_CHARS: usize = 4_000_000;

/// 解析 XML 时最多保留的元素数（旧版 content.xml 含大量样式节点，不都进结果，但先挡上限）。
const MAX_XML_ELEMS: usize = 300_000;
const MAX_XML_DEPTH: usize = 400;
/// content.json 原始文本的括号嵌套上限（字符串内的括号不计）。
/// serde_json 的递归上限已关掉（脑图每层节点套 4 层 JSON，默认 128 层会误伤正常文件），
/// 改由这个线性预扫守栈：10MB 文本最多 5M 层括号，不预扫就可能在解析阶段爆栈。
const MAX_JSON_NESTING: usize = 512;

const UNTITLED: &str = "（无标题）";

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MindDoc {
    pub sheets: Vec<MindSheet>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MindSheet {
    pub id: String,
    pub title: String,
    pub root: MindNode,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MindNode {
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub children: Vec<MindNode>,
}

/// 解析入口：输入是脑图文件的全部字节（已由 main.rs 做过 20MB 准入）。
/// `name_hint` 是文件名（不含扩展名），只有没有 sheet 概念的格式用得上——`.mm` 的单画布标题取它。
///
/// 格式**按内容嗅探**而不是按扩展名：ZIP（`PK\x03\x04`）是 XMind（content.json / content.xml）；
/// 以 `<` 开头的 UTF-8 文本是 XML 脑图（FreeMind / Freeplane 的 `.mm`）。
pub fn parse(bytes: &[u8], name_hint: Option<&str>) -> Result<MindDoc, CmdError> {
    if bytes.starts_with(b"PK\x03\x04") || bytes.starts_with(b"PK\x05\x06") {
        return parse_xmind_zip(bytes);
    }
    if let Some(text) = xml_document_text(bytes) {
        return parse_mind_xml(text, name_hint);
    }
    Err(not_zip())
}

/// 非 ZIP 字节：只有 UTF-8 文本且第一个非空白字符是 `<` 时才当 XML 脑图尝试；
/// 其余（空文件、二进制）沿用「不是有效的脑图文件」。
fn xml_document_text(bytes: &[u8]) -> Option<&str> {
    let text = std::str::from_utf8(bytes).ok()?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let trimmed = text.trim_start();
    if trimmed.starts_with('<') {
        Some(trimmed)
    } else {
        None
    }
}

fn parse_xmind_zip(bytes: &[u8]) -> Result<MindDoc, CmdError> {
    let (kind, data) = extract_content(bytes)?;
    // 内容不是 UTF-8：加密后的 content 是二进制，按「已加密」提示比「已损坏」更接近事实。
    let text = String::from_utf8(data).map_err(|_| encrypted())?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let trimmed = text.trim_start();
    if trimmed.is_empty() {
        return Err(corrupt("脑图内容为空"));
    }

    let sheets = match kind {
        ContentKind::Json => {
            if !trimmed.starts_with('{') && !trimmed.starts_with('[') {
                return Err(encrypted());
            }
            parse_content_json(trimmed)?
        }
        ContentKind::Xml => {
            if !trimmed.starts_with('<') {
                return Err(encrypted());
            }
            parse_content_xml(trimmed)?
        }
    };
    if sheets.is_empty() {
        return Err(err("mind_no_content", "这份脑图里没有可显示的画布"));
    }
    Ok(MindDoc { sheets })
}

/// XML 脑图（非 ZIP）：目前只认 FreeMind / Freeplane 的 `.mm`（根元素 `<map>`）。
/// XMind 8 的 content.xml 只出现在 ZIP 里，不走这里。
fn parse_mind_xml(text: &str, name_hint: Option<&str>) -> Result<MindDoc, CmdError> {
    let root = parse_xml_tree(text)?;
    match root.name.as_str() {
        "map" => Ok(MindDoc { sheets: vec![parse_mm(&root, name_hint)?] }),
        other => Err(corrupt(format!("无法识别的 XML 脑图（根元素 <{other}>）"))),
    }
}

/// 统计一棵树的节点数（只用于成功日志里的规模记录，调用时刻树已通过深度上限检查）。
pub fn count_nodes(root: &MindNode) -> usize {
    1 + root.children.iter().map(count_nodes).sum::<usize>()
}

/* ── 错误构造（kind 与前端提示一一对应） ─────────────────── */

fn corrupt(detail: impl AsRef<str>) -> CmdError {
    err("mind_corrupt", format!("无法解析脑图内容：{}", detail.as_ref()))
}

fn encrypted() -> CmdError {
    err("mind_encrypted", "这份脑图已加密，暂不支持查看")
}

fn too_large(message: impl Into<String>) -> CmdError {
    err("mind_too_large", message)
}

/* ── ZIP：只读白名单条目 ─────────────────────────────────── */

#[derive(Clone, Copy, PartialEq)]
enum ContentKind {
    Json,
    Xml,
}

struct ZipEntry {
    flags: u16,
    method: u16,
    comp_size: usize,
    uncomp_size: usize,
    local_offset: usize,
}

fn le16(z: &[u8], at: usize) -> Option<u16> {
    let b = z.get(at..at + 2)?;
    Some(u16::from_le_bytes([b[0], b[1]]))
}

fn le32(z: &[u8], at: usize) -> Option<u32> {
    let b = z.get(at..at + 4)?;
    Some(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
}

/// 从尾部找 EOCD（PK\x05\x06）。先找「注释长度刚好到文件尾」的那一个（规范），
/// 找不到再退回最后一个签名（个别写入器会在尾部多塞字节）。
fn find_eocd(z: &[u8]) -> Option<usize> {
    if z.len() < 22 {
        return None;
    }
    let min = z.len().saturating_sub(22 + 65535);
    let mut fallback = None;
    let mut i = z.len() - 22;
    loop {
        if z[i..i + 4] == *b"PK\x05\x06" {
            let comment = le16(z, i + 20).unwrap_or(0) as usize;
            if i + 22 + comment == z.len() {
                return Some(i);
            }
            if fallback.is_none() {
                fallback = Some(i);
            }
        }
        if i == min {
            break;
        }
        i -= 1;
    }
    fallback
}

/// 在 ZIP 的中央目录里找 content.json / content.xml（忽略前导 `/`，大小写不敏感）。
/// 旧版样本的条目名带前导斜杠（`/content.xml`），所以不能直接按字面名比对。
fn find_content_entry(z: &[u8]) -> Result<Option<(ContentKind, ZipEntry)>, CmdError> {
    let eocd = find_eocd(z).ok_or_else(not_zip)?;
    let disk = le16(z, eocd + 4).ok_or_else(not_zip)?;
    let cd_disk = le16(z, eocd + 6).ok_or_else(not_zip)?;
    let entries = le16(z, eocd + 10).ok_or_else(not_zip)? as usize;
    let cd_size = le32(z, eocd + 12).ok_or_else(not_zip)? as usize;
    let cd_off = le32(z, eocd + 16).ok_or_else(not_zip)? as usize;
    // 分卷 ZIP 与 ZIP64 不处理：20MB 以内的脑图不会用到，遇到就按损坏报。
    if disk != 0 || cd_disk != 0 || cd_off == 0xFFFF_FFFF || cd_size == 0xFFFF_FFFF {
        return Err(not_zip());
    }
    if cd_off.checked_add(cd_size).map_or(true, |end| end > z.len()) {
        return Err(not_zip());
    }

    let mut json: Option<ZipEntry> = None;
    let mut xml: Option<ZipEntry> = None;
    let mut saw_encryption_entry = false;
    let mut p = cd_off;
    for _ in 0..entries {
        if le32(z, p) != Some(0x0201_4b50) {
            break;
        }
        let flags = le16(z, p + 8).ok_or_else(not_zip)?;
        let method = le16(z, p + 10).ok_or_else(not_zip)?;
        let comp_size = le32(z, p + 20).ok_or_else(not_zip)? as usize;
        let uncomp_size = le32(z, p + 24).ok_or_else(not_zip)? as usize;
        let name_len = le16(z, p + 28).ok_or_else(not_zip)? as usize;
        let extra_len = le16(z, p + 30).ok_or_else(not_zip)? as usize;
        let comment_len = le16(z, p + 32).ok_or_else(not_zip)? as usize;
        let local_offset = le32(z, p + 42).ok_or_else(not_zip)? as usize;
        let name_bytes = z.get(p + 46..p + 46 + name_len).ok_or_else(not_zip)?;
        let raw_name = String::from_utf8_lossy(name_bytes);
        let norm = raw_name.trim_start_matches('/').to_ascii_lowercase();
        if norm.contains("encryption") {
            saw_encryption_entry = true;
        }
        let entry = ZipEntry { flags, method, comp_size, uncomp_size, local_offset };
        if norm == "content.json" && json.is_none() {
            json = Some(entry);
        } else if norm == "content.xml" && xml.is_none() {
            xml = Some(entry);
        }
        p = p
            .checked_add(46 + name_len + extra_len + comment_len)
            .ok_or_else(not_zip)?;
    }

    // 同时存在时优先 content.json（XMind 新版可能为了兼容把旧 content.xml 一起打包，
    // 真正的新数据在 JSON 里；只有旧版文件才没有 content.json）。
    if let Some(e) = json {
        return Ok(Some((ContentKind::Json, e)));
    }
    if let Some(e) = xml {
        return Ok(Some((ContentKind::Xml, e)));
    }
    if saw_encryption_entry {
        return Err(encrypted());
    }
    Ok(None)
}

fn not_zip() -> CmdError {
    err("mind_not_zip", "不是有效的脑图文件，或文件已损坏")
}

fn extract_content(z: &[u8]) -> Result<(ContentKind, Vec<u8>), CmdError> {
    let (kind, e) = find_content_entry(z)?.ok_or_else(|| {
        err("mind_no_content", "脑图文件里没有可读取的内容（可能是暂不支持的新格式）")
    })?;
    if e.flags & 1 != 0 {
        return Err(encrypted());
    }
    if e.uncomp_size > MAX_MIND_ENTRY || e.comp_size > MAX_MIND_ENTRY {
        return Err(too_large("脑图内容超过 10MB，无法查看"));
    }
    // 本地文件头：签名 + 文件名 / 扩展区长度决定数据起点。偏移取中央目录里的记录，
    // 不依赖本地头里的大小字段（带 data descriptor 的文件该字段为 0）。
    if le32(z, e.local_offset) != Some(0x0403_4b50) {
        return Err(not_zip());
    }
    let name_len = le16(z, e.local_offset + 26).ok_or_else(not_zip)? as usize;
    let extra_len = le16(z, e.local_offset + 28).ok_or_else(not_zip)? as usize;
    let start = e
        .local_offset
        .checked_add(30 + name_len + extra_len)
        .ok_or_else(not_zip)?;
    let end = start.checked_add(e.comp_size).ok_or_else(not_zip)?;
    let data = z.get(start..end).ok_or_else(not_zip)?;

    let out = match e.method {
        0 => {
            // 存储（不压缩）：声明大小已在上方校验，这里仍以实际切片长度为准。
            if data.len() > MAX_MIND_ENTRY {
                return Err(too_large("脑图内容超过 10MB，无法查看"));
            }
            data.to_vec()
        }
        8 => {
            // deflate：按「最多再多读 1 字节」限流——解压超出上限立刻能发现，
            // 不信任条目声明的 uncomp_size（它可以是伪造的）。
            let mut out = Vec::with_capacity(e.uncomp_size.min(MAX_MIND_ENTRY));
            let mut dec = DeflateDecoder::new(data).take((MAX_MIND_ENTRY + 1) as u64);
            dec.read_to_end(&mut out)
                .map_err(|_| corrupt("压缩数据已损坏"))?;
            if out.len() > MAX_MIND_ENTRY {
                return Err(too_large("脑图内容超过 10MB，无法查看"));
            }
            out
        }
        _ => return Err(corrupt("不支持的压缩方式（仅支持存储与 deflate）")),
    };
    Ok((kind, out))
}

/* ── 归一化工具 ──────────────────────────────────────────── */

#[derive(Default)]
struct Budget {
    nodes: usize,
    chars: usize,
}

impl Budget {
    fn add(&mut self, title: &str, note: Option<&str>) -> Result<(), CmdError> {
        self.nodes += 1;
        if self.nodes > MAX_MIND_NODES {
            return Err(too_large(format!("脑图节点超过 {MAX_MIND_NODES} 个，无法查看")));
        }
        self.chars += title.chars().count() + note.map_or(0, |n| n.chars().count());
        if self.chars > MAX_MIND_TEXT_CHARS {
            return Err(too_large("脑图文字总量过大，无法查看"));
        }
        Ok(())
    }
}

fn check_depth(depth: usize) -> Result<(), CmdError> {
    if depth > MAX_MIND_DEPTH {
        return Err(too_large(format!("脑图层级超过 {MAX_MIND_DEPTH} 层，无法查看")));
    }
    Ok(())
}

/// 标题归一：换行压成空格（节点只占一行文本，带换行会把布局撑乱），去首尾空白，
/// 空标题补占位文字（否则节点变成看不见的小方块，用户不知道那里有个节点）。
fn normalize_title(raw: &str) -> Result<String, CmdError> {
    let mut one = String::with_capacity(raw.len());
    for ch in raw.chars() {
        one.push(match ch {
            '\r' | '\n' | '\t' => ' ',
            c => c,
        });
    }
    let t = one.trim();
    if t.chars().count() > MAX_TITLE_CHARS {
        return Err(too_large(format!("单个节点标题超过 {MAX_TITLE_CHARS} 字，无法查看")));
    }
    Ok(if t.is_empty() { UNTITLED.to_string() } else { t.to_string() })
}

fn normalize_note(raw: &str) -> Option<String> {
    let t = raw.replace("\r\n", "\n").replace('\r', "\n");
    let t = t.trim();
    if t.is_empty() {
        return None;
    }
    if t.chars().count() > MAX_NOTE_CHARS {
        let mut s: String = t.chars().take(MAX_NOTE_CHARS).collect();
        s.push('…');
        Some(s)
    } else {
        Some(t.to_string())
    }
}

/// 备注的 HTML 版（XMind 8 的 notes/html 内是 xhtml）：取纯文本即可，
/// 渲染时一律用 textContent，不把任何标签交给 DOM。
fn html_to_text(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_tag = false;
    for ch in s.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
}

/* ── content.json（XMind Zen / 2020+） ───────────────────── */

fn json_text(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Object(o) => o.get("text").and_then(json_text).or_else(|| o.get("title").and_then(json_text)),
        _ => None,
    }
}

fn json_note(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => normalize_note(s),
        Value::Object(o) => {
            if let Some(plain) = o.get("plain") {
                let raw = match plain {
                    Value::String(s) => Some(s.clone()),
                    Value::Object(p) => p.get("content").and_then(Value::as_str).map(str::to_string),
                    _ => None,
                };
                if let Some(r) = raw {
                    if let Some(n) = normalize_note(&r) {
                        return Some(n);
                    }
                }
            }
            if let Some(html) = o.get("html") {
                let raw = match html {
                    Value::String(s) => Some(s.clone()),
                    Value::Object(h) => h.get("content").and_then(Value::as_str).map(str::to_string),
                    _ => None,
                };
                if let Some(r) = raw {
                    return normalize_note(&html_to_text(&r));
                }
            }
            None
        }
        _ => None,
    }
}

fn parse_json_topic(v: &Value, depth: usize, budget: &mut Budget) -> Result<MindNode, CmdError> {
    check_depth(depth)?;
    let obj = v.as_object().ok_or_else(|| corrupt("节点不是对象"))?;
    let raw_title = obj
        .get("title")
        .and_then(json_text)
        .or_else(|| obj.get("text").and_then(json_text))
        .unwrap_or_default();
    let title = normalize_title(&raw_title)?;
    let note = obj.get("notes").and_then(json_note);
    budget.add(&title, note.as_deref())?;

    let mut children = Vec::new();
    // 只渲染 attached（主分支）；free / detached / summary 等 XMind 的附属结构 MVP 忽略。
    if let Some(arr) = obj
        .get("children")
        .and_then(|c| c.get("attached"))
        .and_then(Value::as_array)
    {
        for c in arr {
            children.push(parse_json_topic(c, depth + 1, budget)?);
        }
    }
    Ok(MindNode { title, note, children })
}

/// 线性扫描 JSON 文本的最大括号嵌套（跳过字符串与转义）。超过即按层级过深报错，
/// 在交给 serde_json 之前拦住，避免超深 JSON 把解析递归压爆栈。
fn check_json_nesting(text: &str) -> Result<(), CmdError> {
    let mut depth: usize = 0;
    let mut in_str = false;
    let mut esc = false;
    for b in text.bytes() {
        if in_str {
            if esc {
                esc = false;
            } else if b == b'\\' {
                esc = true;
            } else if b == b'"' {
                in_str = false;
            }
            continue;
        }
        match b {
            b'"' => in_str = true,
            b'{' | b'[' => {
                depth += 1;
                if depth > MAX_JSON_NESTING {
                    return Err(too_large("脑图层级过深，无法查看"));
                }
            }
            b'}' | b']' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    Ok(())
}

fn parse_content_json(text: &str) -> Result<Vec<MindSheet>, CmdError> {
    check_json_nesting(text)?;
    let mut de = serde_json::Deserializer::from_str(text);
    de.disable_recursion_limit();
    let v = Value::deserialize(&mut de).map_err(|e| corrupt(format!("JSON 格式错误（{e}）")))?;
    let items: Vec<&Value> = match &v {
        Value::Array(a) => a.iter().collect(),
        Value::Object(o) => {
            if let Some(a) = o.get("sheets").and_then(Value::as_array) {
                a.iter().collect()
            } else if o.contains_key("rootTopic") {
                vec![&v]
            } else {
                return Err(corrupt("JSON 结构无法识别"));
            }
        }
        _ => return Err(corrupt("JSON 结构无法识别")),
    };

    let mut budget = Budget::default();
    let mut sheets = Vec::new();
    for item in items {
        let obj = match item.as_object() {
            Some(o) => o,
            None => continue,
        };
        // 只认画布：class 有值且不是 sheet 的跳过（主题 / 样式等伴随对象）。
        if let Some(cls) = obj.get("class").and_then(Value::as_str) {
            if !cls.is_empty() && cls != "sheet" {
                continue;
            }
        }
        let root_v = match obj.get("rootTopic") {
            Some(r) => r,
            None => continue,
        };
        let raw_title = obj.get("title").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let title = if raw_title.is_empty() {
            format!("画布 {}", sheets.len() + 1)
        } else {
            raw_title
        };
        let root = parse_json_topic(root_v, 0, &mut budget)?;
        let id = obj.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        sheets.push(MindSheet { id, title, root });
    }
    Ok(sheets)
}

/* ── content.xml（XMind 8 及更早） ───────────────────────── */

#[derive(Default)]
struct El {
    name: String,
    text: String,
    attrs: Vec<(String, String)>,
    children: Vec<El>,
}

impl El {
    fn attr(&self, key: &str) -> Option<&str> {
        self.attrs.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
    }

    fn child(&self, name: &str) -> Option<&El> {
        self.children.iter().find(|c| c.name == name)
    }

    fn deep_text(&self, out: &mut String) {
        out.push_str(&self.text);
        for c in &self.children {
            c.deep_text(out);
        }
    }

    fn text_content(&self) -> String {
        let mut out = String::new();
        self.deep_text(&mut out);
        out
    }
}

fn local_name(e: &BytesStart) -> String {
    e.local_name().as_ref().to_string()
}

fn el_from_start(e: &BytesStart) -> El {
    let mut attrs = Vec::new();
    for a in e.attributes().flatten() {
        let k = a.key.local_name().as_ref().to_string();
        let v = a
            .normalized_value(quick_xml::XmlVersion::Implicit1_0)
            .map(|c| c.into_owned())
            .unwrap_or_default();
        attrs.push((k, v));
    }
    El { name: local_name(e), text: String::new(), attrs, children: Vec::new() }
}

fn push_ref_text(top: &mut El, r: &quick_xml::events::BytesRef) {
    match r.resolve_char_ref() {
        Ok(Some(ch)) => top.text.push(ch),
        Ok(None) => {
            if let Some(s) = quick_xml::escape::resolve_predefined_entity(r.as_ref()) {
                top.text.push_str(s);
            }
        }
        Err(_) => {}
    }
}

fn parse_xml_tree(text: &str) -> Result<El, CmdError> {
    let mut reader = Reader::from_str(text);
    let mut stack: Vec<El> = Vec::new();
    let mut root: Option<El> = None;
    let mut elems = 0usize;

    loop {
        let ev = reader.read_event().map_err(|e| corrupt(format!("XML 格式错误（{e}）")))?;
        match ev {
            Event::Start(e) => {
                elems += 1;
                if elems > MAX_XML_ELEMS {
                    return Err(corrupt("XML 元素过多"));
                }
                if stack.len() >= MAX_XML_DEPTH {
                    return Err(corrupt("XML 嵌套过深"));
                }
                stack.push(el_from_start(&e));
            }
            Event::Empty(e) => {
                elems += 1;
                if elems > MAX_XML_ELEMS {
                    return Err(corrupt("XML 元素过多"));
                }
                let el = el_from_start(&e);
                match stack.last_mut() {
                    Some(top) => top.children.push(el),
                    None => {
                        if root.is_none() {
                            root = Some(el);
                        }
                    }
                }
            }
            Event::End(_) => {
                if let Some(el) = stack.pop() {
                    match stack.last_mut() {
                        Some(top) => top.children.push(el),
                        None => {
                            if root.is_none() {
                                root = Some(el);
                            }
                        }
                    }
                }
            }
            Event::Text(e) => {
                if let Some(top) = stack.last_mut() {
                    top.text.push_str(&e.xml10_content());
                }
            }
            Event::CData(e) => {
                if let Some(top) = stack.last_mut() {
                    top.text.push_str(&e.xml10_content());
                }
            }
            Event::GeneralRef(e) => {
                if let Some(top) = stack.last_mut() {
                    push_ref_text(top, &e);
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    root.ok_or_else(|| corrupt("XML 里没有任何内容"))
}

fn xml_note(notes: &El) -> Option<String> {
    if let Some(plain) = notes.child("plain") {
        let t = plain.text_content();
        if let Some(n) = normalize_note(&t) {
            return Some(n);
        }
    }
    if let Some(html) = notes.child("html") {
        // 旧版 content.xml 的 html 备注本身就是 xhtml 元素树（解析后已是纯文本），
        // 不再过一次 html_to_text——那会把正文里转义后的 `<` 误当成标签删掉。
        if let Some(n) = normalize_note(&html.text_content()) {
            return Some(n);
        }
    }
    normalize_note(&notes.text_content())
}

fn parse_xml_topic(el: &El, depth: usize, budget: &mut Budget) -> Result<MindNode, CmdError> {
    check_depth(depth)?;
    let raw_title = el.child("title").map(|t| t.text_content()).unwrap_or_default();
    let title = normalize_title(&raw_title)?;
    let note = el.child("notes").and_then(xml_note);
    budget.add(&title, note.as_deref())?;

    let mut children = Vec::new();
    if let Some(cs) = el.child("children") {
        for topics in &cs.children {
            if topics.name != "topics" {
                continue;
            }
            // <topics type="attached"> 是主分支；detached（自由主题）等不渲染。
            if topics.attr("type").unwrap_or("attached") != "attached" {
                continue;
            }
            for t in &topics.children {
                if t.name == "topic" {
                    children.push(parse_xml_topic(t, depth + 1, budget)?);
                }
            }
        }
    }
    Ok(MindNode { title, note, children })
}

fn parse_content_xml(text: &str) -> Result<Vec<MindSheet>, CmdError> {
    let root = parse_xml_tree(text)?;
    let mut budget = Budget::default();
    let mut sheets = Vec::new();
    for sheet in root.children.iter().filter(|c| c.name == "sheet") {
        let topic = match sheet.child("topic") {
            Some(t) => t,
            None => continue,
        };
        let raw_title = sheet
            .children
            .iter()
            .filter(|c| c.name == "title")
            .map(|t| t.text_content())
            .collect::<Vec<_>>()
            .join(" ");
        let title = if raw_title.trim().is_empty() {
            format!("画布 {}", sheets.len() + 1)
        } else {
            raw_title.trim().to_string()
        };
        let root_node = parse_xml_topic(topic, 0, &mut budget)?;
        let id = sheet.attr("id").unwrap_or("").to_string();
        sheets.push(MindSheet { id, title, root: root_node });
    }
    Ok(sheets)
}

/* ── .mm（FreeMind / Freeplane）：纯 XML 文本 ───────────────── */

/// `.mm` 只要一层节点：`<map>` 下第一个 `<node>` 是根，其余 `<node>` 递归。
/// 单画布（无 sheet 概念），标题取文件名（主人 12-26 拍板）；id 固定 `sheet-1`。
fn parse_mm(map: &El, name_hint: Option<&str>) -> Result<MindSheet, CmdError> {
    let root_el = map
        .children
        .iter()
        .find(|c| c.name == "node")
        .ok_or_else(|| corrupt("脑图里没有根节点"))?;
    let mut budget = Budget::default();
    let root = parse_mm_node(root_el, 0, &mut budget)?;
    let title = name_hint
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("画布 1")
        .to_string();
    Ok(MindSheet { id: "sheet-1".to_string(), title, root })
}

fn parse_mm_node(el: &El, depth: usize, budget: &mut Budget) -> Result<MindNode, CmdError> {
    check_depth(depth)?;
    let raw_title = mm_title(el);
    let title = normalize_title(&raw_title)?;
    let note = mm_note(el);
    budget.add(&title, note.as_deref())?;
    let mut children = Vec::new();
    for c in &el.children {
        // FreeMind 在节点下还挂 <richcontent> / <arrowlink> / <icon> 等，只认 <node>
        if c.name == "node" {
            children.push(parse_mm_node(c, depth + 1, budget)?);
        }
    }
    Ok(MindNode { title, note, children })
}

/// 节点文字：`TEXT` 属性优先；没有（或空白）时退回 `<richcontent TYPE="NODE">`（Freeplane 富文本节点）。
/// FreeMind 的 TEXT 常带一层 HTML 转义（`&nbsp;` / `&lt;br&gt;`，个别转换器转了两层），
/// 进 mm_plain 统一处理。
fn mm_title(el: &El) -> String {
    if let Some(raw) = el.attr("TEXT") {
        if !raw.trim().is_empty() {
            return mm_plain(raw);
        }
    }
    if let Some(rc) = el
        .children
        .iter()
        .find(|c| c.name == "richcontent" && c.attr("TYPE") == Some("NODE"))
    {
        return html_to_text(&rc.text_content());
    }
    String::new()
}

/// 备注：FreeMind / Freeplane 的 `<richcontent TYPE="NOTE">`（内容是 HTML，取纯文本即可）。
fn mm_note(el: &El) -> Option<String> {
    el.children
        .iter()
        .find(|c| c.name == "richcontent" && c.attr("TYPE") == Some("NOTE"))
        .and_then(|rc| normalize_note(&html_to_text(&rc.text_content())))
}

/// FreeMind TEXT 解码：先解常用 HTML 实体，再剥真标签，再把空白压成单空格。
/// 与 `html_to_text` 分开：那边是 XMind 备注（正文里转义后的 `<` 必须保留），
/// 这边是 `.mm` 的 TEXT（转换器把 `<br>` / `&nbsp;` 写进属性，不解用户就会看到字面量）。
fn mm_plain(raw: &str) -> String {
    let decoded = strip_html_tags(&decode_html_entities(raw));
    decoded.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn decode_html_entities(s: &str) -> String {
    s.replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

/// 只剥形如 `<br>` / `</p>` / `<span ...>` 的标签；`<` 后面不是 ASCII 字母（如 `a < b`）原样保留。
fn strip_html_tags(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            let mut j = i + 1;
            if j < bytes.len() && bytes[j] == b'/' {
                j += 1;
            }
            if j < bytes.len() && bytes[j].is_ascii_alphabetic() {
                // 找到 `>` 才算标签；找不到就当普通 `<` 保留，不吞后面的内容
                if let Some(off) = s[j..].find('>') {
                    i = j + off + 1;
                    out.push(' ');
                    continue;
                }
            }
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/* ── 测试 ─────────────────────────────────────────────────── */

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::DeflateEncoder;
    use flate2::Compression;
    use std::io::Write;

    /// 构造最小 ZIP（中央目录 + 本地头），crc 写 0——解析器不校验 crc，够测结构。
    /// entries: (条目名, 内容, 是否 deflate 压缩, 是否置加密标志)
    fn make_zip(entries: &[(&str, &[u8], bool, bool)]) -> Vec<u8> {
        let mut out: Vec<u8> = Vec::new();
        let mut central: Vec<u8> = Vec::new();
        for (name, data, deflate, enc) in entries {
            let body: Vec<u8> = if *deflate {
                let mut enc_w = DeflateEncoder::new(Vec::new(), Compression::default());
                enc_w.write_all(data).unwrap();
                enc_w.finish().unwrap()
            } else {
                data.to_vec()
            };
            let flags: u16 = if *enc { 0x0001 } else { 0 };
            let method: u16 = if *deflate { 8 } else { 0 };
            let offset = out.len() as u32;
            // 本地文件头
            out.extend_from_slice(b"PK\x03\x04");
            out.extend_from_slice(&20u16.to_le_bytes());
            out.extend_from_slice(&flags.to_le_bytes());
            out.extend_from_slice(&method.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes()); // crc
            out.extend_from_slice(&(body.len() as u32).to_le_bytes());
            out.extend_from_slice(&(data.len() as u32).to_le_bytes());
            out.extend_from_slice(&(name.len() as u16).to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(name.as_bytes());
            out.extend_from_slice(&body);
            // 中央目录记录
            central.extend_from_slice(b"PK\x01\x02");
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&flags.to_le_bytes());
            central.extend_from_slice(&method.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u32.to_le_bytes());
            central.extend_from_slice(&(body.len() as u32).to_le_bytes());
            central.extend_from_slice(&(data.len() as u32).to_le_bytes());
            central.extend_from_slice(&(name.len() as u16).to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u32.to_le_bytes());
            central.extend_from_slice(&offset.to_le_bytes());
            central.extend_from_slice(name.as_bytes());
        }
        let cd_off = out.len() as u32;
        let cd_size = central.len() as u32;
        out.extend_from_slice(&central);
        out.extend_from_slice(b"PK\x05\x06");
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&cd_size.to_le_bytes());
        out.extend_from_slice(&cd_off.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    const JSON_SAMPLE: &str = r#"[
      { "id": "s1", "class": "sheet", "title": "轻瞄",
        "rootTopic": { "text": "根", "children": { "attached": [
          { "text": { "text": "分支 A" }, "children": { "attached": [ { "text": "叶子 1" } ] } },
          { "title": "分支 B", "notes": { "plain": { "content": "备注 B" } } }
        ] } } },
      { "id": "s2", "class": "sheet", "rootTopic": { "title": "第二画布" } }
    ]"#;

    #[test]
    fn parses_modern_content_json() {
        let zip = make_zip(&[("content.json", JSON_SAMPLE.as_bytes(), true, false)]);
        let doc = parse(&zip, None).unwrap();
        assert_eq!(doc.sheets.len(), 2);
        assert_eq!(doc.sheets[0].title, "轻瞄");
        assert_eq!(doc.sheets[0].root.title, "根");
        let kids = &doc.sheets[0].root.children;
        assert_eq!(kids.len(), 2);
        assert_eq!(kids[0].title, "分支 A");
        assert_eq!(kids[0].children[0].title, "叶子 1");
        assert_eq!(kids[1].title, "分支 B");
        assert_eq!(kids[1].note.as_deref(), Some("备注 B"));
        // 无 title 的 sheet 用「画布 N」
        assert_eq!(doc.sheets[1].title, "画布 2");
        assert_eq!(doc.sheets[1].root.title, "第二画布");
    }

    #[test]
    fn parses_legacy_content_xml_with_notes() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<xmap-content xmlns="urn:xmind:xmap:xmlns:content:2.0">
  <sheet id="sid"><topic id="t0"><title>CSS</title>
    <children><topics type="attached">
      <topic id="t1"><title>选择器 &amp; 属性</title>
        <notes><plain>纯文本备注</plain></notes>
        <children><topics type="attached">
          <topic id="t2"><title>类选择器</title></topic>
        </topics></children>
      </topic>
      <topic id="t3"><title>备注是 HTML</title>
        <notes><html><xhtml:html xmlns:xhtml="http://www.w3.org/1999/xhtml"><xhtml:body><xhtml:p>第一段 &lt;b&gt;</xhtml:p></xhtml:body></xhtml:html></html></notes>
      </topic>
    </topics>
    <topics type="detached"><topic id="d1"><title>不渲染</title></topic></topics>
    </children>
  </topic><title>画布 1</title></sheet>
</xmap-content>"#;
        let zip = make_zip(&[("/content.xml", xml.as_bytes(), false, false)]);
        let doc = parse(&zip, None).unwrap();
        assert_eq!(doc.sheets.len(), 1);
        assert_eq!(doc.sheets[0].title, "画布 1");
        let root = &doc.sheets[0].root;
        assert_eq!(root.title, "CSS");
        assert_eq!(root.children.len(), 2, "detached 主题不渲染");
        assert_eq!(root.children[0].title, "选择器 & 属性");
        assert_eq!(root.children[0].note.as_deref(), Some("纯文本备注"));
        assert_eq!(root.children[0].children[0].title, "类选择器");
        assert_eq!(root.children[1].note.as_deref(), Some("第一段 <b>"));
    }

    #[test]
    fn empty_title_falls_back_to_placeholder() {
        let zip = make_zip(&[("content.json", br#"[{"rootTopic":{"text":"  "}}]"#, false, false)]);
        let doc = parse(&zip, None).unwrap();
        assert_eq!(doc.sheets[0].root.title, UNTITLED);
    }

    #[test]
    fn rejects_non_zip_and_missing_content() {
        assert_eq!(parse(b"not a zip at all", None).unwrap_err().kind, "mind_not_zip");
        let zip = make_zip(&[("other.txt", b"hi", false, false)]);
        assert_eq!(parse(&zip, None).unwrap_err().kind, "mind_no_content");
        let empty = make_zip(&[("content.json", b"", false, false)]);
        assert_eq!(parse(&empty, None).unwrap_err().kind, "mind_corrupt");
    }

    #[test]
    fn detects_encrypted() {
        let enc_flag = make_zip(&[("content.json", JSON_SAMPLE.as_bytes(), false, true)]);
        assert_eq!(parse(&enc_flag, None).unwrap_err().kind, "mind_encrypted");
        // 内容不是 JSON / XML 开头：按加密处理，不硬解成乱码
        let cipher = make_zip(&[("content.json", &[0x12, 0x34, 0x56, 0x78], false, false)]);
        assert_eq!(parse(&cipher, None).unwrap_err().kind, "mind_encrypted");
        let enc_entry = make_zip(&[("encryption.xml", b"x", false, false)]);
        assert_eq!(parse(&enc_entry, None).unwrap_err().kind, "mind_encrypted");
    }

    #[test]
    fn enforces_limits() {
        // 节点数：20,001 个 → mind_too_large
        let many = (0..=MAX_MIND_NODES)
            .map(|_| r#"{"text":"n"}"#)
            .collect::<Vec<_>>()
            .join(",");
        let json = format!(
            r#"[{{"rootTopic":{{"text":"r","children":{{"attached":[{many}]}}}}}}]"#
        );
        let zip = make_zip(&[("content.json", json.as_bytes(), true, false)]);
        assert_eq!(parse(&zip, None).unwrap_err().kind, "mind_too_large");

        // 层级：嵌套 MAX_MIND_DEPTH + 2 层 → mind_too_large
        let mut deep = String::from(r#"{"text":"leaf"}"#);
        for _ in 0..(MAX_MIND_DEPTH + 1) {
            deep = format!(r#"{{"text":"d","children":{{"attached":[{deep}]}}}}"#);
        }
        let deep_json = format!(r#"[{{"rootTopic":{deep}}}]"#);
        let zip = make_zip(&[("content.json", deep_json.as_bytes(), false, false)]);
        assert_eq!(parse(&zip, None).unwrap_err().kind, "mind_too_large");

        // 标题超长
        let long = "字".repeat(MAX_TITLE_CHARS + 1);
        let json = format!(r#"[{{"rootTopic":{{"text":"{long}"}}}}]"#);
        let zip = make_zip(&[("content.json", json.as_bytes(), false, false)]);
        assert_eq!(parse(&zip, None).unwrap_err().kind, "mind_too_large");

        // 条目声明大小超过 10MB
        let huge = vec![b' '; MAX_MIND_ENTRY + 1];
        let zip = make_zip(&[("content.json", &huge, false, false)]);
        assert_eq!(parse(&zip, None).unwrap_err().kind, "mind_too_large");
    }

    #[test]
    fn truncates_overlong_note_instead_of_failing() {
        let note = "字".repeat(MAX_NOTE_CHARS + 50);
        let json = format!(
            r#"[{{"rootTopic":{{"text":"r","notes":{{"plain":{{"content":"{note}"}}}}}}}}]"#
        );
        let zip = make_zip(&[("content.json", json.as_bytes(), false, false)]);
        let doc = parse(&zip, None).unwrap();
        let n = doc.sheets[0].root.note.as_deref().unwrap();
        assert_eq!(n.chars().count(), MAX_NOTE_CHARS + 1);
        assert!(n.ends_with('…'));
    }

    #[test]
    fn deflate_bomb_is_stopped_by_limit_not_declared_size() {
        // 解压后 10MB+1、但中央目录把声明大小改成 10 字节的「说谎条目」：
        // 解析器不信声明值，解压时用 take(limit + 1) 限流，结果仍是 mind_too_large。
        let big = vec![b'a'; MAX_MIND_ENTRY + 1];
        let mut zip = make_zip(&[("content.json", &big, true, false)]);
        let eocd = zip.len() - 22;
        let cd_off = le32(&zip, eocd + 16).unwrap() as usize;
        assert_eq!(le32(&zip, cd_off), Some(0x0201_4b50));
        zip[cd_off + 24..cd_off + 28].copy_from_slice(&10u32.to_le_bytes());
        assert_eq!(parse(&zip, None).unwrap_err().kind, "mind_too_large");
    }

    #[test]
    fn rejects_absurd_json_nesting_before_parsing() {
        // 200 层节点 ≈ 800 层 JSON 括号，超过预扫上限 → mind_too_large（不交给 serde_json 爆栈）
        let mut deep = String::from(r#"{"text":"leaf"}"#);
        for _ in 0..200 {
            deep = format!(r#"{{"text":"d","children":{{"attached":[{deep}]}}}}"#);
        }
        let json = format!(r#"[{{"rootTopic":{deep}}}]"#);
        let zip = make_zip(&[("content.json", json.as_bytes(), true, false)]);
        assert_eq!(parse(&zip, None).unwrap_err().kind, "mind_too_large");
    }

    #[test]
    fn json_extracts_notes_from_html_and_skips_other_classes() {
        let json = r#"[
          { "class": "theme", "title": "主题" },
          { "class": "sheet", "title": "A", "rootTopic": {
            "title": "根", "notes": { "html": { "content": "<p>hello &amp; world</p>" } } } }
        ]"#;
        let zip = make_zip(&[("content.json", json.as_bytes(), false, false)]);
        let doc = parse(&zip, None).unwrap();
        assert_eq!(doc.sheets.len(), 1);
        assert_eq!(doc.sheets[0].root.note.as_deref(), Some("hello & world"));
    }

    /* ── .mm（FreeMind / Freeplane） ── */

    #[test]
    fn parses_mm_with_notes_richcontent_and_entities() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<map version="1.0.1">
  <node TEXT="JS 基础" ID="ID_root">
    <node TEXT="Undefined&amp;nbsp;只有一个值">
      <node TEXT="a &amp;lt;b&amp;gt; c&amp;nbsp;&amp;nbsp;d"/>
      <node TEXT="比较 a &lt; b &gt; c"/>
    </node>
    <node TEXT="">
      <richcontent TYPE="NODE"><html><body><p>富文本 <b>节点</b></p></body></html></richcontent>
    </node>
    <node TEXT="带备注">
      <richcontent TYPE="NOTE"><html><body><p>第一段 <b>重点</b></p><p>第二段</p></body></html></richcontent>
    </node>
    <node TEXT="  "/>
    <icon BUILTIN="idea"/>
  </node>
</map>"#;
        let doc = parse(xml.as_bytes(), Some("JS基础")).unwrap();
        assert_eq!(doc.sheets.len(), 1);
        assert_eq!(doc.sheets[0].id, "sheet-1");
        assert_eq!(doc.sheets[0].title, "JS基础", "单画布标题取文件名");
        let root = &doc.sheets[0].root;
        assert_eq!(root.title, "JS 基础");
        let kids = &root.children;
        assert_eq!(kids.len(), 4, "icon 等非 node 子元素不进树");
        assert_eq!(kids[0].title, "Undefined 只有一个值");
        assert_eq!(kids[0].children[0].title, "a c d", "两层转义的标签剥成空格、连续空白压成一个");
        assert_eq!(kids[0].children[1].title, "比较 a < b > c", "裸比较符号不被当标签剥掉");
        assert_eq!(kids[1].title, "富文本 节点", "TEXT 为空时退回 richcontent NODE");
        assert_eq!(kids[2].note.as_deref(), Some("第一段 重点第二段"));
        assert_eq!(kids[3].title, UNTITLED);
    }

    #[test]
    fn mm_title_falls_back_when_name_missing_and_rejects_bad_xml() {
        let xml = r#"<map version="1.0.1"><node TEXT="r"/></map>"#;
        assert_eq!(parse(xml.as_bytes(), None).unwrap().sheets[0].title, "画布 1");
        assert_eq!(parse(xml.as_bytes(), Some("  ")).unwrap().sheets[0].title, "画布 1");

        // 不是 <map> 的 XML、缺根节点、坏 XML、二进制：各自报错，不误报「已加密」
        assert_eq!(parse(b"<html><body>x</body></html>", None).unwrap_err().kind, "mind_corrupt");
        assert_eq!(parse(b"<map version=\"1.0\"></map>", None).unwrap_err().kind, "mind_corrupt");
        assert_eq!(parse(b"<map><node TEXT=\"x\"></map>", None).unwrap_err().kind, "mind_corrupt");
        assert_eq!(parse(&[0x12, 0x34, 0x56], None).unwrap_err().kind, "mind_not_zip");
    }

    #[test]
    fn mm_enforces_limits() {
        // 节点数 20,001 → mind_too_large
        let mut many = String::from(r#"<map version="1.0.1"><node TEXT="r">"#);
        for _ in 0..MAX_MIND_NODES {
            many.push_str(r#"<node TEXT="n"/>"#);
        }
        many.push_str("</node></map>");
        assert_eq!(parse(many.as_bytes(), None).unwrap_err().kind, "mind_too_large");

        // 层级：根第 0 层，嵌套 MAX_MIND_DEPTH + 2 个 node → mind_too_large
        let mut deep = String::new();
        for _ in 0..(MAX_MIND_DEPTH + 2) {
            deep.push_str(r#"<node TEXT="d">"#);
        }
        for _ in 0..(MAX_MIND_DEPTH + 2) {
            deep.push_str("</node>");
        }
        let xml = format!(r#"<map version="1.0.1">{deep}</map>"#);
        assert_eq!(parse(xml.as_bytes(), None).unwrap_err().kind, "mind_too_large");

        // 标题超长 → mind_too_large
        let long = "字".repeat(MAX_TITLE_CHARS + 1);
        let xml = format!(r#"<map version="1.0.1"><node TEXT="{long}"/></map>"#);
        assert_eq!(parse(xml.as_bytes(), None).unwrap_err().kind, "mind_too_large");
    }
}
