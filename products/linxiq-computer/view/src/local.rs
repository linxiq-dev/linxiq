//! This computer's side of the 工具 menu: choosing files to send (the system's own dialog), opening the downloads
//! folder, and saving a screenshot of the remote picture.
use std::path::PathBuf;

/// The files the person picks in the system's open dialog (several allowed); empty when they cancel. Blocks: call it
/// off the window's thread.
pub fn pick_files() -> Vec<String> {
    #[cfg(windows)]
    { windows::pick_files() }
    #[cfg(target_os = "macos")]
    {
        let script = "set picked to choose file with prompt \"选择要发送到对方电脑的文件\" with multiple selections allowed\nset out to \"\"\nrepeat with f in picked\nset out to out & POSIX path of f & linefeed\nend repeat\nreturn out";
        std::process::Command::new("/usr/bin/osascript").args(["-e", script]).output().ok().filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).lines().map(str::trim).filter(|l| !l.is_empty()).map(String::from).collect()).unwrap_or_default()
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("zenity").args(["--file-selection", "--multiple", "--separator=\n"]).output().ok().filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).lines().filter(|l| !l.is_empty()).map(String::from).collect()).unwrap_or_default()
    }
}

/// Native single-file chooser; the runtime still verifies every selected package.
pub fn pick_plugin() -> Option<String> {
    #[cfg(windows)]
    { windows::pick_plugin() }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("/usr/bin/osascript")
            .args(["-e", "POSIX path of (choose file with prompt \"选择签名插件包\" of type {\"lxp\"})"])
            .output().ok().filter(|o|o.status.success())
            .map(|o|String::from_utf8_lossy(&o.stdout).trim_end().to_owned())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("zenity").args(["--file-selection","--title=选择签名插件包","--file-filter=*.lxp"])
            .output().ok().filter(|o|o.status.success())
            .map(|o|String::from_utf8_lossy(&o.stdout).trim_end().to_owned())
    }
}

fn home() -> Option<PathBuf> { std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from) }

/// Where downloaded files go (the runtime puts them in the person's 下载 folder).
pub fn downloads() -> Option<PathBuf> { home().map(|h| h.join("Downloads")).filter(|p| p.is_dir()) }

/// Show a folder in Finder or Explorer.
pub fn open_folder(path: &std::path::Path) {
    let program = if cfg!(windows) { "explorer.exe" } else if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    let _ = std::process::Command::new(program).arg(path).spawn();
}

/// Local time as "2026-11-22 14.03.05" (for a file name).
fn stamp() -> String {
    #[cfg(windows)]
    { windows::stamp() }
    #[cfg(unix)]
    unsafe {
        let now = libc::time(std::ptr::null_mut());
        let mut tm: libc::tm = std::mem::zeroed();
        libc::localtime_r(&now, &mut tm);
        format!("{:04}-{:02}-{:02} {:02}.{:02}.{:02}", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec)
    }
}

/// Save the picture as a PNG on the desktop (else in the home folder): its path.
pub fn save_screenshot(title: &str, width: u32, height: u32, rgb: &[u8]) -> Result<PathBuf, String> {
    let folder = home().map(|h| h.join("Desktop")).filter(|p| p.is_dir()).or_else(home).ok_or("找不到桌面文件夹")?;
    let safe: String = title.chars().map(|c| if "\\/:*?\"<>|".contains(c) { '_' } else { c }).collect();
    let path = folder.join(format!("{safe} {}.png", stamp()));
    let file = std::fs::File::create(&path).map_err(|e| e.to_string())?;
    let mut encoder = png::Encoder::new(std::io::BufWriter::new(file), width, height);
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
    writer.write_image_data(rgb).map_err(|e| e.to_string())?;
    Ok(path)
}

#[cfg(windows)]
mod windows {
    use windows_sys::Win32::UI::Controls::Dialogs::{GetOpenFileNameW, OFN_ALLOWMULTISELECT, OFN_EXPLORER, OFN_FILEMUSTEXIST, OPENFILENAMEW};

    pub fn pick_plugin() -> Option<String> {
        use windows_sys::Win32::UI::Controls::Dialogs::{OFN_NOCHANGEDIR, OFN_PATHMUSTEXIST};
        let mut buffer = vec![0u16; 32768];
        let title: Vec<u16> = "选择签名插件包\0".encode_utf16().collect();
        let filter: Vec<u16> = "灵栖插件 (*.lxp)\0*.lxp\0\0".encode_utf16().collect();
        let mut dialog: OPENFILENAMEW = unsafe { std::mem::zeroed() };
        dialog.lStructSize = std::mem::size_of::<OPENFILENAMEW>() as u32;
        dialog.lpstrFile = buffer.as_mut_ptr();
        dialog.nMaxFile = buffer.len() as u32;
        dialog.lpstrTitle = title.as_ptr();
        dialog.lpstrFilter = filter.as_ptr();
        dialog.Flags = OFN_EXPLORER | OFN_FILEMUSTEXIST | OFN_NOCHANGEDIR | OFN_PATHMUSTEXIST;
        if unsafe { GetOpenFileNameW(&mut dialog) } == 0 { return None; }
        String::from_utf16(&buffer[..buffer.iter().position(|b| *b==0)?]).ok()
    }

    pub fn pick_files() -> Vec<String> {
        let mut buffer = vec![0u16; 64 * 1024];
        let title: Vec<u16> = "选择要发送到对方电脑的文件\0".encode_utf16().collect();
        let mut dialog: OPENFILENAMEW = unsafe { std::mem::zeroed() };
        dialog.lStructSize = std::mem::size_of::<OPENFILENAMEW>() as u32;
        dialog.lpstrFile = buffer.as_mut_ptr();
        dialog.nMaxFile = buffer.len() as u32;
        dialog.lpstrTitle = title.as_ptr();
        dialog.Flags = OFN_ALLOWMULTISELECT | OFN_EXPLORER | OFN_FILEMUSTEXIST;
        if unsafe { GetOpenFileNameW(&mut dialog) } == 0 { return Vec::new() }
        // One file: its full path. Several: the folder, then each name, each ended by a NUL, the list by two.
        let parts: Vec<String> = buffer.split(|&u| u == 0).take_while(|part| !part.is_empty()).map(String::from_utf16_lossy).collect();
        match parts.as_slice() {
            [] => Vec::new(),
            [one] => vec![one.clone()],
            [folder, names @ ..] => names.iter().map(|name| std::path::Path::new(folder).join(name).to_string_lossy().into_owned()).collect(),
        }
    }

    pub fn stamp() -> String {
        let mut t: windows_sys::Win32::Foundation::SYSTEMTIME = unsafe { std::mem::zeroed() };
        unsafe { windows_sys::Win32::System::SystemInformation::GetLocalTime(&mut t) };
        format!("{:04}-{:02}-{:02} {:02}.{:02}.{:02}", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond)
    }
}
