//! Unified lightweight install pointer discovery for linxiq-service (M3.2, §3.4).
//!
//! Priority order (never hardcodes `%ProgramData%\linxiq`):
//! 1. `LINXIQ_HOME` environment variable
//! 2. Windows registry `HKLM\SOFTWARE\Linxiq` (`InstallDir`, `DataDir`, `Mode`)
//! 3. Windows registry `HKCU\SOFTWARE\Linxiq` (`InstallDir`, `DataDir`, `Mode`)
//! 4. `<exe_dir>\install.json`
//! 5. Fallback `%LOCALAPPDATA%\linxiq` (Windows) / `~/.local/share/linxiq` (non-Windows)
#![cfg_attr(not(windows), allow(dead_code))]

use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

pub const CLEAN_QUIT_FLAG: &str = "clean-quit.flag";
#[cfg(windows)]
const REGISTRY_SUBKEY: &str = "SOFTWARE\\Linxiq";

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct InstallPointer {
    pub install_dir: Option<PathBuf>,
    pub data_dir: Option<PathBuf>,
    pub mode: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServicePaths {
    pub install_dir: PathBuf,
    pub data_dir: PathBuf,
    /// True when `data_dir` came from an explicit pointer (env / registry / install.json),
    /// false when it fell back to default `%LOCALAPPDATA%\linxiq`.
    pub data_dir_explicit: bool,
    pub mode: String,
    pub node: PathBuf,
    pub program: PathBuf,
    pub tray: PathBuf,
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

/// Parse `<exe_dir>\install.json`, accepting both camelCase (`installDir`, `dataDir`, `mode`)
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

pub fn read_install_json(exe_dir: &Path) -> Option<InstallPointer> {
    let content = fs::read_to_string(exe_dir.join("install.json")).ok()?;
    parse_install_json(&content)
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

/// Pure, deterministic path resolution for both runtime use and unit tests.
#[allow(clippy::too_many_arguments)]
pub fn resolve_with(
    exe_dir: &Path,
    env_home: Option<PathBuf>,
    env_install_dir: Option<PathBuf>,
    env_mode: Option<String>,
    hklm: Option<InstallPointer>,
    hkcu: Option<InstallPointer>,
    file_pointer: Option<InstallPointer>,
    fallback_local_base: Option<PathBuf>,
) -> ServicePaths {
    let env_home = non_empty_path(env_home);
    let env_install_dir = non_empty_path(env_install_dir);
    let env_mode = non_empty_string(env_mode);

    let hklm_data = hklm.as_ref().and_then(|p| non_empty_path(p.data_dir.clone()));
    let hkcu_data = hkcu.as_ref().and_then(|p| non_empty_path(p.data_dir.clone()));
    let file_data = file_pointer
        .as_ref()
        .and_then(|p| non_empty_path(p.data_dir.clone()));

    let (data_dir, data_dir_explicit) = if let Some(dir) = env_home
        .or(hklm_data)
        .or(hkcu_data)
        .or(file_data)
    {
        (dir, true)
    } else {
        let base = non_empty_path(fallback_local_base).unwrap_or_else(|| exe_dir.to_path_buf());
        (base.join("linxiq"), false)
    };

    let install_dir = env_install_dir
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
        .unwrap_or_else(|| "service".to_owned());

    ServicePaths {
        node: install_dir.join("node").join("node.exe"),
        program: install_dir.join("linxiq.mjs"),
        tray: install_dir.join("linxiq-tray.exe"),
        install_dir,
        data_dir,
        data_dir_explicit,
        mode,
    }
}

/// Discover install & data paths for the current process.
pub fn discover() -> ServicePaths {
    let exe = std::env::current_exe().unwrap_or_default();
    let exe_dir = exe.parent().map(Path::to_path_buf).unwrap_or_default();
    let fallback_local_base = if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
    } else {
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local").join("share"))
    };
    resolve_with(
        &exe_dir,
        std::env::var_os("LINXIQ_HOME").map(PathBuf::from),
        std::env::var_os("LINXIQ_INSTALL_DIR").map(PathBuf::from),
        std::env::var("LINXIQ_MODE").ok(),
        read_hklm_pointer(),
        read_hkcu_pointer(),
        read_install_json(&exe_dir),
        fallback_local_base,
    )
}

pub fn clean_quit_flag_path(data_dir: &Path) -> PathBuf {
    data_dir.join(CLEAN_QUIT_FLAG)
}

pub fn has_clean_quit_flag(data_dir: &Path) -> bool {
    clean_quit_flag_path(data_dir).is_file()
}

pub fn clear_clean_quit_flag(data_dir: &Path) {
    let _ = fs::remove_file(clean_quit_flag_path(data_dir));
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
    fn env_linxiq_home_takes_highest_precedence() {
        let exe = Path::new(r"C:\Apps\Linxiq");
        let resolved = resolve_with(
            exe,
            Some(PathBuf::from(r"E:\CustomEnvHome")),
            None,
            None,
            ptr(Some(r"D:\Apps\Linxiq"), Some(r"D:\HklmData"), Some("service")),
            ptr(Some(r"D:\HkcuApp"), Some(r"D:\HkcuData"), Some("user")),
            ptr(Some(r"D:\JsonApp"), Some(r"D:\JsonData"), Some("user")),
            Some(PathBuf::from(r"C:\Users\Alice\AppData\Local")),
        );
        assert_eq!(resolved.data_dir, PathBuf::from(r"E:\CustomEnvHome"));
        assert!(resolved.data_dir_explicit);
        assert_eq!(resolved.install_dir, PathBuf::from(r"D:\Apps\Linxiq"));
        assert_eq!(resolved.mode, "service");
        assert_eq!(resolved.node, PathBuf::from(r"D:\Apps\Linxiq").join("node").join("node.exe"));
        assert_eq!(resolved.program, PathBuf::from(r"D:\Apps\Linxiq").join("linxiq.mjs"));
        assert_eq!(resolved.tray, PathBuf::from(r"D:\Apps\Linxiq").join("linxiq-tray.exe"));
    }

    #[test]
    fn hklm_beats_hkcu_and_install_json() {
        let exe = Path::new(r"C:\Apps\Linxiq");
        let resolved = resolve_with(
            exe,
            None,
            None,
            None,
            ptr(Some(r"D:\Apps\Linxiq"), Some(r"D:\LinxiqData"), Some("service")),
            ptr(Some(r"C:\Hkcu"), Some(r"C:\HkcuData"), Some("user")),
            ptr(Some(r"C:\Json"), Some(r"C:\JsonData"), Some("user")),
            Some(PathBuf::from(r"C:\Users\Alice\AppData\Local")),
        );
        assert_eq!(resolved.data_dir, PathBuf::from(r"D:\LinxiqData"));
        assert!(resolved.data_dir_explicit);
        assert_eq!(resolved.install_dir, PathBuf::from(r"D:\Apps\Linxiq"));
        assert_eq!(resolved.mode, "service");
    }

    #[test]
    fn hkcu_beats_install_json_and_fallback() {
        let exe = Path::new(r"C:\Apps\Linxiq");
        let resolved = resolve_with(
            exe,
            None,
            None,
            None,
            None,
            ptr(Some(r"D:\UserApp"), Some(r"D:\UserData"), Some("user")),
            ptr(Some(r"C:\Json"), Some(r"C:\JsonData"), Some("service")),
            Some(PathBuf::from(r"C:\Users\Alice\AppData\Local")),
        );
        assert_eq!(resolved.data_dir, PathBuf::from(r"D:\UserData"));
        assert!(resolved.data_dir_explicit);
        assert_eq!(resolved.install_dir, PathBuf::from(r"D:\UserApp"));
        assert_eq!(resolved.mode, "user");
    }

    #[test]
    fn install_json_beats_fallback_and_supports_both_casings() {
        let camel = parse_install_json(
            r#"{"installDir":"D:\\Apps\\linxiq","dataDir":"D:\\LinxiqData","mode":"service"}"#,
        )
        .expect("camelCase json");
        let pascal = parse_install_json(
            r#"{"InstallDir":"D:\\Apps\\linxiq","DataDir":"D:\\LinxiqData","Mode":"service"}"#,
        )
        .expect("PascalCase json");
        assert_eq!(camel, pascal);

        let resolved = resolve_with(
            Path::new(r"C:\Apps\Linxiq"),
            None,
            None,
            None,
            None,
            None,
            Some(camel),
            Some(PathBuf::from(r"C:\Users\Alice\AppData\Local")),
        );
        assert_eq!(resolved.data_dir, PathBuf::from(r"D:\LinxiqData"));
        assert!(resolved.data_dir_explicit);
        assert_eq!(resolved.install_dir, PathBuf::from(r"D:\Apps\linxiq"));
    }

    #[test]
    fn fallback_uses_localappdata_and_never_programdata() {
        let resolved = resolve_with(
            Path::new(r"D:\Apps\Linxiq"),
            Some(PathBuf::from("   ")),
            None,
            None,
            None,
            None,
            None,
            Some(PathBuf::from(r"C:\Users\Alice\AppData\Local")),
        );
        assert_eq!(
            resolved.data_dir,
            PathBuf::from(r"C:\Users\Alice\AppData\Local").join("linxiq")
        );
        assert!(!resolved.data_dir_explicit);
        assert!(!resolved
            .data_dir
            .to_string_lossy()
            .to_ascii_lowercase()
            .contains("programdata"));
        assert_eq!(resolved.install_dir, PathBuf::from(r"D:\Apps\Linxiq"));
    }

    #[test]
    fn parse_install_json_rejects_invalid_or_empty_values() {
        assert_eq!(parse_install_json("not json"), None);
        assert_eq!(parse_install_json("{}"), None);
        assert_eq!(
            parse_install_json(r#"{"dataDir":"   ","installDir":""}"#),
            None
        );
    }

    #[test]
    fn clean_quit_flag_detect_and_clear() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("linxiq-svc-flag-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        assert!(!has_clean_quit_flag(&dir));
        fs::write(clean_quit_flag_path(&dir), "clean-quit").unwrap();
        assert!(has_clean_quit_flag(&dir));
        clear_clean_quit_flag(&dir);
        assert!(!has_clean_quit_flag(&dir));
        let _ = fs::remove_dir_all(&dir);
    }
}
