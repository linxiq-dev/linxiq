//! Security policy, origin isolation, constant-time nonce verification, strict 34-command IPC
//! allowlist, and per-command schema validation for `linxiq-webview-shell` (§3.5, M3.7).

use serde_json::{json, Map, Value};
use std::path::{Component, Path, PathBuf};

pub const PROTOCOL_SCHEME: &str = "linxiq";
pub const WINDOWS_ISOLATED_ORIGIN: &str = "http://linxiq.local";
pub const UNIX_ISOLATED_ORIGIN: &str = "linxiq://local";
pub const BRIDGE_GLOBAL: &str = "__LINXIQ_LOCAL_BRIDGE__";
pub const BRIDGE_VERSION: &str = "1.0";

/// Strict CSP applied to every response served over the isolated local origin.
pub const STRICT_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob: https:; font-src 'self' data:; connect-src 'self' https: http://127.0.0.1:*; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

/// Complete frozen 34-command allowlist (zero arbitrary shell/fs/eval).
pub const ALLOWED_COMMANDS: [&str; 34] = [
    "paths.get",
    "paths.migrate",
    "autostart.get",
    "autostart.set",
    "app.cleanQuit",
    "context.getInjectPaths",
    "context.setInjectPaths",
    "plugins.listLocal",
    "plugins.action",
    "plugins.settingsGet",
    "plugins.settingsSet",
    "plugins.settingsPoll",
    "storage.getConflicts",
    "storage.resolveConflict",
    "daemon.status",
    "daemon.update",
    "auth.login",
    "auth.cancel",
    "auth.logout",
    "vault.init",
    "vault.read",
    "vault.put",
    "shell.openExternal",
    "system.openPrivacySettings",
    "system.setToolPermissions",
    "api.request",
    "native.openRemote",
    "native.openFolder",
    "browsers.list",
    "browsers.action",
    "agentSetup.get",
    "agentSetup.action",
    "canvas.get",
    "canvas.action",
];

/// Platform isolated local origin (`http://linxiq.local` on Windows, `linxiq://local` on macOS/Linux).
pub fn isolated_origin() -> &'static str {
    if cfg!(windows) {
        WINDOWS_ISOLATED_ORIGIN
    } else {
        UNIX_ISOLATED_ORIGIN
    }
}

/// Initial custom-protocol URL handed to `wry::WebViewBuilder::with_url`.
/// On Windows, wry translates `linxiq://local/...` into `http://linxiq.local/...`.
pub fn initial_protocol_url(path: &str) -> String {
    let safe = sanitize_in_app_path(path).unwrap_or_else(|| "/".to_owned());
    format!("{PROTOCOL_SCHEME}://local{safe}")
}

/// Sanitize an in-app SPA route path (must start with `/`, no scheme/authority/control chars).
pub fn sanitize_in_app_path(path: &str) -> Option<String> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.len() > 512 {
        return None;
    }
    if has_control_or_null(trimmed) || trimmed.contains('\\') {
        return None;
    }
    if !trimmed.starts_with('/') || trimmed.starts_with("//") {
        return None;
    }
    if trimmed.contains("://") {
        return None;
    }
    Some(trimmed.to_owned())
}

/// Cryptographically strong 256-bit (64 hex chars) per-launch nonce.
pub fn generate_nonce() -> String {
    let mut bytes = [0u8; 32];
    fill_random_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(windows)]
fn fill_random_bytes(buf: &mut [u8]) {
    use windows_sys::Win32::Security::Cryptography::{
        BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
    };
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            buf.as_mut_ptr(),
            buf.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    assert_eq!(status, 0, "BCryptGenRandom failed with NTSTATUS 0x{status:08x}");
}

#[cfg(not(windows))]
fn fill_random_bytes(buf: &mut [u8]) {
    use std::io::Read;
    let mut file = std::fs::File::open("/dev/urandom").expect("open /dev/urandom");
    file.read_exact(buf).expect("read /dev/urandom");
}

/// Constant-time string comparison for nonce verification (no early exit on byte mismatch).
pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let a = a.as_bytes();
    let b = b.as_bytes();
    if a.len() != b.len() || a.is_empty() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn has_control_or_null(s: &str) -> bool {
    s.bytes().any(|b| b < 0x20 || b == 0x7f)
}

/// Extract normalized `<scheme>://<authority>` from a URL/origin string.
/// Rejects userinfo (`@`), backslashes, whitespace, control characters, and empty authorities.
pub fn extract_origin(url: &str) -> Option<String> {
    if url.is_empty() || url.len() > 4096 || has_control_or_null(url) {
        return None;
    }
    if url.bytes().any(|b| b.is_ascii_whitespace() || b == b'\\') {
        return None;
    }
    let (scheme, rest) = url.split_once("://")?;
    if scheme.is_empty()
        || !scheme.bytes().next()?.is_ascii_alphabetic()
        || !scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    {
        return None;
    }
    let authority_end = rest
        .find(|c| matches!(c, '/' | '?' | '#'))
        .unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    Some(format!(
        "{}://{}",
        scheme.to_ascii_lowercase(),
        authority.to_ascii_lowercase()
    ))
}

/// Exact origin match against an expected isolated local origin.
pub fn is_origin_allowed_for(url_or_origin: &str, expected_origin: &str) -> bool {
    let Some(actual) = extract_origin(url_or_origin) else {
        return false;
    };
    let Some(expected) = extract_origin(expected_origin) else {
        return false;
    };
    actual == expected
}

/// Exact origin match against the current platform's isolated local origin.
#[allow(dead_code)]
pub fn is_trusted_local_origin(url_or_origin: &str) -> bool {
    is_origin_allowed_for(url_or_origin, isolated_origin())
}

/// Navigation policy: HARD-BLOCKS every URL outside the isolated local origin.
pub fn is_navigation_allowed_for(url: &str, expected_origin: &str) -> bool {
    is_origin_allowed_for(url, expected_origin)
}

/// Navigation policy for the current platform.
pub fn is_navigation_allowed(url: &str) -> bool {
    is_navigation_allowed_for(url, isolated_origin())
}

/// New-window policy: ALWAYS denies popups / `window.open` / `target="_blank"`.
pub fn is_new_window_allowed(_url: &str) -> bool {
    false
}

/// Structured IPC validation error serialized as `{ "ok": false, "code", "message" }`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IpcError {
    pub code: &'static str,
    pub message: String,
}

impl IpcError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn to_envelope(&self) -> Value {
        json!({
            "ok": false,
            "code": self.code,
            "message": self.message,
        })
    }
}

/// Validated IPC invocation ready to forward over stdout JSON lines to `linxiqd`.
#[derive(Debug, Clone, PartialEq)]
pub struct ValidatedIpcRequest {
    pub id: String,
    pub command: String,
    pub payload: Value,
}

/// Validate an incoming IPC message against:
/// 1) trusted native WebView document origin (`native_url`),
/// 2) declared JS origin (if supplied),
/// 3) per-launch constant-time nonce,
/// 4) 24-command allowlist,
/// 5) strict per-command payload schema validation (rejecting extra fields & unsafe values).
pub fn validate_ipc_request(
    native_url: &str,
    expected_origin: &str,
    expected_nonce: &str,
    raw_body: &str,
) -> Result<ValidatedIpcRequest, (Option<String>, IpcError)> {
    // Origin check FIRST using the native WebView engine's trusted URL (cannot be spoofed by page JS).
    if !is_origin_allowed_for(native_url, expected_origin) {
        return Err((
            None,
            IpcError::new(
                "ORIGIN_FORBIDDEN",
                "Local privilege bridge is only available on the isolated local origin",
            ),
        ));
    }

    if raw_body.len() > 6 * 1024 * 1024 {
        return Err((
            None,
            IpcError::new("INVALID_REQUEST", "IPC request exceeds maximum size"),
        ));
    }

    let parsed: Value = serde_json::from_str(raw_body)
        .map_err(|_| (None, IpcError::new("INVALID_REQUEST", "Malformed IPC JSON")))?;
    let obj = parsed.as_object().ok_or_else(|| {
        (
            None,
            IpcError::new("INVALID_REQUEST", "IPC envelope must be a JSON object"),
        )
    })?;

    // Reject unexpected envelope keys so no hidden metadata leaks through.
    for key in obj.keys() {
        if !matches!(key.as_str(), "id" | "nonce" | "origin" | "command" | "payload") {
            return Err((
                None,
                IpcError::new("INVALID_REQUEST", format!("Unexpected IPC envelope key: {key}")),
            ));
        }
    }

    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 128
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        })
        .ok_or_else(|| {
            (
                None,
                IpcError::new("INVALID_REQUEST", "Missing or invalid IPC request id"),
            )
        })?
        .to_owned();

    if let Some(declared_origin) = obj.get("origin") {
        let Some(origin_str) = declared_origin.as_str() else {
            return Err((
                Some(id),
                IpcError::new("ORIGIN_FORBIDDEN", "Invalid origin field"),
            ));
        };
        if !is_origin_allowed_for(origin_str, expected_origin) {
            return Err((
                Some(id),
                IpcError::new(
                    "ORIGIN_FORBIDDEN",
                    "Declared origin does not match isolated local origin",
                ),
            ));
        }
    }

    let nonce = obj
        .get("nonce")
        .and_then(Value::as_str)
        .ok_or_else(|| (Some(id.clone()), IpcError::new("INVALID_NONCE", "Missing IPC nonce")))?;
    if !constant_time_eq(nonce, expected_nonce) {
        return Err((
            Some(id),
            IpcError::new("INVALID_NONCE", "Invalid IPC nonce"),
        ));
    }

    let command = obj
        .get("command")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            (
                Some(id.clone()),
                IpcError::new("IPC_COMMAND_FORBIDDEN", "Missing IPC command"),
            )
        })?;
    if command != "api.request" && raw_body.len() > 64 * 1024 {
        return Err((
            Some(id),
            IpcError::new("INVALID_REQUEST", "Non-API IPC request exceeds maximum size"),
        ));
    }

    if !ALLOWED_COMMANDS.contains(&command) {
        return Err((
            Some(id),
            IpcError::new(
                "IPC_COMMAND_FORBIDDEN",
                format!("Command is not allowlisted: {command}"),
            ),
        ));
    }

    let payload_raw = match obj.get("payload") {
        None | Some(Value::Null) => Value::Object(Map::new()),
        Some(v) => v.clone(),
    };
    let payload_obj = payload_raw.as_object().ok_or_else(|| {
        (
            Some(id.clone()),
            IpcError::new("INVALID_PAYLOAD", "IPC payload must be a JSON object"),
        )
    })?;

    let validated_payload = validate_command_payload(command, payload_obj)
        .map_err(|err| (Some(id.clone()), err))?;

    Ok(ValidatedIpcRequest {
        id,
        command: command.to_owned(),
        payload: validated_payload,
    })
}

fn require_only_keys(obj: &Map<String, Value>, allowed: &[&str]) -> Result<(), IpcError> {
    for key in obj.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(IpcError::new(
                "INVALID_PAYLOAD",
                format!("Unexpected payload field: {key}"),
            ));
        }
    }
    Ok(())
}

fn validate_command_payload(
    command: &str,
    obj: &Map<String, Value>,
) -> Result<Value, IpcError> {
    match command {
        "paths.get"
        | "autostart.get"
        | "app.cleanQuit"
        | "context.getInjectPaths"
        | "plugins.listLocal"
        | "storage.getConflicts"
        | "daemon.status"
        | "auth.login"
        | "auth.cancel"
        | "auth.logout"
        | "vault.init"
        | "browsers.list"
        | "agentSetup.get"
        | "canvas.get" => {
            require_only_keys(obj, &[])?;
            Ok(json!({}))
        }
        "daemon.update" => {
            require_only_keys(obj, &["look", "interrupt"])?;
            let look = obj
                .get("look")
                .map(|value| {
                    value
                        .as_bool()
                        .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "look must be boolean"))
                })
                .transpose()?;
            let interrupt = obj
                .get("interrupt")
                .map(|value| {
                    value
                        .as_bool()
                        .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "interrupt must be boolean"))
                })
                .transpose()?;
            let mut normalized = Map::new();
            if let Some(value) = look {
                normalized.insert("look".into(), Value::Bool(value));
            }
            if let Some(value) = interrupt {
                normalized.insert("interrupt".into(), Value::Bool(value));
            }
            Ok(Value::Object(normalized))
        }
        "paths.migrate" => {
            require_only_keys(obj, &["target", "newPath"])?;
            let target = obj
                .get("target")
                .and_then(Value::as_str)
                .filter(|t| matches!(*t, "dataDir" | "driveDir"))
                .ok_or_else(|| {
                    IpcError::new(
                        "INVALID_PAYLOAD",
                        "paths.migrate.target must be 'dataDir' or 'driveDir'",
                    )
                })?;
            let raw_path = obj
                .get("newPath")
                .and_then(Value::as_str)
                .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "paths.migrate.newPath must be a string"))?;
            let safe_path = validate_safe_migrate_path(raw_path)?;
            Ok(json!({ "target": target, "newPath": safe_path }))
        }
        "autostart.set" => {
            require_only_keys(obj, &["enabled"])?;
            let enabled = obj
                .get("enabled")
                .and_then(Value::as_bool)
                .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "autostart.set.enabled must be a boolean"))?;
            Ok(json!({ "enabled": enabled }))
        }
        "context.setInjectPaths" => {
            require_only_keys(obj, &["paths"])?;
            let arr = obj
                .get("paths")
                .and_then(Value::as_array)
                .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "context.setInjectPaths.paths must be an array"))?;
            if arr.len() > 16 {
                return Err(IpcError::new(
                    "INVALID_PAYLOAD",
                    "context.setInjectPaths.paths accepts at most 16 entries",
                ));
            }
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let raw = item.as_str().ok_or_else(|| {
                    IpcError::new("INVALID_PAYLOAD", "Each inject path must be a string")
                })?;
                out.push(validate_drive_rel_path(raw)?);
            }
            Ok(json!({ "paths": out }))
        }
        "plugins.action" => {
            require_only_keys(
                obj,
                &["id", "action", "version", "channel", "packageUrl", "clearData"],
            )?;
            let id = obj
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| is_valid_plugin_id(s))
                .ok_or_else(|| {
                    IpcError::new(
                        "INVALID_PAYLOAD",
                        "plugins.action.id must match ^[a-z][a-z0-9-]{0,63}$",
                    )
                })?;
            let action = obj
                .get("action")
                .and_then(Value::as_str)
                .filter(|a| {
                    matches!(
                        *a,
                        "install" | "enable" | "disable" | "uninstall" | "rollback"
                    )
                })
                .ok_or_else(|| {
                    IpcError::new(
                        "INVALID_PAYLOAD",
                        "plugins.action.action must be one of install|enable|disable|uninstall|rollback",
                    )
                })?;
            let mut normalized = Map::new();
            normalized.insert("id".into(), Value::String(id.to_owned()));
            normalized.insert("action".into(), Value::String(action.to_owned()));

            if let Some(version_val) = obj.get("version") {
                let version = version_val
                    .as_str()
                    .map(str::trim)
                    .filter(|s| {
                        !s.is_empty()
                            && s.len() <= 100
                            && !has_control_or_null(s)
                            && !s.bytes().any(|b| b.is_ascii_whitespace())
                    })
                    .ok_or_else(|| {
                        IpcError::new("INVALID_PAYLOAD", "Invalid plugins.action.version")
                    })?;
                normalized.insert("version".into(), Value::String(version.to_owned()));
            }
            if let Some(channel_val) = obj.get("channel") {
                let channel = channel_val
                    .as_str()
                    .filter(|c| matches!(*c, "dev" | "prod"))
                    .ok_or_else(|| {
                        IpcError::new(
                            "INVALID_PAYLOAD",
                            "plugins.action.channel must be 'dev' or 'prod'",
                        )
                    })?;
                normalized.insert("channel".into(), Value::String(channel.to_owned()));
            }
            if let Some(url_val) = obj.get("packageUrl") {
                let raw_url = url_val.as_str().ok_or_else(|| {
                    IpcError::new("INVALID_PAYLOAD", "plugins.action.packageUrl must be a string")
                })?;
                let safe_url = validate_https_url(raw_url)?;
                normalized.insert("packageUrl".into(), Value::String(safe_url));
            }
            if let Some(clear_val) = obj.get("clearData") {
                let clear = clear_val.as_bool().ok_or_else(|| {
                    IpcError::new("INVALID_PAYLOAD", "plugins.action.clearData must be a boolean")
                })?;
                normalized.insert("clearData".into(), Value::Bool(clear));
            }
            Ok(Value::Object(normalized))
        }
        "plugins.settingsGet" | "plugins.settingsPoll" => {
            require_only_keys(obj, &["id"])?;
            let id = obj
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| is_valid_plugin_id(s))
                .ok_or_else(|| {
                    IpcError::new(
                        "INVALID_PAYLOAD",
                        "plugins.settings id must match ^[a-z][a-z0-9-]{0,63}$",
                    )
                })?;
            Ok(json!({ "id": id }))
        }
        "plugins.settingsSet" => {
            require_only_keys(obj, &["id", "change"])?;
            let id = obj
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| is_valid_plugin_id(s))
                .ok_or_else(|| {
                    IpcError::new(
                        "INVALID_PAYLOAD",
                        "plugins.settingsSet.id must match ^[a-z][a-z0-9-]{0,63}$",
                    )
                })?;
            let change = obj
                .get("change")
                .and_then(Value::as_object)
                .ok_or_else(|| {
                    IpcError::new("INVALID_PAYLOAD", "plugins.settingsSet.change must be an object")
                })?;
            let validated_change = validate_settings_change(change)?;
            Ok(json!({ "id": id, "change": validated_change }))
        }
        "storage.resolveConflict" => {
            require_only_keys(obj, &["path", "resolution"])?;
            let raw_path = obj
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    IpcError::new("INVALID_PAYLOAD", "storage.resolveConflict.path must be a string")
                })?;
            let safe_path = validate_drive_rel_path(raw_path)?;
            let resolution = obj
                .get("resolution")
                .and_then(Value::as_str)
                .filter(|r| matches!(*r, "local" | "cloud" | "agent"))
                .ok_or_else(|| {
                    IpcError::new(
                        "INVALID_PAYLOAD",
                        "storage.resolveConflict.resolution must be local|cloud|agent",
                    )
                })?;
            Ok(json!({ "path": safe_path, "resolution": resolution }))
        }
        "shell.openExternal" => {
            require_only_keys(obj, &["url"])?;
            let raw_url = obj
                .get("url")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    IpcError::new("INVALID_PAYLOAD", "shell.openExternal.url must be a string")
                })?;
            let safe_url = validate_https_url(raw_url)?;
            Ok(json!({ "url": safe_url }))
        }
        "api.request" => {
            require_only_keys(obj, &["method", "path", "body"])?;
            let method = obj.get("method").and_then(Value::as_str)
                .filter(|m| matches!(*m, "GET" | "POST" | "PUT" | "PATCH" | "DELETE"))
                .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Unsupported API method"))?;
            let path = obj.get("path").and_then(Value::as_str)
                .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "api.request.path must be a string"))?;
            let safe_path = validate_api_path(path)?;
            let mut normalized = Map::new();
            normalized.insert("method".into(), Value::String(method.to_owned()));
            normalized.insert("path".into(), Value::String(safe_path));
            if let Some(body) = obj.get("body") {
                normalized.insert("body".into(), body.clone());
            }
            Ok(Value::Object(normalized))
        }
        "vault.read" => {
            require_only_keys(obj, &["id"])?;
            let id = obj.get("id").and_then(Value::as_str).filter(|id| is_valid_device_id(id))
                .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid vault item id"))?;
            Ok(json!({ "id": id }))
        }
        "vault.put" => {
            require_only_keys(obj, &["id", "baseRev", "value", "kind", "name", "meta"])?;
            let id = obj.get("id").and_then(Value::as_str).filter(|id| is_valid_device_id(id))
                .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid vault item id"))?;
            let base_rev = obj.get("baseRev").and_then(Value::as_u64)
                .filter(|rev| *rev <= 9_007_199_254_740_991)
                .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid vault base revision"))?;
            let kind = obj.get("kind").and_then(Value::as_str).filter(|kind| matches!(*kind,
                "api_key" | "token" | "password" | "db_password" | "private_key" | "other" |
                "web_login" | "payment_card" | "payment_pin" | "personal_info" | "proxy" | "env_var"))
                .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid vault item kind"))?;
            let name = obj.get("name").and_then(Value::as_str).map(str::trim)
                .filter(|name| !name.is_empty() && name.chars().count() <= 64)
                .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid vault item name"))?;
            let value = validate_vault_value(obj.get("value"))?;
            let meta = validate_vault_meta(obj.get("meta"))?;
            Ok(json!({ "id": id, "baseRev": base_rev, "value": value, "kind": kind, "name": name, "meta": meta }))
        }
        "native.openRemote" => {
            require_only_keys(obj, &["deviceId", "mode"])?;
            let device_id = obj.get("deviceId").and_then(Value::as_str)
                .filter(|id| is_valid_device_id(id))
                .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid device id"))?;
            let mode = obj.get("mode").and_then(Value::as_str)
                .filter(|mode| matches!(*mode, "desktop" | "screen" | "terminal" | "assist"))
                .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid native remote mode"))?;
            Ok(json!({ "deviceId": device_id, "mode": mode }))
        }
        "native.openFolder" => {
            require_only_keys(obj, &["target"])?;
            let target = obj.get("target").and_then(Value::as_str)
                .filter(|target| matches!(*target, "driveDir" | "dataDir"))
                .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid local folder target"))?;
            Ok(json!({ "target": target }))
        }
        "system.setToolPermissions" => {
            require_only_keys(obj, &["exec", "files"])?;
            let exec = obj.get("exec").map(|value| value.as_bool().ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "exec must be boolean"))).transpose()?;
            let files = obj.get("files").map(|value| value.as_bool().ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "files must be boolean"))).transpose()?;
            if exec.is_none() && files.is_none() {
                return Err(IpcError::new("INVALID_PAYLOAD", "At least one tool permission is required"));
            }
            let mut normalized = Map::new();
            if let Some(value) = exec { normalized.insert("exec".into(), Value::Bool(value)); }
            if let Some(value) = files { normalized.insert("files".into(), Value::Bool(value)); }
            Ok(Value::Object(normalized))
        }
        "system.openPrivacySettings" => {
            require_only_keys(obj, &["pane"])?;
            let pane = obj.get("pane").and_then(Value::as_str)
                .filter(|pane| matches!(*pane, "screen-recording" | "accessibility"))
                .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid macOS privacy pane"))?;
            Ok(json!({ "pane": pane }))
        }
        "browsers.action" => {
            require_only_keys(obj, &["op", "brand", "profile", "folder", "name", "network"])?;
            let op = obj.get("op").and_then(Value::as_str).filter(|op| matches!(*op,
                "installExtension" | "adopt" | "agentCreate" | "agentOpen" | "agentStop" |
                "agentSwitchIp" | "agentKeepalive" | "agentRemove"))
                .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid browsers.action op"))?;
            let mut normalized = Map::new();
            normalized.insert("op".into(), Value::String(op.to_owned()));
            if let Some(v) = obj.get("brand") {
                let brand = v.as_str().filter(|s| !s.is_empty() && s.len() <= 32 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
                    .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid browser brand"))?;
                normalized.insert("brand".into(), Value::String(brand.to_owned()));
            }
            if let Some(v) = obj.get("profile") {
                let profile = v.as_str().filter(|s| !s.is_empty() && s.len() <= 128 && !has_control_or_null(s))
                    .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid profile"))?;
                normalized.insert("profile".into(), Value::String(profile.to_owned()));
            }
            if let Some(v) = obj.get("folder") {
                let folder = v.as_str().filter(|s| !s.is_empty() && s.len() <= 1024 && !s.contains('\0') && !s.contains('\n') && !s.contains('\r'))
                    .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid folder"))?;
                normalized.insert("folder".into(), Value::String(folder.to_owned()));
            }
            if let Some(v) = obj.get("name") {
                let name = v.as_str().filter(|s| !s.trim().is_empty() && s.len() <= 64 && !has_control_or_null(s))
                    .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid name"))?;
                normalized.insert("name".into(), Value::String(name.to_owned()));
            }
            if let Some(v) = obj.get("network") {
                if !v.is_object() || serde_json::to_string(v).map(|s| s.len() > 4096).unwrap_or(true) {
                    return Err(IpcError::new("INVALID_PAYLOAD", "Invalid network"));
                }
                normalized.insert("network".into(), v.clone());
            }
            if op == "installExtension" && !normalized.contains_key("brand") {
                return Err(IpcError::new("INVALID_PAYLOAD", "brand is required for installExtension"));
            }
            if op == "adopt" && (!normalized.contains_key("brand") || !normalized.contains_key("profile") || !normalized.contains_key("folder")) {
                return Err(IpcError::new("INVALID_PAYLOAD", "brand, profile and folder are required for adopt"));
            }
            if matches!(op, "agentCreate" | "agentOpen" | "agentStop" | "agentSwitchIp" | "agentKeepalive" | "agentRemove") && !normalized.contains_key("name") {
                return Err(IpcError::new("INVALID_PAYLOAD", "name is required"));
            }
            Ok(Value::Object(normalized))
        }
        "agentSetup.action" => {
            require_only_keys(obj, &["op", "agents", "mcpOnly", "skillsOnly", "enabled"])?;
            let op = obj.get("op").and_then(Value::as_str).filter(|op| matches!(*op, "list" | "setup" | "remove" | "setAuto" | "autoNow"))
                .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid agentSetup.action op"))?;
            let mut normalized = Map::new();
            normalized.insert("op".into(), Value::String(op.to_owned()));
            if let Some(v) = obj.get("agents") {
                let arr = v.as_array().filter(|arr| arr.len() <= 32)
                    .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid agents list"))?;
                let mut ids: Vec<String> = Vec::new();
                for item in arr {
                    let id = item.as_str().filter(|s| !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')))
                        .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid agent id"))?;
                    if !ids.iter().any(|seen| seen == id) { ids.push(id.to_owned()); }
                }
                normalized.insert("agents".into(), json!(ids));
            }
            for key in ["mcpOnly", "skillsOnly", "enabled"] {
                if let Some(v) = obj.get(key) {
                    let b = v.as_bool().ok_or_else(|| IpcError::new("INVALID_PAYLOAD", format!("{key} must be boolean")))?;
                    normalized.insert(key.into(), Value::Bool(b));
                }
            }
            if op == "setAuto" && !normalized.contains_key("enabled") {
                return Err(IpcError::new("INVALID_PAYLOAD", "enabled is required for setAuto"));
            }
            Ok(Value::Object(normalized))
        }
        "canvas.action" => {
            require_only_keys(obj, &["op", "enabled", "owner", "name", "gadget", "id"])?;
            let op = obj.get("op").and_then(Value::as_str).filter(|op| matches!(*op,
                "setEnabled" | "closeUnpinned" | "closeAll" | "allowAgent" | "refuse" | "restore"))
                .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid canvas.action op"))?;
            let mut normalized = Map::new();
            normalized.insert("op".into(), Value::String(op.to_owned()));
            if let Some(v) = obj.get("enabled") {
                let b = v.as_bool().ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "enabled must be boolean"))?;
                normalized.insert("enabled".into(), Value::Bool(b));
            }
            if op == "setEnabled" && !normalized.contains_key("enabled") {
                return Err(IpcError::new("INVALID_PAYLOAD", "enabled is required for setEnabled"));
            }
            for (key, max) in [("owner", 128), ("name", 64), ("gadget", 64), ("id", 64)] {
                if let Some(v) = obj.get(key) {
                    let s = v.as_str().filter(|s| !s.is_empty() && s.len() <= max && !has_control_or_null(s))
                        .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", format!("Invalid {key}")))?;
                    normalized.insert(key.into(), Value::String(s.to_owned()));
                }
            }
            if (op == "allowAgent" || op == "refuse") && !normalized.contains_key("owner") {
                return Err(IpcError::new("INVALID_PAYLOAD", "owner is required"));
            }
            Ok(Value::Object(normalized))
        }
        _ => Err(IpcError::new(
            "IPC_COMMAND_FORBIDDEN",
            format!("Command is not allowlisted: {command}"),
        )),
    }
}

fn validate_vault_value(raw: Option<&Value>) -> Result<Value, IpcError> {
    let obj = raw.and_then(Value::as_object)
        .ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Vault value must be an object"))?;
    require_only_keys(obj, &["value", "fields", "note"])?;
    if let Some(value) = obj.get("value") {
        if !value.as_str().is_some_and(|text| text.len() <= 16_384) {
            return Err(IpcError::new("INVALID_PAYLOAD", "Invalid vault value"));
        }
    }
    if let Some(fields) = obj.get("fields") {
        let fields = fields.as_object().ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid vault fields"))?;
        if fields.len() > 16 || fields.iter().any(|(key, value)| {
            let mut bytes = key.bytes();
            !bytes.next().is_some_and(|b| b.is_ascii_alphabetic()) ||
                !bytes.all(|b| b.is_ascii_alphanumeric()) || key.len() > 32 ||
                !value.as_str().is_some_and(|text| text.len() <= 16_384)
        }) {
            return Err(IpcError::new("INVALID_PAYLOAD", "Invalid vault fields"));
        }
    }
    if let Some(note) = obj.get("note") {
        if !note.as_str().is_some_and(|text| text.len() <= 1_000) {
            return Err(IpcError::new("INVALID_PAYLOAD", "Invalid vault note"));
        }
    }
    let has_value = obj.get("value").and_then(Value::as_str).is_some_and(|value| !value.is_empty());
    let has_fields = obj.get("fields").and_then(Value::as_object).is_some_and(|fields| !fields.is_empty());
    if !has_value && !has_fields {
        return Err(IpcError::new("INVALID_PAYLOAD", "Vault secret cannot be empty"));
    }
    Ok(Value::Object(obj.clone()))
}

fn validate_vault_grants(raw: &Value) -> Result<Value, IpcError> {
    let grants = raw.as_object().ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid vault Agent grants"))?;
    if grants.len() > 64 {
        return Err(IpcError::new("INVALID_PAYLOAD", "Too many vault Agent grants"));
    }
    for (key, value) in grants {
        if key.is_empty() || key.len() > 160 {
            return Err(IpcError::new("INVALID_PAYLOAD", "Invalid vault Agent grant"));
        }
        let grant = value.as_object().ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid vault Agent grant"))?;
        require_only_keys(grant, &["secret", "agent", "at", "by", "label", "revoked"])?;
        let valid = grant.get("secret").and_then(Value::as_str).is_some_and(|id| is_valid_device_id(id)) &&
            grant.get("agent").and_then(Value::as_str) == Some(key.as_str()) &&
            grant.get("at").and_then(Value::as_u64).is_some_and(|at| at <= 9_007_199_254_740_991) &&
            grant.get("by").and_then(Value::as_str).is_some_and(|by| by.len() <= 64) &&
            grant.get("label").is_none_or(|label| label.as_str().is_some_and(|label| label.len() <= 160)) &&
            grant.get("revoked").is_none_or(Value::is_boolean);
        if !valid {
            return Err(IpcError::new("INVALID_PAYLOAD", "Invalid vault Agent grant"));
        }
    }
    Ok(Value::Object(grants.clone()))
}

fn validate_vault_meta(raw: Option<&Value>) -> Result<Value, IpcError> {
    let Some(raw) = raw else { return Ok(json!({})); };
    let obj = raw.as_object().ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid vault metadata"))?;
    require_only_keys(obj, &["domains", "allowCommand", "autoFill", "allowedAgents", "grants", "unattended"])?;
    if let Some(domains) = obj.get("domains") {
        let domains = domains.as_array().ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid vault domains"))?;
        if domains.len() > 10 || domains.iter().any(|domain| !domain.as_str().is_some_and(|domain|
            !domain.is_empty() && domain.len() <= 253 && !domain.contains(['/', '\\']) &&
                !domain.bytes().any(|b| b.is_ascii_whitespace() || b < 0x20 || b == 0x7f))) {
            return Err(IpcError::new("INVALID_PAYLOAD", "Invalid vault domains"));
        }
    }
    for key in ["allowCommand", "autoFill", "unattended"] {
        if obj.get(key).is_some_and(|value| !value.is_boolean()) {
            return Err(IpcError::new("INVALID_PAYLOAD", "Invalid vault policy"));
        }
    }
    if let Some(agents) = obj.get("allowedAgents") {
        let agents = agents.as_array().ok_or_else(|| IpcError::new("INVALID_PAYLOAD", "Invalid vault Agent allowlist"))?;
        if agents.len() > 32 || agents.iter().any(|agent| !agent.as_str().is_some_and(|agent| !agent.trim().is_empty() && agent.len() <= 64)) {
            return Err(IpcError::new("INVALID_PAYLOAD", "Invalid vault Agent allowlist"));
        }
    }
    if let Some(grants) = obj.get("grants") {
        validate_vault_grants(grants)?;
    }
    Ok(Value::Object(obj.clone()))
}

fn is_valid_device_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn percent_decode_api(raw: &str) -> Result<String, IpcError> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(IpcError::new("INVALID_PAYLOAD", "Invalid percent encoding"));
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3])
                .map_err(|_| IpcError::new("INVALID_PAYLOAD", "Invalid percent encoding"))?;
            let value = u8::from_str_radix(hex, 16)
                .map_err(|_| IpcError::new("INVALID_PAYLOAD", "Invalid percent encoding"))?;
            out.push(value);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| IpcError::new("INVALID_PAYLOAD", "API path is not valid UTF-8"))
}

pub fn validate_api_path(raw: &str) -> Result<String, IpcError> {
    if raw.len() < 9 || raw.len() > 4096 || !raw.starts_with("/api/v1/") || raw.contains('\\') || raw.contains("//") || raw.contains('#') || has_control_or_null(raw) || raw.bytes().any(|b| b.is_ascii_whitespace()) {
        return Err(IpcError::new("INVALID_PAYLOAD", "Only a safe /api/v1/ path is allowed"));
    }
    let pathname = raw.split('?').next().unwrap_or(raw);
    for segment in pathname.split('/').skip(1) {
        let decoded = percent_decode_api(segment)?;
        if decoded.is_empty() || decoded == "." || decoded == ".." || decoded.contains(['/', '\\', ':']) || has_control_or_null(&decoded) {
            return Err(IpcError::new("INVALID_PAYLOAD", "API path contains an unsafe segment"));
        }
    }
    let query = &raw[pathname.len()..];
    if !query.is_empty() && !query.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'?' | b'_' | b'.' | b'/' | b'=' | b'&' | b'%' | b':' | b'+' | b',' | b';' | b'-' | b'~' | b'!' | b'\'' | b'(' | b')' | b'*')) {
        return Err(IpcError::new("INVALID_PAYLOAD", "API query contains an unsafe character"));
    }
    percent_decode_api(query)?;
    Ok(raw.to_owned())
}

fn is_valid_settings_token(value: &str) -> bool {
    if value.is_empty() || value.chars().count() > 256 {
        return false;
    }
    !value.chars().any(|c| {
        c.is_whitespace()
            || c.is_control()
            || matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{feff}')
    })
}

fn validate_settings_change(obj: &Map<String, Value>) -> Result<Value, IpcError> {
    require_only_keys(obj, &["key", "action", "value"])?;
    if obj.get("key").is_none() && obj.get("action").is_none() {
        return Err(IpcError::new(
            "INVALID_PAYLOAD",
            "plugins.settingsSet.change requires key or action",
        ));
    }
    let mut out = Map::new();
    for field in ["key", "action"] {
        if let Some(raw) = obj.get(field) {
            let text = raw.as_str().filter(|s| is_valid_settings_token(s)).ok_or_else(|| {
                IpcError::new(
                    "INVALID_PAYLOAD",
                    format!("plugins.settingsSet.change.{field} must be a non-whitespace string of 1..256 characters"),
                )
            })?;
            out.insert(field.into(), Value::String(text.to_owned()));
        }
    }
    if let Some(value) = obj.get("value") {
        let ok = value.is_boolean()
            || value.as_f64().map_or(false, |n| n.is_finite())
            || value.as_str().map_or(false, |s| s.len() <= 512);
        if !ok {
            return Err(IpcError::new(
                "INVALID_PAYLOAD",
                "plugins.settingsSet.change.value must be a boolean, finite number, or string of at most 512 bytes",
            ));
        }
        out.insert("value".into(), value.clone());
    }
    Ok(Value::Object(out))
}

fn is_valid_plugin_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    bytes[0].is_ascii_lowercase()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// Validates a relative cloud drive path (used by `context.setInjectPaths` and `storage.resolveConflict`).
/// Rejects empty strings, absolute paths, `..`, `.`, `\`, `:`, control characters, and null bytes.
pub fn validate_drive_rel_path(raw: &str) -> Result<String, IpcError> {
    if raw.is_empty() || raw.len() > 256 || has_control_or_null(raw) {
        return Err(IpcError::new(
            "INVALID_PAYLOAD",
            "Drive path must be 1..=256 chars without control characters or null bytes",
        ));
    }
    let trimmed = raw.trim();
    if trimmed != raw || trimmed.is_empty() {
        return Err(IpcError::new(
            "INVALID_PAYLOAD",
            "Drive path must not have leading/trailing whitespace or be empty",
        ));
    }
    if raw.starts_with('/') || raw.ends_with('/') || raw.contains(['\\', ':']) {
        return Err(IpcError::new(
            "INVALID_PAYLOAD",
            "Drive path must be relative with forward slashes only",
        ));
    }
    for segment in raw.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(IpcError::new(
                "INVALID_PAYLOAD",
                "Drive path must not contain empty, '.', or '..' traversal segments",
            ));
        }
    }
    Ok(raw.to_owned())
}

/// Validates an absolute migration path for `paths.migrate.newPath` (§3.5 + #27/#28):
/// - Rejects relative paths, null bytes, control chars, UNC/device prefixes (`\\`),
/// - Rejects any `..` traversal segment (e.g. `C:\Users\..\Windows` or `/home/../etc`),
/// - Rejects bare roots (`/` or `C:\` or `C:/`),
/// - Rejects symlinks on the target path or any existing ancestor on disk.
pub fn validate_safe_migrate_path(raw: &str) -> Result<String, IpcError> {
    if raw.is_empty() || raw.len() > 512 || has_control_or_null(raw) {
        return Err(IpcError::new(
            "INVALID_PAYLOAD",
            "Migration path must be 1..=512 chars without control characters or null bytes",
        ));
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed != raw {
        return Err(IpcError::new(
            "INVALID_PAYLOAD",
            "Migration path must not have leading or trailing whitespace",
        ));
    }
    // Reject UNC / Win32 device namespace paths (`\\server\share`, `\\?\C:\...`, `\\.\...`)
    if raw.starts_with("\\\\") || raw.starts_with("//") {
        return Err(IpcError::new(
            "INVALID_PAYLOAD",
            "UNC and device namespace paths are not permitted",
        ));
    }

    let bytes = raw.as_bytes();
    let is_win_abs = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/');
    let is_unix_abs = bytes[0] == b'/';

    if !is_win_abs && !is_unix_abs {
        return Err(IpcError::new(
            "INVALID_PAYLOAD",
            "Migration path must be an absolute path",
        ));
    }

    let remainder = if is_win_abs { &raw[3..] } else { &raw[1..] };
    // Reject extra colons (e.g. NTFS alternate data streams `C:\dir\file:stream`)
    if remainder.contains(':') {
        return Err(IpcError::new(
            "INVALID_PAYLOAD",
            "Migration path must not contain ':' outside the drive prefix",
        ));
    }

    let mut normal_segments = 0usize;
    for segment in remainder.split(['/', '\\']) {
        if segment.is_empty() {
            continue;
        }
        if segment == ".." || segment == "." {
            return Err(IpcError::new(
                "INVALID_PAYLOAD",
                "Migration path must not contain '.' or '..' traversal segments",
            ));
        }
        normal_segments += 1;
    }

    if normal_segments == 0 {
        return Err(IpcError::new(
            "INVALID_PAYLOAD",
            "Migration path must not be a bare filesystem or drive root",
        ));
    }

    // Reject symlinks on the target path or any existing ancestor directory.
    check_no_symlink_on_disk(Path::new(raw))?;

    Ok(raw.to_owned())
}

fn check_no_symlink_on_disk(path: &Path) -> Result<(), IpcError> {
    let mut current: Option<&Path> = Some(path);
    while let Some(p) = current {
        if let Ok(meta) = std::fs::symlink_metadata(p) {
            if meta.file_type().is_symlink() {
                return Err(IpcError::new(
                    "INVALID_PAYLOAD",
                    "Migration path must not point to or traverse a symlink",
                ));
            }
        }
        current = p.parent();
    }
    Ok(())
}

/// Validates an external HTTPS URL (`shell.openExternal.url` and `plugins.action.packageUrl`).
/// Allows ONLY `https://` with a valid non-empty host, max 2048 chars, no control chars, no whitespace,
/// no userinfo (`@`), and no backslash confusion.
pub fn validate_https_url(raw: &str) -> Result<String, IpcError> {
    if raw.is_empty() || raw.len() > 2048 || has_control_or_null(raw) {
        return Err(IpcError::new(
            "INVALID_PAYLOAD",
            "URL must be 1..=2048 chars without control characters",
        ));
    }
    if raw.bytes().any(|b| b.is_ascii_whitespace() || b == b'\\') {
        return Err(IpcError::new(
            "INVALID_PAYLOAD",
            "URL must not contain whitespace or backslashes",
        ));
    }
    let rest = raw.strip_prefix("https://").ok_or_else(|| {
        IpcError::new(
            "INVALID_PAYLOAD",
            "Only https:// URLs are permitted",
        )
    })?;
    let authority_end = rest
        .find(|c| matches!(c, '/' | '?' | '#'))
        .unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty() || authority.contains('@') {
        return Err(IpcError::new(
            "INVALID_PAYLOAD",
            "HTTPS URL must have a valid host without userinfo",
        ));
    }
    let host = if authority.starts_with('[') {
        // IPv6 literal `[::1]:443`
        let end = authority.find(']').ok_or_else(|| {
            IpcError::new("INVALID_PAYLOAD", "Malformed IPv6 literal in HTTPS URL")
        })?;
        let after = &authority[end + 1..];
        if !after.is_empty() {
            let port_str = after.strip_prefix(':').ok_or_else(|| {
                IpcError::new("INVALID_PAYLOAD", "Invalid port in HTTPS URL")
            })?;
            if port_str.is_empty() || port_str.parse::<u16>().is_err() {
                return Err(IpcError::new("INVALID_PAYLOAD", "Invalid port in HTTPS URL"));
            }
        }
        &authority[1..end]
    } else if let Some((h, port_str)) = authority.split_once(':') {
        if port_str.is_empty() || port_str.parse::<u16>().is_err() {
            return Err(IpcError::new("INVALID_PAYLOAD", "Invalid port in HTTPS URL"));
        }
        h
    } else {
        authority
    };
    if host.is_empty()
        || host.starts_with('.')
        || host.ends_with('.')
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':'))
    {
        return Err(IpcError::new("INVALID_PAYLOAD", "Invalid host in HTTPS URL"));
    }
    Ok(raw.to_owned())
}

/// Safe static asset resolution inside `root`, blocking traversal and symlinks escaping `root`.
/// Falls back to `index.html` for extensionless SPA routes (e.g. `/`, `/settings`, `/devices`).
pub fn resolve_static_asset(root: &Path, uri_path: &str) -> Option<PathBuf> {
    let decoded = percent_decode(uri_path)?;
    if has_control_or_null(&decoded) || decoded.contains(['\\', ':']) {
        return None;
    }
    let canon_root = root.canonicalize().ok()?;
    let rel = decoded.trim_start_matches('/');
    if rel.is_empty() {
        let index = canon_root.join("index.html").canonicalize().ok()?;
        return (index.starts_with(&canon_root) && index.is_file()).then_some(index);
    }
    let rel_path = Path::new(rel);
    if !rel_path
        .components()
        .all(|c| matches!(c, Component::Normal(_)))
    {
        return None;
    }
    let candidate = canon_root.join(rel_path);
    if let Ok(canon_file) = candidate.canonicalize() {
        if canon_file.starts_with(&canon_root) && canon_file.is_file() {
            return Some(canon_file);
        }
        return None;
    }
    // SPA fallback for extensionless client routes only.
    let has_ext = rel_path.extension().is_some();
    if !has_ext {
        let index = canon_root.join("index.html").canonicalize().ok()?;
        if index.starts_with(&canon_root) && index.is_file() {
            return Some(index);
        }
    }
    None
}

fn percent_decode(path: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(path.len());
    let mut iter = path.bytes();
    while let Some(b) = iter.next() {
        if b != b'%' {
            bytes.push(b);
            continue;
        }
        let hex = [iter.next()?, iter.next()?];
        let val = u8::from_str_radix(std::str::from_utf8(&hex).ok()?, 16).ok()?;
        bytes.push(val);
    }
    String::from_utf8(bytes).ok()
}

pub fn content_type(file: &Path) -> &'static str {
    match file
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("txt" | "md") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Builds the initialization script that injects the frozen `window.__LINXIQ_LOCAL_BRIDGE__`
/// ONLY on the exact isolated local origin and top-level frame, bound to a per-launch random nonce.
pub fn build_bridge_init_script(expected_origin: &str, nonce: &str, callback_key: &str) -> String {
    let origin_json = serde_json::to_string(expected_origin).unwrap_or_else(|_| "\"\"".to_owned());
    let nonce_json = serde_json::to_string(nonce).unwrap_or_else(|_| "\"\"".to_owned());
    let cb_json = serde_json::to_string(callback_key).unwrap_or_else(|_| "\"\"".to_owned());
    let version_json = serde_json::to_string(BRIDGE_VERSION).unwrap_or_else(|_| "\"1.0\"".to_owned());
    let global_json = serde_json::to_string(BRIDGE_GLOBAL).unwrap_or_else(|_| "\"__LINXIQ_LOCAL_BRIDGE__\"".to_owned());

    format!(
        r#"(function() {{
  'use strict';
  const EXPECTED_ORIGIN = {origin_json};
  if (window !== window.top || window.location.origin !== EXPECTED_ORIGIN) {{
    return;
  }}
  const NONCE = {nonce_json};
  const CB_KEY = {cb_json};
  let seq = 0;
  const pending = new Map();

  Object.defineProperty(window, CB_KEY, {{
    value: Object.freeze(function(nonceArg, id, envelope) {{
      if (nonceArg !== NONCE) return;
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      entry.resolve(envelope);
    }}),
    writable: false,
    configurable: false,
    enumerable: false,
  }});

  const bridge = Object.freeze({{
    version: {version_json},
    invoke: function(command, payload) {{
      if (window.location.origin !== EXPECTED_ORIGIN) {{
        return Promise.resolve({{ ok: false, code: 'ORIGIN_FORBIDDEN', message: 'Bridge unavailable on this origin' }});
      }}
      if (typeof command !== 'string' || !command) {{
        return Promise.resolve({{ ok: false, code: 'IPC_COMMAND_FORBIDDEN', message: 'Invalid command' }});
      }}
      const id = 'req-' + (++seq);
      return new Promise(function(resolve) {{
        pending.set(id, {{ resolve: resolve }});
        try {{
          window.ipc.postMessage(JSON.stringify({{
            id: id,
            nonce: NONCE,
            origin: window.location.origin,
            command: command,
            payload: payload === undefined ? {{}} : payload,
          }}));
        }} catch (err) {{
          pending.delete(id);
          resolve({{ ok: false, code: 'BRIDGE_TRANSPORT_ERROR', message: String(err) }});
        }}
      }});
    }},
  }});

  Object.defineProperty(window, {global_json}, {{
    value: bridge,
    writable: false,
    configurable: false,
    enumerable: true,
  }});
}})();"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    const TEST_WIN_ORIGIN: &str = WINDOWS_ISOLATED_ORIGIN;
    const TEST_UNIX_ORIGIN: &str = UNIX_ISOLATED_ORIGIN;
    const TEST_NONCE: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn envelope(command: &str, payload: Value) -> String {
        json!({
            "id": "req-1",
            "nonce": TEST_NONCE,
            "origin": TEST_WIN_ORIGIN,
            "command": command,
            "payload": payload,
        })
        .to_string()
    }

    #[test]
    fn generates_unique_64_hex_char_nonces() {
        let a = generate_nonce();
        let b = generate_nonce();
        assert_eq!(a.len(), 64);
        assert_eq!(b.len(), 64);
        assert!(a.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f')));
        assert_ne!(a, b);
    }

    #[test]
    fn constant_time_eq_works_accurately() {
        assert!(constant_time_eq(TEST_NONCE, TEST_NONCE));
        assert!(!constant_time_eq(TEST_NONCE, "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde0"));
        assert!(!constant_time_eq(TEST_NONCE, "short"));
        assert!(!constant_time_eq("", ""));
    }

    #[test]
    fn rejects_cloud_and_evil_origins_on_ipc_and_navigation() {
        let body = envelope("daemon.status", json!({}));
        for bad_origin in [
            "https://linxiq.com/app",
            "https://dev.linxiq.com/app/settings",
            "https://evil.example/",
            "http://linxiq.local.evil.example/",
            "http://linxiq.local@evil.example/",
            "http://linxiq.local:8080/",
            "https://linxiq.local/",
            "file:///C:/Windows/System32/calc.exe",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "about:blank",
            "",
        ] {
            let err = validate_ipc_request(bad_origin, TEST_WIN_ORIGIN, TEST_NONCE, &body)
                .unwrap_err()
                .1;
            assert_eq!(err.code, "ORIGIN_FORBIDDEN", "origin should be rejected: {bad_origin}");
            assert!(!is_navigation_allowed_for(bad_origin, TEST_WIN_ORIGIN), "nav should block: {bad_origin}");
            assert!(!is_navigation_allowed_for(bad_origin, TEST_UNIX_ORIGIN), "unix nav should block: {bad_origin}");
        }

        // Valid isolated origins pass navigation and IPC origin checks.
        assert!(is_navigation_allowed_for("http://linxiq.local/", TEST_WIN_ORIGIN));
        assert!(is_navigation_allowed_for("http://linxiq.local/settings?tab=general", TEST_WIN_ORIGIN));
        assert!(is_navigation_allowed_for("linxiq://local/", TEST_UNIX_ORIGIN));
        assert!(is_navigation_allowed_for("linxiq://local/settings", TEST_UNIX_ORIGIN));

        // Cross-platform origin mismatch is also blocked (unix origin on windows shell and vice versa).
        assert!(!is_navigation_allowed_for("linxiq://local/", TEST_WIN_ORIGIN));
        assert!(!is_navigation_allowed_for("http://linxiq.local/", TEST_UNIX_ORIGIN));

        // Spoofed declared origin in body is rejected even if native URL matched.
        let spoofed = json!({
            "id": "req-1",
            "nonce": TEST_NONCE,
            "origin": "https://linxiq.com",
            "command": "daemon.status",
            "payload": {}
        })
        .to_string();
        let err = validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &spoofed)
            .unwrap_err()
            .1;
        assert_eq!(err.code, "ORIGIN_FORBIDDEN");
    }

    #[test]
    fn new_window_policy_always_denies() {
        for url in [
            "http://linxiq.local/",
            "linxiq://local/",
            "https://linxiq.com",
            "https://evil.example",
            "about:blank",
        ] {
            assert!(!is_new_window_allowed(url), "new window must always be denied: {url}");
        }
    }

    #[test]
    fn rejects_bad_or_missing_nonce() {
        let wrong = json!({
            "id": "req-1",
            "nonce": "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
            "origin": TEST_WIN_ORIGIN,
            "command": "daemon.status",
            "payload": {}
        })
        .to_string();
        let err = validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &wrong)
            .unwrap_err()
            .1;
        assert_eq!(err.code, "INVALID_NONCE");

        let missing = json!({
            "id": "req-1",
            "origin": TEST_WIN_ORIGIN,
            "command": "daemon.status",
            "payload": {}
        })
        .to_string();
        let err = validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &missing)
            .unwrap_err()
            .1;
        assert_eq!(err.code, "INVALID_NONCE");
    }

    #[test]
    fn rejects_unknown_commands_and_accepts_all_34_allowlisted_commands() {
        assert_eq!(ALLOWED_COMMANDS.len(), 34);

        for bad_cmd in [
            "shell.exec",
            "fs.readFile",
            "eval",
            "vault.exportPlaintext",
            "daemon.exec",
            "paths.delete",
            "",
        ] {
            let body = envelope(bad_cmd, json!({}));
            let err = validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &body)
                .unwrap_err()
                .1;
            assert_eq!(err.code, "IPC_COMMAND_FORBIDDEN", "unknown command must fail: {bad_cmd}");
        }

        // All 33 allowlisted commands succeed with valid payloads.
        let valid_cases: Vec<(&str, Value)> = vec![
            ("paths.get", json!({})),
            ("paths.migrate", json!({ "target": "dataDir", "newPath": r"D:\LinxiqData" })),
            ("autostart.get", json!({})),
            ("autostart.set", json!({ "enabled": true })),
            ("app.cleanQuit", json!({})),
            ("context.getInjectPaths", json!({})),
            ("context.setInjectPaths", json!({ "paths": ["AGENTS.md", "team/rules.md"] })),
            ("plugins.listLocal", json!({})),
            (
                "plugins.action",
                json!({
                    "id": "linxiq-wechat",
                    "action": "install",
                    "version": "1.0.0",
                    "channel": "prod",
                    "packageUrl": "https://linxiq.com/plugins/linxiq-wechat-1.0.0.lxp",
                    "clearData": false
                }),
            ),
            ("storage.getConflicts", json!({})),
            ("storage.resolveConflict", json!({ "path": "notes/todo.md", "resolution": "local" })),
            ("daemon.status", json!({})),
            ("daemon.update", json!({})),
            ("daemon.update", json!({ "look": true })),
            ("daemon.update", json!({ "look": false, "interrupt": true })),
            ("auth.login", json!({})),
            ("auth.cancel", json!({})),
            ("auth.logout", json!({})),
            ("vault.init", json!({})),
            ("vault.read", json!({ "id": "item_1" })),
            ("vault.put", json!({ "id": "item_1", "baseRev": 0, "value": { "value": "local-only-fixture" }, "kind": "api_key", "name": "Example", "meta": { "domains": ["api.example.com"], "allowCommand": true, "unattended": true, "grants": { "request:device_1": { "secret": "item_1", "agent": "request:device_1", "at": 1, "by": "account", "label": "QA Agent", "revoked": false } } } })),
            ("shell.openExternal", json!({ "url": "https://linxiq.com/docs" })),
            ("system.openPrivacySettings", json!({ "pane": "screen-recording" })),
            ("system.setToolPermissions", json!({ "exec": true })),
            ("api.request", json!({ "method": "GET", "path": "/api/v1/auth/me" })),
            ("native.openRemote", json!({ "deviceId": "dev_123", "mode": "desktop" })),
            ("native.openFolder", json!({ "target": "driveDir" })),
            ("browsers.list", json!({})),
            ("browsers.action", json!({ "op": "installExtension", "brand": "chrome" })),
            ("browsers.action", json!({ "op": "agentOpen", "name": "work-browser" })),
            ("agentSetup.get", json!({})),
            ("agentSetup.action", json!({ "op": "setup", "agents": ["claude-code"] })),
            ("agentSetup.action", json!({ "op": "setAuto", "enabled": true })),
            ("canvas.get", json!({})),
            ("canvas.action", json!({ "op": "closeUnpinned" })),
            ("canvas.action", json!({ "op": "setEnabled", "enabled": false })),
            ("plugins.settingsGet", json!({ "id": "wechat" })),
            ("plugins.settingsPoll", json!({ "id": "wechat" })),
            ("plugins.settingsSet", json!({ "id": "wechat", "change": { "key": "capability:mod_group", "value": true } })),
            ("plugins.settingsSet", json!({ "id": "wechat", "change": { "key": "linxiq:use:0123456789abcdef01234567", "value": true } })),
            ("plugins.settingsSet", json!({ "id": "wechat", "change": { "key": "agent-peer-1", "action": "linxiq:revoke" } })),
            ("plugins.settingsSet", json!({ "id": "wechat", "change": { "action": "refresh" } })),
        ];
        assert_eq!(valid_cases.len(), 42);
        for (cmd, payload) in valid_cases {
            let body = envelope(cmd, payload);
            let validated = validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &body)
                .unwrap_or_else(|e| panic!("command {cmd} should succeed: {:?}", e.1));
            assert_eq!(validated.command, cmd);
        }
        for payload in [json!({ "look": "true" }), json!({ "interrupt": 1 }), json!({ "url": "https://example.com" })] {
            let invalid = envelope("daemon.update", payload);
            let err = validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &invalid).unwrap_err().1;
            assert_eq!(err.code, "INVALID_PAYLOAD");
        }
        let invalid_pane = envelope("system.openPrivacySettings", json!({ "pane": "other" }));
        let err = validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &invalid_pane).unwrap_err().1;
        assert_eq!(err.code, "INVALID_PAYLOAD");
        for payload in [json!({}), json!({ "exec": "true" }), json!({ "files": true, "command": "id" })] {
            let invalid = envelope("system.setToolPermissions", payload);
            let err = validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &invalid).unwrap_err().1;
            assert_eq!(err.code, "INVALID_PAYLOAD");
        }
        for (cmd, payload) in [
            ("browsers.list", json!({ "extra": 1 })),
            ("browsers.action", json!({ "op": "unknown" })),
            ("browsers.action", json!({ "op": "agentOpen" })),
            ("agentSetup.action", json!({ "op": "setAuto" })),
            ("agentSetup.action", json!({ "op": "shell", "command": "id" })),
            ("canvas.action", json!({ "op": "setEnabled" })),
            ("canvas.action", json!({ "op": "allowAgent" })),
            ("plugins.settingsGet", json!({ "id": "Bad ID" })),
            ("plugins.settingsPoll", json!({ "id": "wechat", "context": { "peers": [] } })),
            ("plugins.settingsSet", json!({ "id": "wechat", "change": {} })),
            ("plugins.settingsSet", json!({ "id": "wechat", "change": { "value": true } })),
            ("plugins.settingsSet", json!({ "id": "wechat", "change": { "key": "bad key", "value": true } })),
            ("plugins.settingsSet", json!({ "id": "wechat", "change": { "key": "a", "value": { "x": 1 } } })),
            ("plugins.settingsSet", json!({ "id": "wechat", "change": { "key": "a", "value": true }, "context": { "peers": [] } })),
        ] {
            let invalid = envelope(cmd, payload);
            let err = validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &invalid).unwrap_err().1;
            assert_eq!(err.code, "INVALID_PAYLOAD", "invalid payload must fail for {cmd}");
        }
    }

    #[test]
    fn api_request_rejects_external_origins_and_encoded_traversal() {
        for path in [
            "https://evil.example/api/v1/auth/me",
            "/api/v1/../admin/users",
            "/api/v1/%2e%2e/admin/users",
            "/api/v1/%2e%2e%2fadmin/users",
            "/api/v1//admin/users",
            "/api/v1/auth/me#fragment",
        ] {
            let body = envelope("api.request", json!({ "method": "GET", "path": path }));
            let err = validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &body)
                .unwrap_err().1;
            assert_eq!(err.code, "INVALID_PAYLOAD", "unsafe API path must fail: {path}");
        }
    }

    #[test]
    fn paths_migrate_rejects_relative_traversal_roots_nulls_unc_and_symlinks() {
        for bad_path in [
            "",
            "relative/path",
            "./LinxiqData",
            "../LinxiqData",
            "C:relative",
            r"C:\Users\..\Windows",
            r"D:\Linxiq\..\Other",
            "/home/user/../etc",
            "/",
            "//",
            r"C:\",
            "C:/",
            r"D:\",
            r"\\server\share\linxiq",
            r"\\?\C:\LinxiqData",
            r"\\.\pipe\linxiq",
            "C:\\Linxiq\0Data",
            "C:\\Linxiq\nData",
            r"C:\Linxiq\dir:stream",
        ] {
            let body = envelope(
                "paths.migrate",
                json!({ "target": "dataDir", "newPath": bad_path }),
            );
            let err = validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &body)
                .unwrap_err()
                .1;
            assert_eq!(err.code, "INVALID_PAYLOAD", "paths.migrate should reject: {bad_path:?}");
        }

        // Extra field or invalid target rejected.
        let extra = envelope(
            "paths.migrate",
            json!({ "target": "dataDir", "newPath": r"D:\LinxiqData", "force": true }),
        );
        assert_eq!(
            validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &extra)
                .unwrap_err()
                .1
                .code,
            "INVALID_PAYLOAD"
        );
        let bad_target = envelope(
            "paths.migrate",
            json!({ "target": "installDir", "newPath": r"D:\LinxiqData" }),
        );
        assert_eq!(
            validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &bad_target)
                .unwrap_err()
                .1
                .code,
            "INVALID_PAYLOAD"
        );

        // Symlink rejection test on real filesystem when symlinks can be created.
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("linxiq-wv-sym-{}-{stamp}", std::process::id()));
        let real_dir = root.join("real");
        let link_dir = root.join("link");
        std::fs::create_dir_all(&real_dir).unwrap();
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&real_dir, &link_dir).is_ok();
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_dir(&real_dir, &link_dir).is_ok();
        if linked {
            let body = envelope(
                "paths.migrate",
                json!({ "target": "driveDir", "newPath": link_dir.join("sub").to_string_lossy() }),
            );
            let err = validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &body)
                .unwrap_err()
                .1;
            assert_eq!(err.code, "INVALID_PAYLOAD", "symlink ancestor must be rejected");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn context_set_inject_paths_rejects_traversal_absolute_and_over_16_entries() {
        for bad in [
            vec!["../secret.md"],
            vec!["notes/../../secret.md"],
            vec!["/etc/passwd"],
            vec![r"C:\Windows\win.ini"],
            vec![r"notes\foo.md"],
            vec!["./AGENTS.md"],
            vec!["AGENTS.md/"],
            vec![""],
            vec!["bad\0name.md"],
        ] {
            let body = envelope("context.setInjectPaths", json!({ "paths": bad }));
            let err = validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &body)
                .unwrap_err()
                .1;
            assert_eq!(err.code, "INVALID_PAYLOAD", "inject path should be rejected: {bad:?}");
        }

        // 17 entries rejected, 16 accepted.
        let seventeen: Vec<String> = (0..17).map(|i| format!("docs/file-{i}.md")).collect();
        let body_17 = envelope("context.setInjectPaths", json!({ "paths": seventeen }));
        assert_eq!(
            validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &body_17)
                .unwrap_err()
                .1
                .code,
            "INVALID_PAYLOAD"
        );
        let sixteen: Vec<String> = (0..16).map(|i| format!("docs/file-{i}.md")).collect();
        let body_16 = envelope("context.setInjectPaths", json!({ "paths": sixteen }));
        assert!(validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &body_16).is_ok());
    }

    #[test]
    fn open_external_and_plugins_package_url_allow_only_https() {
        for bad_url in [
            "http://linxiq.com",
            "file:///etc/passwd",
            "file:///C:/Windows/win.ini",
            "javascript:alert(1)",
            "data:text/html,hello",
            "linxiq://local/settings",
            "mailto:test@example.com",
            "cmd://calc",
            "https://user:pass@evil.example/a",
            "https://evil.example\\@linxiq.com",
            "https://",
            "https://evil.example/a b",
            "https://evil.example/\n",
        ] {
            let ext_body = envelope("shell.openExternal", json!({ "url": bad_url }));
            let err = validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &ext_body)
                .unwrap_err()
                .1;
            assert_eq!(err.code, "INVALID_PAYLOAD", "openExternal must reject: {bad_url}");

            let pkg_body = envelope(
                "plugins.action",
                json!({ "id": "linxiq-wechat", "action": "install", "packageUrl": bad_url }),
            );
            let pkg_err = validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &pkg_body)
                .unwrap_err()
                .1;
            assert_eq!(pkg_err.code, "INVALID_PAYLOAD", "plugins.action.packageUrl must reject: {bad_url}");
        }

        // Valid https URLs pass both.
        let ok_ext = envelope("shell.openExternal", json!({ "url": "https://linxiq.com/app/access" }));
        assert!(validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &ok_ext).is_ok());
        let ok_pkg = envelope(
            "plugins.action",
            json!({ "id": "linxiq-wechat", "action": "install", "packageUrl": "https://dev.linxiq.com/api/v1/plugins/linxiq-wechat/1.0.0.lxp" }),
        );
        assert!(validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &ok_pkg).is_ok());
    }

    #[test]
    fn rejects_extra_fields_on_empty_and_parameterized_commands() {
        let extra_empty = envelope("paths.get", json!({ "extra": 1 }));
        assert_eq!(
            validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &extra_empty)
                .unwrap_err()
                .1
                .code,
            "INVALID_PAYLOAD"
        );
        let extra_auto = envelope("autostart.set", json!({ "enabled": true, "hack": 1 }));
        assert_eq!(
            validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &extra_auto)
                .unwrap_err()
                .1
                .code,
            "INVALID_PAYLOAD"
        );
        let bad_res = envelope(
            "storage.resolveConflict",
            json!({ "path": "a/b.txt", "resolution": "overwrite" }),
        );
        assert_eq!(
            validate_ipc_request("http://linxiq.local/", TEST_WIN_ORIGIN, TEST_NONCE, &bad_res)
                .unwrap_err()
                .1
                .code,
            "INVALID_PAYLOAD"
        );
    }

    #[test]
    fn static_asset_resolver_blocks_traversal_and_serves_spa_index() {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("linxiq-wv-static-{}-{stamp}", std::process::id()));
        let ui = root.join("dist");
        std::fs::create_dir_all(ui.join("assets")).unwrap();
        std::fs::write(ui.join("index.html"), "<html></html>").unwrap();
        std::fs::write(ui.join("assets").join("app.js"), "console.log(1)").unwrap();
        std::fs::write(root.join("secret.txt"), "top-secret").unwrap();

        assert!(resolve_static_asset(&ui, "/").unwrap().ends_with("index.html"));
        assert!(resolve_static_asset(&ui, "/settings").unwrap().ends_with("index.html"));
        assert!(resolve_static_asset(&ui, "/assets/app.js").unwrap().ends_with("app.js"));
        assert!(resolve_static_asset(&ui, "/assets/missing.js").is_none());

        for traversal in [
            "/../secret.txt",
            "/%2e%2e/secret.txt",
            "/assets/../../secret.txt",
            "/..%5csecret.txt",
            "/C:/Windows/win.ini",
            "/index.html%00.js",
        ] {
            assert_eq!(resolve_static_asset(&ui, traversal), None, "must block traversal: {traversal}");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn init_script_binds_origin_freeze_and_nonce() {
        let script = build_bridge_init_script(TEST_WIN_ORIGIN, TEST_NONCE, "__linxiq_cb_test");
        assert!(script.contains("http://linxiq.local"));
        assert!(script.contains("__LINXIQ_LOCAL_BRIDGE__"));
        assert!(script.contains("Object.freeze"));
        assert!(script.contains("window !== window.top || window.location.origin !== EXPECTED_ORIGIN"));
        assert!(script.contains(TEST_NONCE));
    }
}
