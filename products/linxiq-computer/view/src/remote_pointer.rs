//! The remote computer's pointer, for a picture that carries none (dsh-screen 0.12+): the runtime's input channel says
//! where it is and what it looks like. In control, this window's own pointer takes its shape (no delay, one pointer);
//! watching, or when something there moved it (the person at that computer, an application), it is drawn over the
//! picture where it is.
use egui::{Color32, ColorImage, Pos2, Rect, Shape, Stroke, TextureHandle, TextureOptions, Vec2};
use egui_winit::winit::window::{CustomCursor, CustomCursorSource};
use serde_json::Value;
use std::collections::HashMap;
use std::time::{Duration, Instant};

/// How long after this window moved the remote pointer a position there is taken for that move.
const OWN_MOVE: Duration = Duration::from_millis(400);
/// How far (a fraction of the picture) the remote pointer is from this window's last move before it counts as moved there.
const MOVED_THERE: f32 = 0.004;

struct Picture { width: u32, height: u32, hot_x: u32, hot_y: u32, rgba: Vec<u8>, texture: Option<TextureHandle>, custom: Option<CustomCursor> }

#[derive(Default)]
pub struct RemotePointer {
    /// The remote picture has no cursor: draw it (init `pointer`).
    pub enabled: bool,
    at: Option<(f32, f32)>,
    visible: bool,
    id: Option<String>,
    pictures: HashMap<String, Picture>,
    /// This window's last move of the remote pointer while in control: when, and where (a fraction of the picture).
    own: Option<(Instant, f32, f32)>,
}

impl RemotePointer {
    /// `{ "type": "pointer", "x", "y", "visible" }`: true when it changed.
    pub fn position(&mut self, message: &Value) -> bool {
        let (Some(x), Some(y)) = (message["x"].as_f64(), message["y"].as_f64()) else { return false };
        let at = Some((x.clamp(0.0, 1.0) as f32, y.clamp(0.0, 1.0) as f32));
        let visible = message["visible"] == true;
        let changed = at != self.at || visible != self.visible;
        (self.at, self.visible) = (at, visible);
        changed
    }

    /// `{ "type": "cursor", "shape", "id"?, "w", "h", "hx", "hy", "rgba"? }`: the shape's picture is kept by its id.
    pub fn shape(&mut self, message: &Value) {
        self.id = message["id"].as_str().map(str::to_owned);
        let (Some(id), Some(rgba)) = (self.id.clone(), message["rgba"].as_str()) else { return };
        let side = |key: &str| message[key].as_u64().unwrap_or(0).min(256) as u32;
        let (width, height) = (side("w"), side("h"));
        let Some(rgba) = decode(rgba).filter(|bytes| width > 0 && height > 0 && bytes.len() == (width * height * 4) as usize) else { return };
        if self.pictures.len() >= 64 { self.pictures.clear() }
        self.pictures.insert(id, Picture { width, height, hot_x: side("hx"), hot_y: side("hy"), rgba, texture: None, custom: None });
    }

    /// The current shape's picture as a system cursor, when it has one and none was made yet (the event loop makes it).
    pub fn custom_source(&self) -> Option<(String, CustomCursorSource)> {
        let id = self.id.as_ref()?;
        let picture = self.pictures.get(id).filter(|picture| picture.custom.is_none())?;
        let source = CustomCursor::from_rgba(picture.rgba.clone(), picture.width as u16, picture.height as u16, picture.hot_x as u16, picture.hot_y as u16).ok()?;
        Some((id.clone(), source))
    }

    pub fn set_custom(&mut self, id: &str, cursor: CustomCursor) {
        if let Some(picture) = self.pictures.get_mut(id) { picture.custom = Some(cursor) }
    }

    /// The current shape as a system cursor, for this window's own pointer in control ("custom" shapes).
    pub fn custom(&self) -> Option<CustomCursor> { self.pictures.get(self.id.as_ref()?)?.custom.clone() }

    /// This window moved the remote pointer there (in control).
    pub fn moved_here(&mut self, x: f64, y: f64) { self.own = Some((Instant::now(), x as f32, y as f32)) }

    /// Whether it is drawn over the picture: watching; or in control when something there moved it away from this
    /// window's last move (the local pointer, in the remote shape, stands for it otherwise).
    fn shown(&self, control: bool) -> bool {
        let Some((x, y)) = self.at.filter(|_| self.enabled && self.visible) else { return false };
        if !control { return true }
        match self.own {
            Some((at, ox, oy)) => at.elapsed() > OWN_MOVE && ((x - ox).abs() > MOVED_THERE || (y - oy).abs() > MOVED_THERE),
            None => true,
        }
    }

    /// Draws it over the picture: `rect` the picture in the window (physical pixels), `frame` the picture's own size.
    pub fn paint(&mut self, ctx: &egui::Context, rect: (f32, f32, f32, f32), frame: (u32, u32), control: bool) {
        if !self.shown(control) { return }
        let Some((fx, fy)) = self.at else { return };
        let points = ctx.pixels_per_point();
        let tip = Pos2::new((rect.0 + fx * rect.2) / points, (rect.1 + fy * rect.3) / points);
        // The cursor scales with the picture (a remote pixel is this many of the window's), within readable bounds.
        let scale = (rect.2 / frame.0.max(1) as f32).clamp(0.6, 1.5) / points;
        let painter = ctx.layer_painter(egui::LayerId::new(egui::Order::Middle, egui::Id::unique("remote-pointer")));
        match self.id.as_ref().and_then(|id| self.pictures.get_mut(id)) {
            Some(picture) => {
                let texture = picture.texture.get_or_insert_with(|| ctx.load_texture("remote-cursor",
                    ColorImage::from_rgba_unmultiplied([picture.width as usize, picture.height as usize], &picture.rgba), TextureOptions::LINEAR));
                let size = Vec2::new(picture.width as f32, picture.height as f32) * scale * points;
                let size = size * (12.0 / size.x.max(size.y)).max(1.0);
                let hot = Vec2::new(picture.hot_x as f32, picture.hot_y as f32) * (size.x / picture.width as f32);
                painter.image(texture.id(), Rect::from_min_size(tip - hot, size), Rect::from_min_max(Pos2::ZERO, Pos2::new(1.0, 1.0)), Color32::WHITE);
            }
            // No picture (a Mac): the system arrow.
            None => {
                let size = (18.0 * scale * points).clamp(14.0, 26.0) / 18.0;
                let arrow: Vec<Pos2> = [(0.0, 0.0), (0.0, 16.0), (4.0, 12.5), (7.0, 18.5), (9.5, 17.5), (6.8, 11.5), (11.5, 11.5)]
                    .iter().map(|(x, y)| tip + Vec2::new(*x, *y) * size).collect();
                painter.add(Shape::convex_polygon(arrow, Color32::WHITE, Stroke::new(1.2, Color32::BLACK)));
            }
        }
    }
}

/// Standard base64 (the runtime's pictures).
fn decode(text: &str) -> Option<Vec<u8>> {
    let value = |c: u8| -> Option<u32> {
        Some(match c { b'A'..=b'Z' => c - b'A', b'a'..=b'z' => c - b'a' + 26, b'0'..=b'9' => c - b'0' + 52, b'+' => 62, b'/' => 63, _ => return None } as u32)
    };
    let bytes = text.trim_end_matches('=').as_bytes();
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    for chunk in bytes.chunks(4) {
        let mut n = 0u32;
        for (i, c) in chunk.iter().enumerate() { n |= value(*c)? << (18 - 6 * i) }
        out.extend_from_slice(&n.to_be_bytes()[1..chunk.len()]);
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn pictures_decode_and_the_pointer_shows_where_this_window_did_not_move_it() {
        assert_eq!(decode("TWFu").unwrap(), b"Man");
        assert_eq!(decode("TWE=").unwrap(), b"Ma");
        assert_eq!(decode("/wAA/wAAAAA=").unwrap(), vec![255, 0, 0, 255, 0, 0, 0, 0]);
        let mut pointer = RemotePointer { enabled: true, ..Default::default() };
        pointer.shape(&json!({ "type": "cursor", "shape": "custom", "id": "0123456789abcdef", "w": 2, "h": 1, "hx": 0, "hy": 0, "rgba": "/wAA/wAAAAA=" }));
        assert!(pointer.custom_source().is_some());
        assert!(pointer.position(&json!({ "type": "pointer", "x": 0.5, "y": 0.5, "visible": true })));
        assert!(!pointer.position(&json!({ "type": "pointer", "x": 0.5, "y": 0.5, "visible": true })));
        // Watching: drawn. In control, right after this window's own move there: not drawn.
        assert!(pointer.shown(false));
        pointer.moved_here(0.5, 0.5);
        assert!(!pointer.shown(true));
        // Something there moved it far from this window's last move, a while after: drawn.
        pointer.own = Some((Instant::now() - Duration::from_secs(1), 0.1, 0.1));
        assert!(pointer.shown(true));
        assert!(pointer.position(&json!({ "type": "pointer", "x": 0.5, "y": 0.5, "visible": false })));
        assert!(!pointer.shown(false));
    }
}
