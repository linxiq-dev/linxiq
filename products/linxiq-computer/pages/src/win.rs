//! Windows: a note or a mark is a transparent window of its own without a frame, always on top, not in the taskbar,
//! shown without taking the focus; a note without a line of input never takes it. Coordinates: physical pixels of the
//! virtual desktop (tao makes the process aware of each display's scale).
use crate::place::{Rect, Screen};
use crate::{Kind, Win};
use std::ffi::c_void;
use tao::dpi::LogicalSize;
use tao::platform::windows::{WindowBuilderExtWindows, WindowExtWindows};
use tao::window::{Window, WindowBuilder};
use windows_sys::Win32::Foundation::{CloseHandle, BOOL, HWND, LPARAM, POINT, RECT};
use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows_sys::Win32::Graphics::Gdi::{EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO};
use windows_sys::Win32::System::StationsAndDesktops::{CloseDesktop, OpenInputDesktop, DESKTOP_READOBJECTS};
use windows_sys::Win32::System::SystemInformation::GetTickCount;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows_sys::Win32::System::Threading::{GetCurrentProcessId, OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION};
use windows_sys::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
use windows_sys::Win32::UI::WindowsAndMessaging::*;
use wry::{WebView, WebViewBuilder};

/// The class of notes and marks: how linxiq's other programs tell them from ordinary windows.
const CLASS: &str = "linxiq-note";

/// A note's or a mark's window with its page. The page goes before the window (fields drop in order).
pub struct Layer { view: WebView, window: Window }

impl Layer {
    pub fn new(target: &crate::Target, kind: Kind, title: &str, size: (f64, f64), typing: bool, builder: WebViewBuilder) -> Result<Layer, String> {
        let window = WindowBuilder::new()
            .with_title(title).with_decorations(false).with_transparent(true).with_always_on_top(true).with_resizable(false)
            .with_visible(false).with_focused(false).with_focusable(kind == Kind::Note && typing)
            .with_inner_size(LogicalSize::new(size.0, size.1))
            .with_skip_taskbar(true).with_undecorated_shadow(false).with_window_classname(CLASS)
            .build(target).map_err(|e| e.to_string())?;
        if kind == Kind::Point { let _ = window.set_ignore_cursor_events(true); }
        let view = builder.with_transparent(true).with_focused(false).build(&window).map_err(|e| e.to_string())?;
        Ok(Layer { view, window })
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
    /// Takes no mouse while an Agent's real input is under way (the page refuses keys then: note.html).
    pub fn deaf(&self, deaf: bool) { self.style(WS_EX_TRANSPARENT | WS_EX_LAYERED, deaf) }
    pub fn typing(&self, typing: bool) { self.style(WS_EX_NOACTIVATE, !typing) }
    pub fn number(&self) -> i64 { self.hwnd() as i64 }
}

fn from(r: &RECT) -> Rect { Rect::new(r.left as f64, r.top as f64, (r.right - r.left) as f64, (r.bottom - r.top) as f64) }

pub fn pointer() -> (f64, f64) { let mut at = POINT { x: 0, y: 0 }; unsafe { GetCursorPos(&mut at) }; (at.x as f64, at.y as f64) }

/// The displays, the primary first.
pub fn screens() -> Vec<Screen> {
    unsafe extern "system" fn each(monitor: HMONITOR, _: HDC, _: *mut RECT, list: LPARAM) -> BOOL {
        let list = &mut *(list as *mut Vec<(bool, Screen)>);
        let mut info: MONITORINFO = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        let (mut dpi, mut same) = (96u32, 96u32);
        if GetMonitorInfoW(monitor, &mut info) != 0 {
            GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi, &mut same);
            list.push((info.dwFlags & MONITORINFOF_PRIMARY != 0, Screen { area: from(&info.rcWork), scale: dpi.max(48) as f64 / 96.0 }));
        }
        1
    }
    let mut list: Vec<(bool, Screen)> = Vec::new();
    unsafe { EnumDisplayMonitors(std::ptr::null_mut(), std::ptr::null(), Some(each), &mut list as *mut _ as LPARAM) };
    list.sort_by_key(|(primary, _)| !primary);
    list.into_iter().map(|(_, screen)| screen).collect()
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
        let mut r: RECT = std::mem::zeroed();
        // Without the invisible edge around it that GetWindowRect counts in.
        if DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS as u32, &mut r as *mut _ as *mut c_void, std::mem::size_of::<RECT>() as u32) != 0 { GetWindowRect(hwnd, &mut r); }
        let mut title = [0u16; 256];
        let length = GetWindowTextW(hwnd, title.as_mut_ptr(), 256).max(0) as usize;
        list.push(Win { id: hwnd as i64, pid: pid as i64, app: program(pid), title: String::from_utf16_lossy(&title[..length]), rect: from(&r) });
        1
    }
    let mut list: Vec<Win> = Vec::new();
    unsafe { EnumWindows(Some(each), &mut list as *mut _ as LPARAM) };
    list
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

pub fn company_rect(window: &Window) -> Rect {
    let (at, size) = (window.outer_position().unwrap_or_default(), window.inner_size());
    Rect::new(at.x as f64, at.y as f64, size.width as f64, size.height as f64)
}
