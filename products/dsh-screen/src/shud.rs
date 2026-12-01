//! The banner on the sign-in screen, the lock screen and UAC prompts while this computer is operated remotely: linxiq
//! Link's tray shows its own on the person's desktop, but nothing of theirs reaches the secure desktop. This process
//! runs as SYSTEM there (the screen host), so it puts a small topmost bar at the top of that desktop, click-through,
//! while a person controls the screen or for 20 seconds after an Agent looked at or acted on it (`--desktop`). A process run as
//! the person cannot open that desktop and shows nothing.
use crate::winput;
use std::ptr::{null, null_mut};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    BeginPaint, CreateFontW, CreateSolidBrush, DeleteObject, DrawTextW, EndPaint, FillRect, InvalidateRect, SelectObject, SetBkMode, SetTextColor, DT_CENTER, DT_SINGLELINE, DT_VCENTER, PAINTSTRUCT,
    TRANSPARENT,
};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetClientRect, GetSystemMetrics, PeekMessageW, RegisterClassW, SetLayeredWindowAttributes, SetWindowPos, ShowWindow,
    TranslateMessage, HTTRANSPARENT, HWND_TOPMOST, LWA_ALPHA, MSG, PM_REMOVE, SM_CXSCREEN, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SW_SHOWNOACTIVATE, WM_NCHITTEST, WM_PAINT, WNDCLASSW,
    WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
};

struct Wanted {
    /// The person controlling the screen remotely, as linxiq names them.
    person: Option<String>,
    /// An Agent acted on the screen: shown until then (20 s: an Agent thinks between its steps; the bar should not blink).
    agent_until: Option<Instant>,
    changed: bool,
}

static WANTED: Mutex<Wanted> = Mutex::new(Wanted { person: None, agent_until: None, changed: false });
static CHANGED: Condvar = Condvar::new();
static TEXT: Mutex<Vec<u16>> = Mutex::new(Vec::new());

/// A person controls the screen remotely (`who` names them), or nobody does.
pub fn set_person(who: Option<String>) {
    if let Ok(mut wanted) = WANTED.lock() {
        if wanted.person != who {
            wanted.person = who;
            wanted.changed = true;
            CHANGED.notify_one();
        }
    }
}

/// An Agent acted on the screen just now.
pub fn agent_acted() {
    if let Ok(mut wanted) = WANTED.lock() {
        let now = Instant::now();
        if wanted.agent_until.is_none_or(|until| until <= now) {
            wanted.changed = true;
            CHANGED.notify_one();
        }
        wanted.agent_until = Some(now + Duration::from_secs(20));
    }
}

pub fn start() { std::thread::spawn(run); }

fn wide(text: &str) -> Vec<u16> { text.encode_utf16().chain(std::iter::once(0)).collect() }

fn wanted_text() -> Option<String> {
    let wanted = WANTED.lock().ok()?;
    if let Some(who) = &wanted.person { return Some(if who.is_empty() { "●  正在被远程控制".into() } else { format!("●  正在被远程控制 · {who}") }) }
    wanted.agent_until.filter(|until| Instant::now() < *until).map(|_| "●  AI 正在远程操作".into())
}

unsafe extern "system" fn window_proc(window: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match message {
        WM_NCHITTEST => HTTRANSPARENT as LRESULT,
        WM_PAINT => {
            let mut paint: PAINTSTRUCT = std::mem::zeroed();
            let dc = BeginPaint(window, &mut paint);
            let mut rect: RECT = std::mem::zeroed();
            GetClientRect(window, &mut rect);
            let background = CreateSolidBrush(0x0026_2420);
            FillRect(dc, &rect, background);
            DeleteObject(background);
            let accent = CreateSolidBrush(0x0030_8CFF);
            let bar = RECT { left: 0, top: rect.bottom - 3, right: rect.right, bottom: rect.bottom };
            FillRect(dc, &bar, accent);
            DeleteObject(accent);
            SetBkMode(dc, TRANSPARENT as _);
            SetTextColor(dc, 0x00FF_FFFF);
            let face = wide("Microsoft YaHei UI");
            let font = CreateFontW(-20, 0, 0, 0, 600, 0, 0, 0, 1, 0, 0, 5, 0, face.as_ptr());
            let previous = SelectObject(dc, font);
            let mut text = TEXT.lock().map(|t| t.clone()).unwrap_or_default();
            if text.last() == Some(&0) { text.pop(); }
            DrawTextW(dc, text.as_ptr(), text.len() as i32, &mut rect, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
            SelectObject(dc, previous);
            DeleteObject(font);
            EndPaint(window, &paint);
            0
        }
        _ => DefWindowProcW(window, message, wparam, lparam),
    }
}

fn run() {
    let class = wide("LinxiqSecureDesktopBanner");
    unsafe {
        let instance = GetModuleHandleW(null());
        let window_class = WNDCLASSW { style: 0, lpfnWndProc: Some(window_proc), cbClsExtra: 0, cbWndExtra: 0, hInstance: instance, hIcon: null_mut(), hCursor: null_mut(), hbrBackground: null_mut(), lpszMenuName: null(), lpszClassName: class.as_ptr() };
        RegisterClassW(&window_class);
        let (mut window, mut shown_on, mut shown_text): (HWND, String, String) = (null_mut(), String::new(), String::new());
        loop {
            let mut message: MSG = std::mem::zeroed();
            while PeekMessageW(&mut message, null_mut(), 0, 0, PM_REMOVE) != 0 { TranslateMessage(&message); DispatchMessageW(&message); }
            let wanted = WANTED.lock().unwrap();
            let (mut wanted, _) = CHANGED.wait_timeout_while(wanted, Duration::from_millis(250), |state| !state.changed).unwrap();
            wanted.changed = false;
            drop(wanted);
            let desktop = winput::input_desktop_name();
            let secure = !desktop.is_empty() && !desktop.eq_ignore_ascii_case("default");
            match wanted_text().filter(|_| secure) {
                Some(text) if !window.is_null() && shown_on == desktop => {
                    if text != shown_text { *TEXT.lock().unwrap() = wide(&text); shown_text = text; InvalidateRect(window, null(), 1); }
                    // Above what that desktop shows (a UAC prompt is topmost too).
                    SetWindowPos(window, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
                }
                Some(text) => {
                    // A thread with a window cannot move to another desktop: close it there first.
                    if !window.is_null() { DestroyWindow(window); }
                    winput::follow_input_desktop();
                    *TEXT.lock().unwrap() = wide(&text);
                    let (width, height) = (560, 44);
                    let x = (GetSystemMetrics(SM_CXSCREEN) - width) / 2;
                    window = CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_LAYERED | WS_EX_TRANSPARENT, class.as_ptr(), class.as_ptr(), WS_POPUP, x, 12, width, height, null_mut(), null_mut(), instance, null());
                    if !window.is_null() {
                        SetLayeredWindowAttributes(window, 0, 235, LWA_ALPHA);
                        ShowWindow(window, SW_SHOWNOACTIVATE);
                        shown_on = desktop;
                        shown_text = text;
                    }
                }
                None => if !window.is_null() { DestroyWindow(window); window = null_mut(); shown_on.clear(); shown_text.clear(); },
            }
        }
    }
}
