//! The user's approved remote-session HUD. Geometry is independent of the desktop beneath it.
use super::graphics::{opacity, operator_color, Surface, Type, AMBER, CORAL, CYAN, ICE, MUTED, SOFT, WHITE};
use super::ops::Operator;
use super::{Mode, Model};
use crate::hud_layout::{Plate, Rail};

fn rect(x: f32, y: f32, w: f32, h: f32) -> Plate {
    Plate { x, y, w, h }
}

pub fn rail(
    surface: &mut Surface,
    layout: &Rail,
    model: &Model,
    hint: &str,
    nudged: bool,
    hover: Option<usize>,
    pressed: Option<&str>,
) {
    surface.clear();
    let state = layout.status;
    let attention = model.mode == Mode::Attention && !model.watch;
    let accent = if attention { AMBER } else { CYAN };
    surface.plate(state, accent, 215, 144);
    let compact = state.w < 168.0 || state.h < 40.0;
    let word_w = if compact { 57.0 } else { 78.0 };
    let head_h = if hint.is_empty() { state.h } else { state.h * 0.59 };
    surface.label(
        "linxiq",
        rect(state.x + state.bevel(), state.y, word_w, head_h),
        if compact { Type::Body } else { Type::Brand },
        WHITE,
        false,
    );
    let signal_x = state.x + state.bevel() + word_w + 7.0;
    let signal_y = state.y + head_h / 2.0;
    surface.dot(signal_x, signal_y, 5.0, opacity(accent, 54));
    surface.dot(signal_x, signal_y, 2.5, accent);
    surface.label(
        model.badge,
        rect(signal_x + 7.0, state.y, state.w - (signal_x - state.x) - 18.0, head_h),
        Type::Body,
        WHITE,
        false,
    );
    if !hint.is_empty() {
        surface.label(
            hint,
            rect(state.x + 10.0, state.y + head_h - 1.0, state.w - state.bevel() - 14.0, state.h - head_h),
            Type::Caption,
            if nudged { AMBER } else { SOFT },
            false,
        );
    }

    for (index, (button, cell)) in model.buttons.iter().zip(&layout.buttons).enumerate() {
        let busy = button.enabled && pressed == Some(button.action.as_str());
        let over = button.enabled && hover == Some(index);
        let end = button.action == "terminate";
        let ink = if !button.enabled {
            MUTED
        } else if end {
            CORAL
        } else {
            WHITE
        };
        let edge = if !button.enabled {
            MUTED
        } else if end {
            CORAL
        } else {
            ICE
        };
        surface.plate(
            *cell,
            edge,
            if over || busy {
                255
            } else if button.enabled {
                183
            } else {
                95
            },
            if over || busy {
                190
            } else if button.enabled {
                142
            } else {
                98
            },
        );
        let label = if busy { "处理中…" } else { button.label.as_str() };
        let icon = !busy && cell.w > if end { 92.0 } else { 62.0 };
        let group_w = if icon { 23.0 } else { 0.0 } + (label.chars().count() as f32 * 14.0 + 4.0);
        let x = cell.x + (cell.w - group_w).max(3.0) / 2.0;
        if icon {
            control_icon(surface, &button.action, &button.label, (x + 10.0, cell.y + cell.h / 2.0), ink);
        }
        let tx = if icon { x + 23.0 } else { cell.x };
        let tw = if icon { cell.x + cell.w - tx - 3.0 } else { cell.w };
        surface.label(label, rect(tx, cell.y, tw, cell.h), Type::Button, ink, !icon);
    }
    if !model.buttons.is_empty() {
        let y = layout.height - 4.0;
        let end = layout.buttons.last().unwrap();
        surface.line(
            &[(5.0, y - 5.0), (12.0, y), (end.x - 13.0, y), (end.x - 9.0, y - 3.0), (end.x - 2.0, y - 3.0)],
            opacity(CYAN, 135),
            1.0,
        );
        surface.line(
            &[(end.x + 5.0, y), (end.x + end.w - 13.0, y), (end.x + end.w - 7.0, y - 4.0)],
            opacity(CORAL, 137),
            1.0,
        );
    }
}

/// Each icon is vector geometry, including the two open halves of the disconnect link.
fn control_icon(s: &Surface, action: &str, label: &str, (x, y): (f32, f32), color: u32) {
    let stroke = 1.65;
    match (action, label) {
        ("interrupt", _) => s.line(
            &[
                (x - 6.5, y - 6.5),
                (x + 6.5, y - 6.5),
                (x + 6.5, y + 6.5),
                (x - 6.5, y + 6.5),
                (x - 6.5, y - 6.5),
            ],
            color,
            stroke,
        ),
        ("hold", _) => {
            for dx in [-3.7, 3.7] {
                s.line(&[(x + dx, y - 7.0), (x + dx, y + 7.0)], color, 2.05);
            }
        }
        ("handback", "继续") => {
            s.line(&[(x - 4.5, y - 7.0), (x + 7.0, y), (x - 4.5, y + 7.0), (x - 4.5, y - 7.0)], color, stroke)
        }
        ("handback", _) => {
            s.arc((x, y + 1.0), 6.0, -94.0, 287.0, color, stroke);
            s.line(&[(x - 3.6, y - 8.4), (x - 0.4, y - 4.8), (x + 3.3, y - 8.1)], color, stroke);
        }
        ("terminate", _) => {
            let rotate = |u: f32, v: f32| {
                (x + (u + v) * std::f32::consts::FRAC_1_SQRT_2, y + (v - u) * std::f32::consts::FRAC_1_SQRT_2)
            };
            for direction in [-1.0, 1.0] {
                let mut half = vec![rotate(direction * 1.0, -3.1)];
                for i in 0..=10 {
                    let rad = -std::f32::consts::FRAC_PI_2 + i as f32 * std::f32::consts::PI / 10.0;
                    half.push(rotate(direction * (5.0 + 3.1 * rad.cos()), 3.1 * rad.sin()));
                }
                half.push(rotate(direction * 1.0, 3.1));
                s.line(&half, color, stroke);
            }
            s.line(&[(x - 2.4, y - 2.4), (x + 2.4, y + 2.4)], color, stroke);
        }
        _ => {}
    }
}

pub fn rail_pulse(surface: &Surface, layout: &Rail, phase: f32) {
    let y = layout.height - 4.0;
    let x = 13.0 + phase * (layout.status.w - 33.0);
    surface.line(&[(x - 6.0, y), (x + 6.0, y)], opacity(CYAN, 85), 3.0);
    surface.line(&[(x - 3.0, y), (x + 4.0, y)], ICE, 1.2);
}

const RING: (f32, f32) = (49.0, 48.0);
fn polar(r: f32, degrees: f32) -> (f32, f32) {
    let (sin, cos) = degrees.to_radians().sin_cos();
    (RING.0 + r * cos, RING.1 + r * sin)
}

pub fn card(surface: &mut Surface, op: &Operator) {
    surface.clear();
    // A transparent three-plane dial. Luminance keylines keep the arcs visible on white documents.
    for (radius, start, sweep, weight, tint) in [
        (45.0, 146.0, 155.0, 0.8, CYAN),
        (38.0, -119.0, 81.0, 1.8, ICE),
        (38.0, 8.0, 124.0, 1.8, ICE),
        (33.5, 93.0, 129.0, 1.1, CYAN),
        (32.0, -82.0, 79.0, 1.0, SOFT),
    ] {
        surface.arc(RING, radius, start, sweep, 0xac102632, weight + 1.8);
        surface.arc(RING, radius, start, sweep, opacity(tint, 42), weight + 3.0);
        surface.arc(RING, radius, start, sweep, tint, weight);
    }
    for index in 0..36 {
        let angle = 148.0 + index as f32 * 4.7;
        let long = index % 5 == 0;
        surface.line(
            &[polar(if long { 41.0 } else { 43.0 }, angle), polar(45.0, angle)],
            opacity(ICE, if long { 225 } else { 135 }),
            0.85,
        );
    }
    for column in 0..3 {
        for row in 0..2 {
            surface.dot(24.0 + column as f32 * 2.8, 52.0 + row as f32 * 2.8, 0.85, opacity(ICE, 200));
        }
    }
    surface.line(&[(87.0, 45.0), (98.0, 45.0), (109.0, 30.0), (120.0, 30.0)], 0x98132734, 3.2);
    surface.line(&[(87.0, 45.0), (98.0, 45.0), (109.0, 30.0), (120.0, 30.0)], ICE, 1.1);

    let w = surface.width();
    let heading = rect(117.0, 14.0, w - 123.0, 27.0);
    let activity = rect(110.0, 44.0, w - 116.0, 25.0);
    surface.plate(heading, ICE, 207, 135);
    surface.plate(activity, CYAN, 153, 135);
    let (name, task) = op.title.split_once(" · ").unwrap_or((&op.title, ""));
    surface.label(
        name,
        rect(heading.x + 11.0, heading.y, heading.w - 23.0, heading.h),
        Type::Heading,
        WHITE,
        false,
    );
    surface.dot(heading.x + heading.w - 13.0, heading.y + heading.h / 2.0, 2.0, operator_color(op.color));
    surface.label(
        if task.is_empty() || op.waiting { &op.status } else { task },
        rect(activity.x + 10.0, activity.y, activity.w - 21.0, activity.h),
        Type::Body,
        if op.waiting { AMBER } else { WHITE },
        false,
    );

    // Existing location/step history is still visible when supplied by the runtime.
    let context = if !task.is_empty() && !op.status.is_empty() && !op.waiting {
        if op.place.is_empty() {
            op.status.clone()
        } else {
            format!("{} · {}", op.status, op.place)
        }
    } else {
        op.place.clone()
    };
    if !context.is_empty() || !op.recent.is_empty() {
        let r = rect(108.0, 74.0, w - 116.0, if op.recent.is_empty() { 16.0 } else { 30.0 });
        surface.plate(r, SOFT, 62, 137);
        surface.label(&context, rect(r.x + 7.0, r.y, r.w - 16.0, 16.0), Type::Caption, SOFT, false);
        if !op.recent.is_empty() {
            surface.label(
                &op.recent,
                rect(r.x + 7.0, r.y + 14.0, r.w - 16.0, 15.0),
                Type::Caption,
                SOFT,
                false,
            );
        }
    }
    for i in 0..4 {
        let x = 15.0 + i as f32 * 9.0;
        surface.line(&[(x, 96.0), (x + 6.0, 96.0)], opacity(CYAN, if op.quiet { 85 } else { 166 }), 1.5);
    }
}

pub fn scan(surface: &Surface, phase: f32) {
    let degrees = phase * 360.0 - 64.0;
    surface.arc(RING, 41.0, degrees - 26.0, 26.0, opacity(AMBER, 105), 3.0);
    surface.arc(RING, 41.0, degrees - 17.0, 17.0, AMBER, 1.0);
    let (x, y) = polar(41.0, degrees);
    surface.dot(x, y, 4.2, opacity(AMBER, 51));
    surface.dot(x, y, 2.1, AMBER);
}

pub fn badge(surface: &mut Surface, label: &str, color: [u8; 3], leftward: bool) {
    surface.clear();
    let (w, h) = (surface.width(), surface.height());
    let r = rect(if leftward { 1.0 } else { 22.0 }, 2.0, w - 24.0, h - 4.0);
    let lead = if leftward {
        [(w - 1.0, 1.0), (w - 12.0, h - 6.0), (r.x + r.w - 6.0, h - 6.0)]
    } else {
        [(1.0, 1.0), (13.0, h - 6.0), (r.x + 4.0, h - 6.0)]
    };
    surface.line(&lead, 0xa3132838, 2.8);
    surface.line(&lead, ICE, 1.1);
    surface.plate(r, CYAN, 200, 155);
    surface.label(label, rect(r.x + 6.0, r.y, r.w - 13.0, r.h), Type::Body, WHITE, true);
    surface.dot(r.x + 6.0, r.y + r.h - 4.0, 1.4, operator_color(color));
}

pub fn arrow(surface: &mut Surface, color: [u8; 3]) {
    surface.clear();
    let shape =
        [(3.0, 3.0), (25.0, 13.5), (16.0, 15.5), (22.0, 24.0), (18.5, 26.5), (12.5, 17.0), (9.3, 24.0)];
    surface.polygon(shape, opacity(operator_color(color), 45), 0xd3122939, 3.4);
    let mut boundary = shape.to_vec();
    boundary.push(shape[0]);
    surface.line(&boundary, ICE, 1.5);
}

pub fn corner(surface: &mut Surface, side: usize, color: [u8; 3]) {
    surface.clear();
    let (w, h) = (surface.width(), surface.height());
    let left = side % 2 == 0;
    let top = side < 2;
    let (x, y) = (if left { 2.0 } else { w - 2.0 }, if top { 2.0 } else { h - 2.0 });
    let points = [(if left { w - 1.0 } else { 1.0 }, y), (x, y), (x, if top { h - 1.0 } else { 1.0 })];
    surface.line(&points, 0xb11c3340, 3.3);
    surface.line(&points, CYAN, 2.1);
    surface.line(&points, ICE, 0.9);
    surface.dot(x, y, 1.0, operator_color(color));
}

pub fn ripple(surface: &mut Surface, t: f32) {
    surface.clear();
    let center = (surface.width() / 2.0, surface.height() / 2.0);
    let ease = 1.0 - (1.0 - t).powi(2);
    let radius = 6.0 + 24.0 * ease;
    let fade = (235.0 * (1.0 - t)) as u8;
    for start in [-168.0, -48.0, 72.0] {
        surface.arc(center, radius, start + t * 23.0, 65.0 - t * 17.0, opacity(0x102632, fade / 2), 3.1);
        surface.arc(center, radius, start + t * 23.0, 65.0 - t * 17.0, opacity(ICE, fade), 1.3);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hud::graphics::GraphicsRuntime;
    use crate::hud::Button;
    use std::io::Write;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::WindowsAndMessaging::*;

    // Capture the actual Windows pixels for visual QA. The test never puts a window on the user's desktop.
    fn capture(name: &str, surface: &mut Surface) {
        let Some(dir) = std::env::var_os("LINXIQ_HUD_RENDER_DIR") else { return };
        let (w, h) = (surface.dib.width as u16, surface.dib.height as u16);
        let mut header = [0u8; 18];
        header[2] = 2;
        header[12..14].copy_from_slice(&w.to_le_bytes());
        header[14..16].copy_from_slice(&h.to_le_bytes());
        header[16] = 32;
        header[17] = 0x28;
        let mut file = std::io::BufWriter::new(
            std::fs::File::create(std::path::Path::new(&dir).join(format!("{name}.tga"))).unwrap(),
        );
        file.write_all(&header).unwrap();
        if !name.starts_with("frame-") {
            std::fs::write(std::path::Path::new(&dir).join(format!("{name}.svg")), surface.svg()).unwrap();
        }
        for p in surface.pixels().chunks_exact(4) {
            let straight = |v: u8| {
                if p[3] == 0 {
                    0
                } else {
                    ((v as u16 * 255 + u16::from(p[3]) / 2) / u16::from(p[3])).min(255) as u8
                }
            };
            file.write_all(&[straight(p[0]), straight(p[1]), straight(p[2]), p[3]]).unwrap();
        }
    }

    #[test]
    fn native_pixels_have_transparent_gaps_legible_ink_and_a_reversible_scan() {
        unsafe {
            let _gdiplus = GraphicsRuntime::start().expect("GDI+");
            let scale = 1.5;
            let layout = Rail::new(1100.0, 4);
            let mut bar = Surface::new(
                (layout.width * scale).ceil() as i32,
                (layout.height * scale).ceil() as i32,
                scale,
            )
            .unwrap();
            let model = Model {
                mode: Mode::Agent,
                badge: "远控中",
                watch: true,
                running: true,
                buttons: [
                    ("停止", "interrupt", true),
                    ("暂停", "hold", true),
                    ("交还", "handback", false),
                    ("终止远控", "terminate", true),
                ]
                .into_iter()
                .map(|(label, action, enabled)| Button {
                    label: label.into(),
                    action: action.into(),
                    enabled,
                })
                .collect(),
                ..Default::default()
            };
            rail(&mut bar, &layout, &model, "停止或连按 3 次 Esc 接管", false, None, None);
            let base = bar.pixels().to_vec();
            assert_eq!(base[3], 0, "outside the rail");
            let width = bar.dib.width as usize;
            let alpha = |x: f32, y: f32| base[4 * ((y * scale) as usize * width + (x * scale) as usize) + 3];
            let last = layout.buttons.last().unwrap();
            assert_eq!(alpha(last.x - 7.0, last.y + last.h * 0.5), 0, "gap before terminate");
            assert!(base.chunks_exact(4).any(|p| p[3] >= 245 && p[0] > 220), "opaque light text/strokes");
            assert!(
                base.chunks_exact(4).filter(|p| p[3] > 90 && p[3] < 185).count() > 1000,
                "translucent plate interiors"
            );
            bar.remember();
            rail_pulse(&bar, &layout, 0.35);
            assert!(bar.pixels() != &base[..], "pulse should change pixels");
            capture("rail", &mut bar);
            bar.restore();
            assert!(bar.pixels() == &base[..], "restore must remove every pulse pixel");
            let hwnd = CreateWindowExW(
                WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                crate::hud::wide("STATIC").as_ptr(),
                null(),
                WS_POPUP,
                0,
                0,
                1,
                1,
                null_mut(),
                null_mut(),
                null_mut(),
                null(),
            );
            assert!(!hwnd.is_null());
            let presented = bar.present(hwnd, 18, 22, 255);
            let mut actual: RECT = std::mem::zeroed();
            GetWindowRect(hwnd, &mut actual);
            DestroyWindow(hwnd);
            assert!(presented);
            assert_eq!((actual.left, actual.top, actual.right - actual.left), (18, 22, bar.dib.width));

            let op = Operator {
                title: "Codex · 正在整理素材".into(),
                status: "正在选取照片".into(),
                color: [80, 207, 221],
                running: true,
                ..Default::default()
            };
            let mut card_layer = Surface::new(519, 154, scale).unwrap();
            card(&mut card_layer, &op);
            assert_eq!(card_layer.pixels()[4 * (72 * 519 + 74) + 3], 0, "dial center remains clear");
            card_layer.remember();
            scan(&card_layer, 0.07);
            capture("operator", &mut card_layer);
            let frame = card_layer.pixels().to_vec();
            card_layer.restore();
            scan(&card_layer, 0.56);
            assert!(frame != card_layer.pixels(), "scan must move");

            let mut pointer = Surface::new(48, 48, scale).unwrap();
            arrow(&mut pointer, op.color);
            capture("pointer", &mut pointer);
            let mut name = Surface::new(145, 40, scale).unwrap();
            badge(&mut name, "Codex", op.color, false);
            capture("label", &mut name);
            let mut pulse = Surface::new(102, 102, scale).unwrap();
            ripple(&mut pulse, 0.42);
            capture("click", &mut pulse);
            for side in 0..4 {
                let mut mark = Surface::new(26, 26, scale).unwrap();
                corner(&mut mark, side, op.color);
                capture(&format!("corner-{side}"), &mut mark);
            }
            if std::env::var_os("LINXIQ_HUD_RENDER_ANIMATION").is_some() {
                for index in 0..48 {
                    card_layer.restore();
                    scan(&card_layer, index as f32 / 48.0);
                    capture(&format!("frame-card-{index:02}"), &mut card_layer);
                    bar.restore();
                    rail_pulse(&bar, &layout, (index % 40) as f32 / 39.0);
                    capture(&format!("frame-rail-{index:02}"), &mut bar);
                    if index < 9 {
                        ripple(&mut pulse, (index as f32 * 0.0667 / 0.54).min(1.0));
                        capture(&format!("frame-click-{index:02}"), &mut pulse);
                    }
                }
                let stopped = Model {
                    mode: Mode::Attention,
                    badge: "已断开",
                    title: "已终止远程控制".into(),
                    ..Default::default()
                };
                let end_layout = Rail::new(1100.0, 0);
                let mut end = Surface::new(
                    (end_layout.width * scale).ceil() as i32,
                    (end_layout.height * scale).ceil() as i32,
                    scale,
                )
                .unwrap();
                rail(&mut end, &end_layout, &stopped, &stopped.title, false, None, None);
                capture("ended", &mut end);
            }
        }
    }
}
