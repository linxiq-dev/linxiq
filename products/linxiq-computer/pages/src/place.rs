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

/// A mark at `target`: the window to draw it in, and in that window's logical coordinates what is marked, the arrow from
/// `tail` to `tip` (none for a circle) and the label's box (none without a label).
#[derive(Debug, PartialEq)]
pub struct Mark { pub window: Rect, pub scale: f64, pub target: Rect, pub arrow: Option<((f64, f64), (f64, f64))>, pub label: Option<Rect> }

const ARROW: f64 = 76.0;
const LABEL: (f64, f64) = (240.0, 52.0);

/// The mark for `target`, on the side where it stays on the display and hides least of `taken` (the notes).
pub fn mark(target: Rect, circle: bool, label: bool, taken: &[Rect], screens: &[Screen]) -> Mark {
    let screen = screen_of(screens, &target).copied().unwrap_or(Screen { area: target.grown(400.0), scale: 1.0 });
    let (area, k) = (screen.area, screen.scale);
    // What is seen of it; of something that fills the display, its edge is drawn just inside and the arrow goes to its middle.
    let target = target.common(&area.grown(-12.0 * k)).unwrap_or(target);
    let ring = target.grown(8.0 * k);
    let (cx, cy) = target.center();
    let target = if !circle && target.w + 2.0 * ARROW * k > area.w && target.h + 2.0 * ARROW * k > area.h { Rect::new(cx, cy, 0.0, 0.0).grown(6.0 * k) } else { target };
    let (reach, lw, lh) = (if circle { 8.0 * k } else { ARROW * k }, LABEL.0 * k, LABEL.1 * k);
    // Sides: below, above, right, left. (The arrow's tip, its tail, the label's middle.)
    let sides = [(0.0, 1.0), (0.0, -1.0), (1.0, 0.0), (-1.0, 0.0)].map(|(dx, dy): (f64, f64)| {
        let edge = |by: f64| (cx + dx * (target.w / 2.0 + by), cy + dy * (target.h / 2.0 + by));
        let (tip, tail) = (edge(if circle { 8.0 * k } else { 4.0 * k }), edge(reach));
        let middle = (tail.0 + dx * (lw / 2.0 + 4.0 * k), tail.1 + dy * (lh / 2.0 + 4.0 * k));
        (tip, tail, Rect::new(middle.0 - lw / 2.0, middle.1 - lh / 2.0, lw, lh))
    });
    let (tip, tail, words) = *sides.iter().enumerate().min_by(|(i, a), (j, b)| {
        let cost = |at: usize, (_, tail, words): &((f64, f64), (f64, f64), Rect)| {
            let off = if area.holds(*tail) { 0.0 } else { 1e3 } + if label { 1.0 - area.shared(words) / (lw * lh) } else { 0.0 } * 10.0;
            off + taken.iter().map(|o| o.shared(words) / (lw * lh)).sum::<f64>() * 5.0 + at as f64 * 0.1
        };
        cost(*i, a).total_cmp(&cost(*j, b))
    }).map(|(_, side)| side).expect("four sides");
    let words = label.then(|| words.inside(&area, 4.0 * k));
    let mut window = ring;
    if !circle { window = window.with(&Rect::new(tail.0.min(tip.0), tail.1.min(tip.1), (tail.0 - tip.0).abs(), (tail.1 - tip.1).abs())) }
    if let Some(words) = &words { window = window.with(words) }
    let window = window.grown(24.0 * k);
    let window = Rect::new(window.x.floor(), window.y.floor(), window.w.ceil(), window.h.ceil());
    let point = |(x, y): (f64, f64)| ((x - window.x) / k, (y - window.y) / k);
    let local = |r: &Rect| { let (x, y) = point((r.x, r.y)); Rect::new(x, y, r.w / k, r.h / k) };
    Mark { window, scale: k, target: local(&target), arrow: (!circle).then(|| (point(tail), point(tip))), label: words.as_ref().map(local) }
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

    #[test]
    fn a_mark_stays_on_the_display_and_the_arrow_ends_at_the_control() {
        for (x, y) in [(10.0, 40.0), (1400.0, 40.0), (10.0, 880.0), (1400.0, 880.0), (700.0, 400.0)] {
            let target = Rect::new(x, y, 90.0, 28.0);
            let m = mark(target, false, true, &[], &[DESK]);
            let (tail, tip) = m.arrow.unwrap();
            let (tail, tip) = ((tail.0 + m.window.x, tail.1 + m.window.y), (tip.0 + m.window.x, tip.1 + m.window.y));
            assert!(DESK.area.holds(tail), "{tail:?}");
            assert!(target.grown(5.0).holds(tip) && !target.holds(tip), "{tip:?}");
            let label = m.label.unwrap();
            assert_eq!(Rect::new(label.x + m.window.x, label.y + m.window.y, label.w, label.h).shared(&target), 0.0);
        }
    }

    #[test]
    fn a_mark_at_something_as_large_as_the_display_is_still_seen() {
        for target in [DESK.area, Rect::new(-200.0, -100.0, 3000.0, 2000.0), Rect::new(0.0, 30.0, 1512.0, 300.0), Rect::new(0.0, 30.0, 300.0, 900.0), Rect::new(1480.0, 400.0, 400.0, 40.0)] {
            let m = mark(target, false, true, &[], &[DESK]);
            let (tail, tip) = m.arrow.unwrap();
            for at in [tail, tip] { assert!(DESK.area.holds((at.0 + m.window.x, at.1 + m.window.y)), "{target:?} {at:?}") }
            let ring = mark(target, true, false, &[], &[DESK]);
            let drawn = Rect::new(ring.target.x + ring.window.x, ring.target.y + ring.window.y, ring.target.w, ring.target.h).grown(8.0);
            assert_eq!(drawn.common(&DESK.area), Some(drawn), "{target:?}");
        }
    }

    #[test]
    fn a_mark_on_a_scaled_display_is_drawn_in_logical_units() {
        let m = mark(Rect::new(3000.0, 1000.0, 200.0, 60.0), true, false, &[], &[DESK, SIDE]);
        assert_eq!((m.scale, m.target.w, m.target.h), (2.0, 100.0, 30.0));
        assert!(m.arrow.is_none() && m.label.is_none());
    }

    #[test]
    fn a_mark_s_label_keeps_off_the_notes() {
        let target = Rect::new(700.0, 400.0, 90.0, 28.0);
        let below = mark(target, false, true, &[], &[DESK]);
        let at = below.label.unwrap();
        let taken = Rect::new(at.x + below.window.x, at.y + below.window.y, at.w, at.h);
        let m = mark(target, false, true, &[taken], &[DESK]);
        let at = m.label.unwrap();
        assert_eq!(Rect::new(at.x + m.window.x, at.y + m.window.y, at.w, at.h).shared(&taken), 0.0);
    }

    #[test]
    fn a_place_on_a_display_that_is_gone_is_not_used() {
        let place = Rect::new(2500.0, 300.0, 1100.0, 720.0);
        assert!(usable(place, &[DESK, SIDE]));
        assert!(!usable(place, &[DESK]));
        assert!(!usable(Rect::new(100.0, 100.0, 20.0, 20.0), &[DESK]));
    }
}
