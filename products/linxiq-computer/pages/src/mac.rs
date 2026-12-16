//! macOS: a note or a mark is a panel of its own (NSPanel, non-activating), so a click on a button leaves the person's
//! app in front; on every Space, also over a full-screen app. Coordinates: points, the origin at the primary display's
//! top left (as CGWindowList and the desktop driver give them); AppKit counts from the bottom, turned here.
use crate::place::{Rect, Screen};
use crate::{Kind, Win};
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::{define_class, msg_send, sel, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSApplication, NSBackingStoreType, NSColor, NSEvent, NSEventModifierFlags, NSMenu, NSMenuItem, NSPanel, NSScreen, NSView,
    NSWindowCollectionBehavior, NSWindowStyleMask,
};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_foundation::{NSArray, NSDictionary, NSNumber, NSString};
use std::{cell::Cell, ptr::NonNull};
use wry::raw_window_handle::{AppKitWindowHandle, HandleError, HasWindowHandle, RawWindowHandle, WindowHandle};
use wry::{WebView, WebViewBuilder};

define_class!(
    // A borderless window takes the keyboard only when its class says so: a note with a line of input does (the cell says
    // whether it has one); a click on a button leaves the keyboard where the person types.
    #[unsafe(super(NSPanel))]
    #[thread_kind = MainThreadOnly]
    #[name = "LinxiqNotePanel"]
    #[ivars = Cell<bool>]
    struct NotePanel;
    impl NotePanel {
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

/// The note's corners, as in note.html.
const ROUND: f64 = 12.0;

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

/// A note's or a mark's window with its page.
pub struct Layer { view: Option<WebView>, panel: Retained<NotePanel>, _handle: Handle }

impl Drop for Layer {
    fn drop(&mut self) { self.view = None; self.panel.orderOut(None); self.panel.close(); }
}

impl Layer {
    pub fn new(_: &crate::Target, kind: Kind, title: &str, size: (f64, f64), typing: bool, builder: WebViewBuilder) -> Result<Layer, String> {
        let main = main_thread();
        let style = NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel;
        let rect = CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(size.0, size.1));
        let panel: Retained<NotePanel> = unsafe { msg_send![super(NotePanel::alloc(main).set_ivars(Cell::new(typing))), initWithContentRect: rect, styleMask: style, backing: NSBackingStoreType::Buffered, defer: false] };
        unsafe { panel.setReleasedWhenClosed(false) };
        panel.setTitle(&NSString::from_str(title));
        panel.setHidesOnDeactivate(false);
        panel.setBecomesKeyOnlyIfNeeded(true);
        panel.setOpaque(false);
        panel.setBackgroundColor(Some(&NSColor::clearColor()));
        panel.setHasShadow(kind == Kind::Note);
        // A note over ordinary windows; a mark over menus too (it may point at one).
        panel.setLevel(if kind == Kind::Note { 3 } else { 102 });
        panel.setCollectionBehavior(NSWindowCollectionBehavior::CanJoinAllSpaces | NSWindowCollectionBehavior::FullScreenAuxiliary
            | NSWindowCollectionBehavior::Stationary | NSWindowCollectionBehavior::IgnoresCycle);
        if kind == Kind::Point { panel.setIgnoresMouseEvents(true); }
        let handle = Handle(panel.contentView().ok_or("the panel has no view")?);
        let view = without_coming_forward(|| builder.with_transparent(true).build(&handle)).map_err(|e| e.to_string())?;
        if kind == Kind::Note {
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
    /// Out of the picture for a screenshot, its place kept.
    pub fn hide(&self, hidden: bool) { self.panel.setAlphaValue(if hidden { 0.0 } else { 1.0 }) }
    /// Takes no mouse while an Agent's real input is under way (the page refuses keys then: note.html).
    pub fn deaf(&self, deaf: bool) { self.panel.setIgnoresMouseEvents(deaf) }
    pub fn typing(&self, typing: bool) { self.panel.ivars().set(typing) }
    pub fn number(&self) -> i64 { self.panel.windowNumber() as i64 }
}

/// The pointer, in our coordinates.
pub fn pointer() -> (f64, f64) { let at = NSEvent::mouseLocation(); (at.x, height() - at.y) }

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
    rows.iter().filter_map(|row| {
        let value = |name: &str| row.objectForKey(&NSString::from_str(name));
        let number = |name: &str| value(name).and_then(|v| v.downcast::<NSNumber>().ok()).map(|n| n.as_f64());
        let text = |name: &str| value(name).and_then(|v| v.downcast::<NSString>().ok()).map(|s| s.to_string()).unwrap_or_default();
        let pid = number("kCGWindowOwnerPID")? as i64;
        if pid == own || number("kCGWindowLayer")? != 0.0 || number("kCGWindowAlpha").unwrap_or(1.0) <= 0.01 { return None }
        let bounds = value("kCGWindowBounds")?.downcast::<NSDictionary>().ok()?;
        let side = |name: &str| bounds.objectForKey(&NSString::from_str(name)).and_then(|v| v.downcast::<NSNumber>().ok()).map(|n| n.as_f64());
        Some(Win { id: number("kCGWindowNumber")? as i64, pid, app: text("kCGWindowOwnerName"), title: text("kCGWindowName"),
            rect: Rect::new(side("X")?, side("Y")?, side("Width")?, side("Height")?) })
    }).collect()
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
    pub fn state(&self) -> (f64, bool, bool) { (self.panel.alphaValue(), self.panel.isKeyWindow(), NSApplication::sharedApplication(main_thread()).isActive()) }
}

/// Development builds only: one of this program's own windows as a PNG (which takes no screen recording permission).
#[cfg(debug_assertions)]
pub fn picture(number: i64, file: &str) -> bool {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" { fn CGWindowListCreateImage(bounds: CGRect, options: u32, window: u32, image: u32) -> *mut AnyObject; }
    unsafe {
        let nowhere = CGRect::new(CGPoint::new(f64::INFINITY, f64::INFINITY), CGSize::new(0.0, 0.0));
        let image = CGWindowListCreateImage(nowhere, 8, number as u32, 0);
        if image.is_null() { return false }
        let Some(class) = AnyClass::get(c"NSBitmapImageRep") else { return false };
        let made: *mut AnyObject = msg_send![class, alloc];
        let send: extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> *mut AnyObject = std::mem::transmute(objc2::ffi::objc_msgSend as *const ());
        let made = send(made, sel!(initWithCGImage:), image);
        let none = NSDictionary::<NSString, AnyObject>::new();
        let data: *mut AnyObject = msg_send![made, representationUsingType: 4usize, properties: &*none];
        !data.is_null() && msg_send![data, writeToFile: &*NSString::from_str(file), atomically: true]
    }
}
