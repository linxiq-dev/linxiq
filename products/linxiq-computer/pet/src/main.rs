#![cfg_attr(windows, windows_subsystem = "windows")]
//! linxiq-pet: the desktop pet 小糯米, a transparent window on top of this computer's screen, started and fed by the
//! linxiq runtime (pet.js) when the person switches it on in the tray. Her character frames come from --assets
//! (downloaded on demand by the runtime, not part of the installer). She is drawn natively, no WebView: what she does
//! is behavior.rs, her pixels art.rs, her windows native.rs on Windows (layered windows) and mac.rs on macOS (Core
//! Animation layers). JSON lines:
//!
//!   args    --assets <dir with clips.json>  --prefs <json>
//!   stdin   { "type": "say", "text", "ms"? }     a bubble (an Agent operates this computer, a reminder)
//!           { "type": "act", "name" }            greet · talk · dance · walk · sit-toggle · sleep-toggle
//!           { "type": "bye" }                    wave goodbye, then exit
//!           { "type": "close" }                  exit at once (also when stdin closes)
//!           { "type": "debug", "shot"? }          → { "type": "debug", state, bubble, window, frames } (troubleshooting;
//!                                                shot: a path prefix for PNGs of her windows, macOS)
//!           { "type": "debug-play", "clip", "loop"?, "raw"? }   the debug panel (pet/debug-panel.mjs): play a clip,
//!           { "type": "debug-pause", "paused" } · { "type": "debug-step", "delta" } · { "type": "debug-rate", "rate" }
//!           { "type": "debug-walk", "dir", "run"?, "far"? }
//!           { "type": "debug-leave", "dir" } · { "type": "debug-drop", "height" } · { "type": "debug-home" }
//!           { "type": "debug-off" }               …pause, step, speed; walk, come in, leave, fall; back to herself
//!   stdout  { "type": "ready" }
//!           { "type": "prefs", "prefs" }         size, reminders, position: the runtime keeps them for next time
//!           { "type": "bye" }                    the person said goodbye from the pet's menu (switch it off)
//!           { "type": "error", "message" }
//!           { "type": "debug", ... }             the answer to stdin's debug
mod art;
mod behavior;
#[cfg(target_os = "macos")]
mod mac;
#[cfg(windows)]
mod native;

/// One JSON line to the runtime.
pub fn emit(value: serde_json::Value) {
    use std::io::Write;
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

fn main() {
    let arg = |name: &str| std::env::args().skip_while(|a| a != name).nth(1);
    let Some(assets) = arg("--assets").map(std::path::PathBuf::from).filter(|dir| dir.join("clips.json").is_file()) else {
        emit(serde_json::json!({ "type": "error", "message": "--assets must be a folder with clips.json (the character frames)" }));
        std::process::exit(2);
    };
    let prefs = arg("--prefs").and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok()).filter(|v| v.is_object()).unwrap_or_else(|| serde_json::json!({}));
    #[cfg(windows)]
    native::main(assets, prefs);
    #[cfg(target_os = "macos")]
    mac::main(assets, prefs);
    #[cfg(not(any(windows, target_os = "macos")))]
    { let _ = (assets, prefs); emit(serde_json::json!({ "type": "error", "message": "linxiq-pet runs on Windows and macOS" })); std::process::exit(1); }
}
