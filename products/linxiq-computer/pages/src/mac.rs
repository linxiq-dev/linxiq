//! macOS: each card, mark and drawing is a panel of its own (NSPanel, non-activating), so a click on a button leaves the person's
//! app in front; on every Space, also over a full-screen app. Coordinates: points, the origin at the primary display's
//! top left (as CGWindowList and the desktop driver give them); AppKit counts from the bottom, turned here.
use crate::place::{Rect, Screen};
use crate::app::{For, Happened};
use crate::{Kind, There, Win};
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::{define_class, msg_send, sel, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSApplication, NSBackingStoreType, NSColor, NSEvent, NSEventModifierFlags, NSMenu, NSMenuItem, NSPanel, NSScreen, NSView,
    NSWindowCollectionBehavior, NSWindowStyleMask,
};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_foundation::{NSArray, NSDictionary, NSNumber, NSString};
use std::path::{Path, PathBuf};
use std::{cell::Cell, ptr::NonNull};
use tao::event_loop::EventLoopProxy;
use wry::raw_window_handle::{AppKitWindowHandle, HandleError, HasWindowHandle, RawWindowHandle, WindowHandle};
use wry::{WebView, WebViewBuilder, WebViewExtMacOS};

define_class!(
    // A borderless window takes the keyboard only when its class says so: a card with a line of input does (the cell says
    // whether it has one); a click on a button leaves the keyboard where the person types.
    #[unsafe(super(NSPanel))]
    #[thread_kind = MainThreadOnly]
    #[name = "LinxiqCanvasPanel"]
    #[ivars = Cell<bool>]
    struct CanvasPanel;
    impl CanvasPanel {
        #[unsafe(method(canBecomeKeyWindow))]
        fn can_become_key(&self) -> bool { self.ivars().get() && !self.ignoresMouseEvents() }
        #[unsafe(method(canBecomeMainWindow))]
        fn can_become_main(&self) -> bool { false }
    }
);

struct Handle(Retained<NSView>);
impl HasWindowHandle for Handle {
    fn window_handle(&self) -> Result<WindowHandle<'_>, HandleError> {
        let view = NonNull::new(Retained::as_ptr(&self.0) as *mut _).ok_or(HandleError::Unavailable)?;
        Ok(unsafe { WindowHandle::borrow_raw(RawWindowHandle::AppKit(AppKitWindowHandle::new(view))) })
    }
}

/// A card's corners, as in look.css.
const ROUND: f64 = 18.0;
/// Cards over ordinary windows; drawings and marks over menus too (they may be about one), under the tray's
/// stop button (tray/src/hud_mac.rs).
fn level(kind: Kind) -> isize { match kind { Kind::Card | Kind::Company | Kind::Discussion => 3, Kind::Free => 101, Kind::Marks | Kind::Ink | Kind::Sheet => 102 } }

fn main_thread() -> MainThreadMarker { MainThreadMarker::new().expect("windows are made on the main thread") }

/// The primary display's height: what turns AppKit's upward coordinates into ours and back.
fn height() -> f64 { NSScreen::screens(main_thread()).iter().next().map_or(0.0, |s| s.frame().size.height) }
fn turned(r: &Rect) -> CGRect { CGRect::new(CGPoint::new(r.x, height() - r.y - r.h), CGSize::new(r.w, r.h)) }
fn from_cocoa(r: CGRect) -> Rect { Rect::new(r.origin.x, height() - r.origin.y - r.size.height, r.size.width, r.size.height) }

/// wry brings its app to the front whenever it makes a web view; a note must not take the person's app away. For as
/// long as `run` takes, activating this app does nothing.
fn without_coming_forward<T>(run: impl FnOnce() -> T) -> T {
    extern "C-unwind" fn nothing(_: &AnyObject, _: Sel) {}
    extern "C-unwind" fn nothing_either(_: &AnyObject, _: Sel, _: objc2::runtime::Bool) {}
    let class = AnyClass::get(c"NSApplication").expect("NSApplication");
    let quiet: [(Sel, Imp); 2] = unsafe { [
        (sel!(activate), std::mem::transmute::<extern "C-unwind" fn(&AnyObject, Sel), Imp>(nothing)),
        (sel!(activateIgnoringOtherApps:), std::mem::transmute::<extern "C-unwind" fn(&AnyObject, Sel, objc2::runtime::Bool), Imp>(nothing_either)),
    ] };
    let kept: Vec<_> = quiet.into_iter().filter_map(|(name, with)| class.instance_method(name).map(|m| (m, unsafe { m.set_implementation(with) }))).collect();
    let done = run();
    for (method, with) in kept { unsafe { method.set_implementation(with); } }
    done
}

/// A card's, a mark's or a drawing's window with its page.
pub struct Layer { view: Option<WebView>, panel: Retained<CanvasPanel>, _handle: Handle }

impl Drop for Layer {
    fn drop(&mut self) { self.view = None; self.panel.orderOut(None); self.panel.close(); }
}

impl Layer {
    pub fn new(_: &crate::Target, kind: Kind, title: &str, size: (f64, f64), typing: bool, builder: WebViewBuilder) -> Result<Layer, String> {
        let main = main_thread();
        let style = NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel;
        let rect = CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(size.0, size.1));
        let panel: Retained<CanvasPanel> = unsafe { msg_send![super(CanvasPanel::alloc(main).set_ivars(Cell::new(typing))), initWithContentRect: rect, styleMask: style, backing: NSBackingStoreType::Buffered, defer: false] };
        unsafe { panel.setReleasedWhenClosed(false) };
        panel.setTitle(&NSString::from_str(title));
        panel.setHidesOnDeactivate(false);
        panel.setBecomesKeyOnlyIfNeeded(true);
        panel.setOpaque(false);
        panel.setBackgroundColor(Some(&NSColor::clearColor()));
        panel.setHasShadow(matches!(kind, Kind::Card | Kind::Discussion));
        panel.setLevel(level(kind));
        panel.setCollectionBehavior(NSWindowCollectionBehavior::CanJoinAllSpaces | NSWindowCollectionBehavior::FullScreenAuxiliary
            | NSWindowCollectionBehavior::Stationary | NSWindowCollectionBehavior::IgnoresCycle);
        if matches!(kind, Kind::Marks | Kind::Ink | Kind::Sheet | Kind::Free) { panel.setIgnoresMouseEvents(true); }
        let handle = Handle(panel.contentView().ok_or("the panel has no view")?);
        let view = without_coming_forward(|| builder.with_transparent(true).build(&handle)).map_err(|e| e.to_string())?;
        if matches!(kind, Kind::Card | Kind::Discussion) {
            // Rounded here, not only in the page: the window's shadow follows this shape.
            if let Some(view) = panel.contentView() {
                view.setWantsLayer(true);
                unsafe {
                    let layer: *mut AnyObject = msg_send![&*view, layer];
                    let _: () = msg_send![layer, setCornerRadius: ROUND];
                    let _: () = msg_send![layer, setMasksToBounds: true];
                }
            }
        }
        Ok(Layer { view: Some(view), panel, _handle: handle })
    }
    pub fn view(&self) -> &WebView { self.view.as_ref().expect("a window has its page until it is dropped") }
    pub fn rect(&self) -> Rect { from_cocoa(self.panel.frame()) }
    pub fn set_rect(&self, r: &Rect) { self.panel.setFrame_display(turned(r), true); self.panel.invalidateShadow(); }
    pub fn show(&self) { self.panel.orderFrontRegardless() }
    /// Up, and with the keyboard: the person asked to write there.
    pub fn front(&self) { self.panel.orderFrontRegardless(); self.panel.makeKeyWindow() }
    /// The keyboard goes back to the app in front, which never stopped being that.
    pub fn back(&self) { self.panel.orderOut(None); self.panel.orderFrontRegardless() }
    /// Off the screen, or back on it.
    pub fn off(&self, off: bool) { if off { self.panel.orderOut(None) } else { self.panel.orderFrontRegardless() } }
    /// Out of the picture for a screenshot, its place kept.
    pub fn hide(&self, hidden: bool) { self.panel.setAlphaValue(if hidden { 0.0 } else { 1.0 }) }
    /// Takes no mouse while an Agent's real input is under way (the page refuses keys then: deaf()).
    pub fn deaf(&self, deaf: bool) { self.panel.setIgnoresMouseEvents(deaf) }
    pub fn typing(&self, typing: bool) { self.panel.ivars().set(typing) }
    /// It has the keyboard.
    pub fn keyed(&self) -> bool { self.panel.isKeyWindow() }
    pub fn number(&self) -> i64 { self.panel.windowNumber() as i64 }
    /// The process its page runs in, told as Happened::Runs.
    pub fn process(&self, proxy: &EventLoopProxy<Happened>, id: &str) {
        let view = self.view().webview();
        let view: &AnyObject = &view;
        unsafe {
            let known: bool = msg_send![view, respondsToSelector: sel!(_webProcessIdentifier)];
            if !known { return }
            let pid: i32 = msg_send![view, _webProcessIdentifier];
            if pid > 1 { let _ = proxy.send_event(Happened::Runs(id.to_string(), pid)); }
        }
    }
    /// What its page shows, as a PNG (which takes no screen recording permission).
    pub fn picture(&self, proxy: &EventLoopProxy<Happened>, id: &str, file: &Path, why: For) {
        let (proxy, id, file) = (proxy.clone(), id.to_string(), file.to_path_buf());
        let done = RcBlock::new(move |image: *mut AnyObject, _error: *mut AnyObject| {
            let made = !image.is_null() && unsafe { written(image, &file) };
            let _ = proxy.send_event(Happened::Pictured(id.clone(), file.clone(), why, made));
        });
        let view = self.view().webview();
        let view: &AnyObject = &view;
        let plain: *const AnyObject = std::ptr::null();
        unsafe { let _: () = msg_send![view, takeSnapshotWithConfiguration: plain, completionHandler: &*done]; }
    }
}

/// An NSImage as a PNG file.
unsafe fn written(image: *mut AnyObject, file: &Path) -> bool {
    let Some(class) = AnyClass::get(c"NSBitmapImageRep") else { return false };
    let tiff: *mut AnyObject = msg_send![image, TIFFRepresentation];
    if tiff.is_null() { return false }
    let map: *mut AnyObject = msg_send![class, imageRepWithData: tiff];
    if map.is_null() { return false }
    let none = NSDictionary::<NSString, AnyObject>::new();
    let data: *mut AnyObject = msg_send![map, representationUsingType: 4usize, properties: &*none];
    !data.is_null() && msg_send![data, writeToFile: &*NSString::from_str(&file.to_string_lossy()), atomically: true]
}

/// Nothing to set for a page of ours before it is made (Windows: the browser's own arguments).
pub fn walls(builder: WebViewBuilder) -> WebViewBuilder { builder }

/// What a page's own rules do not hold back: calls between browsers (they send by themselves, past every rule) and
/// connections made ahead of a request (the name asked for can carry words out). Nothing but linxiq:, data: and blob: goes.
pub fn wall(layer: &Layer, proxy: &EventLoopProxy<Happened>, id: &str, data: Option<&Path>) {
    let view = layer.view().webview();
    let say = { let (proxy, id) = (proxy.clone(), id.to_string()); move |done: Result<(), String>| { let _ = proxy.send_event(Happened::Walled(id.clone(), done)); } };
    unsafe {
        let view: &AnyObject = &view;
        let configuration: Retained<AnyObject> = msg_send![view, configuration];
        let preferences: Retained<AnyObject> = msg_send![&*configuration, preferences];
        // Where this switch is missing, each frame takes the calls away from itself before anything else (inside.html).
        let known: bool = msg_send![&*preferences, respondsToSelector: sel!(_setPeerConnectionEnabled:)];
        if known { let _: () = msg_send![&*preferences, _setPeerConnectionEnabled: false]; }
        // Names looked up and connections made ahead of a request: off at the browser's own switch, too.
        if let Some(class) = AnyClass::get(c"WKPreferences") {
            let known: bool = msg_send![class, respondsToSelector: sel!(_features)];
            let settable: bool = msg_send![&*preferences, respondsToSelector: sel!(_setEnabled:forFeature:)];
            if known && settable {
                let features: Retained<NSArray<AnyObject>> = msg_send![class, _features];
                for feature in features.iter() {
                    let key: Option<Retained<NSString>> = msg_send![&*feature, key];
                    if key.is_some_and(|key| matches!(key.to_string().as_str(), "LinkDNSPrefetchEnabled" | "LinkPreconnect")) { let _: () = msg_send![&*preferences, _setEnabled: false, forFeature: &*feature]; }
                }
            }
        }
        let content: Retained<AnyObject> = msg_send![&*configuration, userContentController];
        let Some(class) = AnyClass::get(c"WKContentRuleListStore") else { return say(Err("no content rules".into())) };
        let folder: PathBuf = data.map_or_else(std::env::temp_dir, Path::to_path_buf).join("rules");
        let _ = std::fs::create_dir_all(&folder);
        let url_class = AnyClass::get(c"NSURL").expect("NSURL");
        let url: *mut AnyObject = msg_send![url_class, fileURLWithPath: &*NSString::from_str(&folder.to_string_lossy())];
        let store: *mut AnyObject = msg_send![class, storeWithURL: url];
        if store.is_null() { return say(Err("no content rules".into())) }
        let rules = r#"[{"trigger":{"url-filter":"^http"},"action":{"type":"block"}},{"trigger":{"url-filter":"^ws"},"action":{"type":"block"}},{"trigger":{"url-filter":"^ftp"},"action":{"type":"block"}}]"#;
        let done = RcBlock::new(move |list: *mut AnyObject, error: *mut AnyObject| {
            if list.is_null() {
                let text: Option<Retained<NSString>> = if error.is_null() { None } else { msg_send![error, localizedDescription] };
                return say(Err(text.map_or_else(|| "no content rules".into(), |t| t.to_string())));
            }
            let _: () = msg_send![&*content, addContentRuleList: list];
            say(Ok(()));
        });
        let _: () = msg_send![store, compileContentRuleListForIdentifier: &*NSString::from_str("linxiq-nothing-out"), encodedContentRuleList: &*NSString::from_str(rules), completionHandler: &*done];
    }
}

/// Ends a page's process, and how long it has had the processor (seconds).
pub fn end(process: i32) { extern "C" { fn kill(pid: i32, signal: i32) -> i32; } unsafe { kill(process, 9); } }
pub fn spent(process: i32) -> Option<f64> {
    #[repr(C)]
    struct Times { uuid: [u8; 16], user: u64, system: u64, rest: [u64; 40] }
    #[repr(C)]
    struct Base { number: u32, denominator: u32 }
    extern "C" { fn proc_pid_rusage(pid: i32, flavor: i32, buffer: *mut Times) -> i32; fn mach_timebase_info(info: *mut Base) -> i32; }
    unsafe {
        let (mut times, mut base): (Times, Base) = (std::mem::zeroed(), std::mem::zeroed());
        if proc_pid_rusage(process, 0, &mut times) != 0 || mach_timebase_info(&mut base) != 0 || base.denominator == 0 { return None }
        Some((times.user + times.system) as f64 * base.number as f64 / base.denominator as f64 / 1e9)
    }
}

/// The battery is being saved: what moves by itself stands still.
pub fn saving() -> bool {
    let Some(class) = AnyClass::get(c"NSProcessInfo") else { return false };
    unsafe { let info: *mut AnyObject = msg_send![class, processInfo]; msg_send![info, isLowPowerModeEnabled] }
}

/// A password is being typed, or the system asks for one. The system's own sign ("secure input") alone is not enough: a
/// terminal or a password manager can leave it on for hours.
pub fn secret() -> bool {
    #[link(name = "Carbon", kind = "framework")]
    extern "C" { fn IsSecureEventInputEnabled() -> u8; }
    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXUIElementCreateSystemWide() -> *mut AnyObject;
        fn AXUIElementCopyAttributeValue(element: *mut AnyObject, name: *const NSString, value: *mut *mut AnyObject) -> i32;
    }
    if unsafe { IsSecureEventInputEnabled() } == 0 { return false }
    unsafe fn attribute(of: &AnyObject, name: &str) -> Result<Option<Retained<AnyObject>>, i32> {
        let mut value = std::ptr::null_mut();
        match AXUIElementCopyAttributeValue(of as *const _ as *mut _, &*NSString::from_str(name), &mut value) { 0 => Ok(Retained::from_raw(value)), code => Err(code) }
    }
    unsafe {
        let Some(system) = Retained::from_raw(AXUIElementCreateSystemWide()) else { return false };
        match attribute(&system, "AXFocusedUIElement") {
            Ok(Some(field)) => return matches!(attribute(&field, "AXSubrole"), Ok(Some(kind)) if kind.downcast_ref::<NSString>().is_some_and(|k| k.to_string() == "AXSecureTextField")),
            // Not to be read: a browser's page or the system's own question, which turn it on for a password only.
            _ => {}
        }
        let Some(class) = AnyClass::get(c"NSWorkspace") else { return false };
        let space: *mut AnyObject = msg_send![class, sharedWorkspace];
        let front: *mut AnyObject = msg_send![space, frontmostApplication];
        if front.is_null() { return false }
        let name: Option<Retained<NSString>> = msg_send![front, bundleIdentifier];
        let name = name.map(|n| n.to_string().to_lowercase()).unwrap_or_default();
        ["safari", "chrome", "edge", "firefox", "arc", "brave", "opera", "vivaldi", "securityagent", "coreauth", "loginwindow"].iter().any(|one| name.contains(one))
    }
}

/// The pointer, in our coordinates.
pub fn pointer() -> (f64, f64) { let at = NSEvent::mouseLocation(); (at.x, height() - at.y) }

/// Whether a mouse button is held.
pub fn pressed() -> bool { NSEvent::pressedMouseButtons() != 0 }
pub fn listen(_: &crate::Target, _: bool) {}
/// How long ago (seconds) something was scrolled.
pub fn scrolled() -> f64 { unsafe { CGEventSourceSecondsSinceLastEventType(0, 22) } }
/// How long ago the button went down.
pub fn clicked() -> f64 { unsafe { CGEventSourceSecondsSinceLastEventType(0, 1) } }
/// How long ago something was scrolled or a button let go.
pub fn stirred() -> f64 { [4, 2, 22].iter().map(|kind| unsafe { CGEventSourceSecondsSinceLastEventType(0, *kind) }).fold(f64::INFINITY, f64::min) }

/// Whether the button went down, and whether a key did, since this was last asked.
pub fn pressed_since() -> (bool, bool) {
    thread_local!(static ASKED: Cell<Option<std::time::Instant>> = const { Cell::new(None) });
    let Some(before) = ASKED.replace(Some(std::time::Instant::now())) else { return (false, false) };
    let ago = before.elapsed().as_secs_f64();
    let since = |kind| unsafe { CGEventSourceSecondsSinceLastEventType(0, kind) } < ago;
    (since(1), since(10))
}
/// A page whose process ended is told by the web view itself (app.rs, heard).
pub fn mind(_: &Layer, _: &EventLoopProxy<Happened>, _: &str) {}

/// The displays, all of each: what a drawing may take.
pub fn displays() -> Vec<Screen> { NSScreen::screens(main_thread()).iter().map(|s| Screen { area: from_cocoa(s.frame()), scale: 1.0 }).collect() }
/// Each display's pixels a point, in the order of displays().
pub fn backing() -> Vec<f64> { NSScreen::screens(main_thread()).iter().map(|s| s.backingScaleFactor()).collect() }
/// … and what windows may use of them.
pub fn screens() -> Vec<Screen> {
    NSScreen::screens(main_thread()).iter().map(|s| Screen { area: from_cocoa(s.visibleFrame()), scale: 1.0 }).collect()
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGWindowListCopyWindowInfo(options: u32, relative: u32) -> *mut NSArray<NSDictionary<NSString, AnyObject>>;
}

/// The ordinary windows on the screen now, front first, without linxiq-pages' own.
pub fn windows() -> Vec<Win> {
    // On screen only, without the desktop's own.
    let Some(rows) = (unsafe { Retained::from_raw(CGWindowListCopyWindowInfo(1 | 16, 0)) }) else { return Vec::new() };
    let own = std::process::id() as i64;
    rows.iter().filter_map(|row| read(&row)).filter(|(win, layer, alpha, _)| win.pid != own && *layer == 0.0 && *alpha > 0.01).map(|(win, ..)| win).collect()
}
/// One of them by its number, whether it is on the screen or not.
pub fn window(id: i64) -> There {
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" { fn CFArrayCreate(allocator: *const AnyObject, values: *const *const AnyObject, count: isize, callbacks: *const AnyObject) -> *mut AnyObject; }
    extern "C" { fn CGWindowListCreateDescriptionFromArray(windows: *const AnyObject) -> *mut NSArray<NSDictionary<NSString, AnyObject>>; }
    // That window alone; the array holds the bare number.
    let rows = unsafe {
        let number = id as usize as *const AnyObject;
        let Some(list) = Retained::from_raw(CFArrayCreate(std::ptr::null(), &number, 1, std::ptr::null())) else { return There::Gone };
        Retained::from_raw(CGWindowListCreateDescriptionFromArray(&*list))
    };
    let Some(rows) = rows else { return There::Gone };
    match rows.iter().filter_map(|row| read(&row)).find(|(win, ..)| win.id == id) {
        Some((win, _, _, true)) => There::Here(win),
        Some(_) => There::Away,
        None => There::Gone,
    }
}
/// A row of the window list: the window, its layer, its opacity and whether it is on the screen.
fn read(row: &NSDictionary<NSString, AnyObject>) -> Option<(Win, f64, f64, bool)> {
    let value = |name: &str| row.objectForKey(&NSString::from_str(name));
    let number = |name: &str| value(name).and_then(|v| v.downcast::<NSNumber>().ok()).map(|n| n.as_f64());
    let text = |name: &str| value(name).and_then(|v| v.downcast::<NSString>().ok()).map(|s| s.to_string()).unwrap_or_default();
    let bounds = value("kCGWindowBounds")?.downcast::<NSDictionary>().ok()?;
    let side = |name: &str| bounds.objectForKey(&NSString::from_str(name)).and_then(|v| v.downcast::<NSNumber>().ok()).map(|n| n.as_f64());
    Some((Win { id: number("kCGWindowNumber")? as i64, pid: number("kCGWindowOwnerPID")? as i64, app: text("kCGWindowOwnerName"), title: text("kCGWindowName"),
        rect: Rect::new(side("X")?, side("Y")?, side("Width")?, side("Height")?) }, number("kCGWindowLayer")?, number("kCGWindowAlpha").unwrap_or(1.0), number("kCGWindowIsOnscreen") == Some(1.0)))
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventSourceSecondsSinceLastEventType(state: i32, kind: u32) -> f64;
    fn CGSessionCopyCurrentDictionary() -> *mut NSDictionary<NSString, AnyObject>;
}
/// How long nobody has touched mouse or keys (ms), and whether the screen is locked.
pub fn idle() -> (u64, bool) {
    // The hardware's own events; any kind.
    let idle = unsafe { CGEventSourceSecondsSinceLastEventType(1, u32::MAX) };
    let session = unsafe { Retained::from_raw(CGSessionCopyCurrentDictionary()) };
    let locked = session.is_none_or(|s| s.objectForKey(&NSString::from_str("CGSSessionScreenIsLocked")).is_some_and(|v| v.downcast::<NSNumber>().is_ok_and(|n| n.as_bool())));
    ((idle.max(0.0) * 1000.0) as u64, locked)
}

/// What somebody types here stays as typed: macOS would make "--test" a dash and quotes curly, and a command written into
/// a task no longer runs. These are this program's own settings (WebKit reads them when its first page is made).
pub fn plain_typing() {
    let class = AnyClass::get(c"NSUserDefaults").expect("NSUserDefaults");
    let defaults: *mut AnyObject = unsafe { msg_send![class, standardUserDefaults] };
    for name in ["WebAutomaticDashSubstitutionEnabled", "WebAutomaticQuoteSubstitutionEnabled", "WebAutomaticSpellingCorrectionEnabled",
        "NSAutomaticDashSubstitutionEnabled", "NSAutomaticQuoteSubstitutionEnabled", "NSAutomaticSpellingCorrectionEnabled"] {
        unsafe { let _: () = msg_send![defaults, setBool: false, forKey: &*NSString::from_str(name)]; }
    }
}

/// Copy, paste and the like reach a page only through a menu that has them.
pub fn menu() {
    let main = main_thread();
    let bar = NSMenu::new(main);
    let under = |title: &str, rows: &[(&str, Option<Sel>, &str)]| {
        let menu = NSMenu::initWithTitle(NSMenu::alloc(main), &NSString::from_str(title));
        for (name, action, key) in rows {
            let item = unsafe { NSMenuItem::initWithTitle_action_keyEquivalent(NSMenuItem::alloc(main), &NSString::from_str(name), *action, &NSString::from_str(key)) };
            if *key == "Z" { item.setKeyEquivalentModifierMask(NSEventModifierFlags::Command | NSEventModifierFlags::Shift); item.setKeyEquivalent(&NSString::from_str("z")); }
            menu.addItem(&item);
        }
        let holder = NSMenuItem::new(main);
        holder.setSubmenu(Some(&menu));
        bar.addItem(&holder);
    };
    under("灵栖", &[("隐藏灵栖", Some(sel!(hide:)), "h"), ("关闭窗口", Some(sel!(performClose:)), "w")]);
    under("编辑", &[("撤销", Some(sel!(undo:)), "z"), ("重做", Some(sel!(redo:)), "Z"), ("剪切", Some(sel!(cut:)), "x"), ("拷贝", Some(sel!(copy:)), "c"),
        ("粘贴", Some(sel!(paste:)), "v"), ("全选", Some(sel!(selectAll:)), "a")]);
    under("窗口", &[("最小化", Some(sel!(performMiniaturize:)), "m"), ("缩放", Some(sel!(performZoom:)), "")]);
    NSApplication::sharedApplication(main).setMainMenu(Some(&bar));
}

/// The company's window came up or went: a program with a window of its own is in the Dock, one with notes only is not.
pub fn in_dock(target: &crate::Target, shown: bool) {
    use tao::platform::macos::{ActivationPolicy, EventLoopWindowTargetExtMacOS};
    target.set_activation_policy_at_runtime(if shown { ActivationPolicy::Regular } else { ActivationPolicy::Accessory });
}

/// The window's number in the list of windows, as a layer's.
pub fn company_number(window: &tao::window::Window) -> i64 {
    use tao::platform::macos::WindowExtMacOS;
    let window = window.ns_window() as *const objc2_app_kit::NSWindow;
    if window.is_null() { 0 } else { unsafe { (*window).windowNumber() as i64 } }
}
pub fn company_rect(window: &tao::window::Window) -> Rect {
    let k = window.scale_factor();
    let (at, size) = (window.outer_position().unwrap_or_default().to_logical::<f64>(k), window.inner_size().to_logical::<f64>(k));
    Rect::new(at.x, at.y, size.width, size.height)
}

/// Development builds only: a click given to the panel itself, as the window server would hand it one, and how it stands.
#[cfg(debug_assertions)]
impl Layer {
    pub fn press(&self, x: f64, y: f64) {
        use objc2_app_kit::NSEventType;
        if self.panel.ignoresMouseEvents() { return }
        let at = CGPoint::new(x, self.rect().h - y);
        for kind in [NSEventType::LeftMouseDown, NSEventType::LeftMouseUp] {
            let event = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
                kind, at, NSEventModifierFlags::empty(), 0.0, self.panel.windowNumber(), None, 0, 1, 1.0);
            if let Some(event) = event { self.panel.sendEvent(&event) }
        }
    }
    pub fn state(&self) -> (f64, bool, bool, bool) { (self.panel.alphaValue(), self.panel.isKeyWindow(), NSApplication::sharedApplication(main_thread()).isActive(), self.panel.isVisible()) }
}
