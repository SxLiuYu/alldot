//! 麦克风录音：winmm `waveIn*` 录 16kHz / 单声道 / 16bit PCM，写入内存 WAV。
//! 最长 30 秒，停止标志由 UI 置位。

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use windows_sys::Win32::Media::Audio::{
    waveInAddBuffer, waveInClose, waveInOpen, waveInPrepareHeader, waveInReset, waveInStart,
    waveInStop, waveInUnprepareHeader, HWAVEIN, WAVEFORMATEX, WAVEHDR, CALLBACK_NULL,
    WAVE_FORMAT_PCM, WAVE_MAPPER, WHDR_DONE,
};

pub const SAMPLE_RATE: u32 = 16_000;
pub const MAX_SECONDS: u64 = 30;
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
