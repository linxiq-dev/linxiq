//! The operators of this computer on its screen (the runtime's scheduler, coordinator.js): for each one a card in
//! the top-right corner of the primary screen (its name and task, what it does or waits for, where, its last steps),
//! a frame in its colour around the window it acts on (it follows the window; steady, never blinking) with its name
//! above it, and the operator's cursor: an arrow in its colour with its name that glides to wherever it acts (the
//! runtime's pointer.js finds the place, background input included, which moves no real pointer) and pulses on a
//! click. The desktop driver's own session cursors are not used: they need the driver's own service or a GUI host.
//!
//! Drawn natively like the HUD's glow and bar: layered windows that take no input (WS_EX_TRANSPARENT), never take
//! focus and are not in screen captures (WDA_EXCLUDEFROMCAPTURE), so the Agents' screenshots show the desktop as it
//! is. (A transparent WebView2 window left out of captures showed as a white sheet on Windows, 2026-11-27.)
use super::{font, rgb, text, wide, Dib, IN_CAPTURES, WDA_EXCLUDEFROMCAPTURE};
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

/// One operator as the screen shows it (the tray builds it from the runtime's status).
#[derive(Clone, PartialEq, Default, Debug)]
pub struct Operator {
    pub id: String,
    pub color: [u8; 3],
    pub title: String,
    /// "正在：…", "等待…", "刚才：…"
    pub status: String,
    pub waiting: bool,
    pub running: bool,
    /// Where and how long: "浏览器 Edge · 会话 main · 已 3 步 · 2 分钟"
    pub place: String,
    pub recent: String,
    /// The desktop window it acts on (the driver's window id, a HWND).
    pub window: Option<isize>,
    /// Idle for a while: the card is dimmed and the frame goes.
    pub quiet: bool,
    /// Where it acted last (screen pixels), for its cursor.
    pub pointer: Option<Pointer>,
}

#[derive(Clone, PartialEq, Default, Debug)]
pub struct Pointer {
    pub x: i32,
    pub y: i32,
    pub click: bool,
    /// A new step (the cursor moves again when this changes).
    pub seq: u64,
    /// The window it acted in: the cursor hides while another window covers the spot.
    pub window: Option<isize>,
}

struct Shared {
    operators: Vec<Operator>,
}
static SHARED: Mutex<Shared> = Mutex::new(Shared { operators: Vec::new() });

/// The operators now.
pub fn set(operators: Vec<Operator>) {
    if let Ok(mut shared) = SHARED.lock() { shared.operators = operators }
}

#[derive(Clone, PartialEq)]
enum Face {
    Card(Operator),
    /// The name above a frame; true: its window has been behind others for a while.
    Tag(Operator, bool),
    Edge([u8; 3]),
    /// The name next to an operator's cursor.
    Badge(String, [u8; 3]),
}
static FACES: Mutex<Vec<(isize, Face)>> = Mutex::new(Vec::new());

fn face(hwnd: HWND) -> Option<Face> {
    FACES.lock().ok()?.iter().find(|(h, _)| *h == hwnd as isize).map(|(_, f)| f.clone())
}
/// Give a window its content; true when it changed (repaint).
fn set_face(hwnd: HWND, next: Face) -> bool {
    let Ok(mut faces) = FACES.lock() else { return false };
    match faces.iter_mut().find(|(h, _)| *h == hwnd as isize) {
        Some((_, f)) if *f == next => false,
        Some((_, f)) => { *f = next; true }
        None => { faces.push((hwnd as isize, next)); true }
    }
}
unsafe fn destroy(hwnd: HWND) {
    if let Ok(mut faces) = FACES.lock() { faces.retain(|(h, _)| *h != hwnd as isize) }
    DestroyWindow(hwnd);
}

struct Placed {
    hwnd: HWND,
    rect: (i32, i32, i32, i32),
    alpha: u8,
}
struct Frame {
    id: String,
    edges: Vec<Placed>,
    tag: Placed,
    /// Since when its window is behind others (the tag says so after BEHIND_AFTER, so turns do not flip it).
    behind_since: Option<Instant>,
}
struct Ripple {
    hwnd: HWND,
    x: i32,
    y: i32,
    color: [u8; 3],
    start: Instant,
}
/// One operator's cursor: an arrow (per-pixel alpha) and its name, gliding from where it was to where it acts.
struct Cursor {
    id: String,
    arrow: HWND,
    dib: Option<(Dib, [u8; 3])>,
    badge: Placed,
    from: (f32, f32),
    to: (f32, f32),
    start: Instant,
    seq: u64,
    /// A click: the cursor pulses when it gets there.
    pulse: bool,
    shown: bool,
    /// Since when another window covers the spot (the cursor hides after COVERED_AFTER_MS, so a window passing over
    /// it does not make it blink).
    covered_since: Option<Instant>,
}
impl Cursor {
    fn position(&self) -> (f32, f32) {
        let t = (self.start.elapsed().as_millis() as f32 / GLIDE_MS).min(1.0);
        let e = 1.0 - (1.0 - t).powi(3);
        (self.from.0 + (self.to.0 - self.from.0) * e, self.from.1 + (self.to.1 - self.from.1) * e)
    }
    fn arrived(&self) -> bool { self.start.elapsed().as_millis() as f32 >= GLIDE_MS }
}
struct Ops {
    card_class: Vec<u16>,
    ripple_class: Vec<u16>,
    cards: Vec<(String, Placed)>,
    frames: Vec<Frame>,
    cursors: Vec<Cursor>,
    ripples: Vec<Ripple>,
    raised: Instant,
    in_captures: bool,
}
thread_local! { static OPS: RefCell<Option<Ops>> = const { RefCell::new(None) }; }

const RIPPLE_MS: f32 = 650.0;
/// How long a cursor takes to glide to a new place.
const GLIDE_MS: f32 = 280.0;
/// The spot of a cursor under another window this long: the cursor hides.
const COVERED_AFTER_MS: u128 = 300;
/// A window behind others this long: its tag says so (shorter turns of two operators do not change the tag).
const BEHIND_AFTER_MS: u128 = 3000;

fn scale() -> f32 { unsafe { GetDpiForSystem() as f32 / 96.0 } }

/// Once per HUD tick (its thread): cards, frames, cursors and ripples follow the operators and their windows.
pub unsafe fn tick() {
    OPS.with(|cell| {
        let Ok(mut cell) = cell.try_borrow_mut() else { return };
        let ops = cell.get_or_insert_with(|| Ops::new());
        ops.tick(scale());
    });
}

impl Ops {
    unsafe fn new() -> Ops {
        let instance = GetModuleHandleW(null());
        let (card_class, ripple_class) = (wide("LinxiqOperatorCard"), wide("LinxiqOperatorRipple"));
        let mut class: WNDCLASSW = std::mem::zeroed();
        class.lpfnWndProc = Some(face_proc);
        class.hInstance = instance;
        class.lpszClassName = card_class.as_ptr();
        RegisterClassW(&class);
        class.lpfnWndProc = Some(DefWindowProcW);
        class.lpszClassName = ripple_class.as_ptr();
        RegisterClassW(&class);
        Ops { card_class, ripple_class, cards: Vec::new(), frames: Vec::new(), cursors: Vec::new(), ripples: Vec::new(), raised: Instant::now(), in_captures: IN_CAPTURES.load(Ordering::Relaxed) }
    }

    /// A window that takes no input, never focus, is not in captures (unless the HUD is set to be) and is on top.
    unsafe fn window(&self, layered_alpha: bool) -> HWND {
        let style = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
        let class = if layered_alpha { &self.card_class } else { &self.ripple_class };
        let hwnd = CreateWindowExW(style, class.as_ptr(), null(), WS_POPUP, 0, 0, 1, 1, null_mut(), null_mut(), GetModuleHandleW(null()), null());
        SetWindowDisplayAffinity(hwnd, if self.in_captures { 0 } else { WDA_EXCLUDEFROMCAPTURE });
        hwnd
    }

    unsafe fn tick(&mut self, scale: f32) {
        let operators = { let Ok(shared) = SHARED.lock() else { return }; shared.operators.clone() };
        // The capture setting changed (the tray's debug switch): every window follows it.
        let in_captures = IN_CAPTURES.load(Ordering::Relaxed);
        if in_captures != self.in_captures {
            self.in_captures = in_captures;
            let affinity = if in_captures { 0 } else { WDA_EXCLUDEFROMCAPTURE };
            for (_, placed) in &self.cards { SetWindowDisplayAffinity(placed.hwnd, affinity); }
            for frame in &self.frames { for placed in frame.edges.iter().chain(std::iter::once(&frame.tag)) { SetWindowDisplayAffinity(placed.hwnd, affinity); } }
            for cursor in &self.cursors { SetWindowDisplayAffinity(cursor.arrow, affinity); SetWindowDisplayAffinity(cursor.badge.hwnd, affinity); }
        }
        let raise = self.raised.elapsed().as_millis() > 1000;
        if raise { self.raised = Instant::now() }
        self.cards(&operators, scale, raise);
        self.frames(&operators, scale, raise);
        self.cursors(&operators, scale, raise);
        let size = (84.0 * scale) as i32;
        self.ripples.retain(|ripple| {
            let t = ripple.start.elapsed().as_millis() as f32 / RIPPLE_MS;
            if t >= 1.0 { DestroyWindow(ripple.hwnd); return false }
            draw_ripple(ripple.hwnd, ripple.x - size / 2, ripple.y - size / 2, size, ripple.color, t, scale);
            true
        });
    }

    /// Each operator's cursor where it acts (its pointer), until it is idle; a click pulses when the cursor gets there.
    unsafe fn cursors(&mut self, operators: &[Operator], scale: f32, raise: bool) {
        self.cursors.retain(|cursor| {
            let keep = operators.iter().any(|op| op.id == cursor.id && !op.quiet && op.pointer.is_some());
            if !keep { DestroyWindow(cursor.arrow); destroy(cursor.badge.hwnd) }
            keep
        });
        for op in operators {
            let Some(pointer) = op.pointer.as_ref().filter(|_| !op.quiet) else { continue };
            let target = (pointer.x as f32, pointer.y as f32);
            if !self.cursors.iter().any(|cursor| cursor.id == op.id) {
                let (arrow, badge) = (self.window(false), self.window(true));
                self.cursors.push(Cursor { id: op.id.clone(), arrow, dib: None, badge: Placed { hwnd: badge, rect: (0, 0, 0, 0), alpha: 0 },
                    from: target, to: target, start: Instant::now(), seq: pointer.seq, pulse: pointer.click, shown: false, covered_since: None });
            }
            let cursor = self.cursors.iter_mut().find(|cursor| cursor.id == op.id).unwrap();
            if cursor.seq != pointer.seq {
                cursor.from = cursor.position();
                cursor.to = target;
                cursor.start = Instant::now();
                cursor.seq = pointer.seq;
                cursor.pulse = pointer.click;
            }
            // Acting in a window behind others: nothing to see there, and an arrow over the window in front would
            // look like the Agent works in it. The window's frame tag says it is behind.
            let covered = pointer.window.is_some_and(|window| covers(window, pointer.x, pointer.y));
            if !covered { cursor.covered_since = None } else if cursor.covered_since.is_none() { cursor.covered_since = Some(Instant::now()) }
            if cursor.covered_since.is_some_and(|since| since.elapsed().as_millis() >= COVERED_AFTER_MS) {
                if cursor.shown {
                    ShowWindow(cursor.arrow, SW_HIDE);
                    ShowWindow(cursor.badge.hwnd, SW_HIDE);
                    cursor.badge.rect = (0, 0, 0, 0);
                    cursor.shown = false;
                }
                cursor.pulse = false;
                cursor.from = cursor.to;
                continue;
            }
            if cursor.dib.as_ref().map(|(_, color)| *color) != Some(op.color) { cursor.dib = Some((render_arrow(op.color, scale), op.color)); }
            let (x, y) = cursor.position();
            let (dib, _) = cursor.dib.as_ref().unwrap();
            let pad = (ARROW_PAD * scale) as i32;
            let blend = BLENDFUNCTION { BlendOp: AC_SRC_OVER as u8, BlendFlags: 0, SourceConstantAlpha: 255, AlphaFormat: AC_SRC_ALPHA as u8 };
            let (at, extent, origin) = (POINT { x: x.round() as i32 - pad, y: y.round() as i32 - pad }, SIZE { cx: dib.width, cy: dib.height }, POINT { x: 0, y: 0 });
            UpdateLayeredWindow(cursor.arrow, null_mut(), &at, &extent, dib.dc, &origin, 0, &blend, ULW_ALPHA);
            if !cursor.shown || raise {
                SetWindowPos(cursor.arrow, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
                cursor.shown = true;
            }
            if cursor.pulse && cursor.arrived() && self.ripples.len() < 8 {
                cursor.pulse = false;
                let hwnd = CreateWindowExW(WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, self.ripple_class.as_ptr(), null(), WS_POPUP, 0, 0, 1, 1, null_mut(), null_mut(), GetModuleHandleW(null()), null());
                SetWindowDisplayAffinity(hwnd, if self.in_captures { 0 } else { WDA_EXCLUDEFROMCAPTURE });
                self.ripples.push(Ripple { hwnd, x: cursor.to.0.round() as i32, y: cursor.to.1.round() as i32, color: op.color, start: Instant::now() });
            }
            // The name next to the arrow: the assistant, not its task.
            let name = op.title.split(" · ").next().unwrap_or(&op.title).to_string();
            if set_face(cursor.badge.hwnd, Face::Badge(name.clone(), op.color)) { InvalidateRect(cursor.badge.hwnd, null(), 0); }
            let (bw, bh) = ((measure(&name, 11.5 * scale) as f32 + 18.0 * scale) as i32, (20.0 * scale) as i32);
            place(&mut cursor.badge, (x.round() as i32 + (19.0 * scale) as i32, y.round() as i32 + (21.0 * scale) as i32, bw, bh), 235, (7.0 * scale) as i32, raise);
        }
    }

    /// The cards, stacked down from the top-right corner of the primary screen's work area.
    unsafe fn cards(&mut self, operators: &[Operator], scale: f32, raise: bool) {
        self.cards.retain(|(id, placed)| { let keep = operators.iter().any(|op| &op.id == id); if !keep { destroy(placed.hwnd) } keep });
        let mut work: RECT = std::mem::zeroed();
        SystemParametersInfoW(SPI_GETWORKAREA, 0, &mut work as *mut RECT as _, 0);
        let (width, gap, margin) = ((340.0 * scale) as i32, (10.0 * scale) as i32, (18.0 * scale) as i32);
        let mut y = work.top + margin;
        for op in operators {
            let height = ((if op.recent.is_empty() { 79.0 } else { 97.0 }) * scale) as i32;
            if !self.cards.iter().any(|(id, _)| id == &op.id) {
                let hwnd = self.window(true);
                self.cards.push((op.id.clone(), Placed { hwnd, rect: (0, 0, 0, 0), alpha: 0 }));
            }
            let index = self.cards.iter().position(|(id, _)| id == &op.id).unwrap();
            let placed = &mut self.cards[index].1;
            let changed = set_face(placed.hwnd, Face::Card(op.clone()));
            place(placed, (work.right - margin - width, y, width, height), if op.quiet { 150 } else { 242 }, (14.0 * scale) as i32, raise);
            if changed { InvalidateRect(placed.hwnd, null(), 0); }
            y += height + gap;
        }
    }

    /// A frame around each operator's window while it works there (not while it is idle), with its name above.
    unsafe fn frames(&mut self, operators: &[Operator], scale: f32, raise: bool) {
        let wanted: Vec<(&Operator, RECT, bool)> = operators.iter()
            .filter(|op| !op.quiet)
            .filter_map(|op| op.window.and_then(|w| window_rect(w)).map(|(rect, front)| (op, rect, front)))
            .collect();
        self.frames.retain(|frame| {
            let keep = wanted.iter().any(|(op, _, _)| op.id == frame.id);
            if !keep { for placed in frame.edges.iter().chain(std::iter::once(&frame.tag)) { destroy(placed.hwnd) } }
            keep
        });
        let t = (3.0 * scale).max(2.0) as i32;
        let top_limit = GetSystemMetrics(SM_YVIRTUALSCREEN);
        for (op, r, front) in wanted {
            if !self.frames.iter().any(|frame| frame.id == op.id) {
                let edges = (0..4).map(|_| Placed { hwnd: self.window(true), rect: (0, 0, 0, 0), alpha: 0 }).collect();
                let tag = Placed { hwnd: self.window(true), rect: (0, 0, 0, 0), alpha: 0 };
                self.frames.push(Frame { id: op.id.clone(), edges, tag, behind_since: None });
            }
            let frame = self.frames.iter_mut().find(|frame| frame.id == op.id).unwrap();
            let (w, h) = (r.right - r.left, r.bottom - r.top);
            let rects = [(r.left - t, r.top - t, w + 2 * t, t), (r.left - t, r.bottom, w + 2 * t, t), (r.left - t, r.top, t, h), (r.right, r.top, t, h)];
            // Steady: two operators taking turns in front made frames that dimmed behind others blink. A window
            // behind others for a while is named so on its tag instead.
            if front { frame.behind_since = None } else if frame.behind_since.is_none() { frame.behind_since = Some(Instant::now()) }
            let behind = frame.behind_since.is_some_and(|since| since.elapsed().as_millis() >= BEHIND_AFTER_MS);
            let alpha = 230;
            for (placed, rect) in frame.edges.iter_mut().zip(rects) {
                if set_face(placed.hwnd, Face::Edge(op.color)) { InvalidateRect(placed.hwnd, null(), 0); }
                place(placed, rect, alpha, 0, raise);
            }
            let changed = set_face(frame.tag.hwnd, Face::Tag(op.clone(), behind));
            let tag_h = (26.0 * scale) as i32;
            // A fixed width (the text is cut with …): a tag resizing with each step's text read as flicker.
            let tag_w = (w + 2 * t).clamp((240.0 * scale) as i32, (520.0 * scale) as i32);
            let above = r.top - t - tag_h - (3.0 * scale) as i32;
            let y = if above >= top_limit { above } else { r.top + (6.0 * scale) as i32 };
            place(&mut frame.tag, (r.left - t, y, tag_w, tag_h), 240, (8.0 * scale) as i32, raise);
            if changed { InvalidateRect(frame.tag.hwnd, null(), 0); }
        }
    }
}

/// Move, size, round and fade a window as asked, and show it; on top again when `raise`.
unsafe fn place(placed: &mut Placed, rect: (i32, i32, i32, i32), alpha: u8, round: i32, raise: bool) {
    let moved = placed.rect != rect;
    if placed.alpha != alpha { SetLayeredWindowAttributes(placed.hwnd, 0, alpha, LWA_ALPHA); placed.alpha = alpha; }
    if moved && round > 0 && (placed.rect.2 != rect.2 || placed.rect.3 != rect.3) {
        SetWindowRgn(placed.hwnd, CreateRoundRectRgn(0, 0, rect.2 + 1, rect.3 + 1, round, round), 1);
    }
    if moved || raise {
        let flags = SWP_NOACTIVATE | SWP_SHOWWINDOW | if raise { 0 } else { SWP_NOZORDER };
        SetWindowPos(placed.hwnd, HWND_TOPMOST, rect.0, rect.1, rect.2, rect.3, flags);
        placed.rect = rect;
    }
}

/// Where a window is (its visible frame) and whether it is the one in front; none when closed, hidden, minimized or
/// on another virtual desktop.
unsafe fn window_rect(value: isize) -> Option<(RECT, bool)> {
    let hwnd = value as HWND;
    if IsWindow(hwnd) == 0 || IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 { return None }
    let mut cloaked: u32 = 0;
    DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED as u32, &mut cloaked as *mut u32 as *mut core::ffi::c_void, 4);
    if cloaked != 0 { return None }
    let mut r: RECT = std::mem::zeroed();
    if DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS as u32, &mut r as *mut RECT as *mut core::ffi::c_void, std::mem::size_of::<RECT>() as u32) != 0 { GetWindowRect(hwnd, &mut r); }
    if r.right <= r.left || r.bottom <= r.top { return None }
    Some((r, GetAncestor(GetForegroundWindow(), GA_ROOT) == GetAncestor(hwnd, GA_ROOT)))
}

fn tag_text(op: &Operator, behind: bool) -> String {
    let mut text = if op.status.is_empty() { op.title.clone() } else { format!("{}   {}", op.title, op.status) };
    if behind { text = format!("（在其他窗口后面）{text}") }
    text
}

unsafe extern "system" fn face_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match message {
        WM_PAINT => { paint(hwnd); 0 }
        WM_ERASEBKGND => 1,
        WM_NCHITTEST => HTTRANSPARENT as LRESULT,
        WM_MOUSEACTIVATE => MA_NOACTIVATE as LRESULT,
        _ => DefWindowProcW(hwnd, message, wparam, lparam),
    }
}

unsafe fn paint(hwnd: HWND) {
    let scale = scale();
    let mut ps: PAINTSTRUCT = std::mem::zeroed();
    let screen = BeginPaint(hwnd, &mut ps);
    let mut client: RECT = std::mem::zeroed();
    GetClientRect(hwnd, &mut client);
    let (w, h) = (client.right, client.bottom);
    let dc = CreateCompatibleDC(screen);
    let bitmap = CreateCompatibleBitmap(screen, w.max(1), h.max(1));
    let old_bitmap = SelectObject(dc, bitmap as HGDIOBJ);
    SetBkMode(dc, TRANSPARENT as _);
    match face(hwnd) {
        Some(Face::Edge(color)) => fill(dc, &client, color),
        Some(Face::Card(op)) => {
            fill(dc, &client, [24, 27, 33]);
            outline(dc, w, h, op.color, (14.0 * scale) as i32, scale);
            dot(dc, (17.0 * scale) as i32, (20.0 * scale) as i32, (4.5 * scale) as i32, op.color);
            let (left, right) = ((30.0 * scale) as i32, w - (12.0 * scale) as i32);
            line(dc, &op.title, 14.5 * scale, 700, [245, 247, 250], RECT { left, top: (10.0 * scale) as i32, right, bottom: (30.0 * scale) as i32 });
            line(dc, &op.status, 13.0 * scale, 400, if op.waiting { [242, 179, 94] } else { [201, 209, 218] }, RECT { left: (14.0 * scale) as i32, top: (32.0 * scale) as i32, right, bottom: (51.0 * scale) as i32 });
            line(dc, &op.place, 12.0 * scale, 400, [142, 152, 164], RECT { left: (14.0 * scale) as i32, top: (52.0 * scale) as i32, right, bottom: (69.0 * scale) as i32 });
            if !op.recent.is_empty() {
                line(dc, &op.recent, 11.5 * scale, 400, [142, 152, 164], RECT { left: (14.0 * scale) as i32, top: (70.0 * scale) as i32, right, bottom: (87.0 * scale) as i32 });
            }
        }
        Some(Face::Tag(op, behind)) => {
            fill(dc, &client, [20, 24, 30]);
            outline(dc, w, h, op.color, (8.0 * scale) as i32, scale);
            dot(dc, (12.0 * scale) as i32, h / 2, (4.0 * scale) as i32, op.color);
            let left = (22.0 * scale) as i32;
            line(dc, &tag_text(&op, behind), 12.5 * scale, 400, [240, 243, 247], RECT { left, top: 0, right: w - (8.0 * scale) as i32, bottom: h });
        }
        Some(Face::Badge(name, color)) => {
            fill(dc, &client, [20, 24, 30]);
            outline(dc, w, h, color, (7.0 * scale) as i32, scale);
            line(dc, &name, 11.5 * scale, 600, [245, 247, 250], RECT { left: (9.0 * scale) as i32, top: 0, right: w - (6.0 * scale) as i32, bottom: h });
        }
        None => fill(dc, &client, [24, 27, 33]),
    }
    BitBlt(screen, 0, 0, w, h, dc, 0, 0, SRCCOPY);
    SelectObject(dc, old_bitmap);
    DeleteObject(bitmap as HGDIOBJ);
    DeleteDC(dc);
    EndPaint(hwnd, &ps);
}

unsafe fn fill(dc: HDC, rect: &RECT, color: [u8; 3]) {
    let brush = CreateSolidBrush(rgb(color));
    FillRect(dc, rect, brush);
    DeleteObject(brush as HGDIOBJ);
}

unsafe fn outline(dc: HDC, w: i32, h: i32, color: [u8; 3], round: i32, scale: f32) {
    let pen = CreatePen(PS_SOLID, (1.5 * scale).round().max(1.0) as i32, rgb(color));
    let old_pen = SelectObject(dc, pen as HGDIOBJ);
    let old_brush = SelectObject(dc, GetStockObject(NULL_BRUSH));
    RoundRect(dc, 0, 0, w, h, round, round);
    SelectObject(dc, old_brush);
    SelectObject(dc, old_pen);
    DeleteObject(pen as HGDIOBJ);
}

unsafe fn dot(dc: HDC, cx: i32, cy: i32, r: i32, color: [u8; 3]) {
    let brush = CreateSolidBrush(rgb(color));
    let old_brush = SelectObject(dc, brush as HGDIOBJ);
    let old_pen = SelectObject(dc, GetStockObject(NULL_PEN));
    Ellipse(dc, cx - r, cy - r, cx + r, cy + r);
    SelectObject(dc, old_pen);
    SelectObject(dc, old_brush);
    DeleteObject(brush as HGDIOBJ);
}

unsafe fn line(dc: HDC, value: &str, size: f32, weight: i32, color: [u8; 3], mut rect: RECT) {
    let f = font(size, weight);
    let old = SelectObject(dc, f as HGDIOBJ);
    SetTextColor(dc, rgb(color));
    text(dc, value, &mut rect, DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_NOPREFIX);
    SelectObject(dc, old);
    DeleteObject(f as HGDIOBJ);
}

/// One frame of a ripple: a ring growing and fading around the click, and a dot at it (premultiplied BGRA).
unsafe fn draw_ripple(hwnd: HWND, x: i32, y: i32, size: i32, color: [u8; 3], t: f32, scale: f32) {
    let screen = GetDC(null_mut());
    let dc = CreateCompatibleDC(screen);
    ReleaseDC(null_mut(), screen);
    let mut info: BITMAPINFO = std::mem::zeroed();
    info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
    info.bmiHeader.biWidth = size;
    info.bmiHeader.biHeight = -size;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    info.bmiHeader.biCompression = BI_RGB as _;
    let mut bits: *mut core::ffi::c_void = null_mut();
    let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
    let old = SelectObject(dc, bitmap as HGDIOBJ);
    let dib = Dib { dc, bitmap, old, width: size, height: size };
    let pixels = std::slice::from_raw_parts_mut(bits as *mut u8, (size * size * 4) as usize);
    let center = size as f32 / 2.0;
    let ease = 1.0 - (1.0 - t) * (1.0 - t);
    let radius = (6.0 + 30.0 * ease) * scale;
    let width = 3.0 * scale;
    let fade = 1.0 - t;
    for py in 0..size {
        for px in 0..size {
            let d = ((px as f32 + 0.5 - center).powi(2) + (py as f32 + 0.5 - center).powi(2)).sqrt();
            let ring = (1.0 - ((d - radius).abs() - width / 2.0).max(0.0)).clamp(0.0, 1.0) * fade;
            let core = (1.0 - (d - 5.0 * scale).max(0.0)).clamp(0.0, 1.0) * (1.0 - t * 1.2).max(0.0);
            let a = (ring.max(core) * 235.0) as u32;
            let i = ((py * size + px) * 4) as usize;
            pixels[i] = (color[2] as u32 * a / 255) as u8;
            pixels[i + 1] = (color[1] as u32 * a / 255) as u8;
            pixels[i + 2] = (color[0] as u32 * a / 255) as u8;
            pixels[i + 3] = a as u8;
        }
    }
    let blend = BLENDFUNCTION { BlendOp: AC_SRC_OVER as u8, BlendFlags: 0, SourceConstantAlpha: 255, AlphaFormat: AC_SRC_ALPHA as u8 };
    let (at, extent, origin) = (POINT { x, y }, SIZE { cx: size, cy: size }, POINT { x: 0, y: 0 });
    UpdateLayeredWindow(hwnd, null_mut(), &at, &extent, dib.dc, &origin, 0, &blend, ULW_ALPHA);
    if IsWindowVisible(hwnd) == 0 {
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE);
    }
}

/// Whether a window other than `window` (and its own popups) is in front at (x, y). The HUD's windows are
/// click-through, so they are not hit.
unsafe fn covers(window: isize, x: i32, y: i32) -> bool {
    let target = window as HWND;
    if IsWindow(target) == 0 { return false }
    let hit = WindowFromPoint(POINT { x, y });
    if hit.is_null() { return false }
    let root = GetAncestor(target, GA_ROOT);
    let (hit_root, hit_owner) = (GetAncestor(hit, GA_ROOT), GetAncestor(hit, GA_ROOTOWNER));
    !(hit_root == root || hit_owner == root || hit_owner == GetAncestor(target, GA_ROOTOWNER))
}

/// Width of a line of text in the HUD's font, in pixels.
unsafe fn measure(value: &str, size: f32) -> i32 {
    if value.is_empty() { return 0 }
    let screen = GetDC(null_mut());
    let dc = CreateCompatibleDC(screen);
    ReleaseDC(null_mut(), screen);
    let f = font(size, 600);
    let old = SelectObject(dc, f as HGDIOBJ);
    let w: Vec<u16> = value.encode_utf16().collect();
    let mut extent = SIZE { cx: 0, cy: 0 };
    GetTextExtentPoint32W(dc, w.as_ptr(), w.len() as i32, &mut extent);
    SelectObject(dc, old);
    DeleteObject(f as HGDIOBJ);
    DeleteDC(dc);
    extent.cx
}

/// The space around the arrow inside its window (its tip is at (ARROW_PAD, ARROW_PAD)), in logical pixels.
const ARROW_PAD: f32 = 3.0;
/// A pointer arrow, tip at the origin, in logical pixels (a little larger than the system's, so it is not taken for it).
const ARROW: [(f32, f32); 7] = [(0.0, 0.0), (0.0, 23.4), (6.0, 17.9), (9.6, 26.4), (13.0, 25.0), (9.5, 16.8), (17.2, 16.8)];

fn inside(points: &[(f32, f32)], x: f32, y: f32) -> bool {
    let mut inside = false;
    let mut j = points.len() - 1;
    for i in 0..points.len() {
        let ((xi, yi), (xj, yj)) = (points[i], points[j]);
        if (yi > y) != (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi { inside = !inside }
        j = i;
    }
    inside
}

fn edge_distance(points: &[(f32, f32)], x: f32, y: f32) -> f32 {
    let mut best = f32::MAX;
    for i in 0..points.len() {
        let ((ax, ay), (bx, by)) = (points[i], points[(i + 1) % points.len()]);
        let (dx, dy) = (bx - ax, by - ay);
        let t = (((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0);
        let (px, py) = (ax + t * dx - x, ay + t * dy - y);
        best = best.min((px * px + py * py).sqrt());
    }
    best
}

/// The arrow in an operator's colour with a thin white rim and a faint dark edge outside it (so it shows on light and
/// dark backgrounds), anti-aliased (4×4 samples a pixel), premultiplied BGRA.
unsafe fn render_arrow(color: [u8; 3], scale: f32) -> Dib {
    let points: Vec<(f32, f32)> = ARROW.iter().map(|(x, y)| ((x + ARROW_PAD) * scale, (y + ARROW_PAD) * scale)).collect();
    let (width, height) = (((17.2 + 2.0 * ARROW_PAD) * scale).ceil() as i32, ((26.4 + 2.0 * ARROW_PAD) * scale).ceil() as i32);
    let (rim, edge) = (1.15 * scale, 0.9 * scale);
    let screen = GetDC(null_mut());
    let dc = CreateCompatibleDC(screen);
    ReleaseDC(null_mut(), screen);
    let mut info: BITMAPINFO = std::mem::zeroed();
    info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
    info.bmiHeader.biWidth = width;
    info.bmiHeader.biHeight = -height;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    info.bmiHeader.biCompression = BI_RGB as _;
    let mut bits: *mut core::ffi::c_void = null_mut();
    let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
    let old = SelectObject(dc, bitmap as HGDIOBJ);
    let pixels = std::slice::from_raw_parts_mut(bits as *mut u8, (width * height * 4) as usize);
    for py in 0..height {
        for px in 0..width {
            let (mut fill, mut white, mut dark) = (0.0f32, 0.0f32, 0.0f32);
            for sy in 0..4 {
                for sx in 0..4 {
                    let (x, y) = (px as f32 + (sx as f32 + 0.5) / 4.0, py as f32 + (sy as f32 + 0.5) / 4.0);
                    let distance = edge_distance(&points, x, y);
                    if inside(&points, x, y) {
                        if distance < rim { white += 1.0 } else { fill += 1.0 }
                    } else if distance < edge { dark += 1.0 }
                }
            }
            let (fill, white, dark) = (fill / 16.0, white / 16.0, dark / 16.0);
            // The dark edge is black at half strength: it adds coverage, no colour (premultiplied).
            let alpha = (fill + white + dark * 0.5).min(1.0);
            let channel = |c: u8| (c as f32 * fill + 255.0 * white).min(255.0) as u8;
            let i = ((py * width + px) * 4) as usize;
            pixels[i] = channel(color[2]);
            pixels[i + 1] = channel(color[1]);
            pixels[i + 2] = channel(color[0]);
            pixels[i + 3] = (alpha * 255.0) as u8;
        }
    }
    Dib { dc, bitmap, old, width, height }
}
