//! `--selftest`：不开窗口，检查账本可读、网关 18789 与桥 8799 可达。
//! 输出只有 PASS/FAIL 和数字，不打印任何令牌。

use crate::db;
use std::io::Write;
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;
use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
use windows_sys::Win32::Storage::FileSystem::{GetFileType, FILE_TYPE_UNKNOWN};
use windows_sys::Win32::System::Console::{
    AttachConsole, GetStdHandle, ATTACH_PARENT_PROCESS, STD_OUTPUT_HANDLE,
};

const GATEWAY_PORT: u16 = 18789;
const VOICE_PORT: u16 = 8799;
const TIMEOUT: Duration = Duration::from_secs(2);

pub fn run() -> i32 {
    let mut lines: Vec<String> = Vec::new();
    let mut ok = true;

    match check_ledger() {
        Ok(detail) => lines.push(format!("PASS ledger_overview  {detail}")),
        Err(e) => {
            ok = false;
            lines.push(format!("FAIL ledger_overview  {e}"));
        }
    }
    for (name, port) in [("gateway_18789", GATEWAY_PORT), ("bridge_8799", VOICE_PORT)] {
        match check_tcp(port) {
            Ok(detail) => lines.push(format!("PASS {name}  {detail}")),
            Err(e) => {
                ok = false;
                lines.push(format!("FAIL {name}  {e}"));
            }
        }
    }
    emit(&format!("{}\r\n", lines.join("\r\n")));
    if ok {
        0
    } else {
        1
    }
}

fn check_ledger() -> Result<String, String> {
    let db = db::Db::open()?;
    let ov = db.overview();
    if ov.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return Err("overview 没返回 ok=true".into());
    }
    let pending = ov
        .get("pendingApprovals")
        .and_then(|v| v.as_i64())
        .unwrap_or(-1);
    let spend = ov.get("spendToday").and_then(|v| v.as_i64()).unwrap_or(-1);
    Ok(format!(
        "pending_approvals={pending} spend_today_tokens={spend}"
    ))
}

fn check_tcp(port: u16) -> Result<String, String> {
    let addr: SocketAddr = format!("127.0.0.1:{port}")
        .parse()
        .map_err(|e| format!("地址不对：{e}"))?;
    match TcpStream::connect_timeout(&addr, TIMEOUT) {
        Ok(_) => Ok("tcp connect ok".to_string()),
        Err(e) => Err(format!("连不上 127.0.0.1:{port}：{e}")),
    }
}

/// release 版是 windows 子系统，没有自带控制台：先看继承来的 stdout，无效就附到父进程控制台写 CONOUT$。
fn emit(text: &str) {
    let bytes = text.as_bytes();
    unsafe {
        let h = GetStdHandle(STD_OUTPUT_HANDLE);
        if !h.is_null() && h != INVALID_HANDLE_VALUE && GetFileType(h) != FILE_TYPE_UNKNOWN {
            let mut out = std::io::stdout();
            let _ = out.write_all(bytes);
            let _ = out.flush();
            return;
        }
        let _ = AttachConsole(ATTACH_PARENT_PROCESS);
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().write(true).open("CONOUT$") {
        let _ = f.write_all(bytes);
        let _ = f.flush();
        return;
    }
    let mut out = std::io::stdout();
    let _ = out.write_all(bytes);
    let _ = out.flush();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_port_accepts_connection() {
        // 选一个临时监听端口，确认检查逻辑本身是通的（不依赖本机服务在跑）。
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(check_tcp(port).is_ok());
    }
}
