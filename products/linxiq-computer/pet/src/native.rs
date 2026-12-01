//! linxiq-pet on Windows: 小糯米 in a native layered window, no WebView. Her frames and her bubble's shape come from
//! art.rs; behavior.rs decides what she does. Clicks pass
//! through every transparent pixel of her window by themselves (a per-pixel-alpha layered window), so nothing polls
//! the cursor. Her bubble is a second layered window that never takes a click. Neither window takes the foreground
//! when clicked (only her right-click menu comes to the front, as menus do).
//!
//! Coordinates are physical pixels (the process is per-monitor DPI aware); her size is her scale (s, m, l) times the
//! DPI of the screen she is on. The runtime protocol (stdin / stdout JSON lines) is the one in main.rs.
use crate::art::{bubble_arrow, bubble_padding, bubble_pixels, bubble_text_width, Frames};
use crate::behavior::{head_top, idle_clip, Effect, Meta, Pet, FALL_FEET, FEET, LAND_FEET};
use crate::emit;
use serde_json::{json, Value};
use std::cell::RefCell;
use std::io::BufRead;
use std::path::PathBuf;
use std::ptr::{null, null_mut};
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::Graphics::Gdi::*;
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::HiDpi::{GetDpiForWindow, SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{ReleaseCapture, SetCapture};
use windows_sys::Win32::UI::WindowsAndMessaging::*;

const WM_STDIN: u32 = WM_APP;
const WM_DPI_LATER: u32 = WM_APP + 1;
const TIMER: usize = 1;
/// Falling, in logical pixels a second².
const GRAVITY: f64 = 2200.0;
const BUBBLE_FADE: Duration = Duration::from_millis(250);

thread_local! { static APP: RefCell<Option<App>> = const { RefCell::new(None) }; }

/// Run `f` on the app unless it is busy (a message sent while it handles another, e.g. during SetWindowPos).
fn with_app<R>(f: impl FnOnce(&mut App) -> R) -> Option<R> {
    APP.with(|cell| cell.try_borrow_mut().ok().and_then(|mut app| app.as_mut().map(f)))
}

fn wide(text: &str) -> Vec<u16> { text.encode_utf16().chain(std::iter::once(0)).collect() }

// ── Pixels ────────────────────────────────────────────────────────────────────────────────────────────────────

/// A 32-bit top-down DIB to update a layered window from (premultiplied BGRA).
struct Surface {
    dc: HDC,
    bitmap: HBITMAP,
    old: HGDIOBJ,
    bits: *mut u8,
    w: i32,
    h: i32,
}

impl Surface {
    unsafe fn new(w: i32, h: i32) -> Surface {
        let (w, h) = (w.max(1), h.max(1));
        let screen = GetDC(null_mut());
        let dc = CreateCompatibleDC(screen);
        ReleaseDC(null_mut(), screen);
        let mut info: BITMAPINFO = std::mem::zeroed();
        info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        info.bmiHeader.biWidth = w;
        info.bmiHeader.biHeight = -h;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB;
        let mut bits: *mut core::ffi::c_void = null_mut();
        let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
        let old = SelectObject(dc, bitmap as HGDIOBJ);
        Surface { dc, bitmap, old, bits: bits as *mut u8, w, h }
    }
    fn pixels(&mut self) -> &mut [u8] {
        if self.bits.is_null() { return &mut [] }
        unsafe { std::slice::from_raw_parts_mut(self.bits, (self.w * self.h * 4) as usize) }
    }
    /// Show it as the window's content, at (x, y) on the screen, faded by `alpha`.
    unsafe fn present(&self, hwnd: HWND, x: i32, y: i32, alpha: u8) {
        GdiFlush();
        let (at, size, origin) = (POINT { x, y }, SIZE { cx: self.w, cy: self.h }, POINT { x: 0, y: 0 });
        let blend = BLENDFUNCTION { BlendOp: AC_SRC_OVER as u8, BlendFlags: 0, SourceConstantAlpha: alpha, AlphaFormat: AC_SRC_ALPHA as u8 };
        UpdateLayeredWindow(hwnd, null_mut(), &at, &size, self.dc, &origin, 0, &blend, ULW_ALPHA);
    }
}

impl Drop for Surface {
    fn drop(&mut self) { unsafe { SelectObject(self.dc, self.old); DeleteObject(self.bitmap as HGDIOBJ); DeleteDC(self.dc); } }
}

// ── The bubble ────────────────────────────────────────────────────────────────────────────────────────────────

struct Bubble {
    surface: Surface,
    text: String,
    shown: Instant,
    until: Instant,
    /// The arrow's tip, from the bubble window's top-left.
    tip: (i32, i32),
    last: (i32, i32, u8),
}

unsafe fn font(height: f64) -> HFONT {
    let mut lf: LOGFONTW = std::mem::zeroed();
    lf.lfHeight = -(height.round() as i32);
    lf.lfWeight = 400;
    lf.lfQuality = ANTIALIASED_QUALITY as _;
    for (i, c) in "Microsoft YaHei UI".encode_utf16().enumerate() { lf.lfFaceName[i] = c; }
    CreateFontIndirectW(&lf)
}

/// The text's wrapped size in `dc` (its font), at most `width` wide.
unsafe fn measure(dc: HDC, text: &str, width: i32) -> (i32, i32) {
    let w: Vec<u16> = text.encode_utf16().collect();
    let mut rect = RECT { left: 0, top: 0, right: width, bottom: 10_000 };
    DrawTextW(dc, w.as_ptr() as _, w.len() as i32, &mut rect, DT_CALCRECT | DT_WORDBREAK | DT_EDITCONTROL | DT_NOPREFIX | DT_CENTER);
    (rect.right - rect.left, rect.bottom - rect.top)
}

/// The bubble for `text`: the shape from art.rs, the words drawn here (GDI, anti-aliased) in at most three lines.
unsafe fn render_bubble(text: &str, k: f64) -> (Surface, (i32, i32), String) {
    let (pad_x, pad_y) = bubble_padding(k);
    let max_text = bubble_text_width(k);
    let probe = Surface::new(1, 1);
    let f = font(13.0 * k);
    let old_font = SelectObject(probe.dc, f as HGDIOBJ);
    let mut metrics: TEXTMETRICW = std::mem::zeroed();
    GetTextMetricsW(probe.dc, &mut metrics);
    let line = metrics.tmHeight.max(1);
    let mut shown = text.to_string();
    let mut chars: Vec<char> = text.chars().collect();
    let (mut tw, mut th) = measure(probe.dc, &shown, max_text);
    while th > line * 3 && chars.len() > 1 {
        chars.pop();
        shown = format!("{}…", chars.iter().collect::<String>());
        (tw, th) = measure(probe.dc, &shown, max_text);
    }
    SelectObject(probe.dc, old_font);
    drop(probe);

    let (w, h) = (tw + 2 * pad_x + 2, th + 2 * pad_y + bubble_arrow(k) + 2);
    let mut surface = Surface::new(w, h);
    // The words, white on black: their brightness is how much of each pixel they cover.
    let old_font = SelectObject(surface.dc, f as HGDIOBJ);
    SetBkMode(surface.dc, TRANSPARENT as _);
    SetTextColor(surface.dc, 0x00FF_FFFF);
    let mut rect = RECT { left: 1 + pad_x, top: 1 + pad_y, right: 1 + pad_x + tw, bottom: 1 + pad_y + th };
    let wtext: Vec<u16> = shown.encode_utf16().collect();
    surface.pixels().fill(0);
    DrawTextW(surface.dc, wtext.as_ptr() as _, wtext.len() as i32, &mut rect, DT_WORDBREAK | DT_EDITCONTROL | DT_NOPREFIX | DT_CENTER);
    GdiFlush();
    SelectObject(surface.dc, old_font);
    DeleteObject(f as HGDIOBJ);
    let coverage: Vec<f32> = surface.pixels().chunks(4).map(|p| p[0].max(p[1]).max(p[2]) as f32 / 255.0).collect();
    let (pixels, _, _, tip) = bubble_pixels(tw, th, k, Some(&coverage));
    surface.pixels().copy_from_slice(&pixels);
    (surface, tip, shown)
}

// ── The window ────────────────────────────────────────────────────────────────────────────────────────────────

struct Down { at: Instant, client: (i32, i32), screen: (i32, i32) }

struct App {
    hwnd: HWND,
    bubble_hwnd: HWND,
    pet: Pet,
    prefs: Value,
    frames: Frames,
    surface: Surface,
    /// What is shown: the clip and its frame (None: nothing of her).
    shown: Option<(String, usize)>,
    /// Where she is drawn in her window (pixels from its left): not 0 only while she is past the screen's edge,
    /// leaving (the window stays at the edge and shows what is inside).
    off: i32,
    /// The part of a pixel she has moved but the window not.
    carry: f64,
    dpi: u32,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    down: Option<Down>,
    drag: Option<(i32, i32)>,
    /// Falling: speed (physical px/s) and where it started.
    fall: Option<(f64, i32)>,
    bubble: Option<Bubble>,
    lines: Receiver<Option<Value>>,
    last_tick: Instant,
    saved_x: i32,
    saved_at: Instant,
}

/// The usable part of the screen around a point: without the taskbar.
unsafe fn work_area(x: i32, y: i32) -> RECT {
    let monitor = MonitorFromPoint(POINT { x, y }, MONITOR_DEFAULTTONEAREST);
    let mut info: MONITORINFO = std::mem::zeroed();
    info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
    if GetMonitorInfoW(monitor, &mut info) == 0 { return RECT { left: 0, top: 0, right: 1280, bottom: 720 } }
    info.rcWork
}

impl App {
    fn k(&self) -> f64 { self.dpi as f64 / 96.0 }
    /// Her frame's size on this screen.
    fn frame_size(&self) -> (usize, usize) {
        let s = self.pet.scale() * self.k();
        ((self.pet.meta.w * s).round().max(1.0) as usize, (self.pet.meta.h * s).round().max(1.0) as usize)
    }
    fn feet(&self) -> i32 { ((self.pet.meta.h - FEET).max(0.0) * self.pet.scale() * self.k()).round() as i32 }
    fn area(&self) -> RECT { unsafe { work_area(self.x + self.w / 2, self.y + self.h / 2) } }
    fn floor(&self) -> i32 { self.area().bottom - self.h + self.feet() }
    /// Where a fall ends: her falling feet where landing's touchdown frame has them (behavior.rs FALL_FEET).
    fn touchdown(&self) -> i32 { self.floor() + ((LAND_FEET - FALL_FEET) * self.pet.scale() * self.k()).round() as i32 }
    fn clamp_x(&self, x: i32) -> i32 {
        let area = self.area();
        let (lo, hi) = (area.left - self.w / 5, area.right - self.w * 4 / 5);
        x.clamp(lo.min(hi), hi.max(lo))
    }

    /// Her size changed (the size setting, the screen's DPI): a new surface, her feet kept where they were.
    unsafe fn resize(&mut self) {
        let (w, h) = self.frame_size();
        let bottom = self.y + self.h - self.feet();
        let center = self.x + self.off + self.w / 2;
        self.w = w as i32; self.h = h as i32;
        self.off = 0; self.carry = 0.0;
        self.surface = Surface::new(self.w, self.h);
        self.x = self.clamp_x(center - self.w / 2);
        self.y = if self.drag.is_some() || self.fall.is_some() { bottom - self.h + self.feet() } else { self.floor() };
        self.draw();
    }

    unsafe fn draw(&mut self) {
        let size = (self.w as usize, self.h as usize);
        let w = self.w as usize;
        self.frames.pin(idle_clip(self.pet.pose));
        let pixels = match &self.shown {
            Some((clip, index)) => self.frames.get(&self.pet.meta, clip, *index, size),
            None => None,
        };
        let off = self.off as i64;
        let target = self.surface.pixels();
        match pixels {
            Some(source) if source.len() == target.len() => {
                if off != 0 {
                    // Moved along in the window (past the screen's edge): what falls outside the window is not drawn.
                    for (row_in, row_out) in source.chunks(w * 4).zip(target.chunks_mut(w * 4)) {
                        for x in 0..w {
                            let from = x as i64 - off;
                            let px = &mut row_out[x * 4..x * 4 + 4];
                            if from < 0 || from >= w as i64 { px.fill(0); continue }
                            let from = from as usize;
                            px.copy_from_slice(&row_in[from * 4..from * 4 + 4]);
                        }
                    }
                } else { target.copy_from_slice(&source) }
            }
            // A frame that cannot be read leaves the last one; nothing to show clears her.
            Some(_) => {}
            None => if self.shown.is_none() { target.fill(0) },
        }
        self.surface.present(self.hwnd, self.x, self.y, 255);
        self.place_bubble(Instant::now());
    }

    /// She moves along by `dx` logical pixels (Effect::Move): the window, held inside the screen; `free`, she goes on
    /// past its edge, the window staying at the edge and her frame moving in it. Whether she is now all past it.
    unsafe fn shift(&mut self, dx: f64, free: bool) -> bool {
        let (k, area) = (self.k(), self.area());
        let at = (self.x + self.off) as f64 + self.carry;
        let wanted = at + dx * k;
        let whole = wanted.round() as i32;
        let x = if free { whole.clamp(area.left, (area.right - self.w).max(area.left)) } else { self.clamp_x(whole) };
        let off = if free { whole - x } else { 0 };
        self.carry = wanted - whole as f64;
        self.pet.walked(((x + off) as f64 - at).abs() / k, !free && x != whole);
        let redraw = off != self.off;
        self.off = off;
        self.move_to(x, self.y);
        if redraw { self.draw() }
        // Her body is at most the middle 70 % of a frame.
        free && self.off.abs() >= self.w * 4 / 5
    }

    /// Move her (the window) without a new frame.
    unsafe fn move_to(&mut self, x: i32, y: i32) {
        if (x, y) == (self.x, self.y) { return }
        self.x = x; self.y = y;
        SetWindowPos(self.hwnd, HWND_TOPMOST, x, y, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE);
        self.place_bubble(Instant::now());
    }

    unsafe fn apply(&mut self, effects: Vec<Effect>) {
        let (mut redraw, mut gone) = (false, false);
        for effect in effects {
            match effect {
                Effect::Frame { clip, index } => { self.shown = Some((clip, index)); redraw = true }
                Effect::Move { dx, free } => gone |= self.shift(dx, free),
                Effect::Clear => { self.shown = None; redraw = true }
                Effect::Say { text, ms } => self.say(&text, ms),
                Effect::Hush => if let Some(bubble) = &mut self.bubble { let now = Instant::now(); if bubble.until > now { bubble.until = now } },
                Effect::Resize => { self.resize(); redraw = false }
                Effect::Save(changes) => {
                    if let (Some(prefs), Some(changes)) = (self.prefs.as_object_mut(), changes.as_object()) { for (k, v) in changes { prefs.insert(k.clone(), v.clone()); } }
                    emit(json!({ "type": "prefs", "prefs": self.prefs }));
                }
                Effect::Quit => { emit(json!({ "type": "bye" })); self.close(); return }
            }
        }
        if redraw { self.draw() }
        // All of her past the edge, leaving: what comes after (after this frame, which is not seen).
        if gone && !self.hwnd.is_null() { let effects = self.pet.gone(Instant::now()); self.apply(effects) }
    }

    unsafe fn say(&mut self, text: &str, ms: u64) {
        let (surface, tip, shown) = render_bubble(text, self.k());
        let now = Instant::now();
        // Already showing: the new words replace the old ones without fading in again.
        let shown_at = if self.bubble.as_ref().map(|b| b.until > now).unwrap_or(false) { now - BUBBLE_FADE } else { now };
        self.bubble = Some(Bubble { surface, text: shown, shown: shown_at, until: now + Duration::from_millis(ms.max(800)), tip, last: (i32::MIN, 0, 0) });
        self.place_bubble(now);
    }

    /// The bubble above her head (where her head is in this pose), faded in and out.
    unsafe fn place_bubble(&mut self, now: Instant) {
        let Some(bubble) = &mut self.bubble else { return };
        // Gone once it has faded out (it starts at alpha 0 too, fading in: that is not the end).
        if now >= bubble.until + BUBBLE_FADE {
            ShowWindow(self.bubble_hwnd, SW_HIDE);
            self.bubble = None;
            return;
        }
        let fade = BUBBLE_FADE.as_secs_f32();
        let alpha = if now >= bubble.until { 1.0 - (now - bubble.until).as_secs_f32() / fade }
            else { (now.saturating_duration_since(bubble.shown).as_secs_f32() / fade).min(1.0) };
        let k = self.dpi as f64 / 96.0;
        let head = self.y + (head_top(self.pet.pose) * self.pet.scale() * k).round() as i32 + (2.0 * k) as i32;
        let area = work_area(self.x + self.w / 2, self.y + self.h / 2);
        let x = (self.x + self.off + self.w / 2 - bubble.tip.0).clamp(area.left, (area.right - bubble.surface.w).max(area.left));
        let y = (head - bubble.tip.1).max(area.top);
        let a = (alpha * 255.0).round() as u8;
        if bubble.last != (x, y, a) {
            let first = bubble.last.0 == i32::MIN;
            bubble.last = (x, y, a);
            bubble.surface.present(self.bubble_hwnd, x, y, a);
            if first { SetWindowPos(self.bubble_hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW); }
        }
    }

    unsafe fn tick(&mut self) {
        let now = Instant::now();
        let dt = now.duration_since(self.last_tick).as_secs_f64().min(0.1);
        self.last_tick = now;
        let k = self.k();
        // Room on each side, for which way she walks.
        let area = self.area();
        let at = self.x + self.off;
        self.pet.room = (((at - area.left) as f64) / k, ((area.right - self.w - at) as f64) / k);
        let effects = self.pet.tick(now);
        self.apply(effects);
        if self.hwnd.is_null() { return }
        // Past the screen's edge when she should not be (her entrance cut short: she was picked up, …): back inside.
        if self.off != 0 && !self.pet.past_edges() {
            let x = self.clamp_x(self.x + self.off);
            self.off = 0;
            self.x = x;
            self.draw();
        }
        // Falling, until her feet are on the bottom of the screen.
        if let Some((speed, from)) = self.fall {
            let speed = speed + GRAVITY * k * dt;
            let (floor, touchdown) = (self.floor(), self.touchdown());
            let y = self.y + (speed * dt).round() as i32;
            if y >= touchdown {
                self.fall = None;
                self.move_to(self.x, floor);
                let effects = self.pet.landed((touchdown - from) as f64 / k, now);
                self.apply(effects);
            } else { self.fall = Some((speed, from)); self.move_to(self.x, y); }
        }
        self.place_bubble(now);
        // Where she stands, for next time (every few seconds, once she has moved).
        if now.duration_since(self.saved_at) > Duration::from_secs(5) && (self.x - self.saved_x).abs() > 1 && self.drag.is_none() && self.fall.is_none() {
            self.saved_at = now; self.saved_x = self.x;
            if let Some(prefs) = self.prefs.as_object_mut() { prefs.insert("x".into(), json!(self.x)); }
            emit(json!({ "type": "prefs", "prefs": self.prefs }));
        }
        self.schedule(now);
    }

    /// The next tick: at the next frame, often while she moves or the bubble fades, at least once a second.
    unsafe fn schedule(&self, now: Instant) {
        let mut wait = Duration::from_secs(1);
        if let Some(due) = self.pet.next_due() { wait = wait.min(due.saturating_duration_since(now)) }
        let fading = self.bubble.as_ref().map(|b| now < b.shown + BUBBLE_FADE || now + Duration::from_millis(40) >= b.until).unwrap_or(false);
        if self.fall.is_some() || self.pet.walking.is_some() || fading { wait = wait.min(Duration::from_millis(16)) }
        if let Some(bubble) = &self.bubble { wait = wait.min(bubble.until.saturating_duration_since(now).max(Duration::from_millis(16))) }
        SetTimer(self.hwnd, TIMER, (wait.as_millis() as u32).clamp(5, 1000), None);
    }

    unsafe fn mouse_down(&mut self, client: (i32, i32)) {
        let mut p = POINT { x: 0, y: 0 };
        GetCursorPos(&mut p);
        self.down = Some(Down { at: Instant::now(), client, screen: (p.x, p.y) });
        SetCapture(self.hwnd);
    }

    unsafe fn mouse_move(&mut self) {
        let mut p = POINT { x: 0, y: 0 };
        GetCursorPos(&mut p);
        if let Some((ox, oy)) = self.drag { self.move_to(p.x - ox, p.y - oy); return }
        let Some(down) = &self.down else { return };
        if (p.x - down.screen.0).abs() + (p.y - down.screen.1).abs() > (5.0 * self.k()) as i32 {
            // Picked up: she dangles from the cursor.
            self.drag = Some((p.x - self.x, p.y - self.y));
            self.fall = None;
            let effects = self.pet.drag_start(Instant::now());
            self.apply(effects);
            self.schedule(Instant::now());
        }
    }

    unsafe fn mouse_up(&mut self) {
        let down = self.down.take();
        if self.drag.take().is_some() {
            ReleaseCapture();
            self.pet.drag_end();
            let now = Instant::now();
            let (floor, touchdown) = (self.floor(), self.touchdown());
            let effects = if self.y >= touchdown - 1 { self.move_to(self.x, floor); self.pet.landed(0.0, now) }
                else { self.fall = Some((0.0, self.y)); self.pet.falling(now) };
            self.apply(effects);
            self.schedule(now);
            return;
        }
        ReleaseCapture();
        if let Some(down) = down {
            if down.at.elapsed() < Duration::from_millis(600) {
                let s = self.pet.scale() * self.k();
                let effects = self.pet.click((down.client.0 - self.off) as f64 / s, down.client.1 as f64 / s, Instant::now());
                self.apply(effects);
                self.schedule(Instant::now());
            }
        }
    }

    unsafe fn command(&mut self, command: &str) {
        let effects = self.pet.command(command, Instant::now());
        self.apply(effects);
        if !self.hwnd.is_null() { self.schedule(Instant::now()) }
    }

    unsafe fn stdin(&mut self) {
        while let Ok(line) = self.lines.try_recv() {
            let Some(message) = line else { self.close(); return };
            let now = Instant::now();
            match message["type"].as_str() {
                Some("say") => { let effects = self.pet.say(message["text"].as_str().unwrap_or(""), message["ms"].as_u64(), now); self.apply(effects) }
                Some("act") => if let Some(name) = message["name"].as_str() { self.command(name) },
                Some("debug-play") => { let effects = self.pet.debug_play(message["clip"].as_str().unwrap_or(""), message["loop"].as_bool() == Some(true), message["raw"].as_bool() == Some(true), now); self.apply(effects) }
                Some("debug-pause") => { let effects = self.pet.debug_pause(message["paused"].as_bool() != Some(false), now); self.apply(effects) }
                Some("debug-step") => { let effects = self.pet.debug_step(message["delta"].as_i64().unwrap_or(1), now); self.apply(effects) }
                Some("debug-rate") => self.pet.debug_rate(message["rate"].as_f64().unwrap_or(1.0)),
                Some("debug-walk") => { let effects = self.pet.debug_walk(message["dir"].as_i64().unwrap_or(1) as i32, message["run"].as_bool() == Some(true), message["far"].as_f64(), now); self.apply(effects) }
                Some("debug-leave") => { let effects = self.pet.debug_leave(message["dir"].as_i64().unwrap_or(1) as i32, now); self.apply(effects) }
                Some("debug-drop") => {
                    // Lifted this high (logical pixels) and let go: she falls and lands.
                    let height = (message["height"].as_f64().unwrap_or(300.0).clamp(0.0, 2000.0) * self.k()).round() as i32;
                    self.pet.debug.get_or_insert(crate::behavior::Debug { paused: false, rate: 1.0 }).paused = false;
                    let (floor, top) = (self.floor(), self.area().top);
                    self.move_to(self.x, (floor - height).max(top));
                    self.fall = Some((0.0, self.y));
                    let effects = self.pet.falling(now);
                    self.apply(effects);
                }
                Some("debug-off") => { let effects = self.pet.debug_off(now); self.apply(effects) }
                Some("debug-home") => {
                    // Back to the middle of the screen, standing on the bottom (debugging: room both ways).
                    let a = self.area();
                    self.off = 0; self.carry = 0.0;
                    let (x, y) = (a.left + (a.right - a.left - self.w) / 2, self.floor());
                    self.move_to(x, y);
                    self.draw();
                    let effects = self.pet.debug_home(now);
                    self.apply(effects);
                }
                Some("bye") => self.command("bye"),
                Some("close") => { self.close(); return }
                Some("debug") => {
                    let a = self.area();
                    emit(json!({ "type": "debug", "state": self.pet.state(), "bubble": self.bubble.as_ref().map(|b| b.text.clone()),
                        "window": { "x": self.x, "y": self.y, "w": self.w, "h": self.h, "off": self.off, "dpi": self.dpi, "area": [a.left, a.top, a.right, a.bottom] }, "frames": self.frames.stats() }))
                }
                _ => {}
            }
            if self.hwnd.is_null() { return }
        }
        self.schedule(Instant::now());
    }

    unsafe fn close(&mut self) {
        if self.hwnd.is_null() { return }
        let (pet, bubble) = (self.hwnd, self.bubble_hwnd);
        self.hwnd = null_mut();
        DestroyWindow(bubble);
        DestroyWindow(pet);
    }
}

const MENU: [(usize, &str); 12] = [
    (1, "greet"), (2, "talk"), (3, "dance"), (4, "walk"), (5, "sit-toggle"), (6, "sleep-toggle"),
    (7, "remind-water"), (8, "remind-move"), (9, "size:s"), (10, "size:m"), (11, "size:l"), (12, "bye"),
];

/// Her right-click menu; the command chosen, if any. Shown with the app not borrowed: the menu runs its own loop.
unsafe fn menu(hwnd: HWND, state: &Value) -> Option<&'static str> {
    let flag = |key: &str| state[key].as_bool() == Some(true);
    let size = state["size"].as_str().unwrap_or("m");
    let item = |menu: HMENU, id: usize, text: &str, checked: bool| { AppendMenuW(menu, MF_STRING | if checked { MF_CHECKED } else { MF_UNCHECKED }, id, wide(text).as_ptr()); };
    let root = CreatePopupMenu();
    item(root, 1, "打个招呼", false); item(root, 2, "说说话", false); item(root, 3, "跳个舞", false); item(root, 4, "散散步", false);
    item(root, 5, if state["pose"] == "sit" { "站起来" } else { "坐一会儿" }, false);
    item(root, 6, if flag("sleeping") { "叫醒她" } else { "去睡觉" }, false);
    AppendMenuW(root, MF_SEPARATOR, 0, null());
    let reminders = CreatePopupMenu();
    item(reminders, 7, "喝水提醒（每 40 分钟）", flag("remindWater"));
    item(reminders, 8, "活动提醒（每 60 分钟）", flag("remindMove"));
    AppendMenuW(root, MF_POPUP, reminders as usize, wide("提醒").as_ptr());
    let sizes = CreatePopupMenu();
    item(sizes, 9, "小", size == "s"); item(sizes, 10, "中", size == "m"); item(sizes, 11, "大", size == "l");
    AppendMenuW(root, MF_POPUP, sizes as usize, wide("大小").as_ptr());
    AppendMenuW(root, MF_SEPARATOR, 0, null());
    item(root, 12, "再见（隐藏小糯米）", false);
    let mut p = POINT { x: 0, y: 0 };
    GetCursorPos(&mut p);
    // A menu closes when clicked outside only if its window is the foreground one.
    SetForegroundWindow(hwnd);
    let chosen = TrackPopupMenu(root, TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_NONOTIFY, p.x, p.y, 0, hwnd, null()) as usize;
    PostMessageW(hwnd, WM_NULL, 0, 0);
    DestroyMenu(root);
    MENU.iter().find(|(id, _)| *id == chosen).map(|(_, command)| *command)
}

fn lparam_point(lparam: LPARAM) -> (i32, i32) { ((lparam & 0xffff) as i16 as i32, ((lparam >> 16) & 0xffff) as i16 as i32) }

unsafe extern "system" fn pet_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match message {
        WM_MOUSEACTIVATE => MA_NOACTIVATE as LRESULT,
        WM_LBUTTONDOWN => { with_app(|app| app.mouse_down(lparam_point(lparam))); 0 }
        WM_MOUSEMOVE => { with_app(|app| app.mouse_move()); 0 }
        WM_LBUTTONUP => { with_app(|app| app.mouse_up()); 0 }
        WM_LBUTTONDBLCLK => {
            with_app(|app| { app.down = None; let effects = app.pet.double_click(Instant::now()); app.apply(effects); app.schedule(Instant::now()) });
            0
        }
        WM_RBUTTONUP => {
            if let Some(state) = with_app(|app| app.pet.state()) {
                if let Some(command) = menu(hwnd, &state) { with_app(|app| app.command(command)); }
            }
            0
        }
        WM_TIMER => { with_app(|app| app.tick()); 0 }
        WM_STDIN => { with_app(|app| app.stdin()); 0 }
        WM_DPICHANGED => { PostMessageW(hwnd, WM_DPI_LATER, wparam, 0); 0 }
        WM_DPI_LATER => {
            with_app(|app| { let dpi = (wparam & 0xffff) as u32; if dpi != app.dpi && dpi > 0 { app.dpi = dpi; app.resize() } });
            0
        }
        WM_DESTROY => { PostQuitMessage(0); 0 }
        _ => DefWindowProcW(hwnd, message, wparam, lparam),
    }
}

unsafe extern "system" fn bubble_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match message {
        WM_NCHITTEST => HTTRANSPARENT as LRESULT,
        WM_MOUSEACTIVATE => MA_NOACTIVATE as LRESULT,
        _ => DefWindowProcW(hwnd, message, wparam, lparam),
    }
}

unsafe fn window(class: &str, proc: WNDPROC, title: &str, ex: u32, x: i32, y: i32) -> HWND {
    let instance = GetModuleHandleW(null());
    let class_name = wide(class);
    let wc = WNDCLASSEXW {
        cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32, style: CS_DBLCLKS, lpfnWndProc: proc, cbClsExtra: 0, cbWndExtra: 0,
        hInstance: instance, hIcon: null_mut(), hCursor: LoadCursorW(null_mut(), IDC_HAND), hbrBackground: null_mut(),
        lpszMenuName: null(), lpszClassName: class_name.as_ptr(), hIconSm: null_mut(),
    };
    RegisterClassExW(&wc);
    CreateWindowExW(ex, class_name.as_ptr(), wide(title).as_ptr(), WS_POPUP, x, y, 1, 1, null_mut(), null_mut(), instance, null())
}

pub fn main(assets: PathBuf, prefs: Value) {
    let meta = std::fs::read(assets.join("clips.json")).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).as_ref().and_then(Meta::parse);
    let Some(meta) = meta else {
        emit(json!({ "type": "error", "message": "clips.json in --assets cannot be read" }));
        std::process::exit(2);
    };
    unsafe {
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        // Where she stood last time, else near the right of the main screen.
        let primary = work_area(0, 0);
        let x = prefs["x"].as_f64().map(|x| x.round() as i32).unwrap_or(primary.right - 300);
        let base = WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE;
        let hwnd = window("linxiq-pet", Some(pet_proc), "小糯米", base, x, primary.bottom - 400);
        let bubble_hwnd = window("linxiq-pet-bubble", Some(bubble_proc), "小糯米 气泡", base | WS_EX_TRANSPARENT, x, primary.bottom - 500);
        if hwnd.is_null() || bubble_hwnd.is_null() {
            emit(json!({ "type": "error", "message": "linxiq-pet: the window could not be made" }));
            std::process::exit(1);
        }
        let (sender, lines) = channel();
        let target = hwnd as isize;
        std::thread::spawn(move || {
            for line in std::io::stdin().lock().lines() {
                let Ok(line) = line else { break };
                if let Ok(value) = serde_json::from_str::<Value>(&line) {
                    if sender.send(Some(value)).is_err() { return }
                    PostMessageW(target as HWND, WM_STDIN, 0, 0);
                }
            }
            let _ = sender.send(None);
            PostMessageW(target as HWND, WM_STDIN, 0, 0);
        });
        let now = Instant::now();
        let pet = Pet::new(meta, &prefs, now);
        let mut app = App {
            hwnd, bubble_hwnd, pet, prefs, frames: Frames::new(assets),
            surface: Surface::new(1, 1), shown: None, off: 0, carry: 0.0, dpi: GetDpiForWindow(hwnd).max(96), x, y: 0, w: 1, h: 1,
            down: None, drag: None, fall: None, bubble: None, lines, last_tick: now, saved_x: x, saved_at: now,
        };
        let (w, h) = app.frame_size();
        app.w = w as i32; app.h = h as i32;
        app.surface = Surface::new(app.w, app.h);
        app.x = app.clamp_x(x);
        app.saved_x = app.x;
        app.y = app.floor();
        app.draw();
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        APP.with(|cell| *cell.borrow_mut() = Some(app));
        with_app(|app| app.tick());
        emit(json!({ "type": "ready" }));
        let mut message: MSG = std::mem::zeroed();
        while GetMessageW(&mut message, null_mut(), 0, 0) > 0 {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
    std::process::exit(0);
}
