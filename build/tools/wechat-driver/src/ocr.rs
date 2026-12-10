//! Windows WinRT OCR（zh-Hans-CN），只用于「发送前核对群标题」。
//! 实测要点：解码后必须 SoftwareBitmap::Convert 到 Bgra8，否则识别为空；
//! 小字号 UI 文本要 2 倍放大再识别。
use windows::Globalization::Language;
use windows::Graphics::Imaging::{BitmapDecoder, BitmapPixelFormat, SoftwareBitmap};
use windows::Media::Ocr::OcrEngine;
use windows::Storage::{FileAccessMode, StorageFile};
use windows::core::HSTRING;

/// 对磁盘上的 PNG 跑 OCR，返回识别文本。
pub fn ocr_png(path: &str) -> Result<String, String> {
    Ok(ocr_lines_png(path)?
        .into_iter()
        .map(|l| l.text)
        .collect::<Vec<_>>()
        .join("\n"))
}

/// 一行识别结果，边界为图像像素坐标。
pub struct LineBox {
    pub text: String,
    pub left: f64,
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
}

/// 对磁盘上的 PNG 跑 OCR，返回逐行文本与边界。
pub fn ocr_lines_png(path: &str) -> Result<Vec<LineBox>, String> {
    let lang = Language::CreateLanguage(&HSTRING::from("zh-Hans-CN")).map_err(|e| e.to_string())?;
    let engine =
        OcrEngine::TryCreateFromLanguage(&lang).map_err(|e| format!("OCR engine: {e}"))?;
    let file = StorageFile::GetFileFromPathAsync(&HSTRING::from(path))
        .map_err(|e| e.to_string())?
        .get()
        .map_err(|e| format!("open file: {e}"))?;
    let stream = file
        .OpenAsync(FileAccessMode::Read)
        .map_err(|e| e.to_string())?
        .get()
        .map_err(|e| format!("stream: {e}"))?;
    let decoder = BitmapDecoder::CreateAsync(&stream)
        .map_err(|e| e.to_string())?
        .get()
        .map_err(|e| format!("decoder: {e}"))?;
    let raw = decoder
        .GetSoftwareBitmapAsync()
        .map_err(|e| e.to_string())?
        .get()
        .map_err(|e| format!("bitmap: {e}"))?;
    let bitmap =
        SoftwareBitmap::Convert(&raw, BitmapPixelFormat::Bgra8).map_err(|e| e.to_string())?;
    let result = engine
        .RecognizeAsync(&bitmap)
        .map_err(|e| e.to_string())?
        .get()
        .map_err(|e| format!("ocr: {e}"))?;
    let mut out = Vec::new();
    if let Ok(lines) = result.Lines() {
        for line in lines {
            if let Ok(t) = line.Text() {
                // OcrLine 没有投影 BoundingRect，用词边界拼出行边界
                let (mut l, mut tp, mut r, mut b) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
                if let Ok(words) = line.Words() {
                    for word in words {
                        if let Ok(wb) = word.BoundingRect() {
                            l = l.min((wb.X as f64));
                            tp = tp.min((wb.Y as f64));
                            r = r.max((wb.X as f64) + (wb.Width as f64));
                            b = b.max((wb.Y as f64) + (wb.Height as f64));
                        }
                    }
                }
                if l > r {
                    continue;
                }
                out.push(LineBox {
                    text: t.to_string(),
                    left: l,
                    top: tp,
                    right: r,
                    bottom: b,
                });
            }
        }
    }
    Ok(out)
}
