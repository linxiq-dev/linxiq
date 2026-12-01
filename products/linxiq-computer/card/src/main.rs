#![cfg_attr(windows, windows_subsystem = "windows")]
//! linxiq-card: the DivKit cards Agents show on this computer's screen (show_card with target
//! "screen:<this computer>"), started and fed by the linxiq runtime (cards.js). JSON lines:
//!
//!   stdin   { "type": "show", "id", "origin", "card": <DivKit data>, "placement"?: { "x", "y", "anchor", "width" } }
//!                                                   show a card, or show it anew (content and place)
//!           { "type": "close", "id" }
//!   stdout  { "type": "ready" }
//!           { "type": "shown", "id", "rect": [x, y, width, height] }   physical pixels, on the primary screen
//!           { "type": "action", "id", "url" }       a button of the card (linxiq://card-action?…, linxiq://reply?…)
//!           { "type": "closed", "id" }              the person closed it (×)
//!           { "type": "error", "id"?, "message" }
//!
//! Placement: (x, y) is a point of the primary screen as fractions (0–1) and `anchor` the card's point put
//! there (top-left … bottom-right, center); `width` in logical pixels (200–1200, default 380). The height
//! follows the content, at most 80% of the screen. Without a placement: the bottom-right corner.
//!
//! Each card is its own window: no frame, on top, not in the taskbar, shown without taking focus. Cards are in
//! screen captures like any window, so the Agent's screenshots and a remote viewer show what the person sees
//! (only the HUD and the watch-mode shield stay out). Its window class is "linxiq-card" (CLASS): the tray lets a
//! person use it while watch mode holds the rest of the screen. The title only names it ("灵栖卡片 · <origin>").
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::PathBuf;
use tao::dpi::LogicalSize;
#[cfg(not(windows))]
use tao::dpi::{PhysicalPosition, PhysicalSize};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget};
use tao::window::{Window, WindowBuilder};
use wry::{WebContext, WebView, WebViewBuilder};

const PAGE: &str = include_str!("page.html");
const DIVKIT_JS: &str = include_str!("../../../../core/shared/vendor/divkit/client.js");
const DIVKIT_CSS: &str = include_str!("../../../../core/shared/vendor/divkit/client.css");
/// The window class every card has: how the tray's HUD knows a card (tao's default class is shared by all its windows).
pub const CLASS: &str = "linxiq-card";

enum UserEvent {
    Line(Value),
    Page(String, Value),
    Raise,
    StdinClosed,
}

#[derive(Clone)]
struct Placement {
    x: f64,
    y: f64,
    anchor: String,
    width: f64,
}

impl Placement {
    fn from(value: &Value) -> Placement {
        let fraction = |v: &Value, default: f64| v.as_f64().filter(|n| n.is_finite()).map(|n| n.clamp(0.0, 1.0)).unwrap_or(default);
        let anchor = value["anchor"].as_str().filter(|a| ANCHORS.contains(a)).unwrap_or(if value.is_object() { "top-left" } else { "bottom-right" });
        Placement {
            x: fraction(&value["x"], 1.0),
            y: fraction(&value["y"], 1.0),
            anchor: anchor.to_string(),
            width: value["width"].as_f64().filter(|n| n.is_finite()).map(|n| n.clamp(200.0, 1200.0)).unwrap_or(380.0),
        }
    }
}

const ANCHORS: [&str; 9] = ["top-left", "top", "top-right", "left", "center", "right", "bottom-left", "bottom", "bottom-right"];

struct Card {
    window: Window,
    webview: WebView,
    placement: Placement,
    origin: String,
    data: Value,
    ready: bool,
    height: f64,
    shown: bool,
}

fn emit(value: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

fn main() {
    let data = std::env::args().skip_while(|a| a != "--data").nth(1).map(PathBuf::from);
    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    {
        let proxy = proxy.clone();
        std::thread::spawn(move || {
            for line in std::io::stdin().lock().lines() {
                let Ok(line) = line else { break };
                if let Ok(value) = serde_json::from_str::<Value>(&line) { if proxy.send_event(UserEvent::Line(value)).is_err() { return } }
            }
            let _ = proxy.send_event(UserEvent::StdinClosed);
        });
    }
    {
        // Another window that wants to be on top (the watch-mode shield, an app) does not keep a card under it.
        let proxy = proxy.clone();
        std::thread::spawn(move || loop { std::thread::sleep(std::time::Duration::from_secs(1)); if proxy.send_event(UserEvent::Raise).is_err() { return } });
    }
    let mut context = WebContext::new(data);
    let html = PAGE.replace("/*DIVKIT_CSS*/", DIVKIT_CSS).replace("/*DIVKIT_JS*/", DIVKIT_JS);
    let mut cards: HashMap<String, Card> = HashMap::new();
    emit(json!({ "type": "ready" }));

    event_loop.run(move |event, target, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::UserEvent(UserEvent::Line(message)) => match message["type"].as_str() {
                Some("show") => {
                    let id = message["id"].as_str().unwrap_or("").to_string();
                    if id.is_empty() || !message["card"].is_object() { emit(json!({ "type": "error", "id": id, "message": "show needs id and card" })); return }
                    let placement = Placement::from(&message["placement"]);
                    let origin = message["origin"].as_str().unwrap_or("").to_string();
                    if let Some(card) = cards.get_mut(&id) {
                        card.placement = placement; card.origin = origin; card.data = message["card"].clone();
                        render(card);
                        place(card);
                        return;
                    }
                    match open(target, &mut context, &html, &proxy, &id, &origin) {
                        Ok((window, webview)) => { cards.insert(id, Card { window, webview, placement, origin, data: message["card"].clone(), ready: false, height: 120.0, shown: false }); }
                        Err(error) => emit(json!({ "type": "error", "id": id, "message": format!("{error}") })),
                    }
                }
                Some("close") => { if let Some(id) = message["id"].as_str() { cards.remove(id); } }
                _ => {}
            },
            Event::UserEvent(UserEvent::Page(id, message)) => {
                let Some(card) = cards.get_mut(&id) else { return };
                match message["t"].as_str() {
                    Some("ready") => { card.ready = true; render(card) }
                    Some("size") => {
                        card.height = message["h"].as_f64().unwrap_or(card.height).max(24.0);
                        place(card);
                        if !card.shown { card.shown = true; show(&card.window); }
                        let (position, size) = (card.window.outer_position().unwrap_or_default(), card.window.outer_size());
                        emit(json!({ "type": "shown", "id": id, "rect": [position.x, position.y, size.width, size.height] }));
                    }
                    Some("action") => emit(json!({ "type": "action", "id": id, "url": message["url"].as_str().unwrap_or("") })),
                    Some("close") => { cards.remove(&id); emit(json!({ "type": "closed", "id": id })) }
                    Some("error") => emit(json!({ "type": "error", "id": id, "message": message["message"].as_str().unwrap_or("") })),
                    _ => {}
                }
            }
            Event::UserEvent(UserEvent::Raise) => for card in cards.values() { if card.shown { raise(&card.window) } },
            Event::UserEvent(UserEvent::StdinClosed) => *control_flow = ControlFlow::Exit,
            Event::WindowEvent { window_id, event: WindowEvent::CloseRequested, .. } => {
                if let Some(id) = cards.iter().find(|(_, card)| card.window.id() == window_id).map(|(id, _)| id.clone()) {
                    cards.remove(&id);
                    emit(json!({ "type": "closed", "id": id }));
                }
            }
            _ => {}
        }
    });
}

fn open(target: &EventLoopWindowTarget<UserEvent>, context: &mut WebContext, html: &str, proxy: &EventLoopProxy<UserEvent>, id: &str, origin: &str) -> Result<(Window, WebView), String> {
    let builder = WindowBuilder::new()
        .with_title(format!("灵栖卡片 · {origin}"))
        .with_decorations(false)
        .with_always_on_top(true)
        .with_visible(false)
        .with_focused(false)
        .with_resizable(false)
        .with_inner_size(LogicalSize::new(380.0, 120.0));
    #[cfg(windows)]
    let builder = { use tao::platform::windows::WindowBuilderExtWindows; builder.with_skip_taskbar(true).with_window_classname(CLASS) };
    let window = builder.build(target).map_err(|e| e.to_string())?;
    let (proxy, id) = (proxy.clone(), id.to_string());
    let webview = WebViewBuilder::new_with_web_context(context)
        .with_background_color((255, 255, 255, 255))
        .with_html(html)
        .with_ipc_handler(move |request| {
            if let Ok(message) = serde_json::from_str::<Value>(request.body()) { let _ = proxy.send_event(UserEvent::Page(id.clone(), message)); }
        })
        .build(&window)
        .map_err(|e| e.to_string())?;
    Ok((window, webview))
}

/// The card's content into its page (once the page is ready).
fn render(card: &Card) {
    if !card.ready { return }
    let script = format!("linxiq.show({}, {})", card.data, Value::String(card.origin.clone()));
    if let Err(error) = card.webview.evaluate_script(&script) { emit(json!({ "type": "error", "message": format!("{error}") })) }
}

/// Size and place a card as its placement says, inside the primary screen.
fn place(card: &Card) {
    let Some(monitor) = card.window.primary_monitor().or_else(|| card.window.current_monitor()) else { return };
    let (scale, origin, screen) = (monitor.scale_factor(), monitor.position(), monitor.size());
    let width = (card.placement.width * scale).round();
    let height = (card.height.min(screen.height as f64 / scale * 0.8) * scale).round();
    let (ax, ay) = (origin.x as f64 + card.placement.x * screen.width as f64, origin.y as f64 + card.placement.y * screen.height as f64);
    let (dx, dy) = match card.placement.anchor.as_str() {
        "top-left" => (0.0, 0.0), "top" => (-width / 2.0, 0.0), "top-right" => (-width, 0.0),
        "left" => (0.0, -height / 2.0), "center" => (-width / 2.0, -height / 2.0), "right" => (-width, -height / 2.0),
        "bottom-left" => (0.0, -height), "bottom" => (-width / 2.0, -height), _ => (-width, -height),
    };
    let margin = 12.0 * scale;
    let x = (ax + dx).clamp(origin.x as f64 + margin, (origin.x as f64 + screen.width as f64 - width - margin).max(origin.x as f64 + margin));
    let y = (ay + dy).clamp(origin.y as f64 + margin, (origin.y as f64 + screen.height as f64 - height - margin).max(origin.y as f64 + margin));
    set_rect(&card.window, x, y, width, height);
}

/// The window's place and size at once, in physical pixels. On Windows tao's set_inner_size left a borderless
/// window at the size it was made with (the card never grew to its content), so the window is moved directly.
#[cfg(windows)]
fn set_rect(window: &Window, x: f64, y: f64, width: f64, height: f64) {
    use tao::platform::windows::WindowExtWindows;
    use windows_sys::Win32::UI::WindowsAndMessaging::{SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER};
    unsafe { SetWindowPos(window.hwnd() as _, std::ptr::null_mut(), x as i32, y as i32, width as i32, height as i32, SWP_NOZORDER | SWP_NOACTIVATE); }
}

#[cfg(not(windows))]
fn set_rect(window: &Window, x: f64, y: f64, width: f64, height: f64) {
    window.set_inner_size(PhysicalSize::new(width, height));
    window.set_outer_position(PhysicalPosition::new(x, y));
}

#[cfg(windows)]
fn show(window: &Window) {
    use tao::platform::windows::WindowExtWindows;
    use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND};
    use windows_sys::Win32::UI::WindowsAndMessaging::*;
    let hwnd = window.hwnd() as windows_sys::Win32::Foundation::HWND;
    unsafe {
        let round = DWMWCP_ROUND;
        DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE as u32, &round as *const _ as *const core::ffi::c_void, 4);
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    }
    raise(window);
}

#[cfg(not(windows))]
fn show(window: &Window) { window.set_visible(true) }

#[cfg(windows)]
fn raise(window: &Window) {
    use tao::platform::windows::WindowExtWindows;
    use windows_sys::Win32::UI::WindowsAndMessaging::*;
    unsafe { SetWindowPos(window.hwnd() as _, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE); }
}

#[cfg(not(windows))]
fn raise(window: &Window) { window.set_always_on_top(true) }
