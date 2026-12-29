#![cfg_attr(windows, windows_subsystem = "windows")]
//! linxiq system WebView shell (M3.7, §3.5 security binding).
//!
//! Uses `tao` + `wry` (Windows WebView2 / macOS WKWebView / Linux WebKitGTK) to host the local
//! bundled React WebUI on an isolated local origin (`http://linxiq.local/` on Windows via `wry`
//! custom protocol `linxiq`, `linxiq://local/` on macOS/Linux) with:
//! - Strict CSP on every response;
//! - Hard-blocked navigation off the isolated local origin and `NewWindowResponse::Deny`;
//! - Frozen `window.__LINXIQ_LOCAL_BRIDGE__` injected ONLY on the isolated local origin with a
//!   per-launch random hex nonce;
//! - Strict origin + constant-time nonce + 33-command allowlist + schema validation in `security.rs`;
//! - JSON-lines stdin/stdout bridge forwarding validated IPC commands to `linxiqd`.

mod security;

use security::{
    build_bridge_init_script, content_type, generate_nonce, initial_protocol_url,
    is_navigation_allowed, is_new_window_allowed, isolated_origin, resolve_static_asset,
    sanitize_in_app_path, validate_ipc_request, PROTOCOL_SCHEME, STRICT_CSP,
};
use serde_json::{json, Value};
use std::borrow::Cow;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tao::dpi::LogicalSize;
use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
#[cfg(windows)]
use tao::platform::windows::WindowBuilderExtWindows;
use tao::window::{Icon, WindowBuilder};
use wry::http::Response;
use wry::{NewWindowResponse, WebContext, WebViewBuilder};

enum ShellEvent {
    StdinLine(Value),
    StdinClosed,
    IpcRaw { native_url: String, body: String },
}

struct LaunchConfig {
    root: PathBuf,
    data_dir: Option<PathBuf>,
    title: String,
    path: String,
    width: f64,
    height: f64,
}

fn parse_args() -> LaunchConfig {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let get = |flag: &str| -> Option<String> {
        args.iter()
            .position(|a| a == flag)
            .and_then(|i| args.get(i + 1))
            .cloned()
    };
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_default();
    let root = get("--root")
        .or_else(|| get("--ui-dir"))
        .or_else(|| std::env::var("LINXIQ_WEBUI_DIR").ok())
        .map(PathBuf::from)
        .unwrap_or_else(|| exe_dir.join("webui"));
    let data_dir = get("--data")
        .or_else(|| std::env::var("LINXIQ_WEBVIEW_DATA").ok())
        .map(PathBuf::from);
    let title = get("--title").unwrap_or_else(|| "灵栖 linxiq".to_owned());
    let path = get("--path")
        .and_then(|p| sanitize_in_app_path(&p))
        .unwrap_or_else(|| "/".to_owned());
    let width = get("--width")
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= 640.0)
        .unwrap_or(1120.0);
    let height = get("--height")
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= 480.0)
        .unwrap_or(740.0);

    LaunchConfig {
        root,
        data_dir,
        title,
        path,
        width,
        height,
    }
}

fn emit(value: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

fn deliver_ipc_envelope(webview: &wry::WebView, callback_key: &str, nonce: &str, id: &str, envelope: &Value) {
    let cb_json = serde_json::to_string(callback_key).unwrap_or_else(|_| "\"\"".to_owned());
    let nonce_json = serde_json::to_string(nonce).unwrap_or_else(|_| "\"\"".to_owned());
    let id_json = serde_json::to_string(id).unwrap_or_else(|_| "\"\"".to_owned());
    let env_json = serde_json::to_string(envelope).unwrap_or_else(|_| "{}".to_owned());
    let js = format!("window[{cb_json}] && window[{cb_json}]({nonce_json}, {id_json}, {env_json});");
    let _ = webview.evaluate_script(&js);
}

fn serve_protocol_request(root: &Path, uri_path: &str) -> Response<Cow<'static, [u8]>> {
    match resolve_static_asset(root, uri_path)
        .and_then(|file| Some((std::fs::read(&file).ok()?, content_type(&file))))
    {
        Some((body, mime)) => Response::builder()
            .status(200)
            .header("content-type", mime)
            .header("access-control-allow-origin", "*")
            .header("content-security-policy", STRICT_CSP)
            .header("x-content-type-options", "nosniff")
            .header("referrer-policy", "no-referrer")
            .header("cache-control", "no-store")
            .body(Cow::from(body))
            .unwrap_or_default(),
        None => Response::builder()
            .status(404)
            .header("content-type", "text/plain; charset=utf-8")
            .header("access-control-allow-origin", "*")
            .header("content-security-policy", STRICT_CSP)
            .header("x-content-type-options", "nosniff")
            .header("cache-control", "no-store")
            .body(Cow::from(b"Not Found".to_vec()))
            .unwrap_or_default(),
    }
}

fn window_icon() -> Option<Icon> {
    let mut reader = png::Decoder::new(std::io::Cursor::new(include_bytes!(
        "../../brand/generated/app-64.png"
    )))
    .read_info()
    .ok()?;
    let mut pixels = vec![0; reader.output_buffer_size()?];
    let info = reader.next_frame(&mut pixels).ok()?;
    if info.color_type != png::ColorType::Rgba || info.bit_depth != png::BitDepth::Eight {
        return None;
    }
    pixels.truncate(info.buffer_size());
    Icon::from_rgba(pixels, info.width, info.height).ok()
}

fn main() {
    let config = parse_args();
    let origin = isolated_origin();
    let nonce = Arc::new(generate_nonce());
    let callback_key = Arc::new(format!("__linxiq_bridge_cb_{}", &generate_nonce()[..16]));

    let event_loop = EventLoopBuilder::<ShellEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    // Read JSON lines from linxiqd on a dedicated thread.
    std::thread::spawn({
        let proxy = proxy.clone();
        move || {
            for line in std::io::stdin().lock().lines().map_while(Result::ok) {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
                    if proxy.send_event(ShellEvent::StdinLine(value)).is_err() {
                        return;
                    }
                }
            }
            let _ = proxy.send_event(ShellEvent::StdinClosed);
        }
    });

    let icon = window_icon();
    #[allow(unused_mut)]
    let mut builder = WindowBuilder::new()
        .with_title(&config.title)
        .with_window_icon(icon.clone())
        .with_inner_size(LogicalSize::new(config.width, config.height))
        .with_min_inner_size(LogicalSize::new(720.0, 520.0));
    #[cfg(windows)]
    {
        builder = builder.with_taskbar_icon(icon);
    }
    let window = builder
        .build(&event_loop)
        .expect("create WebView window");

    let mut web_context = WebContext::new(config.data_dir.clone());
    let root_for_protocol = config.root.clone();
    let mut init_script = build_bridge_init_script(origin, &nonce, &callback_key);
    if std::env::var("LINXIQ_WEBVIEW_DIAGNOSTICS").as_deref() == Ok("1") {
        init_script.push_str(r#"
            window.__linxiqDebugErrors = [];
            window.addEventListener('error', event => window.__linxiqDebugErrors.push({
                kind: 'error', message: String(event.message || event.error || 'resource error'),
                source: String(event.filename || event.target?.src || event.target?.href || ''), line: event.lineno || 0,
            }), true);
            window.addEventListener('unhandledrejection', event => window.__linxiqDebugErrors.push({
                kind: 'rejection', message: String(event.reason?.stack || event.reason || 'unknown'),
            }));
        "#);
    }
    let url = initial_protocol_url(&config.path);
    let devtools = cfg!(debug_assertions)
        && std::env::var("LINXIQ_WEBVIEW_DEVTOOLS").as_deref() == Ok("1");

    let webview = WebViewBuilder::new_with_web_context(&mut web_context)
        .with_devtools(devtools)
        .with_initialization_script(init_script)
        .with_custom_protocol(PROTOCOL_SCHEME.to_owned(), move |_id, request| {
            serve_protocol_request(&root_for_protocol, request.uri().path())
        })
        .with_navigation_handler(|nav_url: String| is_navigation_allowed(&nav_url))
        .with_new_window_req_handler(|req_url: String, _features| {
            if is_new_window_allowed(&req_url) {
                NewWindowResponse::Allow
            } else {
                NewWindowResponse::Deny
            }
        })
        .with_ipc_handler({
            let proxy = proxy.clone();
            move |request| {
                let native_url = request.uri().to_string();
                let body = request.body().clone();
                let _ = proxy.send_event(ShellEvent::IpcRaw { native_url, body });
            }
        })
        .with_url(&url)
        .build(&window)
        .expect("create system WebView");

    let nonce_loop = nonce.clone();
    let cb_loop = callback_key.clone();
    let mut webview_opt = Some(webview);
    let mut window_opt = Some(window);

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::NewEvents(StartCause::Init) => {
                if let Some(win) = window_opt.as_ref() {
                    win.set_visible(true);
                    win.set_focus();
                }
                emit(json!({ "type": "ready", "origin": origin }));
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                emit(json!({ "type": "closed", "by": "user" }));
                webview_opt.take();
                window_opt.take();
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(ShellEvent::StdinClosed) => {
                emit(json!({ "type": "closed", "by": "stdin" }));
                webview_opt.take();
                window_opt.take();
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(ShellEvent::IpcRaw { native_url, body }) => {
                match validate_ipc_request(&native_url, origin, &nonce_loop, &body) {
                    Ok(validated) => {
                        emit(json!({
                            "type": "ipc",
                            "id": validated.id,
                            "command": validated.command,
                            "payload": validated.payload,
                        }));
                    }
                    Err((maybe_id, err)) => {
                        // Only deliver an error reply back into JS if the native WebView origin was trusted.
                        if err.code != "ORIGIN_FORBIDDEN" {
                            if let (Some(id), Some(wv)) = (maybe_id, webview_opt.as_ref()) {
                                deliver_ipc_envelope(wv, &cb_loop, &nonce_loop, &id, &err.to_envelope());
                            }
                        }
                    }
                }
            }
            Event::UserEvent(ShellEvent::StdinLine(msg)) => {
                match msg["type"].as_str() {
                    Some("ipc-result") => {
                        if let (Some(id), Some(wv)) = (msg["id"].as_str(), webview_opt.as_ref()) {
                            let envelope = if msg["ok"] == true {
                                json!({ "ok": true, "result": msg.get("result").cloned().unwrap_or(Value::Null) })
                            } else {
                                json!({
                                    "ok": false,
                                    "code": msg["code"].as_str().unwrap_or("INTERNAL_ERROR"),
                                    "message": msg["message"].as_str().unwrap_or("Daemon command failed"),
                                    "status": msg.get("status").cloned().unwrap_or(Value::Null),
                                    "details": msg.get("details").cloned().unwrap_or(Value::Null),
                                })
                            };
                            deliver_ipc_envelope(wv, &cb_loop, &nonce_loop, id, &envelope);
                        }
                    }
                    Some("focus") => {
                        if let Some(win) = window_opt.as_ref() {
                            win.set_minimized(false);
                            win.set_visible(true);
                            win.set_focus();
                        }
                        if let (Some(path), Some(wv)) = (
                            msg["path"].as_str().and_then(sanitize_in_app_path),
                            webview_opt.as_ref(),
                        ) {
                            let path_json = serde_json::to_string(&path).unwrap_or_else(|_| "\"/\"".to_owned());
                            let _ = wv.evaluate_script(&format!(
                                "window.dispatchEvent(new CustomEvent('linxiq:navigate', {{ detail: {{ path: {path_json} }} }}));"
                            ));
                        }
                        if std::env::var("LINXIQ_WEBVIEW_DIAGNOSTICS").as_deref() == Ok("1") {
                            if let Some(wv) = webview_opt.as_ref() {
                                let _ = wv.evaluate_script_with_callback(r#"
                                    JSON.stringify({
                                        href: location.href, origin: location.origin, ready: document.readyState,
                                        root: document.getElementById('root')?.innerHTML.slice(0, 12000) ?? null,
                                        scripts: [...document.scripts].map(s => ({ src: s.src, type: s.type })),
                                        resources: performance.getEntriesByType('resource').map(r => ({ name: r.name, duration: r.duration, transferSize: r.transferSize })),
                                        errors: window.__linxiqDebugErrors ?? [],
                                    })
                                "#, |result| eprintln!("linxiq-webview diagnostics: {result}"));
                            }
                        }
                    }
                    Some("close") => {
                        emit(json!({ "type": "closed", "by": "daemon" }));
                        webview_opt.take();
                        window_opt.take();
                        *control_flow = ControlFlow::Exit;
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    });
}

#[cfg(test)]
mod icon_tests {
    #[test]
    fn the_window_icon_decodes() {
        assert!(super::window_icon().is_some());
    }
}
