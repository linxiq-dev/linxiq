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
    pub status: Plate,
    pub buttons: Vec<Plate>,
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
        Self { width, height, status, buttons }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn control_shapes_and_hits_stay_aligned_at_desktop_widths() {
        for width in [280.0, 360.0, 490.0, 500.0, 640.0, 1920.0] {
            for count in [0, 3, 4] {
                let rail = Rail::new(width, count);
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
