#![cfg_attr(windows, windows_subsystem = "windows")]
//! The linxiq tray (Windows and macOS, one program): online state and who operates this
//! computer, the account's other computers (远程桌面…, linxiq-view), the owner's switches and,
//! on Windows, the screen HUD. It keeps the background runtime running; quitting the tray leaves
//! the runtime running.
//!
//! The home is LINXIQ_HOME, else %LOCALAPPDATA%\linxiq (Windows) or ~/.local/share/linxiq,
//! as for the runtime itself. On macOS the tray runs inside linxiq.app, so the runtime it starts
//! (and the screen capture and input under it) asks for Screen Recording and Accessibility as that app.

#[cfg(windows)]
mod hud;
#[cfg(not(windows))]
#[path = "hud_other.rs"]
mod hud;

use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader, Write};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
use tray_icon::menu::{CheckMenuItem, IconMenuItem, Menu, MenuEvent, MenuId, MenuItem, PredefinedMenuItem, Submenu};
use tray_icon::{Icon, TrayIconBuilder};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;

struct Paths {
    home: PathBuf,
    node: PathBuf,
    program: PathBuf,
    /// A service install (windows/service): the service keeps the runtime running, the tray only shows it.
    service: bool,
    lab: bool,
}

/// The service records that Agents may operate the sign-in screen and UAC prompts, run elevated: Windows asks (UAC).
#[cfg(windows)]
fn allow_agents_on_secure_desktop() {
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;
    let Some(service) = std::env::current_exe().ok().and_then(|exe| exe.parent().map(|dir| dir.join("linxiq-service.exe"))) else { return };
    let wide = |text: &str| text.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let (verb, file, args) = (wide("runas"), wide(&service.display().to_string()), wide("allow-agents-on-secure-desktop"));
    unsafe { ShellExecuteW(std::ptr::null_mut(), verb.as_ptr(), file.as_ptr(), args.as_ptr(), std::ptr::null(), SW_HIDE) };
}

#[cfg(not(windows))]
fn allow_agents_on_secure_desktop() {}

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

struct Shared {
    runtime: Runtime,
    quit: bool,
    status: Option<Value>,
    /// The account's other computers (the runtime's `peers`), for the 远程桌面 submenu.
    peers: Option<Value>,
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
    let info: Value = serde_json::from_str(&fs::read_to_string(home.join("control.json")).ok()?).ok()?;
    let pipe = info["pipe"].as_str()?;
    #[cfg(windows)]
    let mut file = fs::OpenOptions::new().read(true).write(true).open(pipe).ok()?;
    #[cfg(unix)]
    let mut file = std::os::unix::net::UnixStream::connect(pipe).ok()?;
    writeln!(file, "{}", json!({ "id": 1, "method": method, "params": params })).ok()?;
    let mut line = String::new();
    BufReader::new(&file).read_line(&mut line).ok()?;
    let reply: Value = serde_json::from_str(&line).ok()?;
    if reply.get("error").is_some() {
        return None;
    }
    Some(reply["result"].clone())
}

fn poll(p: Arc<Paths>, shared: Arc<Mutex<Shared>>, wake: EventLoopProxy<()>) {
    // The tray keeps the background alive: when its runtime and supervisor are both gone (killed with the
    // session, an update that did not finish, a crash), start it again. A second start is harmless: the
    // runtime refuses a home that is already running (exit 73) and its supervisor then stops.
    let mut misses = 0u32;
    let mut last_start: Option<Instant> = None;
    loop {
        // Faster while a controller is connected, so the HUD follows the Agent closely; fastest while an operator is
        // acting (its cursor follows each step; the status is a cheap in-memory read).
        let (connected, acting) = {
            let s = shared.lock().unwrap();
            let status = s.status.as_ref();
            let connected = status.and_then(|s| s["controllers"].as_array().map(|list| !list.is_empty())).unwrap_or(false);
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0);
            let acting = status.and_then(|s| s["desktop"]["operators"].as_array()).map(|ops| ops.iter().any(|op| op["status"].as_str() != Some("idle") || now - op["at"].as_f64().unwrap_or(0.0) < 15_000.0)).unwrap_or(false);
            (connected, acting)
        };
        thread::sleep(Duration::from_millis(if acting { 120 } else if connected { 700 } else { 2000 }));
        if shared.lock().unwrap().quit {
            return;
        }
        let status = ask(&p.home, "status", json!({}));
        if status.is_some() {
            misses = 0;
        } else {
            misses += 1;
            if !p.service && misses >= 3 && last_start.map_or(true, |t| t.elapsed() > Duration::from_secs(30)) {
                start_background(&p);
                last_start = Some(Instant::now());
                misses = 0;
            }
        }
        let mut state = shared.lock().unwrap();
        state.runtime = match status.as_ref() {
            Some(v) if v["configured"].as_bool() == Some(false) => Runtime::SignedOut,
            Some(_) => Runtime::Running,
            None => Runtime::Failed,
        };
        state.status = status;
        drop(state);
        // Wake the UI through its event loop even if a Windows popup interrupted its timer.
        if wake.send_event(()).is_err() { return }
        // The runtime asks the Server at most every 15 s; asking it here is cheap.
        let peers = if shared.lock().unwrap().runtime == Runtime::Running { ask(&p.home, "peers", json!({})) } else { None };
        shared.lock().unwrap().peers = peers;
        if wake.send_event(()).is_err() { return }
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
        let (quit, running) = { let s = shared.lock().unwrap(); (s.quit, s.runtime == Runtime::Running) };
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

/// The operators on this computer for the screen (hud/ops.rs), from the runtime's status (coordinator.js snapshot).
#[cfg(windows)]
fn operators(status: &Option<Value>) -> Vec<hud::ops::Operator> {
    let Some(d) = status.as_ref().map(|s| &s["desktop"]) else { return Vec::new() };
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0);
    let color = |hex: &str| {
        let hex = hex.trim_start_matches('#');
        let part = |i: usize| u8::from_str_radix(hex.get(i..i + 2).unwrap_or("80"), 16).unwrap_or(128);
        [part(0), part(2), part(4)]
    };
    let list = d["operators"].as_array().map(|list| list.iter().map(|op| {
        let status = op["status"].as_str().unwrap_or("idle");
        let step = op["step"].as_str().unwrap_or("");
        let target = &op["target"];
        let place = match target["kind"].as_str() {
            Some("browser") => format!("浏览器 {}{}", target["name"].as_str().or(target["browser"].as_str()).unwrap_or(""), target["session"].as_str().map(|s| format!(" · 会话 {s}")).unwrap_or_default()),
            Some("window") => "桌面上的窗口（已框出）".to_string(),
            _ => "桌面".to_string(),
        };
        let minutes = ((now - op["since"].as_f64().unwrap_or(now)) / 60_000.0).max(0.0);
        let recent: Vec<String> = op["recent"].as_array().map(|items| {
            let take: Vec<&Value> = items.iter().collect();
            let end = if status == "running" { take.len() } else { take.len().saturating_sub(1) };
            take[end.saturating_sub(3)..end].iter().map(|item| format!("{} {}", if item["ok"].as_bool() == Some(false) { "×" } else { "√" }, item["label"].as_str().unwrap_or(""))).collect()
        }).unwrap_or_default();
        hud::ops::Operator {
            id: op["id"].as_str().unwrap_or("").to_string(),
            color: color(op["color"].as_str().unwrap_or("#22a6c8")),
            title: op["label"].as_str().unwrap_or("Agent").to_string(),
            status: match status { "running" => format!("正在：{step}"), "waiting" => format!("等待{}", op["waitingFor"].as_str().unwrap_or("")), _ if !step.is_empty() => format!("刚才：{step}"), _ => "准备中".to_string() },
            waiting: status == "waiting",
            running: status == "running",
            place: format!("{place} · 已 {} 步 · {}", op["calls"].as_u64().unwrap_or(0), if minutes < 1.0 { "不到 1 分钟".to_string() } else { format!("{} 分钟", minutes.round()) }),
            recent: recent.join("   "),
            window: if target["kind"].as_str() == Some("window") { target["window_id"].as_i64().map(|id| id as isize) } else { None },
            quiet: status == "idle" && now - op["at"].as_f64().unwrap_or(now) > 15_000.0,
            pointer: op["pointer"].as_object().and_then(|p| Some(hud::ops::Pointer {
                x: p.get("x")?.as_f64()? as i32, y: p.get("y")?.as_f64()? as i32,
                click: p.get("kind").and_then(|k| k.as_str()) == Some("click"), seq: p.get("seq").and_then(|s| s.as_u64()).unwrap_or(0),
                window: p.get("window").and_then(|w| w.as_i64()).map(|w| w as isize),
            })),
        }
    }).filter(|op| !op.id.is_empty()).collect()).unwrap_or_default();
    list
}

/// What the on-screen HUD shows for the runtime's status (see hud.rs): always the three controls
/// 停止 / 交还 / 终止远控, those not possible in the current state greyed out.
fn hud_model(runtime: Runtime, status: &Option<Value>) -> hud::Model {
    let hidden = hud::Model::default();
    let Some(s) = status else { return hidden };
    if runtime != Runtime::Running || s["paused"].as_bool() == Some(true) {
        return hidden;
    }
    let d = &s["desktop"];
    let button = |label: &str, action: &str, enabled: bool, color: [u8; 3]| hud::Button { label: label.into(), action: action.into(), enabled, color };
    // 停止 (take over here) · 暂停/继续 (the Agent waits, nobody operates) · 交还 · 终止远控 (disconnect this remote control).
    let controls = |can_stop: bool, paused: bool, can_hand_back: bool| vec![
        button("停止", "interrupt", can_stop, [211, 47, 47]),
        if paused { button("继续", "handback", true, [20, 150, 175]) } else { button("暂停", "hold", can_stop, [138, 79, 209]) },
        button("交还", "handback", can_hand_back, [20, 150, 175]),
        button("终止远控", "terminate", true, [120, 34, 34]),
    ];
    let attention = |title: String, detail: String, buttons: Vec<hud::Button>| hud::Model { mode: hud::Mode::Attention, title, detail, buttons, running: false, watch: false };
    // Who controls: the controllers' names and the assistant of the latest step ("测试主机 的 小糯米").
    let names: Vec<&str> = d["by"].as_array().map(|list| list.iter().filter_map(|n| n.as_str()).collect()).unwrap_or_default();
    let agent = d["assistant"].as_str().unwrap_or("Agent");
    let who = if names.is_empty() { agent.to_string() } else { format!("{} 的 {agent}", names.join("、")) };
    if d["terminated"].as_bool() == Some(true) {
        return attention("已终止远程控制".into(), "主控已断开；Agent 下次调用会被告知远控已终止".into(), Vec::new());
    }
    if d["ownerHolds"].as_bool() == Some(true) {
        return attention("你正在操作这台电脑".into(), format!("{who} 已停下；操作完点“交还”让它继续"), controls(false, false, true));
    }
    if let Some(by) = d["pausedBy"].as_str() {
        let paused = if names.contains(&by) { agent.to_string() } else { who.clone() };
        let title = if by == "本机用户" { format!("你暂停了 {paused}") } else { format!("{by} 暂停了 {paused}") };
        return attention(title, format!("{}点“继续”让它接着做", steps(d, "暂停前：")), controls(true, true, false));
    }
    if let Some(reason) = d["handoff"].as_str() {
        let detail = if reason.is_empty() { "需要你在这台电脑上完成一步，点“停止”后操作".to_string() } else { reason.to_string() };
        return attention(format!("{who} 请你帮忙"), detail, controls(true, false, false));
    }
    // Someone operates this computer remotely: watch mode (hud.rs), the person here takes over with Esc ×3.
    if let Some(by) = d["heldBy"].as_str() {
        return hud::Model { watch: true, ..attention(format!("{by} 正在远程操作这台电脑"), String::new(), controls(true, false, false)) };
    }
    // The operators here (the runtime's scheduler): each one's task and step; several at once are listed together.
    let operators: Vec<&Value> = d["operators"].as_array().map(|list| list.iter().collect()).unwrap_or_default();
    let line = |op: &Value| {
        let step = op["step"].as_str().unwrap_or("");
        let doing = match op["status"].as_str() { Some("running") => format!("正在：{step}"), Some("waiting") => format!("等待{}", op["waitingFor"].as_str().unwrap_or("")), _ => format!("刚才：{step}") };
        format!("{}：{doing}", op["label"].as_str().unwrap_or("Agent"))
    };
    if d["agentActive"].as_bool() == Some(true) {
        if operators.len() > 1 {
            return hud::Model { mode: hud::Mode::Agent, title: format!("{} 个 Agent 正在操作这台电脑", operators.len()), detail: operators.iter().map(|op| line(op)).collect::<Vec<_>>().join("；"), buttons: controls(true, false, false), running: d["agentRunning"].as_bool() == Some(true), watch: true };
        }
        let title = operators.first().and_then(|op| op["label"].as_str()).map(|label| format!("{label} 正在操作这台电脑")).unwrap_or_else(|| format!("{who} 正在操作这台电脑"));
        let detail = if d["step"].is_string() { steps(d, "") } else { String::new() };
        return hud::Model { mode: hud::Mode::Agent, title, detail, buttons: controls(true, false, false), running: d["agentRunning"].as_bool() == Some(true), watch: true };
    }
    // Only browsers in use: no glow around the screen (the desktop is not operated); the tab's own HUD and the
    // overlay's card show it.
    hidden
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

/// A small filled circle for a menu item.
fn dot(color: [u8; 3]) -> tray_icon::menu::Icon {
    const N: usize = 32;
    let mut rgba = vec![0u8; N * N * 4];
    for y in 0..N {
        for x in 0..N {
            let d = ((x as f32 - 15.5).powi(2) + (y as f32 - 15.5).powi(2)).sqrt();
            let i = (y * N + x) * 4;
            if d <= 9.0 {
                rgba[i..i + 3].copy_from_slice(&color);
                rgba[i + 3] = ((9.0 - d).min(1.0) * 255.0) as u8;
            }
        }
    }
    tray_icon::menu::Icon::from_rgba(rgba, N as u32, N as u32).expect("dot")
}

#[derive(PartialEq, Eq)]
struct RemoteDeviceItem {
    id: String,
    label: String,
    online: bool,
}

#[derive(PartialEq, Eq)]
enum RemoteMenu {
    Empty(&'static str),
    Devices(Vec<RemoteDeviceItem>),
}

impl RemoteMenu {
    fn from_peers(runtime: Runtime, peers: Option<&Value>) -> Self {
        let computers = peers.and_then(Value::as_array).filter(|items| !items.is_empty());
        let Some(computers) = computers else {
            return Self::Empty(if runtime != Runtime::Running {
                "后台未运行或未登录"
            } else if peers.is_none() {
                "正在读取账号里的电脑…"
            } else {
                "账号里还没有其他装了 linxiq 的电脑"
            });
        };

        Self::Devices(computers.iter().map(|computer| {
            let online = computer["online"].as_bool() == Some(true);
            let system = match computer["platform"].as_str().unwrap_or("") {
                "win32" => "Windows",
                "darwin" => "macOS",
                "linux" => "Linux",
                other => other,
            };
            let status = if online { "" } else if computer["needsUpgrade"] == true { " · 待更新" } else { " · 离线" };
            let share = &computer["organizationShare"];
            let organization = share["organizationName"].as_str().map(|name| {
                let access = if share["permissions"]["mode"] == "control" { "可控制" } else { "仅查看" };
                format!(" · {name} · {access}")
            }).unwrap_or_default();
            let name = computer["name"].as_str().unwrap_or("?");
            RemoteDeviceItem {
                id: computer["deviceId"].as_str().unwrap_or("").to_string(),
                label: format!("{name}（{system}{organization}{status}）"),
                online,
            }
        }).collect())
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

fn icon(color: [u8; 3], dot: bool) -> Icon {
    const N: usize = 32;
    let mut rgba = vec![0u8; N * N * 4];
    for y in 0..N {
        for x in 0..N {
            let (dx, dy) = (x as f32 - 15.5, y as f32 - 15.5);
            let d = (dx * dx + dy * dy).sqrt();
            let i = (y * N + x) * 4;
            if d <= 14.0 {
                let alpha = ((14.0 - d).min(1.0) * 255.0) as u8;
                let c = if dot && d <= 5.5 { [255, 255, 255] } else { color };
                rgba[i..i + 3].copy_from_slice(&c);
                rgba[i + 3] = alpha;
            }
        }
    }
    Icon::from_rgba(rgba, N as u32, N as u32).expect("icon")
}

struct View {
    title: String,
    activity: String,
    tooltip: String,
    color: [u8; 3],
    dot: bool,
    paused: Option<bool>,
}

fn view(runtime: Runtime, status: &Option<Value>) -> View {
    let base = |title: &str, color: [u8; 3]| View {
        title: format!("灵栖 linxiq · {title}"),
        activity: String::from("无人操作"),
        tooltip: format!("灵栖 linxiq · {title}"),
        color,
        dot: false,
        paused: None,
    };
    match (runtime, status) {
        (Runtime::SignedOut, _) => base("未登录（在菜单里登录）", [211, 47, 47]),
        (Runtime::Failed, _) => base("后台尚未运行", [211, 47, 47]),
        (Runtime::Starting, _) | (Runtime::Running, None) => base("正在启动", [158, 158, 158]),
        (Runtime::Running, Some(s)) => {
            let name = s["name"].as_str().unwrap_or("");
            let paused = s["paused"].as_bool() == Some(true);
            let mut v = if s["accountRequired"].as_bool() == Some(true) {
                base("需要重新登录", [211, 47, 47])
            } else if paused {
                base(&format!("已暂停远程控制（{name}）"), [120, 120, 120])
            } else if s["online"].as_bool() == Some(true) {
                base(&format!("在线（{name}）"), [20, 160, 180])
            } else {
                base(&format!("离线，正在重连（{name}）"), [158, 158, 158])
            };
            let mut active: Vec<&str> = s["controllers"].as_array().map(|list| {
                list.iter().filter(|c| c["active"].as_bool() == Some(true)).filter_map(|c| c["name"].as_str()).collect()
            }).unwrap_or_default();
            // An Agent operating the desktop counts too, also one that connects for single calls.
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
                v.color = [245, 124, 0];
                v.dot = true;
            } else if connected > 0 {
                v.activity = format!("{connected} 个主控已连接，当前无操作");
            }
            let blocked: Vec<&str> = s["blocked"].as_array().map(|list| list.iter().filter_map(|b| b["name"].as_str()).collect()).unwrap_or_default();
            if !blocked.is_empty() && !paused {
                v.activity = format!("已断开 {}，10 分钟内拒绝重连", blocked.join("、"));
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
                v.dot = true;
            }
            if let Some(human) = s["screen"]["human"].as_str() {
                v.activity = format!("{} · 屏幕由 {human} 接管中", v.activity);
            }
            v.paused = Some(paused);
            v
        }
    }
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
            .env("LINXIQ_CARD_BIN", install.join("linxiq-card.exe"))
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
        if let (Some(view), None) = (pick("linxiq-view"), std::env::var_os("LINXIQ_VIEW_BIN")) { command.env("LINXIQ_VIEW_BIN", view); }
        if let (Some(screen), None) = (pick("dsh-screen"), std::env::var_os("DSH_SCREEN_BIN")) { command.env("DSH_SCREEN_BIN", screen); }
        if let (Some(card), None) = (pick("linxiq-card"), std::env::var_os("LINXIQ_CARD_BIN")) { command.env("LINXIQ_CARD_BIN", card); }
        if let (Some(pet), None) = (pick("linxiq-pet"), std::env::var_os("LINXIQ_PET_BIN")) { command.env("LINXIQ_PET_BIN", pet); }
    }
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    if p.lab {
        let _ = fs::create_dir_all(p.home.join("logs"));
        if let Ok(log) = fs::OpenOptions::new().create(true).append(true).open(p.home.join("logs/runtime.log")) {
            if let Ok(err) = log.try_clone() { command.stdout(log).stderr(err); }
        }
        command.stdin(std::process::Stdio::null());
    }
    #[cfg(not(windows))]
    {
        let _ = fs::create_dir_all(p.home.join("logs"));
        if let Ok(log) = fs::OpenOptions::new().create(true).append(true).open(p.home.join("logs").join("runtime.log")) {
            if let Ok(err) = log.try_clone() { command.stdout(log).stderr(err); }
        }
        command.stdin(std::process::Stdio::null());
    }
    let _ = command.spawn();
}

/// Sign in or out: the background opens its account window (sign in, sign up, reset a password, or
/// the signed-in account with 退出登录). A background without that window gets a console instead, where
/// `linxiq login` asks the account and password and hands them over the local pipe.
fn account_console(p: &Arc<Paths>, command: &'static str) {
    let p = p.clone();
    thread::spawn(move || {
        if !p.service && ask(&p.home, "status", json!({})).is_none() {
            start_background(&p);
            for _ in 0..35 {
                thread::sleep(Duration::from_millis(150));
                if ask(&p.home, "status", json!({})).is_some() { break; }
            }
        }
        if ask(&p.home, "signin", json!({})).is_some() { return; }
        #[cfg(windows)]
        let _ = runtime_command(&p)
            .arg(command)
            .arg("--wait-key")
            .creation_flags(CREATE_NEW_CONSOLE)
            .spawn();
        // macOS: a Terminal window runs it (the password is typed there, never seen by the tray).
        #[cfg(not(windows))]
        {
            let quote = |path: &Path| format!("'{}'", path.display().to_string().replace('\'', "'\\''"));
            let line = format!("LINXIQ_HOME={} {} {} {} --wait-key; exit", quote(&p.home), quote(&p.node), quote(&p.program), command);
            let script = format!("tell application \"Terminal\"\nactivate\ndo script \"{}\"\nend tell", line.replace('\\', "\\\\").replace('"', "\\\""));
            let _ = Command::new("osascript").arg("-e").arg(script).spawn();
        }
    });
}

fn open_path(path: &Path) {
    #[cfg(windows)]
    let _ = Command::new("explorer.exe").arg(path).spawn();
    #[cfg(not(windows))]
    let _ = Command::new("open").arg(path).spawn();
}

/// macOS: start at login with a LaunchAgent that opens this app (the Windows installer has its own entries).
#[cfg(target_os = "macos")]
mod login_item {
    use std::path::PathBuf;
    const LABEL: &str = "com.linxiq.desktop";
    fn plist() -> PathBuf { PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join("Library/LaunchAgents").join(format!("{LABEL}.plist")) }
    pub fn enabled() -> bool { plist().exists() }
    pub fn set(on: bool) {
        if !on { let _ = std::fs::remove_file(plist()); return }
        // linxiq.app's own executable (it starts this tray), not the tray in <home>/app.
        let Some(exe) = std::env::var_os("LINXIQ_APP").map(std::path::PathBuf::from).or_else(|| std::env::current_exe().ok()) else { return };
        let escape = |s: String| s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
        let body = format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict>\n  <key>Label</key><string>{LABEL}</string>\n  <key>ProgramArguments</key><array><string>{}</string></array>\n  <key>RunAtLoad</key><true/>\n  <key>ProcessType</key><string>Interactive</string>\n</dict></plist>\n", escape(exe.display().to_string()));
        if let Some(dir) = plist().parent() { let _ = std::fs::create_dir_all(dir); }
        let _ = std::fs::write(plist(), body);
    }
}

/// macOS privacy permissions this computer needs to be viewed and controlled: Screen Recording
/// (dsh-screen's capture) and Accessibility (its keyboard and mouse). Asked as linxiq, the app.
#[cfg(target_os = "macos")]
mod privacy {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
    }
    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> bool;
    }
    pub fn screen() -> bool { unsafe { CGPreflightScreenCaptureAccess() } }
    pub fn input() -> bool { unsafe { AXIsProcessTrusted() } }
    /// Shows the system's request once (and lists linxiq in Settings); later calls do nothing.
    pub fn request_screen() { unsafe { CGRequestScreenCaptureAccess(); } }
    pub fn open(pane: &str) {
        let _ = std::process::Command::new("open").arg(format!("x-apple.systempreferences:com.apple.preference.security?{pane}")).spawn();
    }
}

fn open_text(path: &Path) {
    #[cfg(windows)]
    let _ = Command::new("notepad.exe").arg(path).spawn();
    #[cfg(not(windows))]
    let _ = Command::new("open").arg("-t").arg(path).spawn();
}

fn main() {
    if std::env::args().any(|arg| arg == "--background") {
        // A service install's runtime is the service's.
        let p = paths();
        if !p.service { start_background(&p); }
        return;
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
    let shared = Arc::new(Mutex::new(Shared { runtime: Runtime::Starting, quit: false, status: None, peers: None }));
    {
        let (p, shared) = (p.clone(), shared.clone());
        let wake = event_loop.create_proxy();
        thread::spawn(move || poll(p, shared, wake));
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
    let pause_item = CheckMenuItem::new("暂停远程控制", false, false, None);
    let account_item = MenuItem::new("登录 Remote…", true, None);
    // The browsers here: the linxiq extension in each, and 登录同步 (the runtime's browsers window).
    let browsers_item = MenuItem::new("浏览器…", true, None);
    let mut sign_in_shown = true;
    // The desktop pet 小糯米 (the runtime's pet.js): off until switched on; its character frames download on request.
    let pet_menu = Submenu::new("小糯米桌宠", true);
    let pet_show = CheckMenuItem::new("显示小糯米", false, false, None);
    let pet_frames = MenuItem::new("下载角色帧（约 61 MB）", false, None);
    let pet_remove = MenuItem::new("删除角色帧", false, None);
    let _ = pet_menu.append_items(&[&pet_show, &PredefinedMenuItem::separator(), &pet_frames, &pet_remove]);
    let mut pet_shown = (String::new(), false);
    let exec_item = CheckMenuItem::new("允许执行命令", false, false, None);
    let files_item = CheckMenuItem::new("允许读写文件", false, false, None);
    // A service install: Agents on the sign-in screen, the lock screen and UAC prompts, which an administrator allows.
    let secure_item = CheckMenuItem::new("允许 AI 操作登录界面和 UAC 提示", false, false, None);
    // Windows: lock the computer when remote control ends.
    let lock_item = CheckMenuItem::new("远控结束后锁屏", false, false, None);
    let disconnect_item = MenuItem::new("断开所有主控（10 分钟内拒绝重连）", false, None);
    let unblock_item = MenuItem::new("解除阻止", false, None);
    // The account's other computers, right in the menu: a click opens that computer's screen.
    let remote_menu = Submenu::new("远程桌面", true);
    let mut remote_items: Vec<(IconMenuItem, String)> = Vec::new();
    let mut remote_shown = None;
    #[cfg(target_os = "macos")]
    let screen_item = MenuItem::new("授予屏幕录制权限…", true, None);
    #[cfg(target_os = "macos")]
    let input_item = MenuItem::new("授予辅助功能权限…", true, None);
    #[cfg(target_os = "macos")]
    let mut permissions_shown = (None, None);
    #[cfg(target_os = "macos")]
    if !privacy::screen() { privacy::request_screen(); }
    let audit_item = MenuItem::new("查看操作记录", true, None);
    let logs_item = MenuItem::new("打开日志文件夹", true, None);
    let settings_file = p.home.join("tray.json");
    let in_captures_on = fs::read_to_string(settings_file).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()).and_then(|v| v["hudInCaptures"].as_bool()).unwrap_or(false);
    hud::set_in_captures(in_captures_on);
    #[cfg(target_os = "macos")]
    let login_item = CheckMenuItem::new("登录时自动启动", true, login_item::enabled(), None);
    let quit = MenuItem::new(if p.lab { "退出联调版" } else { "退出托盘" }, true, None);
    let menu = Menu::new();
    let _ = menu.append_items(&[
        &title, &activity, &PredefinedMenuItem::separator(),
        &remote_menu, &PredefinedMenuItem::separator(),
        &account_item,
    ]);
    if !p.lab { let _ = menu.append_items(&[&browsers_item, &pet_menu]); }
    let _ = menu.append_items(&[&pause_item, &exec_item, &files_item]);
    if cfg!(windows) && !p.lab { let _ = menu.append(&lock_item); }
    if p.service { let _ = menu.append(&secure_item); }
    let _ = menu.append_items(&[
        &PredefinedMenuItem::separator(),
        &disconnect_item, &unblock_item, &PredefinedMenuItem::separator(),
        &audit_item, &logs_item, &PredefinedMenuItem::separator(),
    ]);
    #[cfg(target_os = "macos")]
    let _ = menu.append_items(&[&screen_item, &input_item, &login_item, &PredefinedMenuItem::separator()]);
    let _ = menu.append(&quit);
    // macOS: a menu-bar app without a Dock icon; the tray icon exists only once the loop runs.
    #[cfg(target_os = "macos")]
    let mut event_loop = event_loop;
    #[cfg(target_os = "macos")]
    {
        use tao::platform::macos::{ActivationPolicy, EventLoopExtMacOS};
        event_loop.set_activation_policy(ActivationPolicy::Accessory);
    }
    let mut menu = Some(menu);
    let mut tray: Option<tray_icon::TrayIcon> = None;
    let mut first = true;
    let mut last_mode = 0u8;
    let mut shown = (String::new(), [0u8; 3], false);
    // Started by the installer: open the sign-in once if this computer is not signed in yet.
    let mut offer_sign_in = std::env::args().any(|arg| arg == "--sign-in");
    let menu_events = MenuEvent::receiver();
    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::WaitUntil(Instant::now() + Duration::from_millis(250));
        if tray.is_none() {
            if !matches!(event, tao::event::Event::NewEvents(tao::event::StartCause::Init)) && cfg!(target_os = "macos") { return }
            let Some(menu) = menu.take() else { return };
            match TrayIconBuilder::new().with_menu(Box::new(menu)).with_tooltip(brand).with_icon(icon([158, 158, 158], false)).build() {
                Ok(built) => tray = Some(built),
                Err(_) => { *control_flow = ControlFlow::Exit; return }
            }
            // Only now: tao has set the process DPI mode, which must happen before any window exists.
            hud::start(p.home.clone(), ask);
            #[cfg(windows)]
            hud::debug(&format!("tray icon built, main thread {}", unsafe { windows_sys::Win32::System::Threading::GetCurrentThreadId() }));
        }
        let Some(tray) = tray.as_ref() else { return };

        while let Ok(event) = menu_events.try_recv() {
            let id = event.id;
            let home = p.home.clone();
            if id == *quit.id() {
                shared.lock().unwrap().quit = true;
                if p.lab { let _ = ask(&home, "stopLab", json!({})); }
                *control_flow = ControlFlow::Exit;
                return;
            } else if id == *pause_item.id() {
                let paused = pause_item.is_checked();
                thread::spawn(move || ask(&home, "pause", json!({ "paused": paused })));
            } else if id == *account_item.id() {
                account_console(&p, if sign_in_shown { "login" } else { "logout" });
            } else if id == *browsers_item.id() {
                thread::spawn(move || ask(&home, "browsersWindow", json!({})));
            } else if id == *pet_show.id() {
                let on = pet_show.is_checked();
                thread::spawn(move || ask(&home, "pet", json!({ "enabled": on })));
            } else if id == *pet_frames.id() {
                thread::spawn(move || ask(&home, "pet", json!({ "download": true })));
            } else if id == *pet_remove.id() {
                thread::spawn(move || ask(&home, "pet", json!({ "remove": true })));
            } else if id == *exec_item.id() {
                let on = exec_item.is_checked();
                thread::spawn(move || ask(&home, "switches", json!({ "exec": on })));
            } else if id == *files_item.id() {
                let on = files_item.is_checked();
                thread::spawn(move || ask(&home, "switches", json!({ "files": on })));
            } else if id == *lock_item.id() {
                let on = lock_item.is_checked();
                thread::spawn(move || ask(&home, "switches", json!({ "lockAfterRemote": on })));
            } else if id == *secure_item.id() {
                // On: Windows asks for an administrator (UAC), so an Agent cannot switch it on for itself; the check
                // follows the runtime's status once it is written. Off: at once.
                if secure_item.is_checked() {
                    secure_item.set_checked(false);
                    thread::spawn(allow_agents_on_secure_desktop);
                } else {
                    thread::spawn(move || ask(&home, "switches", json!({ "secureDesktop": false })));
                }
            } else if id == *disconnect_item.id() {
                thread::spawn(move || ask(&home, "disconnect", json!({})));
            } else if id == *unblock_item.id() {
                thread::spawn(move || ask(&home, "unblock", json!({})));
            } else if cfg!(target_os = "macos") && { #[cfg(target_os = "macos")] { id == *login_item.id() } #[cfg(not(target_os = "macos"))] { false } } {
                #[cfg(target_os = "macos")]
                login_item::set(login_item.is_checked());
            } else if cfg!(target_os = "macos") && { #[cfg(target_os = "macos")] { id == *screen_item.id() } #[cfg(not(target_os = "macos"))] { false } } {
                #[cfg(target_os = "macos")]
                privacy::open("Privacy_ScreenCapture");
            } else if cfg!(target_os = "macos") && { #[cfg(target_os = "macos")] { id == *input_item.id() } #[cfg(not(target_os = "macos"))] { false } } {
                #[cfg(target_os = "macos")]
                privacy::open("Privacy_Accessibility");
            } else if let Some((_, device)) = remote_items.iter().find(|(item, _)| *item.id() == id) {
                let device = device.clone();
                thread::spawn(move || ask(&home, "view", json!({ "deviceId": device })));
            } else if id == *audit_item.id() {
                open_text(&home.join("audit.jsonl"));
            } else if id == *logs_item.id() {
                open_path(&home.join("logs"));
            }
        }

        let (runtime, status) = {
            let s = shared.lock().unwrap();
            (s.runtime, s.status.clone())
        };
        if offer_sign_in && matches!(runtime, Runtime::SignedOut | Runtime::Running) {
            offer_sign_in = false;
            if runtime == Runtime::SignedOut { account_console(&p, "login"); }
        }
        if first { first = false; hud::debug("main loop first iteration"); }
        let model = hud_model(runtime, &status);
        if model.mode as u8 != last_mode { last_mode = model.mode as u8; hud::debug(&format!("hud mode {last_mode}: {}", model.title)); }
        hud::set(model);
        #[cfg(windows)]
        hud::ops::set(operators(&status));
        let mut v = view(runtime, &status);
        if p.lab {
            v.tooltip = v.tooltip.replacen("灵栖 linxiq", brand, 1);
            v.title = v.title.replacen("灵栖 linxiq", brand, 1);
        }
        if shown.0 != v.tooltip {
            let _ = tray.set_tooltip(Some(&v.tooltip));
            shown.0 = v.tooltip;
        }
        if shown.1 != v.color || shown.2 != v.dot {
            let _ = tray.set_icon(Some(icon(v.color, v.dot)));
            (shown.1, shown.2) = (v.color, v.dot);
        }

        // Changes to a live Windows popup can reset the hover and repaint the open submenu.
        // The next event-loop wake applies the latest runtime state after the menu closes.
        if menu_is_tracking() { return }
        let peers = shared.lock().unwrap().peers.clone();
        let listed = RemoteMenu::from_peers(runtime, peers.as_ref());
        if remote_shown.as_ref() != Some(&listed) {
            while remote_menu.remove_at(0).is_some() {}
            remote_items.clear();
            match &listed {
                RemoteMenu::Empty(text) => {
                    let _ = remote_menu.append(&MenuItem::new(text, false, None));
                }
                RemoteMenu::Devices(computers) => {
                    for computer in computers {
                        // Menu text has no colour: a green dot for online, grey for offline.
                        let color = if computer.online { [52, 199, 89] } else { [160, 160, 160] };
                        let item = IconMenuItem::with_id(MenuId::new(format!("peer:{}", computer.id)),
                            &computer.label, computer.online, Some(dot(color)), None);
                        let _ = remote_menu.append(&item);
                        remote_items.push((item, computer.id.clone()));
                    }
                }
            }
            remote_shown = Some(listed);
        }
        if title_shown != v.title {
            title.set_text(&v.title);
            title_shown = v.title;
        }
        if activity_shown != v.activity {
            activity.set_text(&v.activity);
            activity_shown = v.activity;
        }
        let sign_in = runtime == Runtime::SignedOut;
        if sign_in != sign_in_shown {
            account_item.set_text(if sign_in { "登录 Remote…" } else { "退出登录…" });
            sign_in_shown = sign_in;
        }
        let running = runtime == Runtime::Running && status.is_some();
        for item in [&exec_item, &files_item, &secure_item, &lock_item] {
            if item.is_enabled() != running { item.set_enabled(running); }
        }
        if let Some(s) = &status {
            let switches = &s["switches"];
            for (item, checked) in [
                (&exec_item, Some(switches["exec"].as_bool() == Some(true))),
                (&files_item, Some(switches["files"].as_bool() == Some(true))),
                (&lock_item, switches["lockAfterRemote"].as_bool()),
                (&secure_item, switches["secureDesktop"].as_bool()),
            ] {
                if let Some(checked) = checked {
                    if item.is_checked() != checked { item.set_checked(checked); }
                }
            }
        }
        // 小糯米: shown or not, and where her frames are (missing, downloading, ready, failed).
        let pet = status.as_ref().map(|s| s["pet"].clone()).filter(|p| p.is_object());
        let pet_state = pet.as_ref().and_then(|p| p["assets"]["state"].as_str()).unwrap_or("missing");
        let pet_text = match pet_state {
            "downloading" => {
                let (received, size) = pet.as_ref().map(|p| (p["assets"]["received"].as_f64().unwrap_or(0.0), p["assets"]["size"].as_f64().unwrap_or(0.0))).unwrap_or((0.0, 0.0));
                if size > 0.0 { format!("正在下载角色帧 {}%…", (received / size * 100.0).floor()) } else { "正在下载角色帧…".to_string() }
            }
            "ready" => format!("角色帧已下载（{}）", pet.as_ref().and_then(|p| p["assets"]["version"].as_str()).unwrap_or("")),
            "error" => "角色帧下载失败，点此重试".to_string(),
            _ => "下载角色帧（约 61 MB）".to_string(),
        };
        let pet_live = running && pet.is_some();
        if pet_shown != (pet_text.clone(), pet_live) {
            pet_frames.set_text(&pet_text);
            pet_frames.set_enabled(pet_live && matches!(pet_state, "missing" | "error"));
            pet_remove.set_enabled(pet_live && pet_state == "ready");
            pet_show.set_enabled(pet_live && pet_state != "downloading");
            pet_shown = (pet_text, pet_live);
        }
        let pet_on = pet.as_ref().and_then(|p| p["enabled"].as_bool()).unwrap_or(false);
        if pet_show.is_checked() != pet_on { pet_show.set_checked(pet_on); }
        let connected = status.as_ref().and_then(|s| s["controllers"].as_array().map(|c| !c.is_empty())).unwrap_or(false);
        let blocked = status.as_ref().and_then(|s| s["blocked"].as_array().map(|b| !b.is_empty())).unwrap_or(false);
        for (item, enabled) in [(&disconnect_item, running && connected), (&unblock_item, running && blocked)] {
            if item.is_enabled() != enabled { item.set_enabled(enabled); }
        }
        if pause_item.is_enabled() != v.paused.is_some() { pause_item.set_enabled(v.paused.is_some()); }
        let paused = v.paused.unwrap_or(false);
        if pause_item.is_checked() != paused { pause_item.set_checked(paused); }
        #[cfg(target_os = "macos")]
        {
            let (screen, input) = (privacy::screen(), privacy::input());
            if permissions_shown.0 != Some(screen) {
                screen_item.set_text(if screen { "屏幕录制：已允许" } else { "授予屏幕录制权限…（别人才能看到这台 Mac）" });
                screen_item.set_enabled(!screen);
                permissions_shown.0 = Some(screen);
            }
            if permissions_shown.1 != Some(input) {
                input_item.set_text(if input { "辅助功能：已允许" } else { "授予辅助功能权限…（别人才能控制这台 Mac）" });
                input_item.set_enabled(!input);
                permissions_shown.1 = Some(input);
            }
        }
    });
}
