//! Infer WeChat chat, header and composer regions from the window's RGB capture.
//!
//! 微信 4.x（Weixin.exe）界面是「左侧图标栏 + 会话列表 + 右侧聊天区」三段式，
//! 与企微不同：聊天区和输入框背景同色（250 级），纯白连通域那套认不出来，
//! 所以按「列表背景色切换列」「横贯聊天区的分隔线」来找边界。
use super::{
    controls::{Layout, Rect},
    pixels::Pixels,
};
use std::collections::HashMap;

type Color = [u8; 3];
fn color(image: &Pixels, x: i32, y: i32) -> Color {
    let i = (y as usize * image.width + x as usize) * 3;
    [image.rgb[i], image.rgb[i + 1], image.rgb[i + 2]]
}
fn delta(a: Color, b: Color) -> i32 {
    (0..3)
        .map(|i| i32::from(a[i].abs_diff(b[i])))
        .max()
        .unwrap()
}
fn rect(x: i32, y: i32, r: i32, b: i32) -> Rect {
    Rect {
        left: x,
        top: y,
        right: r,
        bottom: b,
    }
}

fn mode(image: &Pixels, area: Rect) -> Option<Color> {
    let mut frequencies: HashMap<Color, usize> = HashMap::new();
    for y in area.top.max(0)..area.bottom.min(image.height as i32) {
        for x in area.left.max(0)..area.right.min(image.width as i32) {
            *frequencies.entry(color(image, x, y)).or_default() += 1;
        }
    }
    frequencies
        .into_iter()
        .max_by(|(a, an), (b, bn)| an.cmp(bn).then_with(|| b.cmp(a)))
        .map(|(k, _)| k)
}

fn uniform(image: &Pixels, y: i32, c: Rect) -> bool {
    let width = c.right - c.left;
    let center = color(image, c.left + width / 2, y);
    let tolerance = 6 * width;
    let mut diff = 0;
    for x in c.left..c.right {
        diff += delta(color(image, x, y), center);
        if diff >= tolerance {
            return false;
        }
    }
    true
}

pub fn detect(image: &Pixels) -> Result<Layout, &'static str> {
    let (w, h) = (image.width as i32, image.height as i32);
    if w < 400 || h < 300 {
        return Err("WINDOW_TOO_SMALL");
    }

    // 左侧图标栏宽度：微信 4.x 约 7% 窗宽（物理像素，随 DPI 缩放）
    let rail_right = ((w as f64) * 0.07).round() as i32;

    // 会话列表背景色：列表中部一柱的模式色（避开搜索框与行内头像）
    let list_bg = mode(image, rect(rail_right + 30, 90, rail_right + 130, h - 20))
        .ok_or("LIST_BG")?;

    // 列表右边界：逐列模式色，连续 3 列与列表背景差 > 12 即认为进入聊天区
    let mut list_right = ((w as f64) * 0.313).round() as i32;
    let mut hits = 0;
    let mut x = rail_right + 80;
    while x < w / 2 {
        if let Some(m) = mode(image, rect(x, 90, x + 1, h - 20)) {
            if delta(m, list_bg) > 12 {
                hits += 1;
                if hits >= 3 {
                    list_right = x - 2;
                    break;
                }
            } else {
                hits = 0;
            }
        }
        x += 1;
    }

    // 标题栏高度：header 背景色下，第一条横贯聊天区的分隔线
    let header_bg = color(image, list_right + 24, 18);
    let mut header_bottom = ((h as f64) * 0.09).round() as i32;
    let band = rect(list_right + 40, 0, (w - 40).max(list_right + 80), 0);
    for y in 40..(h / 3) {
        let row = rect(band.left, y, band.right, y + 1);
        let mid = (band.left + band.right) / 2;
        if uniform(image, y, row)
            && delta(color(image, mid, y), header_bg) > 6
            && delta(color(image, mid, y - 1), header_bg) <= 6
        {
            header_bottom = y;
            break;
        }
    }

    // 聊天区背景色：标题栏以下、下三分之一以上的主导色
    let chat_bg = mode(
        image,
        rect(
            list_right + 60,
            header_bottom + 20,
            w - 60,
            (h - h / 3).max(header_bottom + 60),
        ),
    )
    .ok_or("CHAT_BG")?;

    // 输入框上沿：从底部往上找第一条横贯聊天区、颜色与聊天区不同的细线
    // （微信 4.x 输入框与聊天区同色，只有一条 1px 分隔线可认，认不到就按比例兜底）
    let mut composer_top = h - ((h as f64) * 0.273).round() as i32;
    let mut y = h - 40;
    while y > header_bottom + 100 {
        let row = rect(list_right + 40, y, w - 40, y + 1);
        let c = color(image, (list_right + w) / 2, y);
        let d = delta(c, chat_bg);
        if uniform(image, y, row) && (4..=60).contains(&d) {
            composer_top = y + 1;
            break;
        }
        y -= 1;
    }

    let sidebar = rect(
        rail_right + 20,
        header_bottom + 4,
        (list_right - 4).max(rail_right + 60),
        h - 8,
    );
    let composer = rect(
        list_right + 12,
        composer_top,
        (w - 10).max(list_right + 60),
        h - 8,
    );
    let chat = rect(
        list_right,
        header_bottom + 1,
        w,
        (composer_top - 2).max(header_bottom + 40),
    );

    Ok(Layout {
        chat,
        header: rect(list_right, 0, w, header_bottom),
        sidebar,
        composer,
        background: chat_bg,
    })
}
