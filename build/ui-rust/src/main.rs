#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! Charlie 本机助手 —— Rust 原生桌面界面（eframe/egui）。
//!
//! 数据只读：账本 SQLite（db.rs）；写操作走本机网关 18789 的桥接口（api.rs）；
//! 语音播报走本机桥 8799 + MCI（voice.rs）；录音走 winmm（mic.rs）；
//! 托盘/全局热键/单实例走 Win32（system.rs）。

mod api;
mod app;
mod db;
mod mic;
mod model;
mod selftest;
mod system;
mod theme;
mod voice;

use eframe::egui;

fn main() -> eframe::Result {
    if std::env::args().any(|a| a == "--selftest") {
        std::process::exit(selftest::run());
    }

    // 单实例：已有实例在跑时把它唤到前台，然后直接退出。
    let _instance = match system::acquire_single_instance() {
        Some(guard) => guard,
        None => {
            system::signal_existing_show();
            std::process::exit(0);
        }
    };

    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_inner_size([1280.0, 860.0])
            .with_min_inner_size([900.0, 600.0])
            .with_title("Charlie")
            .with_icon(system::app_icon()),
        ..Default::default()
    };
    eframe::run_native(
        "Charlie",
        options,
        Box::new(|cc| {
            theme::setup(&cc.egui_ctx);
            let app = app::CharlieApp::new(&cc.egui_ctx);
            system::start_tray(cc.egui_ctx.clone());
            Ok(Box::new(app))
        }),
    )
}
