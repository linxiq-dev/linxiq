//! The approval key on Windows (conventions.js, approval-key.js): a Windows Hello key credential (kept by the TPM) that
//! signs only after the person verifies with Windows Hello (PIN, fingerprint or face). Windows Hello's own dialog
//! cannot show what is approved, so a dialog of linxiq shows it first: the very text that gets signed.
//!
//!   linxiq-tray --approval-key public <name>   prints the public key, rsa:<SubjectPublicKeyInfo, base64url>;
//!                                              exit 5: there is none yet (it is made with the first approval)
//!   linxiq-tray --approval-key sign <name>     stdin: the approval text; prints {"key":…,"sig":…} (RSA PKCS#1 v1.5
//!                                              over SHA-256, hex). Exit 4: the person did not confirm; 3: no Windows Hello
use std::io::{Read, Write};
use windows::core::HSTRING;
use windows::Security::Credentials::{KeyCredential, KeyCredentialCreationOption, KeyCredentialManager, KeyCredentialStatus};
use windows::Security::Cryptography::Core::CryptographicPublicKeyBlobType;
use windows::Security::Cryptography::CryptographicBuffer;
use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};
use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, IDOK, MB_DEFBUTTON2, MB_ICONQUESTION, MB_OKCANCEL, MB_SETFOREGROUND, MB_TOPMOST};

const NOT_CONFIRMED: i32 = 4;
const UNAVAILABLE: i32 = 3;
const NO_KEY: i32 = 5;
const PRODUCTION_FLAG: &str = "--approval-key";
const LAB_FLAG: &str = "--lab-approval-key";
const LAB_CREDENTIAL: &str = "linxiq.lab-plugin-action";

#[derive(Debug, PartialEq, Eq)]
struct Request<'a> {
    method: &'a str,
    credential: String,
    lab: bool,
}

fn helper_request<'a>(executable: &str, args: &'a [String]) -> Option<Result<Request<'a>, i32>> {
    if !args.iter().any(|arg| arg == PRODUCTION_FLAG || arg == LAB_FLAG) { return None }
    let [flag, method, scope] = args else { return Some(Err(1)) };
    if !matches!(method.as_str(), "public" | "prepare" | "sign") { return Some(Err(1)) }
    let lab = match flag.as_str() {
        LAB_FLAG if executable.eq_ignore_ascii_case("linxiq-lab.exe") && scope == "plugin-action" => true,
        PRODUCTION_FLAG if executable.eq_ignore_ascii_case("linxiq-tray.exe") => false,
        _ => return Some(Err(UNAVAILABLE)),
    };
    if scope.is_empty() || scope.len() > 64 || !scope.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')) {
        return Some(Err(1));
    }
    // Lab's prefix is outside the production namespace, even when a production scope starts with "lab-".
    let credential = if lab { LAB_CREDENTIAL.to_string() } else { format!("linxiq-{scope}") };
    Some(Ok(Request { method, credential, lab }))
}

/// Native helper execution stays separate from the interactive tray entry point.
pub fn from_args() -> Option<i32> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let executable = std::env::current_exe().ok();
    let name = executable.as_deref().and_then(std::path::Path::file_name).and_then(std::ffi::OsStr::to_str).unwrap_or_default();
    helper_request(name, &args).map(|request| match request { Ok(request) => run(request), Err(code) => code })
}

fn run(Request { method, credential, lab }: Request<'_>) -> i32 {
    unsafe { let _ = RoInitialize(RO_INIT_MULTITHREADED); }
    match KeyCredentialManager::IsSupportedAsync().and_then(|op| op.get()) {
        Ok(true) => {}
        _ => { eprintln!("Windows Hello is not set up on this computer"); return UNAVAILABLE }
    }
    let name = HSTRING::from(credential);
    match method {
        "public" | "prepare" => match open(&name) {
            Ok(Some(credential)) => match public_key(&credential) { Ok(key) => { println!("{key}"); 0 } Err(code) => code },
            Ok(None) if method == "prepare" => match create(&name).and_then(|credential| public_key(&credential)) {
                Ok(key) => { println!("{key}"); 0 }
                Err(code) => code,
            },
            Ok(None) => NO_KEY,
            Err(code) => code,
        },
        "sign" => {
            let mut text = Vec::new();
            if std::io::stdin().take(4097).read_to_end(&mut text).is_err() || text.is_empty() || text.len() > 4096 { return 1 }
            let Some(shown) = describe(&text, lab) else { return 1 };
            if !confirm(&shown, lab) { return NOT_CONFIRMED }
            let credential = match open(&name) {
                Ok(Some(credential)) => credential,
                Ok(None) => match create(&name) { Ok(credential) => credential, Err(code) => return code },
                Err(code) => return code,
            };
            let Ok(key) = public_key(&credential) else { return UNAVAILABLE };
            let signed = CryptographicBuffer::CreateFromByteArray(&text).and_then(|data| credential.RequestSignAsync(&data)).and_then(|op| op.get());
            let Ok(signed) = signed else { return UNAVAILABLE };
            match signed.Status() {
                Ok(KeyCredentialStatus::Success) => {}
                Ok(KeyCredentialStatus::UserCanceled) | Ok(KeyCredentialStatus::UserPrefersPassword) => return NOT_CONFIRMED,
                _ => return UNAVAILABLE,
            }
            let Ok(signature) = signed.Result().and_then(|buffer| bytes(&buffer)) else { return UNAVAILABLE };
            let hex: String = signature.iter().map(|byte| format!("{byte:02x}")).collect();
            let _ = writeln!(std::io::stdout(), "{}", serde_json::json!({ "key": key, "sig": hex }));
            0
        }
        _ => 1,
    }
}

fn open(name: &HSTRING) -> Result<Option<KeyCredential>, i32> {
    let result = KeyCredentialManager::OpenAsync(name).and_then(|op| op.get()).map_err(|_| UNAVAILABLE)?;
    match result.Status() {
        Ok(KeyCredentialStatus::Success) => result.Credential().map(Some).map_err(|_| UNAVAILABLE),
        Ok(KeyCredentialStatus::NotFound) => Ok(None),
        _ => Err(UNAVAILABLE),
    }
}

/// The key, made with the first approval: Windows Hello asks the person (as it does for every signature).
fn create(name: &HSTRING) -> Result<KeyCredential, i32> {
    let result = KeyCredentialManager::RequestCreateAsync(name, KeyCredentialCreationOption::FailIfExists).and_then(|op| op.get()).map_err(|_| UNAVAILABLE)?;
    match result.Status() {
        Ok(KeyCredentialStatus::Success) => result.Credential().map_err(|_| UNAVAILABLE),
        Ok(KeyCredentialStatus::UserCanceled) | Ok(KeyCredentialStatus::UserPrefersPassword) => Err(NOT_CONFIRMED),
        _ => Err(UNAVAILABLE),
    }
}

fn public_key(credential: &KeyCredential) -> Result<String, i32> {
    let buffer = credential.RetrievePublicKeyWithBlobType(CryptographicPublicKeyBlobType::X509SubjectPublicKeyInfo).map_err(|_| UNAVAILABLE)?;
    Ok(format!("rsa:{}", base64url(&bytes(&buffer).map_err(|_| UNAVAILABLE)?)))
}

fn bytes(buffer: &windows::Storage::Streams::IBuffer) -> windows::core::Result<Vec<u8>> {
    let mut array = windows::core::Array::<u8>::new();
    CryptographicBuffer::CopyToByteArray(buffer, &mut array)?;
    Ok(array.to_vec())
}

fn base64url(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(data.len() * 4 / 3 + 4);
    for chunk in data.chunks(3) {
        let n = (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | *chunk.get(2).unwrap_or(&0) as u32;
        for index in 0..chunk.len() + 1 { out.push(TABLE[(n >> (18 - 6 * index) & 63) as usize] as char); }
    }
    out
}

/// What the dialog says, from the text that is signed: "保存这条使用约定（任务去哪）——“…”".
fn describe(text: &[u8], lab: bool) -> Option<String> {
    let value: serde_json::Value = serde_json::from_slice(text).ok()?;
    if value["purpose"] == "linxiq.plugin.approval" && value["version"] == 1 {
        let field = |name: &str| {
            let s = value[name].as_str()?;
            if s.is_empty() || s.chars().count() > 256 || s.chars().any(|c| c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')) { return None; }
            Some(s.to_string())
        };
        let body = value["text"].as_str()?;
        if body.is_empty() || body.encode_utf16().count() > 600 || body.contains('\0') { return None; }
        if lab && body.chars().any(|c| (c != '\n' && c.is_control()) || matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')) {
            return None;
        }
        let tool = if value.get("tool").is_some() { field("tool")? } else { "发送一次".to_string() };
        return Some(format!("只批准本次操作。请核对以下完整内容。\n插件：{}\n操作：{}\n发起端：{}\n账号：{}\n资源：{}\n\n正文开始\n{}\n正文结束\n\n操作编号：{}\n确定后，Windows Hello 会请你验证身份。",
            field("pluginId")?, tool, field("peerId")?, field("accountId")?, field("chatId")?, body, field("id")?));
    }
    if lab { return None }
    if value["purpose"] == "linxiq.remote.approval" {
        if value["version"] != 1 { return None; }
        let action = &value["action"];
        let label = |field: &str| -> Option<String> {
            let name = action[field].as_str()?;
            if name.is_empty() || name.chars().count() > 120 { return None; }
            Some(name.chars().map(|ch| if ch.is_control() || matches!(ch, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}') { '�' } else { ch }).collect())
        };
        let prompt = match action["type"].as_str()? {
            "account.change" => {
                let details = action["details"].as_array()?;
                if details.len() > 10 { return None; }
                let safe: Vec<String> = details.iter().map(|item| {
                    item.as_str().map(|line| line.chars().take(150).map(|ch| if ch.is_control() || matches!(ch, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}') { '�' } else { ch }).collect())
                }).collect::<Option<Vec<_>>>()?;
                format!("{}\n\n{}", label("title")?, safe.join(" · "))
            },
            "key.enroll" => format!("允许「{}」确认敏感操作", label("deviceName")?),
            "service.organization.share" if action["audience"] == "current-and-future-members" =>
                format!("把「{}」共享给「{}」的当前 {} 位及未来成员", label("serviceName")?, label("organizationName")?, action["memberCount"].as_u64()?),
            _ => return None,
        };
        return Some(format!("{prompt}\n\n确定后，Windows Hello 会请你验证身份。"));
    }
    let scope = value["scope"].as_str()?;
    let body = value["text"].as_str()?;
    let place = match scope {
        "general" => "通用偏好".to_string(),
        "task" => "任务去哪".to_string(),
        _ if scope.starts_with("computer:") => format!("电脑 {}", &scope["computer:".len()..]),
        _ if scope.starts_with("browser:") => format!("浏览器 {}", &scope["browser:".len()..]),
        _ => return None,
    };
    let action = if value["deleted"] == true { "删除" } else { "保存" };
    Some(format!("{action}这条使用约定（{place}）：\n\n“{body}”\n\n确定后，Windows Hello 会请你验证身份（PIN、指纹或人脸）。不是你本人发起的，请点“取消”。"))
}

/// linxiq's own dialog with the change; the person goes on to Windows Hello from here.
fn confirm(text: &str, lab: bool) -> bool {
    let wide = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let (body, title) = (wide(text), wide(if lab { "灵栖 Lab：确认插件操作" } else { "灵栖：确认操作" }));
    let default = if lab { MB_DEFBUTTON2 } else { 0 };
    unsafe { MessageBoxW(std::ptr::null_mut(), body.as_ptr(), title.as_ptr(), MB_OKCANCEL | MB_ICONQUESTION | MB_TOPMOST | MB_SETFOREGROUND | default) == IDOK }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    #[test]
    fn only_the_lab_binary_can_select_its_fixed_key_name() {
        let lab = args(&[LAB_FLAG, "sign", "plugin-action"]);
        let production = args(&[PRODUCTION_FLAG, "sign", "plugin-action"]);
        let confusing_scope = args(&[PRODUCTION_FLAG, "sign", "lab-plugin-action"]);
        let lab_request = helper_request("linxiq-lab.exe", &lab).unwrap().unwrap();
        let production_request = helper_request("linxiq-tray.exe", &production).unwrap().unwrap();
        let confusing_request = helper_request("linxiq-tray.exe", &confusing_scope).unwrap().unwrap();
        assert_eq!(lab_request.credential, "linxiq.lab-plugin-action");
        assert_eq!(production_request.credential, "linxiq-plugin-action");
        assert_eq!(confusing_request.credential, "linxiq-lab-plugin-action");
        assert_ne!(lab_request.credential, confusing_request.credential);
        assert_eq!(helper_request("linxiq-lab.exe", &production), Some(Err(UNAVAILABLE)));
        assert_eq!(helper_request("linxiq-tray.exe", &lab), Some(Err(UNAVAILABLE)));
        assert_eq!(helper_request("other.exe", &lab), Some(Err(UNAVAILABLE)));
        assert_eq!(helper_request("linxiq-lab.exe", &args(&[LAB_FLAG, "prepare", "held-steps"])), Some(Err(UNAVAILABLE)));
        assert_eq!(helper_request("linxiq-lab.exe", &args(&[LAB_FLAG, "sign", "plugin-action", PRODUCTION_FLAG])), Some(Err(1)));
        assert_eq!(helper_request("linxiq-lab.exe", &args(&["--background"])), None);
    }

    #[test]
    fn lab_requires_a_supported_plugin_preview_and_preserves_the_reviewed_body() {
        let fixture = |body| serde_json::json!({"purpose":"linxiq.plugin.approval", "version":1,
            "id":"draft-1", "pluginId":"test", "peerId":"controller", "accountId":"account", "chatId":"chat", "text":body});
        let text = "第一行\n第二行";
        let shown = describe(&serde_json::to_vec(&fixture(text)).unwrap(), true).unwrap();
        assert!(shown.contains("正文开始\n第一行\n第二行\n正文结束"));
        assert!(shown.contains("操作编号：draft-1"));
        assert!(describe(&serde_json::to_vec(&fixture("隐藏\u{202e}字符")).unwrap(), true).is_none());
        let convention = br#"{"scope":"general","text":"fixture"}"#;
        assert!(describe(convention, true).is_none());
        assert!(describe(convention, false).is_some());
    }
}
