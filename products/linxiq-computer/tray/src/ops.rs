//! Non-activating operator cards, target corners and per-operator cursors on the local desktop.
use super::graphics::{opacity, Surface, Type, CYAN, SOFT, WHITE};
use super::{scene, wide, IN_CAPTURES, WDA_EXCLUDEFROMCAPTURE};
use crate::hud_layout::Plate;
use std::cell::RefCell;
use std::ptr::{null, null_mut};
use std::sync::atomic::Ordering;
use std::sync::Mutex;
use std::time::Instant;
use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows_sys::Win32::Graphics::Gdi::*;
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::HiDpi::GetDpiForSystem;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

#[derive(Clone, PartialEq, Default, Debug)]
pub struct Operator {
    pub id: String,
    pub color: [u8; 3],
    pub title: String,
    pub status: String,
    pub waiting: bool,
    pub running: bool,
    pub place: String,
    pub recent: String,
    pub window: Option<isize>,
    pub quiet: bool,
    pub pointer: Option<Pointer>,
}

#[derive(Clone, PartialEq, Default, Debug)]
pub struct Pointer {
    pub x: i32,
    pub y: i32,
    pub click: bool,
    pub seq: u64,
    pub window: Option<isize>,
    /// Actual screen bounds of the operated element when the driver supplied them.
    pub bounds: Option<[i32; 4]>,
}

static OPERATORS: Mutex<Vec<Operator>> = Mutex::new(Vec::new());
pub fn set(operators: Vec<Operator>) {
    if let Ok(mut current) = OPERATORS.lock() {
        if *current != operators {
            *current = operators;
            drop(current);
            super::wake();
        }
    }
}

#[derive(Clone, PartialEq)]
enum Face {
    Card(Operator),
    Tag(String),
    Corner(usize, [u8; 3]),
    Arrow([u8; 3]),
    Badge(String, [u8; 3], bool),
    Ripple(u8),
}

const CLASS: &str = "LinxiqOperatorCard";

/// One retained transparent HWND. Movement doesn't repaint text; the scan only touches a cached layer.
struct Placed {
    hwnd: HWND,
    rect: (i32, i32, i32, i32),
    alpha: u8,
    shown: bool,
    face: Option<Face>,
    phase: Option<u64>,
    surface: Option<Surface>,
}
impl Placed {
    unsafe fn new(class: &[u16]) -> Self {
        let style = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
        let hwnd = CreateWindowExW(
            style,
            class.as_ptr(),
            null(),
            WS_POPUP,
            0,
            0,
            1,
            1,
            null_mut(),
            null_mut(),
            GetModuleHandleW(null()),
            null(),
        );
        let placed =
            Self { hwnd, rect: (0, 0, 0, 0), alpha: 0, shown: false, face: None, phase: None, surface: None };
        placed.affinity(IN_CAPTURES.load(Ordering::Relaxed));
        placed
    }
    unsafe fn affinity(&self, show: bool) {
        SetWindowDisplayAffinity(self.hwnd, if show { 0 } else { WDA_EXCLUDEFROMCAPTURE });
    }
    unsafe fn hide(&mut self) {
        if self.shown {
            ShowWindow(self.hwnd, SW_HIDE);
            self.shown = false;
        }
    }
    unsafe fn draw(
        &mut self,
        face: Face,
        rect: (i32, i32, i32, i32),
        scale: f32,
        alpha: u8,
        phase: Option<u64>,
        raise: bool,
    ) {
        let (x, y, w, h) = rect;
        if self.hwnd.is_null() || w <= 0 || h <= 0 {
            self.hide();
            return;
        }
        let resized =
            self.surface.as_ref().is_none_or(|s| s.dib.width != w || s.dib.height != h || s.scale != scale);
        if resized {
            self.surface = Surface::new(w, h, scale);
        }
        let Some(s) = &mut self.surface else {
            self.hide();
            return;
        };
        let changed = resized || self.face.as_ref() != Some(&face);
        if changed {
            match &face {
                Face::Card(op) => {
                    scene::card(s, op);
                    if phase.is_some() {
                        s.remember();
                    }
                }
                Face::Tag(value) => {
                    s.clear();
                    let r = Plate { x: 1.0, y: 1.0, w: s.width() - 2.0, h: s.height() - 2.0 };
                    s.plate(r, SOFT, 135, 145);
                    s.line(&[(r.x + r.bevel(), r.y), (r.x + r.bevel() + 18.0, r.y)], opacity(CYAN, 200), 1.2);
                    s.label(value, Plate { x: r.x + 9.0, w: r.w - 20.0, ..r }, Type::Caption, WHITE, false);
                }
                Face::Corner(index, color) => scene::corner(s, *index, *color),
                Face::Arrow(color) => scene::arrow(s, *color),
                Face::Badge(name, color, leftward) => scene::badge(s, name, *color, *leftward),
                Face::Ripple(t) => scene::ripple(s, *t as f32 / 255.0),
            }
        }
        if let Some(frame) = phase {
            if changed || self.phase != phase {
                s.restore();
                scene::scan(s, frame as f32 / 48.0);
            }
        }
        if changed || phase != self.phase || self.alpha != alpha || !self.shown {
            if !s.present(self.hwnd, x, y, alpha) {
                self.hide();
                return;
            }
        } else if (x, y) != (self.rect.0, self.rect.1) {
            SetWindowPos(self.hwnd, null_mut(), x, y, 0, 0, SWP_NOACTIVATE | SWP_NOSIZE | SWP_NOZORDER);
        }
        if !self.shown || raise {
            SetWindowPos(
                self.hwnd,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
            );
        }
        self.rect = rect;
        self.face = Some(face);
        self.alpha = alpha;
        self.phase = phase;
        self.shown = true;
    }
}
impl Drop for Placed {
    fn drop(&mut self) {
        if !self.hwnd.is_null() {
            unsafe {
                DestroyWindow(self.hwnd);
            }
        }
    }
}

struct Frame {
    id: String,
    corners: [Placed; 4],
    tag: Placed,
    behind_since: Option<Instant>,
}
struct Cursor {
    id: String,
    arrow: Placed,
    badge: Placed,
    from: (f32, f32),
    to: (f32, f32),
    start: Instant,
    seq: u64,
    pulse: bool,
    covered_since: Option<Instant>,
    measured: (String, f32, i32),
}
impl Cursor {
    fn position(&self) -> (f32, f32) {
        let t = (self.start.elapsed().as_secs_f32() / 0.28).min(1.0);
        let eased = 1.0 - (1.0 - t).powi(3);
        (self.from.0 + (self.to.0 - self.from.0) * eased, self.from.1 + (self.to.1 - self.from.1) * eased)
    }
}
struct Ripple {
    owner: String,
    image: Placed,
    x: i32,
    y: i32,
    start: Instant,
}
struct Ops {
    class: Vec<u16>,
    cards: Vec<(String, Placed)>,
    frames: Vec<Frame>,
    cursors: Vec<Cursor>,
    ripples: Vec<Ripple>,
    in_captures: bool,
    raised: Instant,
    clock: Instant,
}
thread_local! { static OPS: RefCell<Option<Ops>> = const { RefCell::new(None) }; }

pub unsafe fn tick() -> bool {
    OPS.with(|cell| {
        let Ok(mut cell) = cell.try_borrow_mut() else { return false };
        let ops = cell.get_or_insert_with(|| {
            let class = wide(CLASS);
            let mut definition: WNDCLASSW = std::mem::zeroed();
            definition.lpfnWndProc = Some(face_proc);
            definition.hInstance = GetModuleHandleW(null());
            definition.lpszClassName = class.as_ptr();
            RegisterClassW(&definition);
            Ops {
                class,
                cards: Vec::new(),
                frames: Vec::new(),
                cursors: Vec::new(),
                ripples: Vec::new(),
                in_captures: IN_CAPTURES.load(Ordering::Relaxed),
                raised: Instant::now(),
                clock: Instant::now(),
            }
        });
        let operators = {
            let Ok(shared) = OPERATORS.lock() else { return false };
            shared.clone()
        };
        if operators.is_empty() {
            ops.cards.clear();
            ops.frames.clear();
            ops.cursors.clear();
            ops.ripples.clear();
            return false;
        }
        ops.tick(&operators);
        !ops.ripples.is_empty() || operators.iter().any(|op| op.running || op.pointer.is_some() && !op.quiet)
    })
}

impl Ops {
    unsafe fn tick(&mut self, operators: &[Operator]) {
        let scale = GetDpiForSystem().max(96) as f32 / 96.0;
        let captures = IN_CAPTURES.load(Ordering::Relaxed);
        if captures != self.in_captures {
            self.in_captures = captures;
            for (_, card) in &self.cards {
                card.affinity(captures);
            }
            for f in &self.frames {
                for layer in f.corners.iter().chain([&f.tag]) {
                    layer.affinity(captures);
                }
            }
            for c in &self.cursors {
                c.arrow.affinity(captures);
                c.badge.affinity(captures);
            }
            for r in &self.ripples {
                r.image.affinity(captures);
            }
        }
        let raise = self.raised.elapsed().as_secs() >= 1;
        if raise {
            self.raised = Instant::now();
        }
        self.cards(operators, scale, raise);
        self.frames(operators, scale, raise);
        self.cursors(operators, scale, raise);
        let size = (68.0 * scale).ceil() as i32;
        self.ripples.retain_mut(|r| {
            let t = r.start.elapsed().as_secs_f32() / 0.54;
            if t >= 1.0 || !operators.iter().any(|op| op.id == r.owner && !op.quiet) {
                return false;
            }
            r.image.draw(
                Face::Ripple((t * 255.0) as u8),
                (r.x - size / 2, r.y - size / 2, size, size),
                scale,
                255,
                None,
                false,
            );
            true
        });
    }

    unsafe fn cards(&mut self, operators: &[Operator], scale: f32, raise: bool) {
        self.cards.retain(|(id, _)| operators.iter().any(|op| &op.id == id));
        let mut work: RECT = std::mem::zeroed();
        SystemParametersInfoW(SPI_GETWORKAREA, 0, &mut work as *mut RECT as _, 0);
        let px = |v: f32| (v * scale).round() as i32;
        let w = px(346.0).min(work.right - work.left - px(18.0));
        let gap = px(5.0);
        let clock = (self.clock.elapsed().as_millis() / 75 % 48) as u64;
        let mut y = work.top + px(54.0);
        for op in operators {
            if !self.cards.iter().any(|(id, _)| *id == op.id) {
                self.cards.push((op.id.clone(), Placed::new(&self.class)));
            }
            let card = &mut self.cards.iter_mut().find(|(id, _)| *id == op.id).unwrap().1;
            let h = px(if op.recent.is_empty() { 101.0 } else { 108.0 });
            if y + h > work.bottom - px(65.0) {
                card.hide();
                continue;
            }
            // Pointer movement has no effect on the pixels in a card.
            let face = Operator { pointer: None, window: None, ..op.clone() };
            card.draw(
                Face::Card(face),
                (work.right - px(16.0) - w, y, w, h),
                scale,
                if op.quiet { 170 } else { 255 },
                (op.running && !op.quiet).then_some(clock),
                raise,
            );
            y += h + gap;
        }
    }

    unsafe fn cursors(&mut self, operators: &[Operator], scale: f32, raise: bool) {
        self.cursors
            .retain(|c| operators.iter().any(|op| op.id == c.id && !op.quiet && op.pointer.is_some()));
        let px = |v: f32| (v * scale).round() as i32;
        for op in operators {
            let Some(pointer) = op.pointer.as_ref().filter(|_| !op.quiet) else { continue };
            let target = (pointer.x as f32, pointer.y as f32);
            if !self.cursors.iter().any(|c| c.id == op.id) {
                self.cursors.push(Cursor {
                    id: op.id.clone(),
                    arrow: Placed::new(&self.class),
                    badge: Placed::new(&self.class),
                    from: target,
                    to: target,
                    start: Instant::now(),
                    seq: pointer.seq,
                    pulse: pointer.click,
                    covered_since: None,
                    measured: (String::new(), 0.0, 0),
                });
            }
            let c = self.cursors.iter_mut().find(|c| c.id == op.id).unwrap();
            if c.seq != pointer.seq {
                c.from = c.position();
                c.to = target;
                c.start = Instant::now();
                c.seq = pointer.seq;
                c.pulse = pointer.click;
            }
            let hidden = pointer.window.is_some_and(|id| covers(id, pointer.x, pointer.y));
            if hidden {
                c.covered_since.get_or_insert_with(Instant::now);
            } else {
                c.covered_since = None;
            }
            if c.covered_since.is_some_and(|time| time.elapsed().as_millis() >= 300) {
                c.arrow.hide();
                c.badge.hide();
                c.pulse = false;
                c.from = c.to;
                continue;
            }
            let (x, y) = c.position();
            let (x, y) = (x.round() as i32, y.round() as i32);
            c.arrow.draw(
                Face::Arrow(op.color),
                (x - px(3.0), y - px(3.0), px(31.0), px(32.0)),
                scale,
                255,
                None,
                raise,
            );
            if c.pulse && c.start.elapsed().as_millis() >= 280 && self.ripples.len() < 8 {
                c.pulse = false;
                self.ripples.push(Ripple {
                    owner: op.id.clone(),
                    image: Placed::new(&self.class),
                    x,
                    y,
                    start: Instant::now(),
                });
            }
            let name = op.title.split(" · ").next().unwrap_or(&op.title);
            if c.measured.0 != name || c.measured.1 != scale {
                c.measured =
                    (name.to_owned(), scale, (measure(name, scale) + px(43.0)).clamp(px(62.0), px(230.0)));
            }
            let w = c.measured.2;
            let h = px(25.0);
            let work = work_at(x, y);
            let leftward = x + px(14.0) + w > work.right;
            let bx = if leftward { (x - w - px(4.0)).max(work.left) } else { x + px(13.0) };
            let by = (y + px(15.0)).clamp(work.top, (work.bottom - h).max(work.top));
            c.badge.draw(
                Face::Badge(name.to_owned(), op.color, leftward),
                (bx, by, w, h),
                scale,
                255,
                None,
                raise,
            );
        }
    }

    unsafe fn frames(&mut self, operators: &[Operator], scale: f32, raise: bool) {
        let wanted: Vec<_> = operators
            .iter()
            .filter(|op| !op.quiet)
            .filter_map(|op| {
                let id = op.window.or_else(|| op.pointer.as_ref().and_then(|p| p.window))?;
                let (window, front) = window_rect(id)?;
                let bounds = op
                    .pointer
                    .as_ref()
                    .filter(|p| p.window == Some(id) && !covers(id, p.x, p.y))
                    .and_then(|p| p.bounds);
                let element = bounds.and_then(|[x, y, w, h]| {
                    let r = RECT {
                        left: x.max(window.left),
                        top: y.max(window.top),
                        right: x.saturating_add(w).min(window.right),
                        bottom: y.saturating_add(h).min(window.bottom),
                    };
                    (r.right > r.left && r.bottom > r.top).then_some(r)
                });
                Some((op, element.unwrap_or(window), front, element.is_some()))
            })
            .collect();
        self.frames.retain(|f| wanted.iter().any(|(op, _, _, _)| op.id == f.id));
        for (op, r, front, element) in wanted {
            if !self.frames.iter().any(|f| f.id == op.id) {
                self.frames.push(Frame {
                    id: op.id.clone(),
                    corners: std::array::from_fn(|_| Placed::new(&self.class)),
                    tag: Placed::new(&self.class),
                    behind_since: None,
                });
            }
            let f = self.frames.iter_mut().find(|f| f.id == op.id).unwrap();
            let size = (16.0 * scale).round() as i32;
            let size = size.min((r.right - r.left) / 2).min((r.bottom - r.top) / 2).max(1);
            for (index, part) in f.corners.iter_mut().enumerate() {
                let x = if index % 2 == 0 { r.left - 1 } else { r.right - size + 1 };
                let y = if index < 2 { r.top - 1 } else { r.bottom - size + 1 };
                part.draw(
                    Face::Corner(index, op.color),
                    (x, y, size, size),
                    scale,
                    if element { 255 } else { 180 },
                    None,
                    raise,
                );
            }
            if front {
                f.behind_since = None;
            } else {
                f.behind_since.get_or_insert_with(Instant::now);
            }
            if element {
                f.tag.hide();
                continue;
            }
            let behind = f.behind_since.is_some_and(|t| t.elapsed().as_secs() >= 3);
            let text =
                format!("{}{}   {}", if behind { "（在其他窗口后面）" } else { "" }, op.title, op.status);
            let h = (23.0 * scale).round() as i32;
            let w = (r.right - r.left).min((370.0 * scale) as i32);
            let top = work_at(r.left, r.top).top;
            let y = if r.top - h - 2 >= top { r.top - h - 2 } else { r.top + 3 };
            f.tag.draw(Face::Tag(text), (r.left + 4, y, w, h), scale, 229, None, raise);
        }
    }
}

unsafe extern "system" fn face_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match message {
        WM_PAINT => {
            ValidateRect(hwnd, null());
            0
        }
        WM_NCHITTEST => HTTRANSPARENT as LRESULT,
        WM_MOUSEACTIVATE => MA_NOACTIVATE as LRESULT,
        _ => DefWindowProcW(hwnd, message, wparam, lparam),
    }
}

unsafe fn work_at(x: i32, y: i32) -> RECT {
    let mut info: MONITORINFO = std::mem::zeroed();
    info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
    if GetMonitorInfoW(MonitorFromPoint(POINT { x, y }, MONITOR_DEFAULTTONEAREST), &mut info) != 0 {
        return info.rcWork;
    }
    SystemParametersInfoW(SPI_GETWORKAREA, 0, &mut info.rcWork as *mut RECT as _, 0);
    info.rcWork
}

unsafe fn window_rect(value: isize) -> Option<(RECT, bool)> {
    let hwnd = value as HWND;
    if IsWindow(hwnd) == 0 || IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
        return None;
    }
    let mut cloaked: u32 = 0;
    DwmGetWindowAttribute(
        hwnd,
        DWMWA_CLOAKED as u32,
        &mut cloaked as *mut u32 as _,
        std::mem::size_of::<u32>() as u32,
    );
    if cloaked != 0 {
        return None;
    }
    let mut r: RECT = std::mem::zeroed();
    if DwmGetWindowAttribute(
        hwnd,
        DWMWA_EXTENDED_FRAME_BOUNDS as u32,
        &mut r as *mut RECT as _,
        std::mem::size_of::<RECT>() as u32,
    ) != 0
    {
        GetWindowRect(hwnd, &mut r);
    }
    if r.right <= r.left || r.bottom <= r.top {
        return None;
    }
    Some((r, GetAncestor(GetForegroundWindow(), GA_ROOT) == GetAncestor(hwnd, GA_ROOT)))
}

unsafe fn covers(window: isize, x: i32, y: i32) -> bool {
    let target = window as HWND;
    if IsWindow(target) == 0 {
        return true;
    }
    let root = GetAncestor(target, GA_ROOT);
    let mut hit = GetAncestor(WindowFromPoint(POINT { x, y }), GA_ROOT);
    if hit.is_null() {
        return false;
    }
    // Watch mode puts the tray's own shield above the desktop. For drawing only, look through our
    // overlay to the first actual visible window containing the point. Input routing is untouched.
    if hit == super::SHIELD.load(Ordering::Relaxed) as HWND
        || hit == super::BAR.load(Ordering::Relaxed) as HWND
    {
        hit = GetWindow(hit, GW_HWNDNEXT);
        while !hit.is_null() {
            if hit == root {
                return false;
            }
            let transparent = GetWindowLongPtrW(hit, GWL_EXSTYLE) & WS_EX_TRANSPARENT as isize != 0;
            if !transparent
                && window_rect(hit as isize)
                    .is_some_and(|(r, _)| x >= r.left && x < r.right && y >= r.top && y < r.bottom)
                && hit != super::SHIELD.load(Ordering::Relaxed) as HWND
                && hit != super::BAR.load(Ordering::Relaxed) as HWND
            {
                break;
            }
            hit = GetWindow(hit, GW_HWNDNEXT);
        }
    }
    !hit.is_null()
        && !(hit == root
            || GetAncestor(hit, GA_ROOTOWNER) == root
            || GetAncestor(hit, GA_ROOTOWNER) == GetAncestor(target, GA_ROOTOWNER))
}

/// Measured only when the label or DPI changes.
unsafe fn measure(value: &str, scale: f32) -> i32 {
    let dc = GetDC(null_mut());
    if dc.is_null() {
        return 0;
    }
    let mut lf: LOGFONTW = std::mem::zeroed();
    lf.lfHeight = -(13.0 * scale).round() as i32;
    for (i, c) in "Microsoft YaHei UI".encode_utf16().enumerate() {
        lf.lfFaceName[i] = c;
    }
    let font = CreateFontIndirectW(&lf);
    let old = SelectObject(dc, font as _);
    let units: Vec<u16> = value.encode_utf16().collect();
    let mut extent = SIZE { cx: 0, cy: 0 };
    if !units.is_empty() {
        GetTextExtentPoint32W(dc, units.as_ptr(), units.len() as i32, &mut extent);
    }
    SelectObject(dc, old);
    DeleteObject(font as _);
    ReleaseDC(null_mut(), dc);
    extent.cx
}
