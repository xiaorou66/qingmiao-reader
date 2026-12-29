// main.rs 的单元测试。拆出来只为让 main.rs 只剩实现（批 5a）。
// 用 use super::* 拿 crate 根的全部私有项——测试与实现同在一个 crate，
// 所以不需要把任何实现项改成 pub。
use super::*;

fn tmp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("qingmiaoreader-test-{}-{}", std::process::id(), tag));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn base64_matches_rfc4648_vectors() {
    assert_eq!(base64(b""), "");
    assert_eq!(base64(b"M"), "TQ==");
    assert_eq!(base64(b"Ma"), "TWE=");
    assert_eq!(base64(b"Man"), "TWFu");
    assert_eq!(base64(b"foobar"), "Zm9vYmFy");
}

#[test]
fn strip_bom_only_removes_utf8_bom() {
    assert_eq!(strip_bom(&[0xEF, 0xBB, 0xBF, b'a']), b"a");
    assert_eq!(strip_bom(b"abc"), b"abc");
    // 只有前两个字节相同不应被误删
    assert_eq!(strip_bom(&[0xEF, 0xBB, b'a']), &[0xEF, 0xBB, b'a']);
}

#[test]
fn is_md_is_case_insensitive() {
    assert!(is_md(Path::new("a.md")));
    assert!(is_md(Path::new("a.MD")));
    assert!(is_md(Path::new("a.markdown")));
    assert!(!is_md(Path::new("a.txt")));
    assert!(!is_md(Path::new("a")));
}

#[test]
fn mime_of_covers_common_types() {
    assert_eq!(mime_of(Path::new("x.PNG")), Some("image/png"));
    assert_eq!(mime_of(Path::new("x.jpeg")), Some("image/jpeg"));
    assert_eq!(mime_of(Path::new("x.svg")), Some("image/svg+xml"));
    assert_eq!(mime_of(Path::new("x.txt")), None);
}

#[test]
fn range_header_parses_video_style_requests() {
    // 浏览器对 <video> 发的第一种就是 `bytes=0-`：不能把整份当「没带 Range」退回 200
    assert_eq!(parse_range("bytes=0-", 100), Some((0, 99)));
    assert_eq!(parse_range("bytes=10-19", 100), Some((10, 19)));
    // 尾段请求（`bytes=-N`）：从末尾倒数第 N 字节开始
    assert_eq!(parse_range("bytes=-10", 100), Some((90, 99)));
    // 尾部越界要夹到 len-1，不能算出一个超出文件的 end
    assert_eq!(parse_range("bytes=90-999", 100), Some((90, 99)));
    // 起点越界 / 逆序 / 空文件 / 非 bytes 单位：一律当作「忽略 Range」，按整份返回
    assert_eq!(parse_range("bytes=100-", 100), None);
    assert_eq!(parse_range("bytes=20-10", 100), None);
    assert_eq!(parse_range("bytes=0-", 0), None);
    assert_eq!(parse_range("items=0-1", 100), None);
}

#[test]
fn media_body_serves_partial_content_with_range_headers() {
    let root = tmp_dir("media-body");
    let f = root.join("v.mp4");
    fs::write(&f, vec![7u8; 100]).unwrap();

    let full = media_body(&f, "video/mp4", None, "no-store");
    assert_eq!(full.status().as_u16(), 200);
    assert_eq!(full.body().len(), 100);
    assert_eq!(full.headers().get("Accept-Ranges").unwrap().to_str().unwrap(), "bytes");
    assert_eq!(full.headers().get("Cache-Control").unwrap().to_str().unwrap(), "no-store");
    assert!(full.headers().get("Content-Range").is_none());

    let part = media_body(&f, "video/mp4", Some("bytes=10-19"), "no-store");
    assert_eq!(part.status().as_u16(), 206);
    assert_eq!(part.body().len(), 10);
    assert_eq!(part.headers().get("Content-Range").unwrap().to_str().unwrap(), "bytes 10-19/100");
    assert_eq!(part.headers().get("Content-Type").unwrap().to_str().unwrap(), "video/mp4");

    // 文件不存在：404 而不是 panic
    assert_eq!(
        media_body(&root.join("none.mp4"), "video/mp4", None, "no-store").status().as_u16(),
        404
    );
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn media_registry_evicts_oldest_and_ids_are_opaque() {
    let mut reg = MediaRegistry::default();
    // 图片 id 按 (路径, mtime) 分配：同路径同 mtime → 同 id（缓存命中），mtime 变了 → 新 id（不吃旧图）
    let img = PathBuf::from("C:/m/a.png");
    let id1 = reg.insert(img.clone(), "image/png", 1);
    assert_eq!(reg.insert(img.clone(), "image/png", 1), id1, "同路径同 mtime 必须复用 id");
    assert_ne!(reg.insert(img.clone(), "image/png", 2), id1, "图片改过后必须换新 id");
    for i in 1..=2200u64 {
        reg.insert(PathBuf::from(format!("C:/m/{i}.mp4")), "video/mp4", 0);
    }
    // 有上限：否则「打开过的所有视频」会一直挂在内存里
    assert_eq!(reg.map.len(), 2048);
    assert_eq!(reg.by_path.len(), 2048, "反向索引必须与正向表同步淘汰");
    assert!(!reg.map.contains_key(&1), "最老的登记应被淘汰");
    assert!(reg.map.contains_key(&2200), "最新的登记必须还在");
    // URL 只带不透明 id，不含文件路径——否则等于把任意读取能力暴露给页面
    let u = media_url(2200);
    assert!(!u.contains("m/2200.mp4"), "URL 里不能出现文件路径：{u}");
    assert!(u.ends_with("/2200"), "URL 末段应是 id：{u}");
}

#[test]
fn plain_path_strips_verbatim_prefix() {
    // 返回给前端的路径不能带 \\?\，否则前端按 dir/file 拼出正斜杠后读盘报 123
    #[cfg(windows)]
    {
        assert_eq!(
            plain_path(Path::new(r"\\?\C:\Program Files\QingmiaoReader\resources\help")),
            r"C:\Program Files\QingmiaoReader\resources\help"
        );
        assert_eq!(
            plain_path(Path::new(r"\\?\UNC\server\share\help")),
            r"\\server\share\help"
        );
    }
    assert_eq!(plain_path(Path::new("C:/notes/help")), "C:/notes/help");
}

#[test]
fn io_path_normalizes_slashes_in_verbatim_path() {
    // 已带前缀的路径混入正斜杠时必须改回反斜杠，否则 Windows 报 os error 123
    #[cfg(windows)]
    {
        let p = io_path(Path::new(r"\\?\C:\Program Files\QingmiaoReader\resources\help/about.md"));
        assert_eq!(
            p.to_string_lossy(),
            r"\\?\C:\Program Files\QingmiaoReader\resources\help\about.md"
        );
    }
}

#[test]
fn io_path_only_prefixes_long_windows_paths() {        let short = Path::new("C:/notes/a.md");
    assert_eq!(io_path(short), short);
    #[cfg(windows)]
    {
        let long = format!("C:/{}/a.md", "d".repeat(300));
        let p = io_path(Path::new(&long));
        assert!(p.to_string_lossy().starts_with(r"\\?\"), "长路径应加前缀：{}", p.display());
        // 已带前缀的不重复加
        assert_eq!(io_path(&p), p);
    }
}

#[test]
fn scan_dir_lists_all_files_recursively_and_skips() {
    let root = tmp_dir("scan");
    fs::write(root.join("顶层.md"), "# a").unwrap();
    fs::write(root.join("笔记.MD"), "# b").unwrap();
    fs::write(root.join("readme.txt"), "x").unwrap();
    fs::write(root.join("script.py"), "print(1)").unwrap();
    fs::create_dir_all(root.join("子目录")).unwrap();
    fs::write(root.join("子目录").join("深层.md"), "# c").unwrap();
    fs::create_dir_all(root.join("node_modules").join("pkg")).unwrap();
    fs::write(root.join("node_modules").join("pkg").join("README.md"), "x").unwrap();

    let resp = scan_blocking(ScanReq {
        root: root.to_string_lossy().into_owned(),
        skip: vec!["node_modules".into()],
        gen: 0,
    })
    .unwrap();

    let rels: HashSet<&str> = resp.entries.iter().map(|e| e.rel.as_str()).collect();
    // 扫描不再按扩展名过滤：打不开的文件也要进树（前端负责灰显），
    // 否则用户看不到「这个 skill 里还有哪些东西」。
    assert_eq!(rels.len(), 5);
    assert!(rels.contains("顶层.md"));
    assert!(rels.contains("笔记.MD"));
    assert!(rels.contains("子目录/深层.md"));
    assert!(rels.contains("readme.txt"), "非 md 文件必须出现在扫描结果里");
    assert!(rels.contains("script.py"), "代码文件必须出现在扫描结果里");
    assert!(!rels.iter().any(|r| r.contains("node_modules")));
    assert!(!resp.truncated);
    assert_eq!(resp.skipped_dirs, 1);
    // 绝对路径不应当带 \\?\ 前缀
    assert!(resp.entries.iter().all(|e| !e.path.starts_with("\\\\?\\")));

    let _ = fs::remove_dir_all(&root);
}

/// 代际检查的计数必须跨目录累计。修复前 n 是每个目录各自的局部变量，
/// 「一堆小目录」组成的树里没有哪个目录凑得够 512 项，检查点永不触发。
#[test]
fn scan_aborts_on_stale_gen_across_small_dirs() {
    let root = tmp_dir("gen");
    // 30 个子目录 × 20 份文档 = 630 个目录项：单个目录都远不到 512 项。
    for d in 0..30 {
        let dir = root.join(format!("d{d}"));
        fs::create_dir_all(&dir).unwrap();
        for f in 0..20 {
            fs::write(dir.join(format!("f{f}.md")), "# x").unwrap();
        }
    }

    // 不写 SCAN_GEN（它仍是默认的 0），只把 gen 传成一个绝不可能相等的值：
    // 这样测试不必动全局静态，也就不会和并行跑的其他测试互相干扰。
    let resp = scan_blocking(ScanReq {
        root: root.to_string_lossy().into_owned(),
        skip: vec![],
        gen: u64::MAX,
    })
    .unwrap();

    // 修复前：扫完整棵树，truncated=false、entries.len()==600。
    assert!(resp.truncated, "过期代际应在检查点提前退出");
    assert!(resp.cancelled, "过期代际应被标记为 cancelled");
    assert!(resp.entries.len() < 600, "不应扫完整棵树，实际 {} 份", resp.entries.len());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn read_text_strips_bom_and_falls_back_to_gbk() {
    let root = tmp_dir("text");
    let bom = root.join("bom.md");
    fs::write(&bom, [0xEF, 0xBB, 0xBF, b'#', b' ', b'o', b'k']).unwrap();
    let payload = read_text_blocking(PathReq { path: bom.to_string_lossy().into_owned() }).unwrap();
    assert_eq!(payload.text, "# ok");
    assert_eq!(payload.encoding, "utf-8");

    // GBK 的 "中文"：UTF-8 校验必然失败，应落到 GBK 兜底
    let gbk = root.join("gbk.md");
    fs::write(&gbk, [0xD6, 0xD0, 0xCE, 0xC4]).unwrap();
    let payload = read_text_blocking(PathReq { path: gbk.to_string_lossy().into_owned() }).unwrap();
    assert_eq!(payload.text, "中文");
    assert_eq!(payload.encoding, "gbk");

    let missing = read_text_blocking(PathReq { path: root.join("没有.md").to_string_lossy().into_owned() }).unwrap_err();
    assert_eq!(missing.kind, "not_found");

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn decode_text_prefers_utf8_then_gbk_then_errors() {
    let (t, enc) = decode_text(&[0xEF, 0xBB, 0xBF, b'#', b' ', b'o', b'k']).unwrap();
    assert_eq!(t, "# ok");
    assert_eq!(enc, "utf-8");

    let (t, enc) = decode_text(&[0xD6, 0xD0, 0xCE, 0xC4]).unwrap();
    assert_eq!(t, "中文");
    assert_eq!(enc, "gbk");

    // 0xFF 不是合法的 GBK 首字节 → 两者都失败
    let e = decode_text(&[0xFF, 0xFF, 0xFF]).unwrap_err();
    assert_eq!(e.kind, "not_text");
}

/// UTF-16 必须能读。Windows 上很常见：PowerShell 5.1 的 Out-File / `>` 重定向、
/// 记事本另存为「Unicode」都是 UTF-16LE。
#[test]
fn decode_text_reads_utf16_with_bom() {
    // "hi" 的 UTF-16LE = 68 00 69 00
    let (t, enc) = decode_text(&[0xFF, 0xFE, 0x68, 0x00, 0x69, 0x00]).unwrap();
    assert_eq!(t, "hi");
    assert_eq!(enc, "utf-16le");

    // 大端：00 68 00 69
    let (t, enc) = decode_text(&[0xFE, 0xFF, 0x00, 0x68, 0x00, 0x69]).unwrap();
    assert_eq!(t, "hi");
    assert_eq!(enc, "utf-16be");

    // 带 BOM 的中文也要对
    let mut le = vec![0xFF, 0xFE];
    for u in "中文".encode_utf16() {
        le.extend_from_slice(&u.to_le_bytes());
    }
    let (t, enc) = decode_text(&le).unwrap();
    assert_eq!(t, "中文");
    assert_eq!(enc, "utf-16le");

    // BOM 说是 UTF-16 但内容是坏的：明确报「已损坏」，不要当成 UTF-8 / GBK 硬解
    let e = decode_text(&[0xFF, 0xFE, 0x00]).unwrap_err();
    assert_eq!(e.kind, "not_text");
}

/// 无 BOM 的 UTF-16：纯 ASCII 内容是**合法的 UTF-8 字节序列**，所以旧实现会
/// 「解码成功」并给出一屏夹着 NUL 的乱码，且没有任何提示——这是最糟的一种失败。
#[test]
fn decode_text_sniffs_utf16_without_bom() {
    let mut le = Vec::new();
    for u in "const x = 1;\n".encode_utf16() {
        le.extend_from_slice(&u.to_le_bytes());
    }
    let (t, enc) = decode_text(&le).unwrap();
    assert_eq!(t, "const x = 1;\n");
    assert_eq!(enc, "utf-16le");
    assert!(!t.contains('\0'), "解出来不能夹着 NUL");

    let mut be = Vec::new();
    for u in "abc".encode_utf16() {
        be.extend_from_slice(&u.to_be_bytes());
    }
    let (t, enc) = decode_text(&be).unwrap();
    assert_eq!(t, "abc");
    assert_eq!(enc, "utf-16be");
}

/// 探测绝不能误判：正常文件不能被 UTF-16 探测改坏。这是本条改动最大的风险。
#[test]
fn utf16_sniff_never_misfires_on_normal_files() {
    // 普通 ASCII / UTF-8 / GBK 都不含 NUL，探测必须全部放过
    assert!(sniff_utf16(b"hello world").is_none());
    assert!(sniff_utf16("中文内容，没有 NUL".as_bytes()).is_none());
    assert!(sniff_utf16(&[0xD6, 0xD0, 0xCE, 0xC4]).is_none());
    // 单字节长度（奇数）不是完整码元，直接放弃
    assert!(sniff_utf16(b"abc").is_none());
    assert!(sniff_utf16(b"").is_none());
    // 两侧零字节一样多（对称）不是 UTF-16 的形态：真 UTF-16 只有高位那一侧为 0
    assert!(sniff_utf16(&[0x00, 0x00, 0x00, 0x00]).is_none());

    // 关键回归：这些必须仍然按原样解出来，编码名不变
    let (t, enc) = decode_text(b"plain ascii").unwrap();
    assert_eq!((t.as_str(), enc), ("plain ascii", "utf-8"));
    let (t, enc) = decode_text("带 BOM 之外的中文".as_bytes()).unwrap();
    assert_eq!((t.as_str(), enc), ("带 BOM 之外的中文", "utf-8"));
    let (t, enc) = decode_text(&[0xD6, 0xD0, 0xCE, 0xC4]).unwrap();
    assert_eq!((t.as_str(), enc), ("中文", "gbk"));
}

#[test]
fn win_state_round_trips_and_tolerates_missing_fields() {
    let st = WinState { width: 1180, height: 760, x: 40, y: 60, maximized: false };
    let back: WinState = serde_json::from_str(&serde_json::to_string(&st).unwrap()).unwrap();
    assert_eq!((back.width, back.height, back.x, back.y), (1180, 760, 40, 60));
    assert!(!back.maximized);

    // 旧文件或半截文件缺字段时能读成默认值，不 panic
    let partial: WinState = serde_json::from_str("{}").unwrap();
    assert_eq!(partial.width, 0);
    assert!(!partial.maximized);
}

#[test]
fn maximized_snapshot_skips_write_when_no_previous_state() {
    // 用户删掉 window.json 后最大化关闭：不能造一份全 0 + maximized=true 写回，
    // 否则下次启动直接最大化，而不是回到配置默认尺寸。
    assert!(maximized_snapshot(None).is_none());

    // 有历史记录时只翻标记，尺寸与位置原样保留（取消最大化还能回到原尺寸）
    let st = maximized_snapshot(Some(WinState {
        width: 1200,
        height: 800,
        x: 40,
        y: 60,
        maximized: false,
    }))
    .unwrap();
    assert_eq!((st.width, st.height, st.x, st.y, st.maximized), (1200, 800, 40, 60, true));
}

#[test]
fn read_image_returns_data_url_and_rejects_unknown_type() {
    let root = tmp_dir("img");
    let png = root.join("图 片.png"); // 中文 + 空格
    fs::write(&png, [0x89, b'P', b'N', b'G']).unwrap();
    let url = read_image_blocking(PathReq { path: png.to_string_lossy().into_owned() }).unwrap();
    assert!(url.starts_with("data:image/png;base64,"));

    let txt = root.join("x.txt");
    fs::write(&txt, b"x").unwrap();
    let e = read_image_blocking(PathReq { path: txt.to_string_lossy().into_owned() }).unwrap_err();
    assert_eq!(e.kind, "unsupported_image");

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn read_media_returns_data_url_and_rejects_unknown_type() {
    let root = tmp_dir("media");
    let mp4 = root.join("影 片.mp4"); // 中文 + 空格
    fs::write(&mp4, [0x00, 0x00, 0x00, 0x18, b'f', b't', b'y', b'p']).unwrap();
    let url = read_media_blocking(PathReq { path: mp4.to_string_lossy().into_owned() }).unwrap();
    assert!(url.starts_with("data:video/mp4;base64,"));

    let mp3 = root.join("声.mp3");
    fs::write(&mp3, b"ID3").unwrap();
    let url = read_media_blocking(PathReq { path: mp3.to_string_lossy().into_owned() }).unwrap();
    assert!(url.starts_with("data:audio/mpeg;base64,"));

    let txt = root.join("x.txt");
    fs::write(&txt, b"x").unwrap();
    let e = read_media_blocking(PathReq { path: txt.to_string_lossy().into_owned() }).unwrap_err();
    assert_eq!(e.kind, "unsupported_media");

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn write_state_rejects_non_object_and_unknown_fields() {
    // 拒绝非对象
    let e = serde_json::from_value::<WriteStateReq>(serde_json::json!({ "state": 1 })).unwrap();
    assert!(!e.state.is_object());
    // 拒绝多余字段（例如试图塞进一个 path）
    let bad = serde_json::from_value::<WriteStateReq>(serde_json::json!({
        "state": {},
        "path": "C:/Windows/System32/x.json"
    }));
    assert!(bad.is_err());
}

#[test]
fn watch_key_normalizes_verbatim_prefix_and_case() {
    let plain = Path::new(r"C:\Docs\A.md");
    let verbatim = Path::new(r"\\?\C:\Docs\A.md");
    assert_eq!(watch_key(plain), watch_key(verbatim));
    if cfg!(windows) {
        assert_eq!(watch_key(Path::new(r"C:\Docs\A.md")), watch_key(Path::new(r"c:\docs\a.MD")));
    }
}

fn st(x: i32, y: i32, w: u32, h: u32) -> WinState {
    WinState { width: w, height: h, x, y, maximized: false }
}
fn mon(x: i32, y: i32, w: u32, h: u32) -> MonitorInfo {
    // 测试默认无任务栏：work_area 与整块屏幕一致，专测 clamp 时再单独构造
    MonitorInfo { x, y, w, h, work_w: w, work_h: h }
}

#[test]
fn position_visible_requires_grabbable_titlebar() {
    let single = [mon(0, 0, 1920, 1080)];
    assert!(position_visible(&st(100, 100, 1200, 800), &single), "窗口在主屏内");
    assert!(position_visible(&st(1800, 100, 1200, 800), &single), "右边缘露出 120px 标题栏，抓得住");
    assert!(!position_visible(&st(2000, 100, 1200, 800), &single), "窗口完全在主屏右外");
    assert!(!position_visible(&st(100, 1200, 1200, 800), &single), "窗口完全在主屏下方");
    assert!(!position_visible(&st(-1300, 0, 1200, 800), &single), "负坐标外接屏被拔掉");

    // 本轮新增判据的核心：只露一条边不算可见
    assert!(!position_visible(&st(1870, 100, 1200, 800), &single), "右边缘只剩 50px，不足 80px 抓取宽度");
    assert!(!position_visible(&st(100, -600, 1200, 800), &single), "窗口顶部跑到屏幕上沿之外，标题栏抓不到");
    assert!(position_visible(&st(100, -20, 1200, 800), &single), "标题栏还有 20px 露在屏内，可抓");

    let dual = [mon(0, 0, 1920, 1080), mon(1920, 0, 1920, 1080)];
    assert!(position_visible(&st(2000, 100, 1200, 800), &dual), "窗口在外接屏上应可见");
    assert!(position_visible(&st(1800, 100, 1200, 800), &dual), "窗口跨两屏");
    assert!(position_visible(&st(2000, 100, 1200, 800), &[]), "拿不到显示器列表时不拦截");
}

#[test]
fn clamp_size_fits_current_work_area() {
    let desktop = [MonitorInfo { x: 0, y: 0, w: 3840, h: 2160, work_w: 3840, work_h: 2080 }];
    assert_eq!(clamp_size(3000, 1800, &desktop), (3000, 1800), "装得下就不动");

    let laptop = [MonitorInfo { x: 0, y: 0, w: 1920, h: 1080, work_w: 1920, work_h: 1040 }];
    assert_eq!(clamp_size(3000, 1800, &laptop), (1920, 1040), "超出可用区域则收敛，任务栏那 40px 也算进去");
    assert_eq!(clamp_size(1200, 800, &laptop), (1200, 800), "本来就小的窗口不受影响");

    assert_eq!(clamp_size(3000, 1800, &[]), (3000, 1800), "拿不到显示器列表时不收敛");

    // 收敛后重新判位置：4K 大窗口搬回 1080p 屏，位置还在原处
    let placed = st(100, 100, 1920, 1040);
    assert!(position_visible(&placed, &laptop), "收敛后落在屏内，可正常恢复位置");
}

#[test]
fn pick_open_path_accepts_only_existing_openable_or_dir() {
    let root = tmp_dir("argv");
    let md = root.join("笔记.md");
    fs::write(&md, "# a").unwrap();
    let txt = root.join("readme.txt");
    fs::write(&txt, "x").unwrap();
    let py = root.join("main.py");
    fs::write(&py, "print(1)").unwrap();
    let zip = root.join("pack.zip");
    fs::write(&zip, b"PK").unwrap();
    let png = root.join("logo.png");
    fs::write(&png, b"\x89PNG\r\n\x1a\n").unwrap();
    let svg = root.join("icon.svg");
    fs::write(&svg, "<svg xmlns=\"http://www.w3.org/2000/svg\"/>").unwrap();
    let sub = root.join("子目录");
    fs::create_dir_all(&sub).unwrap();
    let missing = root.join("不存在.md");

    let s = |p: &PathBuf| p.to_string_lossy().into_owned();
    // 期望值也要按函数的行为取正斜杠——它统一转换后再返回
    let norm = |p: &PathBuf| s(p).replace('\\', "/");
    let (md_n, sub_n, png_n, svg_n) = (norm(&md), norm(&sub), norm(&png), norm(&svg));
    let (txt_n, py_n) = (norm(&txt), norm(&py));

    // 认这几种：真实存在的 .md、真实存在的目录、真实存在的图片、真实存在的代码 / 纯文本
    assert_eq!(pick_open_path(vec![s(&md)]).as_deref(), Some(md_n.as_str()));
    assert_eq!(pick_open_path(vec![s(&sub)]).as_deref(), Some(sub_n.as_str()));
    assert_eq!(pick_open_path(vec![s(&png)]).as_deref(), Some(png_n.as_str()));
    assert_eq!(pick_open_path(vec![s(&svg)]).as_deref(), Some(svg_n.as_str()));
    assert_eq!(pick_open_path(vec![s(&txt)]).as_deref(), Some(txt_n.as_str()));
    assert_eq!(pick_open_path(vec![s(&py)]).as_deref(), Some(py_n.as_str()));

    // 反例：不存在的文件、**未列入**的类型（.zip 不在 CODE_EXTS 里）、开关参数、空列表
    assert_eq!(pick_open_path(vec![s(&missing)]), None);
    assert_eq!(pick_open_path(vec![s(&zip)]), None);
    assert_eq!(pick_open_path(vec!["--flag".to_string()]), None);
    assert_eq!(pick_open_path(Vec::<String>::new()), None);

    // 混合参数：跳过 exe 自身（真实存在但打不开）与开关，取第一个有效路径。
    // 中间项用 .zip（未列入的类型）——.txt 现在已可打开，不能再当「打不开」的样本。
    let exe = std::env::current_exe().unwrap();
    let mixed = vec![s(&exe), "--x".to_string(), s(&zip), s(&md)];
    assert_eq!(pick_open_path(mixed).as_deref(), Some(md_n.as_str()));

    // 反斜杠统一成正斜杠（前端其余入口都用正斜杠）
    assert_eq!(pick_open_path(vec![s(&md)]).as_deref(), Some(md_n.as_str()));
    assert!(!pick_open_path(vec![s(&md)]).unwrap().contains('\\'));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn classify_open_args_reports_unsupported_existing_file() {
    let root = tmp_dir("argv-reject");
    let md = root.join("笔记.md");
    fs::write(&md, "# a").unwrap();
    let zip = root.join("pack.zip");
    fs::write(&zip, b"PK").unwrap();
    let docx = root.join("report.docx");
    fs::write(&docx, b"PK").unwrap();
    let missing = root.join("不存在.zip");
    let sub = root.join("子目录");
    fs::create_dir_all(&sub).unwrap();

    let s = |p: &PathBuf| p.to_string_lossy().into_owned();
    let norm = |p: &PathBuf| s(p).replace('\\', "/");

    // 存在但类型不支持 → 进 reject（前端据此弹提示），accept 保持为空
    let c = classify_open_args(vec![s(&zip)]);
    assert_eq!(c.accept, None);
    assert_eq!(c.reject.as_deref(), Some(norm(&zip).as_str()));

    // 多个不支持的只取第一个
    let c = classify_open_args(vec![s(&zip), s(&docx)]);
    assert_eq!(c.reject.as_deref(), Some(norm(&zip).as_str()));

    // 不存在的路径、开关参数：既不接受也不提示（安装器临时参数不该弹提示）
    let c = classify_open_args(vec![s(&missing), "--flag".to_string()]);
    assert_eq!(c.accept, None);
    assert_eq!(c.reject, None);

    // 本进程 exe（argv[0]）必须被忽略，否则每次启动都会弹一次「不支持」
    let exe = std::env::current_exe().unwrap();
    let c = classify_open_args(vec![s(&exe)]);
    assert_eq!(c.accept, None);
    assert_eq!(c.reject, None, "argv[0] 是本进程 exe，不该被当成不支持的文件");

    // 可打开的与不支持的并存：各取第一个，互不覆盖
    let c = classify_open_args(vec![s(&exe), s(&zip), s(&md), s(&sub)]);
    assert_eq!(c.accept.as_deref(), Some(norm(&md).as_str()));
    assert_eq!(c.reject.as_deref(), Some(norm(&zip).as_str()));

    // 目录走 accept
    let c = classify_open_args(vec![s(&sub)]);
    assert_eq!(c.accept.as_deref(), Some(norm(&sub).as_str()));
    assert_eq!(c.reject, None);

    // 拒绝路径同样统一成正斜杠
    assert!(!classify_open_args(vec![s(&zip)]).reject.unwrap().contains('\\'));

    // PendingOpen 两个槽位各存一份，取走即清空
    let pending = PendingOpen::from_args(vec![s(&zip), s(&md)]);
    assert_eq!(pending.path.lock().unwrap().take().as_deref(), Some(norm(&md).as_str()));
    assert_eq!(pending.rejected.lock().unwrap().take().as_deref(), Some(norm(&zip).as_str()));
    assert!(pending.path.lock().unwrap().is_none());
    assert!(pending.rejected.lock().unwrap().is_none());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn is_content_event_ignores_access() {
    use notify::event::{AccessKind, CreateKind, ModifyKind, RemoveKind};
    assert!(is_content_event(&EventKind::Create(CreateKind::File)));
    assert!(is_content_event(&EventKind::Modify(ModifyKind::Any)));
    assert!(is_content_event(&EventKind::Remove(RemoveKind::File)));
    assert!(!is_content_event(&EventKind::Access(AccessKind::Read)));
    assert!(!is_content_event(&EventKind::Any));
}

#[test]
fn close_hides_only_when_tray_is_ready() {
    // 托盘没建起来时关窗必须真退出：否则窗口藏进不存在的图标，用户再也唤不回来。
    assert!(!should_hide_on_close(false));
    assert!(should_hide_on_close(true));
}

#[test]
fn tray_menu_centers_above_icon_rect() {
    // 有图标矩形时：菜单水平居中于图标、垂直在图标上边缘上方留 6px gap。
    // 光标故意给一个远离图标的坐标，验证定位不再受右键瞬间光标漂移影响。
    let (x, y) = tray_menu_position(
        Some((1000.0, 900.0, 24.0, 24.0)),
        (1500.0, 900.0),
        1.0,
        (0, 0, 1920, 1080),
    );
    assert_eq!(x, 1000.0 + 12.0 - MENU_W / 2.0);
    assert_eq!(y, 900.0 - MENU_H - 6.0);
}

#[test]
fn tray_menu_falls_back_to_cursor_when_rect_missing_or_empty() {
    // 矩形缺失或尺寸为 0 时退回旧的「右下对齐光标」行为。
    let area = (0, 0, 1920, 1080);
    assert_eq!(
        tray_menu_position(None, (1000.0, 900.0), 1.0, area),
        (1000.0 - MENU_W, 900.0 - MENU_H - 6.0)
    );
    assert_eq!(
        tray_menu_position(Some((1000.0, 900.0, 0.0, 0.0)), (1000.0, 900.0), 1.0, area),
        (1000.0 - MENU_W, 900.0 - MENU_H - 6.0)
    );
}

#[test]
fn tray_menu_flips_below_when_no_room_above() {
    // 任务栏在顶部：图标 y 很小，上方放不下，菜单翻到图标下方。
    let (_, y) = tray_menu_position(
        Some((500.0, 30.0, 24.0, 24.0)),
        (500.0, 30.0),
        1.0,
        (0, 0, 1920, 1080),
    );
    assert_eq!(y, 30.0 + 6.0); // 翻到下方
    assert!(y >= 0.0);
}

#[test]
fn tray_menu_clamps_inside_work_area_at_high_dpi() {
    // 高 DPI（scale=1.5）菜单宽 225px，图标贴近左边时居中会越出左边界，
    // 必须被 clamp 到 0。这条是真会触发 clamp 的场景，不是恒真断言。
    let (x, y) = tray_menu_position(
        Some((10.0, 500.0, 24.0, 24.0)),
        (10.0, 500.0),
        1.5,
        (0, 0, 1920, 1080),
    );
    let mw = MENU_W * 1.5;
    let mh = MENU_H * 1.5;
    assert_eq!(x, 0.0, "左边界未 clamp: {x}");
    assert!(y >= 0.0, "y 越出上边界: {y}");
    assert!(x + mw <= 1920.0, "x 越出右边界: {x}+{mw}");
    assert!(y + mh <= 1080.0, "y 越出下边界: {y}+{mh}");
}

#[test]
fn dev_gate_matches_build_profile() {
    // 「缓存目录」入口只在开发构建出现：is_dev 与 open_cache_dir 的 debug_assertions
    // 闸门必须同源，否则会出现前端显示了入口、点下去却被后端拒绝（或正式包冒出入口）。
    assert_eq!(is_dev(), cfg!(debug_assertions));
}

#[test]
fn xmind_and_mm_are_openable_args_and_other_mind_formats_are_not() {
    // 启动参数放行与 read_mindmap 准入共用 mindmap_mime_of 表，不能两处分叉
    assert_eq!(mindmap_mime_of(Path::new("a.xmind")), Some("application/x-xmind"));
    assert_eq!(mindmap_mime_of(Path::new("A.XMIND")), Some("application/x-xmind"));
    assert_eq!(mindmap_mime_of(Path::new("a.mm")), Some("application/x-freemind"));
    assert_eq!(mindmap_mime_of(Path::new("A.MM")), Some("application/x-freemind"));
    assert!(is_openable_arg(Path::new("a.xmind")));
    assert!(is_openable_arg(Path::new("JS基础.mm")));
    // 私有 / 未支持格式仍不放行（.mmap 是 MindManager，.opml 是后续候选）
    assert!(!is_openable_arg(Path::new("a.mmap")));
    assert!(!is_openable_arg(Path::new("a.opml")));
    assert_eq!(mindmap_mime_of(Path::new("a.mmap")), None);
    assert_eq!(mindmap_mime_of(Path::new("a.opml")), None);
}
