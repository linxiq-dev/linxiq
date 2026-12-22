#![cfg_attr(windows, windows_subsystem = "windows")]
//! linxiq's remote screen window (one program for macOS, Windows and Linux). The account's
//! computers are listed in the tray's 远程桌面 menu; a click there makes the runtime start:
//!
//!   linxiq-view screen     one remote computer's screen, JSON lines:
//!     stdin   { "type": "init", "title", "deviceId", "platform", "iceServers", "localAddresses"?, "jitterMs"?, "trickle", "power" }   then { "type": "answer", "sdp" }
//!             { "type": "candidate", "candidate", "sdpMLineIndex" }    the remote computer's (trickle)
//!             { "type": "video-info", "displays", "display", "quality", "encoder", "hardwareEncoder" }  what the stream shows
//!             { "type": "state", "control": bool, "holder", "who"?, "agentStep"?, "text"? }  who controls the remote screen
//!             { "type": "notice", "text", "error"? }                  a result to show (锁定, 重启…)
//!             { "type": "error", "message" }                          shown in the window
//!             { "type": "cursor", "shape" }                           the remote cursor's shape (CSS name; "none")
//!             { "type": "clipboard", "kind", "data" }                 copied on the remote computer (dsh-screen clipdata.rs)
//!             { "type": "transfer", "direction", "name", "done", "total", "finished"?, "where"?, "error"? }  file transfer
//!             { "type": "files-offer", "offer", "files" }             files copied on the remote computer (download button)
//!             { "type": "files-downloaded", "paths" }                 put on this clipboard as files
//!     stdout  { "type": "offer", "sdp", "display"?, "quality" }        the offer (complete unless trickle), for this display and preset
//!             { "type": "candidate", "candidate", "sdpMLineIndex" }    this side's (trickle)
//!             { "type": "input", "data" }                              one input message (dsh-screen protocol)
//!             { "type": "control", "take": bool }                      the person asks to control / hand back
//!             { "type": "video", "display"? , "quality"? }             another display or preset: the runtime opens the video again
//!             { "type": "power", "action" }                            lock | logoff | restart | shutdown | sleep the remote computer
//!             { "type": "drop", "paths" }                              files dropped onto the window or picked (to the remote desktop)
//!             { "type": "files-get", "offer" }                         download the files copied on the remote computer
//!             { "type": "clipboard", "kind", "data" }                  this computer's copy, sent when the window gains
//!                                                                      focus while in control (only when it changed)
//!             { "type": "stats", ... } every 2 s, { "type": "error", "message" }
//!   Closing stdin closes the window; closing the window ends the process.
//!
//! The window's toolbar (bar.rs): a capsule floating at the top centre of the picture (接管, 画面, 键盘, 文件, 全屏,
//! 更多, 断开), out while the pointer is at the top edge there, folded into a small handle otherwise. Its choices are
//! remembered (prefs.rs).
//!
//!   linxiq-view signin     the account window: sign in, sign up, reset a password, sign out (signin.rs)
//!   linxiq-view browsers   the browsers window: the extension in each browser here (browsers.rs)
//!   linxiq-view banner     remote assistance above the other windows: a request to allow, who assists (banner.rs)
mod bar;
mod capture;
#[path = "../../../dsh-screen/src/clipdata.rs"]
mod clipdata;
mod gfx;
#[path = "../../../dsh-screen/src/keymap.rs"]
mod keymap;
mod keys;
mod local;
mod prefs;
mod signin;
mod browsers;
mod proxies;
mod conventions;
mod flows;
mod vault;
mod ssh;
mod services;
mod storage;
mod plugins;
mod add;
mod agents;
mod manage;
mod assist;
mod banner;
mod desktop;
mod panel_style;
#[path = "../../native-settings.rs"]
#[allow(dead_code)]
mod native_settings;
mod remote_pointer;
mod stream;
mod video;

use egui_winit::winit;
use gfx::Gfx;
use prefs::{Prefs, Scale};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use stream::{emit, Receiver};
use winit::application::ApplicationHandler;
use winit::dpi::{LogicalSize, PhysicalPosition};
use winit::event::{ElementState, MouseButton, MouseScrollDelta, StartCause, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop, EventLoopProxy};
use winit::keyboard::{ModifiersState, PhysicalKey};
use winit::window::{CursorIcon, Fullscreen, Window, WindowId, WindowLevel};

const MIN_VIEW_SIZE: LogicalSize<f64> = LogicalSize::new(420.0, 240.0);

enum Event {
    Line(Value),
    StdinClosed,
    Frame,
    Tick,
    Stats(u64, Value),
    /// A key the keyboard hook took (capture.rs, Windows): its KeyboardEvent.code, down or up.
    #[cfg_attr(not(windows), allow(dead_code))]
    Key(&'static str, bool),
    /// Something done off the window's thread to tell the person (a screenshot saved): text, failed.
    Notice(String, bool),
}

fn main() {
    let mode = std::env::args().nth(1).unwrap_or_default();
    #[cfg(target_os = "macos")]
    if mode == "move-browser-window" {
        let values: Result<Vec<i32>, _> = std::env::args().skip(2).map(|value| value.parse()).collect();
        let moved = values.ok().is_some_and(|values| mac_spaces::move_browser_window(&values));
        std::process::exit(if moved { 0 } else { 1 });
    }
    let event_loop = EventLoop::<Event>::with_user_event().build().expect("event loop");
    event_loop.set_control_flow(ControlFlow::Wait);
    let proxy = event_loop.create_proxy();
    let result = match mode.as_str() {
        "screen" => event_loop.run_app(&mut Screen::new(proxy, std::env::args().any(|arg| arg == "--standby"))),
        "desktop" => event_loop.run_app(&mut desktop::Desktop::new(proxy)),
        "banner" => event_loop.run_app(&mut banner::Banner::new(proxy)),
        _ => { eprintln!("Usage: linxiq-view screen | desktop | banner"); std::process::exit(2) }
    };
    if let Err(error) = result { eprintln!("{error}"); std::process::exit(1) }
}

#[cfg(target_os = "macos")]
mod mac_spaces;
mod verification;

/// The runtime's JSON lines, read on their own thread. `prestart` (the remote screen): the first init's receiver is
/// started here as soon as it arrives, and its answer and candidates are applied here too (marked `applied` for the
/// window's thread): that thread is still setting up the window and its graphics when they come.
fn read_stdin(proxy: EventLoopProxy<Event>, prestart: bool) {
    std::thread::spawn(move || {
        use std::io::BufRead;
        let mut prestart = prestart;
        let mut early: Option<(u64, stream::Signaling)> = None;
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            let Ok(mut value) = serde_json::from_str::<Value>(&line) else { continue };
            match value["type"].as_str() {
                Some("init") => { early = if prestart { prestart_receiver(&value, &proxy) } else { None }; prestart = false }
                Some(kind @ ("answer" | "candidate")) => if let Some((generation, signaling)) = &early {
                    if value["generation"].as_u64().is_none_or(|g| g == *generation) {
                        let applied = if kind == "answer" { value["sdp"].as_str().is_some_and(|sdp| signaling.answer(sdp).is_ok()) } else {
                            if let Some(candidate) = value["candidate"].as_str() { signaling.candidate(value["sdpMLineIndex"].as_u64().unwrap_or(0) as u32, candidate) }
                            true
                        };
                        if applied { value["applied"] = Value::Bool(true) }
                    }
                }
                _ => {}
            }
            if proxy.send_event(Event::Line(value)).is_err() { return }
        }
        let _ = proxy.send_event(Event::StdinClosed);
    });
}

/// The first init's receiver, started on the stdin thread: its offer goes out while the window and its graphics are
/// still being set up (about 80 ms on a Mac), and the window's thread takes it up when it reads that init.
struct Prestarted { generation: u64, receiver: Receiver, slot: Arc<Mutex<Option<video::Frame>>> }
static PRESTARTED: Mutex<Option<Prestarted>> = Mutex::new(None);

fn prestart_receiver(message: &Value, proxy: &EventLoopProxy<Event>) -> Option<(u64, stream::Signaling)> {
    gst::init().ok()?;
    let mut prefs = Prefs::load();
    if let Some(id) = message["deviceId"].as_str() { prefs.for_device(id) }
    let generation = message["generation"].as_u64().unwrap_or(0);
    let slot = Arc::new(Mutex::new(None));
    let (frames, proxy) = (slot.clone(), proxy.clone());
    let (display, quality) = (prefs.display.clone(), prefs.quality.clone());
    // Failing here, the window's thread starts it again and shows why.
    if let Ok(receiver) = Receiver::start(message, generation, move |frame| {
        *frames.lock().unwrap() = Some(frame);
        let _ = proxy.send_event(Event::Frame);
    }, move |sdp| emit(json!({ "type": "offer", "generation": generation, "sdp": sdp, "display": display, "quality": quality }))) {
        let signaling = receiver.signaling();
        *PRESTARTED.lock().unwrap() = Some(Prestarted { generation, receiver, slot });
        return Some((generation, signaling))
    }
    None
}

/// Bytes as people read them: 812 KB, 23.4 MB, 1.2 GB.
fn human(bytes: f64) -> String {
    if bytes >= 1e9 { format!("{:.1} GB", bytes / 1e9) } else if bytes >= 1e6 { format!("{:.1} MB", bytes / 1e6) } else { format!("{:.0} KB", (bytes / 1e3).max(if bytes > 0.0 { 1.0 } else { 0.0 })) }
}

// ---- remote screen ------------------------------------------------------------------------

/// One file transfer, for the 文件传输 panel.
struct Transfer {
    up: bool,
    name: String,
    done: f64,
    total: f64,
    /// Where it went, once finished.
    finished: Option<String>,
    error: Option<String>,
}

/// A line under the menu bar for a while: a result, a failure.
struct Notice { text: String, error: bool, until: Instant }

/// What the toolbar asks of the window, done once the frame is drawn (the toolbar itself does not hold the window).
enum WindowOp {
    ToggleFullscreen,
    OnTop(bool),
}

struct Screen {
    /// None only in the look review (bar.rs ui_preview), where no event loop runs.
    proxy: Option<EventLoopProxy<Event>>,
    gfx: Option<Gfx>,
    video: Option<video::Video>,
    receiver: Option<Receiver>,
    slot: Arc<Mutex<Option<video::Frame>>>,
    title: String,
    device_id: String,
    remote_platform: String,
    control: bool,
    input_ready: bool,
    can_control: bool,
    file_exchange: bool,
    /// Who holds the remote screen: "me", "person" (another one: `who`), "agent" (its step) or "none".
    holder: String,
    who: Option<String>,
    agent_step: Option<String>,
    assistance: Value,
    verification: verification::Verification,
    takeover_blocked: bool,
    /// Connecting, switching display or quality, reconnecting: shown until the picture is back.
    phase: String,
    phase_frames: u64,
    error: Option<String>,
    stats: Value,
    shown: u64,
    generation: u64,
    first_presented: bool,
    first_dequeued: bool,
    upload_base_ns: u64,
    shown_base: u64,
    last_tick: (Instant, u64, u64, u64),
    fps: f64,
    kbps: f64,
    audio_kbps: f64,
    cursor: Option<PhysicalPosition<f64>>,
    /// Keys sent to the remote computer and held there.
    keys: HashSet<String>,
    /// Keys held here (for the window's own Ctrl+Alt shortcuts), and the shortcut keys not sent.
    held: HashSet<String>,
    modifiers: ModifiersState,
    swallowed: HashSet<String>,
    buttons: HashSet<&'static str>,
    scroll: (f64, f64),
    sized: bool,
    cmd_as_ctrl: bool,
    focused: bool,
    /// The remote cursor's shape (dsh-screen's CSS name), shown by this window's own pointer over the picture.
    remote_cursor: String,
    /// Where the remote pointer is and its picture, for a picture without a cursor (remote_pointer.rs).
    remote: remote_pointer::RemotePointer,
    /// The fingerprint of the clipboard content last sent to or received from the remote computer.
    clipboard: Arc<Mutex<u64>>,
    transfers: Vec<Transfer>,
    /// Files copied on the remote computer: (offer id, what to call them).
    offer: Option<(String, String)>,
    notices: Vec<Notice>,
    prefs: Prefs,
    /// What the 电脑 menu can do there (lock, logoff, restart, shutdown, sleep).
    power: Vec<String>,
    /// The remote displays and the one shown, the quality preset in use, the remote encoder.
    displays: Vec<Value>,
    display: Option<String>,
    quality: String,
    encoder: Option<String>,
    hardware_encoder: bool,
    // The menu bar and its panels (bar.rs).
    files_open: bool,
    help_open: bool,
    confirm: Option<&'static str>,
    /// The toolbar stays out until then (the pointer left it a moment ago, its handle was clicked, Ctrl+Alt+M).
    bar_until: Option<Instant>,
    bar_hovered: bool,
    handle_hovered: bool,
    /// The toolbar's last width: the top edge over it brings it out.
    bar_width: f32,
    window_ops: Vec<WindowOp>,
    want_screenshot: bool,
    /// egui asked to draw again then (the bar folding away).
    wake_at: Option<Instant>,
    quit: bool,
    /// A standby window not yet given its computer (Screen::new).
    hidden: bool,
    /// The video's packets lost as last reported, and when more were last lost (the jitter buffer's hold, adapt_latency).
    lost: (i64, Option<Instant>),
}

impl Screen {
    /// `standby`: started ahead by the runtime (viewer.js), the window made but hidden (the hardware decoder warmed, as
    /// in any window), until the runtime gives it a computer to show (its first title, init or focus).
    fn new(proxy: EventLoopProxy<Event>, standby: bool) -> Self {
        read_stdin(proxy.clone(), true);
        // GStreamer loads its registry while the window opens and the link is set up, then the plugins the offer needs:
        // webrtcbin loads them as it makes the offer otherwise (about 50 ms of loading libraries on a Mac). Then the
        // hardware decoder's first session (70–100 ms): made at the offer, it was still being made when the first
        // keyframe came (40–70 ms more to the picture), the link set up first taking some 300 ms.
        std::thread::spawn(move || { if gst::init().is_ok() { stream::preload(); stream::warm_decoder() } });
        {
            let proxy = proxy.clone();
            std::thread::spawn(move || loop { std::thread::sleep(Duration::from_secs(2)); if proxy.send_event(Event::Tick).is_err() { return } });
        }
        Screen::blank(Some(proxy), Prefs::load(), standby)
    }

    fn blank(proxy: Option<EventLoopProxy<Event>>, prefs: Prefs, standby: bool) -> Self {
        Screen { proxy, gfx: None, video: None, receiver: None, slot: Arc::new(Mutex::new(None)), title: "远程桌面".into(), device_id: String::new(), remote_platform: String::new(),
            control: false, input_ready: false, can_control: true, file_exchange: true, holder: "none".into(), who: None, agent_step: None, assistance: Value::Null, verification: Default::default(), takeover_blocked: false, phase: "正在连接…".into(), phase_frames: 0, error: None, stats: json!({}), shown: 0, generation: 0, first_presented: false, first_dequeued: false, upload_base_ns: 0, shown_base: 0,
            last_tick: (Instant::now(), 0, 0, 0), fps: 0.0, kbps: 0.0, audio_kbps: 0.0,
            cursor: None, keys: HashSet::new(), held: HashSet::new(), modifiers: ModifiersState::empty(), swallowed: HashSet::new(), buttons: HashSet::new(), scroll: (0.0, 0.0), sized: false, cmd_as_ctrl: false,
            focused: true, remote_cursor: "default".into(), remote: Default::default(), clipboard: Arc::new(Mutex::new(0)), transfers: Vec::new(), offer: None, notices: Vec::new(),
            prefs, power: Vec::new(), displays: Vec::new(), display: None, quality: "balanced".into(), encoder: None, hardware_encoder: false,
            files_open: false, help_open: false, confirm: None, bar_until: None, bar_hovered: false, handle_hovered: false, bar_width: 0.0, window_ops: Vec::new(), want_screenshot: false, wake_at: None, quit: false, hidden: standby, lost: (0, None) }
    }

    /// A standby window given its computer: shown and brought forward, and its keyboard taken while it has focus.
    fn reveal(&mut self) {
        self.hidden = false;
        if let Some(gfx) = &self.gfx {
            if let Some(proxy) = &self.proxy { capture::install(proxy.clone()) }
            gfx.window.set_visible(true);
            gfx.window.focus_window();
            gfx.window.request_redraw();
        }
    }

    fn line(&mut self, message: Value) {
        if self.hidden && matches!(message["type"].as_str(), Some("title" | "init" | "focus")) { self.reveal() }
        match message["type"].as_str() {
            Some("focus") => {
                if let Some(gfx) = &self.gfx {
                    gfx.window.set_minimized(false);
                    gfx.window.focus_window();
                }
            }
            Some("init") => {
                self.input_ready = false;
                self.title = message["title"].as_str().unwrap_or("远程桌面").to_string();
                self.remote_platform = message["platform"].as_str().unwrap_or("").to_string();
                self.can_control = message["canControl"].as_bool().unwrap_or(true);
                self.file_exchange = message["fileExchange"].as_bool().unwrap_or(true);
                self.remote.enabled = message["pointer"] == true;
                if let Some(id) = message["deviceId"].as_str().filter(|id| *id != self.device_id) {
                    self.device_id = id.to_string();
                    self.prefs.for_device(id);
                    self.quality = self.prefs.quality.clone();
                }
                self.power = message["power"].as_array().map(|list| list.iter().filter_map(|a| a.as_str().map(String::from)).collect()).unwrap_or_default();
                // A Mac's ⌘ shortcuts are Ctrl shortcuts on Windows and Linux.
                self.cmd_as_ctrl = cfg!(target_os = "macos") && !self.remote_platform.is_empty() && self.remote_platform != "darwin";
                if let Some(gfx) = &self.gfx { gfx.window.set_title(&format!("{} · 灵栖远程", self.title)) }
                if let Err(error) = gst::init() { self.fail(format!("GStreamer: {error}")); return }
                // Again (the remote stream restarted: its screen moved to another Windows session, or another display or
                // preset was chosen): a new receiver.
                self.stop_receiver();
                self.error = None;
                if self.phase.is_empty() { self.set_phase("正在连接…") }
                let generation = message["generation"].as_u64().unwrap_or(0);
                self.generation = generation;
                self.first_presented = false;
                self.first_dequeued = false;
                self.shown_base = self.shown;
                self.last_tick = (Instant::now(), 0, 0, 0);
                if let Some(video) = &mut self.video { video.pending = None; self.upload_base_ns = video.upload_ns }
                let prestarted = PRESTARTED.lock().unwrap().take().filter(|prestarted| prestarted.generation == generation);
                let started = if let Some(Prestarted { receiver, slot, .. }) = prestarted {
                    self.slot = slot;
                    Ok(receiver)
                } else {
                    self.slot = Arc::new(Mutex::new(None));
                    let slot = self.slot.clone();
                    let proxy = self.proxy.clone();
                    let (display, quality) = (self.prefs.display.clone(), self.prefs.quality.clone());
                    Receiver::start(&message, generation, move |frame| {
                        *slot.lock().unwrap() = Some(frame);
                        if let Some(proxy) = &proxy { let _ = proxy.send_event(Event::Frame); }
                    }, move |sdp| emit(json!({ "type": "offer", "generation": generation, "sdp": sdp, "display": display, "quality": quality })))
                };
                match started {
                    Ok(receiver) => { receiver.set_muted(self.prefs.muted); self.receiver = Some(receiver) }
                    Err(error) => self.fail(format!("{error:#}")),
                }
            }
            Some("answer") => {
                if message["generation"].as_u64().is_some_and(|g| g != self.generation) { return }
                if let (Some(receiver), Some(sdp)) = (&self.receiver, message["sdp"].as_str()) {
                    if message["applied"] != true { if let Err(error) = receiver.answer(sdp) { self.fail(format!("{error:#}")) } }
                    if self.phase == "正在连接…" { self.set_phase("正在建立画面…") }
                }
            }
            Some("title") => {
                self.title = message["title"].as_str().unwrap_or("远程桌面").to_string();
                if let Some(gfx) = &self.gfx { gfx.window.set_title(&format!("{} · 灵栖远程", self.title)) }
            }
            Some("candidate") => {
                if message["generation"].as_u64().is_some_and(|g| g != self.generation) || message["applied"] == true { return }
                if let (Some(receiver), Some(candidate)) = (&self.receiver, message["candidate"].as_str()) { receiver.candidate(message["sdpMLineIndex"].as_u64().unwrap_or(0) as u32, candidate) }
            }
            Some("video-info") => {
                self.displays = message["displays"].as_array().cloned().unwrap_or_default();
                self.display = message["display"].as_str().map(String::from);
                self.quality = message["quality"].as_str().unwrap_or("balanced").to_string();
                self.encoder = message["encoder"].as_str().map(String::from);
                self.hardware_encoder = message["hardwareEncoder"] == true;
            }
            Some("input-ready") if message["generation"].as_u64() == Some(self.generation) => {
                self.input_ready = true;
            }
            Some("verification") => {
                if self.verification.update(&message["request"]) { self.release_all(); }
                self.sync_capture();
                self.redraw();
            }
            Some("verification-error") => { self.verification.failed(&message); self.redraw(); }
            Some("state") => {
                let control = message["control"].as_bool() == Some(true);
                if self.control && !control { self.release_all() }
                let gained = control && !self.control;
                self.control = control;
                self.holder = message["holder"].as_str().unwrap_or(if control { "me" } else { "none" }).to_string();
                self.who = message["who"].as_str().map(String::from);
                self.agent_step = message["agentStep"].as_str().map(String::from);
                self.assistance = message["assistance"].clone();
                self.takeover_blocked = message["takeoverBlocked"] == true;
                // Taking control is coming back to this window: the copy made here before goes along.
                if gained { self.send_clipboard() }
                self.sync_capture();
                self.apply_cursor();
                // The runtime's lines while the video opens again (switching, reconnecting).
                if let Some(text) = message["text"].as_str().filter(|t| t.starts_with("正在") || t.starts_with("画面中断")) { self.set_phase(text) }
            }
            Some("notice") => self.notice(message["text"].as_str().unwrap_or(""), message["error"] == true),
            Some("error") => self.error = message["message"].as_str().map(String::from),
            Some("cursor") => { self.remote_cursor = message["shape"].as_str().unwrap_or("default").to_string(); self.remote.shape(&message); self.apply_cursor(); self.redraw(); return }
            Some("pointer") => { if self.remote.position(&message) { self.redraw() } return }
            Some("transfer") => self.transfer(&message),
            Some("files-offer") => {
                let files = message["files"].as_array().cloned().unwrap_or_default();
                let size: f64 = files.iter().filter_map(|f| f["size"].as_f64()).sum();
                let label = match files.as_slice() {
                    [one] => format!("{}（{}）", one["name"].as_str().unwrap_or("文件"), human(size)),
                    many => format!("{} 项（{}）", many.len(), human(size)),
                };
                self.offer = message["offer"].as_str().map(|offer| (offer.to_string(), label));
            }
            // Downloaded: on this clipboard as files, to paste in Finder or Explorer.
            Some("files-downloaded") => {
                let paths: Vec<String> = message["paths"].as_array().map(|list| list.iter().filter_map(|p| p.as_str().map(String::from)).collect()).unwrap_or_default();
                let last = self.clipboard.clone();
                std::thread::spawn(move || {
                    *last.lock().unwrap() = clipdata::fingerprint("files", &paths.join("\n"));
                    if let Err(error) = clipdata::write_files(&paths) { emit(json!({ "type": "error", "message": format!("clipboard: {error}") })) }
                });
                return;
            }
            // Copied on the remote computer: onto this clipboard (a picture is decoded off this thread), unless the
            // person turned the clipboard off in the 工具 menu.
            Some("clipboard") => {
                if !self.file_exchange || !self.prefs.clipboard { return }
                let (kind, data, last) = (message["kind"].as_str().unwrap_or("").to_string(), message["data"].as_str().unwrap_or("").to_string(), self.clipboard.clone());
                std::thread::spawn(move || {
                    *last.lock().unwrap() = clipdata::fingerprint(&kind, &data);
                    if let Err(error) = clipdata::write(&kind, &data) { emit(json!({ "type": "error", "message": format!("clipboard: {error}") })) }
                });
                return;
            }
            _ => {}
        }
        self.redraw();
    }

    fn fail(&mut self, message: String) {
        emit(json!({ "type": "error", "message": message }));
        self.error = Some(message);
    }

    fn set_phase(&mut self, text: &str) { self.phase = text.to_string(); self.phase_frames = self.shown }

    fn notice(&mut self, text: &str, error: bool) {
        if text.is_empty() { return }
        self.notices.retain(|n| n.text != text);
        self.notices.push(Notice { text: text.to_string(), error, until: Instant::now() + Duration::from_secs(if error { 10 } else { 6 }) });
        if self.notices.len() > 4 { self.notices.remove(0); }
        self.redraw();
    }

    fn redraw(&self) { if let Some(gfx) = self.gfx.as_ref().filter(|_| !self.hidden) { gfx.window.request_redraw() } }

    fn send(&self, data: Value) { emit(json!({ "type": "input", "data": data.to_string() })) }

    /// The pointer as a fraction of the picture, when it is over the picture.
    fn point(&self) -> Option<(f64, f64)> {
        let video = self.video.as_ref()?;
        let (cursor, (x, y, w, h)) = (self.cursor?, video.rect?);
        if cursor.y < f64::from(video.top_inset) { return None }
        let (fx, fy) = ((cursor.x - x as f64) / w as f64, (cursor.y - y as f64) / h as f64);
        ((0.0..=1.0).contains(&fx) && (0.0..=1.0).contains(&fy)).then_some((fx, fy))
    }

    fn over_toolbar(&self) -> bool { self.gfx.as_ref().is_some_and(|g| g.egui.egui_ctx().is_pointer_over_egui()) }

    /// Everything still held goes up (focus lost, control withdrawn), so nothing sticks there.
    fn release_all(&mut self) {
        for code in std::mem::take(&mut self.keys) { self.send(json!({ "t": "k", "c": code, "d": 0 })) }
        let (x, y) = self.point().unwrap_or((0.5, 0.5));
        for button in std::mem::take(&mut self.buttons) { self.send(json!({ "t": "b", "b": button, "d": 0, "x": x, "y": y })) }
    }

    fn input(&mut self, event: &WindowEvent) {
        if !self.control || self.receiver.is_none() { return }
        match event {
            WindowEvent::CursorMoved { .. } => if let Some((x, y)) = self.point() { self.remote.moved_here(x, y); self.send(json!({ "t": "m", "x": x, "y": y })) },
            WindowEvent::MouseInput { state, button, .. } => {
                let name = match button { MouseButton::Left => "l", MouseButton::Right => "r", MouseButton::Middle => "m", MouseButton::Back => "x1", MouseButton::Forward => "x2", _ => return };
                let down = *state == ElementState::Pressed;
                if down && (self.over_toolbar() || self.confirm.is_some()) { return }
                let Some((x, y)) = self.point().or(if down { None } else { Some((0.5, 0.5)) }) else { return };
                if down { self.buttons.insert(name); } else if !self.buttons.remove(name) { return }
                self.send(json!({ "t": "b", "b": name, "d": if down { 1 } else { 0 }, "x": x, "y": y }));
            }
            WindowEvent::MouseWheel { delta, .. } => {
                if self.point().is_none() || self.over_toolbar() { return }
                // Wheel units of 1/120 notch (Windows' WHEEL_DELTA): a high-resolution wheel's or a trackpad's
                // small steps go as they are, so scrolling there is as smooth as here.
                let (dx, dy) = match delta {
                    MouseScrollDelta::LineDelta(x, y) => (-*x as f64 * 120.0, -*y as f64 * 120.0),
                    MouseScrollDelta::PixelDelta(p) => { let s = self.gfx.as_ref().map(|g| g.window.scale_factor()).unwrap_or(1.0); (-p.x / s * 3.0, -p.y / s * 3.0) }
                };
                self.scroll.0 += dx;
                self.scroll.1 += dy;
                let whole = |v: &mut f64| { let n = v.trunc(); *v -= n; n };
                let (sx, sy) = (whole(&mut self.scroll.0), whole(&mut self.scroll.1));
                if sx != 0.0 || sy != 0.0 { self.send(json!({ "t": "w", "dx": sx, "dy": sy })) }
            }
            WindowEvent::Focused(false) => self.release_all(),
            _ => {}
        }
    }

    /// A key here (the window's key events, or the keyboard hook on Windows): the window's own Ctrl+Alt shortcuts
    /// first, everything else to the remote computer while in control.
    fn on_key(&mut self, name: String, down: bool) {
        let name = if self.cmd_as_ctrl { name.replace("Meta", "Control") } else { name };
        if down {
            if !self.held.insert(name.clone()) { return; }
        } else { self.held.remove(&name); }
        if down && self.shortcut(&name) { self.swallowed.insert(name); return }
        if !down && self.swallowed.remove(&name) { return }
        self.key(name, down);
    }

    /// Ctrl+Alt with H (take or hand back control), ← → (the remote displays), End (Ctrl+Alt+Del there), Enter (full
    /// screen) or M (the menu bar). True when the key was one of them (it is not sent).
    fn shortcut(&mut self, name: &str) -> bool {
        let held = |a: &str, b: &str| self.held.contains(a) || self.held.contains(b);
        if !(self.modifiers.control_key() || held("ControlLeft", "ControlRight")) ||
            !(self.modifiers.alt_key() || held("AltLeft", "AltRight")) { return false }
        match name {
            "KeyH" => self.toggle_control(),
            "ArrowRight" => self.next_display(1),
            "ArrowLeft" => self.next_display(-1),
            "End" => if self.control && self.remote_platform == "win32" { self.send(json!({ "t": "sas" })) },
            "Enter" | "NumpadEnter" => self.toggle_fullscreen(),
            "KeyM" => { self.bar_until = Some(Instant::now() + Duration::from_secs(3)); self.redraw() }
            _ => return false,
        }
        true
    }

    /// One key down or up for the remote computer. A held key's repeats are not sent: the remote computer repeats
    /// it itself.
    fn key(&mut self, name: String, down: bool) {
        if !self.control || self.receiver.is_none() { return }
        if down { if !self.keys.insert(name.clone()) { return } } else if !self.keys.remove(&name) { return }
        self.send(json!({ "t": "k", "c": name, "d": if down { 1 } else { 0 } }));
    }

    /// A key combination from the 键盘 menu: down in order, up in reverse.
    fn combo(&mut self, codes: &[&str]) {
        if !self.control || self.receiver.is_none() { return }
        for code in codes { self.send(json!({ "t": "k", "c": code, "d": 1 })) }
        for code in codes.iter().rev() { self.send(json!({ "t": "k", "c": code, "d": 0 })) }
    }

    fn wants_takeover(&self) -> bool {
        !self.control || self.assistance["phase"] == "pending"
    }

    fn can_toggle_control(&self) -> bool {
        if !self.can_control || self.assistance["claiming"] == true { return false; }
        match self.assistance["phase"].as_str() {
            Some("pending") => self.assistance["canClaim"] == true,
            Some("preparing") => false,
            Some("claimed") => self.control,
            _ => self.control || !self.takeover_blocked,
        }
    }

    fn toggle_control(&mut self) {
        if !self.can_toggle_control() { return; }
        let take = self.wants_takeover();
        let assistance = if self.assistance["id"].is_string() {
            json!({"id": self.assistance["id"], "revision": self.assistance["revision"]})
        } else { Value::Null };
        if !take { self.release_all(); }
        emit(json!({"type":"control", "take":take, "assistance":assistance}));
    }

    fn toggle_fullscreen(&self) {
        if let Some(gfx) = &self.gfx { let full = gfx.window.fullscreen().is_some(); gfx.window.set_fullscreen(if full { None } else { Some(Fullscreen::Borderless(None)) }) }
    }

    fn set_display(&mut self, id: &str) {
        if self.display.as_deref() == Some(id) { return }
        self.prefs.display = Some(id.to_string());
        self.prefs.save();
        self.display = Some(id.to_string());
        self.set_phase("正在切换显示器…");
        emit(json!({ "type": "video", "display": id }));
    }

    /// The next (or previous) remote display.
    fn next_display(&mut self, step: i64) {
        let ids: Vec<String> = self.displays.iter().filter_map(|d| d["id"].as_str().map(String::from)).collect();
        if ids.len() < 2 { return }
        let at = self.display.as_ref().and_then(|d| ids.iter().position(|id| id == d)).unwrap_or(0) as i64;
        let next = ids[(at + step).rem_euclid(ids.len() as i64) as usize].clone();
        self.set_display(&next);
    }

    fn set_quality(&mut self, quality: &str) {
        if self.quality == quality { return }
        self.prefs.quality = quality.to_string();
        self.prefs.save();
        self.quality = quality.to_string();
        self.set_phase("正在切换画质…");
        emit(json!({ "type": "video", "quality": quality }));
    }

    /// This computer's clipboard to the remote computer, when it changed since last sent or received: what the
    /// person copied here before coming back to this window is there to paste. Read off this thread.
    fn send_clipboard(&self) {
        if !self.file_exchange || !self.control || self.receiver.is_none() || !self.prefs.clipboard { return }
        let last = self.clipboard.clone();
        std::thread::spawn(move || {
            let Some(content) = clipdata::read(true) else { return };
            let fingerprint = content.fingerprint();
            let mut seen = last.lock().unwrap();
            if *seen == fingerprint { return }
            *seen = fingerprint;
            drop(seen);
            emit(json!({ "type": "clipboard", "kind": content.kind, "data": content.data }));
        });
    }

    /// A file transfer's progress, end or failure, in the 文件传输 list (the latest one also under the menu bar).
    fn transfer(&mut self, message: &Value) {
        let (up, name) = (message["direction"] == "up", message["name"].as_str().unwrap_or("").to_string());
        if name.is_empty() {
            if let Some(error) = message["error"].as_str() { self.notice(error, true) }
            return;
        }
        let at = self.transfers.iter().position(|t| t.up == up && t.name == name && t.finished.is_none() && t.error.is_none());
        let index = at.unwrap_or_else(|| { self.transfers.push(Transfer { up, name, done: 0.0, total: 0.0, finished: None, error: None }); self.transfers.len() - 1 });
        let entry = &mut self.transfers[index];
        entry.done = message["done"].as_f64().unwrap_or(entry.done);
        entry.total = message["total"].as_f64().unwrap_or(entry.total);
        if let Some(error) = message["error"].as_str() { entry.error = Some(error.to_string()) }
        else if message["finished"] == true { entry.finished = Some(message["where"].as_str().unwrap_or("").to_string()) }
        let (finished, failed) = (entry.finished.clone(), entry.error.clone());
        let label = format!("{} {}", if up { "上传" } else { "下载" }, entry.name);
        if let Some(error) = failed { self.notice(&format!("{label}失败：{error}"), true) }
        else if let Some(place) = finished { self.notice(&format!("{label} 完成，已到{place}"), false) }
        if self.transfers.len() > 30 { self.transfers.remove(0); }
    }

    /// The person's files (the 选择文件 button): picked in the system's dialog off this thread, then sent like a drop.
    fn pick_and_send(&self) {
        std::thread::spawn(|| {
            let paths = local::pick_files();
            if !paths.is_empty() { emit(json!({ "type": "drop", "paths": paths })) }
        });
    }

    fn screenshot(&mut self) {
        let Some(frame) = self.video.as_ref().and_then(|v| v.last.as_ref()) else { self.notice("还没有画面，稍后再截", true); return };
        let (width, height, rgb, title, proxy) = (frame.width, frame.height, frame.rgb(), self.title.clone(), self.proxy.clone());
        std::thread::spawn(move || {
            let event = match local::save_screenshot(&title, width, height, &rgb) {
                Ok(path) => Event::Notice(format!("截图已保存：{}", path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()), false),
                Err(error) => Event::Notice(format!("截图没有保存：{error}"), true),
            };
            if let Some(proxy) = proxy { let _ = proxy.send_event(event); }
        });
    }

    /// The keyboard hook takes the keyboard while this window has focus and controls the remote computer, unless the
    /// person turned 发送系统快捷键 off.
    fn sync_capture(&self) { capture::set_active(!self.verification.visible() && self.focused && self.control && self.receiver.is_some() && self.prefs.system_keys) }

    /// Over the picture, while in control, this window's pointer takes the remote cursor's shape.
    fn apply_cursor(&self) {
        let Some(gfx) = &self.gfx else { return };
        let over = self.control && self.point().is_some() && !self.over_toolbar();
        let shape = if over { self.remote_cursor.as_str() } else { "default" };
        gfx.window.set_cursor_visible(shape != "none");
        // An application's own cursor there: its picture.
        if shape == "custom" { if let Some(cursor) = self.remote.custom() { gfx.window.set_cursor(cursor); return } }
        gfx.window.set_cursor(match shape {
            "text" => CursorIcon::Text, "pointer" => CursorIcon::Pointer, "wait" => CursorIcon::Wait, "progress" => CursorIcon::Progress,
            "crosshair" => CursorIcon::Crosshair, "ew-resize" => CursorIcon::EwResize, "ns-resize" => CursorIcon::NsResize,
            "nwse-resize" => CursorIcon::NwseResize, "nesw-resize" => CursorIcon::NeswResize, "move" => CursorIcon::Move,
            "not-allowed" => CursorIcon::NotAllowed, "help" => CursorIcon::Help, _ => CursorIcon::Default,
        });
    }

    /// The remote pointer over the picture (remote_pointer.rs), once there is a picture.
    /// The remote pointer over the picture: `picture` is where the picture is in the window and its own size, taken
    /// before the frame is drawn (the video is out of `self` meanwhile).
    pub(crate) fn paint_pointer(&mut self, ctx: &egui::Context, picture: Option<((f32, f32, f32, f32), (u32, u32))>) {
        if !self.first_presented { return }
        let Some((rect, frame)) = picture else { return };
        self.remote.paint(ctx, rect, frame, self.control);
    }

    fn stop_receiver(&mut self) {
        self.slot.lock().unwrap().take();
        if let Some(video) = &mut self.video { video.pending = None; video.last = None }
        if let Some(receiver) = self.receiver.take() { receiver.stop() }
        self.slot.lock().unwrap().take();
    }

    fn tick(&mut self) {
        let now = Instant::now();
        let before = self.notices.len();
        self.notices.retain(|n| n.until > now);
        if self.notices.len() != before { self.redraw() }
        let Some(receiver) = &self.receiver else { return };
        let load = |c: &std::sync::atomic::AtomicU64| c.load(std::sync::atomic::Ordering::Relaxed);
        let (frames, bytes, audio) = (load(&receiver.counters.frames), load(&receiver.counters.bytes), load(&receiver.counters.audio_bytes));
        let (at, f0, b0, a0) = self.last_tick;
        let seconds = at.elapsed().as_secs_f64().max(0.001);
        self.fps = frames.saturating_sub(f0) as f64 / seconds;
        self.kbps = bytes.saturating_sub(b0) as f64 * 8.0 / 1000.0 / seconds;
        self.audio_kbps = audio.saturating_sub(a0) as f64 * 8.0 / 1000.0 / seconds;
        self.last_tick = (now, frames, bytes, audio);
        let (proxy, generation) = (self.proxy.clone(), self.generation);
        receiver.stats(move |stats| { if let Some(proxy) = &proxy { let _ = proxy.send_event(Event::Stats(generation, stats)); } });
    }

    fn report(&mut self, stats: Value) {
        // The jitter buffer holds what the network asks now: its jitter, and the round trip after recent losses. Losses
        // are those the receiver reports and those the jitter buffer gave up on itself (lost or late: it saw them when
        // the report did not, packets that came too late for its hold); the round trip, when webrtcbin has none, that
        // of the retransmissions.
        let buffer = &stats["jitterBuffer"];
        let lost = stats["packetsLost"].as_i64().unwrap_or(0).max(buffer["lost"].as_i64().unwrap_or(0) + buffer["late"].as_i64().unwrap_or(0));
        if lost > self.lost.0 { self.lost.1 = Some(Instant::now()) }
        self.lost.0 = lost;
        let lost_lately = self.lost.1.is_some_and(|at| at.elapsed() < Duration::from_secs(10));
        let rtt = stats["rttMs"].as_f64().or_else(|| stats["pairRttMs"].as_f64()).or_else(|| buffer["rtxRttMs"].as_f64().filter(|ms| *ms > 0.0));
        let held = match (self.receiver.as_ref(), stats["jitterMs"].as_f64()) {
            (Some(receiver), Some(jitter)) if stats["connection"] == "connected" => { receiver.adapt_latency(jitter, rtt, lost_lately); Some(receiver.latency_ms()) }
            (Some(receiver), _) => Some(receiver.latency_ms()),
            _ => None,
        };
        let receiver = self.receiver.as_ref();
        let size = self.video.as_ref().and_then(|v| v.size());
        let average_us = |ns: u64, count: u64| (count > 0).then(|| ns as f64 / (count as f64 * 1000.0));
        let mut out = json!({ "type": "stats", "generation": self.generation, "generationFramesShown": self.shown - self.shown_base,
            "planePrepareUs": receiver.and_then(|r| average_us(r.counters.plane_ns.load(std::sync::atomic::Ordering::Relaxed), r.counters.frames.load(std::sync::atomic::Ordering::Relaxed))),
            "uploadSubmitUs": self.video.as_ref().and_then(|v| average_us(v.upload_ns - self.upload_base_ns, self.shown - self.shown_base)), "fps": (self.fps * 10.0).round() / 10.0, "kbps": self.kbps.round(), "framesShown": self.shown,
            "decoder": receiver.map(|r| r.decoder.lock().unwrap().clone()), "width": size.map(|s| s.0), "height": size.map(|s| s.1),
            "firstFrameMs": receiver.and_then(|r| r.first_frame.lock().unwrap().map(|d| d.as_millis() as u64)),
            "renderer": self.gfx.as_ref().map(|g| g.backend.clone()), "control": self.control,
            "audioBytes": receiver.map(|r| r.counters.audio_bytes.load(std::sync::atomic::Ordering::Relaxed)), "muted": self.prefs.muted,
            "quality": self.quality, "display": self.display, "scale": self.prefs.scale.name(), "jitterBufferMs": held });
        if let (Some(target), Some(source)) = (out.as_object_mut(), stats.as_object()) { for (k, v) in source { target.insert(k.clone(), v.clone()); } }
        // The picture is back (connected, and frames since the phase began).
        if stats["connection"] == "connected" && self.shown > self.phase_frames { self.phase.clear() }
        self.stats = out.clone();
        emit(out);
        self.redraw();
    }

    fn render(&mut self) {
        let (Some(mut gfx), Some(mut video)) = (self.gfx.take(), self.video.take()) else { return };
        let size = (gfx.config.width, gfx.config.height);
        let window = gfx.window.clone();
        let full = window.fullscreen().is_some();
        // The toolbar floats over the picture and folds away; pinned in a window, the picture starts below it.
        let top_inset = if full || !self.prefs.pinned { 0 } else {
            (f64::from(bar::PINNED_INSET * gfx.egui.egui_ctx().zoom_factor()) * window.scale_factor()).round() as u32
        };
        if video.top_inset != top_inset { video.top_inset = top_inset; video.fit(size); }
        let next = self.slot.lock().unwrap().take();
        if let Some(frame) = next {
            if !self.first_dequeued {
                self.first_dequeued = true;
                emit(json!({ "type": "milestone", "stage": "windowFrame", "generation": self.generation }));
            }
            let resized = video.size() != Some((frame.width, frame.height));
            video.pending = Some(frame);
            if resized || video.rect.is_none() { video.fit(size) }
        }
        // The 屏幕 menu's scaling.
        if video.scale != self.prefs.scale { video.scale = self.prefs.scale; video.fit(size) }
        let submitted = video.submitted;
        let picture = video.rect.zip(video.size());
        let repaint = gfx.render(&mut video, |ui| { self.paint_pointer(ui.ctx(), picture); self.draw_ui(ui.ctx(), full) });
        for op in std::mem::take(&mut self.window_ops) {
            match op {
                WindowOp::ToggleFullscreen => window.set_fullscreen(if window.fullscreen().is_some() { None } else { Some(Fullscreen::Borderless(None)) }),
                WindowOp::OnTop(on) => window.set_window_level(if on { WindowLevel::AlwaysOnTop } else { WindowLevel::Normal }),
            }
        }
        if video.submitted > submitted {
            self.shown += 1;
            if !self.first_presented {
                self.first_presented = true;
                self.phase.clear();
                // The toolbar stays out a moment once the picture is there, so the person sees where it lives.
                self.bar_until = Some(Instant::now() + Duration::from_secs(3));
                emit(json!({ "type": "milestone", "stage": "presented", "generation": self.generation }));
                // Submit into the existing surface before a resize can invalidate the first drawable.
                if !self.sized {
                    self.sized = true;
                    if let (Some(monitor), Some((w, h))) = (window.current_monitor(), video.size()) {
                        let m = monitor.size();
                        let height = (m.height as f64 * 0.85 - f64::from(top_inset)).max(1.0);
                        let scale = (m.width as f64 * 0.85 / w as f64).min(height / h as f64).min(1.0);
                        // Programmatic first-frame sizing can bypass the OS minimum on macOS.
                        // Keep room for takeover even when the encoded picture is very small.
                        let min = MIN_VIEW_SIZE.to_physical::<u32>(window.scale_factor());
                        let width = ((w as f64 * scale) as u32).max(min.width).min(m.width);
                        let height = ((h as f64 * scale) as u32 + top_inset).max(min.height).min(m.height);
                        let _ = window.request_inner_size(winit::dpi::PhysicalSize::new(width, height));
                    }
                }
                window.request_redraw();
            }
        }
        gfx.follow(repaint);
        self.wake_at = repaint.filter(|d| !d.is_zero() && *d < Duration::from_secs(30)).map(|d| Instant::now() + d);
        self.gfx = Some(gfx);
        self.video = Some(video);
        if std::mem::take(&mut self.want_screenshot) { self.screenshot() }
        self.apply_cursor();
    }
}

impl ApplicationHandler<Event> for Screen {
    fn resumed(&mut self, event_loop: &ActiveEventLoop) {
        if self.gfx.is_some() { return }
        let ctx = egui::Context::default();
        gfx::install_fonts(&ctx);
        ctx.set_theme(egui::ThemePreference::Dark);
        ctx.set_visuals(egui::Visuals::dark());
        bar::style(&ctx);
        let attributes = Window::default_attributes().with_title(format!("{} · 灵栖远程", self.title)).with_window_icon(gfx::window_icon()).with_inner_size(LogicalSize::new(1280.0, 760.0))
            .with_min_inner_size(MIN_VIEW_SIZE).with_visible(!self.hidden);
        let window = Arc::new(event_loop.create_window(attributes).expect("window"));
        if self.prefs.on_top { window.set_window_level(WindowLevel::AlwaysOnTop) }
        match Gfx::new(window, ctx, true) {
            Ok(gfx) => {
                self.video = Some(video::Video::new(&gfx.device, gfx.config.format));
                self.gfx = Some(gfx);
                if let Some(proxy) = self.proxy.clone().filter(|_| !self.hidden) { capture::install(proxy) }
            }
            Err(error) => { emit(json!({ "type": "error", "message": format!("graphics: {error:#}") })); event_loop.exit() }
        }
    }

    fn new_events(&mut self, _: &ActiveEventLoop, cause: StartCause) {
        if matches!(cause, StartCause::ResumeTimeReached { .. }) { self.wake_at = None; self.redraw() }
    }

    fn about_to_wait(&mut self, event_loop: &ActiveEventLoop) {
        event_loop.set_control_flow(match self.wake_at { Some(at) => ControlFlow::WaitUntil(at), None => ControlFlow::Wait });
    }

    fn window_event(&mut self, event_loop: &ActiveEventLoop, _: WindowId, event: WindowEvent) {
        let Some(gfx) = &mut self.gfx else { return };
        gfx.on_event(&event);
        match &event {
            WindowEvent::CloseRequested => { emit(json!({ "type": "closed" })); event_loop.exit(); return }
            WindowEvent::Resized(size) => { gfx.resize(size.width, size.height); if let Some(v) = &mut self.video { v.fit((size.width, size.height)) } gfx.window.request_redraw() }
            WindowEvent::RedrawRequested => {
                // A standby window (hidden until it gets its computer) draws nothing: macOS does not hold back a hidden
                // window's presents, and following egui's repaint requests there (the busy badge's spinner) spun a core.
                if self.hidden { return }
                self.render();
                if self.quit { emit(json!({ "type": "closed" })); event_loop.exit() }
                return;
            }
            WindowEvent::CursorMoved { position, .. } => {
                // egui asks for a frame on every move: the toolbar follows the pointer at the top edge.
                self.cursor = Some(*position);
                // One to one: the picture follows the pointer where it is larger than the window.
                if let Some(video) = self.video.as_mut().filter(|v| v.scale == Scale::Original) {
                    let (w, h) = (gfx.config.width.max(1) as f64, gfx.config.height.max(1) as f64);
                    video.pan = ((position.x / w) as f32, (position.y / h) as f32);
                    video.fit((gfx.config.width, gfx.config.height));
                    gfx.window.request_redraw();
                }
            }
            WindowEvent::CursorLeft { .. } => self.cursor = None,
            WindowEvent::ModifiersChanged(modifiers) => self.modifiers = modifiers.state(),
            WindowEvent::Focused(focused) => { self.focused = *focused; self.sync_capture(); if *focused { self.send_clipboard() } else { self.held.clear(); self.swallowed.clear(); self.modifiers = ModifiersState::empty(); } }
            // Dropped files and folders go to the remote desktop (the runtime sends them, while in control).
            WindowEvent::DroppedFile(path) => emit(json!({ "type": "drop", "paths": [path.to_string_lossy()] })),
            WindowEvent::KeyboardInput { event, .. } => {
                if !self.verification.visible() {
                    if let PhysicalKey::Code(code) = event.physical_key { if let Some(name) = keys::code(code) { self.on_key(name, event.state == ElementState::Pressed) } }
                }
            }
            _ => {}
        }
        if !self.verification.visible() { self.input(&event); }
        if matches!(event, WindowEvent::CursorMoved { .. }) { self.apply_cursor() }
    }

    fn user_event(&mut self, event_loop: &ActiveEventLoop, event: Event) {
        match event {
            Event::Line(message) => {
                let cursor = message["type"] == "cursor";
                self.line(message);
                // A new picture of the remote cursor: made a system cursor here, for this window's pointer in control.
                if cursor { if let Some((id, source)) = self.remote.custom_source() { self.remote.set_custom(&id, event_loop.create_custom_cursor(source)); self.apply_cursor() } }
            }
            Event::StdinClosed => { self.stop_receiver(); event_loop.exit() }
            Event::Frame => self.redraw(),
            Event::Tick => self.tick(),
            Event::Stats(generation, stats) => { if generation == self.generation { self.report(stats) } },
            Event::Key(code, down) => { if !self.verification.visible() { self.on_key(code.to_string(), down); } }
            Event::Notice(text, error) => self.notice(&text, error),
        }
    }

    fn exiting(&mut self, _: &ActiveEventLoop) { capture::set_active(false); self.stop_receiver(); }
}
