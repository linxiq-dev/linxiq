//! The keyboard while the remote window has focus and controls the remote computer. On Windows a low-level
//! hook takes every key the shared table knows (keymap.rs) before Windows acts on it, so the system's own
//! shortcuts (the Windows key, Alt+Tab, Alt+F4, Ctrl+Esc, Alt+Esc, Alt+Space, Print Screen) and Alt for
//! the window menu go to the remote computer like any other key, and none of them acts here. Ctrl+Alt+Del
//! stays the system's. Keys the table does not know reach the window as usual. Elsewhere nothing is
//! taken: the window's own key events are used.
pub use imp::*;

#[cfg(windows)]
mod imp {
    use crate::{keymap, Event};
    use egui_winit::winit::event_loop::EventLoopProxy;
    use std::ptr::{null, null_mut};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Mutex, OnceLock};
    use windows_sys::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::WindowsAndMessaging::*;

    static ACTIVE: AtomicBool = AtomicBool::new(false);
    static PROXY: OnceLock<Mutex<EventLoopProxy<Event>>> = OnceLock::new();

    /// Install the hook on the window's thread (it pumps messages); it acts only while active.
    pub fn install(proxy: EventLoopProxy<Event>) {
        if PROXY.set(Mutex::new(proxy)).is_err() { return }
        unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, Some(hook), GetModuleHandleW(null()), 0); }
    }

    /// Take the keyboard (the window has focus and controls the remote computer) or let it be.
    pub fn set_active(on: bool) { ACTIVE.store(on, Ordering::Relaxed) }

    unsafe extern "system" fn hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 && ACTIVE.load(Ordering::Relaxed) {
            let info = &*(lparam as *const KBDLLHOOKSTRUCT);
            if info.flags & LLKHF_INJECTED == 0 {
                let extended = info.flags & LLKHF_EXTENDED != 0;
                if let Some(key) = keymap::reported(info.vkCode as u16, info.scanCode as u16, extended) {
                    let down = matches!(wparam as u32, WM_KEYDOWN | WM_SYSKEYDOWN);
                    if let Some(proxy) = PROXY.get().and_then(|p| p.lock().ok()) { let _ = proxy.send_event(Event::Key(key.code, down)); }
                    return 1;
                }
            }
        }
        CallNextHookEx(null_mut(), code, wparam, lparam)
    }
}

#[cfg(not(windows))]
mod imp {
    use crate::Event;
    use egui_winit::winit::event_loop::EventLoopProxy;
    pub fn install(_proxy: EventLoopProxy<Event>) {}
    pub fn set_active(_on: bool) {}
}
