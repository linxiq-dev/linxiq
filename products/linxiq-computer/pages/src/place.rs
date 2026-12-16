//! Where a note and a mark go. Pure: rectangles in, rectangles out, so it is tested without a screen.
//!
//! All rectangles are in the system's own units with the origin at the primary display's top left (points on a Mac,
//! physical pixels on Windows), as the desktop driver and the window lists give them. Sizes of linxiq's own windows are
//! logical; a display's `scale` turns them into those units.

#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct Rect { pub x: f64, pub y: f64, pub w: f64, pub h: f64 }

impl Rect {
    pub fn new(x: f64, y: f64, w: f64, h: f64) -> Rect { Rect { x, y, w, h } }
    pub fn right(&self) -> f64 { self.x + self.w }
    pub fn bottom(&self) -> f64 { self.y + self.h }
    pub fn center(&self) -> (f64, f64) { (self.x + self.w / 2.0, self.y + self.h / 2.0) }
    pub fn grown(&self, by: f64) -> Rect { Rect::new(self.x - by, self.y - by, self.w + 2.0 * by, self.h + 2.0 * by) }
    pub fn holds(&self, (x, y): (f64, f64)) -> bool { x >= self.x && y >= self.y && x < self.right() && y < self.bottom() }
    /// The area two rectangles share.
    pub fn shared(&self, other: &Rect) -> f64 {
        let w = self.right().min(other.right()) - self.x.max(other.x);
        let h = self.bottom().min(other.bottom()) - self.y.max(other.y);
        w.max(0.0) * h.max(0.0)
    }
    pub fn common(&self, other: &Rect) -> Option<Rect> {
        let (x, y) = (self.x.max(other.x), self.y.max(other.y));
        let (w, h) = (self.right().min(other.right()) - x, self.bottom().min(other.bottom()) - y);
        (w > 0.0 && h > 0.0).then(|| Rect::new(x, y, w, h))
    }
    /// How far apart two rectangles are (0 when they touch).
    pub fn apart(&self, other: &Rect) -> f64 {
        let x = (self.x - other.right()).max(other.x - self.right()).max(0.0);
        let y = (self.y - other.bottom()).max(other.y - self.bottom()).max(0.0);
        x.hypot(y)
    }
    pub fn with(&self, other: &Rect) -> Rect {
        let (x, y) = (self.x.min(other.x), self.y.min(other.y));
        Rect::new(x, y, self.right().max(other.right()) - x, self.bottom().max(other.bottom()) - y)
    }
    fn apart_from(&self, other: &Rect) -> f64 { (self.x - other.x).hypot(self.y - other.y) }
    /// Moved (never resized) so that it lies inside `area` with `margin` to spare.
    pub fn inside(&self, area: &Rect, margin: f64) -> Rect {
        let fit = |at: f64, size: f64, from: f64, to: f64| at.min(to - margin - size).max(from + margin);
        Rect::new(fit(self.x, self.w, area.x, area.right()), fit(self.y, self.h, area.y, area.bottom()), self.w, self.h)
    }
}

/// A display: what windows may use of it (without the menu bar, Dock or taskbar) and its scale.
#[derive(Clone, Copy, Debug)]
pub struct Screen { pub area: Rect, pub scale: f64 }

/// The display most of `rect` is on; the first (primary) when it is on none.
pub fn screen_of<'a>(screens: &'a [Screen], rect: &Rect) -> Option<&'a Screen> {
    let best = screens.iter().max_by(|a, b| a.area.shared(rect).total_cmp(&b.area.shared(rect)))?;
    if best.area.shared(rect) > 0.0 { Some(best) } else { screens.first() }
}

/// Free space around a note, and between notes (logical).
const GAP: f64 = 12.0;
/// How far below a window's top edge a note over it begins: under its title bar and tabs (logical).
const HEAD: f64 = 76.0;

/// Where a note of logical size `size` goes: beside `target` (the window it is about) where there is room, else over it
/// where it hides least; never over `keep` (what it points at), nor over the notes in `taken`, while anywhere else is free.
pub fn note(size: (f64, f64), target: Option<Rect>, keep: &[Rect], taken: &[Rect], screens: &[Screen]) -> Rect {
    let Some(screen) = (match target { Some(target) => screen_of(screens, &target), None => screens.first() }) else {
        return Rect::new(80.0, 80.0, size.0, size.1);
    };
    let (area, k) = (screen.area, screen.scale);
    let gap = GAP * k;
    let (w, h) = ((size.0 * k).round(), (size.1 * k).min(area.h * 0.8).round());
    // Under or above the notes already there, in their column; then the places around and over its window.
    let mut places: Vec<(f64, f64)> = taken.iter().flat_map(|o| [(o.x, o.bottom() + gap), (o.x, o.y - gap - h)]).collect();
    if let Some(t) = target {
        // At the height of what it points at, when that is in this window; else near the top, where one looks first.
        let level = keep.iter().find(|r| r.shared(&t) > 0.0).map(|r| r.center().1 - h / 2.0);
        let top = t.y + HEAD * k;
        for y in level.into_iter().chain([t.y, t.bottom() - h]) {
            places.push((t.right() + gap, y));
            places.push((t.x - gap - w, y));
        }
        places.push((t.right() - w, t.bottom() + gap));
        places.push((t.right() - w, t.y - gap - h));
        for x in [t.right() - gap - w, t.x + gap] {
            places.push((x, top));
            places.push((x, t.bottom() - gap - h));
        }
    }
    for x in [area.right() - gap - w, area.x + gap] {
        places.push((x, area.y + gap));
        places.push((x, area.bottom() - gap - h));
    }
    let about = keep.first().copied().or(target);
    let own = w * h;
    let cost = |at: usize, r: &Rect| {
        let over = |list: &[Rect], by: f64| list.iter().map(|o| o.grown(by).shared(r) / own).sum::<f64>();
        over(keep, gap / 2.0) * 1e6 + over(taken, gap / 2.0) * 1e5 + target.map_or(0.0, |t| t.shared(r) / own) * 1e3
            + about.map_or(0.0, |a| a.apart(r) / area.w) * 200.0 + at as f64 * 0.5
    };
    places.iter().enumerate()
        .map(|(at, &(x, y))| { let r = Rect::new(x.round(), y.round(), w, h).inside(&area, gap); (cost(at, &r), r) })
        .min_by(|a, b| a.0.total_cmp(&b.0)).map(|(_, r)| r).unwrap_or_default()
}

/// What is drawn at a place: around it, from it, over it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Shape { Circle, Point, Underline, Box, Step, Text, Replace, Spotlight, Cover, Link }
impl Shape {
    pub fn named(name: &str) -> Option<Shape> {
        Some(match name {
            "circle" => Shape::Circle, "point" => Shape::Point, "underline" => Shape::Underline, "box" => Shape::Box, "step" => Shape::Step, "text" => Shape::Text,
            "replace" => Shape::Replace, "spotlight" => Shape::Spotlight, "cover" => Shape::Cover, "link" => Shape::Link, _ => return None,
        })
    }
    /// Its words sit on a branch that grows out of the place.
    fn branches(self) -> bool { !matches!(self, Shape::Text | Shape::Replace | Shape::Cover | Shape::Link) }
}
#[derive(Clone, Debug)]
pub struct Mark { pub shape: Shape, pub at: Rect, pub to: Option<Rect>, pub label: String }

/// One mark as it is drawn, in the window's logical coordinates: the place, the branch (start, corner, end), the box of its words.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Drawn { pub at: Rect, pub to: Option<Rect>, pub branch: Option<[(f64, f64); 3]>, pub label: Option<Rect> }
/// The window marks are drawn in, and each of them.
#[derive(Clone, Debug, PartialEq)]
pub struct Drawing { pub window: Rect, pub scale: f64, pub marks: Vec<Drawn> }

const WORDS: f64 = 280.0;
/// The box a chip with `text` needs (look.css: 15 px, 5 and 13 px around): Chinese is as wide as high, the rest about half.
fn words(text: &str) -> (f64, f64) {
    let wide: f64 = text.chars().map(|c| if c as u32 >= 0x2e80 { 15.0 } else if c.is_ascii_uppercase() || matches!(c, 'm' | 'w' | '%' | '@') { 12.0 } else { 8.6 }).sum();
    let lines = (wide / (WORDS - 30.0)).ceil().max(1.0);
    (if lines > 1.0 { WORDS } else { wide.ceil() + 30.0 }, lines * 24.0 + 10.0)
}

/// Where `marks` are drawn, each with its words where they stay on the display and hide least of `taken` (the cards), of what
/// is marked and of each other's words. All on one display: the one most of the first is on.
pub fn marks(marks: &[Mark], taken: &[Rect], screens: &[Screen]) -> Option<Drawing> {
    let first = marks.first()?;
    let screen = screen_of(screens, &first.at).copied().unwrap_or(Screen { area: first.at.grown(400.0), scale: 1.0 });
    let (area, k) = (screen.area, screen.scale);
    // What is seen of each; something that fills the display is drawn just inside its edge.
    let seen = |r: &Rect| r.common(&area.grown(-12.0 * k)).unwrap_or(*r);
    let places: Vec<(Rect, Option<Rect>)> = marks.iter().map(|m| if matches!(m.shape, Shape::Cover | Shape::Replace) { (m.at, None) } else { (seen(&m.at), m.to.as_ref().map(seen)) }).collect();
    let mut boxes: Vec<Rect> = Vec::new();
    let mut drawn: Vec<Drawn> = Vec::new();
    for (index, mark) in marks.iter().enumerate() {
        let (at, to) = places[index];
        let mut made = Drawn { at, to, ..Drawn::default() };
        if let (Shape::Link, Some(to)) = (mark.shape, to) { made.branch = Some(between(&at, &to, k)) }
        if !mark.label.is_empty() && !matches!(mark.shape, Shape::Replace | Shape::Cover) {
            let (w, h) = { let (w, h) = words(&mark.label); (w * k, h * k) };
            let others: Vec<Rect> = places.iter().enumerate().filter(|(i, _)| *i != index).map(|(_, (r, _))| *r).collect();
            let (branch, label) = choices(mark.shape, &at, made.branch, (w, h), &area, k).into_iter().enumerate().min_by(|(i, a), (j, b)| {
                let cost = |order: usize, (branch, label): &(Option<[(f64, f64); 3]>, Rect)| {
                    let own = w * h;
                    let over = |list: &[Rect]| list.iter().map(|o| o.shared(label) / own).sum::<f64>();
                    (1.0 - area.shared(label) / own) * 20.0 + if branch.is_some_and(|b| b.iter().any(|p| !area.grown(2.0).holds(*p))) { 8.0 } else { 0.0 }
                        + over(&boxes) * 12.0 + over(taken) * 8.0 + over(&others) * 5.0 + if mark.shape == Shape::Text { 0.0 } else { at.shared(label) / own * 3.0 } + order as f64 * 0.1
                };
                cost(*i, a).total_cmp(&cost(*j, b))
            }).map(|(_, choice)| choice)?;
            let label = label.inside(&area, 4.0 * k);
            boxes.push(label);
            if mark.shape != Shape::Link { made.branch = branch }
            made.label = Some(label);
        }
        drawn.push(made);
    }
    let mut window = if marks.iter().any(|m| m.shape == Shape::Spotlight) { area } else {
        let mut all = drawn[0].at;
        for d in &drawn {
            for r in [Some(d.at), d.to, d.label].into_iter().flatten() { all = all.with(&r) }
            for p in d.branch.into_iter().flatten() { all = all.with(&Rect::new(p.0, p.1, 0.0, 0.0)) }
        }
        all.grown(24.0 * k)
    };
    window = Rect::new(window.x.floor(), window.y.floor(), window.w.ceil(), window.h.ceil());
    let point = |(x, y): (f64, f64)| ((x - window.x) / k, (y - window.y) / k);
    let local = |r: &Rect| { let (x, y) = point((r.x, r.y)); Rect::new(x, y, r.w / k, r.h / k) };
    let marks = drawn.iter().map(|d| Drawn { at: local(&d.at), to: d.to.as_ref().map(local), branch: d.branch.map(|b| b.map(point)), label: d.label.as_ref().map(local) }).collect();
    Some(Drawing { window, scale: k, marks })
}

/// The ways the words of a mark can sit, the usual one first: on a branch down or up from the place, to the right or to the left.
fn choices(shape: Shape, at: &Rect, link: Option<[(f64, f64); 3]>, (w, h): (f64, f64), area: &Rect, k: f64) -> Vec<(Option<[(f64, f64); 3]>, Rect)> {
    let gap = 8.0 * k;
    if let Some([from, corner, end]) = link {
        // On the longer of the two lines.
        let long = if (corner.0 - from.0).hypot(corner.1 - from.1) >= (end.0 - corner.0).hypot(end.1 - corner.1) { (from, corner) } else { (corner, end) };
        let middle = ((long.0 .0 + long.1 .0) / 2.0, (long.0 .1 + long.1 .1) / 2.0);
        return [(0.0, -1.0), (0.0, 1.0), (1.0, 0.0), (-1.0, 0.0)].map(|(dx, dy): (f64, f64)| (None, Rect::new(middle.0 - w / 2.0 + dx * (w / 2.0 + 12.0 * k), middle.1 - h / 2.0 + dy * (h / 2.0 + 12.0 * k), w, h))).into();
    }
    let (cx, cy) = at.center();
    if !shape.branches() {
        if at.w <= 1.0 { return vec![(None, Rect::new(cx - w / 2.0, cy - h / 2.0, w, h))] }
        return vec![(None, Rect::new(at.x, at.bottom() + gap, w, h)), (None, Rect::new(at.x, at.y - gap - h, w, h)), (None, Rect::new(at.right() + gap, cy - h / 2.0, w, h)), (None, Rect::new(at.x - gap - w, cy - h / 2.0, w, h))];
    }
    // How far outside the place its line runs, and where the branch leaves it.
    let edge = match shape { Shape::Circle => 10.0 * k, Shape::Box | Shape::Spotlight => 7.0 * k, Shape::Underline => 5.0 * k, _ => 0.0 };
    // Something nearly as large as the display has its words inside it.
    let filling = at.h + 2.0 * (h + 60.0 * k) > area.h && at.w + 2.0 * (w + 60.0 * k) > area.w;
    let mut all = Vec::new();
    for down in [true, false] {
        for right in [true, false] {
            let side = if right { 1.0 } else { -1.0 };
            let x = match shape { Shape::Point | Shape::Step => cx, _ => cx + side * (at.w * 0.32).min(at.w / 2.0 - 4.0 * k).max(0.0) };
            let y = if filling { cy } else if down { at.bottom() + edge } else { at.y - edge };
            let corner = (x, if down { y + 12.0 * k + h + 12.0 * k } else { y - 30.0 * k });
            let end = (x + side * (w + 26.0 * k), corner.1);
            let label = Rect::new(if right { x + 18.0 * k } else { x - 18.0 * k - w }, corner.1 - 12.0 * k - h, w, h);
            all.push((Some([(x, y), corner, end]), label));
        }
    }
    all
}

/// The line from one place to another: straight where they lie side by side, else with one corner.
fn between(a: &Rect, b: &Rect, k: f64) -> [(f64, f64); 3] {
    let ((ax, ay), (bx, by)) = (a.center(), b.center());
    let gap = 8.0 * k;
    let (right, below) = (bx >= ax, by >= ay);
    if a.y < b.bottom() && b.y < a.bottom() {
        let y = (a.y.max(b.y) + a.bottom().min(b.bottom())) / 2.0;
        let (from, to) = if right { (a.right() + gap, b.x - gap) } else { (a.x - gap, b.right() + gap) };
        return [(from, y), ((from + to) / 2.0, y), (to, y)];
    }
    if a.x < b.right() && b.x < a.right() {
        let x = (a.x.max(b.x) + a.right().min(b.right())) / 2.0;
        let (from, to) = if below { (a.bottom() + gap, b.y - gap) } else { (a.y - gap, b.bottom() + gap) };
        return [(x, from), (x, (from + to) / 2.0), (x, to)];
    }
    [(if right { a.right() + gap } else { a.x - gap }, ay), (bx, ay), (bx, if below { b.y - gap } else { b.bottom() + gap })]
}

/// A window of logical size `size` at one of nine spots of the display ((0, 0) top left … (1, 1) bottom right), moved off
/// `taken` along that display's edge where there is room.
pub fn spot(size: (f64, f64), (fx, fy): (f64, f64), taken: &[Rect], screen: &Screen) -> Rect {
    let (area, k) = (screen.area.grown(-20.0 * screen.scale), screen.scale);
    let (w, h) = ((size.0 * k).round().min(screen.area.w), (size.1 * k).round().min(screen.area.h));
    let base = Rect::new((area.x + (area.w - w) * fx).round(), (area.y + (area.h - h) * fy).round(), w, h).inside(&screen.area, 0.0);
    let gap = GAP * k;
    let free = |r: &Rect| taken.iter().all(|o| o.grown(gap / 2.0).shared(r) == 0.0);
    if free(&base) { return base }
    let mut tries: Vec<Rect> = taken.iter().flat_map(|o| [Rect::new(base.x, o.bottom() + gap, w, h), Rect::new(base.x, o.y - gap - h, w, h), Rect::new(o.right() + gap, base.y, w, h), Rect::new(o.x - gap - w, base.y, w, h)])
        .filter(|r| (screen.area.shared(r) - w * h).abs() < 1.0 && free(r)).collect();
    tries.sort_by(|a, b| a.apart_from(&base).total_cmp(&b.apart_from(&base)));
    tries.first().copied().unwrap_or(base)
}

/// The company window's remembered place, if enough of it is still on a display to take hold of it.
pub fn usable(place: Rect, screens: &[Screen]) -> bool {
    let bar = Rect::new(place.x, place.y, place.w, 40.0);
    place.w >= 300.0 && place.h >= 200.0 && screens.iter().any(|s| s.area.shared(&bar) > 100.0 * 20.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    const DESK: Screen = Screen { area: Rect { x: 0.0, y: 30.0, w: 1512.0, h: 900.0 }, scale: 1.0 };
    const SIDE: Screen = Screen { area: Rect { x: 1512.0, y: 0.0, w: 3840.0, h: 2080.0 }, scale: 2.0 };
    const SIZE: (f64, f64) = (320.0, 140.0);

    fn on(screens: &[Screen], r: &Rect) -> bool { screens.iter().any(|s| (s.area.shared(r) - r.w * r.h).abs() < 1.0) }

    #[test]
    fn a_note_goes_beside_the_window_and_leaves_it_free() {
        let window = Rect::new(100.0, 100.0, 800.0, 600.0);
        let r = note(SIZE, Some(window), &[], &[], &[DESK]);
        assert_eq!((r.x, r.y), (912.0, 100.0), "to the right of it");
        let r = note(SIZE, Some(Rect::new(700.0, 100.0, 800.0, 600.0)), &[], &[], &[DESK]);
        assert_eq!(r.right(), 688.0, "to the left where the right has no room");
    }

    #[test]
    fn over_a_full_window_it_never_covers_what_it_points_at() {
        let window = DESK.area;
        for keep in [Rect::new(1400.0, 110.0, 80.0, 30.0), Rect::new(1300.0, 850.0, 160.0, 40.0), Rect::new(20.0, 120.0, 300.0, 60.0), Rect::new(0.0, 30.0, 1512.0, 500.0)] {
            let r = note(SIZE, Some(window), &[keep], &[], &[DESK]);
            assert_eq!(r.shared(&keep), 0.0, "{keep:?} {r:?}");
            assert!(on(&[DESK], &r));
        }
    }

    #[test]
    fn five_notes_do_not_cover_each_other() {
        for window in [Some(DESK.area), Some(Rect::new(100.0, 100.0, 800.0, 600.0)), None] {
            let mut taken: Vec<Rect> = Vec::new();
            for _ in 0..5 {
                let r = note(SIZE, window, &[], &taken, &[DESK]);
                assert!(on(&[DESK], &r));
                assert!(taken.iter().all(|o| o.shared(&r) == 0.0), "{taken:?} {r:?}");
                taken.push(r);
            }
        }
    }

    #[test]
    fn a_second_note_goes_under_the_first_but_not_away_from_its_own_window() {
        let first = note(SIZE, Some(DESK.area), &[], &[], &[DESK]);
        let second = note(SIZE, Some(DESK.area), &[], &[first], &[DESK]);
        assert_eq!((second.x, second.y), (first.x, first.bottom() + 12.0));
        let window = Rect::new(20.0, 60.0, 500.0, 400.0);
        assert_eq!(note(SIZE, Some(window), &[], &[first], &[DESK]).x, window.right() + 12.0);
    }

    #[test]
    fn on_the_second_display_it_has_that_display_s_size_and_stays_there() {
        let r = note(SIZE, Some(Rect::new(2000.0, 200.0, 1600.0, 1200.0)), &[], &[], &[DESK, SIDE]);
        assert_eq!((r.w, r.h), (640.0, 280.0));
        assert!(on(&[SIDE], &r));
        // A window mostly on one display counts as on that one.
        assert_eq!(screen_of(&[DESK, SIDE], &Rect::new(1000.0, 100.0, 600.0, 400.0)).unwrap().scale, 1.0);
        // On a display to the left, with negative coordinates.
        let left = Screen { area: Rect::new(-1920.0, 0.0, 1920.0, 1040.0), scale: 1.0 };
        assert!(on(&[left], &note(SIZE, Some(Rect::new(-1900.0, 10.0, 1880.0, 1000.0)), &[], &[], &[DESK, left])));
    }

    #[test]
    fn a_tall_note_is_held_to_the_display_and_no_display_is_survived() {
        let r = note((320.0, 5000.0), None, &[], &[], &[DESK]);
        assert!(on(&[DESK], &r));
        assert_eq!(note(SIZE, None, &[], &[], &[]).w, 320.0);
    }

    fn mark(shape: Shape, at: Rect, label: &str) -> Mark { Mark { shape, at, to: None, label: label.into() } }
    fn on_screen(d: &Drawing, r: &Rect) -> Rect { Rect::new(r.x * d.scale + d.window.x, r.y * d.scale + d.window.y, r.w * d.scale, r.h * d.scale) }

    #[test]
    fn the_words_of_a_mark_stay_on_the_display_and_off_what_is_marked() {
        for shape in [Shape::Point, Shape::Circle, Shape::Box, Shape::Underline, Shape::Step, Shape::Text] {
            for (x, y) in [(10.0, 40.0), (1400.0, 40.0), (10.0, 880.0), (1400.0, 880.0), (700.0, 400.0)] {
                let target = Rect::new(x, y, 90.0, 28.0);
                let d = marks(&[mark(shape, target, "改完从这里导出")], &[], &[DESK]).unwrap();
                let label = on_screen(&d, &d.marks[0].label.unwrap());
                assert!(on(&[DESK], &label), "{shape:?} {label:?}");
                assert_eq!(label.shared(&target), 0.0, "{shape:?} {label:?}");
                assert_eq!(d.marks[0].branch.is_some(), shape != Shape::Text);
                if let Some(branch) = d.marks[0].branch { for (x, y) in branch { assert!(DESK.area.grown(3.0).holds((x + d.window.x, y + d.window.y)), "{shape:?} {target:?} {x} {y}") } }
            }
        }
    }

    #[test]
    fn the_branch_grows_out_of_the_place_and_the_words_sit_on_it() {
        let target = Rect::new(700.0, 400.0, 90.0, 28.0);
        let d = marks(&[mark(Shape::Point, target, "从这里导出")], &[], &[DESK]).unwrap();
        let ([start, corner, end], label) = (d.marks[0].branch.unwrap(), d.marks[0].label.unwrap());
        assert_eq!((start.0 + d.window.x, start.1 + d.window.y), (745.0, 428.0), "the middle of its lower edge");
        assert_eq!((start.0, end.1), (corner.0, corner.1), "down, then across");
        assert!(label.bottom() < corner.1 && label.x > start.0 && label.right() < end.0);
    }

    #[test]
    fn something_as_large_as_the_display_is_still_marked_where_it_is_seen() {
        for target in [DESK.area, Rect::new(-200.0, -100.0, 3000.0, 2000.0), Rect::new(0.0, 30.0, 1512.0, 300.0), Rect::new(0.0, 30.0, 300.0, 900.0), Rect::new(1480.0, 400.0, 400.0, 40.0)] {
            for shape in [Shape::Point, Shape::Circle, Shape::Box] {
                let d = marks(&[mark(shape, target, "这里")], &[], &[DESK]).unwrap();
                assert!(on(&[DESK], &on_screen(&d, &d.marks[0].label.unwrap())), "{target:?}");
                assert!(DESK.area.shared(&on_screen(&d, &d.marks[0].at)) > 0.0);
                let start = d.marks[0].branch.unwrap()[0];
                assert!(DESK.area.grown(3.0).holds((start.0 + d.window.x, start.1 + d.window.y)), "{target:?} {shape:?} {start:?}");
            }
        }
    }

    #[test]
    fn several_marks_share_a_window_and_their_words_keep_apart() {
        let list: Vec<Mark> = (0..4).map(|i| mark(Shape::Step, Rect::new(300.0, 200.0 + 44.0 * i as f64, 120.0, 28.0), "先点这个，再看右边")).collect();
        let card = Rect::new(500.0, 200.0, 320.0, 160.0);
        let d = marks(&list, &[card], &[DESK]).unwrap();
        let labels: Vec<Rect> = d.marks.iter().map(|m| on_screen(&d, &m.label.unwrap())).collect();
        for (i, a) in labels.iter().enumerate() { for b in &labels[i + 1..] { assert_eq!(a.shared(b), 0.0, "{labels:?}") } }
        assert!(d.window.w < 1000.0, "only as large as what is drawn");
    }

    #[test]
    fn on_a_scaled_display_marks_are_drawn_in_logical_units() {
        let d = marks(&[mark(Shape::Circle, Rect::new(3000.0, 1000.0, 200.0, 60.0), "")], &[], &[DESK, SIDE]).unwrap();
        assert_eq!((d.scale, d.marks[0].at.w, d.marks[0].at.h), (2.0, 100.0, 30.0));
        assert!(d.marks[0].branch.is_none() && d.marks[0].label.is_none());
    }

    #[test]
    fn a_spotlight_takes_the_display_and_a_cover_all_of_its_place() {
        let target = Rect::new(400.0, 300.0, 200.0, 40.0);
        assert_eq!(marks(&[mark(Shape::Spotlight, target, "点这里")], &[], &[DESK]).unwrap().window, DESK.area);
        let outside = Rect::new(-50.0, 10.0, 300.0, 100.0);
        let d = marks(&[mark(Shape::Cover, outside, "")], &[], &[DESK]).unwrap();
        assert_eq!(on_screen(&d, &d.marks[0].at), outside, "also what hangs over the display's edge");
    }

    #[test]
    fn a_link_runs_straight_or_round_one_corner() {
        let a = Rect::new(100.0, 100.0, 100.0, 40.0);
        let link = |b: Rect| { let d = marks(&[Mark { shape: Shape::Link, at: a, to: Some(b), label: "改成这样".into() }], &[], &[DESK]).unwrap(); let label = d.marks[0].label.unwrap(); assert_eq!(on_screen(&d, &label).shared(&a), 0.0); d.marks[0].branch.unwrap().map(|(x, y)| (x + d.window.x, y + d.window.y)) };
        assert_eq!(link(Rect::new(500.0, 110.0, 80.0, 40.0)).map(|p| p.1), [125.0; 3]);
        assert_eq!(link(Rect::new(120.0, 500.0, 80.0, 40.0)).map(|p| p.0), [160.0; 3]);
        assert_eq!(link(Rect::new(500.0, 500.0, 80.0, 40.0)), [(208.0, 120.0), (540.0, 120.0), (540.0, 492.0)]);
    }

    #[test]
    fn a_spot_keeps_off_what_is_there() {
        let first = spot((300.0, 200.0), (1.0, 1.0), &[], &DESK);
        assert_eq!((first.right(), first.bottom()), (1492.0, 910.0));
        let second = spot((300.0, 200.0), (1.0, 1.0), &[first], &DESK);
        assert_eq!(second.shared(&first), 0.0);
        assert!(on(&[DESK], &second));
        assert_eq!(spot((5000.0, 5000.0), (0.5, 0.5), &[], &DESK), DESK.area);
        assert_eq!(spot((300.0, 200.0), (0.0, 0.0), &[], &SIDE).w, 600.0);
    }

    #[test]
    fn a_place_on_a_display_that_is_gone_is_not_used() {
        let place = Rect::new(2500.0, 300.0, 1100.0, 720.0);
        assert!(usable(place, &[DESK, SIDE]));
        assert!(!usable(place, &[DESK]));
        assert!(!usable(Rect::new(100.0, 100.0, 20.0, 20.0), &[DESK]));
    }
}
