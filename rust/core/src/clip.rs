//! Clipboard — port of desktop/ClipboardWatcher.cs semantics:
//! poll GetClipboardSequenceNumber every 300ms, report text/PNG (<=20 MB),
//! suppress the echo of data we set ourselves (signature match).

use serde_json::{json, Value};
use std::sync::Mutex;

pub trait Clipboard: Send + Sync {
    /// Current content as {kind: "text"|"image", data: utf8|base64-png} or {}.
    fn get(&self) -> Value;
    fn set(&self, kind: &str, data: &str) -> Result<(), String>;
}

// ---------------- Memory (tests / headless) ----------------

#[derive(Clone)]
pub struct MemoryClipboard {
    inner: std::sync::Arc<Mutex<(String, String)>>,
    /// Watcher callbacks invoked on push (simulated OS change).
    watchers: std::sync::Arc<Mutex<Vec<Box<dyn Fn(&str, &str) + Send + Sync>>>>,
}

impl MemoryClipboard {
    pub fn new() -> Self {
        MemoryClipboard {
            inner: std::sync::Arc::new(Mutex::new((String::new(), String::new()))),
            watchers: std::sync::Arc::new(Mutex::new(Vec::new())),
        }
    }
    pub fn content(&self) -> (String, String) {
        self.inner.lock().unwrap().clone()
    }
    /// Simulate an external clipboard change (does not go through set/suppress).
    pub fn push_external(&self, kind: &str, data: &str) {
        *self.inner.lock().unwrap() = (kind.to_string(), data.to_string());
        let ws = self.watchers.lock().unwrap();
        for w in ws.iter() {
            w(kind, data);
        }
    }
    pub fn on_change<F: Fn(&str, &str) + Send + Sync + 'static>(&self, f: F) {
        self.watchers.lock().unwrap().push(Box::new(f));
    }
}

impl Clipboard for MemoryClipboard {
    fn get(&self) -> Value {
        let (k, d) = self.content();
        if k.is_empty() {
            json!({"kind": "none", "data": ""})
        } else {
            json!({"kind": k, "data": d})
        }
    }
    fn set(&self, kind: &str, data: &str) -> Result<(), String> {
        *self.inner.lock().unwrap() = (kind.to_string(), data.to_string());
        Ok(())
    }
}

// ---------------- watcher core (testable, cross-platform) ----------------

/// Signature comparison for echo suppression — same idea as C#:
/// compare kind + data length + content.
pub fn clip_signature(kind: &str, data: &str) -> u64 {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::Hasher;
    let mut h = DefaultHasher::new();
    h.write(kind.as_bytes());
    h.write(b"|");
    h.write(data.as_bytes());
    h.finish()
}

pub const MAX_CLIP_BYTES: usize = 20 * 1024 * 1024;

// ---------------- Windows clipboard ----------------

#[cfg(windows)]
mod winclip {
    use super::*;
    use clipboard_win::{get_clipboard, set_clipboard, formats};
    use windows::Win32::System::DataExchange::GetClipboardSequenceNumber;

    pub fn seq() -> u32 {
        unsafe { GetClipboardSequenceNumber() }
    }

    pub struct WindowsClipboard {
        suppress: Mutex<Option<u64>>,
    }

    impl WindowsClipboard {
        pub fn new() -> Self {
            WindowsClipboard {
                suppress: Mutex::new(None),
            }
        }

        /// Read current clipboard; returns signature too for watcher.
        pub fn read(&self) -> (Option<u64>, Value) {
            // text first, then PNG image (as base64 PNG re-encoded from DIB)
            if let Ok(text) = get_clipboard::<String, _>(formats::Unicode) {
                if text.len() as u64 <= MAX_CLIP_BYTES as u64 {
                    return (Some(clip_signature("text", &text)), json!({"kind":"text","data":text}));
                }
            }
            if let Ok(dib) = get_clipboard::<Vec<u8>, _>(formats::Bitmap) {
                if let Some(png) = dib_to_png(&dib) {
                    if png.len() <= MAX_CLIP_BYTES {
                        use base64::Engine;
                        let b64 = base64::engine::general_purpose::STANDARD.encode(&png);
                        return (
                            Some(clip_signature("image", &b64)),
                            json!({"kind":"image","data":b64}),
                        );
                    }
                }
            }
            (None, json!({"kind": "none", "data": ""}))
        }

        pub fn suppress_sig(&self, sig: u64) {
            *self.suppress.lock().unwrap() = Some(sig);
        }
        pub fn is_suppressed(&self, sig: Option<u64>) -> bool {
            let mut g = self.suppress.lock().unwrap();
            match (*g, sig) {
                (Some(a), Some(b)) if a == b => {
                    *g = None; // consume once
                    true
                }
                _ => false,
            }
        }
    }

    impl Clipboard for WindowsClipboard {
        fn get(&self) -> Value {
            self.read().1
        }
        fn set(&self, kind: &str, data: &str) -> Result<(), String> {
            self.suppress_sig(clip_signature(kind, data));
            match kind {
                "image" => {
                    use base64::Engine;
                    let png = base64::engine::general_purpose::STANDARD
                        .decode(data)
                        .map_err(|e| e.to_string())?;
                    let dib = png_to_dib(&png).ok_or("image decode failed")?;
                    set_clipboard(formats::Bitmap, dib).map_err(|e| e.to_string())
                }
                _ => set_clipboard(formats::Unicode, data).map_err(|e| e.to_string()),
            }
        }
    }

    /// PNG -> CF_DIB (BITMAPINFOHEADER + BGRA pixel data).
    pub fn png_to_dib(png: &[u8]) -> Option<Vec<u8>> {
        let img = image::load_from_memory_with_format(png, image::ImageFormat::Png).ok()?;
        let rgba = img.to_rgba8();
        let (w, h) = rgba.dimensions();
        // 40-byte BITMAPINFOHEADER, BI_RGB, bottom-up
        let mut out = Vec::with_capacity(40 + (w * h * 4) as usize);
        out.extend_from_slice(&40u32.to_le_bytes());
        out.extend_from_slice(&(w as i32).to_le_bytes());
        out.extend_from_slice(&(h as i32).to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes()); // planes
        out.extend_from_slice(&32u16.to_le_bytes()); // bpp
        out.extend_from_slice(&0u32.to_le_bytes()); // BI_RGB
        out.extend_from_slice(&(w * h * 4).to_le_bytes());
        out.extend_from_slice(&0i32.to_le_bytes());
        out.extend_from_slice(&0i32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        // bottom-up rows, BGRA
        for y in (0..h).rev() {
            for x in 0..w {
                let p = rgba.get_pixel(x, y).0;
                out.extend_from_slice(&[p[2], p[1], p[0], p[3]]);
            }
        }
        Some(out)
    }

    /// CF_DIB -> PNG bytes.
    pub fn dib_to_png(dib: &[u8]) -> Option<Vec<u8>> {
        if dib.len() < 40 {
            return None;
        }
        let w = i32::from_le_bytes(dib[4..8].try_into().ok()?) as u32;
        let mut h = i32::from_le_bytes(dib[8..12].try_into().ok()?);
        let bpp = u16::from_le_bytes(dib[14..16].try_into().ok()?) as u32;
        let top_down = h < 0;
        h = h.abs();
        if w == 0 || h == 0 || (bpp != 24 && bpp != 32) {
            return None;
        }
        let (w, h) = (w as usize, h as usize);
        let bpp = bpp as usize / 8;
        let stride = ((w * bpp) + 3) & !3;
        let px = &dib[40..];
        if px.len() < stride * h {
            return None;
        }
        let mut rgba = image::RgbaImage::new(w as u32, h as u32);
        for y in 0..h {
            let src_y = if top_down { y } else { h - 1 - y };
            for x in 0..w {
                let o = src_y * stride + x * bpp;
                rgba.put_pixel(x as u32, y as u32, image::Rgba([px[o + 2], px[o + 1], px[o], 255]));
            }
        }
        let mut buf = std::io::Cursor::new(Vec::new());
        rgba.write_to(&mut buf, image::ImageFormat::Png).ok()?;
        Some(buf.into_inner())
    }

    /// Poll thread: on sequence change, read and report non-suppressed content.
    pub fn start_watcher<F: Fn(Value) + Send + 'static>(
        clip: std::sync::Arc<WindowsClipboard>,
        on_change: F,
        stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    ) {
        use std::sync::atomic::Ordering;
        std::thread::spawn(move || {
            let mut last = seq();
            while !stop.load(Ordering::SeqCst) {
                std::thread::sleep(std::time::Duration::from_millis(300));
                let s = seq();
                if s == last {
                    continue;
                }
                last = s;
                let (sig, content) = clip.read();
                if clip.is_suppressed(sig) {
                    continue;
                }
                if content["kind"].as_str().map(|k| k != "none").unwrap_or(false) {
                    on_change(content);
                }
            }
        });
    }

}

#[cfg(windows)]
pub use winclip::WindowsClipboard;
#[cfg(windows)]
pub use winclip::start_watcher;
