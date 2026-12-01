//! `--desktop`: the screen for an Agent while it shows the sign-in screen, the lock screen or a UAC prompt (owner,
//! 2026-11-21: linxiq's link_computer works there too when the computer's owner allows it). Run as SYSTEM in the
//! session on the screen (linxiq's screen host), it tells which desktop has the screen, takes a screenshot of it
//! and puts keyboard and mouse input there the way a remote person's input goes (input.rs). There is no window tree
//! there: the Agent acts by the pixels of a screenshot.
//!
//! JSON lines on stdin, one answer each on stdout carrying the same id:
//!   { "id", "op": "state" }                            → { "id", "desktop": "Winlogon" | "Default" | …, "width", "height" }
//!   { "id", "op": "shot", "maxDimension": 1600 }       → { "id", "desktop", "png": <base64>, "width", "height", "screenWidth", "screenHeight" }
//!   { "id", "op": "input", "events": [<input message>] } → { "id", "ok": true }   (input.rs messages, 0–1 coordinates)
//!   a failure                                          → { "id", "error": "…" }
use crate::{clipdata, emit, input::Input, winput};
use serde_json::{json, Value};
use std::io::BufRead;
use std::ptr::null_mut;
use windows_sys::Win32::Foundation::GetLastError;
use windows_sys::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CAPTUREBLT, DIB_RGB_COLORS, SRCCOPY,
};
use windows_sys::Win32::UI::HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};

const PEER: &str = "agent";

pub fn run() {
    // Pixels as the screen has them, not scaled for a DPI-unaware program.
    unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    let input = Input::start();
    input.set_allowed(PEER, true);
    crate::shud::start();
    let mut line = String::new();
    while std::io::stdin().lock().read_line(&mut line).map(|n| n > 0).unwrap_or(false) {
        if let Ok(message) = serde_json::from_str::<Value>(&line) {
            let id = message["id"].clone();
            let answer = match message["op"].as_str() {
                Some("state") => {
                    winput::follow_input_desktop();
                    let (width, height) = size();
                    json!({ "id": id, "desktop": winput::input_desktop_name(), "width": width, "height": height })
                }
                Some("shot") => match { crate::shud::agent_acted(); shot(message["maxDimension"].as_u64().unwrap_or(1600).clamp(200, 4096) as u32) } {
                    Ok(mut value) => { value["id"] = id; value }
                    Err(error) => json!({ "id": id, "error": error }),
                },
                Some("input") => {
                    crate::shud::agent_acted();
                    for event in message["events"].as_array().into_iter().flatten().take(200) { input.receive(PEER, &event.to_string()) }
                    input.flush();
                    let error = input.error.lock().ok().and_then(|e| e.clone());
                    match error { Some(error) => json!({ "id": id, "error": error }), None => json!({ "id": id, "ok": true }) }
                }
                _ => json!({ "id": id, "error": "unknown op" }),
            };
            emit(answer);
        }
        line.clear();
    }
}

fn size() -> (i32, i32) {
    unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) }
}

/// The primary screen as it is now, at most `max` pixels on its longer side, as PNG.
fn shot(max: u32) -> Result<Value, String> {
    winput::follow_input_desktop();
    let (width, height, bgra) = capture()?;
    let scale = (max as f64 / width.max(height) as f64).min(1.0);
    let (to_width, to_height) = (((width as f64 * scale).round() as u32).max(1), ((height as f64 * scale).round() as u32).max(1));
    let mut rgba = vec![0u8; (to_width * to_height * 4) as usize];
    for y in 0..to_height {
        let from_y = (y as u64 * height as u64 / to_height as u64) as u32;
        for x in 0..to_width {
            let from_x = (x as u64 * width as u64 / to_width as u64) as u32;
            let at = ((from_y * width + from_x) * 4) as usize;
            let to = ((y * to_width + x) * 4) as usize;
            rgba[to] = bgra[at + 2];
            rgba[to + 1] = bgra[at + 1];
            rgba[to + 2] = bgra[at];
            rgba[to + 3] = 255;
        }
    }
    let png = clipdata::encode_png(to_width, to_height, &rgba).ok_or("the screenshot could not be encoded")?;
    Ok(json!({ "desktop": winput::input_desktop_name(), "png": clipdata::base64(&png), "width": to_width, "height": to_height, "screenWidth": width, "screenHeight": height }))
}

/// The primary screen's pixels (BGRA, top row first), copied from the desktop this thread is on.
fn capture() -> Result<(u32, u32, Vec<u8>), String> {
    unsafe {
        let (width, height) = size();
        if width <= 0 || height <= 0 { return Err("no screen".into()) }
        let screen = GetDC(null_mut());
        if screen.is_null() { return Err(format!("GetDC failed ({})", GetLastError())) }
        let memory = CreateCompatibleDC(screen);
        let bitmap = CreateCompatibleBitmap(screen, width, height);
        let previous = SelectObject(memory, bitmap);
        let copied = BitBlt(memory, 0, 0, width, height, screen, 0, 0, SRCCOPY | CAPTUREBLT);
        let copy_error = GetLastError();
        SelectObject(memory, previous);
        let mut info: BITMAPINFO = std::mem::zeroed();
        info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        info.bmiHeader.biWidth = width;
        info.bmiHeader.biHeight = -height;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB;
        let mut pixels = vec![0u8; (width * height * 4) as usize];
        let lines = GetDIBits(memory, bitmap, 0, height as u32, pixels.as_mut_ptr().cast(), &mut info, DIB_RGB_COLORS);
        DeleteObject(bitmap);
        DeleteDC(memory);
        ReleaseDC(null_mut(), screen);
        if copied == 0 { return Err(format!("the screen could not be copied ({copy_error})")) }
        if lines == 0 { return Err("the screenshot could not be read".into()) }
        Ok((width as u32, height as u32, pixels))
    }
}
