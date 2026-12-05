//! Logical coordinates of the control rail. Painting and hit testing use the same bevels.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Plate {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl Plate {
    pub fn bevel(self) -> f32 {
        (self.h * 0.31).min(self.w / 5.0)
    }

    pub fn rounded_contains(self, x: f32, y: f32, radius: f32) -> bool {
        if x < self.x || x >= self.x+self.w || y < self.y || y >= self.y+self.h { return false; }
        let r = radius.min(self.w*0.5).min(self.h*0.5);
        let dx = x - x.clamp(self.x+r, self.x+self.w-r);
        let dy = y - y.clamp(self.y+r, self.y+self.h-r);
        dx*dx + dy*dy <= r*r
    }

    pub fn contains(self, x: f32, y: f32) -> bool {
        if y < self.y || y >= self.y + self.h {
            return false;
        }
        let t = (y - self.y) / self.h;
        let cut = self.bevel();
        x >= self.x + cut * (1.0 - t) && x < self.x + self.w - cut * t
    }
}

#[derive(Clone, Debug)]
pub struct Rail {
    pub width: f32,
    pub height: f32,
    pub work: Plate,
    pub status: Plate,
    pub buttons: Vec<Plate>,
    pub card: Option<Plate>,
    pub progress: Option<Plate>,
    pub perimeter: bool,
    /// The minimal prompt (one pill, no frame): its buttons are pills too.
    pub minimal: bool,
}

impl Rail {
    pub fn new(available: f32, count: usize) -> Self {
        let pad = 5.0;
        let gap = 5.0;
        let end_gap = 16.0;
        let desired_buttons =
            if count == 0 { 0.0 } else { 126.0 + (count - 1) as f32 * (87.0 + gap) + end_gap - gap };
        let width =
            available.clamp(1.0, if count == 0 { 328.0 } else { 220.0 + desired_buttons + 2.0 * pad + gap });
        let stacked = count != 0 && width < 570.0;
        let inside = (width - 2.0 * pad).max(1.0);
        let status_w =
            if stacked || count == 0 { inside } else { (inside - desired_buttons - gap).max(174.0) };
        let status = Plate { x: pad, y: pad, w: status_w, h: if stacked { 35.0 } else { 42.0 } };
        let mut x = if stacked { pad } else { pad + status_w + gap };
        let y = if stacked { status.y + status.h + gap } else { pad };
        let gaps = (count.saturating_sub(1) as f32 * gap) + if count > 1 { end_gap - gap } else { 0.0 };
        let unit = (width - pad - x - gaps).max(1.0) / (count as f32 + 0.45);
        let mut buttons = Vec::with_capacity(count);
        for i in 0..count {
            let end = i + 1 == count;
            let w = if end { unit * 1.45 } else { unit };
            buttons.push(Plate { x, y, w, h: if stacked { 32.0 } else { 42.0 } });
            x += w + if i + 2 == count { end_gap } else { gap };
        }
        let last = buttons.last().unwrap_or(&status);
        let height = last.y + last.h + 9.0;
        Self { width, height, work: Plate { x: 0.0, y: 0.0, w: width, h: height }, status, buttons, card: None, progress: None, perimeter: false, minimal: false }
    }

    /// The transparent desktop HUD owns only the edge controls. Desktop windows remain in place.
    pub fn desktop(width: f32, height: f32, count: usize, panel: bool, progress: bool) -> Self {
        let margin = if width < 850.0 { 16.0 } else { 32.0 };
        let gap = 8.0;
        let h = if height < 480.0 { 36.0 } else { 48.0 };
        let w = ((width - margin * 2.0 - gap * count.saturating_sub(1) as f32) / count.max(1) as f32).clamp(1.0, 146.0);
        let row = w * count as f32 + gap * count.saturating_sub(1) as f32;
        let x = (width - row) * 0.5;
        let y = (height - h - 18.0).max(0.0);
        let buttons = (0..count).map(|i| Plate { x: x + i as f32 * (w + gap), y, w, h }).collect();
        let panel_margin = margin.min(18.0);
        let panel_w = (width - 2.0 * panel_margin).clamp(1.0, 376.0);
        let panel_h = (height * 0.38).clamp(1.0, 174.0);
        let panel_y = (y - if height > 650.0 { 40.0 } else { 12.0 } - panel_h).max(48.0);
        let left_space = x - margin - gap;
        let beside_panel = width - panel_margin - panel_w - margin - gap;
        let (progress_y, progress_w) = if left_space >= 158.0 {
            (y, left_space.min(300.0))
        } else if panel && beside_panel >= 158.0 {
            (y - h - gap, beside_panel.min(300.0))
        } else {
            (if panel { panel_y - h - gap } else { y - h - gap }, panel_w.min(300.0))
        };
        Self { width, height, work: Plate { x: 0.0, y: 0.0, w: width, h: height }, perimeter: true, minimal: false, buttons,
            status: Plate { x: margin, y: 12.0, w: (width * 0.53).clamp(1.0, 480.0), h: 38.0 },
            card: panel.then_some(Plate { x: width - panel_margin - panel_w, y: panel_y, w: panel_w, h: panel_h }),
            progress: progress.then_some(Plate { x: margin, y: progress_y.max(0.0), w: progress_w, h }),
        }
    }

    /// The minimal prompt: one pill at the top centre of the work area (a dot, who operates and what, the owner's
    /// buttons inside it on the right), no frame. A card or a progress bar keeps the place [desktop] gives it.
    pub fn minimal(width: f32, height: f32, count: usize, panel: bool, progress: bool) -> Self {
        let base = Self::desktop(width, height, count, panel, progress);
        let (h, button_w, button_h, gap, pad) = (40.0, 72.0, 28.0, 6.0, 6.0);
        let buttons_w = if count == 0 { 0.0 } else { count as f32 * button_w + (count - 1) as f32 * gap };
        let w = (360.0 + buttons_w).min(width - 16.0).max(1.0);
        let (x, y) = ((width - w) / 2.0, 10.0);
        let mut left = x + w - pad - buttons_w;
        let buttons = (0..count).map(|_| {
            let plate = Plate { x: left, y: y + (h - button_h) / 2.0, w: button_w, h: button_h };
            left += button_w + gap;
            plate
        }).collect();
        Self { status: Plate { x, y, w, h }, buttons, perimeter: false, minimal: true, ..base }
    }

    /// Paint the frame on the whole monitor while keeping controls inside the usable work area.
    pub fn in_monitor(mut self, width: f32, height: f32, left: f32, top: f32) -> Self {
        self.width = width;
        self.height = height;
        for area in std::iter::once(&mut self.work).chain(std::iter::once(&mut self.status))
            .chain(self.buttons.iter_mut()).chain(self.card.iter_mut()).chain(self.progress.iter_mut()) {
            area.x += left;
            area.y += top;
        }
        self
    }

    /// Grow upwards from the anchored bottom edge, so the owner's controls do not move on screen.
    pub fn with_card(mut self) -> Self {
        let width = (self.width - 10.0).clamp(1.0, 484.0);
        let panel = Plate { x: (self.width - width) / 2.0, y: 4.0, w: width, h: 152.0 };
        self.card = Some(panel);
        let offset = panel.y + panel.h + 4.0;
        self.height += offset;
        self.work.h = self.height;
        self.status.y += offset;
        for button in &mut self.buttons {
            button.y += offset;
        }
        self
    }

    /// Shared by the visual and the native hit region for a requested confirmation.
    pub fn confirmation_button(&self) -> Option<Plate> {
        let panel = self.card.filter(|panel| panel.w >= 72.0 && panel.h >= 88.0)?;
        Some(Plate {
            x: panel.x + 16.0,
            y: panel.y + panel.h - 46.0,
            w: (panel.w - 32.0).min(128.0),
            h: 34.0,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_uses_the_monitor_while_buttons_leave_each_taskbar_position_free() {
        for work in [
            Plate { x: 0.0, y: 0.0, w: 1920.0, h: 1032.0 },
            Plate { x: 0.0, y: 48.0, w: 1920.0, h: 1032.0 },
            Plate { x: 48.0, y: 0.0, w: 1872.0, h: 1080.0 },
            Plate { x: 0.0, y: 0.0, w: 1872.0, h: 1080.0 },
        ] {
            let rail = Rail::desktop(work.w, work.h, 2, true, true).in_monitor(1920.0, 1080.0, work.x, work.y);
            assert_eq!((rail.width, rail.height, rail.work), (1920.0, 1080.0, work));
            for area in rail.buttons.iter().chain(rail.card.iter()).chain(rail.progress.iter()) {
                assert!(area.x >= work.x && area.x + area.w <= work.x + work.w);
                assert!(area.y >= work.y && area.y + area.h <= work.y + work.h);
            }
        }
    }

    #[test]
    fn perimeter_controls_stay_still_while_help_and_progress_coexist() {
        for (w,h) in [(1920.0,1080.0),(1093.0,614.0),(781.0,600.0),(533.0,500.0)] {
            let empty=Rail::desktop(w,h,3,false,false);
            let full=Rail::desktop(w,h,3,true,true);
            assert!(full.perimeter);
            assert_eq!(empty.buttons,full.buttons);
            let help=full.card.unwrap();
            let progress=full.progress.unwrap();
            if w == 781.0 { assert!(progress.y >= h - 2.0 * progress.h - 26.0); }
            assert!(progress.x+progress.w<=help.x || progress.y+progress.h<=help.y || help.y+help.h<=progress.y);
            for cell in full.buttons.iter().chain([&help,&progress]) {
                assert!(cell.x>=0.0 && cell.y>=0.0 && cell.x+cell.w<=w && cell.y+cell.h<=h);
            }
            assert!(help.y+help.h<full.buttons[0].y);
            assert!(!full.buttons[0].rounded_contains(full.buttons[0].x,full.buttons[0].y,5.0));
        }
    }

    #[test]
    fn control_shapes_and_hits_stay_aligned_at_desktop_widths() {
        for width in [280.0, 360.0, 490.0, 500.0, 640.0, 1920.0] {
            for count in [0, 3, 4] {
                let rail = Rail::new(width, count);
                let expanded = rail.clone().with_card();
                let card = expanded.card.unwrap();
                assert!(card.y + card.h < expanded.status.y);
                assert_eq!(rail.height - rail.status.y, expanded.height - expanded.status.y);
                for (before, after) in rail.buttons.iter().zip(&expanded.buttons) {
                    assert_eq!((before.x, rail.height - before.y), (after.x, expanded.height - after.y));
                }
                assert!(rail.width <= width && rail.status.w > 0.0);
                for button in &rail.buttons {
                    assert!(button.x + button.w <= rail.width + 0.01);
                    assert!(button.y + button.h <= rail.height);
                    let center = (button.x + button.w / 2.0, button.y + button.h / 2.0);
                    assert_eq!(rail.buttons.iter().filter(|b| b.contains(center.0, center.1)).count(), 1);
                    assert!(!button.contains(button.x, button.y));
                    assert!(!button.contains(button.x + button.w - 0.1, button.y + button.h - 0.1));
                }
            }
        }
    }
}
