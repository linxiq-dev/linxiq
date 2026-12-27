//! linxiq's Windows service (M3.2 — cures P0-2 Session 0 split & custom paths).
//!
//! Session 0 (`LocalSystem`) NEVER runs `linxiq.mjs daemon` as `LocalSystem` in Session 0.
//! Instead, Session 0 ONLY handles:
//! 1. Lock-screen / UAC / secure desktop (`SendSAS`, secure-desktop `screen-host`, `keepAwake`, `keepOnConsole`);
//! 2. Detecting the active interactive user session (Session 1+) and via `WTSQueryUserToken` +
//!    `CreateEnvironmentBlock` spawning real-user `linxiqd` (`node.exe linxiq.mjs daemon` with
//!    `LINXIQ_HOME=<DataDir>`, `LINXIQ_INSTALL_DIR=<InstallDir>`, `LINXIQ_MODE=service-user`, using
//!    the user's real `%USERPROFILE%`) and `linxiq-tray.exe`;
//! 3. Clean quit: when `SERVICE_CONTROL_STOP` arrives OR `<DataDir>\clean-quit.flag` is present,
//!    stop child jobs gracefully, remove `clean-quit.flag`, and report `SERVICE_STOPPED` with
//!    `dwWin32ExitCode = 0` so Windows SCM failure-recovery NEVER auto-restarts it.
//!
//! The Service Control Manager starts it with no arguments; `--console` runs the same loop in a console for testing.

#[cfg(windows)]
mod device_key;
mod paths;
mod seats;

#[cfg(windows)]
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|arg| arg == "--device-key") {
        std::process::exit(device_key::run(&args[1..]));
    }
    win::main()
}

#[cfg(not(windows))]
fn main() {
    eprintln!("linxiq-service runs on Windows");
}

#[cfg(windows)]
mod win {
    use crate::paths::{self, ServicePaths};
    use serde_json::Value;
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::fs;
    use std::io::Write;
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::ptr::{null, null_mut};
    use std::sync::atomic::{AtomicBool, AtomicPtr, Ordering};
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
    use windows_sys::core::PWSTR;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, SetHandleInformation, ERROR_CALL_NOT_IMPLEMENTED, HANDLE,
        HANDLE_FLAG_INHERIT, NO_ERROR, WAIT_OBJECT_0,
    };
    use windows_sys::Win32::Security::{
        DuplicateTokenEx, SecurityIdentification, SetTokenInformation, TokenPrimary,
        TokenSessionId, TOKEN_ALL_ACCESS,
    };
    use windows_sys::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Power::{
        SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED,
    };
    use windows_sys::Win32::System::RemoteDesktop::{
        WTSDisconnected, WTSDomainName, WTSEnumerateSessionsW, WTSFreeMemory,
        WTSGetActiveConsoleSessionId, WTSQuerySessionInformationW, WTSQueryUserToken, WTSUserName,
        WTS_CURRENT_SERVER_HANDLE, WTS_INFO_CLASS, WTS_SESSION_INFOW,
    };
    use windows_sys::Win32::System::Services::{
        RegisterServiceCtrlHandlerExW, SetServiceStatus, StartServiceCtrlDispatcherW,
        SERVICE_ACCEPT_SHUTDOWN, SERVICE_ACCEPT_STOP, SERVICE_CONTROL_INTERROGATE,
        SERVICE_CONTROL_SHUTDOWN, SERVICE_CONTROL_STOP, SERVICE_RUNNING, SERVICE_STATUS,
        SERVICE_STATUS_CURRENT_STATE, SERVICE_STOPPED, SERVICE_STOP_PENDING, SERVICE_TABLE_ENTRYW,
        SERVICE_WIN32_OWN_PROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        CreateProcessAsUserW, GetCurrentProcess, OpenProcessToken, ResumeThread,
        WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT,
        PROCESS_INFORMATION, STARTF_USESHOWWINDOW, STARTF_USESTDHANDLES, STARTUPINFOW,
    };

    const NAME: &str = "Linxiq";
    // seats.rs is plain data: its state numbers are Windows' own.
    const _: () = assert!(crate::seats::ACTIVE == windows_sys::Win32::System::RemoteDesktop::WTSActive);
    /// A session Remote Desktop left disconnected comes back to the screen after this long (an RDP reconnect is quicker).
    const REATTACH_AFTER: Duration = Duration::from_secs(10);
    const TICK: Duration = Duration::from_secs(2);

    static STOP: AtomicBool = AtomicBool::new(false);
    static STATUS: AtomicPtr<c_void> = AtomicPtr::new(null_mut());

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe fn from_wide(mut ptr: *const u16) -> String {
        let mut units = Vec::new();
        while !ptr.is_null() && *ptr != 0 {
            units.push(*ptr);
            ptr = ptr.add(1);
        }
        String::from_utf16_lossy(&units)
    }

    pub fn main() {
        if std::env::args().any(|arg| arg == "--console") {
            run();
            return;
        }
        // Ctrl+Alt+Del for the session on the screen (a remote person's button, an allowed Agent): Windows sends it only
        // for a service (session 0, LocalSystem) and where the software SAS policy allows services (the installer).
        if std::env::args().any(|arg| arg == "send-sas") {
            unsafe {
                let library = wide("sas.dll");
                let module = windows_sys::Win32::System::LibraryLoader::LoadLibraryW(library.as_ptr());
                let send = if module.is_null() {
                    None
                } else {
                    windows_sys::Win32::System::LibraryLoader::GetProcAddress(
                        module,
                        c"SendSAS".as_ptr().cast(),
                    )
                };
                let Some(send) = send else {
                    eprintln!("SendSAS is not available");
                    std::process::exit(1);
                };
                let send: unsafe extern "system" fn(i32) = std::mem::transmute(send);
                send(0);
            }
            return;
        }
        // The owner allows Agents on the sign-in screen, the lock screen and UAC prompts: the tray runs this through UAC
        // (an administrator confirms it), so an Agent cannot switch it on for itself. Only administrators may write there.
        if std::env::args().any(|arg| arg == "allow-agents-on-secure-desktop") {
            let p = paths::discover();
            let by = format!(
                "{}\\{}",
                std::env::var("USERDOMAIN").unwrap_or_default(),
                std::env::var("USERNAME").unwrap_or_default()
            );
            let record = serde_json::json!({ "allowed": true, "at": timestamp(), "by": by });
            let dir = p.data_dir.join("service");
            let _ = fs::create_dir_all(&dir);
            let file = dir.join("secure-desktop-agents.json");
            match fs::write(&file, record.to_string()) {
                Ok(()) => log(&p.data_dir, &format!("Agents allowed on the secure desktop by {by}")),
                Err(error) => {
                    eprintln!("{}: {error}", file.display());
                    std::process::exit(1);
                }
            }
            return;
        }
        let mut name = wide(NAME);
        let table = [
            SERVICE_TABLE_ENTRYW {
                lpServiceName: name.as_mut_ptr(),
                lpServiceProc: Some(service_main),
            },
            SERVICE_TABLE_ENTRYW {
                lpServiceName: null_mut(),
                lpServiceProc: None,
            },
        ];
        unsafe { StartServiceCtrlDispatcherW(table.as_ptr()) };
    }

    unsafe extern "system" fn service_main(_count: u32, _args: *mut PWSTR) {
        let name = wide(NAME);
        STATUS.store(
            RegisterServiceCtrlHandlerExW(name.as_ptr(), Some(handler), null()),
            Ordering::SeqCst,
        );
        report(SERVICE_RUNNING);
        run();
        // Report clean exit code 0 so Windows SCM failure-recovery NEVER auto-restarts it.
        report(SERVICE_STOPPED);
    }

    unsafe extern "system" fn handler(
        control: u32,
        _event: u32,
        _data: *mut c_void,
        _context: *mut c_void,
    ) -> u32 {
        match control {
            SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN => {
                STOP.store(true, Ordering::SeqCst);
                report(SERVICE_STOP_PENDING);
                NO_ERROR
            }
            SERVICE_CONTROL_INTERROGATE => NO_ERROR,
            _ => ERROR_CALL_NOT_IMPLEMENTED,
        }
    }

    fn report(state: SERVICE_STATUS_CURRENT_STATE) {
        let status = SERVICE_STATUS {
            dwServiceType: SERVICE_WIN32_OWN_PROCESS,
            dwCurrentState: state,
            dwControlsAccepted: if state == SERVICE_RUNNING {
                SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN
            } else {
                0
            },
            dwWin32ExitCode: 0,
            dwServiceSpecificExitCode: 0,
            dwCheckPoint: 0,
            dwWaitHint: if state == SERVICE_STOP_PENDING {
                15_000
            } else {
                0
            },
        };
        let handle = STATUS.load(Ordering::SeqCst);
        if !handle.is_null() {
            unsafe { SetServiceStatus(handle, &status) };
        }
    }

    /// UTC, from the epoch (no time zone database needed).
    fn timestamp() -> String {
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let (days, rest) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
        // Howard Hinnant's civil_from_days.
        let z = days + 719_468;
        let era = z.div_euclid(146_097);
        let doe = z - era * 146_097;
        let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let day = doy - (153 * mp + 2) / 5 + 1;
        let month = if mp < 10 { mp + 3 } else { mp - 9 };
        let year = yoe + era * 400 + i64::from(month <= 2);
        format!(
            "{year:04}-{month:02}-{day:02} {:02}:{:02}:{:02}Z",
            rest / 3600,
            rest / 60 % 60,
            rest % 60
        )
    }

    fn log(data_dir: &Path, line: &str) {
        let dir = data_dir.join("logs");
        let _ = fs::create_dir_all(&dir);
        let file = dir.join("service.log");
        if fs::metadata(&file)
            .map(|m| m.len() > 2 * 1024 * 1024)
            .unwrap_or(false)
        {
            let _ = fs::rename(&file, dir.join("service.log.1"));
        }
        if let Ok(mut out) = fs::OpenOptions::new().create(true).append(true).open(&file) {
            let _ = writeln!(out, "{} {line}", timestamp());
        }
    }

    fn read_json(file: &Path) -> Option<Value> {
        serde_json::from_str(&fs::read_to_string(file).ok()?).ok()
    }

    /// A switch of the owner's that is off unless they turned it on.
    fn setting_set(data_dir: &Path, name: &str) -> bool {
        read_json(&data_dir.join("settings.json"))
            .and_then(|s| s.get(name).and_then(Value::as_bool))
            .unwrap_or(false)
    }

    /// A switch in the runtime's settings.json, on unless it says false.
    fn setting_on(data_dir: &Path, name: &str) -> bool {
        read_json(&data_dir.join("settings.json"))
            .and_then(|s| s.get(name).and_then(Value::as_bool))
            .unwrap_or(true)
    }

    fn kill_on_close_job() -> HANDLE {
        unsafe {
            let job = CreateJobObjectW(null(), null());
            if job.is_null() {
                return job;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            job
        }
    }

    // ---------- sessions ----------

    struct Session {
        id: u32,
        state: i32,
        /// DOMAIN\name, or empty when nobody is signed in there.
        user: String,
    }

    unsafe fn query(id: u32, class: WTS_INFO_CLASS) -> String {
        let mut buffer: PWSTR = null_mut();
        let mut bytes = 0u32;
        if WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, id, class, &mut buffer, &mut bytes)
            == 0
            || buffer.is_null()
        {
            return String::new();
        }
        let text = from_wide(buffer);
        WTSFreeMemory(buffer as *mut c_void);
        text
    }

    fn sessions() -> Vec<Session> {
        unsafe {
            let mut info: *mut WTS_SESSION_INFOW = null_mut();
            let mut count = 0u32;
            if WTSEnumerateSessionsW(WTS_CURRENT_SERVER_HANDLE, 0, 1, &mut info, &mut count) == 0
                || info.is_null()
            {
                return Vec::new();
            }
            let list = std::slice::from_raw_parts(info, count as usize);
            let found = list
                .iter()
                .map(|s| {
                    let user = query(s.SessionId, WTSUserName);
                    let domain = if user.is_empty() {
                        String::new()
                    } else {
                        query(s.SessionId, WTSDomainName)
                    };
                    Session {
                        id: s.SessionId,
                        state: s.State,
                        user: if domain.is_empty() {
                            user
                        } else {
                            format!("{domain}\\{user}")
                        },
                    }
                })
                .collect();
            WTSFreeMemory(info as *mut c_void);
            found
        }
    }

    fn owner(data_dir: &Path) -> Option<String> {
        recorded_owner(data_dir).filter(|u| crate::seats::is_person(u))
    }

    fn recorded_owner(data_dir: &Path) -> Option<String> {
        read_json(&data_dir.join("service").join("owner.json"))
            .and_then(|v| v["user"].as_str().map(str::to_string))
    }

    fn heal_owner(data_dir: &Path, person: &str) {
        if owner(data_dir).is_some() || !crate::seats::is_person(person) {
            return;
        }
        let was = recorded_owner(data_dir);
        let dir = data_dir.join("service");
        let _ = fs::create_dir_all(&dir);
        if fs::write(
            dir.join("owner.json"),
            serde_json::json!({ "user": person }).to_string(),
        )
        .is_ok()
        {
            log(
                data_dir,
                &format!("owner is now {person} (was {})", was.as_deref().unwrap_or("none")),
            );
        }
    }

    // ---------- managed session processes (user-mode linxiqd + secure-desktop screen-host) ----------

    struct ManagedProcess {
        session: u32,
        user: String,
        data_dir: PathBuf,
        process: HANDLE,
        job: HANDLE,
        started: Instant,
        since: SystemTime,
    }

    impl ManagedProcess {
        fn alive(&self) -> bool {
            unsafe { WaitForSingleObject(self.process, 0) != WAIT_OBJECT_0 }
        }

        fn wait_graceful(&self, ms: u32) -> bool {
            unsafe { WaitForSingleObject(self.process, ms) == WAIT_OBJECT_0 }
        }

        /// Closing its job ends it and any child processes inside its job.
        fn end(self) {
            unsafe {
                if !self.job.is_null() {
                    CloseHandle(self.job);
                }
                if !self.process.is_null() {
                    CloseHandle(self.process);
                }
            }
        }
    }

    /// Reads the user's real environment block from their token via `CreateEnvironmentBlock`.
    unsafe fn read_user_env_vars(token: HANDLE) -> Vec<String> {
        let mut vars: Vec<String> = Vec::new();
        let mut block: *mut c_void = null_mut();
        if CreateEnvironmentBlock(&mut block, token, 0) != 0 && !block.is_null() {
            let mut ptr = block as *const u16;
            loop {
                let entry = from_wide(ptr);
                if entry.is_empty() {
                    break;
                }
                ptr = ptr.add(entry.encode_utf16().count() + 1);
                vars.push(entry);
            }
            DestroyEnvironmentBlock(block);
        }
        vars
    }

    fn find_env_value(vars: &[String], key: &str) -> Option<String> {
        let prefix = format!("{}=", key.to_ascii_uppercase());
        vars.iter().find_map(|entry| {
            let (k, v) = entry.split_once('=')?;
            if format!("{}=", k.to_ascii_uppercase()) == prefix && !v.trim().is_empty() {
                Some(v.to_owned())
            } else {
                None
            }
        })
    }

    fn encode_environment_block(mut vars: Vec<String>, extra: &[(String, String)]) -> Vec<u16> {
        vars.retain(|v| !v.to_ascii_uppercase().starts_with("LINXIQ_"));
        vars.extend(extra.iter().map(|(k, v)| format!("{k}={v}")));
        let mut out: Vec<u16> = Vec::new();
        for var in &vars {
            out.extend(var.encode_utf16());
            out.push(0);
        }
        out.push(0);
        out
    }

    /// Who a program started in a session runs as.
    #[derive(Clone, Copy, PartialEq)]
    enum As {
        /// The real interactive user signed in there (Session 1+, via `WTSQueryUserToken`).
        Person,
        /// SYSTEM, as this service, projected into that session ONLY for the secure-desktop screen host
        /// (sign-in screen, lock screen, UAC prompts).
        System,
    }

    /// This service's own token, as a primary token for `session`.
    unsafe fn system_token(session: u32) -> HANDLE {
        let mut own: HANDLE = null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_ALL_ACCESS, &mut own) == 0 {
            return null_mut();
        }
        let mut token: HANDLE = null_mut();
        let duplicated = DuplicateTokenEx(
            own,
            TOKEN_ALL_ACCESS,
            null(),
            SecurityIdentification,
            TokenPrimary,
            &mut token,
        );
        CloseHandle(own);
        if duplicated == 0 {
            return null_mut();
        }
        let id = session;
        if SetTokenInformation(
            token,
            TokenSessionId,
            &id as *const u32 as *const c_void,
            std::mem::size_of::<u32>() as u32,
        ) == 0
        {
            CloseHandle(token);
            return null_mut();
        }
        token
    }

    fn start_in_session_with_vars(
        log_dir: &Path,
        install_dir: &Path,
        session: u32,
        token: HANDLE,
        base_vars: Vec<String>,
        command: &str,
        extra: &[(String, String)],
        job: HANDLE,
        output: Option<&Path>,
        show: bool,
    ) -> Option<(HANDLE, u32)> {
        unsafe {
            let env = encode_environment_block(base_vars, extra);
            let mut line = wide(command);
            let mut desktop = wide("winsta0\\default");
            let directory = wide(&install_dir.display().to_string());
            let file = output.and_then(|path| {
                fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(path)
                    .ok()
            });
            let handle = file
                .as_ref()
                .map(|f| f.as_raw_handle() as HANDLE)
                .unwrap_or(null_mut());
            if !handle.is_null() {
                SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
            }
            let mut startup: STARTUPINFOW = std::mem::zeroed();
            startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
            startup.lpDesktop = desktop.as_mut_ptr();
            startup.dwFlags = (if show { 0 } else { STARTF_USESHOWWINDOW })
                | (if handle.is_null() {
                    0
                } else {
                    STARTF_USESTDHANDLES
                });
            startup.wShowWindow = 0;
            startup.hStdOutput = handle;
            startup.hStdError = handle;
            let mut info: PROCESS_INFORMATION = std::mem::zeroed();
            let flags = CREATE_UNICODE_ENVIRONMENT
                | CREATE_NO_WINDOW
                | if job.is_null() { 0 } else { CREATE_SUSPENDED };
            let ok = CreateProcessAsUserW(
                token,
                null(),
                line.as_mut_ptr(),
                null(),
                null(),
                i32::from(!handle.is_null()),
                flags,
                env.as_ptr() as *const c_void,
                directory.as_ptr(),
                &startup,
                &mut info,
            );
            let error = GetLastError();
            drop(file);
            if ok == 0 {
                log(
                    log_dir,
                    &format!("starting `{command}` in session {session} failed ({error})"),
                );
                return None;
            }
            if !job.is_null() {
                AssignProcessToJobObject(job, info.hProcess);
                ResumeThread(info.hThread);
            }
            CloseHandle(info.hThread);
            Some((info.hProcess, info.dwProcessId))
        }
    }

    fn start_in_session(
        p: &ServicePaths,
        log_dir: &Path,
        session: u32,
        who: As,
        command: &str,
        extra: &[(String, String)],
        job: HANDLE,
        output: Option<&Path>,
        show: bool,
    ) -> Option<(HANDLE, u32)> {
        unsafe {
            let token = match who {
                As::Person => {
                    let mut token: HANDLE = null_mut();
                    if WTSQueryUserToken(session, &mut token) == 0 {
                        null_mut()
                    } else {
                        token
                    }
                }
                As::System => system_token(session),
            };
            if token.is_null() {
                log(
                    log_dir,
                    &format!("no token for session {session} ({})", GetLastError()),
                );
                return None;
            }
            let base_vars = read_user_env_vars(token);
            let result = start_in_session_with_vars(
                log_dir,
                &p.install_dir,
                session,
                token,
                base_vars,
                command,
                extra,
                job,
                output,
                show,
            );
            CloseHandle(token);
            result
        }
    }

    fn quote(path: &Path) -> String {
        format!("\"{}\"", path.display())
    }

    /// Spawn the real-user `linxiqd` daemon and `linxiq-tray.exe` inside the active interactive
    /// user's session (Session 1+) using their real token and `CreateEnvironmentBlock` (`%USERPROFILE%`).
    fn start_user_daemon(p: &ServicePaths, session: &Session) -> Option<ManagedProcess> {
        if session.id == 0 {
            log(&p.data_dir, "refused to start user daemon in Session 0");
            return None;
        }
        unsafe {
            let mut token: HANDLE = null_mut();
            if WTSQueryUserToken(session.id, &mut token) == 0 || token.is_null() {
                log(
                    &p.data_dir,
                    &format!("WTSQueryUserToken failed for session {} ({})", session.id, GetLastError()),
                );
                return None;
            }
            let user_vars = read_user_env_vars(token);
            // If no explicit custom DataDir was configured in env/registry/install.json, resolve to
            // the signed-in user's real `%LOCALAPPDATA%\linxiq` instead of SYSTEM's profile.
            let effective_data_dir = if p.data_dir_explicit {
                p.data_dir.clone()
            } else {
                find_env_value(&user_vars, "LOCALAPPDATA")
                    .map(|base| PathBuf::from(base).join("linxiq"))
                    .unwrap_or_else(|| p.data_dir.clone())
            };
            let extra = vec![
                ("LINXIQ_HOME".to_owned(), effective_data_dir.display().to_string()),
                ("LINXIQ_INSTALL_DIR".to_owned(), p.install_dir.display().to_string()),
                ("LINXIQ_MODE".to_owned(), "service-user".to_owned()),
                ("LINXIQ_SESSION_ID".to_owned(), session.id.to_string()),
            ];
            let job = kill_on_close_job();
            let command = format!("{} {} daemon", quote(&p.node), quote(&p.program));
            let started = start_in_session_with_vars(
                &p.data_dir,
                &p.install_dir,
                session.id,
                token,
                user_vars.clone(),
                &command,
                &extra,
                job,
                None,
                false,
            );
            let Some((process, pid)) = started else {
                CloseHandle(job);
                CloseHandle(token);
                return None;
            };
            log(
                &p.data_dir,
                &format!(
                    "user linxiqd started in session {} for {} (pid {pid}, data_dir {})",
                    session.id,
                    session.user,
                    effective_data_dir.display()
                ),
            );
            // Launch the tray alongside the user daemon (outside the daemon's job; duplicate trays exit on mutex).
            let tray_extra = vec![
                ("LINXIQ_HOME".to_owned(), effective_data_dir.display().to_string()),
                ("LINXIQ_INSTALL_DIR".to_owned(), p.install_dir.display().to_string()),
                ("LINXIQ_MODE".to_owned(), "service-user".to_owned()),
            ];
            if let Some((tray_process, _)) = start_in_session_with_vars(
                &p.data_dir,
                &p.install_dir,
                session.id,
                token,
                user_vars,
                &quote(&p.tray),
                &tray_extra,
                null_mut(),
                None,
                false,
            ) {
                CloseHandle(tray_process);
            }
            CloseHandle(token);
            Some(ManagedProcess {
                session: session.id,
                user: session.user.clone(),
                data_dir: effective_data_dir,
                process,
                job,
                started: Instant::now(),
                since: SystemTime::now(),
            })
        }
    }

    /// What the secure-desktop screen host needs to reach the user-mode daemon: its session link
    /// written in `<DataDir>\service\session-link.json`.
    fn screen_host_environment(
        p: &ServicePaths,
        data_dir: &Path,
        session: u32,
        since: SystemTime,
    ) -> Option<Vec<(String, String)>> {
        let file = data_dir.join("service").join("session-link.json");
        if fs::metadata(&file)
            .and_then(|m| m.modified())
            .map_or(true, |at| at < since)
        {
            return None;
        }
        let link = read_json(&file)?;
        let (port, token) = (link["port"].as_u64()?, link["token"].as_str()?.to_string());
        Some(vec![
            ("LINXIQ_HOME".to_owned(), data_dir.display().to_string()),
            ("LINXIQ_INSTALL_DIR".to_owned(), p.install_dir.display().to_string()),
            ("LINXIQ_MODE".to_owned(), "service-screen".to_owned()),
            ("LINXIQ_SESSION_PORT".to_owned(), port.to_string()),
            ("LINXIQ_SESSION_TOKEN".to_owned(), token),
            ("LINXIQ_SESSION_ID".to_owned(), session.to_string()),
            ("LINXIQ_HOST_ROLE".to_owned(), "screen".to_owned()),
        ])
    }

    /// The secure-desktop screen host: runs as SYSTEM projected into the active display session so
    /// remote viewing/input works across the sign-in screen, lock screen, and UAC prompts.
    fn start_screen_host(
        p: &ServicePaths,
        data_dir: &Path,
        session: u32,
        since: SystemTime,
    ) -> Option<ManagedProcess> {
        let extra = screen_host_environment(p, data_dir, session, since)?;
        let job = kill_on_close_job();
        let command = format!("{} {} session-host", quote(&p.node), quote(&p.program));
        let log_dir = data_dir.join("logs");
        let _ = fs::create_dir_all(&log_dir);
        let log_file = log_dir.join("screen-host.log");
        let Some((process, pid)) = start_in_session(
            p,
            data_dir,
            session,
            As::System,
            &command,
            &extra,
            job,
            Some(&log_file),
            false,
        ) else {
            unsafe { CloseHandle(job) };
            return None;
        };
        log(data_dir, &format!("secure-desktop screen host started in session {session} (pid {pid})"));
        Some(ManagedProcess {
            session,
            user: "SYSTEM".to_owned(),
            data_dir: data_dir.to_path_buf(),
            process,
            job,
            started: Instant::now(),
            since: SystemTime::now(),
        })
    }

    // ---------- the installer the runtime asks for ----------

    fn run_install_request(data_dir: &Path) {
        let request = data_dir.join("service").join("install-request.json");
        let Some(value) = read_json(&request) else {
            return;
        };
        let _ = fs::remove_file(&request);
        let Some(file) = value["file"].as_str().map(PathBuf::from) else {
            return;
        };
        let updates = data_dir.join("updates");
        let name = file
            .file_name()
            .map(|n| n.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        let inside = file
            .parent()
            .map(|dir| dir.to_string_lossy().to_lowercase() == updates.to_string_lossy().to_lowercase())
            .unwrap_or(false);
        if !inside || !name.starts_with("linxiq-setup") || !name.ends_with(".exe") || !file.is_file() {
            log(data_dir, &format!("refused install request for {}", file.display()));
            return;
        }
        log(data_dir, &format!("running {} /S", file.display()));
        if let Err(error) = Command::new(&file)
            .arg("/S")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
        {
            log(data_dir, &format!("the installer did not start: {error}"));
        }
    }

    fn clean_quit_requested(p: &ServicePaths, user_daemon: Option<&ManagedProcess>) -> bool {
        if paths::has_clean_quit_flag(&p.data_dir) {
            return true;
        }
        if let Some(daemon) = user_daemon {
            if daemon.data_dir != p.data_dir && paths::has_clean_quit_flag(&daemon.data_dir) {
                return true;
            }
        }
        false
    }

    // ---------- the loop ----------

    fn run() {
        let p = paths::discover();
        for dir in [
            p.data_dir.clone(),
            p.data_dir.join("logs"),
            p.data_dir.join("service"),
        ] {
            let _ = fs::create_dir_all(dir);
        }
        log(
            &p.data_dir,
            &format!(
                "service started ({}), install {}, data {}, owner {}",
                env!("CARGO_PKG_VERSION"),
                p.install_dir.display(),
                p.data_dir.display(),
                recorded_owner(&p.data_dir).as_deref().unwrap_or("none")
            ),
        );

        let mut user_daemon: Option<ManagedProcess> = None;
        let mut daemon_retry = Duration::from_secs(2);
        let mut daemon_next = Instant::now();
        let mut screen: Option<ManagedProcess> = None;
        let mut screen_retry = Duration::from_secs(3);
        let mut screen_next = Instant::now();
        let mut disconnected: HashMap<u32, Instant> = HashMap::new();
        let mut reattached: HashMap<u32, Instant> = HashMap::new();
        let mut first = true;
        let mut serving: Option<(u32, String)> = None;
        let mut awake: Option<bool> = None;

        while !STOP.load(Ordering::SeqCst) {
            if clean_quit_requested(&p, user_daemon.as_ref()) {
                log(&p.data_dir, "clean-quit.flag detected; initiating graceful service stop");
                report(SERVICE_STOP_PENDING);
                break;
            }

            let active_data_dir = user_daemon
                .as_ref()
                .map(|d| d.data_dir.clone())
                .unwrap_or_else(|| p.data_dir.clone());

            run_install_request(&active_data_dir);

            // Around the clock: keep the computer awake while running unless disabled in settings.json.
            let keep_awake = setting_on(&active_data_dir, "keepAwake");
            if awake != Some(keep_awake) {
                unsafe {
                    SetThreadExecutionState(if keep_awake {
                        ES_CONTINUOUS | ES_SYSTEM_REQUIRED
                    } else {
                        ES_CONTINUOUS
                    })
                };
                awake = Some(keep_awake);
            }

            let list = sessions();
            let console = unsafe { WTSGetActiveConsoleSessionId() };
            let now = Instant::now();
            for s in &list {
                if s.state == WTSDisconnected && !s.user.is_empty() {
                    disconnected.entry(s.id).or_insert(if first {
                        now.checked_sub(REATTACH_AFTER).unwrap_or(now)
                    } else {
                        now
                    });
                } else {
                    disconnected.remove(&s.id);
                }
            }
            disconnected.retain(|id, _| list.iter().any(|s| s.id == *id));

            // Remote Desktop left the owner's session disconnected and the screen shows sign-in: bring it back.
            let console_user = list
                .iter()
                .find(|s| s.id == console)
                .map(|s| s.user.clone())
                .unwrap_or_default();
            if console_user.is_empty() && setting_on(&active_data_dir, "keepOnConsole") {
                let owner_name = owner(&active_data_dir);
                let waiting: Vec<&Session> = list
                    .iter()
                    .filter(|s| {
                        disconnected
                            .get(&s.id)
                            .is_some_and(|since| now.duration_since(*since) >= REATTACH_AFTER)
                    })
                    .filter(|s| {
                        owner_name
                            .as_ref()
                            .map_or(true, |o| o.eq_ignore_ascii_case(&s.user))
                    })
                    .collect();
                if let [session] = waiting.as_slice() {
                    if reattached
                        .get(&session.id)
                        .map_or(true, |at| now.duration_since(*at) > Duration::from_secs(30))
                    {
                        reattached.insert(session.id, now);
                        let status = Command::new("tscon.exe")
                            .arg(session.id.to_string())
                            .arg("/dest:console")
                            .creation_flags(CREATE_NO_WINDOW)
                            .status();
                        log(
                            &active_data_dir,
                            &format!("put session {} ({}) back on the screen: {status:?}", session.id, session.user),
                        );
                        if status.as_ref().is_ok_and(|s| s.success())
                            && setting_set(&active_data_dir, "lockAfterRemote")
                        {
                            std::thread::sleep(Duration::from_secs(1));
                            let rundll = std::env::var("SystemRoot")
                                .map(PathBuf::from)
                                .unwrap_or_else(|_| PathBuf::from(r"C:\Windows"))
                                .join("System32")
                                .join("rundll32.exe");
                            if let Some((process, _)) = start_in_session(
                                &p,
                                &active_data_dir,
                                session.id,
                                As::Person,
                                &format!("{} user32.dll,LockWorkStation", quote(&rundll)),
                                &[],
                                null_mut(),
                                None,
                                false,
                            ) {
                                unsafe { CloseHandle(process) };
                                log(&active_data_dir, &format!("locked session {} after Remote Desktop", session.id));
                            }
                        }
                    }
                }
            }

            // Detect the active interactive user session (Session 1+) and keep real-user linxiqd + tray running there.
            let seats: Vec<crate::seats::Seat> = list
                .iter()
                .map(|s| crate::seats::Seat {
                    id: s.id,
                    state: s.state,
                    user: &s.user,
                })
                .collect();
            if let Some(person) = list
                .iter()
                .find(|s| s.id == console && s.state == crate::seats::ACTIVE && !s.user.is_empty())
            {
                heal_owner(&active_data_dir, &person.user);
            }
            let owner_name = owner(&active_data_dir);
            let in_use = crate::seats::in_use(&seats, console, owner_name.as_deref());
            let target = list.iter().find(|s| Some(s.id) == in_use && s.id != 0);

            let stale = match (&user_daemon, target) {
                (Some(d), Some(t)) => {
                    d.session != t.id || !d.user.eq_ignore_ascii_case(&t.user) || !d.alive()
                }
                (Some(_), None) => true,
                _ => false,
            };
            if stale {
                if let Some(old) = user_daemon.take() {
                    let quick = old.started.elapsed() < Duration::from_secs(60);
                    log(
                        &p.data_dir,
                        &format!("user linxiqd for session {} ({}) ended", old.session, old.user),
                    );
                    let old_data_dir = old.data_dir.clone();
                    old.end();
                    // Re-check clean-quit.flag immediately before scheduling any restart.
                    if paths::has_clean_quit_flag(&p.data_dir)
                        || paths::has_clean_quit_flag(&old_data_dir)
                    {
                        log(&p.data_dir, "clean-quit.flag present after daemon exit; stopping service cleanly");
                        report(SERVICE_STOP_PENDING);
                        break;
                    }
                    daemon_retry = if quick {
                        (daemon_retry * 2).min(Duration::from_secs(60))
                    } else {
                        Duration::from_secs(2)
                    };
                    daemon_next = now + daemon_retry;
                }
            }
            if user_daemon.is_none() && now >= daemon_next {
                if let Some(t) = target {
                    user_daemon = start_user_daemon(&p, t);
                    if user_daemon.is_none() {
                        daemon_next = now + daemon_retry;
                    }
                }
            }

            // Record which session is served so tray in another session defers cleanly.
            let now_serving = user_daemon
                .as_ref()
                .map(|d| (d.session, d.user.clone()));
            if now_serving != serving {
                let text = match &now_serving {
                    Some((id, user)) => format!(
                        "{{\"session\":{id},\"user\":{}}}",
                        serde_json::to_string(user).unwrap_or_default()
                    ),
                    None => "{\"session\":null}".to_owned(),
                };
                let target_dir = user_daemon
                    .as_ref()
                    .map(|d| d.data_dir.as_path())
                    .unwrap_or(p.data_dir.as_path());
                let _ = fs::write(target_dir.join("serving.json"), &text);
                if target_dir != p.data_dir.as_path() {
                    let _ = fs::write(p.data_dir.join("serving.json"), &text);
                }
                let seen: Vec<String> = list
                    .iter()
                    .map(|s| {
                        format!(
                            "{}:{}{}",
                            s.id,
                            s.state,
                            if s.user.is_empty() {
                                String::new()
                            } else {
                                format!(":{}", s.user)
                            }
                        )
                    })
                    .collect();
                log(
                    &p.data_dir,
                    &format!(
                        "serving {} (screen {console}; sessions {})",
                        now_serving
                            .as_ref()
                            .map_or("nobody".to_owned(), |(id, _)| format!("session {id}")),
                        seen.join(" ")
                    ),
                );
                serving = now_serving;
            }

            // Secure-desktop screen host follows the active display session (sign-in, lock screen, UAC prompts).
            let on_screen = crate::seats::streamed(&seats, console, owner_name.as_deref());
            if screen
                .as_ref()
                .is_some_and(|h| Some(h.session) != on_screen || !h.alive())
            {
                if let Some(old) = screen.take() {
                    let quick = old.started.elapsed() < Duration::from_secs(30);
                    let moved = Some(old.session) != on_screen;
                    log(&p.data_dir, &format!("screen host for session {} ended", old.session));
                    old.end();
                    screen_retry = if moved {
                        Duration::ZERO
                    } else if quick {
                        (screen_retry * 2)
                            .min(Duration::from_secs(60))
                            .max(Duration::from_secs(3))
                    } else {
                        Duration::from_secs(3)
                    };
                    screen_next = now + screen_retry;
                }
            }
            if screen.is_none() && now >= screen_next {
                if let (Some(id), Some(daemon)) = (on_screen, user_daemon.as_ref()) {
                    screen = start_screen_host(&p, &daemon.data_dir, id, daemon.since);
                    if screen.is_none() {
                        screen_next = now + screen_retry;
                    }
                }
            }

            first = false;
            std::thread::sleep(TICK);
        }

        log(&p.data_dir, "service stopping cleanly (exit code 0)");
        let user_data_dir = user_daemon.as_ref().map(|d| d.data_dir.clone());
        if let Some(s) = screen.take() {
            s.end();
        }
        if let Some(d) = user_daemon.take() {
            // Allow brief graceful shutdown if user daemon is already exiting, then terminate job cleanly.
            let _ = d.wait_graceful(2_000);
            d.end();
        }
        let _ = fs::write(p.data_dir.join("serving.json"), "{\"session\":null}");
        paths::clear_clean_quit_flag(&p.data_dir);
        if let Some(dir) = user_data_dir {
            if dir != p.data_dir {
                let _ = fs::write(dir.join("serving.json"), "{\"session\":null}");
                paths::clear_clean_quit_flag(&dir);
            }
        }
        unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
    }
}
