//! On-screen HUD while an Agent operates this computer's desktop: a breathing glow around the
//! primary screen and a small bar near the bottom with what the Agent is doing and three buttons:
//! stop (the person here takes the desktop), hand back, and end the remote control.
//!
//! - Nothing of it appears in screenshots (WDA_EXCLUDEFROMCAPTURE), so the Agent and the decision
//!   service see the desktop as it is.
//! - The glow never takes input. The bar takes clicks only from a person: a low-level mouse hook makes
//!   it click-through whenever the mouse input is injected (the Agent's), so the Agent's clicks reach
//!   the window underneath; physical mouse input makes it clickable again.
//! - It never takes focus (WS_EX_NOACTIVATE, MA_NOACTIVATE), so the Agent's target window keeps it.
//! - While the Agent sends real (foreground) input, the runtime's input lock is on: the hooks drop the
//!   person's key presses and mouse clicks (not the Agent's injected ones), except clicks on the bar,
//!   so 停止 / 终止远控 always work. Pointer movement and key releases pass (no key stays stuck).
//!   The hooks stay installed while the tray runs; they only act while the lock is on.
//!
//! - Watch mode: while someone operates this computer remotely (a person through a remote view, or an
//!   Agent), the person here only watches. The pointer still moves, but over a shield: an invisible window
//!   over all screens (not in captures) under the bar, so the windows below get no clicks and no hover, and
//!   the pointer shows 🚫. Physical key presses, and clicks and wheel turns off the bar, are dropped (key
//!   releases pass, so nothing stays down; Ctrl+Alt+Del is the system's and always works). The bar's
//!   停止 takes over, and so do three quick presses of Esc: input passes from then until that operation
//!   ends. Injected input (the Agent's, the remote person's) makes the shield click-through like the bar.
//!   While the runtime holds input for a coordinate action, the shield is hidden so native hit
//!   testing reaches the target before any injected event arrives. The hooks still hold local input.
//!   Agents' cards (linxiq-card, window class "linxiq-card") stay usable: clicks on them and keys while one has
//!   focus pass.
//!
//! The tray sets the model from the runtime's status; buttons call the runtime's control pipe. Without the
//! runtime's status (it stopped, the tray lost it) the model is hidden and nothing is locked.

#[path = "hud_graphics.rs"]
mod graphics;
#[path = "hud_scene.rs"]
mod scene;
use crate::hud_layout::{Plate, Rail};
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
    /// An Agent operates the desktop (cyan).
    Agent,
    /// The person here holds the desktop, is asked to do something, or someone else took over (orange).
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
    /// Someone operates this computer remotely: watch mode (see the module notes).
    pub watch: bool,
}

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
    pressed: Mutex<Option<(String, Instant)>>,
}
static GLOBAL: OnceLock<Global> = OnceLock::new();
static BAR: AtomicUsize = AtomicUsize::new(0);
/// The watch-mode shield (see the module notes), 0 while there is none.
static SHIELD: AtomicUsize = AtomicUsize::new(0);
static CLICKABLE: AtomicBool = AtomicBool::new(true);
/// Show the HUD in screen captures too (remote desktop apps, and the Agent's screenshots).
static IN_CAPTURES: AtomicBool = AtomicBool::new(false);
/// The runtime's input lock: the Agent is sending real input, the person's waits.
static INPUT_LOCK: AtomicBool = AtomicBool::new(false);
const SYNC_SHIELD: u32 = WM_APP + 1;
struct HitMap {
    origin: (i32, i32),
    scale: f32,
    buttons: Vec<(Plate, String)>,
}
impl HitMap {
    fn for_model(origin: (i32, i32), scale: f32, rail: &Rail, model: &Model) -> Self {
        let buttons = model.buttons.iter().zip(&rail.buttons).filter(|(b, _)| b.enabled)
            .map(|(b, cell)| (*cell, b.action.clone())).collect();
        Self { origin, scale, buttons }
    }
}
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

fn action_at(x: i32, y: i32, screen: bool) -> Option<String> {
    let hits = HITS.lock().ok()?;
    let hits = hits.as_ref()?;
    let (ox, oy) = if screen { hits.origin } else { (0, 0) };
    let (x, y) = ((x - ox) as f32 / hits.scale, (y - oy) as f32 / hits.scale);
    hits.buttons.iter().find(|(cell, _)| cell.contains(x, y)).map(|(_, action)| action.clone())
}
/// Watch mode: the person here only watches (every physical input is dropped).
static WATCH: AtomicBool = AtomicBool::new(false);
/// The person here took over with Esc ×3: their input passes until the watch state ends.
static TAKEN: AtomicBool = AtomicBool::new(false);
/// Esc presses toward a takeover (key downs, not auto-repeat), and whether Esc is down now.
static ESCAPES: Mutex<Vec<Instant>> = Mutex::new(Vec::new());
static ESC_DOWN: AtomicBool = AtomicBool::new(false);
/// When the person last tried to use the locked mouse or keyboard: the bar's hint lights up.
static NUDGED: Mutex<Option<Instant>> = Mutex::new(None);
const TAKEOVER_PRESSES: usize = 3;
const TAKEOVER_WITHIN_MS: u128 = 1500;

/// When the tray last confirmed the watch state: a lock nobody refreshes (the tray's loop stuck) lapses.
static WATCH_AT: Mutex<Option<Instant>> = Mutex::new(None);
const WATCH_FRESH_MS: u128 = 3000;

fn watching() -> bool {
    WATCH.load(Ordering::Relaxed) && !TAKEN.load(Ordering::Relaxed)
        && WATCH_AT.lock().ok().and_then(|at| *at).is_some_and(|at| at.elapsed().as_millis() < WATCH_FRESH_MS)
}

fn nudge() { if let Ok(mut at) = NUDGED.lock() { *at = Some(Instant::now()); } }

/// A card an Agent shows on this screen (linxiq-card, show_card): its windows' class is "linxiq-card" (the card
/// program's CLASS). Watch mode lets a person use it (click its buttons, type in its fields).
unsafe fn is_card(window: HWND) -> bool {
    if window.is_null() { return false }
    let root = GetAncestor(window, GA_ROOT);
    let mut class = [0u16; 32];
    let length = GetClassNameW(root, class.as_mut_ptr(), class.len() as i32);
    length > 0 && String::from_utf16_lossy(&class[..length as usize]) == "linxiq-card"
}

/// Hold the person's input back and admit the Agent's coordinate hit tests.
pub fn set_input_lock(on: bool) {
    if INPUT_LOCK.swap(on, Ordering::Relaxed) != on {
        wake();
        let shield = SHIELD.load(Ordering::Relaxed) as HWND;
        if !shield.is_null() {
            // The status watcher acknowledges the lock after the HUD thread can see its new style.
            unsafe { SendMessageTimeoutW(shield, SYNC_SHIELD, 0, 0, SMTO_ABORTIFHUNG, 200, null_mut()); }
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
const CYAN: [u8; 3] = [20, 170, 195];
const ORANGE: [u8; 3] = [245, 124, 0];

/// What the HUD shows; Mode::Hidden fades it out. The model's watch flag switches watch mode; when the
/// operation ends (no watch), a takeover is forgotten, so the next remote operation locks again.
pub fn set(model: Model) {
    let watch = model.watch && model.mode != Mode::Hidden;
    if WATCH.swap(watch, Ordering::Relaxed) != watch { debug(&format!("watch {watch}")); }
    if !watch { TAKEN.store(false, Ordering::Relaxed); }
    if let Ok(mut at) = WATCH_AT.lock() { *at = Some(Instant::now()); }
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
struct RailState {
    model: Model,
    hint: String,
    nudged: bool,
    hover: Option<usize>,
    busy: Option<String>,
}

struct Hud {
    /// Four glow windows per monitor, with their frames and sides (0 top, 1 bottom, 2 left, 3 right).
    edges: Vec<HWND>,
    bar: HWND,
    shown: bool,
    level: f32,
    /// 0 idle … 1 a step running, eased toward its target so steps in quick succession do not blink the glow.
    energy: f32,
    color: [u8; 3],
    dibs: Vec<Option<Dib>>,
    frames: Vec<(RECT, usize)>,
    bar_rect: RECT,
    rail: Rail,
    layer: Option<Surface>,
    last_rail: Option<RailState>,
    pulse_frame: Option<u64>,
    last_alpha: u8,
    last_edge_alpha: u8,
    visible_model: Model,
    scale: f32,
    started: Instant,
    edge_class: Vec<u16>,
    bar_class: Vec<u16>,
    shield_class: Vec<u16>,
    shield: HWND,
    /// The capture setting applied to the current windows.
    in_captures: Option<bool>,
}
thread_local! { static HUD: RefCell<Option<Hud>> = const { RefCell::new(None) }; }

/// Small edge marks at the ends of each monitor; the middle pixels remain transparent.
unsafe fn render(width: i32, height: i32, color: [u8; 3], side: usize, scale: f32) -> Option<Dib> {
    let mut image = Dib::new(width, height)?;
    let pixels = image.pixels();
    for y in 0..height {
        for x in 0..width {
            let (along, span, depth) = match side {
                0 => (x, width, y), 1 => (x, width, height - 1 - y),
                2 => (y, height, x), _ => (y, height, width - 1 - x),
            };
            let end = along.min(span - 1 - along) as f32 / scale;
            let fade = (1.0 - end / 48.0).clamp(0.0, 1.0);
            let a = (fade * (1.0 - depth as f32 / (3.0 * scale)).max(0.0) * 172.0) as u32;
            let i = ((y * width + x) * 4) as usize;
            pixels[i..i + 4].copy_from_slice(&[(color[2] as u32 * a / 255) as u8,
                (color[1] as u32 * a / 255) as u8, (color[0] as u32 * a / 255) as u8, a as u8]);
        }
    }
    Some(image)
}

unsafe fn run() {
    let Some(_graphics) = GraphicsRuntime::start() else { debug("GDI+ could not start"); return; };
    let instance = GetModuleHandleW(null());
    let (edge_class, bar_class, shield_class) = (wide("LinxiqHudEdge"), wide("LinxiqHudBar"), wide("LinxiqHudShield"));
    let mut class: WNDCLASSW = std::mem::zeroed();
    class.lpfnWndProc = Some(edge_proc);
    class.hInstance = instance;
    class.lpszClassName = edge_class.as_ptr();
    RegisterClassW(&class);
    class.lpfnWndProc = Some(bar_proc);
    class.lpszClassName = bar_class.as_ptr();
    class.hCursor = LoadCursorW(null_mut(), IDC_ARROW);
    RegisterClassW(&class);
    class.lpfnWndProc = Some(shield_proc);
    class.lpszClassName = shield_class.as_ptr();
    class.hCursor = LoadCursorW(null_mut(), IDC_NO);
    class.hbrBackground = GetStockObject(BLACK_BRUSH) as HBRUSH;
    RegisterClassW(&class);
    HUD.with(|hud| {
        *hud.borrow_mut() = Some(Hud {
            edges: Vec::new(), bar: null_mut(), shown: false, level: 0.0, energy: 0.0, color: [0; 3], dibs: Vec::new(), frames: Vec::new(),
            bar_rect: std::mem::zeroed(), rail: Rail::new(720.0, 0), layer: None, last_rail: None,
            pulse_frame: None, last_alpha: 0, last_edge_alpha: 0, visible_model: Model::default(), scale: 1.0, started: Instant::now(), edge_class, bar_class, shield_class, shield: null_mut(), in_captures: None,
        })
    });
    // Low-level hooks on this thread (it pumps messages): the bar's click-through and the input lock.
    SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), GetModuleHandleW(null()), 0);
    SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook), GetModuleHandleW(null()), 0);
    // A thread timer (WM_TIMER without a window): the windows exist only while the HUD is shown.
    let mut interval = 250;
    let mut timer = SetTimer(null_mut(), 0, interval, None);
    HUD_THREAD.store(windows_sys::Win32::System::Threading::GetCurrentThreadId(), Ordering::Release);
    debug(&format!("hud thread {} ready", windows_sys::Win32::System::Threading::GetCurrentThreadId()));
    let mut message: MSG = std::mem::zeroed();
    while GetMessageW(&mut message, null_mut(), 0, 0) > 0 {
        if message.hwnd.is_null() && (message.message == WM_TIMER || message.message == HUD_CHANGED) {
            if message.message == HUD_CHANGED { WAKE_PENDING.store(false, Ordering::Release); }
            let rail = HUD.with(|hud| {
                let Ok(mut slot) = hud.try_borrow_mut() else { return false };
                slot.as_mut().is_some_and(|hud| { tick(hud); hud.shown })
            });
            let operators = ops::tick();
            let next = if rail || operators { 33 } else { 250 };
            if next != interval {
                KillTimer(null_mut(), timer);
                timer = SetTimer(null_mut(), 0, next, None);
                interval = next;
            }
            continue;
        }
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
    HUD_THREAD.store(0, Ordering::Release);
    KillTimer(null_mut(), timer);
}

/// The HUD's windows, made for each showing (one set of glow windows per monitor present then),
/// given content, capture setting and position, shown, and destroyed when the HUD has faded out.
unsafe fn create_windows(hud: &mut Hud) {
    let instance = GetModuleHandleW(null());
    let glow = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
    hud.edges = hud.frames.iter().map(|_| CreateWindowExW(glow, hud.edge_class.as_ptr(), null(), WS_POPUP, 0, 0, 1, 1, null_mut(), null_mut(), instance, null())).collect();
    // The shield before the bar: the bar stays above it. Alpha 1 of 255: invisible but hit by the pointer
    // (a layered window takes the pointer where its alpha is not zero).
    let (vx, vy, vw, vh) = (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN), GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN));
    hud.shield = CreateWindowExW(WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, hud.shield_class.as_ptr(), null(), WS_POPUP, vx, vy, vw, vh, null_mut(), null_mut(), instance, null());
    SetLayeredWindowAttributes(hud.shield, 0, 1, LWA_ALPHA);
    SetWindowDisplayAffinity(hud.shield, WDA_EXCLUDEFROMCAPTURE);
    SHIELD.store(hud.shield as usize, Ordering::Relaxed);
    set_click_through(hud.shield, INPUT_LOCK.load(Ordering::Relaxed));
    hud.bar = CreateWindowExW(WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, hud.bar_class.as_ptr(), null(), WS_POPUP, 0, 0, 1, 1, null_mut(), null_mut(), instance, null());
    CLICKABLE.store(true, Ordering::Relaxed);
    BAR.store(hud.bar as usize, Ordering::Relaxed);
}

unsafe fn destroy_windows(hud: &mut Hud) {
    BAR.store(0, Ordering::Relaxed);
    SHIELD.store(0, Ordering::Relaxed);
    if !hud.shield.is_null() { DestroyWindow(hud.shield); hud.shield = null_mut(); }
    *HITS.lock().unwrap() = None;
    hud.layer = None;
    hud.last_rail = None;
    hud.pulse_frame = None;
    hud.last_alpha = 0;
    hud.last_edge_alpha = 0;
    for edge in hud.edges.drain(..) { if !edge.is_null() { DestroyWindow(edge); } }
    if !hud.bar.is_null() { DestroyWindow(hud.bar); hud.bar = null_mut(); }
}

/// Shown when the lock comes before the status poll has shown the Agent.
fn locked_model() -> Model {
    let button = |label: &str, action: &str| Button { label: label.into(), action: action.into(), enabled: true };
    Model { mode: Mode::Agent, badge: "远控中", title: "Agent 正在操作这台电脑".into(), detail: String::new(), running: true, watch: false,
        buttons: vec![button("停止", "interrupt"), Button { label: "交还".into(), action: "handback".into(), enabled: false }, button("终止远控", "terminate")] }
}

fn model() -> Model {
    GLOBAL.get().map(|g| g.model.lock().unwrap().clone()).unwrap_or_default()
}

unsafe extern "system" fn add_monitor(_monitor: HMONITOR, _dc: HDC, rect: *mut RECT, list: LPARAM) -> BOOL {
    (*(list as *mut Vec<RECT>)).push(*rect);
    1
}

/// The glow around every monitor (virtual-screen coordinates, physical pixels).
unsafe fn frames(hud: &mut Hud) {
    hud.scale = GetDpiForSystem() as f32 / 96.0;
    let mut monitors: Vec<RECT> = Vec::new();
    EnumDisplayMonitors(null_mut(), null(), Some(add_monitor), &mut monitors as *mut Vec<RECT> as LPARAM);
    if monitors.is_empty() {
        monitors.push(RECT { left: 0, top: 0, right: GetSystemMetrics(SM_CXSCREEN), bottom: GetSystemMetrics(SM_CYSCREEN) });
    }
    let t = (3.0 * hud.scale).ceil() as i32;
    hud.frames = monitors.iter().flat_map(|m| [
        (RECT { left: m.left, top: m.top, right: m.right, bottom: m.top + t }, 0),
        (RECT { left: m.left, top: m.bottom - t, right: m.right, bottom: m.bottom }, 1),
        (RECT { left: m.left, top: m.top, right: m.left + t, bottom: m.bottom }, 2),
        (RECT { left: m.right - t, top: m.top, right: m.right, bottom: m.bottom }, 3),
    ]).collect();
    hud.dibs.clear();
}

/// The bar near the bottom of the primary monitor's work area.
unsafe fn place_bar(hud: &mut Hud, buttons: usize) {
    let mut work: RECT = std::mem::zeroed();
    SystemParametersInfoW(SPI_GETWORKAREA, 0, &mut work as *mut RECT as _, 0);
    hud.rail = Rail::new((work.right - work.left) as f32 / hud.scale - 16.0, buttons);
    let (bw, bh) = ((hud.rail.width * hud.scale).ceil() as i32, (hud.rail.height * hud.scale).ceil() as i32);
    let x = work.left + (work.right - work.left - bw) / 2;
    let y = (work.bottom - bh - (16.0 * hud.scale) as i32).max(work.top);
    hud.bar_rect = RECT { left: x, top: y, right: x + bw, bottom: y + bh };
    hud.layer = Surface::new(bw, bh, hud.scale);
    hud.last_rail = None;
    hud.pulse_frame = None;
}

unsafe fn tick(hud: &mut Hud) {
    static FIRST: AtomicBool = AtomicBool::new(true);
    if FIRST.swap(false, Ordering::Relaxed) { debug("hud first tick"); }
    let mut m = model();
    if INPUT_LOCK.load(Ordering::Relaxed) && m.mode == Mode::Hidden { m = locked_model(); }
    let target = m.mode != Mode::Hidden;
    if target { hud.visible_model = m; }
    let m = hud.visible_model.clone();
    if !target { *HITS.lock().unwrap() = None; }
    if DISPLAY_CHANGED.swap(false, Ordering::Relaxed) && hud.shown {
        destroy_windows(hud);
        hud.shown = false;
    }
    hud.level = (hud.level + if target { 0.12 } else { -0.18 }).clamp(0.0, 1.0);
    // The last fade-out frames go straight to destroying the windows (no fully transparent frame).
    if !target && hud.level < 0.05 { hud.level = 0.0; }
    if hud.level <= 0.0 {
        if hud.shown {
            destroy_windows(hud);
            hud.shown = false;
            debug("hud hidden");
        }
        return;
    }
    let showing = !hud.shown;
    if showing {
        debug("hud show");
        frames(hud);
        create_windows(hud);
    }
    if showing || hud.rail.buttons.len() != m.buttons.len() || hud.layer.is_none() { place_bar(hud, m.buttons.len()); }
    let color = if m.mode == Mode::Attention && !m.watch { ORANGE } else { CYAN };
    let new_color = color != hud.color || hud.dibs.is_empty();
    if new_color {
        hud.color = color;
        debug("hud render");
        hud.dibs = hud.frames.iter().map(|(r, side)| render(r.right - r.left, r.bottom - r.top, color, *side, hud.scale)).collect();
    }
    // Breathing: a slow, deep, smooth swell (about 3 s a breath), brighter while a step runs. The step's start and
    // end ease in (energy), so quick steps never make it jump.
    let phase = hud.started.elapsed().as_secs_f32() * std::f32::consts::TAU / 3.2;
    hud.energy += ((if m.running { 1.0 } else { 0.0 }) - hud.energy) * 0.04;
    let breath = 0.5 - 0.5 * phase.cos(); // 0 … 1, eased at both ends
    let pulse = (0.32 + 0.12 * hud.energy) + (0.5 + 0.06 * hud.energy) * breath;
    let edge_alpha = if target && !m.buttons.is_empty() { (hud.level * pulse * 160.0) as u8 } else { 0 };
    if showing || new_color || edge_alpha != hud.last_edge_alpha {
        for (i, entry) in hud.dibs.iter().enumerate() {
            if let Some(dib) = entry {
                let r = hud.frames[i].0;
                dib.present(hud.edges[i], r.left, r.top, edge_alpha);
            }
        }
        hud.last_edge_alpha = edge_alpha;
    }
    // The shield while watching (and the HUD is not fading out), kept on top, under the bar.
    let shield = watching() && target && !INPUT_LOCK.load(Ordering::Relaxed);
    let shield_changed = !hud.shield.is_null() && (IsWindowVisible(hud.shield) != 0) != shield;
    if shield_changed {
        ShowWindow(hud.shield, if shield { SW_SHOWNOACTIVATE } else { SW_HIDE });
        if shield { SetWindowPos(hud.shield, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE); }
        debug(&format!("shield {shield}"));
    }
    // Put on top once, when shown: Agents' cards (raised by linxiq-card) stay above it, usable in watch mode.
    draw_rail(hud, &m, target);
    if showing || (shield && shield_changed) { SetWindowPos(hud.bar, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE); }
    if showing {
        hud.in_captures = None;
    }
    // The capture setting goes on windows that already have content, before they are shown.
    let in_captures = IN_CAPTURES.load(Ordering::Relaxed);
    if hud.in_captures != Some(in_captures) {
        let affinity = if in_captures { 0 } else { WDA_EXCLUDEFROMCAPTURE };
        for edge in &hud.edges { SetWindowDisplayAffinity(*edge, affinity); }
        SetWindowDisplayAffinity(hud.bar, affinity);
        hud.in_captures = Some(in_captures);
    }
    if showing {
        for edge in &hud.edges { ShowWindow(*edge, SW_SHOWNOACTIVATE); }
        ShowWindow(hud.bar, SW_SHOWNOACTIVATE);
        hud.shown = true;
        debug("hud shown");
    }
}

unsafe fn draw_rail(hud: &mut Hud, m: &Model, target: bool) {
    let Some(surface) = hud.layer.as_mut() else { return };
    let r = hud.bar_rect;
    let watch = m.watch && watching();
    let nudged = watch && NUDGED.lock().ok().and_then(|t| *t).is_some_and(|at| at.elapsed().as_millis() < 1200);
    let hint = if watch { if nudged { "键鼠已锁定 · 连按 3 次 Esc 接管" } else { "停止或连按 3 次 Esc 接管" } }
        else if INPUT_LOCK.load(Ordering::Relaxed) && m.mode == Mode::Agent { "前台操作中 · 停止可接管" }
        else if m.detail.is_empty() { &m.title } else { &m.detail };
    let mut cursor: POINT = std::mem::zeroed();
    GetCursorPos(&mut cursor);
    let (x, y) = ((cursor.x - r.left) as f32 / hud.scale, (cursor.y - r.top) as f32 / hud.scale);
    let hover = hud.rail.buttons.iter().enumerate().position(|(i, cell)| m.buttons[i].enabled && cell.contains(x, y));
    let busy = GLOBAL.get().and_then(|g| g.pressed.lock().ok()?.clone()).filter(|(_, at)| at.elapsed().as_secs() < 4).map(|(action, _)| action);
    let state = RailState { model: m.clone(), hint: hint.to_owned(), nudged, hover, busy };
    let changed = hud.last_rail.as_ref() != Some(&state);
    if changed {
        scene::rail(surface, &hud.rail, m, &state.hint, nudged, hover, state.busy.as_deref());
        surface.remember();
        hud.last_rail = Some(state);
    }
    let pulse = if target && m.watch && !m.buttons.is_empty() {
        Some((hud.started.elapsed().as_millis() / 75 % 40) as u64)
    } else { None };
    let alpha = (hud.level * 255.0) as u8;
    if changed || pulse != hud.pulse_frame {
        surface.restore();
        if let Some(frame) = pulse { scene::rail_pulse(surface, &hud.rail, frame as f32 / 39.0); }
    }
    if changed || pulse != hud.pulse_frame || alpha != hud.last_alpha {
        if !surface.present(hud.bar, r.left, r.top, alpha) {
            *HITS.lock().unwrap() = None;
            hud.last_rail = None;
            return;
        }
        hud.pulse_frame = pulse;
        hud.last_alpha = alpha;
    }
    if target {
        let mut hits = HITS.lock().unwrap();
        if changed || hits.is_none() {
            *hits = Some(HitMap::for_model((r.left, r.top), hud.scale, &hud.rail, m));
        }
    }
}

fn press_action(action: String) { press(action) }

fn press(action: String) {
    let Some(g) = GLOBAL.get() else { return };
    let started = Instant::now();
    {
        let mut pressed = g.pressed.lock().unwrap();
        if pressed.as_ref().is_some_and(|(previous, at)| *previous == action && at.elapsed().as_secs() < 4) { return; }
        *pressed = Some((action.clone(), started));
    }
    let (home, ask) = (g.home.clone(), g.ask);
    std::thread::spawn(move || {
        ask(&home, &action, serde_json::json!({}));
        let mut pressed = g.pressed.lock().unwrap();
        if pressed.as_ref().is_some_and(|(_, at)| *at == started) { *pressed = None; }
    });
}

unsafe extern "system" fn edge_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if message == WM_MOUSEACTIVATE { return MA_NOACTIVATE as LRESULT; }
    DefWindowProcW(hwnd, message, wparam, lparam)
}

/// The watch-mode shield takes the person's pointer and does nothing with it: no activation, clicks eaten.
unsafe extern "system" fn shield_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match message {
        SYNC_SHIELD => {
            // The driver checks the top HWND before sending any pointer event.
            let locked = INPUT_LOCK.load(Ordering::Relaxed);
            if locked { ShowWindow(hwnd, SW_HIDE); }
            set_click_through(hwnd, locked || !CLICKABLE.load(Ordering::Relaxed));
            0
        }
        WM_MOUSEACTIVATE => MA_NOACTIVATEANDEAT as LRESULT,
        WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_MOUSEWHEEL => { nudge(); 0 }
        _ => DefWindowProcW(hwnd, message, wparam, lparam),
    }
}

unsafe extern "system" fn bar_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match message {
        WM_PAINT => { ValidateRect(hwnd, null()); 0 }
        WM_DISPLAYCHANGE | WM_DPICHANGED | WM_SETTINGCHANGE => { DISPLAY_CHANGED.store(true, Ordering::Relaxed); 0 }
        WM_MOUSEACTIVATE => MA_NOACTIVATE as LRESULT,
        WM_SETCURSOR => {
            let mut point: POINT = std::mem::zeroed();
            GetCursorPos(&mut point);
            let over = action_at(point.x, point.y, true).is_some();
            SetCursor(LoadCursorW(null_mut(), if over { IDC_HAND } else { IDC_ARROW }));
            1
        }
        WM_LBUTTONUP => {
            let (x, y) = ((lparam & 0xffff) as i16 as i32, ((lparam >> 16) & 0xffff) as i16 as i32);
            if let Some(action) = action_at(x, y, false) {
                // 停止 in watch mode: the person's input passes at once, not after the runtime's next status.
                if action == "interrupt" && watching() { TAKEN.store(true, Ordering::Relaxed); debug("watch: taken over with 停止"); }
                press(action);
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

/// The Agent's (injected) mouse input passes through the bar; a person's makes it clickable.
/// Under the input lock a person's clicks and wheel are dropped, except on the bar.
unsafe extern "system" fn mouse_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let info = &*(lparam as *const MSLLHOOKSTRUCT);
        let injected = info.flags & LLMHF_INJECTED != 0;
        // Watch mode and the input lock: a person's clicks and wheel off the bar are dropped; the pointer moves
        // (over the shield in watch mode, so nothing below sees it).
        let locked = watching() || INPUT_LOCK.load(Ordering::Relaxed);
        if !injected && wparam as u32 != WM_MOUSEMOVE && locked {
            let on_bar = action_at(info.pt.x, info.pt.y, true).is_some();
            if !on_bar && !is_card(WindowFromPoint(info.pt)) { if watching() { nudge(); } return 1; }
        }
        // Injected input goes through the bar and the shield to the window below; a person's is theirs.
        let (bar, shield) = (BAR.load(Ordering::Relaxed) as HWND, SHIELD.load(Ordering::Relaxed) as HWND);
        if !bar.is_null() && CLICKABLE.load(Ordering::Relaxed) == injected {
            set_click_through(bar, injected);
            set_click_through(shield, injected || INPUT_LOCK.load(Ordering::Relaxed));
            CLICKABLE.store(!injected, Ordering::Relaxed);
        }
    }
    CallNextHookEx(null_mut(), code, wparam, lparam)
}

/// Under the input lock or in watch mode a person's key presses are dropped; releases pass, so no key
/// stays down. In watch mode three quick Esc presses take over.
unsafe extern "system" fn keyboard_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let info = &*(lparam as *const KBDLLHOOKSTRUCT);
        let injected = info.flags & LLKHF_INJECTED != 0;
        let press = matches!(wparam as u32, WM_KEYDOWN | WM_SYSKEYDOWN);
        if !injected && info.vkCode == 0x1B /* VK_ESCAPE */  {
            // Auto-repeat of a held Esc is not a new press.
            let first = press && !ESC_DOWN.swap(press, Ordering::Relaxed);
            if !press { ESC_DOWN.store(false, Ordering::Relaxed); }
            if first && watching() && escape_takes_over() {
                TAKEN.store(true, Ordering::Relaxed);
                debug("watch: taken over with Esc");
                press_action("interrupt".into());
                return 1;
            }
        }
        if !injected && press && watching() && !is_card(GetForegroundWindow()) { nudge(); return 1; }
        if !injected && press && INPUT_LOCK.load(Ordering::Relaxed) { return 1; }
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

    static ROUTED: OnceLock<Sender<String>> = OnceLock::new();
    fn record(_home: &Path, action: &str, _: serde_json::Value) -> Option<serde_json::Value> {
        ROUTED.get()?.send(action.to_owned()).ok()?;
        Some(serde_json::json!({}))
    }
    fn click(window: HWND, plate: Plate, scale: f32) {
        let x = ((plate.x + plate.w / 2.0) * scale) as i32;
        let y = ((plate.y + plate.h / 2.0) * scale) as i32;
        unsafe { SendMessageW(window, WM_LBUTTONUP, 0, (x | (y << 16)) as LPARAM); }
    }

    #[test]
    fn native_window_routes_only_enabled_cutout_buttons_to_the_owner_pipe() {
        let (tx, rx) = channel();
        assert!(ROUTED.set(tx).is_ok());
        let mk = |label: &str, action: &str, enabled| Button { label: label.to_owned(), action: action.to_owned(), enabled };
        let mut model = Model { mode: Mode::Agent, badge: "远控中", buttons: vec![
            mk("停止", "interrupt", true), mk("暂停", "hold", true), mk("交还", "handback", false), mk("终止远控", "terminate", true),
        ], ..Default::default() };
        let layout = Rail::new(1200.0, 4);
        let scale = 1.5;
        assert!(GLOBAL.set(Global { model: Mutex::new(model.clone()), home: std::env::temp_dir(), ask: record,
            pressed: Mutex::new(None) }).is_ok());
        unsafe {
            let instance = GetModuleHandleW(null());
            let name = wide("LinxiqHudActionTest");
            let mut def: WNDCLASSW = std::mem::zeroed();
            def.hInstance = instance;
            def.lpszClassName = name.as_ptr();
            def.lpfnWndProc = Some(bar_proc);
            assert_ne!(RegisterClassW(&def), 0);
            let window = CreateWindowExW(WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                name.as_ptr(), null(), WS_POPUP, 150, 230, 1000, 85, null_mut(), null_mut(), instance, null());
            assert!(!window.is_null());
            *HITS.lock().unwrap() = Some(HitMap::for_model((150,230), scale, &layout, &model));
            assert_eq!(SendMessageW(window, WM_MOUSEACTIVATE, 0, 0), MA_NOACTIVATE as LRESULT);
            click(window, layout.buttons[2], scale);
            let start = layout.buttons[3];
            let (x,y) = ((start.x*scale+1.0) as i32, (start.y*scale+1.0) as i32);
            SendMessageW(window, WM_LBUTTONUP, 0, (x | y << 16) as LPARAM);
            assert!(rx.try_recv().is_err());
            for (index, expected) in [(0,"interrupt"),(1,"hold"),(3,"terminate")] {
                click(window, layout.buttons[index], scale);
                assert_eq!(rx.recv_timeout(Duration::from_secs(2)).unwrap(), expected);
            }
            model.buttons[1] = mk("继续", "handback", true);
            *GLOBAL.get().unwrap().model.lock().unwrap() = model.clone();
            *HITS.lock().unwrap() = Some(HitMap::for_model((150,230), scale, &layout, &model));
            click(window, layout.buttons[1], scale);
            assert_eq!(rx.recv_timeout(Duration::from_secs(2)).unwrap(), "handback");
            *HITS.lock().unwrap() = None;
            click(window, layout.buttons[3], scale);
            assert!(rx.try_recv().is_err());
            DestroyWindow(window);
            UnregisterClassW(name.as_ptr(), instance);
        }
    }
}
