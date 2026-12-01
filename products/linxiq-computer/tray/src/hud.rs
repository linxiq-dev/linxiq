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

#[path = "ops.rs"]
pub mod ops;

use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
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
    pub color: [u8; 3],
}

type Ask = fn(&Path, &str, serde_json::Value) -> Option<serde_json::Value>;
struct Global {
    model: Mutex<Model>,
    /// What the bar shows: the last visible model, kept while the HUD fades out.
    showing: Mutex<Model>,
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
/// The bar's screen rectangle while shown (left, top, right, bottom), for the hooks.
static BAR_RECT: Mutex<Option<RECT>> = Mutex::new(None);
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
        *g.model.lock().unwrap() = model;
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
    if GLOBAL.set(Global { model: Mutex::new(Model::default()), showing: Mutex::new(Model::default()), home, ask, pressed: Mutex::new(None) }).is_err() {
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
fn rgb(c: [u8; 3]) -> COLORREF {
    c[0] as u32 | (c[1] as u32) << 8 | (c[2] as u32) << 16
}

struct Dib {
    dc: HDC,
    bitmap: HBITMAP,
    old: HGDIOBJ,
    width: i32,
    height: i32,
}
impl Drop for Dib {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.dc, self.old);
            DeleteObject(self.bitmap);
            DeleteDC(self.dc);
        }
    }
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
    dibs: Vec<Dib>,
    frames: Vec<(RECT, usize)>,
    bar_rect: RECT,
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

/// The glow along one edge, premultiplied BGRA, strongest at the screen border.
unsafe fn render(width: i32, height: i32, color: [u8; 3], edge: usize) -> Dib {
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
    let thickness = if edge < 2 { height } else { width } as f32;
    for y in 0..height {
        for x in 0..width {
            let d = match edge { 0 => y, 1 => height - 1 - y, 2 => x, _ => width - 1 - x } as f32;
            let t = (1.0 - d / thickness).max(0.0);
            let a = (t.powf(1.6) * 255.0) as u32;
            let i = ((y * width + x) * 4) as usize;
            pixels[i] = (color[2] as u32 * a / 255) as u8;
            pixels[i + 1] = (color[1] as u32 * a / 255) as u8;
            pixels[i + 2] = (color[0] as u32 * a / 255) as u8;
            pixels[i + 3] = a as u8;
        }
    }
    Dib { dc, bitmap, old, width, height }
}

unsafe fn run() {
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
            bar_rect: std::mem::zeroed(), scale: 1.0, started: Instant::now(), edge_class, bar_class, shield_class, shield: null_mut(), in_captures: None,
        })
    });
    // Low-level hooks on this thread (it pumps messages): the bar's click-through and the input lock.
    SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), GetModuleHandleW(null()), 0);
    SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook), GetModuleHandleW(null()), 0);
    // A thread timer (WM_TIMER without a window): the windows exist only while the HUD is shown.
    SetTimer(null_mut(), 0, 33, None);
    debug(&format!("hud thread {} ready", windows_sys::Win32::System::Threading::GetCurrentThreadId()));
    let mut message: MSG = std::mem::zeroed();
    while GetMessageW(&mut message, null_mut(), 0, 0) > 0 {
        if message.message == WM_TIMER && message.hwnd.is_null() {
            HUD.with(|hud| if let Ok(mut hud) = hud.try_borrow_mut() { if let Some(hud) = hud.as_mut() { tick(hud); } });
            // Each operator's card, the frame around its window and its clicks (ops.rs).
            ops::tick();
            continue;
        }
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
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
    *BAR_RECT.lock().unwrap() = None;
    for edge in hud.edges.drain(..) { if !edge.is_null() { DestroyWindow(edge); } }
    if !hud.bar.is_null() { DestroyWindow(hud.bar); hud.bar = null_mut(); }
}

/// Shown when the lock comes before the status poll has shown the Agent.
fn locked_model() -> Model {
    let button = |label: &str, action: &str, color: [u8; 3]| Button { label: label.into(), action: action.into(), enabled: true, color };
    Model { mode: Mode::Agent, title: "Agent 正在操作这台电脑".into(), detail: String::new(), running: true, watch: false,
        buttons: vec![button("停止", "interrupt", [211, 47, 47]), Button { label: "交还".into(), action: "handback".into(), enabled: false, color: [20, 150, 175] }, button("终止远控", "terminate", [120, 34, 34])] }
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
    let t = (56.0 * hud.scale) as i32;
    hud.frames = monitors.iter().flat_map(|m| [
        (RECT { left: m.left, top: m.top, right: m.right, bottom: m.top + t }, 0),
        (RECT { left: m.left, top: m.bottom - t, right: m.right, bottom: m.bottom }, 1),
        (RECT { left: m.left, top: m.top, right: m.left + t, bottom: m.bottom }, 2),
        (RECT { left: m.right - t, top: m.top, right: m.right, bottom: m.bottom }, 3),
    ]).collect();
    hud.dibs.clear();
}

/// The bar near the bottom of the primary monitor's work area.
unsafe fn place_bar(hud: &mut Hud) {
    let mut work: RECT = std::mem::zeroed();
    SystemParametersInfoW(SPI_GETWORKAREA, 0, &mut work as *mut RECT as _, 0);
    let (bw, bh) = ((860.0 * hud.scale) as i32, (56.0 * hud.scale) as i32);
    let x = work.left + (work.right - work.left - bw) / 2;
    let y = work.bottom - bh - (18.0 * hud.scale) as i32;
    hud.bar_rect = RECT { left: x, top: y, right: x + bw, bottom: y + bh };
    SetWindowPos(hud.bar, HWND_TOPMOST, x, y, bw, bh, SWP_NOACTIVATE);
    let radius = (16.0 * hud.scale) as i32;
    SetWindowRgn(hud.bar, CreateRoundRectRgn(0, 0, bw + 1, bh + 1, radius, radius), 1);
}

unsafe fn tick(hud: &mut Hud) {
    static FIRST: AtomicBool = AtomicBool::new(true);
    if FIRST.swap(false, Ordering::Relaxed) { debug("hud first tick"); }
    let mut m = model();
    if INPUT_LOCK.load(Ordering::Relaxed) && m.mode == Mode::Hidden { m = locked_model(); }
    let target = m.mode != Mode::Hidden;
    if target { if let Some(g) = GLOBAL.get() { *g.showing.lock().unwrap() = m.clone(); } }
    let m = GLOBAL.get().map(|g| g.showing.lock().unwrap().clone()).unwrap_or_default();
    hud.level = (hud.level + if target { 0.12 } else { -0.08 }).clamp(0.0, 1.0);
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
        place_bar(hud);
    }
    let color = if m.mode == Mode::Attention { ORANGE } else { CYAN };
    if color != hud.color || hud.dibs.is_empty() {
        hud.color = color;
        debug("hud render");
        hud.dibs = hud.frames.iter().map(|(r, side)| render(r.right - r.left, r.bottom - r.top, color, *side)).collect();
    }
    // Breathing: a slow, deep, smooth swell (about 3 s a breath), brighter while a step runs. The step's start and
    // end ease in (energy), so quick steps never make it jump.
    let phase = hud.started.elapsed().as_secs_f32() * std::f32::consts::TAU / 3.2;
    hud.energy += ((if m.running { 1.0 } else { 0.0 }) - hud.energy) * 0.04;
    let breath = 0.5 - 0.5 * phase.cos(); // 0 … 1, eased at both ends
    let pulse = (0.32 + 0.12 * hud.energy) + (0.5 + 0.06 * hud.energy) * breath;
    let blend = BLENDFUNCTION { BlendOp: AC_SRC_OVER as u8, BlendFlags: 0, SourceConstantAlpha: ((hud.level * pulse * 255.0) as u8).max(1), AlphaFormat: AC_SRC_ALPHA as u8 };
    for i in 0..hud.frames.len() {
        let r = hud.frames[i].0;
        let (dib, at) = (&hud.dibs[i], POINT { x: r.left, y: r.top });
        let size = SIZE { cx: dib.width, cy: dib.height };
        let origin = POINT { x: 0, y: 0 };
        UpdateLayeredWindow(hud.edges[i], null_mut(), &at, &size, dib.dc, &origin, 0, &blend, ULW_ALPHA);
        SetWindowPos(hud.edges[i], HWND_TOPMOST, 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE);
    }
    // The shield while watching (and the HUD is not fading out), kept on top, under the bar.
    let shield = watching() && target && !INPUT_LOCK.load(Ordering::Relaxed);
    if !hud.shield.is_null() && (IsWindowVisible(hud.shield) != 0) != shield {
        ShowWindow(hud.shield, if shield { SW_SHOWNOACTIVATE } else { SW_HIDE });
        if shield { SetWindowPos(hud.shield, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE); }
        debug(&format!("shield {shield}"));
    }
    // Put on top once, when shown: Agents' cards (raised by linxiq-card) stay above it, usable in watch mode.
    SetLayeredWindowAttributes(hud.bar, 0, ((hud.level * 240.0) as u8).max(1), LWA_ALPHA);
    SetWindowPos(hud.bar, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE);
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
        *BAR_RECT.lock().unwrap() = Some(hud.bar_rect);
        hud.shown = true;
        debug("hud shown");
    }
    InvalidateRect(hud.bar, null(), 0);
}

/// Button `index` of `count` (right-aligned, in order) in the bar's client coordinates.
fn button_rect(scale: f32, width: i32, height: i32, index: usize, count: usize) -> RECT {
    let (bw, bh, gap, margin) = ((80.0 * scale) as i32, (34.0 * scale) as i32, (8.0 * scale) as i32, (12.0 * scale) as i32);
    let right = width - margin - (count - 1 - index) as i32 * (bw + gap);
    RECT { left: right - bw, top: (height - bh) / 2, right, bottom: (height - bh) / 2 + bh }
}

/// The enabled button under a point, if any.
fn hit(m: &Model, scale: f32, width: i32, height: i32, x: i32, y: i32) -> Option<String> {
    let count = m.buttons.len();
    m.buttons.iter().enumerate().find(|(i, b)| b.enabled && inside(&button_rect(scale, width, height, *i, count), x, y)).map(|(_, b)| b.action.clone())
}

unsafe fn font(height: f32, weight: i32) -> HFONT {
    let mut lf: LOGFONTW = std::mem::zeroed();
    lf.lfHeight = -(height as i32);
    lf.lfWeight = weight;
    lf.lfQuality = CLEARTYPE_QUALITY as _;
    for (i, c) in "Microsoft YaHei UI".encode_utf16().enumerate() { lf.lfFaceName[i] = c; }
    CreateFontIndirectW(&lf)
}

unsafe fn text(dc: HDC, value: &str, rect: &mut RECT, format: u32) {
    // DrawTextW reads the pointer even for an empty string, and an empty Vec's pointer is not
    // readable: that was the access violation in user32 (a repaint while the model was empty).
    if value.is_empty() { return; }
    let w: Vec<u16> = value.encode_utf16().collect();
    DrawTextW(dc, w.as_ptr() as _, w.len() as i32, rect, format);
}

unsafe fn paint(hwnd: HWND, scale: f32, running_phase: f32) {
    let m = GLOBAL.get().map(|g| g.showing.lock().unwrap().clone()).unwrap_or_default();
    let mut ps: PAINTSTRUCT = std::mem::zeroed();
    let screen = BeginPaint(hwnd, &mut ps);
    let mut client: RECT = std::mem::zeroed();
    GetClientRect(hwnd, &mut client);
    let (w, h) = (client.right, client.bottom);
    let dc = CreateCompatibleDC(screen);
    let bitmap = CreateCompatibleBitmap(screen, w, h);
    let old_bitmap = SelectObject(dc, bitmap as HGDIOBJ);
    let background = CreateSolidBrush(rgb([26, 29, 34]));
    FillRect(dc, &client, background);
    DeleteObject(background as HGDIOBJ);
    SetBkMode(dc, TRANSPARENT as _);
    let accent = if m.mode == Mode::Attention { ORANGE } else { CYAN };
    // Pulsing dot.
    let r = (5.5 * scale * (0.85 + 0.15 * running_phase.sin())) as i32;
    let (cx, cy) = ((22.0 * scale) as i32, h / 2);
    let dot = CreateSolidBrush(rgb(accent));
    let old_brush = SelectObject(dc, dot as HGDIOBJ);
    let old_pen = SelectObject(dc, GetStockObject(NULL_PEN));
    Ellipse(dc, cx - r, cy - r, cx + r, cy + r);
    // Title and detail; in watch mode the detail says how to take over, orange for a moment after the
    // person tried the locked keyboard or clicked off the bar.
    let watch = watching() && m.watch;
    let lit = watch && NUDGED.lock().ok().and_then(|at| *at).is_some_and(|at| at.elapsed().as_millis() < 1200);
    let count = m.buttons.len();
    let text_right = if count > 0 { button_rect(scale, w, h, 0, count).left } else { w - (12.0 * scale) as i32 };
    let left = (40.0 * scale) as i32;
    let title_font = font(15.5 * scale, 600);
    let old_font = SelectObject(dc, title_font as HGDIOBJ);
    SetTextColor(dc, rgb([245, 247, 250]));
    let mut rect = RECT { left, top: (6.0 * scale) as i32, right: text_right - (10.0 * scale) as i32, bottom: h / 2 + (2.0 * scale) as i32 };
    text(dc, &m.title, &mut rect, DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_NOPREFIX);
    let detail_font = font(12.5 * scale, 400);
    SelectObject(dc, detail_font as HGDIOBJ);
    SetTextColor(dc, rgb(if lit { ORANGE } else { [178, 186, 196] }));
    let mut rect = RECT { left, top: h / 2 + (2.0 * scale) as i32, right: text_right - (10.0 * scale) as i32, bottom: h - (6.0 * scale) as i32 };
    let detail = if watch { if m.detail.is_empty() { "观看模式：键鼠已锁定，点“停止”或连按 3 次 Esc 接管".to_string() } else { format!("观看模式（点“停止”或连按 3 次 Esc 接管） · {}", m.detail) } }
        else if INPUT_LOCK.load(Ordering::Relaxed) && m.mode == Mode::Agent { "正在前台操作，键盘鼠标暂时锁定；点“停止”可接管".to_string() } else { m.detail.clone() };
    text(dc, &detail, &mut rect, DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_NOPREFIX);
    // Buttons: their own colour, grey when not possible now; "处理中…" until the runtime answers.
    let pressed = GLOBAL.get().and_then(|g| g.pressed.lock().unwrap().clone()).filter(|(_, at)| at.elapsed().as_secs() < 4);
    let button_font = font(13.0 * scale, 600);
    SelectObject(dc, button_font as HGDIOBJ);
    let round = (10.0 * scale) as i32;
    for (i, b) in m.buttons.iter().enumerate() {
        let r = button_rect(scale, w, h, i, count);
        let busy = pressed.as_ref().is_some_and(|(action, _)| *action == b.action);
        let fill = if !b.enabled { [52, 56, 62] } else if busy { [90, 96, 104] } else { b.color };
        let brush = CreateSolidBrush(rgb(fill));
        SelectObject(dc, brush as HGDIOBJ);
        RoundRect(dc, r.left, r.top, r.right, r.bottom, round, round);
        SelectObject(dc, dot as HGDIOBJ);
        DeleteObject(brush as HGDIOBJ);
        SetTextColor(dc, rgb(if b.enabled { [255, 255, 255] } else { [120, 126, 134] }));
        let mut rect = r;
        text(dc, if busy { "处理中…" } else { &b.label }, &mut rect, DT_SINGLELINE | DT_VCENTER | DT_CENTER | DT_NOPREFIX);
    }
    DeleteObject(button_font as HGDIOBJ);
    SelectObject(dc, old_font);
    DeleteObject(title_font as HGDIOBJ);
    DeleteObject(detail_font as HGDIOBJ);
    SelectObject(dc, old_pen);
    SelectObject(dc, old_brush);
    DeleteObject(dot as HGDIOBJ);
    BitBlt(screen, 0, 0, w, h, dc, 0, 0, SRCCOPY);
    SelectObject(dc, old_bitmap);
    DeleteObject(bitmap as HGDIOBJ);
    DeleteDC(dc);
    EndPaint(hwnd, &ps);
}

fn press_action(action: String) { press(action) }

fn press(action: String) {
    let Some(g) = GLOBAL.get() else { return };
    {
        let mut pressed = g.pressed.lock().unwrap();
        if pressed.as_ref().is_some_and(|(previous, at)| *previous == action && at.elapsed().as_secs() < 4) { return; }
        *pressed = Some((action.clone(), Instant::now()));
    }
    let (home, ask) = (g.home.clone(), g.ask);
    std::thread::spawn(move || { ask(&home, &action, serde_json::json!({})); });
}

fn inside(rect: &RECT, x: i32, y: i32) -> bool {
    x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom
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
        WM_PAINT => {
            let (scale, phase) = HUD.with(|hud| hud.try_borrow().ok().and_then(|hud| hud.as_ref().map(|hud| (hud.scale, hud.started.elapsed().as_secs_f32() * std::f32::consts::TAU / 1.8))).unwrap_or((1.0, 0.0)));
            paint(hwnd, scale, phase);
            0
        }
        WM_MOUSEACTIVATE => MA_NOACTIVATE as LRESULT,
        WM_SETCURSOR => {
            let scale = HUD.with(|hud| hud.try_borrow().ok().and_then(|hud| hud.as_ref().map(|hud| hud.scale)).unwrap_or(1.0));
            let mut point: POINT = std::mem::zeroed();
            let mut client: RECT = std::mem::zeroed();
            GetCursorPos(&mut point);
            ScreenToClient(hwnd, &mut point);
            GetClientRect(hwnd, &mut client);
            let over = hit(&model(), scale, client.right, client.bottom, point.x, point.y).is_some();
            SetCursor(LoadCursorW(null_mut(), if over { IDC_HAND } else { IDC_ARROW }));
            1
        }
        WM_LBUTTONUP => {
            let (x, y) = ((lparam & 0xffff) as i16 as i32, ((lparam >> 16) & 0xffff) as i16 as i32);
            let scale = HUD.with(|hud| hud.try_borrow().ok().and_then(|hud| hud.as_ref().map(|hud| hud.scale)).unwrap_or(1.0));
            let mut client: RECT = std::mem::zeroed();
            GetClientRect(hwnd, &mut client);
            if let Some(action) = hit(&model(), scale, client.right, client.bottom, x, y) {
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
            let on_bar = BAR_RECT.lock().map(|rect| rect.is_some_and(|rect| inside(&rect, info.pt.x, info.pt.y))).unwrap_or(false);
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
