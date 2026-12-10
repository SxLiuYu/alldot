//! wecom-driver：微信零侵入驱动 CLI。
//!
//! 命令：
//!   status                          找窗+截图+布局，只读
//!   title                           读当前会话标题（裁标题栏+WinRT OCR），只读
//!   capture --out <png>             存整帧截图，只读
//!   send --to <群名> --text <消息> [--dry-run]   受控发送
//!
//! 发送的两道闸门（都不允许绕过）：
//!   1. 白名单：exe 同目录 wechat-allow.json 的 {"allow":[...]}，--to 必须在名单里
//!   2. 标题核对：打开会话后 OCR 标题栏，认不出或对不上就 escape 退出，不发送
//!
//! 驱动层（找窗/截图/点按/布局）vendor 自 rockpunkgod/answer-autopilot（MIT），
//! 标题核对用 Windows WinRT OCR，见 ATTRIBUTION.md。
mod ocr;
mod vendor;

use std::path::PathBuf;
use std::process::exit;
use std::thread::sleep;
use std::time::Duration;

use vendor::controls::{self, Rect};
use vendor::wechat::{self, Window};

fn wait_ms(ms: u64) {
    sleep(Duration::from_millis(ms));
}

fn die(err: &str) -> ! {
    println!("{}", json_obj(&[("ok", "false"), ("error", &json_str(err))]));
    exit(1);
}

// ── 极简 JSON 输出（避免引 serde） ─────────────────────────────────────────
fn json_str(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// 键值对列表拼 JSON 对象；值须自带引号（数字/布尔裸写）。
fn json_obj(pairs: &[(&str, &str)]) -> String {
    let body: Vec<String> = pairs
        .iter()
        .map(|(k, v)| format!("{}:{}", json_str(k), v))
        .collect();
    format!("{{{}}}", body.join(","))
}

fn rect_json(r: Rect) -> String {
    format!(
        "[{},{},{},{}]",
        r.left, r.top, r.right, r.bottom
    )
}

// ── 白名单 ────────────────────────────────────────────────────────────────
fn exe_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."))
}

fn allow_list() -> Vec<String> {
    let path = exe_dir().join("wechat-allow.json");
    let raw = std::fs::read_to_string(&path)
        .unwrap_or_else(|_| die(&format!("ALLOW_FILE_MISSING:{}", path.display())));
    // 形如 {"allow":["群A","群B"]}，手写解析够用
    let mut out = Vec::new();
    if let Some(i) = raw.find('[') {
        if let Some(j) = raw[i..].find(']') {
            for part in raw[i + 1..i + j].split(',') {
                let t = part.trim().trim_matches('"').trim();
                if !t.is_empty() {
                    out.push(t.to_string());
                }
            }
        }
    }
    if out.is_empty() {
        die("ALLOW_LIST_EMPTY");
    }
    out
}

// ── 标题核对 ──────────────────────────────────────────────────────────────
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = args.first().map(String::as_str).unwrap_or("");
    match cmd {
        "status" => cmd_status(),
        "title" => cmd_title(),
        "capture" => cmd_capture(&args[1..]),
        "click" => cmd_click(&args[1..]),
        "type" => cmd_type(&args[1..]),
        "key" => cmd_key(&args[1..]),
        "send" => cmd_send(&args[1..]),
        _ => die("USAGE: status|title|capture|click|type|key|send"),
    }
}

fn open_window() -> (isize, Window) {
    let hwnd = match wechat::find_main_window() {
        Ok(h) => h,
        Err(e) => die(e),
    };
    eprintln!("dbg hwnd={}", hwnd);
    (hwnd, wechat::Window::fixed(hwnd))
}

/// 多缩放结果里第一个匹配目标名的标题。
fn matched<'a>(list: &'a [String], to: &str) -> Option<&'a str> {
    list.iter()
        .find(|t| controls::title_matches(t, to))
        .map(|s| s.as_str())
}

/// 在给定区域里找含目标名的行（多缩放 OCR），按纵坐标升序返回可点击的帧坐标。
/// 列表行的小字号常把群名读残，controls::row_matches 带 ASCII 核心兜底，
/// 最终点谁由标题闸门兜底。
fn find_rows(
    pixels: &vendor::pixels::Pixels,
    region: Rect,
    to: &str,
    max: usize,
    tag: &str,
) -> Result<Vec<(f64, f64)>, String> {
    let (crop, w, h) = controls::crop(pixels, region);
    if w < 20 || h < 20 {
        return Err("REGION_EMPTY".into());
    }
    let small = image::RgbImage::from_raw(w as u32, h as u32, crop).ok_or("RGB")?;
    let mut out: Vec<(f64, f64)> = Vec::new();
    for scale in [2usize, 3] {
        let big = image::imageops::resize(
            &small,
            (w * scale) as u32,
            (h * scale) as u32,
            image::imageops::FilterType::Lanczos3,
        );
        let path = std::env::temp_dir().join(format!("wecom-driver-{tag}-{scale}.png"));
        big.save(&path).map_err(|e| e.to_string())?;
        let lines = ocr::ocr_lines_png(&path.to_string_lossy())?;
        for l in &lines {
            eprintln!("dbg {tag}[{scale}]: [{}]", l.text);
            if controls::row_matches(&l.text, to) {
                let x = region.left as f64 + (l.left + l.right) / 2.0 / scale as f64;
                let y = region.top as f64 + (l.top + l.bottom) / 2.0 / scale as f64;
                out.push((x, y));
            }
        }
        if !out.is_empty() {
            break; // 这一档已命中，不必再换缩放
        }
    }
    out.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
    out.dedup_by(|a, b| (a.1 - b.1).abs() < 8.0);
    out.truncate(max);
    if out.is_empty() {
        Err("ROW_NOT_FOUND".into())
    } else {
        Ok(out)
    }
}

/// 在搜索结果下拉里找含目标名的行，返回可点击的帧坐标。
/// 下拉区域=侧栏顶部搜索框以下的一段；多缩放 OCR，任一档命中即用。
fn pick_result_row(
    pixels: &vendor::pixels::Pixels,
    sidebar: Rect,
    to: &str,
) -> Result<(f64, f64), String> {
    let region = Rect {
        left: 2,
        top: 62,
        right: sidebar.right - 2,
        bottom: (62 + 360).min(sidebar.bottom),
    };
    find_rows(pixels, region, to, 1, "drop")
        .map(|mut v| v.remove(0))
        .map_err(|_| "RESULT_ROW_NOT_FOUND".to_string())
}

fn cmd_status() {
    let (hwnd, mut win) = open_window();
    let frame = match win.capture() {
        Ok(f) => f,
        Err(e) => die(e),
    };
    let l = match vendor::layout::detect(&frame.pixels) {
        Ok(l) => l,
        Err(e) => die(e),
    };
    println!(
        "{}",
        json_obj(&[
            ("ok", "true"),
            ("hwnd", &hwnd.to_string()),
            (
                "capture",
                &format!("[{},{}]", frame.pixels.width, frame.pixels.height)
            ),
            ("chat", &rect_json(l.chat)),
            ("header", &rect_json(l.header)),
            ("sidebar", &rect_json(l.sidebar)),
            ("composer", &rect_json(l.composer)),
        ])
    );
}

/// 裁标题栏→紧裁文字→多缩放 OCR（Windows OCR 对尺寸抽风，同一张图有的倍数认得出有的认不出）。
/// 返回各缩放档的识别结果；调用方任一档匹配即算过。
fn ocr_title(win: &mut Window) -> Result<Vec<String>, String> {
    let frame = win.capture().map_err(|e| e.to_string())?;
    let l = vendor::layout::detect(&frame.pixels).map_err(|e| e.to_string())?;
    let mut box_ = controls::title_box(&l);
    // 实测：太宽的裁幅会把右侧图标卷进来把识别打乱，限宽 480
    box_.right = box_.right.min(box_.left + 480);
    let (crop, w, h) = controls::crop(&frame.pixels, box_);
    if w == 0 || h == 0 {
        return Err("EMPTY_TITLE_BOX".into());
    }
    // 紧贴文字再裁一刀：宽而空的图会把 Windows OCR 的行检测打乱
    let (crop, w, h) = controls::trim_to_content(&crop, w, h, 12);
    let small = image::RgbImage::from_raw(w as u32, h as u32, crop).ok_or("RGB")?;
    let mut results = Vec::new();
    for scale in [2u32, 3, 4] {
        let big = image::imageops::resize(
            &small,
            (w * scale as usize) as u32,
            (h * scale as usize) as u32,
            image::imageops::FilterType::Lanczos3,
        );
        let path = std::env::temp_dir().join(format!("wecom-driver-title-{scale}.png"));
        big.save(&path).map_err(|e| e.to_string())?;
        match ocr::ocr_png(&path.to_string_lossy()) {
            Ok(t) if !t.trim().is_empty() => results.push(t),
            Ok(_) => {}
            Err(e) => return Err(e),
        }
    }
    if results.is_empty() {
        // 三档全空：把 3 倍图留在临时目录供排查
        return Err("OCR_EMPTY".into());
    }
    Ok(results)
}

fn cmd_title() {
    let (_, mut win) = open_window();
    match ocr_title(&mut win) {
        Ok(list) => {
            let arr: Vec<String> = list.iter().map(|t| json_str(t.trim())).collect();
            println!(
                "{}",
                json_obj(&[
                    ("ok", "true"),
                    ("titles", &format!("[{}]", arr.join(","))),
                ])
            );
        }
        Err(e) => die(&e),
    }
}

fn cmd_capture(rest: &[String]) {
    let out = rest
        .iter()
        .position(|a| a == "--out")
        .and_then(|i| rest.get(i + 1))
        .map(String::as_str)
        .unwrap_or("wecom-capture.png");
    let (_, mut win) = open_window();
    let frame = match win.capture() {
        Ok(f) => f,
        Err(e) => die(e),
    };
    let (w, h) = (frame.pixels.width, frame.pixels.height);
    let img = image::RgbImage::from_raw(w as u32, h as u32, frame.pixels.rgb.clone());
    match img {
        Some(i) => match i.save(out) {
            Ok(()) => println!(
                "{}",
                json_obj(&[
                    ("ok", "true"),
                    ("out", &json_str(out)),
                    ("size", &format!("[{},{}]", w, h))
                ])
            ),
            Err(e) => die(&e.to_string()),
        },
        None => die("RGB"),
    }
}

/// 调试用：按帧坐标点一下（不发送任何东西）。
fn cmd_click(rest: &[String]) {
    let num = |name: &str| -> Option<f64> {
        rest.iter()
            .position(|a| a == name)
            .and_then(|i| rest.get(i + 1))
            .and_then(|v| v.parse::<f64>().ok())
    };
    let (Some(x), Some(y)) = (num("--x"), num("--y")) else {
        die("USAGE: click --x N --y N");
    };
    let (_, mut win) = open_window();
    let frame = match win.capture() {
        Ok(f) => f,
        Err(e) => die(e),
    };
    match win.click(&frame, (x, y), false) {
        Ok(()) => println!(
            "{}",
            json_obj(&[("ok", "true"), ("clicked", &format!("[{},{}]", x, y))])
        ),
        Err(e) => die(e),
    }
}

/// 调试用：往当前焦点输入文字。
fn cmd_type(rest: &[String]) {
    let text = rest
        .iter()
        .position(|a| a == "--text")
        .and_then(|i| rest.get(i + 1))
        .cloned()
        .unwrap_or_default();
    if text.is_empty() {
        die("USAGE: type --text <文字>");
    }
    let (_, mut win) = open_window();
    match win.type_text(&text) {
        Ok(()) => println!("{}", json_obj(&[("ok", "true")])),
        Err(e) => die(e),
    }
}

/// 调试用：发一个按键（enter/escape/back/down/home/end/delete）。
fn cmd_key(rest: &[String]) {
    let name = rest
        .iter()
        .position(|a| a == "--name")
        .and_then(|i| rest.get(i + 1))
        .cloned()
        .unwrap_or_default();
    if name.is_empty() {
        die("USAGE: key --name enter [--times N]");
    }
    let times = rest
        .iter()
        .position(|a| a == "--times")
        .and_then(|i| rest.get(i + 1))
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(1);
    let (_, mut win) = open_window();
    match win.key(&name, times) {
        Ok(()) => println!("{}", json_obj(&[("ok", "true")])),
        Err(e) => die(e),
    }
}

/// 像素快照的廉价指纹（每 97 字节取一个），用来判断「滚动后列表没变=到底了」。
fn simple_hash(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in bytes.iter().step_by(97) {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// 侧栏会话列表里找目标会话并点开。
/// 整条路都不需要窗口在前台：截图用 PrintWindow，点击用 PostMessage。
/// 可见列表里没有就往下滚，最多翻 8 页；找到后把列表滚回原位。
fn open_via_sidebar(win: &mut Window, to: &str) -> Result<Vec<String>, String> {
    let mut scrolled = 0i32;
    let mut last_sig = String::new();
    let result = (|| -> Result<Vec<String>, String> {
        for page in 0..8 {
            let frame = win.capture().map_err(|e| e.to_string())?;
            let l = vendor::layout::detect(&frame.pixels).map_err(|e| e.to_string())?;
            // detect 给出的 sidebar 已经是「会话列表」本身（不含左侧图标栏）
            let region = l.sidebar;
            // 翻页到底：连续两次滚动后列表内容一模一样
            let (crop, w, h) = controls::crop(&frame.pixels, region);
            let sig = format!("{w}x{h}:{:x}", simple_hash(&crop));
            if page > 0 && sig == last_sig {
                return Err("SIDEBAR_NOT_FOUND:end_of_list".into());
            }
            last_sig = sig;

            if let Ok(rows) = find_rows(&frame.pixels, region, to, 3, "sidebar") {
                for (x, y) in rows {
                    win.click(&frame, (x, y), false).map_err(|e| e.to_string())?;
                    wait_ms(900);
                    if let Ok(ts) = ocr_title(win)
                        && matched(&ts, to).is_some()
                    {
                        return Ok(ts);
                    }
                }
            }

            // 往下滚 4 格（scroll 的 notches 正则向上，负数是向下）
            let p = (
                (l.sidebar.left + l.sidebar.right) as f64 / 2.0,
                (l.sidebar.bottom - 100).max(120) as f64,
            );
            win.scroll(&frame, p, -4).map_err(|e| e.to_string())?;
            scrolled += 4;
            wait_ms(600);
        }
        Err("SIDEBAR_NOT_FOUND:too_many_pages".into())
    })();

    if scrolled > 0 {
        // 不管成没成，把用户列表滚回原位
        if let Ok(frame) = win.capture()
            && let Ok(l) = vendor::layout::detect(&frame.pixels)
        {
            let p = (
                (l.sidebar.left + l.sidebar.right) as f64 / 2.0,
                (l.sidebar.bottom - 100).max(120) as f64,
            );
            let _ = win.scroll(&frame, p, scrolled);
        }
    }
    result
}

/// 老实说：搜索这条路只有窗口在前台才渲染结果面板（实测非前台时搜索框能输入但下拉不出）。
/// 所以它只作为侧栏找不到时的兜底，激活成本由 capture 的「截完立刻还焦点」兜住。
fn open_via_search(win: &mut Window, to: &str) -> Result<Vec<String>, String> {
    let frame = win.capture().map_err(|e| e.to_string())?;
    let l = vendor::layout::detect(&frame.pixels).map_err(|e| e.to_string())?;
    // 搜索框在会话列表顶部（y≈60），点它打开搜索页
    let search = (
        (l.sidebar.left + l.sidebar.right) as f64 / 2.0,
        60.0,
    );
    win.click(&frame, search, false).map_err(|e| e.to_string())?;
    wait_ms(300);
    // 清掉搜索框里可能残留的旧词，再输入群名
    win.key("back", 32).map_err(|e| e.to_string())?;
    win.type_text(to).map_err(|e| e.to_string())?;
    wait_ms(1500);
    // 搜索结果下拉：OCR 找含目标群名的那一行去点。
    // 不能盲回车——首条结果常是消息命中（实测开错到别人会话）。
    let frame2 = win.capture().map_err(|e| e.to_string())?;
    // 调试：存下输入群名后的整帧
    {
        let (w, h) = (frame2.pixels.width, frame2.pixels.height);
        if let Some(img) = image::RgbImage::from_raw(w as u32, h as u32, frame2.pixels.rgb.clone()) {
            let _ = img.save(std::env::temp_dir().join("wecom-driver-search.png"));
        }
    }
    let l2 = vendor::layout::detect(&frame2.pixels).map_err(|e| e.to_string())?;
    let pick = match pick_result_row(&frame2.pixels, l2.sidebar, to) {
        Ok(p) => p,
        Err(e) => {
            let _ = win.key("escape", 1);
            return Err(e);
        }
    };
    win.click(&frame2, pick, false).map_err(|e| e.to_string())?;
    wait_ms(1200);
    let titles = ocr_title(win)?;
    // 闸门 2：标题核对，fail-closed（多缩放任一档匹配即过）
    if matched(&titles, to).is_none() {
        let _ = win.key("escape", 1);
        return Err(format!(
            "TITLE_MISMATCH:want={} got={}",
            to,
            titles.join("|").chars().take(24).collect::<String>()
        ));
    }
    Ok(titles)
}

fn cmd_send(rest: &[String]) {
    let get = |name: &str| -> Option<String> {
        rest.iter()
            .position(|a| a == name)
            .and_then(|i| rest.get(i + 1))
            .cloned()
    };
    let to = get("--to").unwrap_or_default();
    let text = get("--text").unwrap_or_default();
    let dry = rest.iter().any(|a| a == "--dry-run");
    if to.is_empty() || text.is_empty() {
        die("USAGE: send --to <群名> --text <消息> [--dry-run]");
    }
    if text.contains('\n') || text.contains('\r') {
        die("TEXT_MULTILINE_NOT_SUPPORTED");
    }
    // 闸门 1：白名单
    let allow = allow_list();
    if !allow.iter().any(|a| a == &to) {
        die(&format!("NOT_IN_ALLOW_LIST:{}", to));
    }

    let (_, mut win) = open_window();
    // 先看当前会话是不是已经对上（多缩放投票，任一档匹配即算）
    let mut titles = match ocr_title(&mut win) {
        Ok(t) => t,
        Err(e) => die(&e),
    };
    if !titles.iter().any(|t| controls::title_matches(t, &to)) {
        // 首选侧栏：后台完成，不打扰用户；侧栏翻不到才退回搜索（需短暂激活）
        titles = match open_via_sidebar(&mut win, &to) {
            Ok(t) => t,
            Err(sidebar_err) => {
                eprintln!("dbg sidebar: {}", sidebar_err);
                match open_via_search(&mut win, &to) {
                    Ok(t) => t,
                    Err(e) => die(&e),
                }
            }
        };
    }

    let verified = matched(&titles, &to).unwrap_or_default().trim().to_string();
    if dry {
        println!(
            "{}",
            json_obj(&[
                ("ok", "true"),
                ("dry_run", "true"),
                ("sent", "false"),
                ("verified_title", &json_str(&verified)),
            ])
        );
        return;
    }

    // 发送：点输入框→输入→再核一次标题→回车
    let frame = match win.capture() {
        Ok(f) => f,
        Err(e) => die(e),
    };
    let l = match vendor::layout::detect(&frame.pixels) {
        Ok(l) => l,
        Err(e) => die(e),
    };
    let c = l.composer;
    // 微信 4.x 输入框占满底部一大块，点它左上角附近的空白处即可聚焦光标
    let at = (c.left as f64 + 40.0, c.top as f64 + 40.0);
    if let Err(e) = win.click(&frame, at, false) {
        die(e);
    }
    wait_ms(300);
    if let Err(e) = win.type_text(&text) {
        die(e);
    }
    wait_ms(300);
    // 发前最后一次标题核对
    let again = match ocr_title(&mut win) {
        Ok(t) => t,
        Err(e) => die(&e),
    };
    if matched(&again, &to).is_none() {
        let _ = win.key("escape", 1);
        die(&format!(
            "TITLE_MISMATCH_BEFORE_SEND:got={}",
            again.join("|").chars().take(24).collect::<String>()
        ));
    }
    if let Err(e) = win.key("enter", 1) {
        die(e);
    }
    wait_ms(500);
    println!(
        "{}",
        json_obj(&[
            ("ok", "true"),
            ("sent", "true"),
            ("verified_title", &json_str(matched(&again, &to).unwrap_or_default().trim())),
            ("to", &json_str(&to)),
        ])
    );
}
