//! Move one identified browser window, without moving other windows of the app.
use std::{ffi::{c_char, c_void}, ptr, time::{Duration, Instant}};

type Ref = *const c_void;
#[repr(C)]
#[derive(Default)]
struct Rect { x: f64, y: f64, width: f64, height: f64 }

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFArrayGetCount(a: Ref) -> isize;
    fn CFArrayGetValueAtIndex(a: Ref, i: isize) -> Ref;
    fn CFArrayCreate(allocator: Ref, items: *const Ref, count: isize, callbacks: Ref) -> Ref;
    fn CFNumberCreate(allocator: Ref, kind: i32, value: *const i64) -> Ref;
    fn CFNumberGetValue(n: Ref, kind: i32, value: *mut i64) -> bool;
    fn CFDictionaryGetValue(d: Ref, key: Ref) -> Ref;
    fn CFRelease(value: Ref);
    fn CFRunLoopRunInMode(mode: Ref, seconds: f64, return_after: bool) -> i32;
    static kCFRunLoopDefaultMode: Ref;
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGWindowListCopyWindowInfo(options: u32, relative: u32) -> Ref;
    fn CGRectMakeWithDictionaryRepresentation(dictionary: Ref, rect: *mut Rect) -> bool;
    static kCGWindowOwnerPID: Ref;
    static kCGWindowNumber: Ref;
    static kCGWindowBounds: Ref;
    static kCGWindowLayer: Ref;
}

#[link(name = "objc")]
extern "C" {
    fn objc_getClass(name: *const c_char) -> Ref;
    fn sel_registerName(name: *const c_char) -> Ref;
    fn class_getInstanceMethod(class: Ref, selector: Ref) -> Ref;
    fn objc_msgSend();
    fn objc_autoreleasePoolPush() -> Ref;
    fn objc_autoreleasePoolPop(pool: Ref);
}

struct Owned(Ref);
impl Drop for Owned {
    fn drop(&mut self) { if !self.0.is_null() { unsafe { CFRelease(self.0) } } }
}
unsafe fn number(value: Ref) -> Option<i64> {
    let mut out = 0;
    (!value.is_null() && CFNumberGetValue(value, 4, &mut out)).then_some(out)
}
unsafe fn array(value: Ref) -> impl Iterator<Item = Ref> {
    let count = if value.is_null() { 0 } else { CFArrayGetCount(value) };
    (0..count).map(move |i| CFArrayGetValueAtIndex(value, i))
}

fn select_window(rows: impl Iterator<Item = (u32, Rect)>, wanted: &[i32]) -> Option<u32> {
    let mut ranked = rows.filter_map(|(id, rect)| {
        let found = [rect.x, rect.y, rect.width, rect.height];
        let errors = found.into_iter().zip(wanted).map(|(a, b)| (a - f64::from(*b)).abs()).collect::<Vec<_>>();
        errors.iter().all(|error| *error <= 18.0).then_some((errors.iter().sum::<f64>(), id))
    }).collect::<Vec<_>>();
    ranked.sort_by(|a, b| a.0.total_cmp(&b.0));
    let (distance, id) = *ranked.first()?;
    (!ranked.get(1).is_some_and(|next| next.0 - distance < 3.0)).then_some(id)
}
unsafe fn window_number(pid: i32, wanted: &[i32]) -> Option<u32> {
    let windows = Owned(CGWindowListCopyWindowInfo(16, 0));
    let rows = array(windows.0).filter_map(|row| {
        if number(CFDictionaryGetValue(row, kCGWindowOwnerPID)) != Some(i64::from(pid)) ||
            number(CFDictionaryGetValue(row, kCGWindowLayer)) != Some(0) { return None; }
        let id = u32::try_from(number(CFDictionaryGetValue(row, kCGWindowNumber))?).ok()?;
        let bounds = CFDictionaryGetValue(row, kCGWindowBounds);
        let mut rect = Rect::default();
        (!bounds.is_null() && CGRectMakeWithDictionaryRepresentation(bounds, &mut rect)).then_some((id, rect))
    });
    select_window(rows, wanted)
}

unsafe fn move_to_current_space(window: u32) -> bool {
    let sky = libc::dlopen(c"/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight".as_ptr(), libc::RTLD_LAZY);
    if sky.is_null() { return false; }
    let connection = libc::dlsym(sky, c"SLSMainConnectionID".as_ptr());
    let active = libc::dlsym(sky, c"SLSGetActiveSpace".as_ptr());
    let spaces = libc::dlsym(sky, c"SLSCopySpacesForWindows".as_ptr());
    let kind = libc::dlsym(sky, c"SLSSpaceGetType".as_ptr());
    if [connection, active, spaces, kind].iter().any(|symbol| symbol.is_null()) { return false; }
    let connection: unsafe extern "C" fn() -> i32 = std::mem::transmute(connection);
    let active: unsafe extern "C" fn(i32) -> u64 = std::mem::transmute(active);
    let spaces: unsafe extern "C" fn(i32, i32, Ref) -> Ref = std::mem::transmute(spaces);
    let kind: unsafe extern "C" fn(i32, u64) -> i32 = std::mem::transmute(kind);
    let connection = connection();
    let target = active(connection);
    if target == 0 || kind(connection, target) != 0 { return false; }
    let value = Owned(CFNumberCreate(ptr::null(), 4, &i64::from(window)));
    if value.0.is_null() { return false; }
    let ids = Owned(CFArrayCreate(ptr::null(), &value.0, 1, ptr::null()));
    if ids.0.is_null() { return false; }
    let locations = || {
        let set = Owned(spaces(connection, 7, ids.0));
        array(set.0).filter_map(|n| number(n).and_then(|id| u64::try_from(id).ok())).collect::<Vec<_>>()
    };
    let original = locations();
    if original == [target] { return true; }
    if original.len() != 1 || kind(connection, original[0]) != 0 { return false; }

    let class = objc_getClass(c"SLSBridgedMoveWindowsToManagedSpaceOperation".as_ptr());
    let init = sel_registerName(c"initWithWindows:spaceID:".as_ptr());
    let perform = sel_registerName(c"performWithWMBridgeDelegate".as_ptr());
    if class.is_null() || class_getInstanceMethod(class, init).is_null() ||
        class_getInstanceMethod(class, perform).is_null() { return false; }
    let msg = objc_msgSend as *const ();
    let allocate: unsafe extern "C" fn(Ref, Ref) -> Ref = std::mem::transmute(msg);
    let initialize: unsafe extern "C" fn(Ref, Ref, Ref, u64) -> Ref = std::mem::transmute(msg);
    let invoke: unsafe extern "C" fn(Ref, Ref) = std::mem::transmute(msg);
    let object = allocate(class, sel_registerName(c"alloc".as_ptr()));
    let operation = initialize(object, init, ids.0, target);
    if operation.is_null() { return false; }
    invoke(operation, perform);
    let deadline = Instant::now() + Duration::from_millis(1000);
    let moved = loop {
        if locations() == [target] { break true; }
        if Instant::now() >= deadline { break false; }
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.03, true);
    };
    invoke(operation, sel_registerName(c"release".as_ptr()));
    moved
}

pub fn move_browser_window(args: &[i32]) -> bool {
    let [pid, left, top, width, height] = args else { return false; };
    if *pid <= 0 || *width <= 0 || *height <= 0 { return false; }
    unsafe {
        let pool = objc_autoreleasePoolPush();
        let moved = window_number(*pid, &[*left, *top, *width, *height]).is_some_and(|id| move_to_current_space(id));
        objc_autoreleasePoolPop(pool);
        moved
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn rect(x: f64) -> Rect { Rect { x, y: 30.0, width: 720.0, height: 520.0 } }

    #[test]
    fn exact_agent_window_wins_and_ambiguity_refuses_to_move() {
        let desired = [50, 30, 720, 520];
        assert_eq!(select_window([(1, rect(55.0)), (2, rect(50.0))].into_iter(), &desired), Some(2));
        assert_eq!(select_window([(1, rect(50.0)), (2, rect(51.0))].into_iter(), &desired), None);
        assert_eq!(select_window([(1, rect(90.0))].into_iter(), &desired), None);
    }
}
