//! Vendor 自 rockpunkgod/answer-autopilot（MIT）的企微零侵入驱动。
//! 原始路径：rust/src/cursor/{wecom,pixels,layout,controls}.rs
//! controls.rs 为精简版（只保留 Rect/Layout/标题核对），其余三个文件照搬。
pub mod controls;
pub mod layout;
pub mod pixels;
pub mod wechat;
