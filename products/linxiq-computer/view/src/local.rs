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

/// Native folder chooser; blocks, so call off the UI thread.
pub fn pick_folder(initial: Option<&str>) -> Option<String> {
    #[cfg(windows)]
    { windows::pick_folder(initial) }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("/usr/bin/osascript");
        if let Some(dir) = initial.filter(|s| !s.trim().is_empty() && std::path::Path::new(s.trim()).is_dir()) {
            cmd.args([
                "-e",
                "on run argv\nset p to POSIX file (item 1 of argv)\nreturn POSIX path of (choose folder with prompt \"选择存储目录\" default location p)\nend run",
                "--",
                dir.trim(),
            ]);
        } else {
            cmd.args(["-e", "POSIX path of (choose folder with prompt \"选择存储目录\")"]);
        }
        cmd.output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| {
                let s = String::from_utf8_lossy(&o.stdout).trim_end().to_owned();
                if s.len() > 1 { s.trim_end_matches('/').to_owned() } else { s }
            })
            .filter(|s| !s.is_empty())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let mut cmd = std::process::Command::new("zenity");
        cmd.args(["--file-selection", "--directory", "--title=选择存储目录"]);
        if let Some(dir) = initial.filter(|s| !s.trim().is_empty() && std::path::Path::new(s.trim()).is_dir()) {
            cmd.arg(format!("--filename={}/", dir.trim().trim_end_matches('/')));
        }
        cmd.output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim_end().to_owned())
            .filter(|s| !s.is_empty())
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

    pub fn pick_folder(initial: Option<&str>) -> Option<String> {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let script = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$code = @'
using System;
using System.Runtime.InteropServices;
public class LinxiqFolderPicker {
    [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] class FileOpenDialog {}
    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IFileOpenDialog {
        [PreserveSig] int Show(IntPtr parent);
        void SetFileTypes(); void SetFileTypeIndex(); void GetFileTypeIndex(); void Advise(); void Unadvise();
        void SetOptions(uint fos); void GetOptions(out uint fos);
        void SetDefaultFolder(IShellItem psi); void SetFolder(IShellItem psi);
        void GetFolder(out IShellItem psi); void GetCurrentSelection(out IShellItem psi);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name); void GetFileName();
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel(); void SetFileNameLabel();
        void GetResult(out IShellItem psi);
    }
    [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellItem {
        void BindToHandler(); void GetParent();
        void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
    }
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    static extern int SHCreateItemFromParsingName(string path, IntPtr pbc, ref Guid riid, out IShellItem ppv);
    public static string Pick(string initial) {
        var dlg = (IFileOpenDialog)new FileOpenDialog();
        dlg.SetOptions(0x20u | 0x40u | 0x800u);
        dlg.SetTitle("选择存储目录");
        if (!string.IsNullOrEmpty(initial) && System.IO.Directory.Exists(initial)) {
            Guid iid = new Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe");
            IShellItem item;
            if (SHCreateItemFromParsingName(initial, IntPtr.Zero, ref iid, out item) == 0 && item != null) dlg.SetFolder(item);
        }
        if (dlg.Show(IntPtr.Zero) != 0) return "";
        IShellItem res;
        dlg.GetResult(out res);
        string path;
        res.GetDisplayName(0x80058000u, out path);
        return path ?? "";
    }
}
'@
try {
    Add-Type -TypeDefinition $code -ErrorAction Stop | Out-Null
    $p = [LinxiqFolderPicker]::Pick($env:LINXIQ_PICK_INIT)
    if ($p) { Write-Output $p }
} catch {
    Add-Type -AssemblyName System.Windows.Forms
    $d = New-Object System.Windows.Forms.FolderBrowserDialog
    $d.Description = "选择存储目录"
    if ($env:LINXIQ_PICK_INIT -and (Test-Path $env:LINXIQ_PICK_INIT)) { $d.SelectedPath = $env:LINXIQ_PICK_INIT }
    if ($d.ShowDialog() -eq "OK") { Write-Output $d.SelectedPath }
}
"#;
        let utf16: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
        let encoded = encode_base64(&utf16);
        let system_root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
        let ps = std::path::Path::new(&system_root).join("System32\\WindowsPowerShell\\v1.0\\powershell.exe");
        let mut cmd = std::process::Command::new(ps);
        cmd.args(["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", &encoded])
            .creation_flags(CREATE_NO_WINDOW);
        if let Some(dir) = initial.filter(|s| !s.trim().is_empty()) {
            cmd.env("LINXIQ_PICK_INIT", dir.trim());
        }
        cmd.output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
            .filter(|s| !s.is_empty())
    }

    fn encode_base64(bytes: &[u8]) -> String {
        const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
        for chunk in bytes.chunks(3) {
            let b0 = chunk[0] as u32;
            let b1 = *chunk.get(1).unwrap_or(&0) as u32;
            let b2 = *chunk.get(2).unwrap_or(&0) as u32;
            let n = (b0 << 16) | (b1 << 8) | b2;
            out.push(TABLE[((n >> 18) & 63) as usize] as char);
            out.push(TABLE[((n >> 12) & 63) as usize] as char);
            out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 63) as usize] as char } else { '=' });
            out.push(if chunk.len() > 2 { TABLE[(n & 63) as usize] as char } else { '=' });
        }
        out
    }

    pub fn stamp() -> String {
        let mut t: windows_sys::Win32::Foundation::SYSTEMTIME = unsafe { std::mem::zeroed() };
        unsafe { windows_sys::Win32::System::SystemInformation::GetLocalTime(&mut t) };
        format!("{:04}-{:02}-{:02} {:02}.{:02}.{:02}", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond)
    }
}
