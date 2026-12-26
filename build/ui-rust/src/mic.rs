//! 麦克风录音：winmm `waveIn*` 录 16kHz / 单声道 / 16bit PCM，写入内存 WAV。
//! 最长 30 秒，停止标志由 UI 置位。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime};
use windows_sys::Win32::Media::Audio::{
    waveInAddBuffer, waveInClose, waveInOpen, waveInPrepareHeader, waveInReset, waveInStart,
    waveInStop, waveInUnprepareHeader, HWAVEIN, WAVEFORMATEX, WAVEHDR, CALLBACK_NULL,
    WAVE_FORMAT_PCM, WAVE_MAPPER, WHDR_DONE,
};

pub const SAMPLE_RATE: u32 = 16_000;
pub const MAX_SECONDS: u64 = 30;
/// 语音能量门：整段录音 RMS 低于 -40 dBFS 视为没说话（-45 dBFS 房间底噪会被拦）。
pub const SPEECH_GATE_DBFS: f32 = -40.0;
pub const TEMP_WAV_PREFIX: &str = "charlie-voice-";
pub const STALE_TEMP_WAV_AGE: Duration = Duration::from_secs(24 * 3600);
const BUFFERS: usize = 4;
const BUF_MS: u32 = 200;
const SAMPLES_PER_BUF: usize = (SAMPLE_RATE as usize * BUF_MS as usize) / 1000;
const BUF_BYTES: usize = SAMPLES_PER_BUF * 2;

/// 录到 `stop` 置位或满 30 秒，返回完整 WAV 字节。
pub fn record_wav(stop: &AtomicBool) -> Result<Vec<u8>, String> {
    unsafe { record_inner(stop) }
}

unsafe fn record_inner(stop: &AtomicBool) -> Result<Vec<u8>, String> {
    let fmt = WAVEFORMATEX {
        wFormatTag: WAVE_FORMAT_PCM as u16,
        nChannels: 1,
        nSamplesPerSec: SAMPLE_RATE,
        nAvgBytesPerSec: SAMPLE_RATE * 2,
        nBlockAlign: 2,
        wBitsPerSample: 16,
        cbSize: 0,
    };
    let mut hwi: HWAVEIN = std::ptr::null_mut();
    let rc = waveInOpen(&mut hwi, WAVE_MAPPER, &fmt, 0, 0, CALLBACK_NULL);
    if rc != 0 {
        return Err(format!("打开麦克风失败（waveInOpen={rc}）"));
    }
    let hdr_size = std::mem::size_of::<WAVEHDR>() as u32;
    let result = (|| -> Result<Vec<u8>, String> {
        let mut bufs: Vec<Vec<i16>> = (0..BUFFERS).map(|_| vec![0i16; SAMPLES_PER_BUF]).collect();
        let mut hdrs: Vec<Box<WAVEHDR>> = (0..BUFFERS)
            .map(|_| {
                Box::new(WAVEHDR {
                    lpData: std::ptr::null_mut(),
                    dwBufferLength: 0,
                    dwBytesRecorded: 0,
                    dwUser: 0,
                    dwFlags: 0,
                    dwLoops: 0,
                    lpNext: std::ptr::null_mut(),
                    reserved: 0,
                })
            })
            .collect();
        let mut prepared = [false; BUFFERS];
        for i in 0..BUFFERS {
            let hdr = &mut *hdrs[i];
            hdr.lpData = bufs[i].as_mut_ptr() as *mut u8;
            hdr.dwBufferLength = BUF_BYTES as u32;
            let rc = waveInPrepareHeader(hwi, hdr, hdr_size);
            if rc != 0 {
                return Err(format!("准备录音缓冲失败（{rc}）"));
            }
            let rc = waveInAddBuffer(hwi, hdr, hdr_size);
            if rc != 0 {
                return Err(format!("挂录音缓冲失败（{rc}）"));
            }
            prepared[i] = true;
        }
        let rc = waveInStart(hwi);
        if rc != 0 {
            return Err(format!("开始录音失败（{rc}）"));
        }

        let deadline = Instant::now() + Duration::from_secs(MAX_SECONDS);
        let mut out: Vec<u8> = Vec::new();
        while !stop.load(Ordering::SeqCst) && Instant::now() < deadline {
            for i in 0..BUFFERS {
                if !prepared[i] {
                    continue;
                }
                let hdr = &mut *hdrs[i];
                if hdr.dwFlags & WHDR_DONE != 0 {
                    let n = (hdr.dwBytesRecorded as usize).min(BUF_BYTES);
                    if n > 0 {
                        out.extend_from_slice(std::slice::from_raw_parts(
                            bufs[i].as_ptr() as *const u8,
                            n,
                        ));
                    }
                    waveInUnprepareHeader(hwi, hdr, hdr_size);
                    hdr.dwFlags = 0;
                    hdr.dwBytesRecorded = 0;
                    prepared[i] = false;
                    if waveInPrepareHeader(hwi, hdr, hdr_size) == 0
                        && waveInAddBuffer(hwi, hdr, hdr_size) == 0
                    {
                        prepared[i] = true;
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(20));
        }

        waveInStop(hwi);
        waveInReset(hwi);
        // 等驱动把在途缓冲标成 DONE（最多 300ms），收完剩余数据。
        for _ in 0..30 {
            if (0..BUFFERS).all(|i| !prepared[i] || hdrs[i].dwFlags & WHDR_DONE != 0) {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        for i in 0..BUFFERS {
            if !prepared[i] {
                continue;
            }
            let hdr = &mut *hdrs[i];
            if hdr.dwFlags & WHDR_DONE != 0 {
                let n = (hdr.dwBytesRecorded as usize).min(BUF_BYTES);
                if n > 0 {
                    out.extend_from_slice(std::slice::from_raw_parts(
                        bufs[i].as_ptr() as *const u8,
                        n,
                    ));
                }
                waveInUnprepareHeader(hwi, hdr, hdr_size);
            }
        }
        Ok(wav_bytes(&out))
    })();
    waveInClose(hwi);
    result
}

/// 16kHz 单声道 16bit PCM → WAV。
pub fn wav_bytes(pcm: &[u8]) -> Vec<u8> {
    let data_len = pcm.len() as u32;
    let mut out = Vec::with_capacity(44 + pcm.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&SAMPLE_RATE.to_le_bytes());
    out.extend_from_slice(&(SAMPLE_RATE * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    out.extend_from_slice(pcm);
    out
}

/// 整段采样的 RMS 电平（dBFS，0 dBFS = 满幅 32768）。
pub fn rms_dbfs(samples: &[i16]) -> f32 {
    if samples.is_empty() {
        return f32::NEG_INFINITY;
    }
    let sum_sq: f64 = samples.iter().map(|&s| (s as f64) * (s as f64)).sum();
    let rms = (sum_sq / samples.len() as f64).sqrt();
    if rms <= 0.0 {
        f32::NEG_INFINITY
    } else {
        (20.0 * (rms / 32768.0).log10()) as f32
    }
}

/// 纯函数能量门：RMS 达到 `gate_dbfs`（含）才放行转写。
pub fn speech_rms_above_gate(samples: &[i16], gate_dbfs: f32) -> bool {
    rms_dbfs(samples) >= gate_dbfs
}

/// 16-bit PCM WAV 的 `data` 块 → i16 采样；格式不对返回 None。
pub fn wav_pcm_samples(wav: &[u8]) -> Option<Vec<i16>> {
    if wav.len() < 12 || &wav[0..4] != b"RIFF" || &wav[8..12] != b"WAVE" {
        return None;
    }
    let mut pos = 12usize;
    while pos + 8 <= wav.len() {
        let id = &wav[pos..pos + 4];
        let len = u32::from_le_bytes([wav[pos + 4], wav[pos + 5], wav[pos + 6], wav[pos + 7]]) as usize;
        let start = pos + 8;
        let end = start.saturating_add(len).min(wav.len());
        if id == b"data" {
            let bytes = &wav[start..end];
            let mut samples = Vec::with_capacity(bytes.len() / 2);
            let mut i = 0;
            while i + 2 <= bytes.len() {
                samples.push(i16::from_le_bytes([bytes[i], bytes[i + 1]]));
                i += 2;
            }
            return Some(samples);
        }
        pos = start.saturating_add(len).saturating_add(len & 1);
    }
    None
}

/// 按 WAV 内容判断有没有有效语音（解析失败按没有处理，不上传）。
pub fn wav_has_speech(wav: &[u8], gate_dbfs: f32) -> bool {
    match wav_pcm_samples(wav) {
        Some(samples) => speech_rms_above_gate(&samples, gate_dbfs),
        None => false,
    }
}

/// 录音临时文件（只放系统 temp 目录）。
pub fn temp_wav_path(id: u64) -> PathBuf {
    std::env::temp_dir().join(format!("{TEMP_WAV_PREFIX}{}-{id}.wav", std::process::id()))
}

pub fn write_temp_wav(id: u64, wav: &[u8]) -> Result<PathBuf, String> {
    let path = temp_wav_path(id);
    std::fs::write(&path, wav).map_err(|e| format!("写临时录音失败：{e}"))?;
    Ok(path)
}

pub fn remove_temp_wav(path: &Path) {
    let _ = std::fs::remove_file(path);
}

/// 删除临时目录里超过 `max_age` 的残留临时 WAV（只认自己前缀的 .wav）。
pub fn cleanup_stale_temp_wavs_in(dir: &Path, max_age: Duration, now: SystemTime) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !(name.starts_with(TEMP_WAV_PREFIX) && name.ends_with(".wav")) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let Ok(modified) = meta.modified() else { continue };
        let stale = now
            .duration_since(modified)
            .map(|age| age > max_age)
            .unwrap_or(false);
        if stale && std::fs::remove_file(entry.path()).is_ok() {
            removed += 1;
        }
    }
    removed
}

pub fn cleanup_stale_temp_wavs(max_age: Duration) -> usize {
    cleanup_stale_temp_wavs_in(&std::env::temp_dir(), max_age, SystemTime::now())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine_samples(seconds: f32, freq: f32, rms_dbfs_target: f32) -> Vec<i16> {
        let n = (SAMPLE_RATE as f32 * seconds) as usize;
        let rms = 32768.0_f32 * 10f32.powf(rms_dbfs_target / 20.0);
        let amp = rms * 2.0_f32.sqrt();
        (0..n)
            .map(|i| {
                let t = i as f32 / SAMPLE_RATE as f32;
                ((2.0 * std::f32::consts::PI * freq * t).sin() * amp)
                    .round()
                    .clamp(-32768.0, 32767.0) as i16
            })
            .collect()
    }

    /// 确定性伪随机白噪声，RMS 调到目标 dBFS（模拟房间底噪）。
    fn noise_samples(seconds: f32, rms_dbfs_target: f32, seed: u32) -> Vec<i16> {
        let n = (SAMPLE_RATE as f32 * seconds) as usize;
        let rms = 32768.0_f32 * 10f32.powf(rms_dbfs_target / 20.0);
        // 均匀分布 [-1,1] 的 RMS = 1/√3，所以幅度取 rms*√3。
        let amp = rms * 3.0_f32.sqrt();
        let mut x = seed;
        (0..n)
            .map(|_| {
                x = x.wrapping_mul(1664525).wrapping_add(1013904223);
                let u = (x as f32 / u32::MAX as f32) * 2.0 - 1.0;
                (u * amp).round().clamp(-32768.0, 32767.0) as i16
            })
            .collect()
    }

    #[test]
    fn wav_header_is_16k_mono_pcm() {
        let pcm = vec![0u8; 3200];
        let wav = wav_bytes(&pcm);
        assert_eq!(wav.len(), 44 + 3200);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(u32::from_le_bytes([wav[4], wav[5], wav[6], wav[7]]), 36 + 3200);
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(&wav[12..16], b"fmt ");
        assert_eq!(u16::from_le_bytes([wav[20], wav[21]]), 1);
        assert_eq!(u16::from_le_bytes([wav[22], wav[23]]), 1);
        assert_eq!(
            u32::from_le_bytes([wav[24], wav[25], wav[26], wav[27]]),
            SAMPLE_RATE
        );
        assert_eq!(u16::from_le_bytes([wav[34], wav[35]]), 16);
        assert_eq!(&wav[36..40], b"data");
        assert_eq!(
            u32::from_le_bytes([wav[40], wav[41], wav[42], wav[43]]),
            3200
        );
    }

    #[test]
    fn speech_above_gate_passes() {
        let speech = sine_samples(1.0, 440.0, -20.0);
        let dbfs = rms_dbfs(&speech);
        assert!(
            (dbfs - -20.0).abs() < 0.5,
            "合成语音 RMS 应约 -20 dBFS，实际 {dbfs}"
        );
        assert!(speech_rms_above_gate(&speech, SPEECH_GATE_DBFS));
        // WAV 走一遍解析，正常语音照样放行。
        let wav = wav_bytes(&pcm_bytes(&speech));
        assert!(wav_has_speech(&wav, SPEECH_GATE_DBFS));
    }

    #[test]
    fn room_noise_45dbfs_is_blocked() {
        let noise = noise_samples(2.0, -45.0, 0xC0FFEE);
        let dbfs = rms_dbfs(&noise);
        assert!(
            dbfs < -44.0 && dbfs > -46.0,
            "底噪 RMS 应约 -45 dBFS，实际 {dbfs}"
        );
        assert!(!speech_rms_above_gate(&noise, SPEECH_GATE_DBFS));
        let wav = wav_bytes(&pcm_bytes(&noise));
        assert!(!wav_has_speech(&wav, SPEECH_GATE_DBFS));
        // 静音（全 0）也拦。
        assert!(!speech_rms_above_gate(&vec![0i16; 1600], SPEECH_GATE_DBFS));
        assert!(!speech_rms_above_gate(&[], SPEECH_GATE_DBFS));
    }

    #[test]
    fn temp_wav_cleanup_removes_only_stale_own_files() {
        let dir = std::env::temp_dir().join(format!("charlie-mic-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let now = SystemTime::now();
        let old = now - Duration::from_secs(25 * 3600);
        let stale = dir.join(format!("{TEMP_WAV_PREFIX}999-1.wav"));
        let fresh = dir.join(format!("{TEMP_WAV_PREFIX}999-2.wav"));
        let other = dir.join("other-old.wav");
        for p in [&stale, &fresh, &other] {
            std::fs::write(p, b"RIFF").unwrap();
        }
        for p in [&stale, &other] {
            std::fs::File::options()
                .write(true)
                .open(p)
                .unwrap()
                .set_modified(old)
                .unwrap();
        }
        let removed = cleanup_stale_temp_wavs_in(&dir, STALE_TEMP_WAV_AGE, now);
        assert_eq!(removed, 1);
        assert!(!stale.exists());
        assert!(fresh.exists());
        assert!(other.exists(), "不是自己的临时文件不能删");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn pcm_bytes(samples: &[i16]) -> Vec<u8> {
        let mut out = Vec::with_capacity(samples.len() * 2);
        for s in samples {
            out.extend_from_slice(&s.to_le_bytes());
        }
        out
    }
}
