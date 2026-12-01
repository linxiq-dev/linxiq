//! A viewer's keyboard and mouse, received on the WebRTC data channel "input" and injected
//! into this desktop, only while DSH allows it (the viewer holds control of the screen).
//!
//! Messages (JSON strings, coordinates are fractions 0–1 of the streamed picture):
//!   { "t": "m", "x": 0.5, "y": 0.5 }                       pointer move
//!   { "t": "b", "b": "l" | "r" | "m" | "x1" | "x2", "d": 1 | 0, "x", "y" }  button down / up (x1 back, x2 forward)
//!   { "t": "w", "dx": 0, "dy": 120 }                         wheel in 1/120 notches (positive: down / right)
//!   { "t": "k", "c": "KeyA", "d": 1 | 0 }                    key by KeyboardEvent.code
//!   { "t": "x", "s": "text" }                                text (IME, paste)
//! A left-button release or Tab release may carry a `focus` request ID for a text-focus reply.
//!
//! Injection runs on its own thread (enigo is not Send on every platform). When control is
//! withdrawn, every key and button the viewer still holds is released.
//!
//! On Windows keys go in by scan code (keymap.rs, winput.rs), so the computer's own layout and input method
//! handle them as its keyboard's, and wheel turns keep their exact units; elsewhere enigo injects them.
#[cfg(not(windows))]
use enigo::Axis;
#[cfg(not(windows))]
use enigo::Coordinate;
use enigo::{Button, Direction, Enigo, Key, Keyboard, Mouse, Settings};
use serde::Deserialize;
use std::collections::HashSet;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Deserialize, Debug)]
pub struct Event {
    t: String,
    #[serde(default)] x: Option<f64>,
    #[serde(default)] y: Option<f64>,
    #[serde(default)] b: Option<String>,
    #[serde(default)] d: Option<u8>,
    #[serde(default)] dx: Option<f64>,
    #[serde(default)] dy: Option<f64>,
    #[serde(default)] c: Option<String>,
    #[serde(default)] s: Option<String>,
    #[serde(default)] focus: Option<serde_json::Value>,
}

enum Command { Event(Event, Option<FocusRequest>), ReleaseAll, Done(Sender<()>) }

#[derive(Default)]
struct Control { peer: Option<String>, generation: u64 }

struct FocusRequest { peer: String, generation: u64, id: String }

#[derive(Default)]
struct FocusWork {
    latest: Option<(FocusRequest, Instant)>,
    running: bool,
}

#[derive(Default)]
pub struct Counts { pub clicks: AtomicU32, pub keys: AtomicU32, pub characters: AtomicU32, pub scrolls: AtomicU32 }

pub struct Input {
    /// The viewer (peer id) whose input is injected; at most one at a time.
    allowed: Mutex<Control>,
    focus: Mutex<FocusWork>,
    sender: Sender<Command>,
    pub counts: Counts,
    pub error: std::sync::Mutex<Option<String>>,
}

impl Input {
    pub fn start() -> Arc<Input> {
        let (sender, receiver) = channel::<Command>();
        let input = Arc::new(Input { allowed: Mutex::default(), focus: Mutex::default(), sender, counts: Counts::default(), error: Mutex::default() });
        let shared = input.clone();
        std::thread::spawn(move || {
            // Made on the first input, not when the stream starts: a stream that is only watched
            // never touches the input APIs. It never opens the system's permission prompt (on macOS
            // the app that started this process asks for Accessibility once, e.g. linxiq's tray).
            let mut enigo: Option<Enigo> = None;
            let (mut keys, mut buttons): (HashSet<String>, HashSet<String>) = (HashSet::new(), HashSet::new());
            let mut wheel = (0i32, 0i32);
            for command in receiver {
                // The screen may have moved to the sign-in screen or a UAC prompt (another desktop) since.
                #[cfg(windows)]
                crate::winput::follow_input_desktop();
                if enigo.is_none() {
                    match Enigo::new(&Settings { open_prompt_to_get_permissions: false, ..Settings::default() }) {
                        Ok(made) => enigo = Some(made),
                        Err(error) => { if let Ok(mut slot) = shared.error.lock() { *slot = Some(format!("input injection unavailable: {error}")) } continue }
                    }
                }
                let Some(enigo) = enigo.as_mut() else { continue };
                match command {
                    Command::ReleaseAll => {
                        for code in keys.drain() { press_key(enigo, &code, false) }
                        for name in buttons.drain() { let _ = press_button(enigo, &name, false); }
                    }
                    Command::Event(event, focus) => {
                        if apply(enigo, &event, &mut keys, &mut buttons, &mut wheel).is_ok() {
                            if let Some(request) = focus { shared.schedule_focus(request); }
                        }
                    }
                    Command::Done(reply) => { let _ = reply.send(()); }
                }
            }
        });
        input
    }

    /// Waits until the input sent so far has been injected (or the injection thread is gone).
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn flush(&self) {
        let (reply, done) = channel();
        if self.sender.send(Command::Done(reply)).is_ok() { let _ = done.recv_timeout(std::time::Duration::from_secs(10)); }
    }

    pub fn allowed(&self) -> bool { self.allowed.lock().map(|a| a.peer.is_some()).unwrap_or(false) }

    /// The viewer whose input is injected now, if any (the cursor shape is sent to it, on Windows).
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn controller(&self) -> Option<String> { self.allowed.lock().ok().and_then(|a| a.peer.clone()) }

    fn control_generation(&self, peer: &str) -> Option<u64> {
        let control = self.allowed.lock().ok()?;
        (control.peer.as_deref() == Some(peer)).then_some(control.generation)
    }

    /// DSH grants or withdraws control for one viewer; withdrawing releases everything held.
    pub fn set_allowed(&self, peer: &str, allowed: bool) {
        let Ok(mut current) = self.allowed.lock() else { return };
        let before = current.peer.clone();
        if allowed { current.peer = Some(peer.to_string()) }
        else if current.peer.as_deref() == Some(peer) { current.peer = None }
        if before != current.peer {
            current.generation = current.generation.wrapping_add(1);
            if before.is_some() { let _ = self.sender.send(Command::ReleaseAll); }
        }
    }

    /// One input message from a viewer; ignored unless that viewer holds control.
    pub fn receive(&self, peer: &str, text: &str) {
        if text.len() > 8192 { return }
        let Some(generation) = self.control_generation(peer) else { return };
        let Ok(event) = serde_json::from_str::<Event>(text) else { return };
        match event.t.as_str() {
            "b" if event.d == Some(1) => { self.counts.clicks.fetch_add(1, Ordering::Relaxed); }
            "w" => { self.counts.scrolls.fetch_add(1, Ordering::Relaxed); }
            "k" if event.d == Some(1) => {
                if event.c.as_deref().map(printable).unwrap_or(false) { self.counts.characters.fetch_add(1, Ordering::Relaxed); } else { self.counts.keys.fetch_add(1, Ordering::Relaxed); }
            }
            "x" => { self.counts.characters.fetch_add(event.s.as_deref().map(|s| s.chars().count() as u32).unwrap_or(0), Ordering::Relaxed); }
            _ => {}
        }
        let focus = event.focus.as_ref().and_then(serde_json::Value::as_str)
            .filter(|id| valid_focus_id(id) && event.d == Some(0)
                && (event.t == "b" && event.b.as_deref() == Some("l") || event.t == "k" && event.c.as_deref() == Some("Tab")))
            .map(|id| FocusRequest { peer: peer.to_string(), generation, id: id.to_string() });
        let _ = self.sender.send(Command::Event(event, focus));
    }

    fn schedule_focus(self: &Arc<Self>, request: FocusRequest) {
        {
            let Ok(mut work) = self.focus.lock() else { return };
            work.latest = Some((request, Instant::now() + Duration::from_millis(160)));
            if work.running { return }
            work.running = true;
        }
        let input = self.clone();
        // Query after the click is injected, and keep accessibility IPC off the input thread.
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_millis(160));
            let (request, ready_at) = {
                let Ok(mut work) = input.focus.lock() else { return };
                let Some(request) = work.latest.take() else { work.running = false; return };
                request
            };
            std::thread::sleep(ready_at.saturating_duration_since(Instant::now()));
            if input.control_generation(&request.peer) != Some(request.generation) { continue }
            let editable = crate::focus::editable();
            if input.control_generation(&request.peer) == Some(request.generation)
                && input.focus.lock().is_ok_and(|work| work.latest.is_none()) {
                crate::emit(serde_json::json!({ "type": "text-focus", "peer": request.peer, "id": request.id, "editable": editable }));
            }
        });
    }

    pub fn stats(&self) -> serde_json::Value {
        serde_json::json!({
            "allowed": self.allowed(),
            "clicks": self.counts.clicks.load(Ordering::Relaxed), "keys": self.counts.keys.load(Ordering::Relaxed),
            "characters": self.counts.characters.load(Ordering::Relaxed), "scrolls": self.counts.scrolls.load(Ordering::Relaxed),
            "error": self.error.lock().ok().and_then(|e| e.clone()),
        })
    }
}

fn valid_focus_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 48 && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn apply(enigo: &mut Enigo, event: &Event, keys: &mut HashSet<String>, buttons: &mut HashSet<String>, wheel: &mut (i32, i32)) -> enigo::InputResult<()> {
    let point = |enigo: &mut Enigo, x: Option<f64>, y: Option<f64>| -> enigo::InputResult<()> {
        let (Some(x), Some(y)) = (x, y) else { return Ok(()) };
        if !(0.0..=1.0).contains(&x) || !(0.0..=1.0).contains(&y) { return Ok(()) }
        // Windows: on the display being streamed, which need not be the primary one.
        #[cfg(windows)]
        { let _ = enigo; crate::winput::move_to(x, y); Ok(()) }
        #[cfg(not(windows))]
        {
            let (width, height) = enigo.main_display()?;
            let px = (x * (width - 1).max(0) as f64).round() as i32;
            let py = (y * (height - 1).max(0) as f64).round() as i32;
            enigo.move_mouse(px, py, Coordinate::Abs)
        }
    };
    match event.t.as_str() {
        "m" => point(enigo, event.x, event.y)?,
        "b" => {
            let name = event.b.clone().unwrap_or_else(|| "l".into());
            if !["l", "r", "m", "x1", "x2"].contains(&name.as_str()) { return Ok(()) }
            point(enigo, event.x, event.y)?;
            let down = event.d == Some(1);
            if down { buttons.insert(name.clone()); } else { buttons.remove(&name); }
            press_button(enigo, &name, down)?
        }
        "w" => {
            let units = |delta: Option<f64>| delta.filter(|d| d.is_finite()).map(|d| d.round().clamp(-12_000.0, 12_000.0) as i32).unwrap_or(0);
            let (dx, dy) = (units(event.dx), units(event.dy));
            #[cfg(windows)]
            crate::winput::wheel(dx, dy);
            #[cfg(not(windows))]
            {
                // enigo scrolls whole notches: the units add up until one is reached.
                wheel.0 += dx; wheel.1 += dy;
                let notches = |total: &mut i32| { let n = *total / 120; *total -= n * 120; n };
                let (nx, ny) = (notches(&mut wheel.0), notches(&mut wheel.1));
                if ny != 0 { enigo.scroll(ny.clamp(-20, 20), Axis::Vertical)? }
                if nx != 0 { enigo.scroll(nx.clamp(-20, 20), Axis::Horizontal)? }
            }
            #[cfg(windows)]
            let _ = wheel;
        }
        "k" => {
            let Some(code) = event.c.clone() else { return Ok(()) };
            let down = event.d == Some(1);
            if down { keys.insert(code.clone()); } else { keys.remove(&code); }
            press_key(enigo, &code, down)
        }
        "x" => if let Some(text) = event.s.as_deref() { if !text.is_empty() && text.len() <= 4096 { enigo.text(text)? } },
        _ => {}
    }
    Ok(())
}

/// A key down or up: by scan code on Windows (any key the table knows), else through enigo.
fn press_key(enigo: &mut Enigo, code: &str, down: bool) {
    #[cfg(windows)]
    if crate::winput::key(code, down) { return }
    if let Some(key) = key_for(code) { let _ = enigo.key(key, if down { Direction::Press } else { Direction::Release }); }
}

fn press_button(enigo: &mut Enigo, name: &str, down: bool) -> enigo::InputResult<()> {
    #[cfg(windows)]
    if let Some(which) = name.strip_prefix('x').and_then(|n| n.parse::<u8>().ok()) { crate::winput::xbutton(which, down); return Ok(()) }
    let Some(button) = button_for(name) else { return Ok(()) };
    enigo.button(button, if down { Direction::Press } else { Direction::Release })
}

fn button_for(name: &str) -> Option<Button> {
    match name { "l" => Some(Button::Left), "r" => Some(Button::Right), "m" => Some(Button::Middle), _ => None }
}

fn printable(code: &str) -> bool { code.starts_with("Key") || code.starts_with("Digit") || punctuation(code).is_some() || code == "Space" }

fn punctuation(code: &str) -> Option<char> {
    Some(match code {
        "Minus" => '-', "Equal" => '=', "BracketLeft" => '[', "BracketRight" => ']', "Backslash" => '\\', "Semicolon" => ';',
        "Quote" => '\'', "Comma" => ',', "Period" => '.', "Slash" => '/', "Backquote" => '`', _ => return None,
    })
}

/// KeyboardEvent.code (the physical key) to an enigo key; letters and digits by their US-layout
/// character, so modifiers held by the viewer apply on the controlled desktop.
fn key_for(code: &str) -> Option<Key> {
    if let Some(letter) = code.strip_prefix("Key") { return letter.chars().next().filter(|c| c.is_ascii_alphabetic() && letter.len() == 1).map(|c| Key::Unicode(c.to_ascii_lowercase())) }
    if let Some(digit) = code.strip_prefix("Digit") { return digit.chars().next().filter(|c| c.is_ascii_digit() && digit.len() == 1).map(Key::Unicode) }
    if let Some(c) = punctuation(code) { return Some(Key::Unicode(c)) }
    if let Some(n) = code.strip_prefix('F').and_then(|n| n.parse::<u8>().ok()) {
        return Some(match n { 1 => Key::F1, 2 => Key::F2, 3 => Key::F3, 4 => Key::F4, 5 => Key::F5, 6 => Key::F6, 7 => Key::F7, 8 => Key::F8, 9 => Key::F9, 10 => Key::F10, 11 => Key::F11, 12 => Key::F12, _ => return None })
    }
    Some(match code {
        "Enter" | "NumpadEnter" => Key::Return, "Escape" => Key::Escape, "Tab" => Key::Tab, "Backspace" => Key::Backspace,
        "Delete" => Key::Delete, "Space" => Key::Space, "ArrowUp" => Key::UpArrow, "ArrowDown" => Key::DownArrow,
        "ArrowLeft" => Key::LeftArrow, "ArrowRight" => Key::RightArrow, "Home" => Key::Home, "End" => Key::End,
        "PageUp" => Key::PageUp, "PageDown" => Key::PageDown, "CapsLock" => Key::CapsLock,
        "ShiftLeft" | "ShiftRight" => Key::Shift, "ControlLeft" | "ControlRight" => Key::Control,
        "AltLeft" | "AltRight" => Key::Alt, "MetaLeft" | "MetaRight" => Key::Meta,
        _ => return None,
    })
}
