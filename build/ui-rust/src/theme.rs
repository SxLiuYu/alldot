//! 深色主题（参考 Argus 数据台配色）与系统中文/等宽字体加载。

use eframe::egui::{
    self, Color32, FontFamily, FontId, Stroke, TextStyle, Vec2,
};

pub const BG: Color32 = Color32::from_rgb(15, 17, 21); // #0f1115
pub const SIDEBAR: Color32 = Color32::from_rgb(18, 21, 28); // #12151c
pub const PANEL: Color32 = Color32::from_rgb(21, 25, 34); // #151922
pub const PANEL2: Color32 = Color32::from_rgb(26, 31, 43); // #1a1f2b
pub const INPUT: Color32 = Color32::from_rgb(17, 20, 27);
pub const BORDER: Color32 = Color32::from_rgb(37, 43, 55); // #252b37
pub const TEXT: Color32 = Color32::from_rgb(230, 233, 240); // #e6e9f0
pub const DIM: Color32 = Color32::from_rgb(139, 147, 167); // #8b93a7
pub const FAINT: Color32 = Color32::from_rgb(96, 104, 124);
pub const BLUE: Color32 = Color32::from_rgb(76, 179, 255); // #4cb3ff
pub const GREEN: Color32 = Color32::from_rgb(56, 201, 164); // #38c9a4
pub const PURPLE: Color32 = Color32::from_rgb(167, 139, 250); // #a78bfa
pub const AMBER: Color32 = Color32::from_rgb(240, 180, 76); // #f0b44c
pub const RED: Color32 = Color32::from_rgb(248, 113, 113);
pub const PINK: Color32 = Color32::from_rgb(244, 114, 182);

pub fn state_color(state: &str) -> Color32 {
    match state {
        "running" => BLUE,
        "queued" => PURPLE,
        "awaiting_approval" => AMBER,
        "paused" => DIM,
        "done" => GREEN,
        "failed" => RED,
        "cancelled" | "interrupted" => FAINT,
        _ => DIM,
    }
}

pub fn state_label(state: &str) -> &'static str {
    match state {
        "queued" => "排队中",
        "running" => "在跑",
        "awaiting_approval" => "等批准",
        "paused" => "暂停",
        "done" => "做完",
        "failed" => "失败",
        "cancelled" => "已取消",
        "interrupted" => "中断",
        _ => "未知",
    }
}

pub fn setup(ctx: &egui::Context) {
    setup_fonts(ctx);
    setup_style(ctx);
    setup_visuals(ctx);
}

fn setup_fonts(ctx: &egui::Context) {
    let mut fonts = egui::FontDefinitions::default();
    let mut cjk_loaded = false;
    for path in [
        r"C:\Windows\Fonts\msyh.ttc",
        r"C:\Windows\Fonts\Deng.ttf",
        r"C:\Windows\Fonts\simhei.ttf",
        r"C:\Windows\Fonts\simsun.ttc",
    ] {
        if let Ok(bytes) = std::fs::read(path) {
            let name = "cjk".to_string();
            fonts
                .font_data
                .insert(name.clone(), std::sync::Arc::new(egui::FontData::from_owned(bytes)));
            if let Some(fam) = fonts.families.get_mut(&egui::FontFamily::Proportional) {
                fam.insert(0, name.clone());
            }
            if let Some(fam) = fonts.families.get_mut(&egui::FontFamily::Monospace) {
                fam.push(name);
            }
            cjk_loaded = true;
            break;
        }
    }
    if !cjk_loaded {
        for path in [r"C:\Windows\Fonts\msyh.ttc", r"C:\Windows\Fonts\simhei.ttf"] {
            if let Ok(bytes) = std::fs::read(path) {
                let name = "cjk-fallback".to_string();
                fonts
                    .font_data
                    .insert(name.clone(), std::sync::Arc::new(egui::FontData::from_owned(bytes)));
                if let Some(fam) = fonts.families.get_mut(&egui::FontFamily::Proportional) {
                    fam.push(name);
                }
                break;
            }
        }
    }
    // 等宽数字优先用 Consolas，中文字符回落到 already-appended cjk。
    if let Ok(bytes) = std::fs::read(r"C:\Windows\Fonts\consola.ttf") {
        let name = "consolas".to_string();
        fonts
            .font_data
            .insert(name.clone(), std::sync::Arc::new(egui::FontData::from_owned(bytes)));
        if let Some(fam) = fonts.families.get_mut(&egui::FontFamily::Monospace) {
            fam.insert(0, name);
        }
    }
    ctx.set_fonts(fonts);
}

fn setup_style(ctx: &egui::Context) {
    ctx.all_styles_mut(|style| {
        style.spacing.item_spacing = Vec2::new(10.0, 8.0);
        style.spacing.button_padding = Vec2::new(12.0, 6.0);
        style.spacing.interact_size.y = 30.0;
        style.spacing.scroll.bar_width = 6.0;
        style.text_styles.insert(
            TextStyle::Heading,
            FontId::new(23.0, FontFamily::Proportional),
        );
        style
            .text_styles
            .insert(TextStyle::Body, FontId::new(14.0, FontFamily::Proportional));
        style
            .text_styles
            .insert(TextStyle::Button, FontId::new(13.5, FontFamily::Proportional));
        style
            .text_styles
            .insert(TextStyle::Small, FontId::new(12.0, FontFamily::Proportional));
        style
            .text_styles
            .insert(TextStyle::Monospace, FontId::new(13.0, FontFamily::Monospace));
    });
}

fn setup_visuals(ctx: &egui::Context) {
    let mut v = egui::Visuals::dark();
    v.panel_fill = BG;
    v.window_fill = PANEL;
    v.extreme_bg_color = INPUT;
    v.faint_bg_color = PANEL2;
    v.override_text_color = Some(TEXT);
    v.selection.bg_fill = Color32::from_rgba_unmultiplied(76, 179, 255, 60);
    v.selection.stroke = Stroke::new(1.0, BLUE);
    v.window_stroke = Stroke::new(1.0, BORDER);
    v.window_corner_radius = 12.0.into();
    v.widgets.noninteractive.bg_fill = PANEL;
    v.widgets.noninteractive.bg_stroke = Stroke::new(1.0, BORDER);
    v.widgets.inactive.bg_fill = PANEL2;
    v.widgets.inactive.weak_bg_fill = PANEL2;
    v.widgets.inactive.bg_stroke = Stroke::new(1.0, BORDER);
    v.widgets.hovered.bg_fill = Color32::from_rgb(33, 40, 55);
    v.widgets.hovered.weak_bg_fill = Color32::from_rgb(33, 40, 55);
    v.widgets.hovered.bg_stroke = Stroke::new(1.0, BLUE.gamma_multiply(0.7));
    v.widgets.active.bg_fill = Color32::from_rgb(41, 50, 69);
    v.widgets.active.weak_bg_fill = Color32::from_rgb(41, 50, 69);
    v.widgets.active.bg_stroke = Stroke::new(1.0, BLUE);
    v.widgets.open.bg_fill = PANEL2;
    v.widgets.open.bg_stroke = Stroke::new(1.0, BLUE);
    // 固定深色，并且把深浅两套主题都写成同一份配色，免得系统切浅色主题后按钮变白。
    ctx.set_theme(egui::ThemePreference::Dark);
    ctx.set_visuals_of(egui::Theme::Dark, v.clone());
    ctx.set_visuals_of(egui::Theme::Light, v);
}

pub fn card() -> egui::Frame {
    egui::Frame::new()
        .fill(PANEL)
        .stroke(Stroke::new(1.0, BORDER))
        .corner_radius(12.0)
        .inner_margin(12)
}

pub fn card_strong() -> egui::Frame {
    egui::Frame::new()
        .fill(PANEL2)
        .stroke(Stroke::new(1.0, Color32::from_rgb(48, 56, 72)))
        .corner_radius(12.0)
        .inner_margin(12)
}

pub fn pill(ui: &mut egui::Ui, text: &str, color: Color32) {
    let galley = ui.painter().layout_no_wrap(
        text.to_string(),
        FontId::new(11.5, FontFamily::Proportional),
        color,
    );
    let w = galley.size().x + 14.0;
    let h = galley.size().y + 6.0;
    let (rect, _) = ui.allocate_exact_size(Vec2::new(w, h), egui::Sense::hover());
    ui.painter().rect_filled(
        rect,
        7.0,
        Color32::from_rgba_unmultiplied(color.r(), color.g(), color.b(), 28),
    );
    ui.painter().rect_stroke(
        rect,
        7.0,
        Stroke::new(1.0, Color32::from_rgba_unmultiplied(color.r(), color.g(), color.b(), 110)),
        egui::StrokeKind::Inside,
    );
    ui.painter().galley(
        rect.center() - galley.size() / 2.0,
        galley,
        color,
    );
}
