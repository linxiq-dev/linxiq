//! Windows: each card, mark and drawing is a transparent window of its own without a frame, always on top, not in the
//! taskbar, shown without taking the focus; one without a line of input never takes it. Coordinates: physical pixels of the
//! virtual desktop (tao makes the process aware of each display's scale).
use crate::place::{Rect, Screen};
use crate::app::{For, Happened};
use crate::{Kind, There, Win};
use std::ffi::c_void;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::Instant;
use tao::dpi::LogicalSize;
use tao::event::{DeviceEvent, ElementState};
use tao::event_loop::{DeviceEventFilter, EventLoopProxy};
use tao::platform::windows::{WindowBuilderExtWindows, WindowExtWindows};
use tao::window::{Window, WindowBuilder};
use windows_sys::Win32::Foundation::{CloseHandle, BOOL, FILETIME, HWND, LPARAM, POINT, RECT};
use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows_sys::Win32::Graphics::Gdi::{EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO};
use windows_sys::Win32::System::StationsAndDesktops::{CloseDesktop, OpenInputDesktop, DESKTOP_READOBJECTS};
use windows_sys::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
use windows_sys::Win32::System::SystemInformation::GetTickCount;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, GetLastInputInfo, LASTINPUTINFO, VK_LBUTTON, VK_MBUTTON, VK_RBUTTON, VK_RETURN, VK_SPACE};
use windows_sys::Win32::System::Threading::{AttachThreadInput, GetCurrentProcessId, GetCurrentThreadId, GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE};
use windows_sys::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
use windows_sys::Win32::UI::WindowsAndMessaging::*;
use wry::{WebView, WebViewBuilder, WebViewBuilderExtWindows, WebViewExtWindows};

/// The class of these windows: how linxiq's other programs tell them from ordinary windows.
const CLASS: &str = "linxiq-note";

/// A card's, a mark's or a drawing's window with its page. The page goes before the window (fields drop in order).
pub struct Layer { view: WebView, window: Window }

impl Layer {
    pub fn new(target: &crate::Target, kind: Kind, title: &str, size: (f64, f64), typing: bool, builder: WebViewBuilder) -> Result<Layer, String> {
        let window = WindowBuilder::new()
            .with_title(title).with_decorations(false).with_transparent(true).with_always_on_top(true).with_resizable(false)
            .with_visible(false).with_focused(false).with_focusable(matches!(kind, Kind::Card | Kind::Discussion) && typing)
            .with_inner_size(LogicalSize::new(size.0, size.1))
            .with_skip_taskbar(true).with_undecorated_shadow(false).with_window_classname(CLASS)
            .build(target).map_err(|e| e.to_string())?;
        let view = builder.with_transparent(true).with_focused(false).build(&window).map_err(|e| e.to_string())?;
        let layer = Layer { view, window };
        if matches!(kind, Kind::Marks | Kind::Ink | Kind::Sheet | Kind::Free) { layer.deaf(true) }
        Ok(layer)
    }
    fn hwnd(&self) -> HWND { self.window.hwnd() as HWND }
    pub fn view(&self) -> &WebView { &self.view }
    pub fn rect(&self) -> Rect { let mut r = unsafe { std::mem::zeroed() }; unsafe { GetWindowRect(self.hwnd(), &mut r) }; from(&r) }
    pub fn set_rect(&self, r: &Rect) {
        // Twice: on the way to a display of another scale Windows resizes it once by itself.
        for _ in 0..2 { unsafe { SetWindowPos(self.hwnd(), std::ptr::null_mut(), r.x as i32, r.y as i32, r.w as i32, r.h as i32, SWP_NOZORDER | SWP_NOACTIVATE); } }
    }
    pub fn show(&self) {
        unsafe {
            ShowWindow(self.hwnd(), SW_SHOWNOACTIVATE);
            SetWindowPos(self.hwnd(), HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        }
    }
    /// Up, and with the keyboard: the person asked to write there. Windows gives that only to a program in front, which the
    /// one the person was in is until now.
    pub fn front(&self) {
        self.show();
        unsafe {
            let (front, own) = (GetWindowThreadProcessId(GetForegroundWindow(), std::ptr::null_mut()), GetCurrentThreadId());
            if front != 0 && front != own { AttachThreadInput(own, front, 1); }
            SetForegroundWindow(self.hwnd());
            BringWindowToTop(self.hwnd());
            if front != 0 && front != own { AttachThreadInput(own, front, 0); }
        }
        let _ = self.view.focus();
    }
    /// The keyboard goes back to the window under these, where the person was.
    pub fn back(&self) { if let Some(under) = windows().first() { unsafe { SetForegroundWindow(under.id as HWND); } } }
    /// Off the screen, or back on it.
    pub fn off(&self, off: bool) { if off { unsafe { ShowWindow(self.hwnd(), SW_HIDE); } } else { self.show() } }
    /// Out of the picture for a screenshot: left out of captures, so the person sees no flicker (Windows 10 2004 on;
    /// before that it is taken off the screen for the moment).
    pub fn hide(&self, hidden: bool) {
        unsafe {
            let left_out = SetWindowDisplayAffinity(self.hwnd(), if hidden { WDA_EXCLUDEFROMCAPTURE } else { WDA_NONE }) != 0;
            if !left_out { ShowWindow(self.hwnd(), if hidden { SW_HIDE } else { SW_SHOWNOACTIVATE }); }
        }
    }
    /// Window styles switched here, not by tao: it was shown without tao (which would activate it), so tao takes it for
    /// hidden and takes it off the screen with every style it changes.
    fn style(&self, bits: u32, on: bool) {
        unsafe {
            let now = GetWindowLongPtrW(self.hwnd(), GWL_EXSTYLE);
            let next = if on { now | bits as isize } else { now & !(bits as isize) };
            if next == now { return }
            SetWindowLongPtrW(self.hwnd(), GWL_EXSTYLE, next);
            SetWindowPos(self.hwnd(), std::ptr::null_mut(), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
        }
    }
    /// Takes no mouse while an Agent's real input is under way (the page refuses keys then: deaf()).
    pub fn deaf(&self, deaf: bool) { self.style(WS_EX_TRANSPARENT | WS_EX_LAYERED, deaf) }
    pub fn typing(&self, typing: bool) { self.style(WS_EX_NOACTIVATE, !typing) }
    /// It has the keyboard.
    pub fn keyed(&self) -> bool { unsafe { GetForegroundWindow() == self.hwnd() } }
    pub fn number(&self) -> i64 { self.hwnd() as i64 }
    /// The process its page runs in, told as Happened::Runs.
    pub fn process(&self, proxy: &EventLoopProxy<Happened>, id: &str) {
        use webview2_com::{GetProcessExtendedInfosCompletedHandler, Microsoft::Web::WebView2::Win32::*};
        use windows::core::Interface;
        let (proxy, id) = (proxy.clone(), id.to_string());
        let ask = || -> windows::core::Result<()> { unsafe {
            let mut own = 0u32;
            self.view.webview().cast::<ICoreWebView2_20>()?.FrameId(&mut own)?;
            self.view.environment().cast::<ICoreWebView2Environment13>()?.GetProcessExtendedInfos(&GetProcessExtendedInfosCompletedHandler::create(Box::new(move |_, list| {
                let Some(list) = list else { return Ok(()) };
                let mut count = 0; list.Count(&mut count)?;
                for at in 0..count {
                    let info = list.GetValueAtIndex(at)?;
                    let frames = info.AssociatedFrameInfos()?.GetIterator()?;
                    let mut has = windows::core::BOOL(0);
                    frames.HasCurrent(&mut has)?;
                    while has.as_bool() {
                        let mut frame = 0u32;
                        frames.GetCurrent()?.cast::<ICoreWebView2FrameInfo2>()?.FrameId(&mut frame)?;
                        if frame == own && own != 0 { let mut pid = 0; info.ProcessInfo()?.ProcessId(&mut pid)?; let _ = proxy.send_event(Happened::Runs(id.clone(), pid)); return Ok(()) }
                        frames.MoveNext(&mut has)?;
                    }
                }
                Ok(())
            })))
        } };
        let _ = ask();
    }
    /// What its page shows, as a PNG.
    pub fn picture(&self, proxy: &EventLoopProxy<Happened>, id: &str, file: &Path, why: For) {
        use webview2_com::{CapturePreviewCompletedHandler, Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG};
        use windows::{core::HSTRING, Win32::System::Com::{STGM_CREATE, STGM_SHARE_EXCLUSIVE, STGM_WRITE, STGC_DEFAULT}, Win32::UI::Shell::SHCreateStreamOnFileEx};
        let say = { let (proxy, id, file) = (proxy.clone(), id.to_string(), file.to_path_buf()); move |done: bool| { let _ = proxy.send_event(Happened::Pictured(id.clone(), file.clone(), why, done)); } };
        let failed = say.clone();
        let begun = unsafe { SHCreateStreamOnFileEx(&HSTRING::from(file.as_os_str()), (STGM_WRITE | STGM_CREATE | STGM_SHARE_EXCLUSIVE).0, 0x80, true, None) }.and_then(|stream| {
            let kept = stream.clone();
            let done = CapturePreviewCompletedHandler::create(Box::new(move |result| {
                let written = result.is_ok() && unsafe { kept.Commit(STGC_DEFAULT) }.is_ok();
                // The file is whole once nothing holds it.
                drop(kept);
                say(written);
                Ok(())
            }));
            unsafe { self.view.webview().CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, &stream, &done) }
        });
        if begun.is_err() { failed(false) }
    }
}

fn from(r: &RECT) -> Rect { Rect::new(r.left as f64, r.top as f64, (r.right - r.left) as f64, (r.bottom - r.top) as f64) }

/// What no rule of a page holds back (calls between browsers, connections made ahead of a request) is held back for this
/// program's whole browser: there is no way out of it but a proxy that is not there. Every page is made with the same
/// arguments, or WebView2 refuses the second; the first three features are what wry turns off by itself, the fourth would put
/// the sandboxed frame where this window's own files do not reach it.
pub fn walls(builder: WebViewBuilder) -> WebViewBuilder {
    builder.with_additional_browser_args(concat!("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,IsolateSandboxedIframes --autoplay-policy=no-user-gesture-required ",
        "--proxy-server=http://127.0.0.1:9 --proxy-bypass-list=<-loopback> --webrtc-ip-handling-policy=disable_non_proxied_udp --force-webrtc-ip-handling-policy=disable_non_proxied_udp --dns-prefetch-disable"))
}
pub fn wall(_: &Layer, proxy: &EventLoopProxy<Happened>, id: &str, _: Option<&Path>) { let _ = proxy.send_event(Happened::Walled(id.to_string(), Ok(()))); }

/// Its page's process ended (a crash, short of memory): told as Happened::Lost. Without the browser itself nothing here
/// works any more: the runtime starts this program again, with its windows.
pub fn mind(layer: &Layer, proxy: &EventLoopProxy<Happened>, id: &str) {
    use webview2_com::{Microsoft::Web::WebView2::Win32::*, ProcessFailedEventHandler};
    let (proxy, id) = (proxy.clone(), id.to_string());
    let handler = ProcessFailedEventHandler::create(Box::new(move |_, failed| {
        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
        if let Some(failed) = failed { unsafe { failed.ProcessFailedKind(&mut kind)? } }
        if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED { std::process::exit(3) }
        if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED { let _ = proxy.send_event(Happened::Lost(id.clone())); }
        Ok(())
    }));
    let mut token = 0;
    let _ = unsafe { layer.view.webview().add_ProcessFailed(&handler, &mut token) };
}

pub fn end(process: i32) { unsafe { let process = OpenProcess(PROCESS_TERMINATE, 0, process as u32); if !process.is_null() { TerminateProcess(process, 1); CloseHandle(process); } } }
/// How long a page's process has had the processor (seconds).
pub fn spent(process: i32) -> Option<f64> {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, process as u32);
        if process.is_null() { return None }
        let mut times: [FILETIME; 4] = std::mem::zeroed();
        let [made, gone, system, user] = &mut times;
        let known = GetProcessTimes(process, made, gone, system, user) != 0;
        CloseHandle(process);
        known.then(|| times[2..].iter().map(|t| ((t.dwHighDateTime as u64) << 32 | t.dwLowDateTime as u64) as f64 / 1e7).sum())
    }
}

/// The battery is being saved, or nearly empty.
pub fn saving() -> bool {
    let mut power: SYSTEM_POWER_STATUS = unsafe { std::mem::zeroed() };
    unsafe { GetSystemPowerStatus(&mut power) != 0 && (power.SystemStatusFlag == 1 || power.ACLineStatus == 0 && power.BatteryLifePercent < 20) }
}

/// A password is being typed, or the system asks for one. Asked of UI Automation on a thread of its own: the program in front
/// may be slow to answer, and may be this one. → what was true a moment ago
pub fn secret() -> bool {
    static NOW: AtomicBool = AtomicBool::new(false);
    static BUSY: AtomicBool = AtomicBool::new(false);
    static ASK: OnceLock<Mutex<mpsc::Sender<()>>> = OnceLock::new();
    // Nothing was touched since: nothing changed. Else once a second: each question costs the program in front a little.
    static ASKED: Mutex<Option<Instant>> = Mutex::new(None);
    let soon = ASKED.lock().is_ok_and(|mut at| if at.is_some_and(|at| at.elapsed().as_millis() < 1_000) { true } else { *at = Some(Instant::now()); false });
    if soon || idle().0 > 1_500 && !NOW.load(Ordering::Relaxed) || BUSY.swap(true, Ordering::AcqRel) { return NOW.load(Ordering::Relaxed) }
    let ask = ASK.get_or_init(|| {
        let (ask, asked) = mpsc::channel::<()>();
        std::thread::spawn(move || unsafe {
            use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
            use windows::Win32::UI::Accessibility::{CUIAutomation, IUIAutomation};
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let automation: Option<IUIAutomation> = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok();
            for () in asked {
                let front = GetForegroundWindow();
                let mut pid = 0u32;
                GetWindowThreadProcessId(front, &mut pid);
                let asking = matches!(program(pid).to_lowercase().as_str(), "credentialuibroker" | "consent" | "logonui");
                let typed = || pid != GetCurrentProcessId() && automation.as_ref().and_then(|a| a.GetFocusedElement().ok()).and_then(|e| e.CurrentIsPassword().ok()).is_some_and(|p| p.as_bool());
                NOW.store(asking || typed(), Ordering::Relaxed);
                BUSY.store(false, Ordering::Release);
            }
        });
        Mutex::new(ask)
    });
    if let Ok(ask) = ask.lock() { let _ = ask.send(()); }
    NOW.load(Ordering::Relaxed)
}

/// Whether a mouse button is held. A press since this was last asked, however short, is kept for pressed_since().
pub fn pressed() -> bool {
    static HELD: AtomicBool = AtomicBool::new(false);
    let states = [VK_LBUTTON, VK_RBUTTON, VK_MBUTTON].map(|key| unsafe { GetAsyncKeyState(key as i32) });
    let held = states.iter().any(|state| *state < 0);
    if !HELD.swap(held, Ordering::Relaxed) && held || states[..2].iter().any(|state| state & 1 != 0) { CLICKED.store(true, Ordering::Relaxed) }
    held
}
static CLICKED: AtomicBool = AtomicBool::new(false);
/// Whether a button went down, and whether Enter or Space did, since this was last asked.
pub fn pressed_since() -> (bool, bool) {
    let typed = [VK_RETURN, VK_SPACE].map(|key| unsafe { GetAsyncKeyState(key as i32) } != 0);
    (CLICKED.swap(false, Ordering::Relaxed), typed[0] || typed[1])
}
/// When the wheel last turned, a button last did something, the left one last went down.
static HEARD: Mutex<[Option<Instant>; 3]> = Mutex::new([None; 3]);
fn since(which: usize) -> f64 { HEARD.lock().ok().and_then(|at| at[which]).map_or(f64::INFINITY, |at| at.elapsed().as_secs_f64()) }
/// The mouse's wheel and buttons are heard wherever it is, while there is something that belongs to a window.
pub fn listen(target: &crate::Target, on: bool) {
    static ON: AtomicBool = AtomicBool::new(false);
    if ON.swap(on, Ordering::Relaxed) != on { target.set_device_event_filter(if on { DeviceEventFilter::Never } else { DeviceEventFilter::Unfocused }) }
}
pub fn heard(event: &DeviceEvent) {
    let Ok(mut at) = HEARD.lock() else { return };
    match event {
        DeviceEvent::MouseWheel { .. } => at[0] = Some(Instant::now()),
        DeviceEvent::Button { state, .. } => { at[1] = Some(Instant::now()); if *state == ElementState::Pressed { at[2] = at[1] } }
        _ => {}
    }
}
/// How long ago (seconds) something was scrolled; the button went down; either of them, or a button was let go.
pub fn scrolled() -> f64 { since(0) }
pub fn clicked() -> f64 { since(2) }
pub fn stirred() -> f64 { since(0).min(since(1)) }
pub fn pointer() -> (f64, f64) { let mut at = POINT { x: 0, y: 0 }; unsafe { GetCursorPos(&mut at) }; (at.x as f64, at.y as f64) }

/// The displays, the primary first: what windows may use of them, and all of each (what a drawing may take).
pub fn screens() -> Vec<Screen> { monitors().into_iter().map(|(work, _)| work).collect() }
pub fn displays() -> Vec<Screen> { monitors().into_iter().map(|(_, whole)| whole).collect() }
/// Each display's pixels a point (its rectangle is in pixels already), in the order of displays().
pub fn backing() -> Vec<f64> { displays().iter().map(|s| s.scale).collect() }
fn monitors() -> Vec<(Screen, Screen)> {
    type Found = (bool, Screen, Screen);
    unsafe extern "system" fn each(monitor: HMONITOR, _: HDC, _: *mut RECT, list: LPARAM) -> BOOL {
        let list = &mut *(list as *mut Vec<Found>);
        let mut info: MONITORINFO = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        let (mut dpi, mut same) = (96u32, 96u32);
        if GetMonitorInfoW(monitor, &mut info) != 0 {
            GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi, &mut same);
            let scale = dpi.max(48) as f64 / 96.0;
            list.push((info.dwFlags & MONITORINFOF_PRIMARY != 0, Screen { area: from(&info.rcWork), scale }, Screen { area: from(&info.rcMonitor), scale }));
        }
        1
    }
    let mut list: Vec<Found> = Vec::new();
    unsafe { EnumDisplayMonitors(std::ptr::null_mut(), std::ptr::null(), Some(each), &mut list as *mut _ as LPARAM) };
    list.sort_by_key(|(primary, ..)| !primary);
    list.into_iter().map(|(_, work, whole)| (work, whole)).collect()
}

/// The program a window belongs to, by its file's name ("msedge").
fn program(pid: u32) -> String {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() { return String::new() }
        let (mut path, mut length) = ([0u16; 1024], 1024u32);
        let found = QueryFullProcessImageNameW(process, 0, path.as_mut_ptr(), &mut length) != 0;
        CloseHandle(process);
        if !found { return String::new() }
        let path = String::from_utf16_lossy(&path[..length as usize]);
        let name = path.rsplit('\\').next().unwrap_or("");
        name.strip_suffix(".exe").or_else(|| name.strip_suffix(".EXE")).unwrap_or(name).to_string()
    }
}

/// The ordinary windows on the screen now, front first, without linxiq-pages' own.
pub fn windows() -> Vec<Win> {
    unsafe extern "system" fn each(hwnd: HWND, list: LPARAM) -> BOOL {
        let list = &mut *(list as *mut Vec<Win>);
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, &mut pid);
        let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 || pid == GetCurrentProcessId() || style & (WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW) != 0 { return 1 }
        let mut cloaked = 0u32;
        DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED as u32, &mut cloaked as *mut _ as *mut c_void, 4);
        let mut class = [0u16; 64];
        let length = GetClassNameW(hwnd, class.as_mut_ptr(), 64).max(0) as usize;
        if cloaked != 0 || matches!(String::from_utf16_lossy(&class[..length]).as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd") { return 1 }
        list.push(read(hwnd, pid));
        1
    }
    let mut list: Vec<Win> = Vec::new();
    unsafe { EnumWindows(Some(each), &mut list as *mut _ as LPARAM) };
    list
}

unsafe fn read(hwnd: HWND, pid: u32) -> Win {
    let mut r: RECT = std::mem::zeroed();
    // Without the invisible edge around it that GetWindowRect counts in.
    if DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS as u32, &mut r as *mut _ as *mut c_void, std::mem::size_of::<RECT>() as u32) != 0 { GetWindowRect(hwnd, &mut r); }
    let mut title = [0u16; 256];
    let length = GetWindowTextW(hwnd, title.as_mut_ptr(), 256).max(0) as usize;
    Win { id: hwnd as i64, pid: pid as i64, app: program(pid), title: String::from_utf16_lossy(&title[..length]), rect: from(&r) }
}
/// One of them by its number, whether it is on the screen or not.
pub fn window(id: i64) -> There {
    let hwnd = id as HWND;
    unsafe {
        if IsWindow(hwnd) == 0 { return There::Gone }
        let mut cloaked = 0u32;
        DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED as u32, &mut cloaked as *mut _ as *mut c_void, 4);
        if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 || cloaked != 0 { return There::Away }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, &mut pid);
        There::Here(read(hwnd, pid))
    }
}

/// How long nobody has touched mouse or keys (ms), and whether the screen is locked (its desktop is then the system's).
pub fn idle() -> (u64, bool) {
    unsafe {
        let mut last = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
        let idle = if GetLastInputInfo(&mut last) != 0 { GetTickCount().wrapping_sub(last.dwTime) as u64 } else { u32::MAX as u64 };
        let desktop = OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
        if !desktop.is_null() { CloseDesktop(desktop); }
        (idle, desktop.is_null())
    }
}

pub fn menu() {}
pub fn in_dock(_: &crate::Target, _: bool) {}

pub fn company_number(window: &Window) -> i64 { window.hwnd() as i64 }
pub fn company_rect(window: &Window) -> Rect {
    let (at, size) = (window.outer_position().unwrap_or_default(), window.inner_size());
    Rect::new(at.x as f64, at.y as f64, size.width as f64, size.height as f64)
}
