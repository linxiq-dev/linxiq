//! Windows input the way a local keyboard and mouse make it (SendInput): keys by scan code, so the
//! computer's own layout and input method (Chinese IME included) handle them; the side buttons; wheel turns
//! in their exact units (WHEEL_DELTA 120 a notch, high-resolution wheels and trackpads in between). And the
//! shape of the cursor, for the viewer to show over the picture.
//!
//! Input reaches only the desktop that has the screen, and only from a thread on that desktop: the sign-in
//! screen, the lock screen and UAC prompts are another desktop (Winlogon) than the person's (Default). Run as
//! SYSTEM (linxiq's screen host), this process follows the screen there (follow_input_desktop); run as the
//! person, it cannot open that desktop and stays on theirs.
use crate::keymap;
use std::cell::Cell;
use std::ptr::null_mut;
use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::System::StationsAndDesktops::{CloseDesktop, GetThreadDesktop, GetUserObjectInformationW, OpenInputDesktop, SetThreadDesktop, HDESK, UOI_NAME};
use windows_sys::Win32::System::Threading::GetCurrentThreadId;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

const GENERIC_ALL: u32 = 0x1000_0000;

thread_local! {
    /// The desktop this thread was moved to (closed when it moves on).
    static ATTACHED: Cell<HDESK> = const { Cell::new(null_mut()) };
}

fn desktop_name(desktop: HDESK) -> Option<Vec<u16>> {
    let mut name = [0u16; 128];
    let mut needed = 0u32;
    if unsafe { GetUserObjectInformationW(desktop as HANDLE, UOI_NAME, name.as_mut_ptr().cast(), (name.len() * 2) as u32, &mut needed) } == 0 { return None }
    let length = name.iter().position(|&unit| unit == 0).unwrap_or(name.len());
    Some(name[..length].to_vec())
}

/// Puts the calling thread on the desktop that has the screen now, when it is another one (and this process may
/// open it). The thread must own no windows or hooks.
pub fn follow_input_desktop() {
    unsafe {
        let input = OpenInputDesktop(0, 0, GENERIC_ALL);
        if input.is_null() { return }
        let current = GetThreadDesktop(GetCurrentThreadId());
        if !current.is_null() && desktop_name(current) == desktop_name(input) { CloseDesktop(input); return }
        if SetThreadDesktop(input) == 0 { CloseDesktop(input); return }
        let previous = ATTACHED.with(|attached| attached.replace(input));
        if !previous.is_null() { CloseDesktop(previous); }
    }
}

fn send(input: INPUT) {
    unsafe { SendInput(1, &input, std::mem::size_of::<INPUT>() as i32); }
}

/// A key by its `KeyboardEvent.code`; false when the table does not know it.
pub fn key(code: &str, down: bool) -> bool {
    let Some(key) = keymap::by_code(code) else { return false };
    let mut flags = if down { 0 } else { KEYEVENTF_KEYUP };
    if key.extended { flags |= KEYEVENTF_EXTENDEDKEY }
    let (vk, scan) = if key.vk != 0 {
        (key.vk, unsafe { MapVirtualKeyW(key.vk as u32, MAPVK_VK_TO_VSC) } as u16)
    } else {
        flags |= KEYEVENTF_SCANCODE;
        (0, key.scan)
    };
    send(INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: vk, wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: 0 } } });
    true
}

fn mouse(flags: MOUSE_EVENT_FLAGS, data: i32) {
    send(INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi: MOUSEINPUT { dx: 0, dy: 0, mouseData: data as _, dwFlags: flags, time: 0, dwExtraInfo: 0 } } });
}

/// The side buttons: 1 back, 2 forward.
pub fn xbutton(which: u8, down: bool) {
    mouse(if down { MOUSEEVENTF_XDOWN } else { MOUSEEVENTF_XUP }, if which == 2 { XBUTTON2 as i32 } else { XBUTTON1 as i32 });
}

/// Wheel turns in 1/120 notches as a WheelEvent counts them: positive dy scrolls down, positive dx right.
pub fn wheel(dx: i32, dy: i32) {
    if dy != 0 { mouse(MOUSEEVENTF_WHEEL, -dy) }
    if dx != 0 { mouse(MOUSEEVENTF_HWHEEL, dx) }
}

/// The name of the desktop that has the screen now ("Default", "Winlogon" for the sign-in screen, the lock screen and
/// UAC prompts), or "" when this process may not open it.
pub fn input_desktop_name() -> String {
    unsafe {
        let input = OpenInputDesktop(0, 0, GENERIC_ALL);
        if input.is_null() { return String::new() }
        let name = desktop_name(input).map(|name| String::from_utf16_lossy(&name)).unwrap_or_default();
        CloseDesktop(input);
        name
    }
}

/// The files copied in Explorer (CF_HDROP), read directly: Ok(None) when the clipboard holds none, Err with the
/// system's error when it holds some but they cannot be read now (the copier may still hold the clipboard; the
/// caller tries again).
pub fn copied_files() -> Result<Option<Vec<String>>, String> {
    use windows_sys::Win32::Foundation::GetLastError;
    use windows_sys::Win32::System::DataExchange::{CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard};
    use windows_sys::Win32::UI::Shell::DragQueryFileW;
    const CF_HDROP: u32 = 15;
    unsafe {
        if IsClipboardFormatAvailable(CF_HDROP) == 0 { return Ok(None) }
        if OpenClipboard(null_mut()) == 0 { return Err(format!("OpenClipboard failed ({})", GetLastError())) }
        let handle = GetClipboardData(CF_HDROP);
        let result = if handle.is_null() {
            Err(format!("GetClipboardData(CF_HDROP) failed ({})", GetLastError()))
        } else {
            let count = DragQueryFileW(handle, u32::MAX, null_mut(), 0).min(10_000);
            let mut paths = Vec::with_capacity(count as usize);
            for index in 0..count {
                let length = DragQueryFileW(handle, index, null_mut(), 0);
                if length == 0 { continue }
                let mut name = vec![0u16; length as usize + 1];
                let copied = DragQueryFileW(handle, index, name.as_mut_ptr(), length + 1);
                paths.push(String::from_utf16_lossy(&name[..copied as usize]));
            }
            Ok((!paths.is_empty()).then_some(paths))
        };
        CloseClipboard();
        result
    }
}

/// A cursor's CSS name when it is one of the system's shapes; "default" for the arrow and for any other.
pub fn shape_of(cursor: windows_sys::Win32::UI::WindowsAndMessaging::HCURSOR) -> &'static str {
    let shapes = [
        (IDC_IBEAM, "text"), (IDC_HAND, "pointer"), (IDC_WAIT, "wait"), (IDC_APPSTARTING, "progress"), (IDC_CROSS, "crosshair"),
        (IDC_SIZEWE, "ew-resize"), (IDC_SIZENS, "ns-resize"), (IDC_SIZENWSE, "nwse-resize"), (IDC_SIZENESW, "nesw-resize"),
        (IDC_SIZEALL, "move"), (IDC_NO, "not-allowed"), (IDC_HELP, "help"),
    ];
    shapes.iter().find(|(id, _)| unsafe { LoadCursorW(null_mut(), *id) } == cursor).map(|(_, name)| *name).unwrap_or("default")
}

/// Whether the cursor is the system arrow.
pub fn is_arrow(cursor: windows_sys::Win32::UI::WindowsAndMessaging::HCURSOR) -> bool {
    unsafe { LoadCursorW(null_mut(), windows_sys::Win32::UI::WindowsAndMessaging::IDC_ARROW) == cursor }
}

/// One display of this computer, in physical pixels of the virtual screen (the process is per-monitor DPI aware).
#[derive(Clone, Debug, serde::Serialize)]
pub struct Monitor {
    /// The system's device name ("\\.\DISPLAY2"): the same in every process of the session, unlike its handle.
    pub id: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub primary: bool,
    #[serde(skip)]
    pub handle: usize,
}

/// The displays, the primary one first, then left to right.
pub fn monitors() -> Vec<Monitor> {
    use windows_sys::Win32::Foundation::{LPARAM, RECT};
    use windows_sys::Win32::Graphics::Gdi::{EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO, MONITORINFOEXW};
    unsafe extern "system" fn each(monitor: HMONITOR, _: HDC, _: *mut RECT, data: LPARAM) -> windows_sys::core::BOOL {
        let list = &mut *(data as *mut Vec<Monitor>);
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
        if GetMonitorInfoW(monitor, &mut info as *mut MONITORINFOEXW as *mut MONITORINFO) != 0 {
            let r = info.monitorInfo.rcMonitor;
            let length = info.szDevice.iter().position(|&unit| unit == 0).unwrap_or(info.szDevice.len());
            list.push(Monitor { id: String::from_utf16_lossy(&info.szDevice[..length]), x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top,
                primary: info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY != 0, handle: monitor as usize });
        }
        1
    }
    let mut list: Vec<Monitor> = Vec::new();
    unsafe { EnumDisplayMonitors(null_mut(), std::ptr::null(), Some(each), &mut list as *mut Vec<Monitor> as LPARAM) };
    list.sort_by_key(|m| (!m.primary, m.x, m.y));
    list
}

/// Pixels as the screen has them, so display rectangles and pointer positions agree (not scaled for a DPI-unaware
/// program).
pub fn dpi_aware() {
    use windows_sys::Win32::UI::HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
    unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
}

/// The display the stream shows (its rectangle): the viewer's pointer positions are fractions of it.
static TARGET: std::sync::Mutex<Option<(i32, i32, i32, i32)>> = std::sync::Mutex::new(None);

pub fn set_target(monitor: &Monitor) { if let Ok(mut target) = TARGET.lock() { *target = Some((monitor.x, monitor.y, monitor.width, monitor.height)) } }

/// The pointer to a fraction of the streamed display, placed on the virtual screen (any display, not only the
/// primary one).
pub fn move_to(fx: f64, fy: f64) {
    let target = TARGET.lock().ok().and_then(|t| *t).or_else(|| monitors().into_iter().next().map(|m| (m.x, m.y, m.width, m.height)));
    let Some((x, y, w, h)) = target else { return };
    let (px, py) = (x + (fx * (w - 1).max(0) as f64).round() as i32, y + (fy * (h - 1).max(0) as f64).round() as i32);
    let (vx, vy, vw, vh) = unsafe { (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN), GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN)) };
    if vw <= 1 || vh <= 1 { return }
    let nx = ((px - vx) as i64 * 65535 + (vw as i64 - 1) / 2) / (vw as i64 - 1);
    let ny = ((py - vy) as i64 * 65535 + (vh as i64 - 1) / 2) / (vh as i64 - 1);
    send(INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi: MOUSEINPUT { dx: nx as i32, dy: ny as i32, mouseData: 0, dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, time: 0, dwExtraInfo: 0 } } });
}
