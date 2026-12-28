//! Unified lightweight install pointer discovery for linxiq-tray (M3.2, §3.4).
//!
//! Priority order (never hardcodes `%ProgramData%\linxiq`):
//! 1. `LINXIQ_HOME` environment variable
//! 2. Windows registry `HKLM\SOFTWARE\Linxiq` (`InstallDir`, `DataDir`, `Mode`)
//! 3. Windows registry `HKCU\SOFTWARE\Linxiq` (`InstallDir`, `DataDir`, `Mode`)
//! 4. `<exe_dir>\install.json` (plus `/etc/linxiq/install.json` and `~/.config/linxiq/install.json` on Unix)
//! 5. Fallback `%LOCALAPPDATA%\linxiq` (Windows) / `~/.local/share/linxiq` (macOS/Linux)

use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

pub const CLEAN_QUIT_FLAG: &str = "clean-quit.flag";
pub const TRAY_QUIT_FLAG: &str = "tray-quit.flag";
#[cfg(windows)]
const REGISTRY_SUBKEY: &str = "SOFTWARE\\Linxiq";

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct InstallPointer {
    pub install_dir: Option<PathBuf>,
    pub data_dir: Option<PathBuf>,
    pub mode: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Paths {
    pub install: PathBuf,
    pub home: PathBuf,
    pub node: PathBuf,
    pub program: PathBuf,
    /// A Windows service install: the service owns lifecycle in Session 0 + launches real-user daemon.
    pub service: bool,
    pub lab: bool,
}

fn non_empty_path(path: Option<PathBuf>) -> Option<PathBuf> {
    path.and_then(|p| {
        let text = p.to_string_lossy().trim().to_owned();
        if text.is_empty() {
            None
        } else {
            Some(PathBuf::from(text))
        }
    })
}

fn non_empty_string(value: Option<String>) -> Option<String> {
    value.and_then(|s| {
        let trimmed = s.trim().to_owned();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    })
}

/// Parse `install.json` accepting both camelCase (`installDir`, `dataDir`, `mode`)
/// and PascalCase (`InstallDir`, `DataDir`, `Mode`).
pub fn parse_install_json(text: &str) -> Option<InstallPointer> {
    let value: Value = serde_json::from_str(text).ok()?;
    let obj = value.as_object()?;
    let pick = |keys: &[&str]| -> Option<String> {
        keys.iter()
            .find_map(|k| obj.get(*k).and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    let pointer = InstallPointer {
        install_dir: pick(&["installDir", "InstallDir"]).map(PathBuf::from),
        data_dir: pick(&["dataDir", "DataDir"]).map(PathBuf::from),
        mode: pick(&["mode", "Mode"]),
    };
    if pointer.install_dir.is_none() && pointer.data_dir.is_none() && pointer.mode.is_none() {
        None
    } else {
        Some(pointer)
    }
}

fn read_install_json_file(file: &Path) -> Option<InstallPointer> {
    let content = fs::read_to_string(file).ok()?;
    parse_install_json(&content)
}

fn read_file_pointer(exe_dir: &Path) -> Option<InstallPointer> {
    if let Some(pointer) = read_install_json_file(&exe_dir.join("install.json")) {
        return Some(pointer);
    }
    #[cfg(not(windows))]
    {
        if let Some(pointer) = read_install_json_file(Path::new("/etc/linxiq/install.json")) {
            return Some(pointer);
        }
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
            if let Some(pointer) =
                read_install_json_file(&home.join(".config").join("linxiq").join("install.json"))
            {
                return Some(pointer);
            }
        }
    }
    None
}

#[cfg(windows)]
fn read_registry_pointer(root: windows_sys::Win32::System::Registry::HKEY) -> Option<InstallPointer> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, KEY_READ, KEY_WOW64_64KEY,
        REG_EXPAND_SZ, REG_SZ,
    };

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe fn read_reg_string(hkey: HKEY, name: &str) -> Option<String> {
        let wide_name = wide(name);
        let mut kind = 0u32;
        let mut bytes = 0u32;
        let rc = RegQueryValueExW(
            hkey,
            wide_name.as_ptr(),
            null(),
            &mut kind,
            null_mut(),
            &mut bytes,
        );
        if rc != ERROR_SUCCESS || bytes == 0 || (kind != REG_SZ && kind != REG_EXPAND_SZ) {
            return None;
        }
        let words = (bytes as usize).div_ceil(2);
        let mut buf = vec![0u16; words];
        let mut size = (words * 2) as u32;
        let rc = RegQueryValueExW(
            hkey,
            wide_name.as_ptr(),
            null(),
            &mut kind,
            buf.as_mut_ptr() as *mut u8,
            &mut size,
        );
        if rc != ERROR_SUCCESS {
            return None;
        }
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let text = String::from_utf16_lossy(&buf[..len]).trim().to_owned();
        if text.is_empty() {
            None
        } else {
            Some(text)
        }
    }

    unsafe {
        let subkey = wide(REGISTRY_SUBKEY);
        let mut hkey: HKEY = null_mut();
        if RegOpenKeyExW(
            root,
            subkey.as_ptr(),
            0,
            KEY_READ | KEY_WOW64_64KEY,
            &mut hkey,
        ) != ERROR_SUCCESS
        {
            return None;
        }
        let pointer = InstallPointer {
            install_dir: read_reg_string(hkey, "InstallDir").map(PathBuf::from),
            data_dir: read_reg_string(hkey, "DataDir").map(PathBuf::from),
            mode: read_reg_string(hkey, "Mode"),
        };
        RegCloseKey(hkey);
        if pointer.install_dir.is_none() && pointer.data_dir.is_none() && pointer.mode.is_none() {
            None
        } else {
            Some(pointer)
        }
    }
}

#[cfg(windows)]
fn read_hklm_pointer() -> Option<InstallPointer> {
    read_registry_pointer(windows_sys::Win32::System::Registry::HKEY_LOCAL_MACHINE)
}

#[cfg(windows)]
fn read_hkcu_pointer() -> Option<InstallPointer> {
    read_registry_pointer(windows_sys::Win32::System::Registry::HKEY_CURRENT_USER)
}

#[cfg(not(windows))]
fn read_hklm_pointer() -> Option<InstallPointer> {
    None
}

#[cfg(not(windows))]
fn read_hkcu_pointer() -> Option<InstallPointer> {
    None
}

fn is_service_mode(mode: &str) -> bool {
    matches!(mode.trim().to_ascii_lowercase().as_str(), "service" | "service-user")
}

/// Pure, deterministic path resolution shared by runtime discovery and unit tests.
#[allow(clippy::too_many_arguments)]
pub fn resolve_with(
    exe_dir: &Path,
    is_windows: bool,
    lab: bool,
    env_home: Option<PathBuf>,
    env_install_dir: Option<PathBuf>,
    env_mode: Option<String>,
    hklm: Option<InstallPointer>,
    hkcu: Option<InstallPointer>,
    file_pointer: Option<InstallPointer>,
    fallback_local_base: Option<PathBuf>,
) -> (PathBuf, PathBuf, bool) {
    if lab && is_windows {
        let home = non_empty_path(fallback_local_base)
            .unwrap_or_else(|| exe_dir.to_path_buf())
            .join("linxiq-lab");
        return (exe_dir.to_path_buf(), home, false);
    }

    let env_home = non_empty_path(env_home);
    let env_install_dir = non_empty_path(env_install_dir);
    let env_mode = non_empty_string(env_mode);

    let home = env_home
        .or_else(|| hklm.as_ref().and_then(|p| non_empty_path(p.data_dir.clone())))
        .or_else(|| hkcu.as_ref().and_then(|p| non_empty_path(p.data_dir.clone())))
        .or_else(|| {
            file_pointer
                .as_ref()
                .and_then(|p| non_empty_path(p.data_dir.clone()))
        })
        .unwrap_or_else(|| {
            non_empty_path(fallback_local_base)
                .unwrap_or_default()
                .join("linxiq")
        });

    let install = env_install_dir
        .or_else(|| hklm.as_ref().and_then(|p| non_empty_path(p.install_dir.clone())))
        .or_else(|| hkcu.as_ref().and_then(|p| non_empty_path(p.install_dir.clone())))
        .or_else(|| {
            file_pointer
                .as_ref()
                .and_then(|p| non_empty_path(p.install_dir.clone()))
        })
        .unwrap_or_else(|| exe_dir.to_path_buf());

    let mode = env_mode
        .or_else(|| hklm.as_ref().and_then(|p| non_empty_string(p.mode.clone())))
        .or_else(|| hkcu.as_ref().and_then(|p| non_empty_string(p.mode.clone())))
        .or_else(|| {
            file_pointer
                .as_ref()
                .and_then(|p| non_empty_string(p.mode.clone()))
        })
        .unwrap_or_default();

    let service = is_windows && is_service_mode(&mode);
    (install, home, service)
}

pub fn discover() -> Paths {
    let exe = std::env::current_exe().expect("own path");
    let exe_dir = exe.parent().expect("installation folder").to_path_buf();
    let lab = cfg!(windows)
        && exe
            .file_stem()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case("linxiq-lab"));
    let fallback_local_base = if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
    } else {
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local").join("share"))
    };
    let (install, home, service) = resolve_with(
        &exe_dir,
        cfg!(windows),
        lab,
        std::env::var_os("LINXIQ_HOME").map(PathBuf::from),
        std::env::var_os("LINXIQ_INSTALL_DIR").map(PathBuf::from),
        std::env::var("LINXIQ_MODE").ok(),
        read_hklm_pointer(),
        read_hkcu_pointer(),
        read_file_pointer(&exe_dir),
        fallback_local_base,
    );

    #[cfg(windows)]
    let (node, program) = (install.join("node").join("node.exe"), install.join("linxiq.mjs"));

    #[cfg(not(windows))]
    let (node, program) = {
        let resources = install
            .parent()
            .map(|contents| contents.join("Resources"))
            .unwrap_or_else(|| install.clone());
        let env = |name: &str| std::env::var_os(name).map(PathBuf::from);
        let bundled_node = resources.join("node/bin/node");
        let portable = bundled_node.is_file();
        let node = env("LINXIQ_NODE")
            .or_else(|| {
                [
                    bundled_node,
                    PathBuf::from("/opt/homebrew/bin/node"),
                    PathBuf::from("/usr/local/bin/node"),
                ]
                .into_iter()
                .find(|p| p.is_file())
            })
            .unwrap_or_else(|| PathBuf::from("node"));
        let mut programs = [
            home.join("app/linxiq.mjs"),
            resources.join("linxiq.mjs"),
            install.join("linxiq.mjs"),
        ];
        if portable {
            programs.swap(0, 1);
        }
        let program = env("LINXIQ_PROGRAM")
            .or_else(|| programs.into_iter().find(|p| p.is_file()))
            .unwrap_or_else(|| resources.join("linxiq.mjs"));
        (node, program)
    };

    Paths {
        install,
        home,
        node,
        program,
        service,
        lab,
    }
}

pub fn clean_quit_flag_path(home: &Path) -> PathBuf {
    home.join(CLEAN_QUIT_FLAG)
}

pub fn tray_quit_flag_path(home: &Path) -> PathBuf {
    home.join(TRAY_QUIT_FLAG)
}

pub fn write_clean_quit_flag(home: &Path) {
    let _ = fs::create_dir_all(home);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let payload = format!("{{\"by\":\"tray\",\"at\":{now}}}\n");
    let _ = fs::write(clean_quit_flag_path(home), payload);
}

pub fn clear_clean_quit_flag(home: &Path) {
    let _ = fs::remove_file(clean_quit_flag_path(home));
}

pub fn clear_tray_quit_flag(home: &Path) {
    let _ = fs::remove_file(tray_quit_flag_path(home));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn ptr(install: Option<&str>, data: Option<&str>, mode: Option<&str>) -> Option<InstallPointer> {
        Some(InstallPointer {
            install_dir: install.map(PathBuf::from),
            data_dir: data.map(PathBuf::from),
            mode: mode.map(str::to_owned),
        })
    }

    #[test]
    fn discovery_priority_env_hklm_hkcu_json_fallback() {
        let exe = Path::new(r"C:\Apps\Linxiq");
        let local = Some(PathBuf::from(r"C:\Users\Alice\AppData\Local"));

        // 1. LINXIQ_HOME overrides everything
        let (inst, home, svc) = resolve_with(
            exe,
            true,
            false,
            Some(PathBuf::from(r"E:\EnvHome")),
            None,
            Some("service-user".into()),
            ptr(Some(r"D:\HklmApp"), Some(r"D:\HklmData"), Some("service")),
            ptr(Some(r"D:\HkcuApp"), Some(r"D:\HkcuData"), Some("user")),
            ptr(Some(r"D:\JsonApp"), Some(r"D:\JsonData"), Some("user")),
            local.clone(),
        );
        assert_eq!(home, PathBuf::from(r"E:\EnvHome"));
        assert_eq!(inst, PathBuf::from(r"D:\HklmApp"));
        assert!(svc);

        // 2. HKLM beats HKCU & install.json
        let (_, home, svc) = resolve_with(
            exe,
            true,
            false,
            None,
            None,
            None,
            ptr(Some(r"D:\HklmApp"), Some(r"D:\HklmData"), Some("service")),
            ptr(Some(r"D:\HkcuApp"), Some(r"D:\HkcuData"), Some("user")),
            ptr(Some(r"D:\JsonApp"), Some(r"D:\JsonData"), Some("user")),
            local.clone(),
        );
        assert_eq!(home, PathBuf::from(r"D:\HklmData"));
        assert!(svc);

        // 3. HKCU beats install.json & fallback
        let (_, home, svc) = resolve_with(
            exe,
            true,
            false,
            None,
            None,
            None,
            None,
            ptr(Some(r"D:\HkcuApp"), Some(r"D:\HkcuData"), Some("user")),
            ptr(Some(r"D:\JsonApp"), Some(r"D:\JsonData"), Some("service")),
            local.clone(),
        );
        assert_eq!(home, PathBuf::from(r"D:\HkcuData"));
        assert!(!svc);

        // 4. install.json beats fallback
        let json_ptr = parse_install_json(
            r#"{"installDir":"D:\\Apps\\linxiq","dataDir":"D:\\LinxiqData","mode":"service"}"#,
        );
        let (inst, home, svc) = resolve_with(
            exe,
            true,
            false,
            None,
            None,
            None,
            None,
            None,
            json_ptr,
            local.clone(),
        );
        assert_eq!(inst, PathBuf::from(r"D:\Apps\linxiq"));
        assert_eq!(home, PathBuf::from(r"D:\LinxiqData"));
        assert!(svc);

        // 5. Fallback uses LOCALAPPDATA (Windows) or ~/.local/share (Unix), never ProgramData
        let (_, win_home, win_svc) = resolve_with(
            exe,
            true,
            false,
            None,
            None,
            None,
            None,
            None,
            None,
            local,
        );
        assert_eq!(win_home, PathBuf::from(r"C:\Users\Alice\AppData\Local").join("linxiq"));
        assert!(!win_svc);
        assert!(!win_home.to_string_lossy().to_ascii_lowercase().contains("programdata"));

        let (_, unix_home, unix_svc) = resolve_with(
            Path::new("/Applications/Linxiq.app/Contents/MacOS"),
            false,
            false,
            None,
            None,
            Some("service".into()),
            None,
            None,
            None,
            Some(PathBuf::from("/Users/alice/.local/share")),
        );
        assert_eq!(unix_home, PathBuf::from("/Users/alice/.local/share/linxiq"));
        assert!(!unix_svc);
    }

    #[test]
    fn clean_quit_flag_write_and_clear() {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("linxiq-tray-flag-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        write_clean_quit_flag(&dir);
        fs::write(tray_quit_flag_path(&dir), "ui-clean-quit").unwrap();
        assert!(clean_quit_flag_path(&dir).is_file());
        assert!(tray_quit_flag_path(&dir).is_file());
        clear_clean_quit_flag(&dir);
        clear_tray_quit_flag(&dir);
        assert!(!clean_quit_flag_path(&dir).exists());
        assert!(!tray_quit_flag_path(&dir).exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
