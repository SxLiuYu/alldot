//! Background capture and input for the same HWND used by the Python reader.
use super::pixels::Pixels;
use std::{ptr, sync::Once, thread::sleep, time::Duration};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HWND, LPARAM, POINT, RECT},
    Graphics::{Dwm::DwmFlush, Gdi::*},
    Storage::Xps::PrintWindow,
    System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
    },
    UI::{
        HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext},
        WindowsAndMessaging::*,
    },
};

pub type WindowId = isize;
type Result<T> = std::result::Result<T, &'static str>;

fn wait(ms: u64) {
    sleep(Duration::from_millis(ms));
}

pub fn physical_dpi() {
    static DPI: Once = Once::new();
    DPI.call_once(|| {
        // SAFETY: a documented predefined context and no output pointers.
        unsafe {
            SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        }
    });
}

fn process_name(hwnd: HWND) -> String {
    let mut pid = 0;
    // SAFETY: the process handle is opened for a name query and closed on every successful open.
    unsafe {
        GetWindowThreadProcessId(hwnd, &mut pid);
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return String::new();
        }
        let mut buffer = vec![0u16; 32768];
        let mut size = buffer.len() as u32;
        let ok = QueryFullProcessImageNameW(process, 0, buffer.as_mut_ptr(), &mut size);
        CloseHandle(process);
        if ok == 0 {
            return String::new();
        }
        let path = String::from_utf16_lossy(&buffer[..size as usize]);
        path.rsplit('\\').next().unwrap_or_default().to_lowercase()
    }
}

#[derive(Default)]
struct Enumeration {
    popup_class: Option<&'static str>,
    windows: Vec<(i64, WindowId)>,
}

unsafe extern "system" fn visit(hwnd: HWND, context: LPARAM) -> i32 {
    // SAFETY: EnumWindows calls synchronously with the live Enumeration supplied below.
    let list = unsafe { &mut *(context as *mut Enumeration) };
    let mut name = [0u16; 256];
    if let Some(class) = list.popup_class {
        // SAFETY: name is a valid fixed-size output buffer, hwnd belongs to this callback.
        let len = unsafe {
            if IsWindowVisible(hwnd) == 0 {
                return 1;
            }
            GetClassNameW(hwnd, name.as_mut_ptr(), 64)
        };
        if String::from_utf16_lossy(&name[..len as usize]) == class
            && matches!(process_name(hwnd).as_str(), "weixin.exe" | "wechat.exe")
        {
            list.windows.push((0, hwnd as WindowId));
        }
    } else {
        // SAFETY: all output storage is owned by this call.
        let len = unsafe { GetWindowTextW(hwnd, name.as_mut_ptr(), 256) };
        let title = String::from_utf16_lossy(&name[..len as usize]);
        // 微信 4.x：主窗标题「微信」，进程 weixin.exe；3.x 是 wechat.exe
        if (title == "微信" || title.eq_ignore_ascii_case("weixin"))
            && unsafe { GetWindow(hwnd, GW_OWNER) }.is_null()
            && matches!(process_name(hwnd).as_str(), "weixin.exe" | "wechat.exe")
        {
            let mut rect = RECT::default();
            unsafe {
                GetWindowRect(hwnd, &mut rect);
            }
            list.windows.push((
                i64::from(rect.right - rect.left) * i64::from(rect.bottom - rect.top),
                hwnd as WindowId,
            ));
        }
    }
    1
}

fn enumerate(popup_class: Option<&'static str>) -> Vec<(i64, WindowId)> {
    let mut list = Enumeration {
        popup_class,
        ..Default::default()
    };
    // SAFETY: the callback uses list only while this synchronous call is active.
    unsafe {
        EnumWindows(Some(visit), (&mut list as *mut Enumeration) as LPARAM);
    }
    list.windows
}

pub fn find_main_window() -> Result<WindowId> {
    enumerate(None)
        .into_iter()
        .max()
        .map(|(_, h)| h)
        .ok_or("WECOM_NOT_RUNNING")
}

pub fn preview_windows() -> Vec<WindowId> {
    enumerate(Some("ImagePreview"))
        .into_iter()
        .map(|(_, h)| h)
        .collect()
}

pub fn record_windows() -> Vec<WindowId> {
    enumerate(Some("ForwardMessageWnd"))
        .into_iter()
        .map(|(_, h)| h)
        .collect()
}

pub fn scroll_info(window: WindowId) -> Option<((i32, i32, u32), i32)> {
    let mut info = SCROLLINFO {
        cbSize: std::mem::size_of::<SCROLLINFO>() as u32,
        fMask: SIF_RANGE | SIF_PAGE | SIF_POS,
        ..SCROLLINFO::default()
    };
    // SAFETY: this query writes only to the initialized output structure.
    let ok = unsafe { GetScrollInfo(window as HWND, SB_VERT, &mut info) };
    (ok != 0
        && info.nPage > 0
        && i64::from(info.nPage) < i64::from(info.nMax) - i64::from(info.nMin) + 1)
        .then_some(((info.nMin, info.nMax, info.nPage), info.nPos))
}

pub fn close_window(window: WindowId) {
    // SAFETY: PostMessage validates the HWND and the integer WM_CLOSE has no pointer payload.
    unsafe {
        PostMessageW(window as HWND, WM_CLOSE, 0, 0);
    }
}

struct CaptureResources {
    hwnd: HWND,
    dc: HDC,
    memory: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
}
impl Drop for CaptureResources {
    fn drop(&mut self) {
        // SAFETY: handles are acquired only by capture(); the old selection is restored before deletion.
        unsafe {
            if !self.previous.is_null() {
                SelectObject(self.memory, self.previous);
            }
            if !self.bitmap.is_null() {
                DeleteObject(self.bitmap);
            }
            if !self.memory.is_null() {
                DeleteDC(self.memory);
            }
            if !self.dc.is_null() {
                ReleaseDC(self.hwnd, self.dc);
            }
        }
    }
}

pub struct Frame {
    pub window: WindowId,
    pub pixels: Pixels,
}

pub struct Window {
    cached: Option<WindowId>,
    fixed: bool,
}

impl Default for Window {
    fn default() -> Self {
        Self::new()
    }
}

impl Window {
    pub fn new() -> Self {
        physical_dpi();
        Self {
            cached: None,
            fixed: false,
        }
    }

    /// Bind to a particular window. Used for offscreen verification and explicit window capture.
    pub fn fixed(window: WindowId) -> Self {
        physical_dpi();
        Self {
            cached: Some(window),
            fixed: true,
        }
    }

    fn handle(&mut self) -> Result<HWND> {
        // SAFETY: IsWindow accepts an arbitrary numeric window handle.
        if let Some(h) = self.cached
            && unsafe { IsWindow(h as HWND) } != 0
        {
            return Ok(h as HWND);
        }
        if self.fixed {
            return Err("WECOM_NOT_RUNNING");
        }
        let h = find_main_window()?;
        self.cached = Some(h);
        Ok(h as HWND)
    }

    pub fn ensure_visible(&mut self) -> Result<WindowId> {
        let hwnd = self.handle()?;
        // SAFETY: read-only queries and nonactivating restore on the selected window.
        unsafe {
            if IsIconic(hwnd) != 0 || IsWindowVisible(hwnd) == 0 {
                ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                wait(800);
            }
        }
        Ok(hwnd as WindowId)
    }

    pub fn capture(&mut self) -> Result<Frame> {
        let id = self.ensure_visible()?;
        let hwnd = id as HWND;
        let mut rect = RECT::default();
        // SAFETY: all Win32 outputs point at initialized storage; the GDI handles are released by Drop.
        unsafe {
            if IsHungAppWindow(hwnd) != 0 {
                return Err("WECOM_NOT_RESPONDING");
            }
            GetWindowRect(hwnd, &mut rect);
            let (w, h) = (rect.right - rect.left, rect.bottom - rect.top);
            if w < 300 || h < 300 {
                return Err("WECOM_WINDOW_TOO_SMALL");
            }
            let dc = GetWindowDC(hwnd);
            let mut res = CaptureResources {
                hwnd,
                dc,
                memory: ptr::null_mut(),
                bitmap: ptr::null_mut(),
                previous: ptr::null_mut(),
            };
            if dc.is_null() {
                return Err("GET_WINDOW_DC_FAILED");
            }
            res.memory = CreateCompatibleDC(dc);
            res.bitmap = CreateCompatibleBitmap(dc, w, h);
            if res.memory.is_null() || res.bitmap.is_null() {
                return Err("CREATE_DC_FAILED");
            }
            res.previous = SelectObject(res.memory, res.bitmap);
            DwmFlush();
            // 实测（2026-12-09）：窗口非前台时 PW_RENDERFULLCONTENT 会失败（返回 0）。
            // 先原位重试，仍失败则短暂激活窗口再试，截完立刻把前台还给原窗口——
            // 用户只会看到一瞬间的焦点切换，企微不会留在最前面。
            let mut painted = PrintWindow(hwnd, res.memory, 2);
            let mut how = "flag2";
            if painted == 0 {
                let prev = GetForegroundWindow();
                let _ = SetForegroundWindow(hwnd);
                wait(250);
                DwmFlush();
                painted = PrintWindow(hwnd, res.memory, 2);
                how = "flag2-activate";
                if !prev.is_null() && prev != hwnd {
                    let _ = SetForegroundWindow(prev);
                }
            }
            if painted == 0 {
                painted = PrintWindow(hwnd, res.memory, 0);
                how = "flag0";
            }
            eprintln!("dbg paint={how}");
            if painted == 0 {
                return Err("PRINTWINDOW_BOTH_FAILED");
            }
            let mut info = BITMAPINFO::default();
            info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
            info.bmiHeader.biWidth = w;
            info.bmiHeader.biHeight = -h;
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            let size = (w as usize)
                .checked_mul(h as usize)
                .and_then(|s| s.checked_mul(4))
                .ok_or("CAPTURE_PIXELS_UNAVAILABLE")?;
            let mut dib = vec![0u8; size];
            SelectObject(res.memory, res.previous);
            res.previous = ptr::null_mut();
            if GetDIBits(
                res.memory,
                res.bitmap,
                0,
                h as u32,
                dib.as_mut_ptr().cast(),
                &mut info,
                DIB_RGB_COLORS,
            ) != h
            {
                return Err("CAPTURE_PIXELS_UNAVAILABLE");
            }
            let mut client = RECT::default();
            GetClientRect(hwnd, &mut client);
            Ok(Frame {
                window: id,
                pixels: Pixels::from_bgrx(
                    &dib,
                    w as usize,
                    h as usize,
                    (client.right, client.bottom),
                )?,
            })
        }
    }

    fn post(&mut self, message: u32, wparam: usize, lparam: isize) -> Result<()> {
        let hwnd = self.handle()?;
        // SAFETY: all message parameters here are numeric and contain no pointers.
        if unsafe { PostMessageW(hwnd, message, wparam, lparam) } == 0 {
            Err("POST_MESSAGE_FAILED")
        } else {
            Ok(())
        }
    }

    pub fn click(&mut self, frame: &Frame, point: (f64, f64), double: bool) -> Result<()> {
        let lp = frame.pixels.click_lparam(point);
        self.post(WM_MOUSEMOVE, 0, lp)?;
        wait(20);
        self.post(WM_LBUTTONDOWN, 1, lp)?;
        wait(30);
        self.post(WM_LBUTTONUP, 0, lp)?;
        if double {
            wait(50);
            self.post(WM_LBUTTONDBLCLK, 1, lp)?;
            wait(30);
            self.post(WM_LBUTTONUP, 0, lp)?;
        }
        wait(250);
        Ok(())
    }

    pub fn type_text(&mut self, text: &str) -> Result<()> {
        for (i, unit) in text
            .replace("\r\n", "\n")
            .replace('\n', "\u{2028}")
            .encode_utf16()
            .enumerate()
        {
            self.post(WM_CHAR, usize::from(unit), 1)?;
            if i % 32 == 31 {
                wait(10);
            }
        }
        wait(300);
        Ok(())
    }

    pub fn key(&mut self, name: &str, times: usize) -> Result<()> {
        let code = match name {
            "enter" => 0x0d,
            "back" => 8,
            "delete" => 0x2e,
            "end" => 0x23,
            "home" => 0x24,
            "escape" => 0x1b,
            "down" => 0x28,
            _ => return Err("UNKNOWN_KEY"),
        };
        for i in 0..times {
            self.post(WM_KEYDOWN, code, 1)?;
            self.post(WM_KEYUP, code, 0xc0000001)?;
            if i % 25 == 24 {
                wait(10);
            }
        }
        wait(150);
        Ok(())
    }

    pub fn scroll(&mut self, frame: &Frame, point: (f64, f64), notches: i32) -> Result<bool> {
        let hwnd = self.handle()?;
        let mut pt = POINT {
            x: (point.0 * frame.pixels.scale_x) as i32,
            y: (point.1 * frame.pixels.scale_y) as i32,
        };
        // SAFETY: the point and per-message result live until the synchronous calls return.
        unsafe {
            ClientToScreen(hwnd, &mut pt);
        }
        let lp = (((pt.y as u32 & 0xffff) << 16) | (pt.x as u32 & 0xffff)) as isize;
        let wp = ((if notches > 0 { 120i32 } else { -120 }) as u32 & 0xffff) << 16;
        let mut all = true;
        for _ in 0..notches.unsigned_abs() {
            let mut result = 0;
            if unsafe {
                SendMessageTimeoutW(
                    hwnd,
                    WM_MOUSEWHEEL,
                    wp as usize,
                    lp,
                    SMTO_ABORTIFHUNG,
                    1000,
                    &mut result,
                )
            } == 0
            {
                all = false;
            }
            wait(50);
        }
        wait(400);
        Ok(all)
    }
}
