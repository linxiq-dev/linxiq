//! linxiq.app's launcher stays the tray's parent for macOS privacy permissions.
//! Development builds can update their tray in <home>/app without changing the app's signature.
//! Distribution builds launch the tray that was packaged with their Node and GStreamer runtime.
use std::path::PathBuf;
use std::process::{exit, Command};

fn main() {
    let exe = std::env::current_exe().expect("own path");
    let home = std::env::var_os("LINXIQ_HOME").map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".local/share/linxiq"));
    let installed = exe.with_file_name("linxiq-tray");
    let updated = home.join("app/linxiq-tray");
    let portable = exe.parent().is_some_and(|dir| dir.join("../Resources/node/bin/node").is_file());
    let tray = if portable || !updated.is_file() { installed } else { updated };
    if !tray.is_file() { eprintln!("linxiq-tray not found"); exit(1) }
    let status = Command::new(tray).args(std::env::args_os().skip(1)).env("LINXIQ_APP", &exe).status();
    exit(status.ok().and_then(|s| s.code()).unwrap_or(1))
}
