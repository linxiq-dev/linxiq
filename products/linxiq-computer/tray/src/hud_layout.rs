//! Where the parts of the prompt lie, in logical coordinates: the L along the left and the lower edge of the screen, and the
//! pill in its corner (who is at work and what, the owner's buttons). Painting and hit testing use the same plates, on
//! Windows and on a Mac.
#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct Plate { pub x: f32, pub y: f32, pub w: f32, pub h: f32 }

impl Plate {
    pub fn rounded_contains(self, x: f32, y: f32, radius: f32) -> bool {
        if x < self.x || x >= self.x + self.w || y < self.y || y >= self.y + self.h { return false; }
        let r = radius.min(self.w * 0.5).min(self.h * 0.5);
        let dx = x - x.clamp(self.x + r, self.x + self.w - r);
        let dy = y - y.clamp(self.y + r, self.y + self.h - r);
        dx * dx + dy * dy <= r * r
    }
    pub fn grown(self, by: f32) -> Plate { Plate { x: self.x - by, y: self.y - by, w: self.w + 2.0 * by, h: self.h + 2.0 * by } }
}

/// How wide a line of 13 px letters is, near enough to lay it out: Chinese is as wide as high, the rest a good half.
pub fn letters(text: &str) -> f32 { text.chars().map(|c| if c as u32 >= 0x2e80 { 13.6 } else if c == ' ' { 4.0 } else { 7.7 }).sum() }

/// The pill in the corner: its plate, the dot, where the words go, the buttons.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Pill { pub plate: Plate, pub dot: (f32, f32), pub title: Plate, pub detail: Plate, pub buttons: Vec<Plate> }

pub const PILL: f32 = 42.0;
const BUTTON: f32 = 30.0;
/// Between the pill and the edges of the work area.
const LEFT: f32 = 26.0;
const BELOW: f32 = 24.0;

impl Pill {
    /// In a work area at `work`: as wide as its words, held to the area; where there is too little room the detail gives way.
    pub fn new(work: Plate, title: &str, detail: &str, buttons: &[&str]) -> Pill {
        let most = (work.w - 2.0 * LEFT).clamp(1.0, 860.0);
        let widths: Vec<f32> = buttons.iter().map(|b| letters(b) + 26.0).collect();
        let row = widths.iter().sum::<f32>() + 6.0 * widths.len() as f32;
        let lead = 38.0;
        let room = (most - lead - row - 14.0).max(1.0);
        let title_w = (letters(title) + 6.0).min(room);
        let detail_w = if detail.is_empty() { 0.0 } else { (letters(detail) + 6.0).min(room - title_w - 10.0).max(0.0) };
        let detail_w = if detail_w < 40.0 { 0.0 } else { detail_w };
        let words = title_w + if detail_w > 0.0 { detail_w + 10.0 } else { 0.0 };
        let w = (lead + words + if widths.is_empty() { 18.0 } else { 10.0 + row }).min(most);
        let (x, y) = (work.x + LEFT.min((work.w - w).max(0.0) / 2.0), work.y + (work.h - PILL - BELOW).max(0.0));
        let mut left = x + w - row;
        let buttons = widths.iter().map(|&bw| { let plate = Plate { x: left, y: y + (PILL - BUTTON) / 2.0, w: bw, h: BUTTON }; left += bw + 6.0; plate }).collect();
        Pill { plate: Plate { x, y, w, h: PILL }, dot: (x + 22.0, y + PILL / 2.0), title: Plate { x: x + lead, y, w: title_w, h: PILL },
            detail: Plate { x: x + lead + title_w + 10.0, y, w: detail_w, h: PILL }, buttons }
    }
}

/// The L: how far a point of a screen `size` large is from the middle of its line, and how far along it (0 the upper end, 1
/// the right end): down the left edge, round the lower left corner, along the lower edge. Logical coordinates.
pub const LINE: f32 = 7.0;
const BEND: f32 = 24.0;
pub fn branch((x, y): (f32, f32), (w, h): (f32, f32)) -> (f32, f32) {
    let half = LINE / 2.0;
    let (left, low) = (half, h - half);
    let center = (left + BEND, low - BEND);
    let off = if x < center.0 && y > center.1 { ((x - center.0).hypot(y - center.1) - BEND).abs() }
        else if y <= center.1 { if y < half { (x - left).hypot(y - half) } else { (x - left).abs() } }
        else if x > w - half { (x - (w - half)).hypot(y - low) } else { (y - low).abs() };
    let off = if y <= center.1 && x >= center.0 { off.min((y - low).abs()) } else { off };
    (off, ((x * w + y * h) / (w * w + h * h)).clamp(0.0, 1.0))
}
/// The parts of a screen (x, y, w, h) the L runs through: the left edge, the corner, the lower edge. Windows this size show it.
pub fn strips((w, h): (f32, f32)) -> [Plate; 3] {
    let (t, c) = (LINE + 1.0, BEND + LINE + 1.0);
    [Plate { x: 0.0, y: 0.0, w: t, h: h - c }, Plate { x: 0.0, y: h - c, w: c, h: c }, Plate { x: c, y: h - t, w: w - c, h: t }]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_pill_stays_in_its_corner_with_its_buttons_inside() {
        for work in [Plate { x: 0.0, y: 0.0, w: 1920.0, h: 1032.0 }, Plate { x: 0.0, y: 48.0, w: 1920.0, h: 1032.0 }, Plate { x: 48.0, y: 0.0, w: 1872.0, h: 1080.0 }, Plate { x: 0.0, y: 0.0, w: 420.0, h: 300.0 }] {
            for (title, detail, buttons) in [("Claude Code 正在操作这台电脑", "正在：运行命令 · cargo build --release", &["接管", "交还给 AI", "结束远控"][..]), ("有人正在查看桌面", "", &["结束远控"][..]), ("已终止远程控制", "", &[][..])] {
                let pill = Pill::new(work, title, detail, buttons);
                assert!(pill.plate.x >= work.x && pill.plate.x + pill.plate.w <= work.x + work.w + 0.1, "{pill:?}");
                assert!(pill.plate.y + pill.plate.h <= work.y + work.h);
                assert_eq!(pill.buttons.len(), buttons.len());
                let mut from = pill.title.x + pill.title.w;
                for button in &pill.buttons { assert!(button.x + 0.1 >= from || work.w < 500.0, "{pill:?}"); assert!(button.x + button.w <= pill.plate.x + pill.plate.w); from = button.x + button.w; }
            }
        }
    }

    #[test]
    fn the_branch_runs_down_the_left_edge_and_along_the_lower_one() {
        let screen = (1920.0, 1080.0);
        for (at, on) in [((3.5, 300.0), true), ((3.5, 1040.0), true), ((10.5, 1069.5), true), ((960.0, 1076.5), true), ((1915.0, 1076.5), true), ((960.0, 540.0), false), ((1916.0, 300.0), false), ((960.0, 3.0), false), ((1.0, 1079.0), false)] {
            assert_eq!(branch(at, screen).0 <= LINE / 2.0, on, "{at:?} {:?}", branch(at, screen));
        }
        assert!(branch((3.0, 10.0), screen).1 < branch((3.0, 1000.0), screen).1 && branch((3.0, 1000.0), screen).1 < branch((1900.0, 1076.0), screen).1);
        // Nothing of it lies outside its windows.
        let strips = strips(screen);
        for x in (0..1920).step_by(7) { for y in (0..1080).step_by(3) {
            let at = (x as f32 + 0.5, y as f32 + 0.5);
            if branch(at, screen).0 <= LINE / 2.0 + 0.5 { assert!(strips.iter().any(|s| at.0 >= s.x && at.1 >= s.y && at.0 < s.x + s.w && at.1 < s.y + s.h), "{at:?}") }
        } }
    }
}
