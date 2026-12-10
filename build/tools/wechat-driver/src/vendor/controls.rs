//! 精简版 controls：Rect/Layout/标题核对。
//! 取自 answer-autopilot 的 cursor/controls.rs（MIT），删去 OCR 行结构与相似度匹配。
use super::pixels::Pixels;

#[derive(Copy, Clone, Debug, Default, PartialEq)]
pub struct Rect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

#[derive(Copy, Clone, Debug, Default)]
pub struct Layout {
    pub chat: Rect,
    pub header: Rect,
    pub sidebar: Rect,
    pub composer: Rect,
    pub background: [u8; 3],
}

pub type Point = (f64, f64);

/// 标题核对区：标题栏左侧 80%（避开右侧图标）。
pub fn title_box(layout: &Layout) -> Rect {
    let h = layout.header;
    Rect {
        right: h.left + ((h.right - h.left) as f64 * 0.8) as i32,
        ..h
    }
}

/// 归一化：去掉空白与常见装饰符（含点号——OCR 常把「5.245」读成「5245」）。
fn norm(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace() && !"[]【】()（）<>《》|·•、，,.".contains(*c))
        .collect()
}

/// 标题核对：归一化包含/相等为主；OCR 对小字号的数字串常读残
/// （「5.245推送群」→「5．24送群」），汉字核心互相包含且不少于 2 字时放行。
/// 认不出时宁可失败，也不放行（fail-closed）。
pub fn title_matches(title: &str, target: &str) -> bool {
    let (a, b) = (norm(title), norm(target));
    if a.is_empty() || b.is_empty() {
        return false;
    }
    if a == b || a.contains(&b) {
        return true;
    }
    let han = |s: &str| -> String { s.chars().filter(|c| ('\u{4e00}'..='\u{9fff}').contains(c)).collect() };
    let (ha, hb) = (han(&a), han(&b));
    if hb.chars().count() >= 2 && ha.chars().count() >= 2 && (ha.contains(&hb) || hb.contains(&ha)) {
        return true;
    }
    // ASCII 数字核心兜底（与搜索结果行同口径）
    let core: String = b.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    if core.chars().count() >= 3 && a.contains(&core) {
        return true;
    }
    false
}

/// 归一化后的包含判断（搜索结果行定位用）。
pub fn name_contains(hay: &str, needle: &str) -> bool {
    let (a, b) = (norm(hay), norm(needle));
    !b.is_empty() && a.contains(&b)
}

/// 搜索结果行匹配。小字号 OCR 常把群名读残（「5.245推送群」→「5．245送」），
/// 精确包含失败时退回 ASCII 数字核心匹配（如 5245）；最终点谁由标题闸门兜底。
pub fn row_matches(hay: &str, target: &str) -> bool {
    if name_contains(hay, target) {
        return true;
    }
    let core: String = norm(target)
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    core.chars().count() >= 3 && norm(hay).contains(&core)
}

/// 从整帧裁出一块 RGB。
pub fn crop(p: &Pixels, r: Rect) -> (Vec<u8>, usize, usize) {
    let x0 = r.left.max(0) as usize;
    let y0 = r.top.max(0) as usize;
    let x1 = (r.right as usize).min(p.width);
    let y1 = (r.bottom as usize).min(p.height);
    let (w, h) = (x1.saturating_sub(x0), y1.saturating_sub(y0));
    let mut out = vec![0u8; w * h * 3];
    for y in 0..h {
        let src = ((y0 + y) * p.width + x0) * 3;
        out[y * w * 3..(y + 1) * w * 3].copy_from_slice(&p.rgb[src..src + w * 3]);
    }
    (out, w, h)
}

/// 按像素把文字列找出来，紧贴内容再裁一刀（左右各留 margin）。
/// 实测 Windows OCR 对宽而空的图行检测会崩，紧裁后识别正常。
pub fn trim_to_content(rgb: &[u8], w: usize, h: usize, margin: usize) -> (Vec<u8>, usize, usize) {
    let dark_at = |x: usize, y: usize| -> bool {
        let i = (y * w + x) * 3;
        rgb[i] < 150 && rgb[i + 1] < 150 && rgb[i + 2] < 150
    };
    let mut lo = None;
    let mut hi = None;
    for x in 0..w {
        let mut hit = false;
        for y in 0..h {
            if dark_at(x, y) {
                hit = true;
                break;
            }
        }
        if hit {
            if lo.is_none() {
                lo = Some(x);
            }
            hi = Some(x);
        }
    }
    let (Some(a), Some(b)) = (lo, hi) else {
        return (rgb.to_vec(), w, h); // 全白，原样返回
    };
    let x0 = a.saturating_sub(margin);
    let x1 = (b + margin + 1).min(w);
    let (nw, nh) = (x1 - x0, h);
    let mut out = vec![0u8; nw * nh * 3];
    for y in 0..nh {
        let src = (y * w + x0) * 3;
        out[y * nw * 3..(y + 1) * nw * 3].copy_from_slice(&rgb[src..src + nw * 3]);
    }
    (out, nw, nh)
}
