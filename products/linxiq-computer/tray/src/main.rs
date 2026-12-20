#![cfg_attr(windows, windows_subsystem = "windows")]
//! The linxiq tray (Windows and macOS, one program): online state and who operates this
//! computer, the account's other computers (远程桌面…, linxiq-view), the owner's switches and what
//! shows on the screen while somebody works here (hud.rs, hud_mac.rs). It keeps the local runtime healthy and coordinates an explicit
//! application shutdown. The Windows service owns its lifecycle in a system installation.
//!
//! The home is LINXIQ_HOME, else %LOCALAPPDATA%\linxiq (Windows) or ~/.local/share/linxiq,
//! as for the runtime itself. On macOS the tray runs inside linxiq.app, so the runtime it starts
//! (and the screen capture and input under it) asks for Screen Recording and Accessibility as that app.

#[cfg(windows)]
mod hud;
#[cfg(target_os = "macos")]
#[path = "hud_mac.rs"]
mod hud;
#[cfg(not(any(windows, target_os = "macos")))]
#[path = "hud_other.rs"]
mod hud;
#[cfg(any(windows, target_os = "macos", test))]
mod hud_layout;
#[cfg(any(windows, target_os = "macos"))]
mod look;
mod operators;

mod mark;
#[cfg(windows)]
mod service_control;
#[cfg(target_os = "macos")]
#[allow(dead_code)]
#[path = "../../native-settings.rs"]
mod native_settings;

#[cfg(target_os = "macos")]
use native_settings::privacy;
use mark::Mark;
use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader, Write};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
use tray_icon::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};
use tray_icon::{Icon, TrayIconBuilder};
#[cfg(windows)]
use tray_icon::{MouseButton, MouseButtonState, TrayIconEvent};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

struct Paths {
    home: PathBuf,
    node: PathBuf,
    program: PathBuf,
    /// A service install (windows/service): the service keeps the runtime running, the tray only shows it.
    service: bool,
    lab: bool,
}

fn paths() -> Paths {
    let exe = std::env::current_exe().expect("own path");
    let install = exe.parent().expect("installation folder").to_path_buf();
    let lab = cfg!(windows) && exe.file_stem().and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case("linxiq-lab"));
    if lab {
        let home = PathBuf::from(std::env::var_os("LOCALAPPDATA").expect("LOCALAPPDATA")).join("linxiq-lab");
        return Paths { node: install.join("node/node.exe"), program: install.join("linxiq.mjs"), home, service: false, lab };
    }
    // A service install keeps its home in %ProgramData%\linxiq (marked by install.json there), whoever starts the tray.
    let service_home = std::env::var_os("ProgramData").map(|data| PathBuf::from(data).join("linxiq")).filter(|h| cfg!(windows) && h.join("install.json").exists());
    let service = std::env::var("LINXIQ_MODE").as_deref() == Ok("service") || service_home.is_some();
    let home = std::env::var_os("LINXIQ_HOME").map(PathBuf::from).or(service_home).unwrap_or_else(|| {
        if cfg!(windows) { PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap_or_default()).join("linxiq") }
        else { PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".local/share/linxiq") }
    });
    #[cfg(windows)]
    let (node, program) = (install.join("node").join("node.exe"), install.join("linxiq.mjs"));
    // linxiq.app: Contents/MacOS/linxiq-tray, Contents/Resources/{linxiq.mjs, node/bin/node}.
    // Development builds use <home>/app for updates without changing the signed launcher.
    // Distribution builds use the runtime that ships with their installed Node.
    #[cfg(not(windows))]
    let (node, program) = {
        let resources = install.parent().map(|contents| contents.join("Resources")).unwrap_or_else(|| install.clone());
        let env = |name: &str| std::env::var_os(name).map(PathBuf::from);
        let bundled_node = resources.join("node/bin/node");
        let portable = bundled_node.is_file();
        let node = env("LINXIQ_NODE").or_else(|| [bundled_node, PathBuf::from("/opt/homebrew/bin/node"), PathBuf::from("/usr/local/bin/node")].into_iter().find(|p| p.is_file())).unwrap_or_else(|| PathBuf::from("node"));
        let mut programs = [home.join("app/linxiq.mjs"), resources.join("linxiq.mjs"), install.join("linxiq.mjs")];
        if portable { programs.swap(0, 1); }
        let program = env("LINXIQ_PROGRAM").or_else(|| programs.into_iter().find(|p| p.is_file())).unwrap_or_else(|| resources.join("linxiq.mjs"));
        (node, program)
    };
    Paths { node, program, home, service, lab }
}

#[derive(Clone, Copy, PartialEq)]
enum Runtime {
    Starting,
    Running,
    SignedOut,
    Failed,
}

#[derive(Clone, Copy, PartialEq)]
enum ExitState {
    Available,
    Waiting,
    Finished,
    Failed,
}

struct Shared {
    runtime: Runtime,
    exit: ExitState,
    status: Option<Value>,
    /// The account's other computers, including this owner's successful connection history.
    peers: Option<Value>,
    /// A service install serving another Windows session than this tray's (served_elsewhere).
    elsewhere: bool,
}

impl Shared {
    fn exiting(&self) -> bool {
        matches!(self.exit, ExitState::Waiting | ExitState::Finished)
    }
}

#[cfg(not(windows))]
fn single_instance(p: &Paths) -> bool {
    let home = &p.home;
    // Held while the tray runs: a second tray for the same home finds it locked.
    let _ = fs::create_dir_all(home);
    let Ok(file) = fs::OpenOptions::new().create(true).write(true).truncate(false).open(home.join("tray.lock")) else { return true };
    if file.try_lock().is_err() { return false }
    std::mem::forget(file);
    true
}

#[cfg(windows)]
fn single_instance(p: &Paths) -> bool {
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::CreateMutexW;
    let name = if p.lab { "Local\\LinxiqLabTray\0" } else { "Local\\LinxiqTray\0" };
    let name: Vec<u16> = name.encode_utf16().collect();
    unsafe {
        CreateMutexW(std::ptr::null(), 1, name.as_ptr());
        GetLastError() != ERROR_ALREADY_EXISTS
    }
}

/// One request over the runtime's control pipe.
fn ask(home: &Path, method: &str, params: Value) -> Option<Value> {
    let info = runtime_announcement(home)?;
    let pipe = info["pipe"].as_str()?;
    #[cfg(windows)]
    let mut file = fs::OpenOptions::new().read(true).write(true).open(pipe).ok()?;
    #[cfg(unix)]
    let mut file = std::os::unix::net::UnixStream::connect(pipe).ok()?;
    #[cfg(unix)]
    if method == "quit" { file.set_read_timeout(Some(Duration::from_secs(2))).ok()?; }
    writeln!(file, "{}", json!({ "id": 1, "method": method, "params": params })).ok()?;
    let mut line = String::new();
    BufReader::new(&file).read_line(&mut line).ok()?;
    let reply: Value = serde_json::from_str(&line).ok()?;
    if reply.get("error").is_some() {
        return None;
    }
    Some(reply["result"].clone())
}

fn runtime_announcement(home: &Path) -> Option<Value> {
    serde_json::from_str(&fs::read_to_string(home.join("control.json")).ok()?).ok()
}

fn runtime_pid(value: &Value) -> Option<u32> {
    u32::try_from(value["pid"].as_u64()?).ok().filter(|pid| *pid > 0)
}

#[cfg(unix)]
fn process_exited(pid: u32) -> bool {
    Command::new("/bin/kill").args(["-0", &pid.to_string()])
        .stdout(Stdio::null()).stderr(Stdio::null())
        .status().is_ok_and(|status| status.code() == Some(1))
}

#[cfg(windows)]
fn process_exited(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() { return GetLastError() == ERROR_INVALID_PARAMETER; }
        let exited = WaitForSingleObject(handle, 0) == WAIT_OBJECT_0;
        CloseHandle(handle);
        exited
    }
}

fn quit_background(home: &Path) -> bool {
    let startup = Instant::now() + Duration::from_secs(3);
    let pid = loop {
        if let Some(pid) = ask(home, "quit", json!({})).as_ref().and_then(runtime_pid) {
            break pid;
        }
        if Instant::now() >= startup {
            return match runtime_announcement(home) {
                Some(info) => runtime_pid(&info).is_some_and(process_exited),
                None => !home.join("control.json").exists(),
            };
        }
        thread::sleep(Duration::from_millis(150));
    };
    let deadline = Instant::now() + Duration::from_secs(12);
    while !process_exited(pid) {
        if Instant::now() >= deadline { return false; }
        thread::sleep(Duration::from_millis(120));
    }
    true
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::net::UnixListener;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn quit_waits_for_the_acknowledged_runtime_to_exit() {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let home = std::env::temp_dir().join(format!("linxiq-quit-{}-{stamp}", std::process::id()));
        fs::create_dir(&home).unwrap();
        let pipe = home.join("control.sock");
        let listener = UnixListener::bind(&pipe).unwrap();
        fs::write(home.join("control.json"), json!({ "pipe": pipe }).to_string()).unwrap();
        let mut runtime = Command::new("/bin/sleep").arg("8").spawn().unwrap();
        let pid = runtime.id();
        let receiver = thread::spawn(move || {
            let (mut client, _) = listener.accept().unwrap();
            let mut line = String::new();
            BufReader::new(&client).read_line(&mut line).unwrap();
            assert_eq!(serde_json::from_str::<Value>(&line).unwrap()["method"], "quit");
            writeln!(client, "{}", json!({ "id": 1, "result": { "pid": pid } })).unwrap();
            thread::sleep(Duration::from_millis(240));
            runtime.kill().unwrap();
            runtime.wait().unwrap();
        });
        assert!(quit_background(&home));
        assert!(process_exited(pid));
        receiver.join().unwrap();
        fs::remove_dir_all(home).unwrap();
    }
}

/// macOS: the Screen Recording and Accessibility permissions as the system has them for linxiq (this tray is linxiq),
/// sent with the status reads so the runtime tells viewers and Agents (problems.js). Read every 10 s at most.
#[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
fn with_permissions(mut params: Value) -> Value {
    #[cfg(target_os = "macos")]
    {
        use std::sync::OnceLock;
        static LAST: OnceLock<Mutex<Option<(Instant, bool, bool)>>> = OnceLock::new();
        let mut last = LAST.get_or_init(|| Mutex::new(None)).lock().unwrap();
        let (screen, input) = match *last {
            Some((at, screen, input)) if at.elapsed() < Duration::from_secs(10) => (screen, input),
            _ => { let read = (privacy::screen(), privacy::input()); *last = Some((Instant::now(), read.0, read.1)); read }
        };
        params["permissions"] = json!({ "screen": screen, "input": input });
    }
    params
}

/// macOS: the app opened again once this one (its tray and app process) has gone, up to 30 s; elsewhere nothing.
fn relaunch_after_exit() {
    #[cfg(target_os = "macos")]
    {
        let Ok(exe) = std::env::current_exe() else { return };
        // <app>/Contents/MacOS/linxiq-tray → <app>
        let Some(app) = exe.parent().and_then(|dir| dir.parent()).and_then(|dir| dir.parent()) else { return };
        let app = app.display().to_string();
        let wait = "for i in $(seq 1 60); do pgrep -f \"$1/Contents/MacOS/linxiq-(app|tray)\" >/dev/null || break; sleep 0.5; done; open \"$1\"";
        let _ = Command::new("/bin/sh").args(["-c", wait, "relaunch", &app]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
    }
}

/// What the person here has to fix (the runtime's problems.js): (id, menu label).
fn problems(status: &Option<Value>) -> Vec<(String, String)> {
    let installing = status.as_ref().and_then(|s| s["driverInstall"]["state"].as_str().map(str::to_owned));
    status.as_ref().and_then(|s| s["problems"].as_array()).into_iter().flatten().filter_map(|problem| {
        let id = problem["id"].as_str()?;
        let label = match id {
            "screen-recording" => "需要处理：允许灵栖录制屏幕…".to_string(),
            "accessibility" => "需要处理：允许灵栖使用辅助功能…".to_string(),
            "restart-needed" => "需要处理：重启灵栖（已更新）".to_string(),
            "desktop-driver" => match installing.as_deref() {
                Some("running") => "正在安装桌面驱动…".to_string(),
                Some("failed") => "安装桌面驱动失败，点击重试".to_string(),
                _ => "需要处理：安装桌面驱动".to_string(),
            },
            _ => format!("需要处理：{}", problem["text"].as_str().unwrap_or(id)),
        };
        Some((id.to_string(), label))
    }).collect()
}

fn poll(p: Arc<Paths>, shared: Arc<Mutex<Shared>>, wake: EventLoopProxy<()>) {
    // The tray keeps the background alive: when its runtime and supervisor are both gone (killed with the
    // session, an update that did not finish, a crash), start it again. A second start is harmless: the
    // runtime refuses a home that is already running (exit 73) and its supervisor then stops.
    let mut misses = 0u32;
    let mut last_start: Option<Instant> = None;
    // A service install whose service is stopped (退出灵栖 before, or stopped by hand): opening linxiq starts it.
    if p.service && start_background_if_allowed(&p, &shared) { last_start = Some(Instant::now()) }
    loop {
        // Faster while a controller is connected, so the HUD follows the Agent closely; fastest while an operator is
        // acting (its cursor follows each step; the status is a cheap in-memory read).
        let (connected, acting, hud_end_version) = {
            let s = shared.lock().unwrap();
            let status = s.status.as_ref();
            // … or something drawn on the screen, which Esc takes down.
            let connected = status.is_some_and(|s| s["controllers"].as_array().is_some_and(|list| !list.is_empty()) || s["canvas"]["drawn"].as_u64().unwrap_or(0) > 0);
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0);
            let acting = status.is_some_and(|s| {
                s["desktop"]["heldBy"].is_string() || s["views"].as_array().is_some_and(|views| !views.is_empty()) ||
                    s["desktop"]["operators"].as_array().is_some_and(|ops| ops.iter().any(|op|
                        op["status"].as_str() != Some("idle") || now - op["at"].as_f64().unwrap_or(0.0) < 15_000.0))
            });
            (connected, acting, status.and_then(|s| s["hudEndVersion"].as_u64()))
        };
        let interval = if acting { 120 } else if connected { 700 } else { 2000 };
        let params = if let Some(version) = hud_end_version {
            // Wake the status read on an explicit end instead of waiting out the polling interval.
            json!({ "hudEndVersion": version, "waitMs": interval })
        } else {
            thread::sleep(Duration::from_millis(interval));
            json!({})
        };
        if shared.lock().unwrap().exit == ExitState::Finished {
            return;
        }
        let status = ask(&p.home, "status", with_permissions(params));
        if status.is_some() {
            misses = 0;
        } else {
            misses += 1;
            if misses >= 3 && last_start.is_none_or(|t| t.elapsed() > Duration::from_secs(30)) &&
                start_background_if_allowed(&p, &shared) {
                last_start = Some(Instant::now());
                misses = 0;
            }
        }
        let elsewhere = status.is_none() && served_elsewhere(&p);
        let mut state = shared.lock().unwrap();
        state.elsewhere = elsewhere;
        state.runtime = match status.as_ref() {
            // Signed in to no account, a guest still runs: its device code lets others help (remote assistance).
            Some(v) if v["configured"].as_bool() == Some(false) && v["guest"] != true => Runtime::SignedOut,
            Some(_) => Runtime::Running,
            None => Runtime::Failed,
        };
        state.status = status;
        drop(state);
        // Wake the UI through its event loop even if a Windows popup interrupted its timer.
        if wake.send_event(()).is_err() { return }
    }
}

fn poll_peers(p: Arc<Paths>, shared: Arc<Mutex<Shared>>, wake: EventLoopProxy<()>) {
    loop {
        let (exiting, running) = {
            let state = shared.lock().unwrap();
            (state.exit == ExitState::Finished, state.runtime == Runtime::Running)
        };
        if exiting { return; }
        // The runtime asks the Server at most every 15 s; asking it here is cheap.
        // Keep the directory off the HUD's status poll so a network round trip cannot delay it.
        // In the background: these reads keep no standby window and ask no computer to have its screen ready (viewer.js).
        let peers = if running { ask(&p.home, "peers", json!({ "background": true })) } else { None };
        shared.lock().unwrap().peers = peers;
        if wake.send_event(()).is_err() { return }
        thread::sleep(Duration::from_secs(2));
    }
}

/// Follow the runtime's input lock (the Agent's foreground input) with a long poll, apply it to the
/// HUD's hooks and confirm each change, so the runtime knows the person's input is held back. The
/// lock is dropped here when the runtime is gone, and after a minute in one piece (a hung step must
/// not keep the person's keyboard and mouse away).
fn follow_input_lock(p: Arc<Paths>, shared: Arc<Mutex<Shared>>) {
    const LONGEST: Duration = Duration::from_secs(60);
    let mut version: i64 = -1;
    let mut locked_since: Option<Instant> = None;
    loop {
        let (quit, running) = { let s = shared.lock().unwrap(); (s.exit == ExitState::Finished, s.runtime == Runtime::Running && !s.exiting()) };
        if quit { hud::set_input_lock(false); return; }
        let reply = if running { ask(&p.home, "inputLock", json!({ "version": version, "waitMs": 5000 })) } else { None };
        let Some(reply) = reply else {
            hud::set_input_lock(false);
            (version, locked_since) = (-1, None);
            thread::sleep(Duration::from_millis(1000));
            continue;
        };
        let locked = reply["locked"].as_bool() == Some(true);
        let now = reply["version"].as_i64().unwrap_or(0);
        locked_since = if locked { locked_since.or(Some(Instant::now())) } else { None };
        hud::set_input_lock(locked && locked_since.is_some_and(|since| since.elapsed() < LONGEST));
        if now != version {
            version = now;
            let _ = ask(&p.home, "inputLockAck", json!({ "version": now }));
        }
    }
}

/// #rrggbb as three numbers; grey for anything else.
fn rgb(hex: &str) -> [u8; 3] {
    let hex = hex.trim_start_matches('#');
    let part = |i: usize| hex.get(i..i + 2).and_then(|two| u8::from_str_radix(two, 16).ok()).unwrap_or(128);
    [part(0), part(2), part(4)]
}
/// The operators on this computer for the screen, from the runtime's status (coordinator.js snapshot).
fn operators(status: &Option<Value>) -> Vec<operators::Operator> {
    let Some(d) = status.as_ref().map(|s| &s["desktop"]) else { return Vec::new() };
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0);
    if status.as_ref().is_none_or(|s| s["paused"] == true) || d["terminated"] == true { return Vec::new(); }
    d["operators"].as_array().map(|list| list.iter().map(|op| {
        let status = op["status"].as_str().unwrap_or("idle");
        let step = op["step"].as_str().unwrap_or("");
        let target = &op["target"];
        operators::Operator {
            id: op["id"].as_str().unwrap_or("").to_string(),
            color: rgb(op["color"].as_str().unwrap_or("#64748b")),
            title: op["label"].as_str().unwrap_or("Agent").to_string(),
            status: match status { "running" => format!("正在：{step}"), "waiting" => format!("等待{}", op["waitingFor"].as_str().unwrap_or("")), _ if !step.is_empty() => format!("刚才：{step}"), _ => "准备中".to_string() },
            running: status == "running",
            window: if target["kind"].as_str() == Some("window") { target["window_id"].as_i64().map(|id| id as isize) } else { None },
            quiet: status == "idle" && now - op["at"].as_f64().unwrap_or(now) > 15_000.0,
            pointer: op["pointer"].as_object().and_then(|p| Some(operators::Pointer {
                x: p.get("x")?.as_f64()? as i32, y: p.get("y")?.as_f64()? as i32,
                click: p.get("kind").and_then(|k| k.as_str()) == Some("click"), seq: p.get("seq").and_then(|s| s.as_u64()).unwrap_or(0),
                window: p.get("window").and_then(|w| w.as_i64()).map(|w| w as isize),
                bounds: p.get("bounds").and_then(|r| {
                    let number = |key: &str| i32::try_from(r.get(key)?.as_i64()?).ok();
                    let frame = [number("x")?, number("y")?, number("w")?, number("h")?];
                    (frame[2] > 0 && frame[3] > 0).then_some(frame)
                }),
            })),
        }
    }).filter(|op| !op.id.is_empty()).collect()).unwrap_or_default()
}

/// Scope a click to the help that was visible, including an ordinary takeover with no help.
fn owner_params(method: &str, help: &Value) -> Value {
    let returning_help = method == "handback" && help["side"] == "target" && help["phase"] == "claimed";
    if (method == "interrupt" || returning_help) && help["id"].is_string() {
        json!({"id": help["id"], "revision": help["revision"]})
    } else if method == "interrupt" || method == "handback" {
        json!({"id": null})
    } else {
        json!({})
    }
}

fn desktop_views(status: &Value) -> impl Iterator<Item = &Value> {
    status["views"].as_array().into_iter().flatten()
        .filter(|view| view["source"] == "desktop")
}

fn desktop_watchers(status: &Value) -> impl Iterator<Item = &Value> {
    desktop_views(status).filter(|view| view["mode"] == "view")
}

/// Offer one takeover for the current help or for ordinary use of the desktop.
/// The operators (the runtime's scheduler) doing something here now or a moment ago, wherever: the desktop, the
/// terminal, files, a browser. A step's end leaves it on the screen for a while, so a quick command is still seen.
fn busy_operators(desktop: &Value) -> Vec<&Value> {
    const RECENT_MS: f64 = 15_000.0;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0);
    desktop["operators"].as_array().into_iter().flatten()
        .filter(|op| matches!(op["status"].as_str(), Some("running" | "waiting")) || now - op["at"].as_f64().unwrap_or(0.0) < RECENT_MS)
        .collect()
}

fn hud_model(runtime: Runtime, status: &Option<Value>) -> hud::Model {
    let mut model = hud_state_model(runtime, status);
    if let Some(s) = status.as_ref().filter(|_| runtime == Runtime::Running) {
        // The owner's 提示动效 (the device window's 通用 page); whether Esc has a drawing to take down.
        model.motion = s["hud"]["motion"] == true;
        model.drawn = s["canvas"]["drawn"].as_u64().unwrap_or(0) > 0;
        model.color = busy_operators(&s["desktop"]).first().and_then(|op| op["color"].as_str()).map_or(look::BRAND[0], rgb);
    }
    if matches!(model.mode, hud::Mode::Hidden | hud::Mode::Ended) { return model; }
    if let Some(s) = status {
        let desktop = &s["desktop"];
        let help = &desktop["assistance"];
        let controller = desktop["heldBy"].as_str().map(|name| {
            let view = desktop_views(s).find(|view| view["mode"] == "control");
            json!({"name":name,"deviceId":view.and_then(|view| view["deviceId"].as_str())})
        });
        model.context = json!({
            "device": s["name"], "master": help["master"].as_str().or(desktop["master"].as_str()).or(desktop["heldBy"].as_str()).or_else(|| desktop["by"][0].as_str()),
            "help": help, "local": desktop["ownerHolds"],
            "remoteHuman": desktop["heldBy"], "remoteController":controller,
            "watchers": desktop_watchers(s).collect::<Vec<_>>(),
        });
    }
    model
}

fn hud_state_model(runtime: Runtime, status: &Option<Value>) -> hud::Model {
    let hidden = hud::Model::default();
    let Some(s) = status else { return hidden };
    if runtime != Runtime::Running {
        return hidden;
    }
    let d = &s["desktop"];
    if d["terminated"] == true || s["paused"] == true {
        return hud::Model { mode: hud::Mode::Ended, ..hidden };
    }
    let button = |label: &str, action: &str, enabled: bool| hud::Button { label: label.into(), action: action.into(), enabled };
    // Someone the owner let in once (remote assistance): their name, and what they are.
    let assisted: Vec<String> = s["controllers"].as_array().into_iter().flatten().filter(|c| c["authorization"] == "assist").map(|c| {
        let name = c["name"].as_str().unwrap_or("对方");
        if c["assist"]["kind"] == "agent" { format!("{name}（AI）") } else if c["assist"]["guest"] == true { format!("{name}（未登录）") } else { name.to_string() }
    }).collect();
    let controls = || {
        let local = d["ownerHolds"] == true;
        let mut buttons = Vec::new();
        if !local || d["assistance"]["phase"] == "pending" {
            buttons.push(button("接管", "interrupt", true));
        }
        if local {
            buttons.push(button("交还给 AI", "handback", true));
        }
        buttons.push(button("结束远控", "terminate", true));
        if !assisted.is_empty() {
            buttons.push(button("结束协助", "assistEnd", true));
        }
        buttons
    };
    let attention = |badge, title: String, detail: String, buttons: Vec<hud::Button>| hud::Model { mode: hud::Mode::Attention, badge, title, detail, buttons, ..Default::default() };
    // Who controls: the controllers' names and the assistant of the latest step ("测试主机 的 小糯米").
    let names: Vec<&str> = d["by"].as_array().map(|list| list.iter().filter_map(|n| n.as_str()).collect()).unwrap_or_default();
    let agent = d["assistant"].as_str().unwrap_or("Agent");
    let who = if names.is_empty() { agent.to_string() } else { format!("{} 的 {agent}", names.join("、")) };
    if d["ownerHolds"].as_bool() == Some(true) {
        return attention("本机接管", "你正在操作这台电脑".into(), format!("{who} 已停下。操作完点“交还给 AI”让它继续"), controls());
    }
    if let Some(reason) = d["handoff"].as_str().filter(|_| d["assistance"]["phase"] != "claimed") {
        let detail = if reason.is_empty() { "需要你在这台电脑上完成一步".to_string() } else { reason.to_string() };
        return hud::Model { watch: d["heldBy"].is_string() || d["agentRunning"] == true,
            ..attention("等待协助", format!("{who} 请你帮忙"), detail, controls()) };
    }
    // Someone operates this computer remotely: watch mode (hud.rs), the person here takes over with Esc ×3.
    if let Some(by) = d["heldBy"].as_str() {
        return hud::Model { watch: true, ..attention("远控中", format!("{by} 正在远程操作这台电脑"), String::new(), controls()) };
    }
    // The operators here (the runtime's scheduler): each one's task and step; several at once are listed together.
    let operators: Vec<&Value> = d["operators"].as_array().map(|list| list.iter().collect()).unwrap_or_default();
    let doing = |op: &Value| {
        let step = op["step"].as_str().unwrap_or("");
        match op["status"].as_str() { Some("running") => format!("正在：{step}"), Some("waiting") => format!("等待{}", op["waitingFor"].as_str().unwrap_or("")), _ => format!("刚才：{step}") }
    };
    let line = |op: &Value| format!("{} {}", op["label"].as_str().unwrap_or("Agent"), doing(op));
    // An Agent operating here: on the desktop (agentActive), or with the terminal, files or a browser (only the
    // scheduler knows those: they never touch the screen). Each shows the same way, with what it does.
    let busy = busy_operators(d);
    if (d["agentActive"] == true && (!d["operators"].is_array() || !operators.is_empty())) || !busy.is_empty() {
        let shown = if busy.is_empty() { operators.clone() } else { busy };
        let running = d["agentRunning"].as_bool() == Some(true) || shown.iter().any(|op| op["status"] == "running");
        if shown.len() > 1 {
            return hud::Model { mode: hud::Mode::Agent, badge: "远控中", title: format!("{} 个 Agent 正在操作这台电脑", shown.len()), detail: shown.iter().map(|op| line(op)).collect::<Vec<_>>().join("；"), buttons: controls(), running, watch: true, ..Default::default() };
        }
        let title = shown.first().and_then(|op| op["label"].as_str()).map(|label| format!("{label} 正在操作这台电脑")).unwrap_or_else(|| format!("{who} 正在操作这台电脑"));
        let detail = if d["agentActive"] == true && d["step"].is_string() { steps(d, "") }
            else { shown.first().map(|op| doing(op)).unwrap_or_default() };
        return hud::Model { mode: hud::Mode::Agent, badge: "远控中", title, detail, buttons: controls(), running, watch: true, ..Default::default() };
    }
    // Connected for remote assistance, nobody operating yet: who, and the way to end it.
    if !assisted.is_empty() {
        return hud::Model {
            mode: hud::Mode::Agent,
            badge: "协助中",
            title: format!("{} 正在协助这台电脑", assisted.join("、")),
            buttons: vec![button("结束协助", "assistEnd", true)],
            ..Default::default()
        };
    }
    if desktop_watchers(s).next().is_some() {
        return hud::Model {
            mode: hud::Mode::Agent,
            badge: "仅查看",
            title: "有人正在查看桌面".into(),
            buttons: vec![button("结束远控", "terminate", true)],
            ..Default::default()
        };
    }
    // Only browsers in use: no glow around the screen (the desktop is not operated); the tab's own HUD and the
    // overlay's card show it.
    hidden
}

#[cfg(test)]
#[test]
fn ended_desktop_has_no_hud_even_with_stale_tasks_and_views() {
    let status = Some(json!({
        "desktop": {
            "terminated": true,
            "agentActive": true,
            "agentRunning": true,
            "heldBy": "Earlier viewer",
            "assistance": { "phase": "pending" },
        },
    }));
    let model = hud_model(Runtime::Running, &status);
    assert!(model.mode == hud::Mode::Ended);
    assert!(model.buttons.is_empty());
    assert!(!model.watch);
    assert!(model.context.is_null());
}

#[cfg(test)]
#[test]
fn the_terminal_files_and_browsers_show_like_the_desktop() {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
    // A command running (nothing on the screen): the HUD says who and what, the tray turns orange.
    let status = Some(json!({ "online": true, "name": "TOWER-PC", "controllers": [{"deviceId":"m", "name":"MacBook"}],
        "desktop": { "agentActive": false, "operators": [{ "label": "Claude Code", "status": "running", "step": "运行命令 · dir", "target": {"kind": "computer"}, "at": now }] } }));
    let model = hud_model(Runtime::Running, &status);
    assert!(model.mode == hud::Mode::Agent);
    assert_eq!(model.title, "Claude Code 正在操作这台电脑");
    assert_eq!(model.detail, "正在：运行命令 · dir");
    let shown = view(Runtime::Running, &status);
    assert_eq!(shown.mark, Mark::Busy);
    assert_eq!(shown.activity, "正在被 Claude Code 操作");
    // A browser step a moment ago still shows; one long gone does not.
    let browser = Some(json!({ "online": true, "name": "TOWER-PC", "desktop": { "operators": [{ "label": "Codex", "status": "idle", "step": "打开 · example.com", "target": {"kind": "browser"}, "at": now - 5_000 }] } }));
    assert_eq!(hud_model(Runtime::Running, &browser).detail, "刚才：打开 · example.com");
    let gone = Some(json!({ "online": true, "name": "TOWER-PC", "desktop": { "operators": [{ "label": "Codex", "status": "idle", "step": "读取文件 · a.txt", "at": now - 40_000 }] } }));
    assert!(hud_model(Runtime::Running, &gone).mode != hud::Mode::Agent || !hud_model(Runtime::Running, &gone).title.contains("正在操作"));
}

#[cfg(test)]
#[test]
fn an_assistance_shows_who_assists_and_how_to_end_it() {
    let status = Some(json!({
        "views": [{"deviceId":"g", "name":"MacBook", "source":"desktop", "mode":"view"}],
        "controllers": [{"deviceId":"g", "name":"MacBook", "authorization":"assist", "assist": {"kind":"person", "guest": true}},
            {"deviceId":"a", "name":"TOWER-PC-claude-code", "authorization":"assist", "assist": {"kind":"agent", "guest": false}}],
    }));
    let model = hud_model(Runtime::Running, &status);
    assert_eq!(model.badge, "协助中");
    assert_eq!(model.title, "MacBook（未登录）、TOWER-PC-claude-code（AI） 正在协助这台电脑");
    assert_eq!(model.buttons.len(), 1);
    assert_eq!(model.buttons[0].action, "assistEnd");
    // Operating the screen, the usual controls come with 结束协助.
    let held = Some(json!({ "desktop": { "heldBy": "MacBook" }, "controllers": [{"deviceId":"g", "name":"MacBook", "authorization":"assist", "assist": {"kind":"person"}}] }));
    let model = hud_model(Runtime::Running, &held);
    assert!(model.buttons.iter().any(|button| button.action == "assistEnd"));
    // A guest (signed in to no account) is running, its device code in the title.
    let guest = Some(json!({ "configured": false, "guest": true, "online": true, "assist": { "codeText": "482 913 576" } }));
    assert_eq!(view(Runtime::Running, &guest).title, "灵栖 linxiq · 未登录 · 设备码 482 913 576");
}

#[cfg(test)]
#[test]
fn only_viewing_shows_a_passive_hud_without_takeover() {
    let status = Some(json!({
        "views": [
            {"deviceId":"mac", "name":"MacBook", "source":"desktop", "mode":"view"},
            {"deviceId":"other", "name":"其他设备", "source":"browser:abc", "mode":"view"}
        ],
    }));
    let model = hud_model(Runtime::Running, &status);
    assert_eq!(model.badge, "仅查看");
    assert!(!model.watch);
    assert_eq!(model.buttons.len(), 1);
    assert_eq!(model.buttons[0].action, "terminate");
    assert_eq!(model.context["watchers"].as_array().unwrap().len(), 1);
}

#[cfg(test)]
#[test]
fn human_control_and_viewing_share_the_same_hud_device() {
    let mut status = json!({
        "desktop":{"heldBy":"TOWER-PC"},
        "views":[
            {"deviceId":"home","name":"TOWER-PC","source":"desktop","mode":"control"},
            {"deviceId":"home","name":"TOWER-PC","source":"desktop","mode":"view"}
        ]
    });
    let remote = hud_model(Runtime::Running, &Some(status.clone()));
    assert_eq!(remote.context["remoteController"], json!({"deviceId":"home","name":"TOWER-PC"}));
    assert_eq!(remote.context["watchers"][0]["deviceId"], "home");
    status["desktop"] = json!({"ownerHolds":true});
    status["views"][0]["mode"] = json!("view");
    let local = hud_model(Runtime::Running, &Some(status));
    assert_eq!(local.context["local"], true);
    assert!(local.context["remoteController"].is_null());
    assert_eq!(local.context["watchers"].as_array().unwrap().len(), 2);
}

/// The HUD's step bar: the two steps before and the current one, oldest first ("打开记事本 → ✗ 点击 → 正在：输入").
/// Earlier steps are shortened so the current one stays visible.
fn steps(d: &Value, lead: &str) -> String {
    let short = |label: &str| { let chars: Vec<char> = label.chars().collect(); if chars.len() > 12 { chars[..11].iter().collect::<String>() + "…" } else { label.to_string() } };
    let running = d["agentRunning"].as_bool() == Some(true);
    let mut recent: Vec<(String, bool)> = d["recent"].as_array().map(|list| list.iter().filter_map(|step| step["label"].as_str().map(|label| (label.to_string(), step["ok"].as_bool() != Some(false)))).collect()).unwrap_or_default();
    // Not running: the current step is the last finished one.
    let current = if running { d["step"].as_str().map(|step| (step.to_string(), true)) } else { recent.pop() };
    let start = recent.len().saturating_sub(2);
    let mut parts: Vec<String> = recent[start..].iter().map(|(label, ok)| if *ok { short(label) } else { format!("✗ {}", short(label)) }).collect();
    if let Some((label, ok)) = current {
        parts.push(if running { format!("正在：{label}") } else if ok { format!("刚才：{label}") } else { format!("✗ {label}") });
    }
    if parts.is_empty() { String::new() } else { format!("{lead}{}  ", parts.join(" → ")) }
}

#[derive(Clone, PartialEq, Eq)]
struct RecentDevice {
    id: String,
    label: String,
    control: bool,
    focus_only: bool,
}

impl RecentDevice {
    fn from_peers(runtime: Runtime, peers: Option<&Value>) -> Option<Self> {
        if runtime != Runtime::Running { return None }
        let peer = peers?.as_array()?.iter()
            .filter(|peer| peer["online"] == true && peer["recent"]["at"].as_u64().is_some())
            .max_by_key(|peer| peer["recent"]["at"].as_u64().unwrap_or_default())?;
        let id = peer["deviceId"].as_str()?.to_owned();
        let name = peer["name"].as_str()?;
        let focus_only = peer["open"] == true;
        let control = peer["recent"]["control"] == true &&
            (peer["organizationShare"].is_null() || peer["organizationShare"]["permissions"]["mode"] == "control");
        let verb = if focus_only { "返回会话" } else if control { "连接" } else { "查看" };
        Some(Self { id, label: format!("{verb} {name}"), control, focus_only })
    }
}

#[cfg(windows)]
fn menu_is_tracking() -> bool {
    use windows_sys::Win32::System::Threading::GetCurrentThreadId;
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetGUIThreadInfo, GUITHREADINFO, GUI_INMENUMODE, GUI_POPUPMENUMODE};

    // The tray menu and its submenus use the native modal loop on this thread.
    let mut info: GUITHREADINFO = unsafe { std::mem::zeroed() };
    info.cbSize = std::mem::size_of::<GUITHREADINFO>() as u32;
    let queried = unsafe { GetGUIThreadInfo(GetCurrentThreadId(), &mut info) } != 0;
    queried && info.flags & (GUI_INMENUMODE | GUI_POPUPMENUMODE) != 0
}

#[cfg(not(windows))]
fn menu_is_tracking() -> bool { false }

/// The tray's picture for a state (mark.rs).
fn icon(mark: Mark) -> Icon {
    let size = mark::size();
    Icon::from_rgba(mark::rgba(mark, size, mark.template()), size, size).expect("icon")
}

struct View {
    title: String,
    activity: String,
    tooltip: String,
    mark: Mark,
    paused: Option<bool>,
}

fn view(runtime: Runtime, status: &Option<Value>) -> View {
    let base = |title: &str, mark: Mark| View {
        title: format!("灵栖 linxiq · {title}"),
        activity: String::from("无人操作"),
        tooltip: format!("灵栖 linxiq · {title}"),
        mark,
        paused: None,
    };
    match (runtime, status) {
        (Runtime::SignedOut, _) => base("未登录（在菜单里登录）", Mark::Alert),
        (Runtime::Failed, _) => base("后台尚未运行", Mark::Alert),
        (Runtime::Starting, _) | (Runtime::Running, None) => base("正在启动", Mark::Idle),
        (Runtime::Running, Some(s)) => {
            let name = s["name"].as_str().unwrap_or("");
            let paused = s["paused"].as_bool() == Some(true);
            let mut v = if s["guest"] == true {
                let code = s["assist"]["codeText"].as_str().map(|code| format!(" · 设备码 {code}")).unwrap_or_default();
                if s["online"].as_bool() == Some(true) { base(&format!("未登录{code}"), Mark::Online) } else { base("未登录，正在连接", Mark::Idle) }
            } else if s["accountRequired"].as_bool() == Some(true) {
                base("需要重新登录", Mark::Alert)
            } else if paused {
                base(&format!("已暂停设备接入（{name}）"), Mark::Idle)
            } else if s["online"].as_bool() == Some(true) {
                base(&format!("在线（{name}）"), Mark::Online)
            } else {
                base(&format!("离线，正在重连（{name}）"), Mark::Idle)
            };
            let mut active: Vec<&str> = s["controllers"].as_array().map(|list| {
                list.iter().filter(|c| c["active"].as_bool() == Some(true)).filter_map(|c| c["name"].as_str()).collect()
            }).unwrap_or_default();
            // An Agent at work here counts too: on the desktop, or with the terminal, files or a browser; also one that
            // connects for single calls.
            for op in busy_operators(&s["desktop"]) {
                if let Some(label) = op["label"].as_str() { if !active.contains(&label) { active.push(label); } }
            }
            if s["desktop"]["agentActive"].as_bool() == Some(true) {
                for name in s["desktop"]["by"].as_array().into_iter().flatten().filter_map(|n| n.as_str()) {
                    if !active.contains(&name) { active.push(name); }
                }
                if active.is_empty() { active.push("Agent"); }
            }
            let connected = s["controllers"].as_array().map(|list| list.len()).unwrap_or(0);
            if !active.is_empty() && !paused {
                v.activity = format!("正在被 {} 操作", active.join("、"));
                v.tooltip = format!("灵栖 linxiq · {}", v.activity);
                v.mark = Mark::Busy;
            } else if connected > 0 {
                v.activity = format!("{connected} 个主控已连接，当前无操作");
            }
            let blocked: Vec<&str> = s["blocked"].as_array().map(|list| list.iter().filter_map(|b| b["name"].as_str()).collect()).unwrap_or_default();
            if !blocked.is_empty() && !paused {
                v.activity = format!("已断开 {}", blocked.join("、"));
            }
            let watching: Vec<String> = s["views"].as_array().map(|list| list.iter().map(|w| {
                let name = w["name"].as_str().unwrap_or("主控");
                if w["source"].as_str() == Some("desktop") { name.to_string() } else { format!("{name}（浏览器）") }
            }).collect()).unwrap_or_default();
            if !watching.is_empty() && !paused {
                let mut names = watching.clone();
                names.dedup();
                v.activity = format!("{} · {} 正在看画面", v.activity, names.join("、"));
                v.tooltip = format!("灵栖 linxiq · {}", v.activity);
                if v.mark == Mark::Online { v.mark = Mark::Watched }
            }
            if let Some(human) = s["screen"]["human"].as_str() {
                v.activity = format!("{} · 屏幕由 {human} 接管中", v.activity);
            }
            let assisting: Vec<&str> = s["controllers"].as_array().into_iter().flatten()
                .filter(|c| c["authorization"] == "assist").filter_map(|c| c["name"].as_str()).collect();
            if !assisting.is_empty() && !paused {
                v.activity = format!("{} 正在远程协助 · {}", assisting.join("、"), v.activity);
                v.tooltip = format!("灵栖 linxiq · {}", v.activity);
                if v.mark == Mark::Online { v.mark = Mark::Watched }
            }
            // Something to fix before this computer can be viewed or operated: marked until it is (the menu offers the fix).
            let needs = problems(status);
            if !needs.is_empty() && matches!(v.mark, Mark::Online | Mark::Idle | Mark::Watched) {
                v.mark = Mark::Alert;
                v.tooltip = format!("{} · 需要处理", v.tooltip);
            }
            v.paused = Some(paused);
            v
        }
    }
}

/// A submenu's items as they are now: each what it says and what it asks of the canvas. Made anew only where they changed.
fn refill(menu: &Submenu, listed: &mut Vec<(String, Value)>, items: &mut Vec<MenuItem>, now: Vec<(String, Value)>) {
    if now == *listed { return }
    while menu.remove_at(0).is_some() {}
    *items = now.iter().map(|(name, _)| MenuItem::new(name, true, None)).collect();
    for item in items.iter() { let _ = menu.append(item); }
    *listed = now;
}

/// The menu's way to the AI companies, where linxiq here shows them: opening the first one, or those there are.
fn company_entry(status: &Option<Value>) -> Option<&'static str> {
    let count = status.as_ref()?.get("companies")?;
    Some(if count.as_u64() == Some(0) { "开一家 AI 公司…" } else { "AI 公司…" })
}

fn runtime_command(p: &Paths) -> Command {
    let mut command = Command::new(&p.node);
    command.arg(&p.program).env("LINXIQ_HOME", &p.home);
    if p.lab {
        let install = p.program.parent().expect("installation folder");
        let server = fs::read_to_string(install.join("lab-server.txt")).unwrap_or_default();
        command.env("LINXIQ_MODE", "lab")
            .env("LINXIQ_SERVER", server.trim())
            .env("LINXIQ_VIEW_BIN", install.join("linxiq-view.exe"))
            .env("DSH_SCREEN_BIN", p.home.join("device-drivers/screen/dsh-screen.exe"))
            .env_remove("DSH_CUA_SDK")
            .env_remove("DSH_CUA_UIA");
    }
    command
}

fn start_background(p: &Paths) {
    let mut command = runtime_command(p);
    command.arg(if p.lab { "start" } else { "daemon" });
    // The window programs and screen streamer use the same installation as the runtime.
    #[cfg(not(windows))]
    if let Some(install) = std::env::current_exe().ok().and_then(|exe| exe.parent().map(Path::to_path_buf)) {
        let portable = install.join("../Resources/node/bin/node").is_file();
        let pick = |name: &str| {
            let mut files = [p.home.join("app").join(name), install.join(name)];
            if portable { files.swap(0, 1); }
            files.into_iter().find(|f| f.is_file())
        };
        let helper = install.join("../Helpers/linxiq-view.app/Contents/MacOS/linxiq-view");
        let bundled = helper.is_file().then_some(helper);
        let view = if portable { bundled.or_else(|| pick("linxiq-view")) } else { pick("linxiq-view").or(bundled) };
        if let (Some(view), None) = (view, std::env::var_os("LINXIQ_VIEW_BIN")) { command.env("LINXIQ_VIEW_BIN", view); }
        if let (Some(screen), None) = (pick("dsh-screen"), std::env::var_os("DSH_SCREEN_BIN")) { command.env("DSH_SCREEN_BIN", screen); }
        let pages = install.join("../Helpers/linxiq-pages.app/Contents/MacOS/linxiq-pages");
        if let (Some(pages), None) = (pages.is_file().then_some(pages).or_else(|| pick("linxiq-pages")), std::env::var_os("LINXIQ_PAGES_BIN")) { command.env("LINXIQ_PAGES_BIN", pages); }
        if let (Some(pet), None) = (pick("linxiq-pet"), std::env::var_os("LINXIQ_PET_BIN")) { command.env("LINXIQ_PET_BIN", pet); }
    }
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    if p.lab {
        let _ = fs::create_dir_all(p.home.join("logs"));
        if let Ok(log) = fs::OpenOptions::new().create(true).append(true).open(p.home.join("logs/runtime.log")) {
            if let Ok(err) = log.try_clone() { command.stdout(log).stderr(err); }
        }
        command.stdin(Stdio::null());
    }
    #[cfg(not(windows))]
    {
        let _ = fs::create_dir_all(p.home.join("logs"));
        if let Ok(log) = fs::OpenOptions::new().create(true).append(true).open(p.home.join("logs").join("runtime.log")) {
            if let Ok(err) = log.try_clone() { command.stdout(log).stderr(err); }
        }
        command.stdin(Stdio::null());
    }
    let _ = command.spawn();
}

/// A service install whose service serves another Windows session than this tray's (service/src/seats.rs writes
/// home\serving.json): the screen or a Remote Desktop session changing hands. The service starts a tray of its
/// own beside the session host it serves; this one neither starts nor stops the service (before, 退出灵栖 in a Remote
/// Desktop session stopped linxiq for every session, and opening it again did not bring the background there).
#[cfg(windows)]
fn served_elsewhere(p: &Paths) -> bool {
    use windows_sys::Win32::System::RemoteDesktop::ProcessIdToSessionId;
    use windows_sys::Win32::System::Threading::GetCurrentProcessId;
    if !p.service { return false }
    let serving = fs::read_to_string(p.home.join("serving.json")).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok());
    // Nobody served (the screen changes hands, nobody signed in): nothing to defer to.
    let Some(session) = serving.as_ref().and_then(|v| v["session"].as_u64()) else { return false };
    let mut mine = 0u32;
    let known = unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut mine) } != 0;
    known && session != u64::from(mine)
}
#[cfg(not(windows))]
fn served_elsewhere(_: &Paths) -> bool { false }

/// Start the runtime: the tray's own, or in a service install the service, when it is stopped (the service restarts
/// a runtime of its own that ends). False while the tray is quitting or nothing was started.
fn start_background_if_allowed(p: &Paths, shared: &Mutex<Shared>) -> bool {
    let state = shared.lock().unwrap();
    if state.exiting() { return false; }
    if p.service {
        #[cfg(windows)]
        return service_control::start_if_stopped();
        #[cfg(not(windows))]
        return false;
    }
    start_background(p);
    true
}

/// Whether Explorer's taskbar is up to take the tray's icon.
#[cfg(windows)]
fn taskbar_ready() -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::FindWindowW;
    let class: Vec<u16> = "Shell_TrayWnd\0".encode_utf16().collect();
    unsafe { !FindWindowW(class.as_ptr(), std::ptr::null()).is_null() }
}
#[cfg(not(windows))]
fn taskbar_ready() -> bool { true }

/// tray-icon keeps the hidden window of an icon the taskbar refused, and that window adds its icon when the taskbar
/// starts (TaskbarCreated): each refused try left one more, a row of icons. Called while this thread has no icon, so
/// every such window of the thread is one of those.
#[cfg(windows)]
fn close_refused_icons() {
    use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM};
    use windows_sys::Win32::System::Threading::GetCurrentThreadId;
    use windows_sys::Win32::UI::WindowsAndMessaging::{DestroyWindow, EnumThreadWindows, GetClassNameW};
    unsafe extern "system" fn each(hwnd: HWND, _: LPARAM) -> BOOL {
        let mut class = [0u16; 32];
        let length = GetClassNameW(hwnd, class.as_mut_ptr(), class.len() as i32).max(0) as usize;
        if String::from_utf16_lossy(&class[..length]) == "tray_icon_app" { DestroyWindow(hwnd); }
        1
    }
    unsafe { EnumThreadWindows(GetCurrentThreadId(), Some(each), 0); }
}

fn open_device_window(p: &Paths, shared: &Mutex<Shared>, tab: &str) {
    if shared.lock().unwrap().exiting() { return; }
    if ask(&p.home, "desktopWindow", json!({ "tab": tab })).is_some() { return }
    if ask(&p.home, "status", json!({})).is_some() { return }
    if !start_background_if_allowed(p, shared) { return; }
    for _ in 0..30 {
        thread::sleep(Duration::from_millis(150));
        if shared.lock().unwrap().exiting() || ask(&p.home, "desktopWindow", json!({ "tab": tab })).is_some() { return }
    }
}

fn main() {
    if std::env::args().any(|arg| arg == "--background") {
        // A service install's runtime is the service's: start the service if it is stopped.
        let p = paths();
        if !p.service { start_background(&p); }
        #[cfg(windows)]
        if p.service { service_control::start_if_stopped(); }
        return;
    }
    #[cfg(all(debug_assertions, target_os = "macos"))]
    if let Some(at) = std::env::args().position(|arg| arg == "--hud-preview") {
        let given: Vec<String> = std::env::args().skip(at + 1).collect();
        return hud::preview(Path::new(given.first().map_or(".", String::as_str)), given.get(1).and_then(|s| s.parse().ok()).unwrap_or(1.0));
    }
    // … on Windows on the screen itself, for so many seconds, in captures too.
    #[cfg(all(debug_assertions, windows))]
    if let Some(at) = std::env::args().position(|arg| arg == "--hud-preview") {
        let seconds = std::env::args().nth(at + 1).and_then(|s| s.parse().ok()).unwrap_or(5.0);
        hud::start(std::env::temp_dir(), |_, _, _| None);
        hud::set_in_captures(true);
        let button = |label: &str, action: &str| hud::Button { label: label.into(), action: action.into(), enabled: true };
        let agent = |id: &str, title: &str, color, x, y, bounds| operators::Operator { id: id.into(), color, title: title.into(), running: true, pointer: Some(operators::Pointer { x, y, click: true, seq: 1, window: None, bounds }), ..Default::default() };
        hud::ops::set(vec![agent("a", "Codex", [61, 107, 255], 820, 460, Some([770, 444, 100, 32])), agent("b", "Claude Code · 整理素材", [139, 92, 246], 1160, 620, None)]);
        hud::set(hud::Model { mode: hud::Mode::Agent, title: "2 个 Agent 正在操作这台电脑".into(), detail: "Codex 正在：点击 导出；Claude Code 正在：输入".into(), buttons: vec![button("接管", "interrupt"), button("结束远控", "terminate")], running: true, motion: true, color: [61, 107, 255], ..Default::default() });
        thread::sleep(Duration::from_secs_f64(seconds));
        hud::set(hud::Model::default());
        hud::ops::set(Vec::new());
        return thread::sleep(Duration::from_secs_f64(seconds / 2.0));
    }
    let paths = paths();
    if !single_instance(&paths) {
        return;
    }
    let p = Arc::new(paths);
    let _ = fs::create_dir_all(&p.home);
    // A panic aborts (panic = "abort"); record it first.
    {
        let log = p.home.join("logs").join("tray-panic.log");
        std::panic::set_hook(Box::new(move |info| {
            let _ = fs::create_dir_all(log.parent().unwrap());
            if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(&log) {
                let _ = writeln!(file, "{:?} {info}", std::time::SystemTime::now());
            }
        }));
    }
    let event_loop = EventLoopBuilder::<()>::with_user_event().build();
    let shared = Arc::new(Mutex::new(Shared { runtime: Runtime::Starting, exit: ExitState::Available, status: None, peers: None, elsewhere: false }));
    {
        let (p, shared) = (p.clone(), shared.clone());
        let wake = event_loop.create_proxy();
        thread::spawn(move || poll(p, shared, wake));
    }
    {
        let (p, shared, wake) = (p.clone(), shared.clone(), event_loop.create_proxy());
        thread::spawn(move || poll_peers(p, shared, wake));
    }

    if !p.lab {
        let (p, shared) = (p.clone(), shared.clone());
        thread::spawn(move || follow_input_lock(p, shared));
    }

    let brand = if p.lab { "灵栖联调版" } else { "灵栖 linxiq" };
    let mut title_shown = format!("{brand} · 正在启动");
    let mut activity_shown = String::from("无人操作");
    let title = MenuItem::new(&title_shown, false, None);
    let activity = MenuItem::new(&activity_shown, false, None);
    let take_item = MenuItem::new("接管", true, None);
    let return_item = MenuItem::new("交还给 AI", true, None);
    let pause_item = CheckMenuItem::new("暂停接入", false, false, None);
    let devices_item = MenuItem::new("打开设备窗口", true, None);
    // The AI companies' window (company/window.js); with none yet it begins with opening one.
    let company_item = MenuItem::new("AI 公司…", true, None);
    let recent_item = MenuItem::new("", true, None);
    let settings_item = MenuItem::new("设置…", true, None);
    let permissions_item = MenuItem::new("权限（网页）…", true, None);
    let diagnostics_item = MenuItem::new("打开日志文件夹", true, None);
    let account_item = MenuItem::new("登录灵栖…", true, None);
    let connections_item = MenuItem::new("管理本机连接…", true, None);
    let assist_item = MenuItem::new("远程协助…", true, None);
    let agents_item = MenuItem::new("接入 Agent…", true, None);
    #[cfg(windows)]
    let plugins_item = MenuItem::new("插件中心…", true, None);
    let end_assist_item = MenuItem::new("结束协助", true, None);
    // What needs the person here (problems.js): one item each, their fix on click.
    let screen_fix_item = MenuItem::new("需要处理：允许灵栖录制屏幕…", true, None);
    let input_fix_item = MenuItem::new("需要处理：允许灵栖使用辅助功能…", true, None);
    let driver_item = MenuItem::new("需要处理：安装桌面驱动", true, None);
    // What Agents drew on the screen (canvas.js): all of it down, what went lately up again, the tools the person pinned.
    let notes_item = MenuItem::new("全部收起", true, None);
    // The person's own board on the display the pointer is on, their pen on it (canvas/inking.js).
    let draw_item = MenuItem::new("在屏幕上画", true, None);
    let gone_menu = Submenu::new("最近收掉的", true);
    let tools_menu = Submenu::new("钉住的小工具", true);
    let (mut gone, mut gone_items): (Vec<(String, Value)>, Vec<MenuItem>) = Default::default();
    let (mut tools, mut tool_items): (Vec<(String, Value)>, Vec<MenuItem>) = Default::default();
    let restart_item = MenuItem::new("需要处理：重启灵栖（已更新）", true, None);
    let mut recent: Option<RecentDevice> = None;
    #[cfg(target_os = "macos")]
    if !privacy::screen() { privacy::request_screen(); }
    let settings_file = p.home.join("tray.json");
    let in_captures_on = fs::read_to_string(settings_file).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()).and_then(|v| v["hudInCaptures"].as_bool()).unwrap_or(false);
    hud::set_in_captures(in_captures_on);
    let quit_name = if p.lab { "退出联调版" } else { "退出灵栖" };
    let quit = MenuItem::new(quit_name, true, None);
    let menu = Menu::new();
    let _ = menu.append_items(&[&title, &devices_item]);
    #[cfg(windows)]
    let _ = menu.append(&plugins_item);
    let _ = menu.append_items(&[&pause_item, &settings_item, &quit]);
    let mut menu_structure = None;
    let mut menu_help = Value::Null;
    // macOS: a menu-bar app without a Dock icon; the tray icon exists only once the loop runs.
    #[cfg(target_os = "macos")]
    let mut event_loop = event_loop;
    #[cfg(target_os = "macos")]
    {
        use tao::platform::macos::{ActivationPolicy, EventLoopExtMacOS};
        use objc2_foundation::{NSProcessInfo, NSString};
        event_loop.set_activation_policy(ActivationPolicy::Accessory);
        // A status item has no ordinary window, but the tray is still serving the user.
        unsafe { NSProcessInfo::processInfo().disableAutomaticTermination(&NSString::from_str("Linxiq menu bar")); }
    }
    let mut tray: Option<tray_icon::TrayIcon> = None;
    // Started with the person's sign-in (the service starts it with the session host), the tray can come before
    // Explorer's taskbar: on Windows the icon waits for the taskbar, then is tried each second, for three minutes.
    let tray_since = Instant::now();
    let mut first = true;
    let mut last_mode = 0u8;
    let mut shown = (String::new(), Mark::Idle);
    // Started by the installer: open the sign-in once if this computer is not signed in yet.
    let mut offer_sign_in = std::env::args().any(|arg| arg == "--sign-in");
    let menu_events = MenuEvent::receiver();
    #[cfg(not(windows))]
    let mut notified_help: Option<String> = None;
    let wake = event_loop.create_proxy();
    #[cfg(windows)]
    let tray_events = TrayIconEvent::receiver();
    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::WaitUntil(Instant::now() + Duration::from_millis(250));
        if shared.lock().unwrap().exit == ExitState::Finished { *control_flow = ControlFlow::Exit; return; }
        if tray.is_none() {
            if !matches!(event, tao::event::Event::NewEvents(tao::event::StartCause::Init)) && cfg!(target_os = "macos") { return }
            let waiting = cfg!(windows) && tray_since.elapsed() < Duration::from_secs(180);
            if waiting && !taskbar_ready() {
                *control_flow = ControlFlow::WaitUntil(Instant::now() + Duration::from_secs(1));
                return
            }
            match TrayIconBuilder::new().with_menu(Box::new(menu.clone()))
                .with_menu_on_left_click(!cfg!(windows)).with_tooltip(brand)
                .with_icon(icon(Mark::Idle)).with_icon_as_template(Mark::Idle.template()).build() {
                Ok(built) => tray = Some(built),
                Err(error) => {
                    eprintln!("Linxiq tray: {error}");
                    #[cfg(windows)]
                    close_refused_icons();
                    if waiting {
                        *control_flow = ControlFlow::WaitUntil(Instant::now() + Duration::from_secs(1));
                        return
                    }
                    *control_flow = ControlFlow::Exit;
                    return
                }
            }
            // Only now: tao has set the process DPI mode, which must happen before any window exists.
            hud::start(p.home.clone(), ask);
            #[cfg(windows)]
            hud::debug(&format!("tray icon built, main thread {}", unsafe { windows_sys::Win32::System::Threading::GetCurrentThreadId() }));
        }
        let Some(tray) = tray.as_ref() else { return };

        #[cfg(windows)]
        while let Ok(event) = tray_events.try_recv() {
            if matches!(event, TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. }) {
                let p = p.clone();
                let shared = shared.clone();
                thread::spawn(move || open_device_window(&p, &shared, "devices"));
            }
        }

        while let Ok(event) = menu_events.try_recv() {
            if shared.lock().unwrap().exiting() { continue; }
            let id = event.id;
            #[cfg(windows)]
            if id == *plugins_item.id() {
                let (p, shared) = (p.clone(), shared.clone());
                thread::spawn(move || open_device_window(&p, &shared, "plugins"));
                continue;
            }
            let home = p.home.clone();
            // 重启灵栖 (an update not restarted yet): quit as 退出灵栖 does, the app opened again once this one is gone.
            if id == *restart_item.id() { relaunch_after_exit() }
            if id == *quit.id() || id == *restart_item.id() {
                shared.lock().unwrap().exit = ExitState::Waiting;
                let shared = shared.clone();
                let wake = wake.clone();
                // In a session the service does not serve, quitting closes this tray only.
                let service = p.service && !served_elsewhere(&p);
                let tray_only = p.service && !service;
                thread::spawn(move || {
                    // A service install quits by stopping the service (it starts again at boot, or when linxiq is
                    // opened from Start); otherwise the tray's runtime quits.
                    #[cfg(windows)]
                    let done = if tray_only { true } else if service { service_control::stop() } else { quit_background(&home) };
                    #[cfg(not(windows))]
                    let done = { let _ = (service, tray_only); quit_background(&home) };
                    shared.lock().unwrap().exit = if done { ExitState::Finished } else { ExitState::Failed };
                    let _ = wake.send_event(());
                });
            } else if id == *take_item.id() || id == *return_item.id() {
                let method = if id == *take_item.id() { "interrupt" } else { "handback" };
                let params = owner_params(method, &menu_help);
                thread::spawn(move || ask(&home, method, params));
            } else if id == *pause_item.id() {
                let paused = pause_item.is_checked();
                thread::spawn(move || ask(&home, "pause", json!({ "paused": paused })));
            } else if id == *end_assist_item.id() {
                thread::spawn(move || ask(&home, "assistEnd", json!({})));
            } else if id == *permissions_item.id() {
                thread::spawn(move || ask(&home, "desktopWindow", json!({ "tab": "permissions" })));
            } else if id == *company_item.id() {
                thread::spawn(move || ask(&home, "companyWindow", json!({})));
            } else if id == *notes_item.id() {
                thread::spawn(move || ask(&home, "canvas", json!({ "close": true })));
            } else if id == *draw_item.id() {
                thread::spawn(move || ask(&home, "canvas", json!({ "ink": "mine" })));
            } else if let Some(what) = gone_items.iter().zip(&gone).chain(tool_items.iter().zip(&tools)).find(|(item, _)| id == *item.id()).map(|(_, (_, what))| what.clone()) {
                thread::spawn(move || ask(&home, "canvas", what));
            } else if id == *screen_fix_item.id() || id == *input_fix_item.id() {
                #[cfg(target_os = "macos")]
                {
                    if id == *screen_fix_item.id() { privacy::request_screen() }
                    privacy::open(if id == *screen_fix_item.id() { "Privacy_ScreenCapture" } else { "Privacy_Accessibility" });
                }
            } else if id == *driver_item.id() {
                // The same installation as `linxiq drivers`, only when the person clicks it.
                thread::spawn(move || ask(&home, "installDrivers", json!({})));
            } else if id == *devices_item.id() || id == *settings_item.id() || id == *connections_item.id() || id == *account_item.id() || id == *assist_item.id() || id == *agents_item.id() {
                let tab = if id == *devices_item.id() { "devices" }
                    else if id == *settings_item.id() { "settings" }
                    else if id == *connections_item.id() { "connections" }
                    else if id == *assist_item.id() { "assist" }
                    else if id == *agents_item.id() { "agents" }
                    else { "account" };
                let p = p.clone();
                let shared = shared.clone();
                thread::spawn(move || open_device_window(&p, &shared, tab));
            } else if id == *diagnostics_item.id() {
                let opener = if cfg!(windows) { "explorer.exe" } else { "open" };
                let _ = Command::new(opener).arg(home.join("logs")).spawn();
            } else if id == *recent_item.id() {
                if let Some(recent) = recent.clone() {
                    thread::spawn(move || ask(&home, "view", json!({ "deviceId": recent.id, "control": recent.control, "focusOnly": recent.focus_only })));
                }
            }
        }

        let (runtime, status) = {
            let s = shared.lock().unwrap();
            (s.runtime, s.status.clone())
        };
        if offer_sign_in && matches!(runtime, Runtime::SignedOut | Runtime::Running) {
            offer_sign_in = false;
            if runtime == Runtime::SignedOut {
                let p = p.clone();
                let shared = shared.clone();
                thread::spawn(move || open_device_window(&p, &shared, "account"));
            }
        }
        if first { first = false; hud::debug("main loop first iteration"); }
        let model = hud_model(runtime, &status);
        #[cfg(not(windows))]
        {
            let pending = status.as_ref().and_then(|s| {
                let h = &s["desktop"]["assistance"];
                (h["phase"] == "pending").then(|| h["id"].as_str()).flatten()
            }).map(str::to_owned);
            if pending.is_some() && pending != notified_help {
                let p = p.clone(); let shared = shared.clone();
                thread::spawn(move || open_device_window(&p, &shared, "devices"));
            }
            notified_help = pending;
        }
        if model.mode as u8 != last_mode { last_mode = model.mode as u8; hud::debug(&format!("hud mode {last_mode}: {}", model.title)); }
        #[cfg(any(windows, target_os = "macos"))]
        hud::ops::set(operators(&status));
        // On a Mac it is drawn from here: often enough for a dot that turns.
        if cfg!(target_os = "macos") && model.motion && model.running { *control_flow = ControlFlow::WaitUntil(Instant::now() + Duration::from_millis(60)); }
        hud::set(model);
        let mut v = view(runtime, &status);
        if runtime == Runtime::Failed && shared.lock().unwrap().elsewhere {
            v.title = "灵栖 linxiq · 正在另一个 Windows 会话里运行，稍候会接管这里".to_string();
            v.tooltip = v.title.clone();
        }
        if p.lab {
            v.tooltip = v.tooltip.replacen("灵栖 linxiq", brand, 1);
            v.title = v.title.replacen("灵栖 linxiq", brand, 1);
        }
        if shown.0 != v.tooltip {
            let _ = tray.set_tooltip(Some(&v.tooltip));
            shown.0 = v.tooltip;
        }
        if shown.1 != v.mark {
            #[cfg(target_os = "macos")]
            let _ = tray.set_icon_with_as_template(Some(icon(v.mark)), v.mark.template());
            #[cfg(not(target_os = "macos"))]
            let _ = tray.set_icon(Some(icon(v.mark)));
            shown.1 = v.mark;
        }

        // Changes to a live Windows popup can reset the hover and repaint the open submenu.
        // The next event-loop wake applies the latest runtime state after the menu closes.
        if menu_is_tracking() { return }
        let peers = shared.lock().unwrap().peers.clone();
        let next_recent = RecentDevice::from_peers(runtime, peers.as_ref());
        if next_recent != recent {
            if let Some(device) = &next_recent { recent_item.set_text(&device.label); }
            recent = next_recent;
        }
        if title_shown != v.title {
            title.set_text(&v.title);
            title_shown = v.title;
        }
        let show_activity = v.activity != "无人操作";
        if activity_shown != v.activity {
            activity.set_text(&v.activity);
            activity_shown = v.activity;
        }

        let login_needed = runtime == Runtime::SignedOut || status.as_ref().is_some_and(|s| s["accountRequired"] == true || s["guest"] == true);
        let web_access = !login_needed && status.as_ref().is_some_and(|s| s["configured"] == true);
        let manage = status.as_ref().is_some_and(|s| ["controllers", "blocked"].iter().any(|key| s[*key].as_array().is_some_and(|items| !items.is_empty())));
        let diagnostics = runtime == Runtime::Failed;
        menu_help = status.as_ref().map(|s| s["desktop"]["assistance"].clone()).unwrap_or(Value::Null);
        let pending_help = menu_help["phase"] == "pending";
        let local_holds = status.as_ref().is_some_and(|s| s["desktop"]["ownerHolds"] == true);
        let desktop_active = status.as_ref().is_some_and(|s| s["desktop"]["agentActive"] == true || s["desktop"]["heldBy"].is_string() || false) || pending_help;
        let assist_available = runtime == Runtime::Running && status.as_ref().is_some_and(|s| s["assist"]["available"] == true);
        let assisting = status.as_ref().is_some_and(|s| s["controllers"].as_array().is_some_and(|list| list.iter().any(|c| c["authorization"] == "assist")));
        let canvas = status.as_ref().map(|s| s["canvas"].clone()).filter(Value::is_object);
        let notes = canvas.as_ref().and_then(|c| c["count"].as_u64()).unwrap_or(0);
        if notes > 0 {
            let label = format!("全部收起（{notes}）");
            if notes_item.text() != label { notes_item.set_text(label); }
        }
        let listed = |key: &str, one: fn(&Value) -> Option<(String, Value)>| canvas.as_ref().and_then(|c| c[key].as_array()).into_iter().flatten().filter_map(one).collect::<Vec<_>>();
        refill(&gone_menu, &mut gone, &mut gone_items, listed("recent", |one| Some((one["name"].as_str()?.to_owned(), json!({ "restore": { "owner": one["owner"], "id": one["id"] } })))));
        refill(&tools_menu, &mut tools, &mut tool_items, listed("gadgets", |one| Some((one.as_str()?.to_owned(), json!({ "gadget": one })))));
        let companies = company_entry(&status).filter(|_| !login_needed);
        if let Some(label) = companies { if company_item.text() != label { company_item.set_text(label); } }
        let needs = problems(&status);
        let need = |id: &str| needs.iter().find(|(key, _)| key == id).map(|(_, label)| label.clone());
        let (screen_fix, input_fix, driver_fix, restart_fix) = (need("screen-recording"), need("accessibility"), need("desktop-driver"), need("restart-needed"));
        if let Some(label) = &driver_fix {
            if driver_item.text() != *label { driver_item.set_text(label); }
            let running = label.starts_with("正在");
            if driver_item.is_enabled() == running { driver_item.set_enabled(!running); }
        }
        let structure = (show_activity, recent.is_some(), login_needed, web_access, manage, diagnostics, pending_help, local_holds, desktop_active, assist_available, assisting, (screen_fix.is_some(), input_fix.is_some(), driver_fix.is_some(), restart_fix.is_some(), notes > 0, companies.is_some(), gone.is_empty(), tools.is_empty(), canvas.is_some()));
        if menu_structure != Some(structure) {
            while menu.remove_at(0).is_some() {}
            let _ = menu.append(&title);
            if show_activity { let _ = menu.append(&activity); }
            if pending_help || (desktop_active && !local_holds) { let _ = menu.append(&take_item); }
            if local_holds { let _ = menu.append(&return_item); }
            if assisting { let _ = menu.append(&end_assist_item); }
            if screen_fix.is_some() { let _ = menu.append(&screen_fix_item); }
            if input_fix.is_some() { let _ = menu.append(&input_fix_item); }
            if driver_fix.is_some() { let _ = menu.append(&driver_item); }
            if restart_fix.is_some() { let _ = menu.append(&restart_item); }
            let _ = menu.append_items(&[&PredefinedMenuItem::separator(), &devices_item]);
            if companies.is_some() { let _ = menu.append(&company_item); }
            if canvas.is_some() { let _ = menu.append(&draw_item); }
            if notes > 0 { let _ = menu.append(&notes_item); }
            if !gone.is_empty() { let _ = menu.append(&gone_menu); }
            if !tools.is_empty() { let _ = menu.append(&tools_menu); }
            if recent.is_some() { let _ = menu.append(&recent_item); }
            if login_needed { let _ = menu.append(&account_item); }
            let _ = menu.append(&PredefinedMenuItem::separator());
            if assist_available { let _ = menu.append(&assist_item); }
            let _ = menu.append(&agents_item);
            #[cfg(windows)]
            let _ = menu.append(&plugins_item);
            if web_access { let _ = menu.append(&permissions_item); }
            if manage { let _ = menu.append(&connections_item); }
            if diagnostics { let _ = menu.append(&diagnostics_item); }
            let _ = menu.append_items(&[&pause_item, &settings_item, &quit]);
            menu_structure = Some(structure);
        }
        if pause_item.is_enabled() != v.paused.is_some() { pause_item.set_enabled(v.paused.is_some()); }
        let paused = v.paused.unwrap_or(false);
        if pause_item.is_checked() != paused { pause_item.set_checked(paused); }
        let pause_label = if paused { "恢复接入" } else { "暂停接入" };
        if pause_item.text() != pause_label { pause_item.set_text(pause_label); }
        {
            let exit = shared.lock().unwrap().exit;
            let quit_label = match exit {
                ExitState::Waiting => "正在退出…",
                ExitState::Failed => "退出失败，点击重试",
                _ => quit_name,
            };
            if quit.text() != quit_label { quit.set_text(quit_label); }
            if quit.is_enabled() != (exit != ExitState::Waiting) { quit.set_enabled(exit != ExitState::Waiting); }
        }
    });
}

#[test]
fn the_companies_are_in_the_menu_where_linxiq_shows_them() {
    assert_eq!(company_entry(&Some(json!({ "companies": 0 }))), Some("开一家 AI 公司…"));
    assert_eq!(company_entry(&Some(json!({ "companies": 2 }))), Some("AI 公司…"));
    assert_eq!(company_entry(&Some(json!({ "companies": null }))), Some("AI 公司…"), "not known yet");
    assert_eq!(company_entry(&Some(json!({}))), None);
    assert_eq!(company_entry(&None), None);
}

#[test]
fn what_needs_fixing_marks_the_tray_and_offers_the_fix() {
    let mut status = json!({ "name": "MacBook", "online": true, "paused": false,
        "problems": [{ "id": "screen-recording", "text": "没有允许灵栖录制屏幕" }, { "id": "desktop-driver", "text": "桌面驱动没有安装" }] });
    let shown = view(Runtime::Running, &Some(status.clone()));
    assert_eq!(shown.mark, Mark::Alert);
    assert!(shown.tooltip.ends_with("需要处理"));
    let labels: Vec<String> = problems(&Some(status.clone())).into_iter().map(|(_, label)| label).collect();
    assert_eq!(labels, ["需要处理：允许灵栖录制屏幕…", "需要处理：安装桌面驱动"]);
    status["driverInstall"] = json!({ "state": "running" });
    assert_eq!(problems(&Some(status.clone()))[1].1, "正在安装桌面驱动…");
    // Someone operating it still shows first (orange); nothing to fix, the usual mark.
    status["desktop"] = json!({ "agentActive": true, "by": ["Claude Code"] });
    assert_eq!(view(Runtime::Running, &Some(status)).mark, Mark::Busy);
    assert_eq!(view(Runtime::Running, &Some(json!({ "name": "MacBook", "online": true, "problems": [] }))).mark, Mark::Online);
    // Updated on disk and not restarted: the fix is a restart.
    let stale = Some(json!({ "name": "MacBook", "online": true, "problems": [{ "id": "restart-needed", "text": "灵栖已经更新" }] }));
    assert_eq!(problems(&stale)[0].1, "需要处理：重启灵栖（已更新）");
    assert_eq!(view(Runtime::Running, &stale).mark, Mark::Alert);
}
