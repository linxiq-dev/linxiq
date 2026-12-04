//! Where this computer's pointer is and what it looks like, for the viewers: the picture carries no cursor (one drawn
//! into the video trails the viewer's own pointer by the whole round trip, and shows twice while they control). Each
//! viewer draws it itself: the one in control as its own pointer in this shape, the others over the picture where it is.
//!
//! The capture area is the display being streamed, in the same pixels the pointer is read in (Windows: physical pixels of
//! the virtual screen, the process being per-monitor DPI aware; macOS: points of the main display).
use serde_json::{json, Value};

/// The streamed display, where a position becomes a fraction of the picture.
#[derive(Clone, Copy, Debug)]
pub struct Area { pub x: f64, pub y: f64, pub width: f64, pub height: f64 }

/// The pointer as the viewers get it: a fraction of the picture, and whether it shows there.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Position { pub x: f64, pub y: f64, pub visible: bool }

impl Position {
    fn at(area: Area, x: f64, y: f64, showing: bool) -> Self {
        let (fx, fy) = ((x - area.x) / area.width.max(1.0), (y - area.y) / area.height.max(1.0));
        Position { x: fx.clamp(0.0, 1.0), y: fy.clamp(0.0, 1.0), visible: showing && (0.0..1.0).contains(&fx) && (0.0..1.0).contains(&fy) }
    }

    /// Moved enough to tell the viewers (a tenth of a pixel on a 4K display is not worth a message).
    pub fn differs(&self, other: &Position) -> bool {
        self.visible != other.visible || (self.x - other.x).abs() > 0.00005 || (self.y - other.y).abs() > 0.00005
    }

    pub fn message(&self) -> Value {
        json!({ "type": "pointer", "x": (self.x * 100_000.0).round() / 100_000.0, "y": (self.y * 100_000.0).round() / 100_000.0, "visible": self.visible })
    }
}

/// A cursor's picture: straight (not premultiplied) RGBA, top row first, and the point that clicks.
#[derive(Clone, Debug)]
pub struct Image { pub id: String, pub width: u32, pub height: u32, pub hot_x: u32, pub hot_y: u32, pub rgba: Vec<u8> }

impl Image {
    #[cfg_attr(not(windows), allow(dead_code))]
    fn new(width: u32, height: u32, hot_x: u32, hot_y: u32, rgba: Vec<u8>) -> Self {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        (width, height, hot_x, hot_y, &rgba).hash(&mut hasher);
        Image { id: format!("{:016x}", hasher.finish()), width, height, hot_x: hot_x.min(width.saturating_sub(1)), hot_y: hot_y.min(height.saturating_sub(1)), rgba }
    }
}

/// The cursor's shape: a CSS name for the system shapes ("custom" for an application's own, "none" while hidden), and
/// its picture when there is one. The picture goes out the first time its id is seen; after that its id is enough.
pub fn shape_message(name: &str, image: Option<&Image>, with_picture: bool) -> Value {
    let mut message = json!({ "type": "cursor", "shape": name });
    if let Some(image) = image {
        message["id"] = json!(image.id);
        message["w"] = json!(image.width);
        message["h"] = json!(image.height);
        message["hx"] = json!(image.hot_x);
        message["hy"] = json!(image.hot_y);
        if with_picture { message["rgba"] = json!(base64(&image.rgba)) }
    }
    message
}

/// Pictures larger than this (an accessibility size) go by name only: they would not fit one data channel message.
#[cfg_attr(not(windows), allow(dead_code))]
const MAX_SIDE: u32 = 96;

pub fn base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (u32::from(chunk[0]) << 16) | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8) | u32::from(*chunk.get(2).unwrap_or(&0));
        for (i, shift) in [18, 12, 6, 0].into_iter().enumerate() {
            out.push(if i <= chunk.len() { TABLE[(n >> shift & 63) as usize] as char } else { '=' });
        }
    }
    out
}

#[cfg(windows)]
mod platform {
    use super::{Area, Image, Position, MAX_SIDE};
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::ptr::null_mut;
    use windows_sys::Win32::Graphics::Gdi::{
        DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetCursorInfo, GetIconInfo, CURSORINFO, CURSOR_SHOWING, HCURSOR, ICONINFO};

    /// Reads the pointer and its shape, keeping each shape's picture (by its handle) so it is converted once.
    pub struct Reader { pictures: HashMap<usize, Option<Image>> }

    impl Reader {
        pub fn new() -> Self { Reader { pictures: HashMap::new() } }

        /// The position, the shape's name and its picture.
        pub fn read(&mut self, area: Area) -> Option<(Position, &'static str, Option<Image>)> {
            let mut info: CURSORINFO = unsafe { std::mem::zeroed() };
            info.cbSize = std::mem::size_of::<CURSORINFO>() as u32;
            if unsafe { GetCursorInfo(&mut info) } == 0 { return None }
            let showing = info.flags & CURSOR_SHOWING != 0 && !info.hCursor.is_null();
            let position = Position::at(area, f64::from(info.ptScreenPos.x), f64::from(info.ptScreenPos.y), showing);
            if !showing { return Some((position, "none", None)) }
            let name = crate::winput::shape_of(info.hCursor);
            if self.pictures.len() > 64 { self.pictures.clear() }
            let key = info.hCursor as usize;
            let picture = self.pictures.entry(key).or_insert_with(|| unsafe { picture(info.hCursor) }).clone();
            Some((position, if name == "default" && picture.is_some() && !crate::winput::is_arrow(info.hCursor) { "custom" } else { name }, picture))
        }
    }

    /// A 32-bit top-down copy of a bitmap's `rows` rows (BGRA).
    unsafe fn pixels(bitmap: HBITMAP, width: i32, rows: i32) -> Option<Vec<u8>> {
        let mut header: BITMAPINFO = std::mem::zeroed();
        header.bmiHeader = BITMAPINFOHEADER { biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: width, biHeight: -rows, biPlanes: 1,
            biBitCount: 32, biCompression: BI_RGB as u32, ..std::mem::zeroed() };
        let mut buffer = vec![0u8; (width * rows * 4) as usize];
        let dc = GetDC(null_mut());
        let copied = GetDIBits(dc, bitmap, 0, rows as u32, buffer.as_mut_ptr() as *mut c_void, &mut header, DIB_RGB_COLORS);
        ReleaseDC(null_mut(), dc);
        (copied == rows).then_some(buffer)
    }

    /// The cursor's picture as RGBA: a colour cursor with its alpha (or its mask where it has none), a monochrome one
    /// from its AND and XOR masks (the inverting parts drawn black).
    unsafe fn picture(cursor: HCURSOR) -> Option<Image> {
        let mut info: ICONINFO = std::mem::zeroed();
        if GetIconInfo(cursor, &mut info) == 0 { return None }
        let read = || -> Option<Image> {
            let mono = info.hbmColor.is_null();
            let mut bitmap: BITMAP = std::mem::zeroed();
            if GetObjectW(if mono { info.hbmMask } else { info.hbmColor }, std::mem::size_of::<BITMAP>() as i32, &mut bitmap as *mut _ as *mut c_void) == 0 { return None }
            let (width, height) = (bitmap.bmWidth, if mono { bitmap.bmHeight / 2 } else { bitmap.bmHeight });
            if width <= 0 || height <= 0 || width as u32 > MAX_SIDE || height as u32 > MAX_SIDE { return None }
            let count = (width * height) as usize;
            let mut rgba = vec![0u8; count * 4];
            if mono {
                let masks = pixels(info.hbmMask, width, height * 2)?;
                for i in 0..count {
                    let (and, xor) = (masks[i * 4] != 0, masks[(count + i) * 4] != 0);
                    let (value, alpha) = match (and, xor) { (true, false) => (0, 0), (false, true) => (255, 255), _ => (0, 255) };
                    rgba[i * 4..i * 4 + 4].copy_from_slice(&[value, value, value, alpha]);
                }
            } else {
                let color = pixels(info.hbmColor, width, height)?;
                let has_alpha = color.chunks_exact(4).any(|p| p[3] != 0);
                let mask = if has_alpha { None } else { Some(pixels(info.hbmMask, width, height)?) };
                for i in 0..count {
                    let alpha = match &mask { None => color[i * 4 + 3], Some(mask) => if mask[i * 4] == 0 { 255 } else { 0 } };
                    rgba[i * 4..i * 4 + 4].copy_from_slice(&[color[i * 4 + 2], color[i * 4 + 1], color[i * 4], alpha]);
                }
            }
            Some(Image::new(width as u32, height as u32, info.xHotspot, info.yHotspot, rgba))
        };
        let image = read();
        if !info.hbmColor.is_null() { DeleteObject(info.hbmColor); }
        if !info.hbmMask.is_null() { DeleteObject(info.hbmMask); }
        image
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{Area, Image, Position};
    use objc2_core_graphics::{CGDisplayBounds, CGEvent, CGMainDisplayID};

    /// The pointer over the main display (the one streamed). The shape is the system arrow: another application's
    /// cursor is not readable here.
    pub struct Reader;

    impl Reader {
        pub fn new() -> Self { Reader }
        pub fn read(&mut self, area: Area) -> Option<(Position, &'static str, Option<Image>)> {
            let event = CGEvent::new(None)?;
            let at = CGEvent::location(Some(&event));
            Some((Position::at(area, at.x, at.y, true), "default", None))
        }
    }

    /// The main display, in points (the pointer's units).
    pub fn main_display() -> Area {
        let bounds = CGDisplayBounds(CGMainDisplayID());
        Area { x: bounds.origin.x, y: bounds.origin.y, width: bounds.size.width, height: bounds.size.height }
    }
}

#[cfg(any(windows, target_os = "macos"))]
pub use platform::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn positions_are_fractions_of_the_streamed_display() {
        let area = Area { x: 1920.0, y: 0.0, width: 2560.0, height: 1440.0 };
        assert_eq!(Position::at(area, 3200.0, 720.0, true), Position { x: 0.5, y: 0.5, visible: true });
        // On the other display: not shown here, kept at the edge.
        assert_eq!(Position::at(area, 100.0, 720.0, true), Position { x: 0.0, y: 0.5, visible: false });
        assert!(!Position::at(area, 3200.0, 720.0, false).visible);
        assert!(!Position { x: 0.5, y: 0.5, visible: true }.differs(&Position { x: 0.50001, y: 0.5, visible: true }));
        assert!(Position { x: 0.5, y: 0.5, visible: true }.differs(&Position { x: 0.501, y: 0.5, visible: true }));
    }

    #[test]
    fn a_picture_goes_out_once_then_by_its_id() {
        let image = Image::new(2, 1, 0, 0, vec![255, 0, 0, 255, 0, 0, 0, 0]);
        let first = shape_message("custom", Some(&image), true);
        assert_eq!(first["rgba"], "/wAA/wAAAAA=");
        assert_eq!(first["w"], 2);
        assert!(shape_message("custom", Some(&image), false).get("rgba").is_none());
        assert_eq!(base64(b"Man"), "TWFu");
        assert_eq!(base64(b"Ma"), "TWE=");
    }
}
