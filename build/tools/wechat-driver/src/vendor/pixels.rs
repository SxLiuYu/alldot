//! Pixel conversion and mouse mapping used by both the Win32 capture and archived-frame replay.
pub struct Pixels {
    pub rgb: Vec<u8>,
    pub width: usize,
    pub height: usize,
    pub scale_x: f64,
    pub scale_y: f64,
}

impl Pixels {
    pub fn from_bgrx(
        bytes: &[u8],
        width: usize,
        height: usize,
        client: (i32, i32),
    ) -> Result<Self, &'static str> {
        if width < 300 || height < 300 {
            return Err("WECOM_WINDOW_TOO_SMALL");
        }
        if width.checked_mul(height).and_then(|n| n.checked_mul(4)) != Some(bytes.len()) {
            return Err("CAPTURE_PIXELS_UNAVAILABLE");
        }
        let mut min_x = width;
        let mut max_x = 0;
        let mut min_y = height;
        let mut max_y = 0;
        for (y, row) in bytes.chunks_exact(width * 4).enumerate() {
            let mut any = false;
            for (x, p) in row.chunks_exact(4).enumerate() {
                if p[0] != 0 || p[1] != 0 || p[2] != 0 {
                    min_x = min_x.min(x);
                    max_x = max_x.max(x + 1);
                    any = true;
                }
            }
            if any {
                min_y = min_y.min(y);
                max_y = y + 1;
            }
        }
        if max_x.saturating_sub(min_x) < 300 || max_y.saturating_sub(min_y) < 300 {
            return Err("CAPTURE_BLANK");
        }
        let mut rgb = Vec::with_capacity(max_x * max_y * 3);
        for row in bytes.chunks_exact(width * 4).take(max_y) {
            for p in row[..max_x * 4].chunks_exact(4) {
                rgb.extend_from_slice(&[p[2], p[1], p[0]]);
            }
        }
        Ok(Self {
            rgb,
            width: max_x,
            height: max_y,
            scale_x: client.0 as f64 / max_x as f64,
            scale_y: client.1 as f64 / max_y as f64,
        })
    }

    pub fn click_lparam(&self, point: (f64, f64)) -> isize {
        let x = (point.0 * self.scale_x)
            .round_ties_even()
            .clamp(0.0, 32767.0) as isize;
        let y = (point.1 * self.scale_y)
            .round_ties_even()
            .clamp(0.0, 32767.0) as isize;
        (y << 16) | x
    }
}
