//! What linxiq draws on a Windows screen while somebody works here (栖): the pill in the corner, each Agent's dot with its
//! name, a frame around what it works on. Colours and sizes: look.rs.
use super::graphics::{opacity, operator_color, Surface, Type};
use super::{Mode, Model};
use crate::hud_layout::{Pill, Plate};
use crate::look;

/// The colours of the surroundings: the pill and the names are white, or dark where Windows is.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Tone { pub card: u32, pub ink: u32, pub quiet: u32, pub soft: u32, pub over: u32, pub bad: u32 }
pub fn tone(dark: bool) -> Tone {
    let c = operator_color;
    if dark { Tone { card: c(look::DARK_CARD), ink: c(look::DARK_INK), quiet: c(look::DARK_QUIET), soft: c(look::DARK_SOFT), over: c(look::DARK_OVER), bad: c(look::DARK_BAD) } }
    else { Tone { card: c(look::LIGHT_CARD), ink: c(look::LIGHT_INK), quiet: c(look::LIGHT_QUIET), soft: c(look::LIGHT_SOFT), over: c(look::LIGHT_OVER), bad: c(look::LIGHT_BAD) } }
}
/// A soft shadow under a round plate.
fn shadow(surface: &Surface, plate: Plate, radius: f32) {
    for (by, alpha) in [(5.0, 10), (3.0, 16), (1.5, 24), (0.5, 34)] {
        let p = plate.grown(by);
        surface.rounded(Plate { y: p.y + 2.0, ..p }, radius + by, opacity(0x1b2a4a, alpha), 0, 0.0);
    }
}
/// An Agent's dot: its colour, a white rim around it. `turn` (0–1): a step runs, an arc goes round.
pub fn dot(surface: &Surface, (x, y): (f32, f32), radius: f32, color: [u8; 3], rim: f32, turn: Option<f32>) {
    if rim > 0.0 { surface.dot(x, y, radius + rim, 0xffffffff) }
    surface.dot(x, y, radius, operator_color(color));
    if let Some(turn) = turn { surface.arc((x, y), radius + rim + 2.5, turn * 360.0, 110.0, operator_color(color), 1.8) }
}

pub struct Press<'a> { pub hover: Option<usize>, pub busy: Option<&'a str> }
pub fn pill(surface: &mut Surface, layout: &Pill, model: &Model, hint: &str, dark: bool, press: Press, turn: Option<f32>) {
    surface.clear();
    let t = tone(dark);
    let plate = layout.plate;
    shadow(surface, plate, plate.h / 2.0);
    surface.rounded(plate, plate.h / 2.0, t.card, opacity(t.quiet, 60), 0.6);
    // Yours to do, or you at work: your own colour. Else the Agent's.
    let color = if model.mode == Mode::Attention && !model.watch { look::PERSON } else { model.color };
    dot(surface, layout.dot, 6.0, color, 0.0, turn);
    surface.label(&model.title, layout.title, Type::Button, t.ink, false);
    if layout.detail.w > 0.0 { surface.label(hint, layout.detail, Type::Body, t.quiet, false) }
    for (i, (plate, button)) in layout.buttons.iter().zip(&model.buttons).enumerate() {
        let busy = button.enabled && press.busy == Some(button.action.as_str());
        let ends = button.action == "terminate" || button.action == "assistEnd";
        surface.rounded(*plate, plate.h / 2.0, if button.enabled && (busy || press.hover == Some(i)) { t.over } else { t.soft }, 0, 0.0);
        surface.label(if busy { "…" } else { &button.label }, *plate, Type::Body, if !button.enabled { opacity(t.quiet, 130) } else if ends { t.bad } else { t.ink }, true);
    }
}

/// An Agent's cursor: its dot where it acts.
pub fn cursor(surface: &mut Surface, color: [u8; 3]) {
    surface.clear();
    let (x, y) = (surface.width() / 2.0, surface.height() / 2.0);
    for (by, alpha) in [(4.0, 14), (2.0, 26)] { surface.dot(x, y + 1.0, 10.5 + by, opacity(0x1b2a4a, alpha)) }
    dot(surface, (x, y), 8.0, color, 2.6, None);
}
/// … and its name beside it.
pub fn badge(surface: &mut Surface, label: &str, dark: bool) {
    surface.clear();
    let t = tone(dark);
    let plate = Plate { x: 5.0, y: 4.0, w: surface.width() - 10.0, h: surface.height() - 10.0 };
    shadow(surface, plate, plate.h / 2.0);
    surface.rounded(plate, plate.h / 2.0, t.card, opacity(t.quiet, 60), 0.6);
    surface.label(label, plate, Type::Body, t.ink, true);
}
/// What it works on, or with: one corner of the frame around it.
pub fn corner(surface: &mut Surface, side: usize, color: [u8; 3]) {
    surface.clear();
    let (w, h) = (surface.width(), surface.height());
    let (left, top) = (side % 2 == 0, side < 2);
    let (x, y) = (if left { 3.0 } else { w - 3.0 }, if top { 3.0 } else { h - 3.0 });
    let r = 8.0_f32.min(w - 4.0).min(h - 4.0).max(1.0);
    let (dx, dy) = (if left { 1.0 } else { -1.0 }, if top { 1.0 } else { -1.0 });
    // Along the edge, round the corner, along the other.
    let mut points = vec![(if left { w - 2.0 } else { 2.0 }, y)];
    for i in 0..=8 { let a = std::f32::consts::FRAC_PI_2 * i as f32 / 8.0; points.push((x + dx * r * (1.0 - a.sin()), y + dy * r * (1.0 - a.cos()))); }
    points.push((x, if top { h - 2.0 } else { 2.0 }));
    surface.line(&points, 0xffffffff, 4.6);
    surface.line(&points, operator_color(color), 2.6);
}
/// Once, where it clicked.
pub fn ripple(surface: &mut Surface, t: f32, color: [u8; 3]) {
    surface.clear();
    let center = (surface.width() / 2.0, surface.height() / 2.0);
    let ease = 1.0 - (1.0 - t).powi(3);
    surface.arc(center, 10.0 + 16.0 * ease, 0.0, 360.0, opacity(operator_color(color), (200.0 * (1.0 - t)) as u8), 2.4);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hud::graphics::GraphicsRuntime;
    use crate::hud::Button;
    use std::io::Write;

    /// The actual Windows pixels as a TGA, for a look (LINXIQ_HUD_RENDER_DIR).
    fn capture(name: &str, surface: &mut Surface) {
        let Some(dir) = std::env::var_os("LINXIQ_HUD_RENDER_DIR") else { return };
        let (w, h) = (surface.dib.width as u16, surface.dib.height as u16);
        let mut header = [0u8; 18];
        header[2] = 2;
        header[12..14].copy_from_slice(&w.to_le_bytes());
        header[14..16].copy_from_slice(&h.to_le_bytes());
        header[16] = 32;
        header[17] = 0x28;
        let mut file = std::io::BufWriter::new(std::fs::File::create(std::path::Path::new(&dir).join(format!("{name}.tga"))).unwrap());
        file.write_all(&header).unwrap();
        for p in surface.pixels().chunks_exact(4) {
            let straight = |v: u8| if p[3] == 0 { 0 } else { ((v as u16 * 255 + u16::from(p[3]) / 2) / u16::from(p[3])).min(255) as u8 };
            file.write_all(&[straight(p[0]), straight(p[1]), straight(p[2]), p[3]]).unwrap();
        }
    }

    #[test]
    fn the_prompt_is_one_pill_and_nothing_else_is_drawn() {
        unsafe {
            let _gdiplus = GraphicsRuntime::start().expect("GDI+");
            let scale = 1.5;
            let button = |label: &str, action: &str| Button { label: label.into(), action: action.into(), enabled: true };
            let model = Model { mode: Mode::Agent, title: "Claude Code 正在操作这台电脑".into(), detail: "正在：运行命令 · dir".into(), buttons: vec![button("接管", "interrupt"), button("结束远控", "terminate")], color: [139, 92, 246], ..Default::default() };
            let labels: Vec<&str> = model.buttons.iter().map(|b| b.label.as_str()).collect();
            let layout = Pill::new(Plate { x: 0.0, y: 0.0, w: 900.0, h: 140.0 }, &model.title, &model.detail, &labels);
            for dark in [false, true] {
                let mut surface = Surface::new((900.0 * scale) as i32, (140.0 * scale) as i32, scale).unwrap();
                pill(&mut surface, &layout, &model, &model.detail, dark, Press { hover: Some(0), busy: None }, Some(0.2));
                let pixels = surface.pixels().to_vec();
                let width = surface.dib.width as usize;
                let at = |x: f32, y: f32| { let i = 4 * ((y * scale) as usize * width + (x * scale) as usize); [pixels[i], pixels[i + 1], pixels[i + 2], pixels[i + 3]] };
                let p = layout.plate;
                assert_eq!(at(p.x + p.w / 2.0, p.y + 3.0)[3], 255, "the pill is solid: words are read on any desktop");
                assert_eq!(at(p.x + p.w / 2.0, p.y + 3.0)[0] > 128, !dark);
                assert_eq!(at(p.x + p.w + 30.0, p.y + p.h / 2.0)[3], 0, "nothing beside it");
                let dot = at(layout.dot.0, layout.dot.1);
                assert!(dot[0] > 200 && dot[1] < 120, "the Agent's own colour: {dot:?}");
                capture(if dark { "pill-dark" } else { "pill" }, &mut surface);
            }
            let mut one = Surface::new(60, 60, scale).unwrap();
            cursor(&mut one, [61, 107, 255]);
            capture("cursor", &mut one);
            let mut name = Surface::new(150, 52, scale).unwrap();
            badge(&mut name, "Codex", false);
            capture("name", &mut name);
            for side in 0..4 { let mut mark = Surface::new(36, 36, scale).unwrap(); corner(&mut mark, side, [61, 107, 255]); capture(&format!("corner-{side}"), &mut mark); }
        }
    }
}
