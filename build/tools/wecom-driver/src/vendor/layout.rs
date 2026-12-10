//! Infer WeCom chat, header and composer regions from the window's RGB capture.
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

fn composer(image: &Pixels) -> Option<Rect> {
    let w = image.width;
    let h = image.height;
    // With this OpenCV call signature the second positional argument is the labels
    // output; the actual default component connectivity is eight (including diagonals).
    let mut mask: Vec<_> = image
        .rgb
        .chunks_exact(3)
        .enumerate()
        .map(|(i, p)| i >= w * (h / 2) && p.iter().all(|c| *c >= 252))
        .collect();
    let mut stack = Vec::new();
    let mut best = None;
    for idx in w * (h / 2)..mask.len() {
        if !mask[idx] {
            continue;
        }
        mask[idx] = false;
        stack.push(idx);
        let (mut x0, mut y0, mut x1, mut y1, mut n) = (idx % w, idx / w, idx % w, idx / w, 0usize);
        while let Some(i) = stack.pop() {
            let (x, y) = (i % w, i / w);
            x0 = x0.min(x);
            x1 = x1.max(x);
            y0 = y0.min(y);
            y1 = y1.max(y);
            n += 1;
            for yy in y.saturating_sub(1)..=(y + 1).min(h - 1) {
                for xx in x.saturating_sub(1)..=(x + 1).min(w - 1) {
                    let j = yy * w + xx;
                    if mask[j] {
                        mask[j] = false;
                        stack.push(j);
                    }
                }
            }
        }
        let bw = x1 - x0 + 1;
        let bh = y1 - y0 + 1;
        if (bw as f64) < 300f64.min(w as f64 * 0.22)
            || bh < 60
            || (n as f64) < (bw * bh) as f64 * 0.6
        {
            continue;
        }
        let rank = ((y1 + 1) as f64 >= h as f64 * 0.85, bw, n);
        if best.as_ref().is_none_or(|(old, _)| rank > *old) {
            best = Some((
                rank,
                rect(x0 as i32, y0 as i32, x1 as i32 + 1, y1 as i32 + 1),
            ));
        }
    }
    best.map(|(_, r)| r)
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

fn separator(image: &Pixels, c: Rect, header: Color) -> Option<i32> {
    let h = image.height as i32;
    let x = (c.left + c.right) / 2;
    let limit = (c.top - 1).min(220.max((h as f64 * 0.35) as i32));
    let chat = if c.top - limit > 10 {
        mode(image, rect(c.left, limit, c.right, c.top))?
    } else {
        header
    };
    let thin = 3.max(h / 300);
    for y in 41..limit {
        let row = color(image, x, y);
        if delta(row, header) <= 8
            || !uniform(image, y, c)
            || delta(color(image, x, y - 1), header) > 8
            || !uniform(image, y - 1, c)
        {
            continue;
        }
        let mut run = 1;
        while y + run < limit
            && delta(color(image, x, y + run), row) <= 8
            && uniform(image, y + run, c)
        {
            run += 1;
        }
        if run <= thin || delta(chat, header) > 8 {
            return Some(if run <= thin { y + 1 } else { y });
        }
    }
    None
}

fn blank_rows(image: &Pixels, area: Rect, c: Color) -> usize {
    (area.top..area.bottom)
        .filter(|&y| (area.left..area.right).all(|x| delta(color(image, x, y), c) <= 10))
        .count()
}

pub fn detect(image: &Pixels) -> Result<Layout, &'static str> {
    let c = composer(image).ok_or("COMPOSER_NOT_FOUND")?;
    let (w, h) = (image.width as i32, image.height as i32);
    let header = mode(image, rect(c.left, 4, c.right, 30)).ok_or("COMPOSER_NOT_FOUND")?;
    let rule = separator(image, c, header).unwrap_or_else(|| {
        let x = (c.left + c.right) / 2;
        let mut top = 60;
        for y in 40..(220.max((h as f64 * 0.35) as i32)).min(c.top) {
            if delta(color(image, x, y), header) > 8 && uniform(image, y, c) {
                top = y + 1;
            }
        }
        top
    });
    let chat = rect(
        (c.left - 18).max(0),
        rule + 1,
        (c.right + 18).min(w),
        c.top - 3,
    );
    let area = rect(chat.left + 14, chat.top, chat.right - 14, chat.bottom);
    let a = mode(image, area).ok_or("COMPOSER_NOT_FOUND")?;
    let b = mode(
        image,
        rect(c.left, (c.top - 120).max(0), c.right, c.top - 10),
    )
    .ok_or("COMPOSER_NOT_FOUND")?;
    let mut candidates = vec![header];
    for x in [a, b] {
        if !candidates.contains(&x) {
            candidates.push(x);
        }
    }
    let best = candidates
        .into_iter()
        .min_by_key(|&value| std::cmp::Reverse(blank_rows(image, area, value)))
        .unwrap();
    Ok(Layout {
        chat,
        header: rect(chat.left, 0, chat.right, rule),
        sidebar: rect(0, 0, (chat.left - 2).max(1), h),
        composer: c,
        background: best,
    })
}
