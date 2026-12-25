//! 本机语音播报：拿到 mp3 base64 后用 Windows MCI（winmm）同步播放。
//! 不依赖浏览器/WebView。

use base64::Engine;

#[link(name = "winmm")]
extern "system" {
    fn mciSendStringW(
        lpstrCommand: *const u16,
        lpstrReturnString: *mut u16,
        uReturnLength: u32,
        hwndCallback: *mut core::ffi::c_void,
    ) -> u32;
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn mci(cmd: &str) -> Result<(), String> {
    let w = wide(cmd);
    let rc = unsafe { mciSendStringW(w.as_ptr(), std::ptr::null_mut(), 0, std::ptr::null_mut()) };
    if rc == 0 {
        Ok(())
    } else {
        Err(format!("mci {rc}"))
    }
}

pub fn play_mp3_bytes(bytes: &[u8]) -> Result<(), String> {
    let dir = std::env::temp_dir().join("charlie-rust-voice");
    std::fs::create_dir_all(&dir).map_err(|e| format!("建临时目录失败：{e}"))?;
    let path = dir.join(format!("voice-{}.mp3", std::process::id()));
    std::fs::write(&path, bytes).map_err(|e| format!("写临时 mp3 失败：{e}"))?;
    let path_str = path.to_string_lossy().replace('"', "");
    let _ = mci("close chvoice");
    let result = (|| -> Result<(), String> {
        mci(&format!("open \"{path_str}\" type mpegvideo alias chvoice"))?;
        mci("play chvoice wait")?;
        Ok(())
    })();
    let _ = mci("close chvoice");
    let _ = std::fs::remove_file(&path);
    result
}

pub fn play_base64(b64: &str) -> Result<(), String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("音频解码失败：{e}"))?;
    play_mp3_bytes(&bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wide_nul_terminated() {
        let w = wide("ab");
        assert_eq!(w, vec![97, 98, 0]);
    }

    #[test]
    fn bad_base64_errors() {
        assert!(play_base64("!!!not-base64!!!").is_err());
    }
}
