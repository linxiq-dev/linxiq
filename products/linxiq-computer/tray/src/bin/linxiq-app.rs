//! linxiq.app's launcher stays the tray's parent for macOS privacy permissions.
//! Development builds can update their tray in <home>/app without changing the app's signature.
//! Distribution builds launch the tray that was packaged with their Node and GStreamer runtime.
use std::path::PathBuf;
use std::process::{exit, Command};

fn main() {
    let exe = std::env::current_exe().expect("own path");
    if cfg!(target_os = "macos") && std::env::var_os(OPENED_BY_UPDATE).is_some() {
        if let Some(app) = exe.ancestors().nth(3) { end_running(app, 20) }
    }
    let home = std::env::var_os("LINXIQ_HOME").map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".local/share/linxiq"));
    let installed = exe.with_file_name("linxiq-tray");
    let updated = home.join("app/linxiq-tray");
    let portable = exe.parent().is_some_and(|dir| dir.join("../Resources/node/bin/node").is_file());
    let tray = if portable || !updated.is_file() { installed } else { updated };
    if !tray.is_file() { eprintln!("linxiq-tray not found"); exit(1) }
    let status = Command::new(tray).args(std::env::args_os().skip(1)).env("LINXIQ_APP", &exe).env_remove(OPENED_BY_UPDATE).status();
    exit(status.ok().and_then(|s| s.code()).unwrap_or(1))
}

/// Set in what the update scripts up to 0.10.23-rc.56 opened (self-update.js).
const OPENED_BY_UPDATE: &str = "LINXIQ_UPDATE_APART";

/// Ends the linxiq of this app that still runs. Such a script missed a linxiq that had the variable itself: it put the new
/// app in place under the old one, which went on, and opened this one beside it. After an update that went well there is
/// none. The programs are those of that script: not an Agent's linxiq-mcp, which goes on with the new app. pkill leaves out
/// its own ancestors, so not this one.
fn end_running(app: &std::path::Path, seconds: u32) {
    let script = r#"all="$1/Contents/Resources/linxiq.mjs (daemon|start)|$1/Contents/MacOS/(linxiq-[^m]|lib|[^l])|$1/Contents/Helpers/"
/usr/bin/pkill -TERM -f "$all" || exit 0
i=0; while /usr/bin/pgrep -f "$all" >/dev/null && [ $i -lt $(($2 * 5)) ]; do sleep 0.2; i=$((i+1)); done
/usr/bin/pkill -KILL -f "$all"; exit 0"#;
    let _ = Command::new("/bin/sh").args(["-c", script, "sh"]).arg(app).arg(seconds.to_string()).status();
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::{fs, process::Child, thread::sleep, time::Duration};

    #[test]
    fn the_linxiq_an_update_left_running_ends_and_an_agents_program_stays() {
        let root = std::env::temp_dir().join(format!("linxiq-app-{}", std::process::id()));
        let app = root.join("linxiq.app");
        let start = |path: &str, args: &[&str], trap: &str| -> Child {
            let file = app.join("Contents").join(path);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, format!("{trap}\nwhile :; do sleep 0.1; done\n")).unwrap();
            Command::new("/bin/sh").arg(&file).args(args).spawn().unwrap()
        };
        let mut old = [start("MacOS/linxiq-app", &[], ""), start("MacOS/linxiq-tray", &[], "trap '' TERM"),
            start("Resources/linxiq.mjs", &["daemon"], ""), start("Helpers/one", &[], "")];
        let mut agent = start("MacOS/linxiq-mcp", &["mcp"], "");
        sleep(Duration::from_millis(300));
        end_running(&app, 1);
        sleep(Duration::from_millis(200));
        let ended: Vec<bool> = old.iter_mut().map(|child| child.try_wait().unwrap().is_some()).collect();
        let kept = agent.try_wait().unwrap().is_none();
        for child in old.iter_mut().chain([&mut agent]) { let _ = child.kill(); let _ = child.wait(); }
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(ended, [true; 4]);
        assert!(kept);
    }
}
