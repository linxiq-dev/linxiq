//! The Windows service (a system install, windows/installer.nsi): the tray starts it when it is not running and
//! stops it for 退出灵栖. The installer lets the person signed in (interactive users) start and stop it; an install
//! from before that asks through UAC instead.
use std::ptr::null;
use std::thread;
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{GetLastError, ERROR_ACCESS_DENIED, ERROR_SERVICE_ALREADY_RUNNING};
use windows_sys::Win32::System::Services::{
    CloseServiceHandle, ControlService, OpenSCManagerW, OpenServiceW, QueryServiceStatus, StartServiceW, SC_HANDLE, SC_MANAGER_CONNECT,
    SERVICE_CONTROL_STOP, SERVICE_QUERY_STATUS, SERVICE_RUNNING, SERVICE_START, SERVICE_STATUS, SERVICE_STOP, SERVICE_STOPPED,
};
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;

const NAME: &str = "Linxiq";

fn wide(text: &str) -> Vec<u16> { text.encode_utf16().chain(Some(0)).collect() }

/// The service opened with `access`; Err(true) when access was denied.
fn open(access: u32) -> Result<(SC_HANDLE, SC_HANDLE), bool> {
    unsafe {
        let manager = OpenSCManagerW(null(), null(), SC_MANAGER_CONNECT);
        if manager.is_null() { return Err(GetLastError() == ERROR_ACCESS_DENIED) }
        let service = OpenServiceW(manager, wide(NAME).as_ptr(), access);
        if service.is_null() {
            let denied = GetLastError() == ERROR_ACCESS_DENIED;
            CloseServiceHandle(manager);
            return Err(denied);
        }
        Ok((manager, service))
    }
}

fn close((manager, service): (SC_HANDLE, SC_HANDLE)) {
    unsafe { CloseServiceHandle(service); CloseServiceHandle(manager); }
}

/// The service's state (SERVICE_RUNNING, SERVICE_STOPPED, …), None when it is not installed or cannot be asked.
pub fn state() -> Option<u32> {
    let handles = open(SERVICE_QUERY_STATUS).ok()?;
    let mut status: SERVICE_STATUS = unsafe { std::mem::zeroed() };
    let ok = unsafe { QueryServiceStatus(handles.1, &mut status) } != 0;
    close(handles);
    ok.then_some(status.dwCurrentState)
}

/// `sc.exe <verb> Linxiq` through UAC, for an install whose service the person may not start or stop.
fn elevated(verb: &str) {
    let arguments = wide(&format!("{verb} {NAME}"));
    unsafe { ShellExecuteW(std::ptr::null_mut(), wide("runas").as_ptr(), wide("sc.exe").as_ptr(), arguments.as_ptr(), null(), SW_HIDE) };
}

fn wait_for(state_wanted: u32, seconds: u64) -> bool {
    let deadline = Instant::now() + Duration::from_secs(seconds);
    loop {
        if state() == Some(state_wanted) { return true }
        if Instant::now() >= deadline { return false }
        thread::sleep(Duration::from_millis(250));
    }
}

/// Start the service if it is stopped. True when it was started (or asked to through UAC).
pub fn start_if_stopped() -> bool {
    if state() != Some(SERVICE_STOPPED) { return false }
    match open(SERVICE_START) {
        Ok(handles) => {
            let started = unsafe { StartServiceW(handles.1, 0, null()) } != 0 || unsafe { GetLastError() } == ERROR_SERVICE_ALREADY_RUNNING;
            close(handles);
            started
        }
        Err(true) => { elevated("start"); true }
        Err(false) => false,
    }
}

/// Stop the service and wait (20 s) until it has. False when it did not stop.
pub fn stop() -> bool {
    match state() {
        None => return false,
        Some(SERVICE_STOPPED) => return true,
        _ => {}
    }
    match open(SERVICE_STOP) {
        Ok(handles) => {
            let mut status: SERVICE_STATUS = unsafe { std::mem::zeroed() };
            unsafe { ControlService(handles.1, SERVICE_CONTROL_STOP, &mut status) };
            close(handles);
        }
        Err(true) => elevated("stop"),
        Err(false) => return false,
    }
    wait_for(SERVICE_STOPPED, 20)
}

/// Whether the service is up (the tray then leaves the runtime to it).
#[allow(dead_code)]
pub fn running() -> bool { state() == Some(SERVICE_RUNNING) }
