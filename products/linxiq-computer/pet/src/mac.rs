//! linxiq-pet on macOS: 小糯米 in native windows (tao for the windows and the event loop, Core Animation layers for what
//! she shows), no WebView. Her frames and her bubble's shape come from art.rs and what she does from behavior.rs, as on
//! Windows. Her window takes the mouse only while the cursor is over a visible pixel of her (checked from the frame
//! shown, a few times a second while the cursor is near); her bubble never takes a click. Clicking her gives the
//! foreground back to the app that had it.
//!
//! Coordinates are points, top-left of the main screen; her frames are drawn at the screen's backing scale.
use crate::art::{alpha_at, bubble_pixels, bubble_text_width, Frames, BUBBLE_TEXT};
use crate::behavior::{head_top, idle_clip, Effect, Meta, Pet, FALL_FEET, FEET, LAND_FEET};
use crate::emit;
use muda::{CheckMenuItem, ContextMenu, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{AnyThread, MainThreadMarker};
use objc2_app_kit::{
    NSApplicationActivationOptions, NSColor, NSColorSpace, NSFont, NSLineBreakMode, NSRunningApplication, NSScreen, NSTextAlignment, NSTextField,
    NSView, NSWindow, NSWorkspace,
};
use objc2_core_foundation::{CFData, CFRetained, CGPoint, CGRect, CGSize};
use objc2_core_graphics::{
    kCGColorSpaceSRGB, CGBitmapContextCreate, CGBitmapInfo, CGColorRenderingIntent, CGColorSpace, CGContext, CGDataProvider, CGImage,
    CGImageAlphaInfo, CGImageByteOrderInfo, CGInterpolationQuality,
};
use objc2_foundation::{NSDictionary, NSNumber, NSString};
use objc2_io_surface::{
    IOSurface, IOSurfaceLockOptions, IOSurfacePropertyKeyBytesPerElement, IOSurfacePropertyKeyHeight, IOSurfacePropertyKeyPixelFormat,
    IOSurfacePropertyKeyWidth,
};
use objc2_quartz_core::{kCAGravityResize, CALayer, CATransaction};
use serde_json::{json, Value};
use std::io::BufRead;
use std::path::PathBuf;
use std::time::{Duration, Instant};
use tao::dpi::{LogicalPosition, LogicalSize};
use tao::event::{ElementState, Event, MouseButton, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::macos::{ActivationPolicy, EventLoopExtMacOS, WindowBuilderExtMacOS, WindowExtMacOS};
use tao::window::{Window, WindowBuilder};

/// Falling, in points a second².
const GRAVITY: f64 = 2200.0;
const BUBBLE_FADE: Duration = Duration::from_millis(250);
const DOUBLE_CLICK: Duration = Duration::from_millis(400);

enum UserEvent {
    Line(Value),
    Closed,
}

struct Bubble {
    text: String,
    shown: Instant,
    until: Instant,
    /// The arrow's tip from the bubble window's top-left, in points.
    tip: (f64, f64),
    /// Where it was put and how faded: set again only when that changes (moving a window makes an event, and every
    /// event a tick: setting it on each tick kept the loop busy).
    last: Option<(f64, f64, f64)>,
}

struct App {
    mtm: MainThreadMarker,
    window: Window,
    bubble_window: Window,
    layer: Retained<CALayer>,
    bubble_layer: Retained<CALayer>,
    label: Retained<NSTextField>,
    pet: Pet,
    prefs: Value,
    frames: Frames,
    /// What is shown: the clip and its frame (None: nothing of her).
    shown: Option<(String, usize)>,
    /// Where she is drawn in her window (points from its left): not 0 only while she is past the screen's edge,
    /// leaving (the window stays at the edge and shows what is inside).
    off: f64,
    /// The part of a point she has moved but the window not (it is placed on whole points).
    carry: f64,
    scale: f64,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    down: Option<(Instant, (f64, f64))>,
    last_press: Option<(Instant, (f64, f64))>,
    drag: Option<(f64, f64)>,
    fall: Option<(f64, f64)>,
    /// Her window takes the mouse (the cursor is over her).
    over: bool,
    /// The app in front before the cursor came over her: it gets the foreground back after a click on her.
    previous: Option<Retained<NSRunningApplication>>,
    bubble: Option<Bubble>,
    menu: Menu,
    space: CFRetained<CGColorSpace>,
    area_cache: std::cell::Cell<([f64; 4], Instant, f64)>,
    /// The cursor, read once a tick.
    pointer: (f64, f64),
    /// Her two frame surfaces (made for her size on this screen) and the one to write next.
    surfaces: Vec<Retained<IOSurface>>,
    next_surface: usize,
    last_tick: Instant,
    last_hit: Instant,
    saved_x: f64,
    saved_at: Instant,
    closing: bool,
}

/// The usable part of the screen around a point (without the menu bar and the Dock): [x, y, w, h], points, top-left.
fn work_area(mtm: MainThreadMarker, x: f64, y: f64) -> [f64; 4] {
    let screens = NSScreen::screens(mtm);
    let top = screens.firstObject().map(|s| s.frame().size.height).unwrap_or(900.0);
    let areas: Vec<[f64; 4]> = screens.iter().map(|screen| {
        let v = screen.visibleFrame();
        [v.origin.x, top - v.origin.y - v.size.height, v.size.width, v.size.height]
    }).collect();
    areas.iter().copied().find(|a| x >= a[0] && x < a[0] + a[2] && y >= a[1] - 400.0 && y < a[1] + a[3] + 400.0)
        .or(areas.first().copied()).unwrap_or([0.0, 0.0, 1440.0, 900.0])
}

/// The cursor, in points, top-left of the main screen.
fn cursor(window: &Window) -> (f64, f64) {
    let p = window.cursor_position().unwrap_or_default();
    let scale = window.primary_monitor().map(|m| m.scale_factor()).unwrap_or(1.0);
    (p.x / scale, p.y / scale)
}

fn view_of(window: &Window) -> &NSView { unsafe { &*(window.ns_view() as *const NSView) } }
fn ns_window(window: &Window) -> &NSWindow { unsafe { &*(window.ns_window() as *const NSWindow) } }

/// A layer filling the window's view, for an image to show there.
fn layer_in(window: &Window, scale: f64) -> Retained<CALayer> {
    let view = view_of(window);
    view.setWantsLayer(true);
    let layer = CALayer::new();
    layer.setContentsGravity(unsafe { kCAGravityResize });
    layer.setContentsScale(scale);
    if let Some(root) = view.layer() { layer.setFrame(root.bounds()); root.addSublayer(&layer); }
    layer
}

#[link(name = "ImageIO", kind = "framework")]
extern "C" {
    fn CGImageSourceCreateWithData(data: &CFData, options: *const std::ffi::c_void) -> *mut std::ffi::c_void;
    fn CGImageSourceCreateImageAtIndex(source: *mut std::ffi::c_void, index: usize, options: *const std::ffi::c_void) -> *mut CGImage;
}
#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(cf: *const std::ffi::c_void);
    fn CFURLCreateFromFileSystemRepresentation(alloc: *const std::ffi::c_void, buffer: *const u8, length: isize, directory: bool) -> *const std::ffi::c_void;
}
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGWindowListCreateImage(bounds: CGRect, list: u32, window: u32, image: u32) -> *mut CGImage;
}
#[link(name = "ImageIO", kind = "framework")]
extern "C" {
    fn CGImageDestinationCreateWithURL(url: *const std::ffi::c_void, kind: *const std::ffi::c_void, count: usize, options: *const std::ffi::c_void) -> *mut std::ffi::c_void;
    fn CGImageDestinationAddImage(destination: *mut std::ffi::c_void, image: *const CGImage, properties: *const std::ffi::c_void);
    fn CGImageDestinationFinalize(destination: *mut std::ffi::c_void) -> bool;
}

/// For troubleshooting: what the window server shows of one of her windows, as a PNG (an app may capture its own
/// windows without the screen-recording permission).
fn shot(window: &Window, path: &str) -> bool {
    unsafe {
        let id = ns_window(window).windowNumber() as u32;
        let everything = CGRect::new(CGPoint::new(f64::INFINITY, f64::INFINITY), CGSize::new(0.0, 0.0));
        let image = CGWindowListCreateImage(everything, 1 << 3, id, 1);
        if image.is_null() { return false }
        let url = CFURLCreateFromFileSystemRepresentation(std::ptr::null(), path.as_ptr(), path.len() as isize, false);
        let kind = NSString::from_str("public.png");
        let destination = CGImageDestinationCreateWithURL(url, Retained::as_ptr(&kind) as *const _, 1, std::ptr::null());
        let ok = !destination.is_null() && { CGImageDestinationAddImage(destination, image, std::ptr::null()); CGImageDestinationFinalize(destination) };
        if !destination.is_null() { CFRelease(destination) }
        CFRelease(url);
        CFRelease(image as *const _);
        ok
    }
}

/// A frame file decoded by ImageIO and drawn at `dw`×`dh` by Core Graphics (high-quality scaling), premultiplied BGRA.
pub fn decode(path: &std::path::Path, (dw, dh): (usize, usize)) -> Result<Vec<u8>, String> {
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let data = CFData::from_bytes(&bytes);
    let image = unsafe {
        let source = CGImageSourceCreateWithData(&data, std::ptr::null());
        if source.is_null() { return Err("ImageIO cannot read it".into()) }
        let image = CGImageSourceCreateImageAtIndex(source, 0, std::ptr::null());
        CFRelease(source);
        std::ptr::NonNull::new(image).map(|image| CFRetained::from_raw(image)).ok_or("ImageIO cannot decode it")?
    };
    let space = CGColorSpace::with_name(Some(unsafe { kCGColorSpaceSRGB })).ok_or("no sRGB")?;
    let mut out = vec![0u8; dw * dh * 4];
    let info = CGImageAlphaInfo::PremultipliedFirst.0 | CGImageByteOrderInfo::Order32Little.0;
    let context = unsafe { CGBitmapContextCreate(out.as_mut_ptr() as *mut _, dw, dh, 8, dw * 4, Some(&space), info) }.ok_or("no bitmap context")?;
    CGContext::set_interpolation_quality(Some(&context), CGInterpolationQuality::High);
    CGContext::draw_image(Some(&context), CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(dw as f64, dh as f64)), Some(&image));
    drop(context);
    Ok(out)
}

/// Premultiplied BGRA pixels as an image for a layer. The layout is Core Animation's own (premultiplied, alpha first,
/// little-endian, sRGB in an sRGB window): shown as it is, without a conversion per frame.
fn image(pixels: &[u8], w: usize, h: usize, space: &CGColorSpace) -> Option<CFRetained<CGImage>> {
    if pixels.len() < w * h * 4 { return None }
    let data = CFData::from_bytes(&pixels[..w * h * 4]);
    let provider = CGDataProvider::with_cf_data(Some(&data))?;
    let info = CGBitmapInfo(CGImageAlphaInfo::PremultipliedFirst.0 | CGImageByteOrderInfo::Order32Little.0);
    unsafe { CGImage::new(w, h, 8, 32, w * 4, Some(space), info, Some(&provider), std::ptr::null(), false, CGColorRenderingIntent::RenderingIntentDefault) }
}

/// A surface shared with the window server for her frames (BGRA, sRGB): written in place and shown as it is, with no
/// copy by Core Animation. Two take turns, so the one shown is never the one being written.
fn surface(w: usize, h: usize, space: &CGColorSpace) -> Option<Retained<IOSurface>> {
    let keys = unsafe { [IOSurfacePropertyKeyWidth, IOSurfacePropertyKeyHeight, IOSurfacePropertyKeyBytesPerElement, IOSurfacePropertyKeyPixelFormat] };
    let values = [NSNumber::numberWithUnsignedInt(w as u32), NSNumber::numberWithUnsignedInt(h as u32), NSNumber::numberWithUnsignedInt(4),
        NSNumber::numberWithUnsignedInt(u32::from_be_bytes(*b"BGRA"))];
    let objects: Vec<&AnyObject> = values.iter().map(|n| AsRef::<AnyObject>::as_ref(&**n)).collect();
    let properties = NSDictionary::<NSString, AnyObject>::from_slices(&keys, &objects);
    let surface = IOSurface::initWithProperties(IOSurface::alloc(), &properties)?;
    // Its pixels are sRGB (as the window): nothing is converted when it is shown.
    if let Some(list) = space.property_list() {
        unsafe { surface.setAttachment_forKey(&*(CFRetained::as_ptr(&list).as_ptr() as *const AnyObject), &NSString::from_str("IOSurfaceColorSpace")) };
    }
    Some(surface)
}

/// Copy a frame into a surface (its rows may be wider than the frame).
fn fill(surface: &IOSurface, pixels: &[u8], w: usize, h: usize) -> bool {
    if surface.lockWithOptions_seed(IOSurfaceLockOptions::empty(), std::ptr::null_mut()) != 0 { return false }
    let stride = surface.bytesPerRow() as usize;
    let base = surface.baseAddress().as_ptr() as *mut u8;
    for (y, row) in pixels.chunks(w * 4).take(h).enumerate() {
        unsafe { std::ptr::copy_nonoverlapping(row.as_ptr(), base.add(y * stride), w * 4) };
    }
    surface.unlockWithOptions_seed(IOSurfaceLockOptions::empty(), std::ptr::null_mut());
    true
}

/// Show `image` (or nothing) in `layer`, at once (no implicit animation).
fn show(layer: &CALayer, image: Option<&CGImage>) {
    CATransaction::begin();
    CATransaction::setDisableActions(true);
    let contents = image.map(|image| unsafe { &*(image as *const CGImage as *const AnyObject) });
    unsafe { layer.setContents(contents) };
    CATransaction::commit();
}

/// The layer is the size of its window, `w`×`h` points, `off` points to the right of it (what is outside the window
/// is not shown). (The view's own bounds are not used: right after the window is resized they are still the old
/// size, and her layer stayed 1×1 points: an empty window.)
fn fit(layer: &CALayer, w: f64, h: f64, off: f64) {
    CATransaction::begin();
    CATransaction::setDisableActions(true);
    layer.setBounds(CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(w, h)));
    layer.setPosition(CGPoint::new(w / 2.0 + off, h / 2.0));
    CATransaction::commit();
}

impl App {
    /// The work area where she is (asked of the system at most once a second: screens seldom change).
    fn area(&self) -> [f64; 4] {
        let mut cached = self.area_cache.get();
        if cached.1.elapsed() > Duration::from_secs(1) || (self.x - cached.2).abs() > 200.0 {
            cached = (work_area(self.mtm, self.x + self.w / 2.0, self.y + self.h / 2.0), Instant::now(), self.x);
            self.area_cache.set(cached);
        }
        cached.0
    }
    fn feet(&self) -> f64 { (self.pet.meta.h - FEET).max(0.0) * self.pet.scale() }
    fn floor(&self) -> f64 { let a = self.area(); a[1] + a[3] - self.h + self.feet() }
    /// Where a fall ends: her falling feet where landing's touchdown frame has them (behavior.rs FALL_FEET).
    fn touchdown(&self) -> f64 { self.floor() + (LAND_FEET - FALL_FEET) * self.pet.scale() }
    fn clamp_x(&self, x: f64) -> f64 {
        let a = self.area();
        let (lo, hi) = (a[0] - self.w * 0.2, a[0] + a[2] - self.w * 0.8);
        x.clamp(lo.min(hi), hi.max(lo))
    }
    /// Her frame's size in pixels on this screen.
    fn pixels(&self) -> (usize, usize) {
        let s = self.pet.scale() * self.scale;
        ((self.pet.meta.w * s).round().max(1.0) as usize, (self.pet.meta.h * s).round().max(1.0) as usize)
    }

    fn move_to(&mut self, x: f64, y: f64) {
        let (x, y) = (x.round(), y.round());
        if (x, y) == (self.x, self.y) { return }
        self.x = x; self.y = y;
        self.window.set_outer_position(LogicalPosition::new(x, y));
        self.place_bubble(Instant::now());
    }

    /// Her size changed (the size setting, a screen of another scale): her feet stay where they were.
    fn resize(&mut self) {
        let (w, h) = (self.pet.meta.w * self.pet.scale(), self.pet.meta.h * self.pet.scale());
        let bottom = self.y + self.h - self.feet();
        let center = self.x + self.off + self.w / 2.0;
        self.w = w.round(); self.h = h.round();
        self.off = 0.0; self.carry = 0.0;
        self.window.set_inner_size(LogicalSize::new(self.w, self.h));
        self.layer.setContentsScale(self.scale);
        fit(&self.layer, self.w, self.h, 0.0);
        let x = self.clamp_x(center - self.w / 2.0);
        let y = if self.drag.is_some() || self.fall.is_some() { bottom - self.h + self.feet() } else { self.floor() };
        self.x = f64::NAN;
        self.move_to(x, y);
        self.draw();
    }

    /// She moves along by `dx` points (Effect::Move): the window, held inside the screen; `free`, she goes on past its
    /// edge, the window staying at the edge and her layer moving in it. Whether she is now all past it (gone).
    fn shift(&mut self, dx: f64, free: bool) -> bool {
        let a = self.area();
        let at = self.x + self.off + self.carry;
        let wanted = at + dx;
        let x = if free { wanted.clamp(a[0], (a[0] + a[2] - self.w).max(a[0])) } else { self.clamp_x(wanted) };
        let off = if free { wanted - x } else { 0.0 };
        self.pet.walked((x + off - at).abs(), !free && (x - wanted).abs() > 0.5);
        let whole = x.round();
        self.carry = x - whole;
        self.set_off(off);
        self.move_to(whole, self.y);
        // Her body is at most the middle 70 % of a frame.
        free && self.off.abs() >= self.w * 0.8
    }

    fn set_off(&mut self, off: f64) {
        if off != self.off { self.off = off; fit(&self.layer, self.w, self.h, off) }
    }

    fn draw(&mut self) {
        let size = self.pixels();
        let Some((clip, index)) = self.shown.clone() else { show(&self.layer, None); return };
        self.frames.pin(idle_clip(self.pet.pose));
        if self.surfaces.is_empty() && std::env::var_os("LINXIQ_PET_IMAGES").is_some() {
            // Troubleshooting: plain images instead of surfaces.
            if let Some(pixels) = self.frames.get(&self.pet.meta, &clip, index, size) {
                if let Some(image) = image(pixels, size.0, size.1, &self.space) { show(&self.layer, Some(&image)) }
            }
            return;
        }
        if self.surfaces.first().map(|s| (s.width() as usize, s.height() as usize) != size).unwrap_or(true) {
            self.surfaces = (0..2).filter_map(|_| surface(size.0, size.1, &self.space)).collect();
        }
        // A frame that cannot be read leaves the last one.
        let Some(pixels) = self.frames.get(&self.pet.meta, &clip, index, size) else { return };
        match self.surfaces.get(self.next_surface) {
            Some(target) if fill(target, pixels, size.0, size.1) => {
                CATransaction::begin();
                CATransaction::setDisableActions(true);
                unsafe { self.layer.setContents(Some(AsRef::<AnyObject>::as_ref(&**target))) };
                CATransaction::commit();
                self.next_surface = (self.next_surface + 1) % self.surfaces.len();
            }
            // No surface (should not happen): an image, as for her bubble.
            _ => if let Some(image) = image(pixels, size.0, size.1, &self.space) { show(&self.layer, Some(&image)) },
        }
    }

    fn apply(&mut self, effects: Vec<Effect>) {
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
                Effect::Quit => { emit(json!({ "type": "bye" })); self.closing = true; return }
            }
        }
        if redraw { self.draw() }
        // All of her past the edge, leaving: what comes after (after this frame, which is not seen).
        if gone { let effects = self.pet.gone(Instant::now()); self.apply(effects) }
    }

    /// Her bubble: the shape from art.rs, the words in a label over it (at most three lines, the last cut with "…").
    fn say(&mut self, text: &str, ms: u64) {
        let k = self.scale;
        let max = bubble_text_width(1.0) as f64;
        self.label.setStringValue(&NSString::from_str(text));
        self.label.setPreferredMaxLayoutWidth(max);
        // Laid out for these words at most `max` wide (at most three lines): the label's own measure, with a little
        // room so the last character is never cut ("我先去休息啦～" came out as "我先去休息..." at its exact width).
        let size = self.label.cell().map(|cell| cell.cellSizeForBounds(CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(max, 10_000.0))))
            .unwrap_or_else(|| self.label.intrinsicContentSize());
        let (tw, th) = ((size.width.ceil() + 2.0).min(max).max(1.0), size.height.ceil().max(1.0));
        let (pixels, w, h, tip) = bubble_pixels((tw * k).round() as i32, (th * k).round() as i32, k, None);
        let (lw, lh) = (w as f64 / k, h as f64 / k);
        self.bubble_window.set_inner_size(LogicalSize::new(lw, lh));
        self.bubble_layer.setContentsScale(k);
        fit(&self.bubble_layer, lw, lh, 0.0);
        if let Some(image) = image(&pixels, w as usize, h as usize, &self.space) { show(&self.bubble_layer, Some(&image)) }
        // The words where the shape leaves room for them (the label's own padding is none).
        let (pad_x, pad_y) = crate::art::bubble_padding(k);
        let (left, top) = ((1 + pad_x) as f64 / k, (1 + pad_y) as f64 / k);
        let view = view_of(&self.bubble_window);
        let y = if view.isFlipped() { top } else { lh - top - th };
        self.label.setFrame(CGRect::new(CGPoint::new(left, y), CGSize::new(tw, th)));
        let now = Instant::now();
        let shown = if self.bubble.as_ref().map(|b| b.until > now).unwrap_or(false) { now - BUBBLE_FADE } else { now };
        self.bubble = Some(Bubble { text: text.to_string(), shown, until: now + Duration::from_millis(ms.max(800)), tip: (tip.0 as f64 / k, tip.1 as f64 / k), last: None });
        self.place_bubble(now);
        self.bubble_window.set_visible(true);
        ns_window(&self.bubble_window).orderFrontRegardless();
    }

    /// The bubble above her head (where her head is in this pose), faded in and out.
    fn place_bubble(&mut self, now: Instant) {
        let area = self.area();
        let Some(bubble) = &mut self.bubble else { return };
        if now >= bubble.until + BUBBLE_FADE {
            self.bubble_window.set_visible(false);
            self.bubble = None;
            return;
        }
        let fade = BUBBLE_FADE.as_secs_f64();
        let alpha = if now >= bubble.until { 1.0 - (now - bubble.until).as_secs_f64() / fade } else { (now.saturating_duration_since(bubble.shown).as_secs_f64() / fade).min(1.0) };
        let head = self.y + head_top(self.pet.pose) * self.pet.scale() + 2.0;
        let a = area;
        let size = self.bubble_window.inner_size().to_logical::<f64>(self.bubble_window.scale_factor());
        let x = (self.x + self.off + self.w / 2.0 - bubble.tip.0).clamp(a[0], (a[0] + a[2] - size.width).max(a[0])).round();
        let y = (head - bubble.tip.1).max(a[1]).round();
        let alpha = (alpha * 50.0).round() / 50.0;
        let (moved, faded) = match bubble.last { Some((lx, ly, la)) => ((lx, ly) != (x, y), la != alpha), None => (true, true) };
        bubble.last = Some((x, y, alpha));
        if moved { self.bubble_window.set_outer_position(LogicalPosition::new(x, y)); }
        if faded { ns_window(&self.bubble_window).setAlphaValue(alpha); }
    }

    /// Whether the cursor is over a visible pixel of her: then her window takes the mouse, else clicks pass through.
    fn hit_test(&mut self) {
        let (cx, cy) = self.pointer;
        let (wx, ly) = (cx - self.x, cy - self.y);
        let lx = wx - self.off;
        let mut over = self.drag.is_some() || self.down.is_some();
        if !over && wx >= 0.0 && wx < self.w && lx >= 0.0 && ly >= 0.0 && lx < self.w && ly < self.h {
            if let Some((clip, index)) = self.shown.clone() {
                let size = self.pixels();
                if let Some(pixels) = self.frames.get(&self.pet.meta, &clip, index, size) {
                    over = alpha_at(pixels, size.0, (lx * self.scale) as i64, (ly * self.scale) as i64) > 40;
                }
            }
        }
        if over == self.over { return }
        self.over = over;
        let _ = self.window.set_ignore_cursor_events(!over);
        if over {
            let ours = NSRunningApplication::currentApplication().processIdentifier();
            self.previous = NSWorkspace::sharedWorkspace().frontmostApplication().filter(|app| app.processIdentifier() != ours);
        }
    }

    /// After a click on her (or her menu): the app that was in front gets the foreground back.
    fn give_back(&mut self) {
        if let Some(app) = self.previous.clone() {
            #[allow(deprecated)]
            app.activateWithOptions(NSApplicationActivationOptions::ActivateIgnoringOtherApps);
        }
    }

    fn mouse(&mut self, state: ElementState, button: MouseButton) {
        let now = Instant::now();
        let at = cursor(&self.window);
        match (button, state) {
            (MouseButton::Left, ElementState::Pressed) => {
                if let Some((when, (px, py))) = self.last_press.take() {
                    if now.duration_since(when) < DOUBLE_CLICK && (at.0 - px).abs() + (at.1 - py).abs() < 6.0 {
                        self.down = None;
                        let effects = self.pet.double_click(now);
                        self.apply(effects);
                        return;
                    }
                }
                self.last_press = Some((now, at));
                self.down = Some((now, at));
            }
            (MouseButton::Left, ElementState::Released) => {
                let down = self.down.take();
                if self.drag.take().is_some() {
                    self.pet.drag_end();
                    let (floor, touchdown) = (self.floor(), self.touchdown());
                    let effects = if self.y >= touchdown - 1.0 { self.move_to(self.x, floor); self.pet.landed(0.0, now) }
                        else { self.fall = Some((0.0, self.y)); self.pet.falling(now) };
                    self.apply(effects);
                } else if let Some((when, _)) = down {
                    if now.duration_since(when) < Duration::from_millis(600) {
                        let s = self.pet.scale();
                        let effects = self.pet.click((at.0 - self.x) / s, (at.1 - self.y) / s, now);
                        self.apply(effects);
                    }
                }
                self.give_back();
            }
            (MouseButton::Right, ElementState::Released) => {
                self.show_menu();
                self.give_back();
            }
            _ => {}
        }
    }

    /// Her right-click menu; the choice comes back as a MenuEvent (its id is the command).
    fn show_menu(&mut self) {
        let state = self.pet.state();
        while self.menu.remove_at(0).is_some() {}
        let flag = |key: &str| state[key].as_bool() == Some(true);
        let item = |id: &str, text: &str| MenuItem::with_id(id, text, true, None);
        let check = |id: &str, text: &str, on: bool| CheckMenuItem::with_id(id, text, true, on, None);
        let size = state["size"].as_str().unwrap_or("m");
        let reminders = Submenu::with_items("提醒", true, &[
            &check("remind-water", "喝水提醒（每 40 分钟）", flag("remindWater")),
            &check("remind-move", "活动提醒（每 60 分钟）", flag("remindMove")),
        ]).ok();
        let sizes = Submenu::with_items("大小", true, &[&check("size:s", "小", size == "s"), &check("size:m", "中", size == "m"), &check("size:l", "大", size == "l")]).ok();
        let _ = self.menu.append_items(&[
            &item("greet", "打个招呼"), &item("talk", "说说话"), &item("dance", "跳个舞"), &item("walk", "散散步"),
            &item("sit-toggle", if state["pose"] == "sit" { "站起来" } else { "坐一会儿" }),
            &item("sleep-toggle", if flag("sleeping") { "叫醒她" } else { "去睡觉" }),
            &PredefinedMenuItem::separator(),
        ]);
        if let Some(reminders) = reminders.as_ref() { let _ = self.menu.append(reminders); }
        if let Some(sizes) = sizes.as_ref() { let _ = self.menu.append(sizes); }
        let _ = self.menu.append_items(&[&PredefinedMenuItem::separator(), &item("bye", "再见（隐藏小糯米）")]);
        unsafe { self.menu.show_context_menu_for_nsview(self.window.ns_view() as _, None); }
    }

    fn command(&mut self, command: &str) {
        let effects = self.pet.command(command, Instant::now());
        self.apply(effects);
    }

    fn stdin(&mut self, message: Value) {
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
                // Lifted this high (points) and let go: she falls and lands.
                let height = message["height"].as_f64().unwrap_or(300.0).clamp(0.0, 2000.0);
                self.pet.debug.get_or_insert(crate::behavior::Debug { paused: false, rate: 1.0 }).paused = false;
                let floor = self.floor();
                self.move_to(self.x, (floor - height).max(self.area()[1]));
                self.fall = Some((0.0, self.y));
                let effects = self.pet.falling(now);
                self.apply(effects);
            }
            Some("debug-off") => { let effects = self.pet.debug_off(now); self.apply(effects) }
            Some("debug-home") => {
                // Back to the middle of the screen, standing on the bottom (debugging: room both ways).
                let a = self.area();
                self.set_off(0.0); self.carry = 0.0;
                let (x, y) = ((a[0] + (a[2] - self.w) / 2.0).round(), self.floor());
                self.move_to(x, y);
                let effects = self.pet.debug_home(now);
                self.apply(effects);
            }
            Some("bye") => self.command("bye"),
            Some("close") => self.closing = true,
            Some("debug") => {
                if let Some(prefix) = message["shot"].as_str() {
                    let (pet, bubble) = (format!("{prefix}-pet.png"), format!("{prefix}-bubble.png"));
                    emit(json!({ "type": "shot", "pet": shot(&self.window, &pet).then_some(pet), "bubble": shot(&self.bubble_window, &bubble).then_some(bubble) }));
                }
                let a = self.area();
                emit(json!({ "type": "debug", "state": self.pet.state(), "bubble": self.bubble.as_ref().map(|b| b.text.clone()),
                    "window": { "x": self.x, "y": self.y, "w": self.w, "h": self.h, "scale": self.scale, "over": self.over, "area": a, "off": self.off }, "frames": self.frames.stats() }));
            }
            _ => {}
        }
    }

    fn tick(&mut self) {
        let now = Instant::now();
        self.pointer = cursor(&self.window);
        let dt = now.duration_since(self.last_tick).as_secs_f64().min(0.1);
        self.last_tick = now;
        let a = self.area();
        self.pet.room = (self.x + self.off - a[0], a[0] + a[2] - self.w - self.x - self.off);
        let effects = self.pet.tick(now);
        self.apply(effects);
        if self.closing { return }
        // Past the screen's edge when she should not be (her entrance cut short: she was picked up, …): back inside.
        if self.off != 0.0 && !self.pet.past_edges() {
            let x = self.clamp_x(self.x + self.off);
            self.set_off(0.0);
            self.move_to(x.round(), self.y);
        }
        // Picked up: once the button is down and the cursor moved, she follows it.
        if let Some((_, (px, py))) = self.down {
            let (cx, cy) = self.pointer;
            if self.drag.is_none() && (cx - px).abs() + (cy - py).abs() > 5.0 {
                self.drag = Some((px - self.x, py - self.y));
                self.fall = None;
                let effects = self.pet.drag_start(now);
                self.apply(effects);
            }
        }
        if let Some((ox, oy)) = self.drag { let (cx, cy) = self.pointer; self.move_to(cx - ox, cy - oy); }
        if let Some((speed, from)) = self.fall {
            let speed = speed + GRAVITY * dt;
            let (floor, touchdown) = (self.floor(), self.touchdown());
            let y = self.y + speed * dt;
            if y >= touchdown {
                self.fall = None;
                self.move_to(self.x, floor);
                let effects = self.pet.landed(touchdown - from, now);
                self.apply(effects);
            } else { self.fall = Some((speed, from)); self.move_to(self.x, y); }
        }
        if now.duration_since(self.last_hit) >= Duration::from_millis(40) { self.last_hit = now; self.hit_test(); }
        self.place_bubble(now);
        if now.duration_since(self.saved_at) > Duration::from_secs(5) && (self.x - self.saved_x).abs() > 1.0 && self.drag.is_none() && self.fall.is_none() {
            self.saved_at = now; self.saved_x = self.x;
            if let Some(prefs) = self.prefs.as_object_mut() { prefs.insert("x".into(), json!(self.x)); }
            emit(json!({ "type": "prefs", "prefs": self.prefs }));
        }
    }

    /// When to tick next: the next frame; often while she moves, is held or the bubble fades; while the cursor is near
    /// her a few times a second (to know when it is over her), else at least once a second.
    fn next_wake(&self, now: Instant) -> Instant {
        let mut wait = Duration::from_secs(1);
        if let Some(due) = self.pet.next_due() { wait = wait.min(due.saturating_duration_since(now)) }
        let fading = self.bubble.as_ref().map(|b| now < b.shown + BUBBLE_FADE || now + Duration::from_millis(40) >= b.until).unwrap_or(false);
        if self.down.is_some() || self.drag.is_some() || self.fall.is_some() || self.pet.walking.is_some() || fading { wait = wait.min(Duration::from_millis(16)) }
        if let Some(bubble) = &self.bubble { wait = wait.min(bubble.until.saturating_duration_since(now).max(Duration::from_millis(16))) }
        let (cx, cy) = self.pointer;
        let near = cx > self.x - 120.0 && cx < self.x + self.w + 120.0 && cy > self.y - 120.0 && cy < self.y + self.h + 120.0;
        wait = wait.min(Duration::from_millis(if near || self.over { 40 } else { 250 }));
        now + wait.max(Duration::from_millis(5))
    }
}

pub fn main(assets: PathBuf, prefs: Value) {
    let meta = std::fs::read(assets.join("clips.json")).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).as_ref().and_then(Meta::parse);
    let Some(meta) = meta else {
        emit(json!({ "type": "error", "message": "clips.json in --assets cannot be read" }));
        std::process::exit(2);
    };
    let mut event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    // No Dock icon and no menu bar of her own.
    event_loop.set_activation_policy(ActivationPolicy::Accessory);
    let proxy = event_loop.create_proxy();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if let Ok(value) = serde_json::from_str::<Value>(&line) { if proxy.send_event(UserEvent::Line(value)).is_err() { return } }
        }
        let _ = proxy.send_event(UserEvent::Closed);
    });
    let build = |title: &str| WindowBuilder::new().with_title(title).with_decorations(false).with_transparent(true).with_always_on_top(true)
        .with_resizable(false).with_focused(false).with_visible(false).with_visible_on_all_workspaces(true).with_has_shadow(false)
        .with_inner_size(LogicalSize::new(1.0, 1.0)).build(&event_loop);
    let (window, bubble_window) = match (build("小糯米"), build("小糯米 气泡")) {
        (Ok(window), Ok(bubble)) => (window, bubble),
        _ => { emit(json!({ "type": "error", "message": "linxiq-pet: the window could not be made" })); std::process::exit(1) }
    };
    let _ = window.set_ignore_cursor_events(true);
    let _ = bubble_window.set_ignore_cursor_events(true);
    // Her pixels are sRGB: windows in sRGB take them as they are (the window server matches the screen, on the GPU);
    // in the screen's own colour space every frame was converted on the CPU.
    for w in [&window, &bubble_window] { ns_window(w).setColorSpace(Some(&NSColorSpace::sRGBColorSpace())); }
    let mtm = MainThreadMarker::new().expect("the main thread");
    let scale = window.scale_factor();
    let layer = layer_in(&window, scale);
    let bubble_layer = layer_in(&bubble_window, scale);
    // Her words: a label over the bubble's shape, centred, wrapped, at most three lines (the last cut with "…").
    let label = NSTextField::labelWithString(&NSString::from_str(""), mtm);
    label.setFont(Some(&NSFont::systemFontOfSize(13.0)));
    label.setTextColor(Some(&NSColor::colorWithSRGBRed_green_blue_alpha(BUBBLE_TEXT[0] as f64 / 255.0, BUBBLE_TEXT[1] as f64 / 255.0, BUBBLE_TEXT[2] as f64 / 255.0, 1.0)));
    label.setAlignment(NSTextAlignment::Center);
    label.setLineBreakMode(NSLineBreakMode::ByWordWrapping);
    label.setMaximumNumberOfLines(3);
    label.setDrawsBackground(false);
    if let Some(cell) = label.cell() { cell.setTruncatesLastVisibleLine(true) }
    view_of(&bubble_window).addSubview(&label);

    let now = Instant::now();
    let pet = Pet::new(meta, &prefs, now);
    let main_area = work_area(mtm, 0.0, 0.0);
    let x = prefs["x"].as_f64().unwrap_or(main_area[0] + main_area[2] - 300.0);
    let mut app = App {
        mtm, window, bubble_window, layer, bubble_layer, label, pet, prefs, frames: Frames::new(assets), shown: None, off: 0.0, carry: 0.0, scale,
        x, y: main_area[1] + main_area[3] - 400.0, w: 1.0, h: 1.0, down: None, last_press: None, drag: None, fall: None,
        over: false, previous: None, bubble: None, menu: Menu::new(),
        space: CGColorSpace::with_name(Some(unsafe { kCGColorSpaceSRGB })).expect("the sRGB colour space"),
        surfaces: Vec::new(), next_surface: 0, last_tick: now,
        area_cache: std::cell::Cell::new(([0.0; 4], now - Duration::from_secs(10), f64::NAN)), pointer: (0.0, 0.0), last_hit: now, saved_x: x, saved_at: now, closing: false,
    };
    app.resize();
    app.saved_x = app.x;
    app.tick();
    app.window.set_visible(true);
    emit(json!({ "type": "ready" }));
    let menu_events = MenuEvent::receiver();

    event_loop.run(move |event, _target, control_flow| {
        let cleared = matches!(event, Event::MainEventsCleared);
        match event {
            Event::UserEvent(UserEvent::Line(message)) => app.stdin(message),
            Event::UserEvent(UserEvent::Closed) => app.closing = true,
            Event::WindowEvent { window_id, event: WindowEvent::MouseInput { state, button, .. }, .. } if window_id == app.window.id() => app.mouse(state, button),
            Event::WindowEvent { window_id, event: WindowEvent::ScaleFactorChanged { scale_factor, .. }, .. } if window_id == app.window.id() => {
                if (scale_factor - app.scale).abs() > 0.01 { app.scale = scale_factor; app.resize() }
            }
            _ => {}
        }
        // Once a loop (tao sends several events each time it wakes): what is due, then when to wake next.
        if !cleared && !app.closing { return }
        while let Ok(event) = menu_events.try_recv() { let id = event.id().0.clone(); app.command(&id) }
        if !app.closing { app.tick() }
        if app.closing { *control_flow = ControlFlow::Exit; return }
        *control_flow = ControlFlow::WaitUntil(app.next_wake(Instant::now()));
    });
}
