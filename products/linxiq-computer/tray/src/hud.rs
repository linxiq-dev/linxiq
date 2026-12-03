//! Windows HUD for desk control. The WebView and edge windows only paint. A separate
//! non-activating layered window has a native region made up of the actual enabled buttons.
//! The low-level mouse hook lets injected clicks and scrolling through those buttons.
//! It never consumes desktop mouse events. Keyboard ownership and Esc ×3 use the existing
//! remote control state and the runtime's short foreground guard.

#[path = "hud_graphics.rs"]
mod graphics;
#[path = "hud_jarvis.rs"]
mod jarvis;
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
use windows_sys::Win32::UI::Input::{GetRawInputData, RegisterRawInputDevices, RAWINPUT, RAWINPUTDEVICE,
    RAWINPUTHEADER, MOUSE_MOVE_ABSOLUTE, MOUSE_VIRTUAL_DESKTOP, RID_INPUT, RIDEV_INPUTSINK, RIM_TYPEMOUSE};
use windows_sys::Win32::UI::WindowsAndMessaging::*;

#[derive(Clone, Copy, PartialEq, Default)]
pub enum Mode {
    #[default]
    Hidden,
    /// An explicit end removes the overlay, even if the last input guard has not finished.
    Ended,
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
    pub context: serde_json::Value,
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
static DASHBOARD_NAV: Mutex<Option<serde_json::Value>> = Mutex::new(None);
static RAW_MOUSE: AtomicBool = AtomicBool::new(false);
static DASHBOARD_INPUT: AtomicBool = AtomicBool::new(false);
static HUD_MODE: AtomicBool = AtomicBool::new(false);
static LOCAL_DESKTOP: AtomicBool = AtomicBool::new(false);
static REMOTE_DESKTOP: AtomicBool = AtomicBool::new(false);
static HUD_WHEEL: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(0);
static SUPPRESSED_BUTTONS: AtomicU32 = AtomicU32::new(0);
static HUD_POINTER: Mutex<Option<(POINT, RECT)>> = Mutex::new(None);

fn desktop_exclusive() -> bool {
    !REMOTE_ENDED.load(Ordering::Relaxed) && (INPUT_LOCK.load(Ordering::Relaxed) ||
        (!LOCAL_DESKTOP.load(Ordering::Relaxed) && REMOTE_DESKTOP.load(Ordering::Relaxed)))
}

fn hud_input() -> bool {
    RAW_MOUSE.load(Ordering::Relaxed) && !REMOTE_ENDED.load(Ordering::Relaxed) &&
        (desktop_exclusive() || (DASHBOARD_INPUT.load(Ordering::Relaxed) && HUD_MODE.load(Ordering::Relaxed)))
}

fn clamp_pointer(point: POINT, bounds: RECT) -> POINT {
    POINT {
        x: point.x.clamp(bounds.left, (bounds.right - 1).max(bounds.left)),
        y: point.y.clamp(bounds.top, (bounds.bottom - 1).max(bounds.top)),
    }
}

unsafe fn raw_pointer(lparam: LPARAM) {
    if !hud_input() { return; }
    let mut packet: RAWINPUT = std::mem::zeroed();
    let mut size = std::mem::size_of::<RAWINPUT>() as u32;
    let header = std::mem::size_of::<RAWINPUTHEADER>() as u32;
    let read = GetRawInputData(lparam as _, RID_INPUT, (&mut packet as *mut RAWINPUT).cast(), &mut size, header);
    if read != size || read < header || packet.header.dwType != RIM_TYPEMOUSE || packet.header.hDevice.is_null() { return; }
    let mouse = packet.data.mouse;
    let mut cursor = HUD_POINTER.lock().unwrap();
    let Some((point, bounds)) = cursor.as_mut() else { return; };
    let next = if mouse.usFlags & MOUSE_MOVE_ABSOLUTE != 0 {
        let virtual_desktop = mouse.usFlags & MOUSE_VIRTUAL_DESKTOP != 0;
        let (left, top, width, height) = if virtual_desktop {
            (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN),
             GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN))
        } else { (0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) };
        let scale = |value: i32, span: i32| ((value.clamp(0,65535) as i64 * (span-1).max(0) as i64) / 65535) as i32;
        POINT { x:left+scale(mouse.lLastX,width), y:top+scale(mouse.lLastY,height) }
    } else {
        POINT { x:point.x.saturating_add(mouse.lLastX), y:point.y.saturating_add(mouse.lLastY) }
    };
    *point = clamp_pointer(next, *bounds);
}

unsafe extern "system" fn raw_mouse_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if message == WM_INPUT { raw_pointer(lparam); }
    DefWindowProcW(hwnd, message, wparam, lparam)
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
    rounded: bool,
}

impl HitButton {
    fn contains(&self, x: f32, y: f32) -> bool {
        if self.rounded { self.plate.rounded_contains(x, y, 5.0) } else { self.plate.contains(x, y) }
    }
}

#[derive(PartialEq)]
struct HitMap {
    rect: (i32, i32, i32, i32),
    scale: f32,
    buttons: Vec<HitButton>,
}

impl HitMap {
    fn for_model(rect: RECT, scale: f32, rail: &Rail, model: &Model) -> Self {
        let buttons = model.buttons.iter().zip(&rail.buttons).filter(|(b, _)| b.enabled)
            .map(|(b, &plate)| HitButton { plate, action: OwnerAction::new(&b.action, &model.context["help"]), rounded: rail.perimeter })
            .collect();
        Self { rect: (rect.left, rect.top, rect.right, rect.bottom), scale, buttons }
    }

    fn confirmation(&mut self, plate: Plate, token: &str) {
        self.buttons.push(HitButton {
            plate, rounded: true,
            action: OwnerAction {
                method: "hudCard".into(),
                params: serde_json::json!({"token":token,"action":"continue","renderer":"jarvis-ui"}),
            },
        });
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
            let rgn = if button.rounded {
                let diameter = px(10.0_f32.min(p.h).min(p.w));
                CreateRoundRectRgn(px(p.x), px(p.y), px(p.x+p.w), px(p.y+p.h), diameter, diameter)
            } else {
                let cut = p.bevel();
                let points = [
                    POINT { x: px(p.x+cut), y: px(p.y) },
                    POINT { x: px(p.x+p.w), y: px(p.y) },
                    POINT { x: px(p.x+p.w-cut), y: px(p.y+p.h) },
                    POINT { x: px(p.x), y: px(p.y+p.h) },
                ];
                CreatePolygonRgn(points.as_ptr(), points.len() as i32, WINDING)
            };
            let combined = !rgn.is_null() && CombineRgn(result, result, rgn, RGN_OR) != 0;
            if !rgn.is_null() { DeleteObject(rgn); }
            if !combined { DeleteObject(result); return None; }
        }
        Some(result)
    }
}
#[derive(Clone, PartialEq)]
pub struct HudCard { token: String, payload: serde_json::Value }
impl HudCard {
    pub fn from_status(status: &serde_json::Value) -> Option<Self> {
        let card = status.get("hudCard")?;
        card["type"].as_str()?;
        Some(Self { token: card["token"].as_str()?.to_owned(), payload: card.clone() })
    }
}
static HUD_CARD: Mutex<Option<HudCard>> = Mutex::new(None);
pub fn set_card(card: Option<HudCard>) {
    if let Ok(mut value) = HUD_CARD.lock() {
        if *value == card { return; }
        *value = card;
        drop(value);
        wake();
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

/// Watch state governs the local keyboard and its takeover shortcut.
static WATCH: AtomicBool = AtomicBool::new(false);
/// The person here took over: their keyboard input passes until the watch state ends.
static TAKEN: AtomicBool = AtomicBool::new(false);
/// Esc presses toward a takeover (key downs, not auto-repeat), and whether Esc is down now.
static ESCAPES: Mutex<Vec<Instant>> = Mutex::new(Vec::new());
static ESC_DOWN: AtomicBool = AtomicBool::new(false);
/// When the person last tried to type during remote control.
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

/// Prepare the overlay for foreground hit tests before acknowledging the runtime's request.
pub fn set_input_lock(on: bool) {
    if INPUT_LOCK.swap(on, Ordering::Relaxed) != on {
        wake();
        let hit = HIT_WINDOW.load(Ordering::Relaxed) as HWND;
        if on && !hit.is_null() {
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
const CYAN: [u8; 3] = [20, 170, 195];
const ORANGE: [u8; 3] = [245, 124, 0];
const EDGE_GLOW_WIDTH: f32 = 56.0;
const BREATH_SECONDS: f32 = 3.2;

/// What the HUD shows; Mode::Hidden fades it out. The model's watch flag switches watch mode; when the
/// operation ends (no watch), a takeover is forgotten, so the next remote operation locks again.
pub fn set(model: Model) {
    REMOTE_ENDED.store(model.mode == Mode::Ended, Ordering::Relaxed);
    LOCAL_DESKTOP.store(model.context["local"] == true, Ordering::Relaxed);
    REMOTE_DESKTOP.store(model.context["remoteHuman"].is_string(), Ordering::Relaxed);
    let watch = model.watch && matches!(model.mode, Mode::Agent | Mode::Attention);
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
    card: Option<HudCard>,
    web_rail: bool,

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
    layout_slots: (bool, bool),
    layer: Option<Surface>,
    last_rail: Option<RailState>,
    jarvis: Option<jarvis::JarvisHud>,
    web_scene: serde_json::Value,
    web_failed: bool,
    failed_token: Option<String>,
    pulse_frame: Option<u64>,
    last_alpha: u8,
    last_edge_alpha: u8,
    visible_model: Model,
    scale: f32,
    started: Instant,
    edge_class: Vec<u16>,
    bar_class: Vec<u16>,
    hit_class: Vec<u16>,
    hit: HWND,
    /// The capture setting applied to the current windows.
    in_captures: Option<bool>,
}
thread_local! { static HUD: RefCell<Option<Hud>> = const { RefCell::new(None) }; }

/// The soft glow runs along the entire edge and fades inward. Cache the falloff across the strip.
unsafe fn render_edge_glow(width: i32, height: i32, color: [u8; 3], side: usize) -> Option<Dib> {
    let mut image = Dib::new(width, height)?;
    let horizontal = side < 2;
    let thickness = if horizontal { height } else { width };
    let mut ramp: Vec<[u8; 4]> = (0..thickness).map(|depth| {
        let strength = 1.0 - depth as f32 / thickness as f32;
        let alpha = (strength.powf(1.6) * 255.0) as u32;
        [
            (color[2] as u32 * alpha / 255) as u8,
            (color[1] as u32 * alpha / 255) as u8,
            (color[0] as u32 * alpha / 255) as u8,
            alpha as u8,
        ]
    }).collect();
    if side == 1 || side == 3 { ramp.reverse(); }
    let rows = image.pixels().chunks_exact_mut(width as usize * 4);
    if horizontal {
        for (row, color) in rows.zip(ramp) {
            for pixel in row.chunks_exact_mut(4) { pixel.copy_from_slice(&color); }
        }
    } else {
        let scanline: Vec<u8> = ramp.into_iter().flatten().collect();
        for row in rows { row.copy_from_slice(&scanline); }
    }
    Some(image)
}

fn breathing_alpha(seconds: f32, energy: f32, level: f32) -> u8 {
    let phase = seconds * std::f32::consts::TAU / BREATH_SECONDS;
    let breath = 0.5 - 0.5 * phase.cos();
    let strength = (0.32 + 0.12 * energy) + (0.5 + 0.06 * energy) * breath;
    (level * strength * 255.0) as u8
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
    let raw_class = wide("LinxiqHudRawMouse");
    let mut raw_definition: WNDCLASSW = std::mem::zeroed();
    raw_definition.lpfnWndProc = Some(raw_mouse_proc);
    raw_definition.hInstance = instance;
    raw_definition.lpszClassName = raw_class.as_ptr();
    RegisterClassW(&raw_definition);
    let raw_window = CreateWindowExW(0, raw_class.as_ptr(), null(), 0, 0, 0, 0, 0, HWND_MESSAGE, null_mut(), instance, null());
    let raw_device = RAWINPUTDEVICE { usUsagePage:1, usUsage:2, dwFlags:RIDEV_INPUTSINK, hwndTarget:raw_window };
    RAW_MOUSE.store(!raw_window.is_null() && RegisterRawInputDevices(&raw_device, 1, std::mem::size_of::<RAWINPUTDEVICE>() as u32) != 0, Ordering::Relaxed);
    HUD.with(|hud| {
        *hud.borrow_mut() = Some(Hud {
            edges: Vec::new(), bar: null_mut(), shown: false, level: 0.0, energy: 0.0, color: [0; 3], dibs: Vec::new(), frames: Vec::new(),
            bar_rect: std::mem::zeroed(), rail: Rail::new(720.0, 0), layout_slots: (false, false), layer: None, last_rail: None, jarvis: None, web_scene: serde_json::Value::Null, web_failed: false, failed_token: None,
            pulse_frame: None, last_alpha: 0, last_edge_alpha: 0, visible_model: Model::default(), scale: 1.0, started: Instant::now(), edge_class, bar_class, hit_class, hit: null_mut(), in_captures: None,
        })
    });
    // The mouse hook toggles only the action window. The keyboard hook follows desktop ownership.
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
            let (rail, conversation_panel) = HUD.with(|hud| {
                let Ok(mut slot) = hud.try_borrow_mut() else { return (false, false) };
                let Some(hud) = slot.as_mut() else { return (false, false) };
                tick(hud);
                (hud.shown, hud.web_scene["conversationPanel"].is_object())
            });
            let operators = ops::tick(!conversation_panel);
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
    HUD.with(|slot| { slot.borrow_mut().take(); });
    if !raw_window.is_null() { DestroyWindow(raw_window); }
    if com.is_ok() { windows::Win32::System::Com::CoUninitialize(); }
}

/// The HUD's windows, made for each showing (one set of glow windows per monitor present then),
/// given content, capture setting and position, shown, and destroyed when the HUD has faded out.
unsafe fn create_windows(hud: &mut Hud) {
    let instance = GetModuleHandleW(null());
    let glow = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
    hud.edges = hud.frames.iter().map(|_| CreateWindowExW(glow, hud.edge_class.as_ptr(), null(), WS_POPUP, 0, 0, 1, 1, null_mut(), null_mut(), instance, null())).collect();
    hud.bar = CreateWindowExW(glow, hud.bar_class.as_ptr(), null(), WS_POPUP, 0, 0, 1, 1, null_mut(), null_mut(), instance, null());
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
    DASHBOARD_INPUT.store(false, Ordering::Relaxed);
    HUD_MODE.store(false, Ordering::Relaxed);
    *HUD_POINTER.lock().unwrap() = None;
    HUD_WHEEL.store(0, Ordering::Relaxed);
    *DASHBOARD_NAV.lock().unwrap() = None;
    hud.jarvis = None;
    hud.web_scene = serde_json::Value::Null;
    hud.web_failed = false;
    hud.failed_token = None;
    clear_hits(hud.hit);
    HIT_WINDOW.store(0, Ordering::Relaxed);
    if !hud.hit.is_null() { DestroyWindow(hud.hit); hud.hit = null_mut(); }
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
    Model { mode: Mode::Agent, badge: "远控中", title: "Agent 正在操作这台电脑".into(), detail: String::new(), running: true, watch: false, context: serde_json::Value::Null,
        buttons: vec![button("接管", "interrupt"), button("结束远控", "terminate")] }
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
    let depth = (EDGE_GLOW_WIDTH * hud.scale).round() as i32;
    hud.frames = monitors.iter().flat_map(|m| {
        let t = depth.min(m.right - m.left).min(m.bottom - m.top);
        [
            (RECT { left: m.left, top: m.top, right: m.right, bottom: m.top + t }, 0),
            (RECT { left: m.left, top: m.bottom - t, right: m.right, bottom: m.bottom }, 1),
            (RECT { left: m.left, top: m.top, right: m.left + t, bottom: m.bottom }, 2),
            (RECT { left: m.right - t, top: m.top, right: m.right, bottom: m.bottom }, 3),
        ]
    }).collect();
    hud.dibs.clear();
}

/// The visual covers the primary monitor, including the taskbar reserved by the work area.
unsafe fn place_bar(hud: &mut Hud, buttons: usize, panel: bool, progress: bool) {
    let mut info: MONITORINFO = std::mem::zeroed();
    info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
    let primary = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
    if GetMonitorInfoW(primary, &mut info) == 0 {
        info.rcMonitor = RECT { left: 0, top: 0, right: GetSystemMetrics(SM_CXSCREEN), bottom: GetSystemMetrics(SM_CYSCREEN) };
        info.rcWork = info.rcMonitor;
    }
    let (monitor, work) = (info.rcMonitor, info.rcWork);
    let (width, height) = ((monitor.right - monitor.left).max(1), (monitor.bottom - monitor.top).max(1));
    let work_width = (work.right - work.left).max(1);
    let w = work_width as f32 / hud.scale;
    let h = (work.bottom - work.top).max(1) as f32 / hud.scale;
    hud.rail = Rail::desktop(w, h, buttons, panel, progress).in_monitor(
        width as f32 / hud.scale, height as f32 / hud.scale,
        (work.left - monitor.left) as f32 / hud.scale,
        (work.top - monitor.top) as f32 / hud.scale,
    );
    hud.layer = Surface::new(width, height, hud.scale);
    hud.bar_rect = monitor;
    if hud.layer.is_none() {
        let compact = Rail::new((w - 16.0).max(1.0), buttons);
        hud.rail = if panel || progress { compact.with_card() } else { compact };
        if progress && !panel { hud.rail.progress = hud.rail.card.take(); }
        let (bw, bh) = ((hud.rail.width * hud.scale).ceil() as i32, (hud.rail.height * hud.scale).ceil() as i32);
        let x = work.left + (work_width - bw) / 2;
        let y = (work.bottom - bh - (16.0 * hud.scale) as i32).max(work.top);
        hud.bar_rect = RECT { left: x, top: y, right: x + bw, bottom: y + bh };
        hud.layer = Surface::new(bw, bh, hud.scale);
    }
    hud.layout_slots = (panel, progress);
    hud.last_rail = None;
    hud.pulse_frame = None;
    clear_hits(hud.hit);
}

unsafe fn tick(hud: &mut Hud) {
    static FIRST: AtomicBool = AtomicBool::new(true);
    if FIRST.swap(false, Ordering::Relaxed) { debug("hud first tick"); }
    let mut m = model();
    if m.mode == Mode::Ended {
        hud.level = 0.0;
        if hud.shown {
            destroy_windows(hud);
            hud.shown = false;
            debug("hud hidden after remote control ended");
        }
        return;
    }
    if INPUT_LOCK.load(Ordering::Relaxed) && m.mode == Mode::Hidden { m = locked_model(); }
    let target = m.mode != Mode::Hidden;
    if target { hud.visible_model = m; }
    let m = hud.visible_model.clone();
    if !target { clear_hits(hud.hit); }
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
    let card = HUD_CARD.lock().ok().and_then(|c| c.clone()).filter(|_| target && m.context["local"] != true);
    let progress = card.as_ref().is_some_and(|c| c.payload["type"] == "jarvis.progress");
    let panel = card.is_some() && !progress || m.context["help"].is_object();
    if showing || hud.rail.buttons.len() != m.buttons.len() || hud.layer.is_none() || hud.layout_slots != (panel, progress) {
        place_bar(hud, m.buttons.len(), panel, progress);
    }
    let color = if m.mode == Mode::Attention && !m.watch { ORANGE } else { CYAN };
    let new_color = color != hud.color || hud.dibs.is_empty();
    if new_color {
        hud.color = color;
        debug("hud render");
        hud.dibs = hud.frames.iter().map(|(r, side)| render_edge_glow(r.right - r.left, r.bottom - r.top, color, *side)).collect();
    }
    // Breathing: a slow, deep, smooth swell (about 3 s a breath), brighter while a step runs. The step's start and
    // end ease in (energy), so quick steps never make it jump.
    hud.energy += ((if m.running { 1.0 } else { 0.0 }) - hud.energy) * 0.04;
    let edge_alpha = breathing_alpha(hud.started.elapsed().as_secs_f32(), hud.energy, hud.level);
    if showing || new_color || edge_alpha != hud.last_edge_alpha {
        for (i, entry) in hud.dibs.iter().enumerate() {
            if let Some(dib) = entry {
                let r = hud.frames[i].0;
                dib.present(hud.edges[i], r.left, r.top, edge_alpha);
            }
        }
        hud.last_edge_alpha = edge_alpha;
    }
    draw_rail(hud, &m, target, card.as_ref());
    if showing { hud.in_captures = None; }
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
    let new_card = card.as_ref().is_some_and(|c| hud.failed_token.as_ref() != Some(&c.token));
    if target && hud.jarvis.is_none() && (!hud.web_failed || new_card) {
        if let Some(g) = GLOBAL.get() { hud.jarvis = Some(jarvis::JarvisHud::new(hud.bar, &g.home, g.ask)); }
    }
    if let Some(web) = &mut hud.jarvis {
        let r = hud.bar_rect;
        web.update(target.then_some(&hud.web_scene), (r.right - r.left, r.bottom - r.top));
        let available = target && RAW_MOUSE.load(Ordering::Relaxed) && !web.dashboard_buttons(&hud.web_scene).is_empty();
        DASHBOARD_INPUT.store(available, Ordering::Relaxed);
        let active = hud_input();
        let mut cursor = HUD_POINTER.lock().unwrap();
        let pointer = if active {
            let mut start: POINT = std::mem::zeroed();
            if let Some((previous,_)) = *cursor { start = previous; } else { GetCursorPos(&mut start); }
            let point = clamp_pointer(start, r);
            *cursor = Some((point,r));
            Some(((point.x-r.left) as f32 / hud.scale,(point.y-r.top) as f32 / hud.scale))
        } else { *cursor = None; None };
        drop(cursor);
        if active { set_hit_clickable(hud.hit, false); }
        web.dashboard_input(available, active, desktop_exclusive(), pointer, HUD_WHEEL.swap(0, Ordering::Relaxed));
        let navigation = DASHBOARD_NAV.lock().unwrap().take();
        if target {
            if let Some(params) = navigation { web.navigate_dashboard(&params); }
        }
        if web.failed() {
            DASHBOARD_INPUT.store(false, Ordering::Relaxed);
            hud.web_failed = true;
            if let Some(card) = &card {
                hud.failed_token = Some(card.token.clone());
                card_event(&card.token, "failed");
            }
            hud.jarvis = None;
            clear_hits(hud.hit);
            hud.last_rail = None;
        }
    }
}

fn scene_for_web(rail: &Rail, state: &RailState) -> serde_json::Value {
    use serde_json::json;
    let bounds = |p: Plate| json!({"x":p.x, "y":p.y, "w":p.w, "h":p.h});
    let buttons: Vec<_> = rail.buttons.iter().zip(&state.model.buttons).enumerate().map(|(i, (p, b))| json!({
        "rect": bounds(*p), "action": b.action, "label": b.label, "enabled": b.enabled,
        "busy": state.busy.as_deref() == Some(b.action.as_str()), "hover": state.hover == Some(i)
    })).collect();
    let confirmation = state.card.as_ref()
        .filter(|card| card.payload["type"] == "jarvis.confirm" && !state.model.context["help"].is_object())
        .and_then(|_| rail.confirmation_button());
    let work = rail.work;
    let row_y = rail.buttons.first().map_or(work.y + work.h - 16.0, |p| p.y);
    let top = work.y + 65.0;
    let panel_width = (work.w * 0.56).clamp(1.0, 406.0);
    let panel_x = work.x + work.w - panel_width - 18.0;
    let left = work.x + 16.0;
    let mut panel = Plate { x:panel_x,y:top,w:panel_width,h:(rail.card.map_or(row_y,|p|p.y)-top-10.0).max(0.0) };
    let has_task_panel = ["conversations", "watchers"].iter().any(|&key|
        state.model.context[key].as_array().is_some_and(|rows| !rows.is_empty()));
    let conversation_panel = if rail.perimeter && panel.h >= 41.0 && has_task_panel {
        let has_panel_cards = state.model.context["taskCards"].as_array().is_some_and(|cards|
            cards.iter().any(|card| card["tree"]["slot"] == "panel"));
        let available = if has_panel_cards { (panel.h * 0.55).max(41.0).min(panel.h) } else { panel.h };
        let height = available.min(220.0);
        let reserved = Plate { h: height, ..panel };
        panel.y += height + 8.0;
        panel.h = (panel.h - height - 8.0).max(0.0);
        Some(reserved)
    } else { None };
    let progress = Plate { x:left,y:top+38.0,w:(panel_x-left-10.0).clamp(1.0,270.0),h:(rail.progress.map_or(row_y,|p|p.y)-top-46.0).max(0.0) };
    let right = rail.card.map_or(panel_x, |p| p.x.min(panel_x));
    let bottom = rail.progress.map_or(row_y, |p| p.y.min(row_y));
    let inspector = Plate { x:left,y:top,w:(right-left-12.0).max(1.0),h:(bottom-top-10.0).max(0.0) };
    let dashboard = (rail.perimeter && inspector.w >= 195.0 && inspector.h >= 160.0)
        .then(|| json!({"inspector":bounds(inspector),"epoch":bounds(inspector).to_string()}));
    let has_progress = state.model.context["taskCards"].as_array().is_some_and(|cards|
        cards.iter().any(|card| card["tree"]["slot"] == "progress"));
    let bench_x = if has_progress { progress.x+progress.w+10.0 } else { left };
    let workbench = Plate { x:bench_x,y:top+38.0,w:(right-bench_x-12.0).max(1.0),h:(bottom-top-48.0).max(0.0) };
    let slots = json!({"panel":bounds(panel),"progress":bounds(progress),"workbench":bounds(workbench)});
    let tokens: Vec<_> = state.model.context["taskCards"].as_array().into_iter().flatten().map(|c| &c["token"]).collect();
    let epoch = json!([slots,tokens,state.model.context["local"],rail.perimeter]).to_string();
    json!({
        "owner": {"badge":state.model.badge, "hint":state.hint, "running":state.model.running, "attention":state.model.mode == Mode::Attention && !state.model.watch,
            "status":bounds(rail.status), "buttons":buttons},
        "taskSlots":slots,"taskEpoch":epoch,"perimeter":rail.perimeter, "work":bounds(rail.work), "session":state.model.context, "panel":rail.card.map(bounds), "progress":rail.progress.map(bounds), "confirmation":confirmation.map(bounds), "card":state.card.as_ref().map(|c| &c.payload),
        "conversationPanel":conversation_panel.map(bounds), "dashboard":dashboard
    })
}

unsafe fn draw_rail(hud: &mut Hud, m: &Model, target: bool, card: Option<&HudCard>) {
    let Some(surface) = hud.layer.as_mut() else { return };
    let r = hud.bar_rect;
    let watch = m.watch && watching();
    let nudged = watch && NUDGED.lock().ok().and_then(|t| *t).is_some_and(|at| at.elapsed().as_millis() < 1200);
    let hint = if watch { if nudged { "键盘由远控使用 · 连按 3 次 Esc 接管" } else { "点“接管”或连按 3 次 Esc" } }
        else if INPUT_LOCK.load(Ordering::Relaxed) && m.mode == Mode::Agent { "前台操作中 · 可接管" }
        else if m.detail.is_empty() { &m.title } else { &m.detail };
    let mut cursor: POINT = std::mem::zeroed();
    GetCursorPos(&mut cursor);
    let (x, y) = ((cursor.x - r.left) as f32 / hud.scale, (cursor.y - r.top) as f32 / hud.scale);
    let web_rail = target && hud.jarvis.as_ref().is_some_and(|web| web.rail_painted());
    let hover = if target && CLICKABLE.load(Ordering::Relaxed) {
        hud.rail.buttons.iter().enumerate().position(|(i, cell)| {
            m.buttons[i].enabled && if hud.rail.perimeter { cell.rounded_contains(x, y, 5.0) } else { cell.contains(x, y) }
        })
    } else { None };
    let busy = GLOBAL.get().and_then(|g| g.pressed.lock().ok()?.clone()).filter(|(_, at)| at.elapsed().as_secs() < 4).map(|(action, _)| action.method);
    let state = RailState { model: m.clone(), hint: hint.to_owned(), nudged, hover, busy, card: card.cloned(), web_rail };
    let changed = hud.last_rail.as_ref() != Some(&state);
    let has_tasks = |model: &Model| model.context["taskCards"].as_array().is_some_and(|cards| !cards.is_empty());
    let mut layout_changed = false;
    if changed {
        let scene = scene_for_web(&hud.rail, &state);
        layout_changed = hud.web_scene["conversationPanel"] != scene["conversationPanel"] ||
            hud.web_scene["taskSlots"] != scene["taskSlots"] || hud.web_scene["dashboard"] != scene["dashboard"];
        hud.web_scene = scene;
    }
    let repaint = changed && (!web_rail || layout_changed || hud.last_rail.as_ref().is_none_or(|s| !s.web_rail || has_tasks(&s.model) != has_tasks(m)));
    if repaint {
        if web_rail {
            surface.clear();
            // A transparent backing for WebView2. The visual window always passes input through.
            let draw_backdrop = |area: &serde_json::Value| {
                let size = |key: &str| area[key].as_f64().unwrap_or_default() as f32;
                if area.is_object() {
                    surface.web_backdrop(Plate { x:size("x"), y:size("y"), w:size("w"), h:size("h") });
                }
            };
            draw_backdrop(&hud.web_scene["dashboard"]["inspector"]);
            for p in std::iter::once(&hud.rail.status).chain(hud.rail.buttons.iter()) {
                surface.web_backdrop(*p);
            }
            if has_tasks(m) {
                for slot in ["panel","progress","workbench"] { draw_backdrop(&hud.web_scene["taskSlots"][slot]); }
            }
            let conversations = &hud.web_scene["conversationPanel"];
            if conversations.is_object() {
                let dimension = |key: &str| conversations[key].as_f64().unwrap_or_default() as f32;
                surface.web_backdrop(Plate { x: dimension("x"), y: dimension("y"), w: dimension("w"), h: dimension("h") });
            }
            let p = hud.rail.work;
            if hud.rail.perimeter { surface.web_backdrop(Plate { h: 68.0_f32.min(p.h), ..p }); }
        } else {
            scene::rail(surface, &hud.rail, m, &state.hint, nudged, hover, state.busy.as_deref());
        }
        if hud.rail.perimeter {
            let (w,h) = (hud.rail.width,hud.rail.height);
            for p in [Plate { x: 0.0, y: 0.0, w, h: 58.0 }, Plate { x: 0.0, y: h-24.0, w, h: 24.0 },
                Plate { x: 0.0, y: 0.0, w: 24.0, h }, Plate { x: w-24.0, y: 0.0, w: 24.0, h }] { surface.web_backdrop(p); }
        }
        if let Some(p) = hud.rail.card { surface.web_backdrop(p); }
        if let Some(p) = hud.rail.progress { surface.web_backdrop(p); }
        surface.remember();
    }
    if changed { hud.last_rail = Some(state); }
    let pulse = if !hud.rail.perimeter && !web_rail && target && m.watch && !m.buttons.is_empty() {
        Some((hud.started.elapsed().as_millis() / 75 % 40) as u64)
    } else { None };
    let alpha = (hud.level * 255.0) as u8;
    if repaint || pulse != hud.pulse_frame {
        surface.restore();
        if let Some(frame) = pulse { scene::rail_pulse(surface, &hud.rail, frame as f32 / 39.0); }
    }
    if repaint || pulse != hud.pulse_frame || alpha != hud.last_alpha {
        if !surface.present(hud.bar, r.left, r.top, alpha) {
            clear_hits(hud.hit);
            hud.last_rail = None;
            return;
        }
        hud.pulse_frame = pulse;
        hud.last_alpha = alpha;
    }
    if target {
        let mut hits = HitMap::for_model(r, hud.scale, &hud.rail, m);
        if !m.context["help"].is_object() {
            if let (Some(card), Some(plate), Some(web)) = (card, hud.rail.confirmation_button(), hud.jarvis.as_ref()) {
                if card.payload["type"] == "jarvis.confirm" && card.payload["answered"] != true && web.card_painted(&card.token, &hud.web_scene["confirmation"]) {
                    hits.confirmation(plate, &card.token);
                }
            }
        }
        if let Some(web) = &hud.jarvis {
            for (plate,action) in web.task_buttons(&hud.web_scene) {
                hits.buttons.push(HitButton { plate:*plate,action:action.clone(),rounded:true });
            }
            for (plate,action) in web.dashboard_buttons(&hud.web_scene) {
                hits.buttons.push(HitButton { plate:*plate,action:action.clone(),rounded:true });
            }
        }
        show_hits(hud.hit, hits);
    }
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

fn card_event(token: &str, action: &str) {
    let Some(g) = GLOBAL.get() else { return };
    let (home, ask) = (g.home.clone(), g.ask);
    let event = serde_json::json!({ "token": token, "action": action, "renderer": "jarvis-ui" });
    std::thread::spawn(move || {
        for _ in 0..3 {
            if ask(&home, "hudCard", event.clone()).is_some() { break; }
            std::thread::sleep(std::time::Duration::from_millis(120));
        }
    });
}

fn press(action: OwnerAction) {
    if action.method == "hudNavigate" {
        match action.params["action"].as_str() {
            Some("mode:hud") if DASHBOARD_INPUT.load(Ordering::Relaxed) => HUD_MODE.store(true, Ordering::Relaxed),
            Some("mode:desktop") if !desktop_exclusive() => HUD_MODE.store(false, Ordering::Relaxed),
            Some("mode:hud" | "mode:desktop") => return,
            _ => { *DASHBOARD_NAV.lock().unwrap() = Some(action.params); }
        }
        wake();
        return;
    }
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
        if action.method == "interrupt" && result.is_some_and(|s| s["desktop"]["ownerHolds"] == true) {
            HUD_MODE.store(false, Ordering::Relaxed);
            if watching() { TAKEN.store(true, Ordering::Relaxed); }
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

/// Local mouse input stays in the HUD during exclusive control, even without a dashboard layout.
unsafe extern "system" fn mouse_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let info = &*(lparam as *const MSLLHOOKSTRUCT);
        let physical = info.flags & LLMHF_INJECTED == 0;
        let message = wparam as u32;
        let dashboard = hud_input();
        let locked = desktop_exclusive() || dashboard;
        let point = if physical && dashboard {
            HUD_POINTER.lock().ok().and_then(|state| state.as_ref().map(|(point,_)| *point)).unwrap_or(info.pt)
        } else { info.pt };
        let captured = physical && suppressed_release(message, info.mouseData, locked);
        let control = guarded_mouse_action(physical, locked, message, point);
        if physical && dashboard && message == WM_MOUSEWHEEL {
            HUD_WHEEL.fetch_add(i32::from((info.mouseData >> 16) as i16), Ordering::Relaxed);
        }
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

/// Under the input lock or in watch mode a person's key presses are dropped; releases pass, so no key
/// stays down. In watch mode three quick Esc presses take over.
unsafe extern "system" fn keyboard_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let info = &*(lparam as *const KBDLLHOOKSTRUCT);
        let injected = info.flags & LLKHF_INJECTED != 0;
        let key_down = matches!(wparam as u32, WM_KEYDOWN | WM_SYSKEYDOWN);
        if !injected && info.vkCode == 0x1B /* VK_ESCAPE */  {
            // Auto-repeat of a held Esc is not a new press.
            let first = key_down && !ESC_DOWN.swap(key_down, Ordering::Relaxed);
            if !key_down { ESC_DOWN.store(false, Ordering::Relaxed); }
            if first && hud_input() && !desktop_exclusive() {
                HUD_MODE.store(false, Ordering::Relaxed);
                wake();
                debug("hud manual mode ended with Esc");
                return 1;
            }
            if first && (watching() || desktop_exclusive()) && escape_takes_over() {
                if let Some(action) = HITS.lock().ok().and_then(|hits| hits.as_ref()?.buttons.iter()
                    .find(|button| button.action.method == "interrupt").map(|button| button.action.clone())) {
                    press(action);
                }
                return 1;
            }
        }
        if !injected && key_down && hud_input() { return 1; }
        if !injected && key_down && watching() && !DASHBOARD_INPUT.load(Ordering::Relaxed) && !is_card(GetForegroundWindow()) { nudge(); return 1; }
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
    fn hud_pointer_stays_on_its_monitor_and_a_suppressed_release_does_not_leak() {
        let bounds = RECT { left:-1200, top:5, right:0, bottom:805 };
        let point = clamp_pointer(POINT {x:80,y:-20}, bounds);
        assert_eq!((point.x,point.y), (-1,5));
        assert!(suppressed_release(WM_LBUTTONDOWN,0,true));
        assert!(suppressed_release(WM_LBUTTONUP,0,false));
        assert!(!suppressed_release(WM_LBUTTONUP,0,false));
    }

    #[test]
    fn escape_leaves_manual_hud_mode_even_without_a_moving_pointer() {
        RAW_MOUSE.store(true, Ordering::Relaxed);
        DASHBOARD_INPUT.store(true, Ordering::Relaxed);
        HUD_MODE.store(true, Ordering::Relaxed);
        let key = KBDLLHOOKSTRUCT { vkCode:0x1b, scanCode:0, flags:0, time:0, dwExtraInfo:0 };
        let result = unsafe { keyboard_hook(0, WM_KEYDOWN as usize, &key as *const _ as isize) };
        let active = hud_input();
        RAW_MOUSE.store(false, Ordering::Relaxed);
        DASHBOARD_INPUT.store(false, Ordering::Relaxed);
        HUD_MODE.store(false, Ordering::Relaxed);
        ESC_DOWN.store(false, Ordering::Relaxed);
        assert_eq!(result, 1);
        assert!(!active);
    }

    #[test]
    fn edge_glow_fades_inward_and_breathes_on_all_four_sides() {
        let depth = EDGE_GLOW_WIDTH as i32;
        unsafe {
            for side in 0..4 {
                let (width, height) = if side < 2 { (180, depth) } else { (depth, 180) };
                let mut dib = render_edge_glow(width, height, CYAN, side).expect("edge DIB");
                let pixels = dib.pixels();
                let alpha = |along: i32, inward: i32| {
                    let (x, y) = match side {
                        0 => (along, inward),
                        1 => (along, height - 1 - inward),
                        2 => (inward, along),
                        _ => (width - 1 - inward, along),
                    };
                    pixels[((y * width + x) * 4 + 3) as usize]
                };
                let outer = alpha(90, 0);
                let middle = alpha(90, depth / 2);
                assert_eq!(outer, 255);
                assert_eq!(alpha(20, depth / 2), middle);
                assert!(middle > 70 && middle < 100);
                assert_eq!(alpha(90, depth - 1), 0);
            }
        }
        let dim = breathing_alpha(0.0, 0.0, 1.0);
        let bright = breathing_alpha(BREATH_SECONDS / 2.0, 0.0, 1.0);
        assert!(bright > dim + 100);
        assert_eq!(breathing_alpha(BREATH_SECONDS, 0.0, 1.0), dim);
        assert_eq!(breathing_alpha(BREATH_SECONDS / 2.0, 0.0, 0.0), 0);
    }

    static ROUTED: OnceLock<Sender<String>> = OnceLock::new();
    fn record(_home: &Path, action: &str, params: serde_json::Value) -> Option<serde_json::Value> {
        let event = if action == "hudCard" {
            format!("{action}:{}:{}", params["action"].as_str()?, params["token"].as_str()?)
        } else { action.to_owned() };
        ROUTED.get()?.send(event).ok()?;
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
        let layout = Rail::desktop(1100.0, 720.0, 3, true, true);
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
            for passive in [layout.status, layout.card.unwrap(), layout.progress.unwrap(), layout.buttons[1]] {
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
            click(window, layout.card.unwrap(), scale);
            click(window, layout.progress.unwrap(), scale);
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
