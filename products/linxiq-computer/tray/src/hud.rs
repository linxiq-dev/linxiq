//! What linxiq shows on a Windows screen while somebody works here: the L along the left and the lower edge and the pill in
//! its corner; with nobody at work a dot there, which unfolds the canvas. These windows only paint. A separate
//! non-activating layered window has a native region made up of the actual enabled buttons.
//! The low-level mouse hook keeps local input in the HUD during foreground ownership.
//! Keyboard ownership and Esc ×3 use the existing
//! remote control state and the runtime's short foreground guard.

#[path = "hud_graphics.rs"]
mod graphics;
#[path = "hud_pointer.rs"]
mod pointer;
#[path = "hud_scene.rs"]
mod scene;
use crate::hud_layout::{branch, strips, Pill, Plate, LINE};
use crate::look;
use graphics::{Dib, GraphicsRuntime, Surface};

#[path = "ops.rs"]
pub mod ops;

use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;
use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::Graphics::Gdi::*;
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::HiDpi::GetDpiForSystem;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

#[derive(Clone, Copy, PartialEq, Default)]
pub enum Mode {
    #[default]
    Hidden,
    /// An explicit end removes the overlay, even if the last input guard has not finished.
    Ended,
    /// An Agent operates the desktop.
    Agent,
    /// The person here holds the desktop, is asked to do something, or someone else took over.
    Attention,
}

#[derive(Clone, PartialEq, Default)]
pub struct Model {
    pub mode: Mode,
    pub title: String,
    pub badge: &'static str,
    pub detail: String,
    /// The bar's buttons, right-aligned in this order.
    pub buttons: Vec<Button>,
    /// A step is running right now: the glow pulses stronger.
    pub running: bool,
    /// Use the remote-control colours while someone operates this computer.
    pub watch: bool,
    pub context: serde_json::Value,
    /// 提示动效: the dot turns while a step runs; off, all stays still.
    pub motion: bool,
    /// The colour of who is at work.
    pub color: [u8; 3],
    /// The canvas is there (its dot in the corner, its key), what of it is up, and whether the person wants the dot.
    pub canvas: Canvas,
}

#[derive(Clone, Copy, PartialEq, Default)]
pub struct Canvas { pub there: bool, pub up: bool, pub open: bool, pub dot: bool }

#[derive(Clone, PartialEq, Default)]
pub struct Button {
    pub label: String,
    /// The control-pipe method it calls (interrupt | handback | terminate).
    pub action: String,
    /// Greyed out and inert when false (not possible in this state).
    pub enabled: bool,
}

type Ask = fn(&Path, &str, serde_json::Value) -> Option<serde_json::Value>;
struct Global {
    model: Mutex<Model>,
    home: PathBuf,
    ask: Ask,
    pressed: Mutex<Option<(OwnerAction, Instant)>>,
}
static GLOBAL: OnceLock<Global> = OnceLock::new();
static HIT_WINDOW: AtomicUsize = AtomicUsize::new(0);
static CLICKABLE: AtomicBool = AtomicBool::new(false);
static IN_CAPTURES: AtomicBool = AtomicBool::new(false);
/// The runtime's short foreground keyboard guard.
static INPUT_LOCK: AtomicBool = AtomicBool::new(false);
static REMOTE_ENDED: AtomicBool = AtomicBool::new(false);
static LOCKED_CLICK: Mutex<Option<OwnerAction>> = Mutex::new(None);
static RAW_MOUSE: AtomicBool = AtomicBool::new(false);
static LOCAL_DESKTOP: AtomicBool = AtomicBool::new(false);
static REMOTE_DESKTOP: AtomicBool = AtomicBool::new(false);
/// Something of the canvas is up that Esc takes down.
static CANVAS_UP: AtomicBool = AtomicBool::new(false);
/// The canvas's key is another program's.
static KEY_TAKEN: AtomicBool = AtomicBool::new(false);
pub fn key_taken() -> bool { KEY_TAKEN.load(Ordering::Relaxed) }
const UNFOLD: i32 = 1;
static SUPPRESSED_BUTTONS: AtomicU32 = AtomicU32::new(0);

fn desktop_exclusive() -> bool {
    !REMOTE_ENDED.load(Ordering::Relaxed) && !LOCAL_DESKTOP.load(Ordering::Relaxed) &&
        (INPUT_LOCK.load(Ordering::Relaxed) || REMOTE_DESKTOP.load(Ordering::Relaxed))
}

fn hud_input() -> bool {
    RAW_MOUSE.load(Ordering::Relaxed) && desktop_exclusive()
}

const SYNC_HIT_WINDOW: u32 = WM_APP + 1;
#[derive(Clone, PartialEq)]
struct OwnerAction {
    method: String,
    params: serde_json::Value,
}

impl OwnerAction {
    fn new(method: &str, help: &serde_json::Value) -> Self {
        Self { method: method.into(), params: crate::owner_params(method, help) }
    }
}

#[derive(PartialEq)]
struct HitButton {
    plate: Plate,
    action: OwnerAction,
}

impl HitButton {
    fn contains(&self, x: f32, y: f32) -> bool {
        self.plate.rounded_contains(x, y, self.plate.h / 2.0)
    }
}

#[derive(PartialEq)]
struct HitMap {
    rect: (i32, i32, i32, i32),
    scale: f32,
    buttons: Vec<HitButton>,
}

impl HitMap {
    fn for_model(rect: RECT, scale: f32, pill: &Pill, model: &Model) -> Self {
        let buttons = model.buttons.iter().zip(&pill.buttons).filter(|(b, _)| b.enabled)
            .map(|(b, &plate)| HitButton { plate, action: OwnerAction::new(&b.action, &model.context["help"]) })
            .collect();
        Self { rect: (rect.left, rect.top, rect.right, rect.bottom), scale, buttons }
    }

    fn at(&self, x: i32, y: i32) -> Option<&OwnerAction> {
        let (x, y) = (x as f32 / self.scale, y as f32 / self.scale);
        self.buttons.iter().find(|button| button.contains(x, y)).map(|button| &button.action)
    }

    unsafe fn region(&self) -> Option<HRGN> {
        let result = CreateRectRgn(0, 0, 0, 0);
        if result.is_null() { return None; }
        let px = |value: f32| (value * self.scale).round() as i32;
        for button in &self.buttons {
            let p = button.plate;
            let round = px(p.h);
            let rgn = CreateRoundRectRgn(px(p.x), px(p.y), px(p.x+p.w), px(p.y+p.h), round, round);
            let combined = !rgn.is_null() && CombineRgn(result, result, rgn, RGN_OR) != 0;
            if !rgn.is_null() { DeleteObject(rgn); }
            if !combined { DeleteObject(result); return None; }
        }
        Some(result)
    }
}
static OWNER_DOWN: Mutex<Option<OwnerAction>> = Mutex::new(None);
static HITS: Mutex<Option<HitMap>> = Mutex::new(None);
static DISPLAY_CHANGED: AtomicBool = AtomicBool::new(false);
static HUD_THREAD: AtomicU32 = AtomicU32::new(0);
static WAKE_PENDING: AtomicBool = AtomicBool::new(false);
const HUD_CHANGED: u32 = WM_APP + 2;

fn wake() {
    let thread = HUD_THREAD.load(Ordering::Acquire);
    if thread != 0 && !WAKE_PENDING.swap(true, Ordering::AcqRel) {
        if unsafe { PostThreadMessageW(thread, HUD_CHANGED, 0, 0) } == 0 {
            WAKE_PENDING.store(false, Ordering::Release);
        }
    }
}

fn action_at(x: i32, y: i32) -> Option<OwnerAction> {
    HITS.lock().ok()?.as_ref()?.at(x, y).cloned()
}

/// Esc presses toward a takeover (key downs, not auto-repeat), and whether Esc is down now.
static ESCAPES: Mutex<Vec<Instant>> = Mutex::new(Vec::new());
static ESC_DOWN: AtomicBool = AtomicBool::new(false);
const TAKEOVER_PRESSES: usize = 3;
const TAKEOVER_WITHIN_MS: u128 = 1500;

/// Prepare the overlay for foreground hit tests before acknowledging the runtime's request.
pub fn set_input_lock(on: bool) {
    if INPUT_LOCK.swap(on, Ordering::Relaxed) != on {
        if !hud_input() { pointer::clear(); }
        wake();
        let hit = HIT_WINDOW.load(Ordering::Relaxed) as HWND;
        if desktop_exclusive() && !hit.is_null() {
            unsafe { SendMessageTimeoutW(hit, SYNC_HIT_WINDOW, 0, 0, SMTO_ABORTIFHUNG, 200, null_mut()); }
        }
        debug(&format!("input lock {on}"));
    }
}

/// Whether screen captures (remote desktop apps, the Agent's screenshots) include the HUD.
pub fn set_in_captures(on: bool) {
    IN_CAPTURES.store(on, Ordering::Relaxed);
    wake();
}
const WDA_EXCLUDEFROMCAPTURE: u32 = 0x11;
/// Update the HUD and the desktop ownership reported by the runtime.
pub fn set(model: Model) {
    REMOTE_ENDED.store(model.mode == Mode::Ended, Ordering::Relaxed);
    LOCAL_DESKTOP.store(model.context["local"] == true, Ordering::Relaxed);
    REMOTE_DESKTOP.store(model.context["remoteHuman"].is_string(), Ordering::Relaxed);
    CANVAS_UP.store(model.canvas.up, Ordering::Relaxed);
    if !hud_input() { pointer::clear(); }
    if let Some(g) = GLOBAL.get() {
        let mut current = g.model.lock().unwrap();
        if *current != model { *current = model; drop(current); wake(); }
    }
}

/// LINXIQ_TRAY_DEBUG=1: a line per HUD stage in <home>\logs\tray-debug.log.
pub fn debug(line: &str) {
    if std::env::var_os("LINXIQ_TRAY_DEBUG").is_none() { return; }
    let Some(g) = GLOBAL.get() else { return };
    use std::io::Write;
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(g.home.join("logs").join("tray-debug.log")) {
        let _ = writeln!(file, "{:?} {line}", std::time::SystemTime::now());
    }
}

/// Start the HUD thread after tao's event loop exists: tao sets the process DPI mode, which should
/// happen before any window of the process is created.
pub fn start(home: PathBuf, ask: Ask) {
    if GLOBAL.set(Global { model: Mutex::new(Model::default()), home, ask, pressed: Mutex::new(None) }).is_err() {
        return;
    }
    debug("hud start");
    if std::env::var_os("LINXIQ_TRAY_DEBUG").is_some() {
        unsafe { windows_sys::Win32::System::Diagnostics::Debug::AddVectoredExceptionHandler(1, Some(on_exception)); }
    }
    std::thread::spawn(|| unsafe { run() });
}

/// Debug only: the code and place of an exception, as offsets into this program and user32.
unsafe extern "system" fn on_exception(info: *mut windows_sys::Win32::System::Diagnostics::Debug::EXCEPTION_POINTERS) -> i32 {
    let record = &*(*info).ExceptionRecord;
    let code = record.ExceptionCode as u32;
    if code == 0xc0000005 || code == 0xc000041d || code == 0xc0000409 || code == 0xc000001d {
        let me = GetModuleHandleW(null()) as usize;
        let user32 = GetModuleHandleW(wide("user32.dll").as_ptr()) as usize;
        let at = record.ExceptionAddress as usize;
        debug(&format!("exception {code:#x} at {at:#x} (program +{:#x}, user32 +{:#x}) thread {}", at.wrapping_sub(me), at.wrapping_sub(user32), windows_sys::Win32::System::Threading::GetCurrentThreadId()));
    }
    0 // EXCEPTION_CONTINUE_SEARCH
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}
#[derive(PartialEq)]
struct Drawn { model: Model, hint: String, hover: Option<usize>, busy: Option<String>, dark: bool, turn: Option<u8> }

struct Hud {
    /// The L: three windows on every monitor, with their places and the monitor each is on.
    edges: Vec<HWND>,
    frames: Vec<(RECT, RECT)>,
    bar: HWND,
    shown: bool,
    level: f32,
    /// The pill's window, the pill in it, and what it shows.
    bar_rect: RECT,
    pill: Pill,
    layer: Option<Surface>,
    drawn: Option<Drawn>,
    alpha: u8,
    edge_alpha: u8,
    /// What was shown last, for as long as it fades out.
    visible: Model,
    scale: f32,
    started: Instant,
    edge_class: Vec<u16>,
    bar_class: Vec<u16>,
    hit_class: Vec<u16>,
    hit: HWND,
    /// The capture setting applied to the current windows.
    in_captures: Option<bool>,
    /// The canvas's dot in the corner, while nobody is at work here.
    idle: HWND,
    dark: bool,
    dark_at: Option<Instant>,
}
thread_local! { static HUD: RefCell<Option<Hud>> = const { RefCell::new(None) }; }

/// A part of the L, `at` of a `screen` (both physical), in linxiq's two colours from end to end.
unsafe fn render_branch(at: &RECT, screen: &RECT, scale: f32) -> Option<Dib> {
    let mut image = Dib::new(at.right - at.left, at.bottom - at.top)?;
    let width = image.width as usize;
    let size = ((screen.right - screen.left) as f32 / scale, (screen.bottom - screen.top) as f32 / scale);
    for (i, pixel) in image.pixels().chunks_exact_mut(4).enumerate() {
        let (x, y) = ((i % width) as f32 + 0.5 + (at.left - screen.left) as f32, (i / width) as f32 + 0.5 + (at.top - screen.top) as f32);
        let (off, along) = branch((x / scale, y / scale), size);
        let cover = ((LINE / 2.0 - off) * scale + 0.5).clamp(0.0, 1.0);
        if cover <= 0.0 { continue }
        for (to, part) in [2usize, 1, 0].into_iter().enumerate() { let (a, b) = (look::BRAND[0][part] as f32, look::BRAND[1][part] as f32); pixel[to] = ((a + (b - a) * along) * cover).round() as u8; }
        pixel[3] = (cover * 255.0).round() as u8;
    }
    Some(image)
}

/// Whether Windows shows apps dark (the person's setting; looked at now and then).
fn dark_apps() -> bool {
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
    let (mut value, mut size) = (1u32, 4u32);
    let found = unsafe { RegGetValueW(HKEY_CURRENT_USER, wide("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize").as_ptr(), wide("AppsUseLightTheme").as_ptr(), RRF_RT_REG_DWORD, null_mut(), &mut value as *mut u32 as _, &mut size) } == 0;
    found && value == 0
}

unsafe fn run() {
    let Some(_graphics) = GraphicsRuntime::start() else { debug("GDI+ could not start"); return; };
    let com = windows::Win32::System::Com::CoInitializeEx(None, windows::Win32::System::Com::COINIT_APARTMENTTHREADED);
    let instance = GetModuleHandleW(null());
    let (edge_class, bar_class, hit_class) = (wide("LinxiqHudEdge"), wide("LinxiqHudBar"), wide("LinxiqHudButtons"));
    let mut class: WNDCLASSW = std::mem::zeroed();
    class.lpfnWndProc = Some(edge_proc);
    class.hInstance = instance;
    class.lpszClassName = edge_class.as_ptr();
    RegisterClassW(&class);
    class.lpszClassName = bar_class.as_ptr();
    RegisterClassW(&class);
    class.lpfnWndProc = Some(hit_proc);
    class.lpszClassName = hit_class.as_ptr();
    class.hCursor = LoadCursorW(null_mut(), IDC_HAND);
    class.hbrBackground = GetStockObject(BLACK_BRUSH) as HBRUSH;
    RegisterClassW(&class);
    let dot_class = wide("LinxiqCanvasDot");
    class.lpfnWndProc = Some(dot_proc);
    class.lpszClassName = dot_class.as_ptr();
    RegisterClassW(&class);
    HUD.with(|hud| {
        *hud.borrow_mut() = Some(Hud {
            edges: Vec::new(), frames: Vec::new(), bar: null_mut(), shown: false, level: 0.0, bar_rect: std::mem::zeroed(), pill: Pill::default(), layer: None, drawn: None, alpha: 0, edge_alpha: 0,
            visible: Model::default(), scale: 1.0, started: Instant::now(), edge_class, bar_class, hit_class, hit: null_mut(), in_captures: None, idle: null_mut(), dark: false, dark_at: None,
        })
    });
    // The canvas unfolds with Ctrl+Alt+C, wherever the keyboard is (WM_HOTKEY to this thread).
    {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{RegisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT};
        if RegisterHotKey(null_mut(), UNFOLD, MOD_CONTROL | MOD_ALT | MOD_NOREPEAT, b'C' as u32) == 0 { KEY_TAKEN.store(true, Ordering::Relaxed); }
    }
    // The mouse hook toggles only the action window. The keyboard hook follows desktop ownership.
    SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), GetModuleHandleW(null()), 0);
    SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook), GetModuleHandleW(null()), 0);
    // A thread timer (WM_TIMER without a window): the windows exist only while the HUD is shown.
    let mut interval = 250;
    let mut timer = SetTimer(null_mut(), 0, interval, None);
    HUD_THREAD.store(windows_sys::Win32::System::Threading::GetCurrentThreadId(), Ordering::Release);
    pointer::start();
    debug(&format!("hud thread {} ready", windows_sys::Win32::System::Threading::GetCurrentThreadId()));
    let mut message: MSG = std::mem::zeroed();
    while GetMessageW(&mut message, null_mut(), 0, 0) > 0 {
        if message.hwnd.is_null() && (message.message == WM_TIMER || message.message == HUD_CHANGED) {
            if message.message == HUD_CHANGED { WAKE_PENDING.store(false, Ordering::Release); }
            let rail = HUD.with(|hud| {
                let Ok(mut slot) = hud.try_borrow_mut() else { return false };
                let Some(hud) = slot.as_mut() else { return false };
                tick(hud);
                hud.shown && (hud.level < 1.0 || hud.visible.mode != Mode::Hidden && hud.visible.motion && hud.visible.running || desktop_exclusive())
            });
            let operators = ops::tick();
            let next = if rail || operators { 33 } else { 120 };
            if next != interval {
                KillTimer(null_mut(), timer);
                timer = SetTimer(null_mut(), 0, next, None);
                interval = next;
            }
            continue;
        }
        if message.hwnd.is_null() && message.message == WM_HOTKEY && message.wParam as i32 == UNFOLD { unfold(); continue }
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
    HUD_THREAD.store(0, Ordering::Release);
    KillTimer(null_mut(), timer);
    HUD.with(|slot| { slot.borrow_mut().take(); });
    pointer::stop();
    if com.is_ok() { windows::Win32::System::Com::CoUninitialize(); }
}

/// The HUD's windows, made for each showing (one set of glow windows per monitor present then),
/// given content, capture setting and position, shown, and destroyed when the HUD has faded out.
unsafe fn create_windows(hud: &mut Hud) {
    let instance = GetModuleHandleW(null());
    let glow = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
    let composed = glow | graphics::COMPOSED;
    hud.edges = hud.frames.iter().map(|_| CreateWindowExW(composed, hud.edge_class.as_ptr(), null(), WS_POPUP, 0, 0, 1, 1, null_mut(), null_mut(), instance, null())).collect();
    hud.bar = CreateWindowExW(composed, hud.bar_class.as_ptr(), null(), WS_POPUP, 0, 0, 1, 1, null_mut(), null_mut(), instance, null());
    for window in hud.edges.iter().chain([&hud.bar]) { graphics::prepare(*window); }
    hud.hit = CreateWindowExW(glow, hud.hit_class.as_ptr(), null(), WS_POPUP, 0, 0, 1, 1, null_mut(), null_mut(), instance, null());
    if !hud.hit.is_null() && SetLayeredWindowAttributes(hud.hit, 0, 1, LWA_ALPHA) == 0 {
        DestroyWindow(hud.hit);
        hud.hit = null_mut();
    }
    if !hud.hit.is_null() { SetWindowDisplayAffinity(hud.hit, WDA_EXCLUDEFROMCAPTURE); }
    CLICKABLE.store(false, Ordering::Relaxed);
    HIT_WINDOW.store(hud.hit as usize, Ordering::Relaxed);
}

unsafe fn destroy_windows(hud: &mut Hud) {
    pointer::clear();
    clear_hits(hud.hit);
    HIT_WINDOW.store(0, Ordering::Relaxed);
    if !hud.hit.is_null() { DestroyWindow(hud.hit); hud.hit = null_mut(); }
    hud.layer = None;
    hud.drawn = None;
    (hud.alpha, hud.edge_alpha) = (0, 0);
    for edge in hud.edges.drain(..) { if !edge.is_null() { DestroyWindow(edge); } }
    if !hud.bar.is_null() { DestroyWindow(hud.bar); hud.bar = null_mut(); }
}

/// Shown when the lock comes before the status poll has shown the Agent.
fn locked_model() -> Model {
    let button = |label: &str, action: &str| Button { label: label.into(), action: action.into(), enabled: true };
    Model { mode: Mode::Agent, badge: "远控中", title: "Agent 正在操作这台电脑".into(), detail: String::new(), running: true, watch: false, context: serde_json::Value::Null,
        buttons: vec![button("接管", "interrupt"), button("结束远控", "terminate")], color: look::BRAND[0], ..Model::default() }
}

fn model() -> Model {
    GLOBAL.get().map(|g| g.model.lock().unwrap().clone()).unwrap_or_default()
}

unsafe extern "system" fn add_monitor(_monitor: HMONITOR, _dc: HDC, rect: *mut RECT, list: LPARAM) -> BOOL {
    (*(list as *mut Vec<RECT>)).push(*rect);
    1
}

/// The L on every monitor (virtual-screen coordinates, physical pixels).
unsafe fn frames(hud: &mut Hud) {
    hud.scale = GetDpiForSystem() as f32 / 96.0;
    let mut monitors: Vec<RECT> = Vec::new();
    EnumDisplayMonitors(null_mut(), null(), Some(add_monitor), &mut monitors as *mut Vec<RECT> as LPARAM);
    if monitors.is_empty() { monitors.push(RECT { left: 0, top: 0, right: GetSystemMetrics(SM_CXSCREEN), bottom: GetSystemMetrics(SM_CYSCREEN) }); }
    let k = hud.scale;
    hud.frames = monitors.iter().flat_map(|m| {
        strips(((m.right - m.left) as f32 / k, (m.bottom - m.top) as f32 / k)).map(|s| (RECT { left: m.left + (s.x * k).floor() as i32, top: m.top + (s.y * k).floor() as i32,
            right: (m.left + ((s.x + s.w) * k).ceil() as i32).min(m.right), bottom: (m.top + ((s.y + s.h) * k).ceil() as i32).min(m.bottom) }, *m))
    }).filter(|(r, _)| r.right > r.left && r.bottom > r.top).collect();
}

/// All of the primary monitor: the person's own pointer stays on it while the mouse is another's.
unsafe fn primary() -> RECT {
    let mut info: MONITORINFO = std::mem::zeroed();
    info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
    if GetMonitorInfoW(MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY), &mut info) != 0 { return info.rcMonitor }
    RECT { left: 0, top: 0, right: GetSystemMetrics(SM_CXSCREEN), bottom: GetSystemMetrics(SM_CYSCREEN) }
}
unsafe fn work_area() -> RECT {
    let mut info: MONITORINFO = std::mem::zeroed();
    info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
    if GetMonitorInfoW(MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY), &mut info) != 0 { return info.rcWork }
    RECT { left: 0, top: 0, right: GetSystemMetrics(SM_CXSCREEN), bottom: GetSystemMetrics(SM_CYSCREEN) }
}

/// The pill in the corner of the primary monitor, its window as large as it needs.
unsafe fn place_pill(hud: &mut Hud, m: &Model, hint: &str) {
    let (work, k) = (work_area(), hud.scale);
    let area = Plate { x: 0.0, y: 0.0, w: (work.right - work.left) as f32 / k, h: (work.bottom - work.top) as f32 / k };
    let labels: Vec<&str> = m.buttons.iter().map(|b| b.label.as_str()).collect();
    let mut pill = Pill::new(area, &m.title, hint, &labels);
    let window = pill.plate.grown(12.0);
    let rect = RECT { left: work.left + (window.x * k).floor() as i32, top: work.top + (window.y * k).floor() as i32, right: work.left + ((window.x + window.w) * k).ceil() as i32, bottom: work.top + ((window.y + window.h) * k).ceil() as i32 };
    let (x, y) = ((rect.left - work.left) as f32 / k, (rect.top - work.top) as f32 / k);
    pill.dot = (pill.dot.0 - x, pill.dot.1 - y);
    for p in [&mut pill.plate, &mut pill.title, &mut pill.detail].into_iter().chain(pill.buttons.iter_mut()) { p.x -= x; p.y -= y; }
    if hud.layer.as_ref().is_none_or(|s| (s.dib.width, s.dib.height, s.scale) != (rect.right - rect.left, rect.bottom - rect.top, k)) { hud.layer = Surface::new(rect.right - rect.left, rect.bottom - rect.top, k); }
    (hud.pill, hud.bar_rect, hud.drawn) = (pill, rect, None);
}

/// The canvas unfolds, or folds up: asked of the runtime. linxiq-pages may take the keyboard then, as the person asked for it here.
fn unfold() {
    let Some(g) = GLOBAL.get() else { return };
    unsafe { AllowSetForegroundWindow(ASFW_ANY); }
    let (home, ask) = (g.home.clone(), g.ask);
    std::thread::spawn(move || { ask(&home, "canvas", serde_json::json!({ "board": true })); });
}

/// The canvas's dot, while nobody is at work here and the person wants it.
unsafe fn idle_dot(hud: &mut Hud, wanted: bool) {
    if !wanted { if !hud.idle.is_null() { DestroyWindow(hud.idle); hud.idle = null_mut(); } return }
    let k = GetDpiForSystem() as f32 / 96.0;
    let size = (30.0 * k).round() as i32;
    let work = work_area();
    let (x, y) = (work.left + (8.0 * k) as i32, work.bottom - size - (8.0 * k) as i32);
    if !hud.idle.is_null() { let mut at: RECT = std::mem::zeroed(); GetWindowRect(hud.idle, &mut at); if (at.left, at.top) == (x, y) { return } DestroyWindow(hud.idle); }
    hud.idle = CreateWindowExW(WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | graphics::COMPOSED, wide("LinxiqCanvasDot").as_ptr(), null(), WS_POPUP, x, y, size, size, null_mut(), null_mut(), GetModuleHandleW(null()), null());
    if hud.idle.is_null() { return }
    graphics::prepare(hud.idle);
    SetWindowDisplayAffinity(hud.idle, WDA_EXCLUDEFROMCAPTURE);
    if let Some(mut s) = Surface::new(size, size, k) { s.clear(); scene::dot(&s, (15.0, 15.0), 6.0, look::BRAND[0], 2.0, None); s.present(hud.idle, x, y, 220); }
    ShowWindow(hud.idle, SW_SHOWNOACTIVATE);
}
unsafe extern "system" fn dot_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match message { WM_MOUSEACTIVATE => MA_NOACTIVATE as LRESULT, WM_LBUTTONUP => { unfold(); 0 } _ => edge_proc(hwnd, message, wparam, lparam) }
}

unsafe fn tick(hud: &mut Hud) {
    static FIRST: AtomicBool = AtomicBool::new(true);
    if FIRST.swap(false, Ordering::Relaxed) { debug("hud first tick"); }
    let mut m = model();
    let idle = matches!(m.mode, Mode::Hidden | Mode::Ended) && m.canvas.there && m.canvas.dot && !m.canvas.open && !INPUT_LOCK.load(Ordering::Relaxed);
    idle_dot(hud, idle);
    if m.mode == Mode::Ended {
        hud.level = 0.0;
        if hud.shown { destroy_windows(hud); hud.shown = false; debug("hud hidden after remote control ended"); }
        return;
    }
    if INPUT_LOCK.load(Ordering::Relaxed) && m.mode == Mode::Hidden { m = Model { motion: m.motion, canvas: m.canvas, ..locked_model() }; }
    let target = m.mode != Mode::Hidden;
    if target { hud.visible = m; }
    let m = hud.visible.clone();
    if !target { clear_hits(hud.hit); }
    if DISPLAY_CHANGED.swap(false, Ordering::Relaxed) && hud.shown { destroy_windows(hud); hud.shown = false; }
    hud.level = (hud.level + if target { 0.2 } else { -0.25 }).clamp(0.0, 1.0);
    if hud.level <= 0.0 {
        if hud.shown { destroy_windows(hud); hud.shown = false; debug("hud hidden"); }
        return;
    }
    if hud.dark_at.is_none_or(|at| at.elapsed().as_secs() >= 3) { (hud.dark, hud.dark_at) = (dark_apps(), Some(Instant::now())) }
    let showing = !hud.shown;
    if showing { debug("hud show"); frames(hud); create_windows(hud); }
    let edge_alpha = (hud.level * 255.0) as u8;
    if showing || edge_alpha != hud.edge_alpha {
        for (i, (at, screen)) in hud.frames.iter().enumerate() {
            if !showing && graphics::fade(hud.edges[i], edge_alpha) { continue }
            if let Some(image) = render_branch(at, screen, hud.scale) { image.present(hud.edges[i], at.left, at.top, edge_alpha); }
        }
        hud.edge_alpha = edge_alpha;
    }
    draw_pill(hud, &m, target);
    if showing { hud.in_captures = None; }
    // The capture setting goes on windows that already have content, before they are shown.
    let in_captures = IN_CAPTURES.load(Ordering::Relaxed);
    if hud.in_captures != Some(in_captures) {
        let affinity = if in_captures { 0 } else { WDA_EXCLUDEFROMCAPTURE };
        for window in hud.edges.iter().chain([&hud.bar]) { SetWindowDisplayAffinity(*window, affinity); }
        hud.in_captures = Some(in_captures);
    }
    if showing {
        for window in hud.edges.iter().chain([&hud.bar]) { ShowWindow(*window, SW_SHOWNOACTIVATE); }
        hud.shown = true;
        debug("hud shown");
    }
    // Windows that came up later (the canvas's) lie over these: the stop button comes first.
    static RAISED: Mutex<Option<Instant>> = Mutex::new(None);
    if let Ok(mut at) = RAISED.lock() { if at.is_none_or(|at| at.elapsed().as_millis() >= 1000) {
        *at = Some(Instant::now());
        for window in hud.edges.iter().chain([&hud.bar, &hud.hit]) { if !window.is_null() && IsWindowVisible(*window) != 0 { SetWindowPos(*window, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE); } }
    } }
    if target { pointer::sync(primary(), hud.scale, in_captures); } else { pointer::clear(); }
    if target && hud_input() { set_hit_clickable(hud.hit, false); }
}

unsafe fn draw_pill(hud: &mut Hud, m: &Model, target: bool) {
    let hint = if desktop_exclusive() { "远控持有键鼠，点“接管”或连按 3 次 Esc" } else { &m.detail };
    if hud.layer.is_none() || hud.drawn.as_ref().is_none_or(|d| d.model.title != m.title || d.hint != hint || d.model.buttons != m.buttons) { place_pill(hud, m, hint); }
    let r = hud.bar_rect;
    let Some(surface) = hud.layer.as_mut() else { return };
    let mut cursor: POINT = std::mem::zeroed();
    GetCursorPos(&mut cursor);
    let (x, y) = ((cursor.x - r.left) as f32 / hud.scale, (cursor.y - r.top) as f32 / hud.scale);
    let hover = if target && CLICKABLE.load(Ordering::Relaxed) { hud.pill.buttons.iter().enumerate().position(|(i, p)| m.buttons[i].enabled && p.rounded_contains(x, y, p.h / 2.0)) } else { None };
    let busy = GLOBAL.get().and_then(|g| g.pressed.lock().ok()?.clone()).filter(|(_, at)| at.elapsed().as_secs() < 4).map(|(action, _)| action.method);
    let turn = (m.motion && m.running).then(|| (hud.started.elapsed().as_millis() / 60 % 25) as u8);
    let now = Drawn { model: m.clone(), hint: hint.to_owned(), hover, busy, dark: hud.dark, turn };
    let alpha = (hud.level * 255.0) as u8;
    let changed = hud.drawn.as_ref() != Some(&now);
    if changed { scene::pill(surface, &hud.pill, m, &now.hint, now.dark, scene::Press { hover, busy: now.busy.as_deref() }, turn.map(|t| t as f32 / 25.0)); }
    if changed || alpha != hud.alpha {
        if !surface.present(hud.bar, r.left, r.top, alpha) { clear_hits(hud.hit); hud.drawn = None; return }
        hud.alpha = alpha;
    }
    hud.drawn = Some(now);
    if target { show_hits(hud.hit, HitMap::for_model(r, hud.scale, &hud.pill, m)); }
}

unsafe fn clear_hits(window: HWND) {
    *HITS.lock().unwrap() = None;
    *OWNER_DOWN.lock().unwrap() = None;
    if !window.is_null() && IsWindowVisible(window) != 0 { ShowWindow(window, SW_HIDE); }
}

/// Apply an actual Win32 window region. A passive pixel cannot be picked by another process.
unsafe fn show_hits(window: HWND, hits: HitMap) {
    if window.is_null() || HITS.lock().unwrap().as_ref() == Some(&hits) { return; }
    clear_hits(window);
    if hits.buttons.is_empty() { return; }
    let Some(region) = hits.region() else { return; };
    if SetWindowRgn(window, region, 0) == 0 {
        DeleteObject(region);
        return;
    }
    // Windows owns the region after a successful SetWindowRgn.
    let (left, top, right, bottom) = hits.rect;
    if SetWindowPos(window, HWND_TOPMOST, left, top, right - left, bottom - top, SWP_NOACTIVATE) == 0 { return; }
    *HITS.lock().unwrap() = Some(hits);
    ShowWindow(window, SW_SHOWNOACTIVATE);
}

fn press(action: OwnerAction) {
    let Some(g) = GLOBAL.get() else { return };
    let started = Instant::now();
    {
        let mut pressed = g.pressed.lock().unwrap();
        if pressed.as_ref().is_some_and(|(previous, at)| *previous == action && at.elapsed().as_secs() < 4) { return; }
        *pressed = Some((action.clone(), started));
    }
    let (home, ask) = (g.home.clone(), g.ask);
    std::thread::spawn(move || {
        let result = ask(&home, &action.method, action.params);
        if let Some(status) = result.filter(|s| s["desktop"]["ownerHolds"].is_boolean()) {
            let desktop = &status["desktop"];
            LOCAL_DESKTOP.store(desktop["ownerHolds"] == true, Ordering::Relaxed);
            REMOTE_DESKTOP.store(desktop["heldBy"].is_string(), Ordering::Relaxed);
            REMOTE_ENDED.store(desktop["terminated"] == true, Ordering::Relaxed);
            if !hud_input() { pointer::clear(); }
            wake();
        }
        let mut pressed = g.pressed.lock().unwrap();
        if pressed.as_ref().is_some_and(|(_, at)| *at == started) { *pressed = None; }
    });
}

unsafe extern "system" fn edge_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if message == WM_DISPLAYCHANGE || message == WM_SETTINGCHANGE && wparam as u32 == SPI_SETWORKAREA {
        DISPLAY_CHANGED.store(true, Ordering::Relaxed);
        wake();
    }
    if message == WM_MOUSEACTIVATE { return MA_NOACTIVATE as LRESULT; }
    DefWindowProcW(hwnd, message, wparam, lparam)
}

unsafe extern "system" fn hit_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match message {
        SYNC_HIT_WINDOW => { set_hit_clickable(hwnd, false); 0 }
        WM_MOUSEACTIVATE => MA_NOACTIVATE as LRESULT,
        WM_LBUTTONDOWN | WM_LBUTTONUP => {
            let x = (lparam & 0xffff) as i16 as i32;
            let y = ((lparam >> 16) & 0xffff) as i16 as i32;
            let action = action_at(x, y);
            if message == WM_LBUTTONDOWN {
                *OWNER_DOWN.lock().unwrap() = action;
            } else {
                let down = OWNER_DOWN.lock().unwrap().take();
                if let Some(action) = action.filter(|a| down.as_ref() == Some(a)) { press(action); }
            }
            0
        }
        _ => DefWindowProcW(hwnd, message, wparam, lparam),
    }
}

unsafe fn set_click_through(window: HWND, on: bool) {
    if window.is_null() { return; }
    let bit = WS_EX_TRANSPARENT as isize;
    let style = GetWindowLongPtrW(window, GWL_EXSTYLE);
    let next = if on { style | bit } else { style & !bit };
    if next != style { SetWindowLongPtrW(window, GWL_EXSTYLE, next); }
}

unsafe fn set_hit_clickable(window: HWND, clickable: bool) {
    if !window.is_null() && CLICKABLE.swap(clickable, Ordering::Relaxed) != clickable {
        set_click_through(window, !clickable);
        wake();
    }
}

fn top_level_action(x: i32, y: i32) -> Option<OwnerAction> {
    let hits = HITS.lock().ok()?;
    let map = hits.as_ref()?;
    map.at(x - map.rect.0, y - map.rect.1).cloned()
}

/// Keep the input HWND transparent during the whole foreground guard, even between injected events.
/// A physical left press on a real HUD control is routed without activating an HWND.
fn guarded_mouse_action(physical: bool, locked: bool, message: u32, point: POINT) -> bool {
    if !physical { return false; }
    if message == WM_LBUTTONDOWN {
        let action = if locked { top_level_action(point.x, point.y) } else { None };
        let captured = action.is_some();
        *LOCKED_CLICK.lock().unwrap() = action;
        if captured { *OWNER_DOWN.lock().unwrap() = None; }
        captured
    } else if message == WM_LBUTTONUP {
        let down = LOCKED_CLICK.lock().unwrap().take();
        if let Some(down) = down {
            if top_level_action(point.x, point.y).as_ref() == Some(&down) { press(down); }
            true
        } else { false }
    } else { false }
}

fn suppressed_release(message: u32, mouse_data: u32, suppress: bool) -> bool {
    let (bit, down) = match message {
        WM_LBUTTONDOWN | WM_LBUTTONUP => (1, message == WM_LBUTTONDOWN),
        WM_RBUTTONDOWN | WM_RBUTTONUP => (2, message == WM_RBUTTONDOWN),
        WM_MBUTTONDOWN | WM_MBUTTONUP => (4, message == WM_MBUTTONDOWN),
        WM_XBUTTONDOWN | WM_XBUTTONUP => (if mouse_data >> 16 == 2 { 16 } else { 8 }, message == WM_XBUTTONDOWN),
        _ => return false,
    };
    if down && suppress {
        SUPPRESSED_BUTTONS.fetch_or(bit, Ordering::Relaxed);
        true
    } else {
        let captured = SUPPRESSED_BUTTONS.fetch_and(!bit, Ordering::Relaxed) & bit != 0;
        !down && captured
    }
}

/// Local mouse input stays in the HUD while the desktop belongs to remote input.
unsafe extern "system" fn mouse_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let info = &*(lparam as *const MSLLHOOKSTRUCT);
        let physical = info.flags & LLMHF_INJECTED == 0;
        let message = wparam as u32;
        let locked = desktop_exclusive();
        let point = if physical && locked && matches!(message, WM_LBUTTONDOWN | WM_LBUTTONUP) {
            pointer::position().unwrap_or(info.pt)
        } else { info.pt };
        let captured = physical && suppressed_release(message, info.mouseData, locked);
        let control = guarded_mouse_action(physical, locked, message, point);
        if control || captured || physical && locked {
            set_hit_clickable(HIT_WINDOW.load(Ordering::Relaxed) as HWND, false);
            return 1;
        }
        if physical && message == WM_LBUTTONUP {
            let over_button = top_level_action(info.pt.x, info.pt.y).is_some();
            if !over_button { *OWNER_DOWN.lock().unwrap() = None; }
        }
        let clickable = physical && !locked && matches!(message, WM_MOUSEMOVE | WM_LBUTTONDOWN | WM_LBUTTONUP);
        set_hit_clickable(HIT_WINDOW.load(Ordering::Relaxed) as HWND, clickable);
    }
    CallNextHookEx(null_mut(), code, wparam, lparam)
}

/// While the desktop is remote-controlled, key presses are held and Esc ×3 takes over.
unsafe extern "system" fn keyboard_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let info = &*(lparam as *const KBDLLHOOKSTRUCT);
        let injected = info.flags & LLKHF_INJECTED != 0;
        let key_down = matches!(wparam as u32, WM_KEYDOWN | WM_SYSKEYDOWN);
        if !injected && info.vkCode == 0x1B /* VK_ESCAPE */  {
            // Auto-repeat of a held Esc is not a new press.
            let first = key_down && !ESC_DOWN.swap(key_down, Ordering::Relaxed);
            if !key_down { ESC_DOWN.store(false, Ordering::Relaxed); }
            if first && desktop_exclusive() && escape_takes_over() {
                if let Some(action) = HITS.lock().ok().and_then(|hits| hits.as_ref()?.buttons.iter()
                    .find(|button| button.action.method == "interrupt").map(|button| button.action.clone())) {
                    press(action);
                }
                return 1;
            }
            // One Esc takes what is drawn off the screen; the app it was meant for gets it all the same.
            if first && !desktop_exclusive() && CANVAS_UP.load(Ordering::Relaxed) {
                if let Some(g) = GLOBAL.get() { let (home, ask) = (g.home.clone(), g.ask); std::thread::spawn(move || { ask(&home, "canvas", serde_json::json!({ "clear": true })); }); }
            }
        }
        if !injected && key_down && desktop_exclusive() { return 1; }
    }
    CallNextHookEx(null_mut(), code, wparam, lparam)
}

/// One more Esc press: true when it is the third within the takeover window.
fn escape_takes_over() -> bool {
    let Ok(mut presses) = ESCAPES.lock() else { return false };
    presses.retain(|at| at.elapsed().as_millis() < TAKEOVER_WITHIN_MS);
    presses.push(Instant::now());
    if presses.len() >= TAKEOVER_PRESSES { presses.clear(); true } else { false }
}

#[cfg(test)]
mod action_tests {
    use super::*;
    use std::sync::mpsc::{channel, Sender};
    use std::time::Duration;

    #[test]
    fn a_suppressed_release_does_not_leak() {
        assert!(suppressed_release(WM_LBUTTONDOWN,0,true));
        assert!(suppressed_release(WM_LBUTTONUP,0,false));
        assert!(!suppressed_release(WM_LBUTTONUP,0,false));
    }

    #[test]
    fn input_mode_follows_desktop_ownership() {
        RAW_MOUSE.store(true, Ordering::Relaxed);
        let cases = [
            (false, false, false, false, false), // idle, view-only, or Agent background
            (false, true, false, false, true),   // a remote person owns the desktop
            (false, false, true, false, true),   // an Agent holds the foreground guard
            (true, false, true, false, false),   // local takeover wins even before the guard releases
            (true, true, true, false, false),
            (false, true, true, true, false),    // ended sessions never hold input
        ];
        for (local, remote, guard, ended, exclusive) in cases {
            LOCAL_DESKTOP.store(local, Ordering::Relaxed);
            REMOTE_DESKTOP.store(remote, Ordering::Relaxed);
            INPUT_LOCK.store(guard, Ordering::Relaxed);
            REMOTE_ENDED.store(ended, Ordering::Relaxed);
            let key = KBDLLHOOKSTRUCT { vkCode: 0x41, scanCode: 0, flags: 0, time: 0, dwExtraInfo: 0 };
            assert_eq!(hud_input(), exclusive);
            assert_eq!(unsafe { keyboard_hook(0, WM_KEYDOWN as usize, &key as *const _ as isize) }, exclusive as isize);
        }
        for flag in [&RAW_MOUSE, &LOCAL_DESKTOP, &REMOTE_DESKTOP, &INPUT_LOCK, &REMOTE_ENDED] {
            flag.store(false, Ordering::Relaxed);
        }
    }

    #[test]
    fn the_l_is_drawn_whole_across_its_windows() {
        let screen = RECT { left: 0, top: 0, right: 1920, bottom: 1080 };
        let mut all = vec![0u8; 1920 * 1080];
        unsafe {
            for s in strips((1920.0, 1080.0)) {
                let at = RECT { left: s.x as i32, top: s.y as i32, right: (s.x + s.w) as i32, bottom: (s.y + s.h) as i32 };
                let mut image = render_branch(&at, &screen, 1.0).expect("a part of the L");
                let width = image.width as usize;
                for (i, p) in image.pixels().chunks_exact(4).enumerate() { all[(at.top as usize + i / width) * 1920 + at.left as usize + i % width] = p[3]; }
            }
        }
        for y in (10..1040).step_by(5) { assert_eq!(all[y * 1920 + 3], 255, "down the left edge at {y}"); }
        for x in (40..1910).step_by(5) { assert_eq!(all[1076 * 1920 + x], 255, "along the lower edge at {x}"); }
        assert_eq!(all[1079 * 1920], 0, "its corner is round");
        assert_eq!((all[500 * 1920 + 900], all[3 * 1920 + 900]), (0, 0));
    }

    static ROUTED: OnceLock<Sender<String>> = OnceLock::new();
    fn record(_home: &Path, action: &str, params: serde_json::Value) -> Option<serde_json::Value> {
        let _ = params;
        ROUTED.get()?.send(action.to_owned()).ok()?;
        Some(serde_json::json!({}))
    }
    fn click(window: HWND, plate: Plate, scale: f32) {
        let x = ((plate.x + plate.w / 2.0) * scale) as i32;
        let y = ((plate.y + plate.h / 2.0) * scale) as i32;
        unsafe { SendMessageW(window, WM_LBUTTONDOWN, 1, (x | (y << 16)) as LPARAM); SendMessageW(window, WM_LBUTTONUP, 0, (x | (y << 16)) as LPARAM); }
    }

    #[test]
    fn native_window_picks_only_enabled_buttons_and_routes_them_to_the_owner_pipe() {
        let (tx, rx) = channel();
        assert!(ROUTED.set(tx).is_ok());
        let mk = |label: &str, action: &str, enabled| Button { label: label.to_owned(), action: action.to_owned(), enabled };
        let mut model = Model { mode: Mode::Agent, badge: "远控中", buttons: vec![
            mk("接管", "interrupt", true), mk("交还给 AI", "handback", false), mk("结束远控", "terminate", true),
        ], ..Default::default() };
        let layout = Pill::new(Plate { x: 0.0, y: 0.0, w: 1100.0, h: 720.0 }, "Codex 正在操作这台电脑", "正在：点击", &["接管", "交还给 AI", "结束远控"]);
        let scale = 1.5;
        let rect = RECT { left: -30000, top: -30000, right: -28350, bottom: -28920 };
        assert!(GLOBAL.set(Global { model: Mutex::new(model.clone()), home: std::env::temp_dir(), ask: record,
            pressed: Mutex::new(None) }).is_ok());
        unsafe {
            let instance = GetModuleHandleW(null());
            let name = wide("LinxiqHudActionTest");
            let mut def: WNDCLASSW = std::mem::zeroed();
            def.hInstance = instance;
            def.lpszClassName = name.as_ptr();
            def.lpfnWndProc = Some(hit_proc);
            assert_ne!(RegisterClassW(&def), 0);
            let window = CreateWindowExW(WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                name.as_ptr(), null(), WS_POPUP, rect.left, rect.top, 1, 1, null_mut(), null_mut(), instance, null());
            assert!(!window.is_null());
            assert_ne!(SetLayeredWindowAttributes(window, 0, 1, LWA_ALPHA), 0);
            show_hits(window, HitMap::for_model(rect, scale, &layout, &model));
            let region = CreateRectRgn(0, 0, 0, 0);
            assert_ne!(GetWindowRgn(window, region), 0);
            let present = |p: Plate| PtInRegion(region, ((p.x+p.w/2.0)*scale) as i32, ((p.y+p.h/2.0)*scale) as i32) != 0;
            for passive in [layout.title, layout.detail, layout.buttons[1]] {
                assert!(!present(passive), "a passive area is in the actual Win32 window region");
            }
            assert_eq!(PtInRegion(region, 1, 1), 0);
            assert!(present(layout.buttons[0]) && present(layout.buttons[2]));
            DeleteObject(region);
            assert_eq!(SendMessageW(window, WM_MOUSEACTIVATE, 0, 0), MA_NOACTIVATE as LRESULT);
            set_hit_clickable(window, true);
            SendMessageW(window, SYNC_HIT_WINDOW, 0, 0);
            assert_ne!(GetWindowLongPtrW(window, GWL_EXSTYLE) & WS_EX_TRANSPARENT as isize, 0);
            click(window, layout.buttons[1], scale);
            let start = layout.buttons[2];
            let (x,y) = ((start.x*scale+1.0) as i32, (start.y*scale+1.0) as i32);
            SendMessageW(window, WM_LBUTTONUP, 0, (x | y << 16) as LPARAM);
            assert!(rx.try_recv().is_err());
            for (index, expected) in [(0,"interrupt"),(2,"terminate")] {
                click(window, layout.buttons[index], scale);
                assert_eq!(rx.recv_timeout(Duration::from_secs(2)).unwrap(), expected);
            }
            let plate = layout.buttons[0];
            let point = POINT { x:rect.left+((plate.x+plate.w/2.0)*scale) as i32, y:rect.top+((plate.y+plate.h/2.0)*scale) as i32 };
            assert!(!guarded_mouse_action(false,true,WM_LBUTTONDOWN,point), "injected event reaches the desktop");
            assert!(guarded_mouse_action(true,true,WM_LBUTTONDOWN,point));
            assert!(guarded_mouse_action(true,true,WM_LBUTTONUP,point));
            assert_eq!(rx.recv_timeout(Duration::from_secs(2)).unwrap(), "interrupt");
            assert_ne!(GetWindowLongPtrW(window, GWL_EXSTYLE) & WS_EX_TRANSPARENT as isize, 0);
            model.buttons[1] = mk("交还给 AI", "handback", true);
            *GLOBAL.get().unwrap().model.lock().unwrap() = model.clone();
            show_hits(window, HitMap::for_model(rect, scale, &layout, &model));
            click(window, layout.buttons[1], scale);
            assert_eq!(rx.recv_timeout(Duration::from_secs(2)).unwrap(), "handback");
            click(window, layout.title, scale);
            assert!(rx.try_recv().is_err(), "passive surfaces never dispatch an owner action");
            clear_hits(window);
            assert_eq!(IsWindowVisible(window), 0);
            click(window, layout.buttons[2], scale);
            assert!(rx.try_recv().is_err());
            DestroyWindow(window);
            UnregisterClassW(name.as_ptr(), instance);
        }
    }
}
