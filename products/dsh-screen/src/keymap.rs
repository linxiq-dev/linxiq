//! Keys by W3C `KeyboardEvent.code` and their PC scan codes (set 1), one table for both ends of remote input:
//! dsh-screen injects a viewer's key on Windows by its scan code (the controlled computer's layout and input
//! method then treat it as its own keyboard's), and linxiq's remote window (products/linxiq-computer/view
//! includes this file) names a key its keyboard hook takes by its scan code or virtual key.
//!
//! `vk` is set for keys injected and recognised by Windows virtual key rather than scan code (Pause,
//! PrintScreen and Num Lock share or lack stable scan codes; media and browser keys have none).
#![allow(dead_code)]

pub struct Key {
    pub code: &'static str,
    pub scan: u16,
    pub extended: bool,
    pub vk: u16,
}

const fn k(code: &'static str, scan: u16) -> Key { Key { code, scan, extended: false, vk: 0 } }
const fn e(code: &'static str, scan: u16) -> Key { Key { code, scan, extended: true, vk: 0 } }
const fn v(code: &'static str, vk: u16, extended: bool) -> Key { Key { code, scan: 0, extended, vk } }

pub const KEYS: &[Key] = &[
    k("Escape", 0x01), k("Digit1", 0x02), k("Digit2", 0x03), k("Digit3", 0x04), k("Digit4", 0x05), k("Digit5", 0x06),
    k("Digit6", 0x07), k("Digit7", 0x08), k("Digit8", 0x09), k("Digit9", 0x0A), k("Digit0", 0x0B), k("Minus", 0x0C),
    k("Equal", 0x0D), k("Backspace", 0x0E), k("Tab", 0x0F), k("KeyQ", 0x10), k("KeyW", 0x11), k("KeyE", 0x12),
    k("KeyR", 0x13), k("KeyT", 0x14), k("KeyY", 0x15), k("KeyU", 0x16), k("KeyI", 0x17), k("KeyO", 0x18),
    k("KeyP", 0x19), k("BracketLeft", 0x1A), k("BracketRight", 0x1B), k("Enter", 0x1C), k("ControlLeft", 0x1D),
    k("KeyA", 0x1E), k("KeyS", 0x1F), k("KeyD", 0x20), k("KeyF", 0x21), k("KeyG", 0x22), k("KeyH", 0x23),
    k("KeyJ", 0x24), k("KeyK", 0x25), k("KeyL", 0x26), k("Semicolon", 0x27), k("Quote", 0x28), k("Backquote", 0x29),
    k("ShiftLeft", 0x2A), k("Backslash", 0x2B), k("KeyZ", 0x2C), k("KeyX", 0x2D), k("KeyC", 0x2E), k("KeyV", 0x2F),
    k("KeyB", 0x30), k("KeyN", 0x31), k("KeyM", 0x32), k("Comma", 0x33), k("Period", 0x34), k("Slash", 0x35),
    k("ShiftRight", 0x36), k("NumpadMultiply", 0x37), k("AltLeft", 0x38), k("Space", 0x39), k("CapsLock", 0x3A),
    k("F1", 0x3B), k("F2", 0x3C), k("F3", 0x3D), k("F4", 0x3E), k("F5", 0x3F), k("F6", 0x40), k("F7", 0x41),
    k("F8", 0x42), k("F9", 0x43), k("F10", 0x44), k("ScrollLock", 0x46), k("Numpad7", 0x47), k("Numpad8", 0x48),
    k("Numpad9", 0x49), k("NumpadSubtract", 0x4A), k("Numpad4", 0x4B), k("Numpad5", 0x4C), k("Numpad6", 0x4D),
    k("NumpadAdd", 0x4E), k("Numpad1", 0x4F), k("Numpad2", 0x50), k("Numpad3", 0x51), k("Numpad0", 0x52),
    k("NumpadDecimal", 0x53), k("IntlBackslash", 0x56), k("F11", 0x57), k("F12", 0x58), k("NumpadEqual", 0x59),
    k("F13", 0x64), k("F14", 0x65), k("F15", 0x66), k("F16", 0x67), k("F17", 0x68), k("F18", 0x69), k("F19", 0x6A),
    k("F20", 0x6B), k("F21", 0x6C), k("F22", 0x6D), k("F23", 0x6E), k("KanaMode", 0x70), k("Lang2", 0x71),
    k("Lang1", 0x72), k("IntlRo", 0x73), k("F24", 0x76), k("Convert", 0x79), k("NonConvert", 0x7B), k("IntlYen", 0x7D),
    k("NumpadComma", 0x7E),
    e("NumpadEnter", 0x1C), e("ControlRight", 0x1D), e("NumpadDivide", 0x35), e("AltRight", 0x38), e("Home", 0x47),
    e("ArrowUp", 0x48), e("PageUp", 0x49), e("ArrowLeft", 0x4B), e("ArrowRight", 0x4D), e("End", 0x4F),
    e("ArrowDown", 0x50), e("PageDown", 0x51), e("Insert", 0x52), e("Delete", 0x53), e("MetaLeft", 0x5B),
    e("MetaRight", 0x5C), e("ContextMenu", 0x5D),
    v("PrintScreen", 0x2C, true), v("Pause", 0x13, false), v("NumLock", 0x90, true),
    v("BrowserBack", 0xA6, true), v("BrowserForward", 0xA7, true), v("BrowserRefresh", 0xA8, true), v("BrowserStop", 0xA9, true),
    v("BrowserSearch", 0xAA, true), v("BrowserFavorites", 0xAB, true), v("BrowserHome", 0xAC, true),
    v("AudioVolumeMute", 0xAD, true), v("AudioVolumeDown", 0xAE, true), v("AudioVolumeUp", 0xAF, true),
    v("MediaTrackNext", 0xB0, true), v("MediaTrackPrevious", 0xB1, true), v("MediaStop", 0xB2, true),
    v("MediaPlayPause", 0xB3, true), v("LaunchMail", 0xB4, true),
];

pub fn by_code(code: &str) -> Option<&'static Key> { KEYS.iter().find(|key| key.code == code) }

/// A key a keyboard reports: by virtual key for the keys injected that way, else by scan code.
pub fn reported(vk: u16, scan: u16, extended: bool) -> Option<&'static Key> {
    KEYS.iter().find(|key| key.vk != 0 && key.vk == vk)
        .or_else(|| KEYS.iter().find(|key| key.vk == 0 && key.scan == scan && key.extended == extended))
}
