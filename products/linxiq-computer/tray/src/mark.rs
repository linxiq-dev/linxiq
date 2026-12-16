//! The tray's picture: linxiq's mark (an L with a dot perched on its foot, brand/README.md), drawn at the size the
//! menu bar or the notification area shows. The dot tells the state. Same shapes as brand/make-icons.py, on its
//! 16-unit grid, as distances (smooth edges at any size, the inner corner filleted).

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mark {
    /// Online, nobody there: the brand colours (macOS: a template in the menu bar's own colour).
    Online,
    /// Starting, offline, reconnecting, paused: grey, the dot a ring (macOS: a template).
    Idle,
    /// Someone watches the screen or assists: a ring around the dot.
    Watched,
    /// A person or an Agent operates this computer: the dot large, the L behind it pale.
    Busy,
    /// Signed out, to sign in again, the runtime not running: grey with a red dot.
    Alert,
}

impl Mark {
    /// The menu bar of macOS draws a template in its own colour (black or white); the other states keep theirs.
    pub fn template(self) -> bool {
        cfg!(target_os = "macos") && matches!(self, Mark::Online | Mark::Idle)
    }
}

const BLUE: [f32; 3] = [61.0, 107.0, 255.0];
const TEAL: [f32; 3] = [21.0, 184.0, 212.0];
const GREY: [f32; 3] = [142.0, 148.0, 158.0];
const RED: [f32; 3] = [235.0, 64.0, 70.0];
const DOT: (f32, f32, f32) = (11.0, 6.5, 2.75);
/// The ring's width (Idle), in grid units: about a pixel at 16 px.
const RING: f32 = 1.2;
/// How pale the L gets while somebody is at work: the dot is what counts then.
const BEHIND: f32 = 0.42;

fn rounded_box(p: (f32, f32), center: (f32, f32), half: (f32, f32), radius: f32) -> f32 {
    let q = ((p.0 - center.0).abs() - half.0 + radius, (p.1 - center.1).abs() - half.1 + radius);
    let outside = (q.0.max(0.0).powi(2) + q.1.max(0.0).powi(2)).sqrt();
    outside + q.0.max(q.1).min(0.0) - radius
}

/// The L: the bar (x 2–6, y 1–15) and the foot (x 2–15, y 11–15), ends and the outer corner round, joined with a
/// fillet inside.
fn l_shape(p: (f32, f32)) -> f32 {
    let bar = rounded_box(p, (4.0, 8.0), (2.0, 7.0), 2.0);
    let foot = rounded_box(p, (8.5, 13.0), (6.5, 2.0), 2.0);
    let k = 1.0;
    let h = (0.5 + 0.5 * (foot - bar) / k).clamp(0.0, 1.0);
    foot + (bar - foot) * h - k * h * (1.0 - h)
}

fn dot(p: (f32, f32), mark: Mark) -> f32 {
    let from = ((p.0 - DOT.0).powi(2) + (p.1 - DOT.1).powi(2)).sqrt();
    let d = from - DOT.2;
    match mark {
        Mark::Idle => (d + RING / 2.0).abs() - RING / 2.0,
        Mark::Busy => from - 4.1,
        Mark::Watched => (from - 2.0).min((from - 3.9).abs() - 0.6),
        _ => d,
    }
}

fn mix(a: [f32; 3], b: [f32; 3], t: f32) -> [f32; 3] {
    [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
}

/// The mark as straight (not premultiplied) RGBA, `size` pixels square; a template in black.
pub fn rgba(mark: Mark, size: u32, template: bool) -> Vec<u8> {
    let scale = size as f32 / 16.0;
    let mut out = vec![0u8; (size * size * 4) as usize];
    for y in 0..size {
        for x in 0..size {
            let p = ((x as f32 + 0.5) / scale, (y as f32 + 0.5) / scale);
            // Coverage from the distance in pixels: a one-pixel ramp across the edge.
            let cover = |d: f32| (0.5 - d * scale).clamp(0.0, 1.0);
            let l = cover(l_shape(p));
            let d = cover(dot(p, mark));
            let l = if mark == Mark::Busy { l * BEHIND * (1.0 - d) } else { l };
            let alpha = (l + d).min(1.0);
            if alpha <= 0.0 { continue }
            // The brand runs along the diagonal, top left to bottom right. (Orange is the person's own colour: look.js.)
            let t = (((p.0 - 2.0) + (p.1 - 1.0)) / 27.0).clamp(0.0, 1.0);
            let (l_color, dot_color) = if template { ([0.0; 3], [0.0; 3]) } else {
                match mark {
                    Mark::Online | Mark::Watched | Mark::Busy => (mix(BLUE, TEAL, t), mix(BLUE, TEAL, t)),
                    Mark::Idle => (GREY, GREY),
                    Mark::Alert => (GREY, RED),
                }
            };
            let color = mix(l_color, dot_color, d / (l + d));
            let i = ((y * size + x) * 4) as usize;
            out[i..i + 3].copy_from_slice(&[color[0].round() as u8, color[1].round() as u8, color[2].round() as u8]);
            out[i + 3] = (alpha * 255.0).round() as u8;
        }
    }
    out
}

/// The size to draw: the menu bar shows 18 points (36 pixels on a Retina screen); the notification area 16 pixels at
/// 100 %, more at higher scales.
pub fn size() -> u32 {
    #[cfg(windows)]
    {
        let dpi = unsafe { windows_sys::Win32::UI::HiDpi::GetDpiForSystem() }.max(96);
        (16 * dpi + 48) / 96
    }
    #[cfg(not(windows))]
    { 36 }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_mark_fills_its_grid_and_the_ring_is_hollow() {
        let picture = rgba(Mark::Online, 16, false);
        let alpha = |x: u32, y: u32| picture[((y * 16 + x) * 4 + 3) as usize];
        assert_eq!(alpha(3, 8), 255, "the bar");
        assert_eq!(alpha(10, 13), 255, "the foot");
        assert_eq!(alpha(10, 6), 255, "the dot");
        assert_eq!(alpha(0, 0), 0);
        assert_eq!(alpha(7, 2), 0, "beside the bar, above the dot");
        let ring = rgba(Mark::Idle, 16, false);
        assert_eq!(ring[((6 * 16 + 10) * 4 + 3) as usize], 0, "the ring's middle is empty");
    }

    /// `LINXIQ_MARK_PREVIEW=<folder> cargo test mark_preview -- --ignored`: every state at the tray's sizes, as raw
    /// RGBA (brand/make-icons.py --tray-sheet turns them into a sheet).
    #[test]
    #[ignore = "writes the tray pictures for review"]
    fn mark_preview() {
        let Some(folder) = std::env::var_os("LINXIQ_MARK_PREVIEW") else { return };
        for (mark, name) in [(Mark::Online, "online"), (Mark::Idle, "idle"), (Mark::Watched, "watched"), (Mark::Busy, "busy"), (Mark::Alert, "alert")] {
            for size in [16, 20, 24, 32, 36] {
                std::fs::write(std::path::Path::new(&folder).join(format!("{name}-{size}.rgba")), rgba(mark, size, false)).unwrap();
            }
            std::fs::write(std::path::Path::new(&folder).join(format!("{name}-36-template.rgba")), rgba(mark, 36, matches!(mark, Mark::Online | Mark::Idle))).unwrap();
        }
    }
}
