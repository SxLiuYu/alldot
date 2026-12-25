//! Windows 系统能力：单实例互斥体、系统托盘、全局热键、窗口前置。
//! 走 windows-sys 直接调 Win32，不引入额外运行时。

use eframe::egui;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, HWND, LPARAM, LRESULT, POINT, WPARAM,
};
use windows_sys::Win32::Graphics::Gdi::{CreateBitmap, DeleteObject};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::Threading::CreateMutexW;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, VK_SPACE,
};
use windows_sys::Win32::UI::Shell::{
    Shell_NotifyIconW, NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE, NIN_SELECT,
    NOTIFYICONDATAW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    AppendMenuW, BringWindowToTop, CreateIconIndirect, CreatePopupMenu, CreateWindowExW,
    DefWindowProcW, DestroyIcon, DestroyMenu, DispatchMessageW, FindWindowExW, FindWindowW,
    GetCursorPos, GetMessageW, GetWindowThreadProcessId, IsIconic, LoadIconW, PostMessageW,
    RegisterClassExW, SetForegroundWindow, ShowWindow, TrackPopupMenu, TranslateMessage,
    ICONINFO, IDI_APPLICATION, MF_SEPARATOR, MF_STRING, MSG, SW_RESTORE, SW_SHOW,
    TPM_BOTTOMALIGN, TPM_LEFTALIGN, TPM_RETURNCMD, TPM_RIGHTBUTTON, WM_CONTEXTMENU, WM_HOTKEY,
    WM_LBUTTONDBLCLK, WM_LBUTTONUP, WM_NULL, WM_RBUTTONUP, WNDCLASSEXW,
};

const MUTEX_NAME: &str = "Local\\CharlieUiSingleInstance";
const TRAY_CLASS: &str = "CharlieUiTrayWnd";
const TRAY_TITLE: &str = "CharlieTray";
const WM_APP: u32 = 0x8000;
const TRAY_CALLBACK: u32 = WM_APP + 1;
const WM_TRAY_SHOW: u32 = WM_APP + 2;
const HOTKEY_ID: i32 = 1;
const MENU_SHOW: u32 = 1001;
const MENU_EXIT: u32 = 1002;
const MAIN_TITLE: &str = "Charlie";

/// 托盘/热键线程请求「显示并前置窗口」；由 UI 线程在 `logic()` 里消费。
static SHOW_REQUESTED: AtomicBool = AtomicBool::new(false);
/// 热键唤出时顺手聚焦输入框。
static FOCUS_INPUT_REQUESTED: AtomicBool = AtomicBool::new(false);
static CTX: OnceLock<egui::Context> = OnceLock::new();

pub struct SingleInstance {
    handle: HANDLE,
}

impl Drop for SingleInstance {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                CloseHandle(self.handle);
            }
        }
    }
}

/// 拿命名互斥体。返回 `None` 表示已有实例在跑。
pub fn acquire_single_instance() -> Option<SingleInstance> {
    let name = wide(MUTEX_NAME);
    unsafe {
        let h = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
        if h.is_null() {
            // 互斥体建不出来时不拦启动。
            return Some(SingleInstance {
                handle: std::ptr::null_mut(),
            });
        }
        if GetLastError() == ERROR_ALREADY_EXISTS {
            CloseHandle(h);
            None
        } else {
            Some(SingleInstance { handle: h })
        }
    }
}

/// 让已在跑的实例把窗口显示/前置出来（等它把托盘窗口建好，最多约 1 秒）。
pub fn signal_existing_show() -> bool {
    let class = wide(TRAY_CLASS);
    for _ in 0..20 {
        unsafe {
            let hwnd = FindWindowW(class.as_ptr(), std::ptr::null());
            if !hwnd.is_null() {
                PostMessageW(hwnd, WM_TRAY_SHOW, 0, 0);
                return true;
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    // 托盘窗口还没建好时退回按窗口标题找主窗口。
    if let Some(hwnd) = main_window() {
        unsafe {
            show_and_focus(hwnd);
        }
        return true;
    }
    false
}

pub fn take_show_request() -> bool {
    SHOW_REQUESTED.swap(false, Ordering::SeqCst)
}

pub fn take_focus_input_request() -> bool {
    FOCUS_INPUT_REQUESTED.swap(false, Ordering::SeqCst)
}

/// 用 Win32 把主窗口显示/还原并提到最前（用户点托盘或按热键时前台权限是有的）。
pub fn bring_main_to_front() {
    if let Some(hwnd) = main_window() {
        unsafe {
            show_and_focus(hwnd);
        }
    }
}

unsafe fn show_and_focus(hwnd: HWND) {
    if IsIconic(hwnd) != 0 {
        ShowWindow(hwnd, SW_RESTORE);
    } else {
        ShowWindow(hwnd, SW_SHOW);
    }
    BringWindowToTop(hwnd);
    SetForegroundWindow(hwnd);
}

/// 找本进程标题为 "Charlie" 的主窗口（egui 的根窗口）。
/// 只用 FindWindow/FindWindowEx 读窗口管理器里的标题，不用 GetWindowText（避免跨线程发消息互等）。
fn main_window() -> Option<HWND> {
    let title = wide(MAIN_TITLE);
    let my_pid = std::process::id();
    unsafe {
        let mut hwnd = FindWindowW(std::ptr::null(), title.as_ptr());
        while !hwnd.is_null() {
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(hwnd, &mut pid);
            if pid == my_pid {
                return Some(hwnd);
            }
            hwnd = FindWindowExW(
                std::ptr::null_mut(),
                hwnd,
                std::ptr::null(),
                title.as_ptr(),
            );
        }
    }
    None
}

/// 启动托盘+全局热键线程（独立消息循环，退出只走托盘菜单）。
pub fn start_tray(ctx: egui::Context) {
    let _ = CTX.set(ctx);
    let _ = std::thread::Builder::new()
        .name("charlie-tray".into())
        .spawn(|| unsafe { tray_thread() });
}

unsafe fn tray_thread() {
    let hinstance = GetModuleHandleW(std::ptr::null());
    let class = wide(TRAY_CLASS);
    let title = wide(TRAY_TITLE);
    let icon = make_hicon();
    let wnd = WNDCLASSEXW {
        cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
        style: 0,
        lpfnWndProc: Some(wnd_proc),
        cbClsExtra: 0,
        cbWndExtra: 0,
        hInstance: hinstance,
        hIcon: icon,
        hCursor: std::ptr::null_mut(),
        hbrBackground: std::ptr::null_mut(),
        lpszMenuName: std::ptr::null(),
        lpszClassName: class.as_ptr(),
        hIconSm: icon,
    };
    if RegisterClassExW(&wnd) == 0 {
        return;
    }
    let hwnd = CreateWindowExW(
        0,
        class.as_ptr(),
        title.as_ptr(),
        0,
        0,
        0,
        0,
        0,
        std::ptr::null_mut(),
        std::ptr::null_mut(),
        hinstance,
        std::ptr::null(),
    );
    if hwnd.is_null() {
        return;
    }

    let mut nid: NOTIFYICONDATAW = std::mem::zeroed();
    nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
    nid.hWnd = hwnd;
    nid.uID = 1;
    nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
    nid.uCallbackMessage = TRAY_CALLBACK;
    nid.hIcon = icon;
    copy_wide(&mut nid.szTip, "Charlie 本机助手");
    Shell_NotifyIconW(NIM_ADD, &nid);

    RegisterHotKey(
        hwnd,
        HOTKEY_ID,
        MOD_CONTROL | MOD_ALT | MOD_NOREPEAT,
        VK_SPACE as u32,
    );

    let mut msg = MSG::default();
    while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }

    Shell_NotifyIconW(NIM_DELETE, &nid);
    UnregisterHotKey(hwnd, HOTKEY_ID);
    if !icon.is_null() {
        DestroyIcon(icon);
    }
}

unsafe extern "system" fn wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        TRAY_CALLBACK => {
            let ev = (lparam as u32) & 0xFFFF;
            if ev == WM_LBUTTONUP || ev == WM_LBUTTONDBLCLK || ev == NIN_SELECT {
                request_show(false);
            } else if ev == WM_RBUTTONUP || ev == WM_CONTEXTMENU {
                show_tray_menu(hwnd);
            }
            0
        }
        WM_HOTKEY if wparam == HOTKEY_ID as usize => {
            request_show(true);
            0
        }
        WM_TRAY_SHOW => {
            request_show(false);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

unsafe fn show_tray_menu(hwnd: HWND) {
    let menu = CreatePopupMenu();
    if menu.is_null() {
        return;
    }
    let show = wide("显示窗口");
    let exit = wide("退出");
    AppendMenuW(menu, MF_STRING, MENU_SHOW as usize, show.as_ptr());
    AppendMenuW(menu, MF_SEPARATOR, 0, std::ptr::null());
    AppendMenuW(menu, MF_STRING, MENU_EXIT as usize, exit.as_ptr());
    let mut pt = POINT { x: 0, y: 0 };
    GetCursorPos(&mut pt);
    SetForegroundWindow(hwnd);
    let cmd = TrackPopupMenu(
        menu,
        TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_BOTTOMALIGN | TPM_LEFTALIGN,
        pt.x,
        pt.y,
        0,
        hwnd,
        std::ptr::null(),
    );
    DestroyMenu(menu);
    PostMessageW(hwnd, WM_NULL, 0, 0);
    match cmd as u32 {
        MENU_SHOW => request_show(false),
        MENU_EXIT => exit_app(hwnd),
        _ => {}
    }
}

unsafe fn exit_app(hwnd: HWND) {
    let mut nid: NOTIFYICONDATAW = std::mem::zeroed();
    nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
    nid.hWnd = hwnd;
    nid.uID = 1;
    Shell_NotifyIconW(NIM_DELETE, &nid);
    std::process::exit(0);
}

/// 托盘/热键线程只投递请求并唤醒 UI 线程；显示/前置统一在 UI 线程的 `logic()` 里做，
/// 避免两个线程同时 GetWindowTextW 互相等消息而卡死。
fn request_show(focus_input: bool) {
    if focus_input {
        FOCUS_INPUT_REQUESTED.store(true, Ordering::SeqCst);
    }
    SHOW_REQUESTED.store(true, Ordering::SeqCst);
    if let Some(ctx) = CTX.get() {
        ctx.request_repaint();
    }
}

// ══════════════════ 图标 ══════════════════

pub const ICON_SIZE: u32 = 32;

/// 32×32 RGBA：蓝底圆形 + 白色 C（与界面左上角标志一致）。
pub fn icon_rgba() -> Vec<u8> {
    let n = ICON_SIZE as usize;
    let mut out = Vec::with_capacity(n * n * 4);
    for y in 0..n {
        for x in 0..n {
            let dx = x as f32 + 0.5 - 16.0;
            let dy = y as f32 + 0.5 - 16.0;
            let r = (dx * dx + dy * dy).sqrt();
            if r <= 14.5 {
                let in_ring = r >= 5.5 && r <= 9.5 && dy.atan2(dx).abs() > 0.62;
                if in_ring {
                    out.extend_from_slice(&[255, 255, 255, 255]);
                } else {
                    out.extend_from_slice(&[59, 130, 246, 255]);
                }
            } else {
                out.extend_from_slice(&[0, 0, 0, 0]);
            }
        }
    }
    out
}

pub fn app_icon() -> egui::IconData {
    egui::IconData {
        rgba: icon_rgba(),
        width: ICON_SIZE,
        height: ICON_SIZE,
    }
}

/// 用 RGBA 像素建一个 HICON；失败时退回系统通用图标。
unsafe fn make_hicon() -> windows_sys::Win32::UI::WindowsAndMessaging::HICON {
    let n = ICON_SIZE as usize;
    let rgba = icon_rgba();
    let mut bgra = vec![0u8; n * n * 4];
    for i in 0..(n * n) {
        bgra[i * 4] = rgba[i * 4 + 2];
        bgra[i * 4 + 1] = rgba[i * 4 + 1];
        bgra[i * 4 + 2] = rgba[i * 4];
        bgra[i * 4 + 3] = rgba[i * 4 + 3];
    }
    let color = CreateBitmap(
        n as i32,
        n as i32,
        1,
        32,
        bgra.as_ptr() as *const core::ffi::c_void,
    );
    // AND 掩码：1 = 透明
    let row_bytes = ((n + 31) / 32) * 4;
    let mut mask_bits = vec![0u8; row_bytes * n];
    for y in 0..n {
        for x in 0..n {
            if rgba[(y * n + x) * 4 + 3] == 0 {
                mask_bits[y * row_bytes + x / 8] |= 1 << (7 - (x % 8));
            }
        }
    }
    let mask = CreateBitmap(
        n as i32,
        n as i32,
        1,
        1,
        mask_bits.as_ptr() as *const core::ffi::c_void,
    );
    if color.is_null() || mask.is_null() {
        if !color.is_null() {
            DeleteObject(color);
        }
        if !mask.is_null() {
            DeleteObject(mask);
        }
        return LoadIconW(std::ptr::null_mut(), IDI_APPLICATION);
    }
    let info = ICONINFO {
        fIcon: 1,
        xHotspot: 0,
        yHotspot: 0,
        hbmMask: mask,
        hbmColor: color,
    };
    let icon = CreateIconIndirect(&info);
    DeleteObject(color);
    DeleteObject(mask);
    if icon.is_null() {
        LoadIconW(std::ptr::null_mut(), IDI_APPLICATION)
    } else {
        icon
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn copy_wide(dst: &mut [u16], s: &str) {
    let w: Vec<u16> = s.encode_utf16().collect();
    let n = w.len().min(dst.len().saturating_sub(1));
    dst[..n].copy_from_slice(&w[..n]);
    dst[n] = 0;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn icon_size_and_transparency() {
        let px = icon_rgba();
        assert_eq!(px.len(), (ICON_SIZE * ICON_SIZE * 4) as usize);
        // 左上角透明
        assert_eq!(px[3], 0);
        // 中心是蓝色圆形（非透明）
        let center = ((16 * ICON_SIZE + 16) * 4) as usize;
        assert_eq!(px[center + 3], 255);
    }

    #[test]
    fn copy_wide_nul_terminated() {
        let mut buf = [9u16; 8];
        copy_wide(&mut buf, "ab");
        assert_eq!(&buf[..3], &[97, 98, 0]);
    }
}
