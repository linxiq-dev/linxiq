//! The local HUD cursor has its own message queue. Raw input updates the latest position and
//! only the small, click-through sprite is moved, independently of the HUD/WebView2 refresh.
use super::{debug, graphics::{opacity, GraphicsRuntime, Surface}, hud_input, wake, wide,
    RAW_MOUSE, WDA_EXCLUDEFROMCAPTURE};
use std::ptr::{null, null_mut};
use std::sync::{atomic::{AtomicUsize, Ordering}, Mutex};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::System::{LibraryLoader::GetModuleHandleW, Threading::*};
use windows_sys::Win32::UI::{Input::*, WindowsAndMessaging::*};
/// The person's own pointer, in their colour, while the mouse belongs to remote input.
const PERSON: u32 = 0xffff8a3d;

const FRAME: Duration = Duration::from_millis(8);
const CONTEXT_CHANGED: u32 = WM_APP + 1;
static INPUT_WINDOW: AtomicUsize = AtomicUsize::new(0);
static POSITION: Mutex<Option<Snapshot>> = Mutex::new(None);

#[derive(Clone, Copy, PartialEq)]
struct Target {
    bounds: [i32; 4],
    scale: f32,
    captures: bool,
}

#[derive(Clone, Copy)]
struct Snapshot {
    point: POINT,
    target: Target,
}

pub(super) fn position() -> Option<POINT> {
    POSITION.lock().ok()?.as_ref().map(|state| state.point)
}

fn notify() {
    let window = INPUT_WINDOW.load(Ordering::Acquire) as HWND;
    if !window.is_null() { unsafe { PostMessageW(window, CONTEXT_CHANGED, 0, 0); } }
}

pub(super) fn clear() {
    if POSITION.lock().unwrap().take().is_some() { notify(); }
}

pub(super) fn sync(bounds: RECT, scale: f32, captures: bool) {
    if !hud_input() {
        clear();
        return;
    }
    let target = Target { bounds: [bounds.left, bounds.top, bounds.right, bounds.bottom], scale, captures };
    let mut state = POSITION.lock().unwrap();
    if state.as_ref().is_some_and(|s| s.target == target) { return; }
    let point = state.as_ref().map_or_else(|| unsafe {
        let mut point = POINT { x: bounds.left, y: bounds.top };
        GetCursorPos(&mut point);
        point
    }, |s| s.point);
    *state = Some(Snapshot { point: clamp(point, target.bounds), target });
    drop(state);
    notify();
}

fn clamp(point: POINT, [left, top, right, bottom]: [i32; 4]) -> POINT {
    POINT { x: point.x.clamp(left, (right - 1).max(left)), y: point.y.clamp(top, (bottom - 1).max(top)) }
}

fn move_point(next: impl FnOnce(POINT) -> POINT) {
    if let Some(state) = POSITION.lock().unwrap().as_mut() {
        state.point = clamp(next(state.point), state.target.bounds);
    }
}

unsafe fn read_input(input: LPARAM) {
    if !hud_input() { return; }
    let mut packet: RAWINPUT = std::mem::zeroed();
    let mut size = std::mem::size_of::<RAWINPUT>() as u32;
    let header = std::mem::size_of::<RAWINPUTHEADER>() as u32;
    let read = GetRawInputData(input as _, RID_INPUT, (&mut packet as *mut RAWINPUT).cast(), &mut size, header);
    if read != size || read < header || packet.header.dwType != RIM_TYPEMOUSE || packet.header.hDevice.is_null() { return; }
    let mouse = packet.data.mouse;
    if mouse.usFlags & MOUSE_MOVE_ABSOLUTE != 0 {
        let (left, top, width, height) = if mouse.usFlags & MOUSE_VIRTUAL_DESKTOP != 0 {
            (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN),
             GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN))
        } else { (0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) };
        let scale = |value: i32, span: i32| (i64::from(value.clamp(0, 65535)) * i64::from((span - 1).max(0)) / 65535) as i32;
        move_point(|_| POINT { x: left + scale(mouse.lLastX, width), y: top + scale(mouse.lLastY, height) });
    } else if mouse.lLastX != 0 || mouse.lLastY != 0 {
        move_point(|p| POINT { x: p.x.saturating_add(mouse.lLastX), y: p.y.saturating_add(mouse.lLastY) });
    }
}

unsafe extern "system" fn input_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match message {
        WM_INPUT => read_input(lparam),
        WM_CLOSE => { PostQuitMessage(0); return 0; }
        CONTEXT_CHANGED => return 0,
        _ => {}
    }
    DefWindowProcW(hwnd, message, wparam, lparam)
}

unsafe extern "system" fn sprite_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match message {
        WM_NCHITTEST => HTTRANSPARENT as LRESULT,
        WM_MOUSEACTIVATE => MA_NOACTIVATE as LRESULT,
        _ => DefWindowProcW(hwnd, message, wparam, lparam),
    }
}

struct Window(HWND);
impl Drop for Window {
    fn drop(&mut self) { unsafe { DestroyWindow(self.0); } }
}

unsafe fn create_window(class: &str, proc: WNDPROC, ex_style: u32, parent: HWND) -> Option<Window> {
    let name = wide(class);
    let instance = GetModuleHandleW(null());
    let mut definition: WNDCLASSW = std::mem::zeroed();
    definition.lpfnWndProc = proc;
    definition.hInstance = instance;
    definition.lpszClassName = name.as_ptr();
    RegisterClassW(&definition);
    let style = if parent == HWND_MESSAGE { 0 } else { WS_POPUP };
    let window = CreateWindowExW(ex_style, name.as_ptr(), null(), style, 0, 0, 1, 1, parent, null_mut(), instance, null());
    (!window.is_null()).then(|| Window(window))
}

struct Sprite {
    window: Window,
    shown: Option<Snapshot>,
    image: Option<(f32, i32)>,
}

impl Sprite {
    unsafe fn new() -> Option<Self> {
        let style = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | super::graphics::COMPOSED;
        let window = create_window("LinxiqHudPointer", Some(sprite_proc), style, null_mut())?;
        super::graphics::prepare(window.0);
        Some(Self {
            window,
            shown: None,
            image: None,
        })
    }

    unsafe fn update(&mut self, state: Snapshot) {
        let hwnd = self.window.0;
        let scale = state.target.scale;
        let size = (22.0 * scale).round() as i32;
        let (x, y) = (state.point.x - size / 2, state.point.y - size / 2);
        if self.image != Some((scale, size)) {
            let Some(mut surface) = Surface::new(size, size, scale) else { return; };
            surface.clear();
            let center = size as f32 / scale / 2.0;
            surface.arc((center, center), 6.3, 0.0, 360.0, opacity(PERSON, 60), 4.2);
            surface.arc((center, center), 6.3, 0.0, 360.0, 0xff071c29, 3.2);
            surface.arc((center, center), 6.3, 0.0, 360.0, PERSON, 1.7);
            if !surface.present(hwnd, x, y, 255) { return; }
            self.image = Some((scale, size));
        }
        if self.shown.is_none_or(|previous| previous.target.captures != state.target.captures) {
            SetWindowDisplayAffinity(hwnd, if state.target.captures { 0 } else { WDA_EXCLUDEFROMCAPTURE });
        }
        if SetWindowPos(hwnd, HWND_TOPMOST, x, y, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW) != 0 {
            self.shown = Some(state);
        }
    }

    unsafe fn hide(&mut self) {
        if self.shown.take().is_some() {
            ShowWindow(self.window.0, SW_HIDE);
        }
    }

    fn needs_update(&self, state: Snapshot) -> bool {
        self.shown.is_none_or(|old| old.point.x != state.point.x || old.point.y != state.point.y || old.target != state.target)
    }
}

struct FrameTimer(HANDLE);
impl FrameTimer {
    unsafe fn new() -> Self {
        Self(CreateWaitableTimerExW(null(), null(), CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS))
    }
}
impl Drop for FrameTimer {
    fn drop(&mut self) {
        if !self.0.is_null() { unsafe { CloseHandle(self.0); } }
    }
}

unsafe fn present_loop(mut sprite: Sprite, active: impl Fn() -> bool) {
    let timer = FrameTimer::new();
    let mut armed = false;
    let mut last = Instant::now() - FRAME;
    loop {
        // Bound each batch so that a high polling rate cannot starve presentation.
        let mut message: MSG = std::mem::zeroed();
        for _ in 0..64 {
            if PeekMessageW(&mut message, null_mut(), 0, 0, PM_REMOVE) == 0 { break; }
            if message.message == WM_QUIT { return; }
            DispatchMessageW(&message);
        }

        let snapshot = if active() { *POSITION.lock().unwrap() } else { None };
        let mut delay = None;
        if let Some(state) = snapshot {
            if sprite.needs_update(state) {
                let remaining = FRAME.saturating_sub(last.elapsed());
                if remaining.is_zero() || sprite.shown.is_none() {
                    sprite.update(state);
                    last = Instant::now();
                } else {
                    delay = Some(remaining);
                }
            }
        } else {
            sprite.hide();
        }

        if let Some(remaining) = delay {
            if !timer.0.is_null() && !armed {
                let due = -((remaining.as_nanos() / 100).max(1) as i64);
                armed = SetWaitableTimer(timer.0, &due, 0, None, null(), 0) != 0;
            }
        }
        let timeout = delay.map_or(INFINITE, |remaining| remaining.as_micros().div_ceil(1000) as u32);
        let result = if armed {
            MsgWaitForMultipleObjectsEx(1, &timer.0, INFINITE, QS_ALLINPUT, MWMO_INPUTAVAILABLE)
        } else {
            MsgWaitForMultipleObjectsEx(0, null(), timeout, QS_ALLINPUT, MWMO_INPUTAVAILABLE)
        };
        if result == WAIT_FAILED { return; }
        if armed && result == WAIT_OBJECT_0 { armed = false; }
    }
}

pub(super) fn start() {
    if std::thread::Builder::new().name("hud-pointer".into()).spawn(|| unsafe { run() }).is_err() {
        debug("HUD pointer thread could not start");
    }
}

unsafe fn run() {
    let Some(_graphics) = GraphicsRuntime::start() else { return; };
    let Some(input) = create_window("LinxiqHudRawMouse", Some(input_proc), 0, HWND_MESSAGE) else { return; };
    let Some(sprite) = Sprite::new() else { return; };
    let device = RAWINPUTDEVICE { usUsagePage: 1, usUsage: 2, dwFlags: RIDEV_INPUTSINK, hwndTarget: input.0 };
    if RegisterRawInputDevices(&device, 1, std::mem::size_of::<RAWINPUTDEVICE>() as u32) == 0 {
        debug("HUD pointer raw input registration failed");
        return;
    }
    INPUT_WINDOW.store(input.0 as usize, Ordering::Release);
    RAW_MOUSE.store(true, Ordering::Relaxed);
    wake();
    present_loop(sprite, hud_input);
    RAW_MOUSE.store(false, Ordering::Relaxed);
    clear();
    INPUT_WINDOW.store(0, Ordering::Release);
    wake();
}

pub(super) fn stop() {
    let window = INPUT_WINDOW.load(Ordering::Acquire) as HWND;
    if !window.is_null() { unsafe { PostMessageW(window, WM_CLOSE, 0, 0); } }
}

#[cfg(test)]
#[test]
fn clamps_mouse_to_its_hud_monitor() {
    let point = clamp(POINT { x: 80, y: -20 }, [-1200, 5, 0, 805]);
    assert_eq!((point.x, point.y), (-1, 5));
}

#[cfg(test)]
#[test]
#[ignore = "requires a signed-in Windows desktop; uses an off-screen native pointer"]
fn offscreen_pointer_updates_without_a_hud_tick() {
    fn wait_until(mut condition: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(3);
        while !condition() {
            assert!(Instant::now() < deadline, "HUD pointer operation timed out");
            std::thread::yield_now();
        }
    }

    // Exercise Windows' input-window registration first without enabling desktop ownership.
    start();
    wait_until(|| RAW_MOUSE.load(Ordering::Relaxed));
    stop();
    wait_until(|| INPUT_WINDOW.load(Ordering::Acquire) == 0);

    // Drive the same presenter with controlled points, without installing hooks or depending
    // on the physical mouse. The test thread deliberately never runs the HUD or WebView2.
    let (sender, receiver) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || unsafe {
        let _graphics = GraphicsRuntime::start().unwrap();
        let input = create_window("LinxiqHudRawMouse", Some(input_proc), 0, HWND_MESSAGE).unwrap();
        let sprite = Sprite::new().unwrap();
        INPUT_WINDOW.store(input.0 as usize, Ordering::Release);
        sender.send(sprite.window.0 as usize).unwrap();
        present_loop(sprite, || true);
        INPUT_WINDOW.store(0, Ordering::Release);
    });
    let hwnd = receiver.recv_timeout(Duration::from_secs(3)).unwrap() as HWND;
    let start = POINT { x: -30_000, y: -30_000 };
    let target = Target { bounds: [-30_000, -30_000, -29_000, -29_000], scale: 1.0, captures: false };
    *POSITION.lock().unwrap() = Some(Snapshot { point: start, target });
    notify();
    let at = |x| unsafe {
        let mut rect: RECT = std::mem::zeroed();
        IsWindowVisible(hwnd) != 0 && GetWindowRect(hwnd, &mut rect) != 0 &&
            rect.left + (rect.right - rect.left) / 2 == x &&
            rect.top + (rect.bottom - rect.top) / 2 == start.y
    };
    wait_until(|| at(start.x));
    unsafe {
        let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        assert_eq!(style & (WS_EX_NOACTIVATE | WS_EX_TRANSPARENT), WS_EX_NOACTIVATE | WS_EX_TRANSPARENT);
        assert_eq!(SendMessageW(hwnd, WM_NCHITTEST, 0, 0), HTTRANSPARENT as LRESULT);
        let mut affinity = 0;
        assert_ne!(GetWindowDisplayAffinity(hwnd, &mut affinity), 0);
        assert_eq!(affinity, WDA_EXCLUDEFROMCAPTURE);
    }

    let mut elapsed = Vec::new();
    for index in 1..=180 {
        let submitted = Instant::now();
        let x = start.x + index * 3;
        for offset in [-2, -1, 0] {
            move_point(|_| POINT { x: x + offset, y: start.y });
        }
        notify();
        wait_until(|| at(x));
        elapsed.push(submitted.elapsed().as_secs_f64() * 1000.0);
    }
    clear();
    wait_until(|| unsafe { IsWindowVisible(hwnd) == 0 });
    stop();
    worker.join().unwrap();

    elapsed.sort_by(f64::total_cmp);
    let (p50, p95) = (elapsed[89], elapsed[170]);
    println!("HUD_NATIVE_POINTER samples=180 position_p50_ms={p50:.2} position_p95_ms={p95:.2} max_ms={:.2}", elapsed[179]);
    assert!(p95 < 25.0, "native pointer P95 exceeded 25 ms");
}
