//! What linxiq shows on a Mac's screen while somebody works here, drawn by the tray itself and by nothing else: the L along
//! the left and the lower edge, the pill in its corner with the owner's buttons, each Agent's dot where it acts; with nobody
//! at work a dot in the corner, which unfolds the canvas. Panels that take no focus; only the pill's buttons and the dot take
//! the mouse, and only a hand's: input another program sends is not heard.
//!
//! Esc three times takes over, once takes what is drawn off the screen (both go on to the app they were meant for);
//! Control+Option+C unfolds the canvas.
use crate::hud_layout::{branch, letters, strips, Pill, Plate, LINE};
use crate::look;
use crate::operators::Operator;
use objc2::rc::{Allocated, Retained};
use objc2::runtime::AnyObject;
use objc2::{declare_class, msg_send, msg_send_id, mutability, ClassType, DeclaredClass};
use objc2_app_kit::{
    NSAttributedStringNSStringDrawing, NSBackingStoreType, NSBezierPath, NSColor, NSEvent, NSEventMask, NSFont, NSFontAttributeName, NSForegroundColorAttributeName, NSGraphicsContext, NSLineBreakMode,
    NSMutableParagraphStyle, NSPanel, NSParagraphStyleAttributeName, NSScreen, NSView, NSWindowCollectionBehavior, NSWindowStyleMask,
};
use objc2_foundation::{CGPoint, CGRect, CGSize, MainThreadMarker, NSAttributedString, NSDictionary, NSString};
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

#[derive(Clone, Copy, PartialEq, Default)]
pub enum Mode {
    #[default]
    Hidden,
    Ended,
    Agent,
    Attention,
}
#[derive(Clone, Copy, PartialEq, Default)]
pub struct Canvas { pub there: bool, pub up: bool, pub open: bool, pub dot: bool }
#[derive(Clone, PartialEq, Default)]
pub struct Model {
    pub mode: Mode,
    pub title: String,
    pub badge: &'static str,
    pub detail: String,
    pub buttons: Vec<Button>,
    pub running: bool,
    pub watch: bool,
    pub context: serde_json::Value,
    pub motion: bool,
    pub color: [u8; 3],
    pub canvas: Canvas,
}
#[derive(Clone, PartialEq, Default)]
pub struct Button { pub label: String, pub action: String, pub enabled: bool }

type Ask = fn(&Path, &str, serde_json::Value) -> Option<serde_json::Value>;
static GLOBAL: OnceLock<(PathBuf, Ask)> = OnceLock::new();
static KEY_TAKEN: AtomicBool = AtomicBool::new(false);
pub fn key_taken() -> bool { KEY_TAKEN.load(Ordering::Relaxed) }
pub fn debug(_line: &str) {}
/// The person's input is not held back on a Mac.
pub fn set_input_lock(_on: bool) {}
static IN_CAPTURES: AtomicBool = AtomicBool::new(false);
/// Whether screen captures (remote desktop apps, the Agent's screenshots) include what is drawn here.
pub fn set_in_captures(on: bool) { IN_CAPTURES.store(on, Ordering::Relaxed); }

/// Over the canvas and menus (linxiq-pages' highest is 103): the stop button can always be pressed.
const LEVEL: isize = 120;

/// What a panel shows, in logical coordinates from its top left.
#[derive(Clone, PartialEq)]
enum Face {
    /// A part of the L: where it is on its screen, and how large that is.
    Branch(Plate, (f32, f32)),
    Pill(Pill, Box<Model>, bool, Option<usize>),
    Dot([u8; 3]),
    Name(String, bool),
    /// Around what an Agent works with.
    Frame([u8; 3]),
    /// The canvas's dot in the corner.
    Idle,
}

struct Shown { face: RefCell<Option<Face>> }
declare_class!(
    struct HudView;
    unsafe impl ClassType for HudView {
        type Super = NSView;
        type Mutability = mutability::MainThreadOnly;
        const NAME: &'static str = "LinxiqHudView";
    }
    impl DeclaredClass for HudView { type Ivars = Shown; }
    unsafe impl HudView {
        #[method(isFlipped)]
        fn is_flipped(&self) -> bool { true }
        #[method(acceptsFirstMouse:)]
        fn accepts_first(&self, _event: *mut AnyObject) -> bool { true }
        #[method(drawRect:)]
        fn draw(&self, _dirty: CGRect) { if let Some(face) = self.ivars().face.borrow().as_ref() { unsafe { draw(face, self.bounds()) } } }
        #[method(mouseDown:)]
        fn down(&self, _event: &NSEvent) {}
        #[method(mouseUp:)]
        fn up(&self, event: &NSEvent) { self.pressed(event) }
    }
);
impl HudView {
    fn new(mtm: MainThreadMarker, size: CGSize) -> Retained<Self> {
        let this: Allocated<Self> = mtm.alloc();
        let this = this.set_ivars(Shown { face: RefCell::new(None) });
        unsafe { msg_send_id![super(this), initWithFrame: CGRect::new(CGPoint::new(0.0, 0.0), size)] }
    }
    fn pressed(&self, event: &NSEvent) {
        if !by_hand(event) { return }
        let (at, height) = (unsafe { event.locationInWindow() }, self.bounds().size.height);
        let (x, y) = (at.x as f32, (height - at.y) as f32);
        match self.ivars().face.borrow().as_ref() {
            Some(Face::Idle) => unfold(),
            Some(Face::Pill(pill, model, ..)) => {
                for (plate, button) in pill.buttons.iter().zip(&model.buttons) {
                    if button.enabled && plate.rounded_contains(x, y, plate.h / 2.0) { press(&button.action, &model.context["help"]) }
                }
            }
            _ => {}
        }
    }
}
/// The hardware's own event: one another program posts says which (an Agent does not press these).
fn by_hand(event: &NSEvent) -> bool {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" { fn CGEventGetIntegerValueField(event: *const std::ffi::c_void, field: u32) -> i64; }
    unsafe { let raw: *const std::ffi::c_void = msg_send![event, CGEvent]; raw.is_null() || CGEventGetIntegerValueField(raw, 41) == 0 }
}
fn press(action: &str, help: &serde_json::Value) {
    let Some((home, ask)) = GLOBAL.get().cloned() else { return };
    static LAST: Mutex<Option<(String, Instant)>> = Mutex::new(None);
    if let Ok(mut last) = LAST.lock() {
        if last.as_ref().is_some_and(|(what, at)| what == action && at.elapsed().as_secs() < 3) { return }
        *last = Some((action.to_owned(), Instant::now()));
    }
    let (action, params) = (action.to_owned(), crate::owner_params(action, help));
    std::thread::spawn(move || ask(&home, &action, params));
}
fn canvas(params: serde_json::Value) { if let Some((home, ask)) = GLOBAL.get().cloned() { std::thread::spawn(move || ask(&home, "canvas", params)); } }
fn unfold() { canvas(serde_json::json!({ "board": true })) }

// --- Drawing --------------------------------------------------------------------------------------------------------------

unsafe fn color(c: [u8; 3], alpha: f32) -> Retained<NSColor> { NSColor::colorWithSRGBRed_green_blue_alpha(c[0] as f64 / 255.0, c[1] as f64 / 255.0, c[2] as f64 / 255.0, alpha as f64) }
fn rect(p: Plate) -> CGRect { CGRect::new(CGPoint::new(p.x as f64, p.y as f64), CGSize::new(p.w as f64, p.h as f64)) }
unsafe fn plate(p: Plate, fill: &NSColor) { let r = (p.h / 2.0) as f64; fill.setFill(); NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(rect(p), r, r).fill() }
unsafe fn round((x, y): (f32, f32), r: f32, fill: &NSColor) { fill.setFill(); NSBezierPath::bezierPathWithOvalInRect(rect(Plate { x: x - r, y: y - r, w: 2.0 * r, h: 2.0 * r })).fill() }
unsafe fn shadow(p: Plate) { for (by, alpha) in [(5.0, 0.035), (3.0, 0.05), (1.5, 0.08), (0.5, 0.11)] { let g = p.grown(by); plate(Plate { y: g.y + 2.0, ..g }, &color([27, 42, 74], alpha)) } }
unsafe fn write(text: &str, p: Plate, bold: bool, ink: &NSColor, centered: bool) {
    let style = NSMutableParagraphStyle::new();
    style.setLineBreakMode(NSLineBreakMode::NSLineBreakByTruncatingTail);
    // 1: centred (NSTextAlignmentCenter on arm64, 2 on x86).
    if centered { let _: () = msg_send![&style, setAlignment: if cfg!(target_arch = "aarch64") { 1isize } else { 2 }]; }
    let font = if bold { NSFont::systemFontOfSize_weight(13.0, 0.3) } else { NSFont::systemFontOfSize(13.0) };
    let keys = [NSFontAttributeName, NSForegroundColorAttributeName, NSParagraphStyleAttributeName];
    let values: [&AnyObject; 3] = [font.as_ref(), ink.as_ref(), style.as_ref()];
    let attributes: Retained<NSDictionary<NSString, AnyObject>> = msg_send_id![NSDictionary::<NSString, AnyObject>::class(), dictionaryWithObjects: values.as_ptr(), forKeys: keys.as_ptr(), count: 3usize];
    let line = NSAttributedString::new_with_attributes(&NSString::from_str(text), &attributes);
    let high = line.size().height as f32;
    line.drawInRect(rect(Plate { y: p.y + (p.h - high) / 2.0, h: high + 1.0, ..p }));
}
/// The card, its words, the quieter ones, a button on it, what ends something.
fn tone(dark: bool) -> [[u8; 3]; 5] {
    if dark { [look::DARK_CARD, look::DARK_INK, look::DARK_QUIET, look::DARK_SOFT, look::DARK_BAD] } else { [look::LIGHT_CARD, look::LIGHT_INK, look::LIGHT_QUIET, look::LIGHT_SOFT, look::LIGHT_BAD] }
}
unsafe fn draw(face: &Face, bounds: CGRect) {
    let (w, h) = (bounds.size.width as f32, bounds.size.height as f32);
    match face {
        Face::Branch(at, screen) => {
            // Pixel by pixel of the display: the same line as on Windows (hud_layout.rs).
            let k = 2.0_f32;
            let Some(context) = NSGraphicsContext::currentContext() else { return };
            context.setShouldAntialias(false);
            let (a, b) = (look::BRAND[0], look::BRAND[1]);
            for row in 0..(h * k) as i32 {
                // Equal neighbours in one stroke of the brush.
                let mut from = 0;
                let columns = (w * k) as i32;
                let shade = |column: i32| { let (off, along) = branch((at.x + (column as f32 + 0.5) / k, at.y + (row as f32 + 0.5) / k), *screen); let cover = ((LINE / 2.0 - off) * k + 0.5).clamp(0.0, 1.0); ((cover * 32.0) as u8, (along * 200.0) as u8) };
                let mut last = shade(0);
                for column in 1..=columns {
                    let now = if column < columns { shade(column) } else { (255, 255) };
                    if now == last { continue }
                    if last.0 > 0 {
                        let t = last.1 as f32 / 200.0;
                        let mixed = std::array::from_fn(|i| (a[i] as f32 + (b[i] as f32 - a[i] as f32) * t).round() as u8);
                        color(mixed, last.0 as f32 / 32.0).setFill();
                        NSBezierPath::fillRect(rect(Plate { x: from as f32 / k, y: row as f32 / k, w: (column - from) as f32 / k, h: 1.0 / k }));
                    }
                    (from, last) = (column, now);
                }
            }
            context.setShouldAntialias(true);
        }
        Face::Pill(pill, model, dark, turn) => {
            let [card, ink, quiet, soft, bad] = tone(*dark);
            shadow(pill.plate);
            plate(pill.plate.grown(0.5), &color(quiet, 0.22));
            plate(pill.plate, &color(card, 1.0));
            let own = if model.mode == Mode::Attention && !model.watch { look::PERSON } else { model.color };
            round(pill.dot, 6.0, &color(own, 1.0));
            if let Some(turn) = turn {
                let arc = NSBezierPath::bezierPath();
                arc.appendBezierPathWithArcWithCenter_radius_startAngle_endAngle(CGPoint::new(pill.dot.0 as f64, pill.dot.1 as f64), 8.8, *turn as f64 * 14.4, *turn as f64 * 14.4 + 110.0);
                arc.setLineWidth(1.8);
                color(own, 1.0).setStroke();
                arc.stroke();
            }
            write(&model.title, pill.title, true, &color(ink, 1.0), false);
            if pill.detail.w > 0.0 { write(&model.detail, pill.detail, false, &color(quiet, 1.0), false) }
            for (p, button) in pill.buttons.iter().zip(&model.buttons) {
                plate(*p, &color(soft, 1.0));
                let ends = button.action == "terminate" || button.action == "assistEnd";
                let words = if button.enabled { color(if ends { bad } else { ink }, 1.0) } else { color(quiet, 0.5) };
                write(&button.label, *p, false, &words, true);
            }
        }
        Face::Dot(own) => {
            let at = (w / 2.0, h / 2.0);
            for (by, alpha) in [(4.0, 0.05), (2.0, 0.1)] { round((at.0, at.1 + 1.0), 10.5 + by, &color([27, 42, 74], alpha)) }
            round(at, 10.6, &color([255; 3], 1.0));
            round(at, 8.0, &color(*own, 1.0));
        }
        Face::Name(name, dark) => {
            let [card, ink, quiet, ..] = tone(*dark);
            let p = Plate { x: 5.0, y: 4.0, w: w - 10.0, h: h - 10.0 };
            shadow(p);
            plate(p.grown(0.5), &color(quiet, 0.22));
            plate(p, &color(card, 1.0));
            write(name, p, false, &color(ink, 1.0), true);
        }
        Face::Frame(own) => {
            for (width, c) in [(4.6, [255; 3]), (2.6, *own)] {
                let path = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(rect(Plate { x: 3.0, y: 3.0, w: w - 6.0, h: h - 6.0 }), 8.0, 8.0);
                path.setLineWidth(width);
                color(c, 1.0).setStroke();
                path.stroke();
            }
        }
        Face::Idle => { round((w / 2.0, h / 2.0), 8.0, &color([255; 3], 0.85)); round((w / 2.0, h / 2.0), 6.0, &color(look::BRAND[0], 0.9)) }
    }
}

// --- Panels ---------------------------------------------------------------------------------------------------------------

struct Panel { panel: Retained<NSPanel>, view: Retained<HudView>, at: Plate }
impl Drop for Panel { fn drop(&mut self) { self.panel.orderOut(None); self.panel.close(); } }
fn height(mtm: MainThreadMarker) -> f32 { NSScreen::screens(mtm).first().map_or(0.0, |s| s.frame().size.height as f32) }
fn cocoa(mtm: MainThreadMarker, p: Plate) -> CGRect { rect(Plate { y: height(mtm) - p.y - p.h, ..p }) }
impl Panel {
    /// At `at` of the screens (points from the top left of the first), taking the mouse or not.
    fn new(mtm: MainThreadMarker, at: Plate, mouse: bool) -> Panel {
        let style = NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel;
        let panel = unsafe { NSPanel::initWithContentRect_styleMask_backing_defer(mtm.alloc(), cocoa(mtm, at), style, NSBackingStoreType::NSBackingStoreBuffered, false) };
        unsafe {
            panel.setReleasedWhenClosed(false);
            panel.setHidesOnDeactivate(false);
            panel.setBecomesKeyOnlyIfNeeded(true);
            panel.setOpaque(false);
            panel.setBackgroundColor(Some(&NSColor::clearColor()));
            panel.setHasShadow(false);
            panel.setLevel(LEVEL);
            panel.setIgnoresMouseEvents(!mouse);
            panel.setCollectionBehavior(NSWindowCollectionBehavior::CanJoinAllSpaces | NSWindowCollectionBehavior::FullScreenAuxiliary | NSWindowCollectionBehavior::Stationary | NSWindowCollectionBehavior::IgnoresCycle);
            // 0: left out of captures, 1: read only (the usual).
            let _: () = msg_send![&panel, setSharingType: usize::from(IN_CAPTURES.load(Ordering::Relaxed))];
        }
        let view = HudView::new(mtm, CGSize::new(at.w as f64, at.h as f64));
        panel.setContentView(Some(&view));
        Panel { panel, view, at }
    }
    fn show(&mut self, mtm: MainThreadMarker, at: Plate, face: Face) {
        if at != self.at { self.panel.setFrame_display(cocoa(mtm, at), true); self.at = at }
        if self.view.ivars().face.borrow().as_ref() != Some(&face) { *self.view.ivars().face.borrow_mut() = Some(face); unsafe { self.view.setNeedsDisplay(true) } }
        if !self.panel.isVisible() { unsafe { self.panel.orderFrontRegardless() } }
    }
    /// It goes there, in a moment.
    fn glide(&mut self, mtm: MainThreadMarker, at: Plate) {
        if at == self.at { return }
        self.at = at;
        unsafe { let moving: Retained<AnyObject> = msg_send_id![&self.panel, animator]; let _: () = msg_send![&moving, setFrame: cocoa(mtm, at), display: true]; }
    }
    fn hide(&self) { if self.panel.isVisible() { self.panel.orderOut(None) } }
}

struct Cursor { dot: Panel, name: Panel, frame: Panel, seq: u64 }
#[derive(Default)]
struct Hud { branch: Vec<Panel>, screens: Vec<Plate>, pill: Option<Panel>, idle: Option<Panel>, cursors: HashMap<String, Cursor>, began: Option<Instant>, up: bool, held: bool }
thread_local! { static HUD: RefCell<Hud> = RefCell::new(Hud::default()); }

fn all_of(mtm: MainThreadMarker, visible: bool) -> Vec<Plate> {
    let high = height(mtm);
    let screens = NSScreen::screens(mtm);
    (0..screens.count()).map(|i| {
        let s: Retained<NSScreen> = unsafe { msg_send_id![&screens, objectAtIndex: i] };
        let f = if visible { s.visibleFrame() } else { s.frame() }; Plate { x: f.origin.x as f32, y: high - (f.origin.y + f.size.height) as f32, w: f.size.width as f32, h: f.size.height as f32 } }).collect()
}
fn dark(mtm: MainThreadMarker) -> bool {
    unsafe {
        let app = objc2_app_kit::NSApplication::sharedApplication(mtm);
        let look: Retained<AnyObject> = msg_send_id![&app, effectiveAppearance];
        let name: Retained<NSString> = msg_send_id![&look, name];
        name.to_string().contains("Dark")
    }
}

pub fn set(model: Model) {
    let Some(mtm) = MainThreadMarker::new() else { return };
    HUD.with_borrow_mut(|hud| {
        hud.up = model.canvas.up;
        let busy = !matches!(model.mode, Mode::Hidden | Mode::Ended);
        hud.held = model.buttons.iter().any(|b| b.action == "interrupt" && b.enabled);
        let screens = all_of(mtm, false);
        if !busy || screens != hud.screens { hud.branch.clear(); hud.screens = Vec::new() }
        let work = all_of(mtm, true).first().copied().unwrap_or(Plate { x: 0.0, y: 0.0, w: 1000.0, h: 700.0 });
        // The canvas's dot, while the corner is free.
        if busy || !model.canvas.there || !model.canvas.dot || model.canvas.open { hud.idle = None } else {
            let at = Plate { x: work.x + 8.0, y: work.y + work.h - 38.0, w: 30.0, h: 30.0 };
            hud.idle.get_or_insert_with(|| Panel::new(mtm, at, true)).show(mtm, at, Face::Idle);
        }
        if !busy { hud.pill = None; hud.began = None; return }
        if hud.branch.is_empty() {
            for screen in &screens {
                for part in strips((screen.w, screen.h)) {
                    let mut panel = Panel::new(mtm, Plate { x: screen.x + part.x, y: screen.y + part.y, ..part }, false);
                    let at = panel.at;
                    panel.show(mtm, at, Face::Branch(part, (screen.w, screen.h)));
                    hud.branch.push(panel);
                }
            }
            hud.screens = screens;
        }
        let labels: Vec<&str> = model.buttons.iter().map(|b| b.label.as_str()).collect();
        let mut pill = Pill::new(work, &model.title, &model.detail, &labels);
        let at = pill.plate.grown(12.0);
        for p in [&mut pill.plate, &mut pill.title, &mut pill.detail].into_iter().chain(pill.buttons.iter_mut()) { p.x -= at.x; p.y -= at.y }
        pill.dot = (pill.dot.0 - at.x, pill.dot.1 - at.y);
        let began = *hud.began.get_or_insert_with(Instant::now);
        let turn = (model.motion && model.running).then(|| (began.elapsed().as_millis() / 60 % 25) as usize);
        hud.pill.get_or_insert_with(|| Panel::new(mtm, at, true)).show(mtm, at, Face::Pill(pill, Box::new(model), dark(mtm), turn));
    });
}

pub mod ops {
    use super::*;
    /// Each Agent's dot where it acts, its name, and a frame around what it works with.
    pub fn set(operators: Vec<Operator>) {
        let Some(mtm) = MainThreadMarker::new() else { return };
        HUD.with_borrow_mut(|hud| {
            hud.cursors.retain(|id, _| operators.iter().any(|op| op.id == *id && !op.quiet && op.pointer.is_some()));
            let dark = dark(mtm);
            for op in operators.iter().filter(|op| !op.quiet) {
                let Some(p) = &op.pointer else { continue };
                let (x, y) = (p.x as f32, p.y as f32);
                let name = op.title.split(" · ").next().unwrap_or(&op.title).to_owned();
                let dot = Plate { x: x - 17.0, y: y - 17.0, w: 34.0, h: 34.0 };
                let w = (letters(&name) + 38.0).min(240.0);
                let screen = hud.screens.iter().chain(&all_of(mtm, false)).find(|s| x >= s.x && y >= s.y && x < s.x + s.w && y < s.y + s.h).copied();
                let left = screen.is_some_and(|s| x + 10.0 + w > s.x + s.w);
                let tag = Plate { x: if left { x - w - 10.0 } else { x + 10.0 }, y: y - 18.0, w, h: 36.0 };
                let around = p.bounds.map(|[x, y, w, h]| Plate { x: x as f32 - 7.0, y: y as f32 - 7.0, w: w as f32 + 14.0, h: h as f32 + 14.0 });
                let cursor = hud.cursors.entry(op.id.clone()).or_insert_with(|| Cursor { dot: Panel::new(mtm, dot, false), name: Panel::new(mtm, tag, false), frame: Panel::new(mtm, around.unwrap_or(dot), false), seq: p.seq });
                if p.window.is_some_and(|window| covered(window as i64, (x as f64, y as f64))) { cursor.dot.hide(); cursor.name.hide(); cursor.frame.hide(); continue }
                if cursor.seq != p.seq && cursor.dot.panel.isVisible() { cursor.dot.glide(mtm, dot); cursor.name.glide(mtm, tag); }
                cursor.seq = p.seq;
                cursor.dot.show(mtm, dot, Face::Dot(op.color));
                cursor.name.show(mtm, tag, Face::Name(name, dark));
                match around { Some(at) => cursor.frame.show(mtm, at, Face::Frame(op.color)), None => cursor.frame.hide() }
            }
        });
    }
    /// Another program's window lies over that place of `window`, or it is not on the screen.
    fn covered(window: i64, at: (f64, f64)) -> bool {
        #[link(name = "CoreGraphics", kind = "framework")]
        extern "C" { fn CGWindowListCopyWindowInfo(options: u32, relative: u32) -> *mut objc2_foundation::NSArray<NSDictionary<NSString, AnyObject>>; }
        let Some(rows) = (unsafe { Retained::from_raw(CGWindowListCopyWindowInfo(1 | 16, 0)) }) else { return false };
        let number = |of: &NSDictionary<NSString, AnyObject>, key: &str| -> Option<f64> { unsafe { let value: *mut AnyObject = msg_send![of, objectForKey: &*NSString::from_str(key)]; if value.is_null() { None } else { Some(msg_send![value, doubleValue]) } } };
        let mut top = None;
        let mut own = None;
        for row in (0..rows.count()).map(|i| unsafe { let row: Retained<NSDictionary<NSString, AnyObject>> = msg_send_id![&rows, objectAtIndex: i]; row }) {
            let row = &*row;
            if number(row, "kCGWindowLayer") != Some(0.0) || number(row, "kCGWindowAlpha").unwrap_or(1.0) <= 0.01 { continue }
            let (Some(id), Some(pid)) = (number(row, "kCGWindowNumber"), number(row, "kCGWindowOwnerPID")) else { continue };
            if id as i64 == window { own = Some(pid) }
            let bounds: *mut NSDictionary<NSString, AnyObject> = unsafe { msg_send![row, objectForKey: &*NSString::from_str("kCGWindowBounds")] };
            let Some(b) = (unsafe { bounds.as_ref() }) else { continue };
            let side = |key: &str| number(b, key).unwrap_or(0.0);
            if top.is_none() && at.0 >= side("X") && at.1 >= side("Y") && at.0 < side("X") + side("Width") && at.1 < side("Y") + side("Height") { top = Some(pid) }
        }
        match (own, top) { (Some(own), Some(top)) => own != top, (None, _) => true, _ => false }
    }
}

/// Once the event loop is up: the keys, wherever the keyboard is.
pub fn start(home: PathBuf, ask: Ask) {
    if GLOBAL.set((home, ask)).is_err() { return }
    if !unfold_key() { KEY_TAKEN.store(true, Ordering::Relaxed) }
    // Esc is only listened to (with the Accessibility permission linxiq has); it goes on to the app in front.
    let heard = block2::RcBlock::new(|event: std::ptr::NonNull<NSEvent>| {
        let event = unsafe { event.as_ref() };
        if unsafe { event.keyCode() } != 53 || unsafe { event.isARepeat() } || !by_hand(event) { return }
        thread_local! { static PRESSES: RefCell<Vec<Instant>> = const { RefCell::new(Vec::new()) }; }
        let (up, held) = HUD.with_borrow(|hud| (hud.up, hud.held));
        let three = PRESSES.with_borrow_mut(|presses| { presses.retain(|at| at.elapsed().as_millis() < 1500); presses.push(Instant::now()); if presses.len() >= 3 { presses.clear(); true } else { false } });
        if three && held { return press("interrupt", &serde_json::Value::Null) }
        if up { canvas(serde_json::json!({ "clear": true })) }
    });
    let monitor = unsafe { NSEvent::addGlobalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, &heard) };
    // For as long as the tray runs.
    std::mem::forget(monitor);
}

/// Control+Option+C through Carbon's hot keys, which need no permission. → whether it is ours
fn unfold_key() -> bool {
    use std::ffi::c_void;
    #[repr(C)]
    struct Kind { class: u32, kind: u32 }
    #[repr(C)]
    struct Id { signature: u32, id: u32 }
    #[link(name = "Carbon", kind = "framework")]
    extern "C" {
        fn GetApplicationEventTarget() -> *mut c_void;
        fn InstallEventHandler(target: *mut c_void, handler: extern "C" fn(*mut c_void, *mut c_void, *mut c_void) -> i32, count: usize, kinds: *const Kind, data: *mut c_void, out: *mut *mut c_void) -> i32;
        fn RegisterEventHotKey(code: u32, modifiers: u32, id: Id, target: *mut c_void, options: u32, out: *mut *mut c_void) -> i32;
    }
    extern "C" fn pressed(_: *mut c_void, _: *mut c_void, _: *mut c_void) -> i32 { unfold(); 0 }
    const C: u32 = 8;
    const CONTROL_OPTION: u32 = 0x1000 | 0x0800;
    unsafe {
        let kind = Kind { class: u32::from_be_bytes(*b"keyb"), kind: 5 };
        let (mut handler, mut key) = (std::ptr::null_mut(), std::ptr::null_mut());
        InstallEventHandler(GetApplicationEventTarget(), pressed, 1, &kind, std::ptr::null_mut(), &mut handler) == 0
            && RegisterEventHotKey(C, CONTROL_OPTION, Id { signature: u32::from_be_bytes(*b"lxiq"), id: 1 }, GetApplicationEventTarget(), 0, &mut key) == 0
    }
}

/// Development builds only, `linxiq-tray --hud-preview <folder> [seconds]`: what shows while two Agents work here, without a
/// runtime, and a PNG of each part.
#[cfg(debug_assertions)]
pub fn preview(folder: &Path, seconds: f64) {
    use crate::operators::Pointer;
    let mtm = MainThreadMarker::new().expect("the main thread");
    let app = objc2_app_kit::NSApplication::sharedApplication(mtm);
    app.setActivationPolicy(objc2_app_kit::NSApplicationActivationPolicy::Accessory);
    let wait = |seconds: f64| unsafe { let until: Retained<AnyObject> = msg_send_id![objc2::class!(NSDate), dateWithTimeIntervalSinceNow: seconds]; let run: Retained<AnyObject> = msg_send_id![objc2::class!(NSRunLoop), currentRunLoop]; let _: () = msg_send![&run, runUntilDate: &*until]; };
    let button = |label: &str, action: &str| Button { label: label.into(), action: action.into(), enabled: true };
    let agent = |id: &str, title: &str, color, x, y, bounds| Operator { id: id.into(), color, title: title.into(), running: true, pointer: Some(Pointer { x, y, click: true, seq: 1, window: None, bounds }), ..Default::default() };
    ops::set(vec![agent("a", "Codex", [61, 107, 255], 420, 360, Some([370, 344, 100, 32])), agent("b", "Claude Code · 整理素材", [139, 92, 246], 760, 520, None)]);
    let model = Model { mode: Mode::Agent, title: "2 个 Agent 正在操作这台电脑".into(), detail: "Codex：正在：点击 导出；Claude Code：正在：输入".into(), buttons: vec![button("接管", "interrupt"), button("结束远控", "terminate")], running: true, motion: true, color: [61, 107, 255], canvas: Canvas { there: true, up: false, open: false, dot: true }, ..Default::default() };
    set(model.clone());
    wait(seconds);
    let save = |panel: &Panel, name: &str| unsafe {
        let bounds = panel.view.bounds();
        let map: Retained<AnyObject> = msg_send_id![&panel.view, bitmapImageRepForCachingDisplayInRect: bounds];
        let _: () = msg_send![&panel.view, cacheDisplayInRect: bounds, toBitmapImageRep: &*map];
        let none = NSDictionary::<NSString, AnyObject>::new();
        let png: Retained<AnyObject> = msg_send_id![&map, representationUsingType: 4usize, properties: &*none];
        let _: bool = msg_send![&png, writeToFile: &*NSString::from_str(&folder.join(name).to_string_lossy()), atomically: true];
    };
    HUD.with_borrow(|hud| {
        for (i, part) in hud.branch.iter().enumerate() { save(part, &format!("branch-{i}.png")) }
        if let Some(pill) = &hud.pill { save(pill, "pill.png") }
        for (id, c) in &hud.cursors { save(&c.dot, &format!("dot-{id}.png")); save(&c.name, &format!("name-{id}.png")); if c.frame.panel.isVisible() { save(&c.frame, &format!("frame-{id}.png")) } }
    });
    set(Model { canvas: model.canvas, ..Model::default() });
    ops::set(Vec::new());
    wait(0.3);
    HUD.with_borrow(|hud| if let Some(idle) = &hud.idle { save(idle, "idle.png") });
}
