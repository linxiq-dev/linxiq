//! Local OS permissions and startup preferences used by the tray and desktop settings.

/// The service records that Agents may operate the sign-in screen and UAC prompts, run elevated: Windows asks (UAC).
#[cfg(windows)]
pub fn allow_agents_on_secure_desktop() {
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;
    let Some(service) = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.join("linxiq-service.exe")))
    else {
        return;
    };
    let wide = |text: &str| {
        text.encode_utf16()
            .chain(std::iter::once(0))
            .collect::<Vec<u16>>()
    };
    let (verb, file, args) = (
        wide("runas"),
        wide(&service.display().to_string()),
        wide("allow-agents-on-secure-desktop"),
    );
    unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            file.as_ptr(),
            args.as_ptr(),
            std::ptr::null(),
            SW_HIDE,
        )
    };
}

/// macOS: start at login with a LaunchAgent that opens this app (the Windows installer has its own entries).
#[cfg(target_os = "macos")]
pub mod login_item {
    use std::path::PathBuf;
    const LABEL: &str = "com.linxiq.desktop";
    fn plist() -> PathBuf {
        PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
            .join("Library/LaunchAgents")
            .join(format!("{LABEL}.plist"))
    }
    pub fn enabled() -> bool {
        plist().exists()
    }
    pub fn set(on: bool) {
        if !on {
            let _ = std::fs::remove_file(plist());
            return;
        }
        // linxiq.app's own executable (it starts this tray), not the tray in <home>/app.
        let Some(exe) = std::env::var_os("LINXIQ_APP")
            .map(std::path::PathBuf::from)
            .or_else(|| {
                let exe = std::env::current_exe().ok()?;
                ["linxiq-app", "linxiq-tray"]
                    .into_iter()
                    .map(|name| exe.with_file_name(name))
                    .find(|path| path.is_file())
            })
        else {
            return;
        };
        let escape = |s: String| {
            s.replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;")
        };
        let body = format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict>\n  <key>Label</key><string>{LABEL}</string>\n  <key>ProgramArguments</key><array><string>{}</string></array>\n  <key>RunAtLoad</key><true/>\n  <key>ProcessType</key><string>Interactive</string>\n</dict></plist>\n", escape(exe.display().to_string()));
        if let Some(dir) = plist().parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(plist(), body);
    }
}

/// macOS privacy permissions this computer needs to be viewed and controlled: Screen Recording
/// (dsh-screen's capture) and Accessibility (its keyboard and mouse). Asked as linxiq, the app.
#[cfg(target_os = "macos")]
pub mod privacy {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
    }
    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> bool;
    }
    pub fn screen() -> bool {
        unsafe { CGPreflightScreenCaptureAccess() }
    }
    pub fn input() -> bool {
        unsafe { AXIsProcessTrusted() }
    }
    /// Shows the system's request once (and lists linxiq in Settings); later calls do nothing.
    pub fn request_screen() {
        unsafe {
            CGRequestScreenCaptureAccess();
        }
    }
    pub fn open(pane: &str) {
        let _ = std::process::Command::new("open")
            .arg(format!(
                "x-apple.systempreferences:com.apple.preference.security?{pane}"
            ))
            .spawn();
    }
}
