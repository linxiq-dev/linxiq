//! linxiq's Windows service (owner, 2026-11-21: like UU 远程, a system service that starts at boot and keeps watch
//! around the clock). It runs as LocalSystem and:
//!
//! - keeps the runtime (`node linxiq.mjs daemon`, LINXIQ_MODE=service) running in session 0, its home in
//!   %ProgramData%\linxiq, so this computer is online from boot, before anyone signs in;
//! - starts the session host (`linxiq.mjs session-host`) in the session on the screen, as the person signed in
//!   there, and the tray beside it; it starts the session host again when it ends or another session comes to the
//!   screen (the runtime reaches the person's desktop through it, products/linxiq-computer/session-link.js);
//! - puts the owner's session back on the screen when Remote Desktop left it disconnected (settings `keepOnConsole`,
//!   on unless false), so their desktop can still be seen and operated;
//! - keeps the computer from sleeping while it runs (settings `keepAwake`, on unless false);
//! - runs the installer the runtime asks for (home\service\install-request.json), outside the job it stops;
//! - starts the programs the runtime opens for the person to keep (home\service\launch\*.json: a browser window), in
//!   their session as them and outside the session host's job, so they stay open when linxiq restarts.
//!
//! The Service Control Manager starts it with no arguments; `--console` runs the same loop in a console for testing.

#[cfg(windows)]
mod device_key;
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
    use serde_json::Value;
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::fs;
    use std::io::Write;
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::{Child, Command, Stdio};
    use std::ptr::{null, null_mut};
    use std::sync::atomic::{AtomicBool, AtomicPtr, Ordering};
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
    use windows_sys::core::PWSTR;
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, SetHandleInformation, ERROR_CALL_NOT_IMPLEMENTED, HANDLE, HANDLE_FLAG_INHERIT, NO_ERROR, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock};
    use windows_sys::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE};
    use windows_sys::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED};
    use windows_sys::Win32::System::RemoteDesktop::{WTSDisconnected, WTSDomainName, WTSEnumerateSessionsW, WTSFreeMemory, WTSGetActiveConsoleSessionId, WTSQuerySessionInformationW, WTSQueryUserToken, WTSUserName, WTS_CURRENT_SERVER_HANDLE, WTS_INFO_CLASS, WTS_SESSION_INFOW};
    use windows_sys::Win32::System::Services::{
        RegisterServiceCtrlHandlerExW, SetServiceStatus, StartServiceCtrlDispatcherW, SERVICE_ACCEPT_SHUTDOWN, SERVICE_ACCEPT_STOP, SERVICE_CONTROL_INTERROGATE, SERVICE_CONTROL_SHUTDOWN,
        SERVICE_CONTROL_STOP, SERVICE_RUNNING, SERVICE_STATUS, SERVICE_STATUS_CURRENT_STATE, SERVICE_STOPPED, SERVICE_STOP_PENDING, SERVICE_TABLE_ENTRYW, SERVICE_WIN32_OWN_PROCESS,
    };
    use windows_sys::Win32::Security::{DuplicateTokenEx, SecurityIdentification, SetTokenInformation, TokenPrimary, TokenSessionId, TOKEN_ALL_ACCESS};
    use windows_sys::Win32::System::Threading::{CreateProcessAsUserW, GetCurrentProcess, OpenProcessToken, ResumeThread, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, PROCESS_INFORMATION, STARTF_USESHOWWINDOW, STARTF_USESTDHANDLES, STARTUPINFOW};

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
                let send = if module.is_null() { None } else { windows_sys::Win32::System::LibraryLoader::GetProcAddress(module, c"SendSAS".as_ptr().cast()) };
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
            let p = paths();
            let by = format!("{}\\{}", std::env::var("USERDOMAIN").unwrap_or_default(), std::env::var("USERNAME").unwrap_or_default());
            let record = serde_json::json!({ "allowed": true, "at": timestamp(), "by": by });
            let file = p.home.join("service").join("secure-desktop-agents.json");
            match fs::write(&file, record.to_string()) {
                Ok(()) => log(&p, &format!("Agents allowed on the secure desktop by {by}")),
                Err(error) => {
                    eprintln!("{}: {error}", file.display());
                    std::process::exit(1);
                }
            }
            return;
        }
        let mut name = wide(NAME);
        let table = [
            SERVICE_TABLE_ENTRYW { lpServiceName: name.as_mut_ptr(), lpServiceProc: Some(service_main) },
            SERVICE_TABLE_ENTRYW { lpServiceName: null_mut(), lpServiceProc: None },
        ];
        unsafe { StartServiceCtrlDispatcherW(table.as_ptr()) };
    }

    unsafe extern "system" fn service_main(_count: u32, _args: *mut PWSTR) {
        let name = wide(NAME);
        STATUS.store(RegisterServiceCtrlHandlerExW(name.as_ptr(), Some(handler), null()), Ordering::SeqCst);
        report(SERVICE_RUNNING);
        run();
        report(SERVICE_STOPPED);
    }

    unsafe extern "system" fn handler(control: u32, _event: u32, _data: *mut c_void, _context: *mut c_void) -> u32 {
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
            dwControlsAccepted: if state == SERVICE_RUNNING { SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN } else { 0 },
            dwWin32ExitCode: 0,
            dwServiceSpecificExitCode: 0,
            dwCheckPoint: 0,
            dwWaitHint: if state == SERVICE_STOP_PENDING { 15_000 } else { 0 },
        };
        let handle = STATUS.load(Ordering::SeqCst);
        if !handle.is_null() {
            unsafe { SetServiceStatus(handle, &status) };
        }
    }

    struct Paths {
        install: PathBuf,
        home: PathBuf,
        node: PathBuf,
        program: PathBuf,
        tray: PathBuf,
    }

    fn paths() -> Paths {
        let exe = std::env::current_exe().unwrap_or_default();
        let install = exe.parent().map(Path::to_path_buf).unwrap_or_default();
        let data = std::env::var_os("ProgramData").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"));
        Paths { node: install.join("node").join("node.exe"), program: install.join("linxiq.mjs"), tray: install.join("linxiq-tray.exe"), home: data.join("linxiq"), install }
    }

    /// UTC, from the epoch (no time zone database needed).
    fn timestamp() -> String {
        let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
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
        format!("{year:04}-{month:02}-{day:02} {:02}:{:02}:{:02}Z", rest / 3600, rest / 60 % 60, rest % 60)
    }

    fn log(p: &Paths, line: &str) {
        let dir = p.home.join("logs");
        let _ = fs::create_dir_all(&dir);
        let file = dir.join("service.log");
        if fs::metadata(&file).map(|m| m.len() > 2 * 1024 * 1024).unwrap_or(false) {
            let _ = fs::rename(&file, dir.join("service.log.1"));
        }
        if let Ok(mut out) = fs::OpenOptions::new().create(true).append(true).open(&file) {
            let _ = writeln!(out, "{} {line}", timestamp());
        }
    }

    fn read_json(file: &Path) -> Option<Value> {
        serde_json::from_str(&fs::read_to_string(file).ok()?).ok()
    }

    /// A switch in the runtime's settings.json, on unless it says false.
    /// A switch of the owner's that is off unless they turned it on.
    fn setting_set(p: &Paths, name: &str) -> bool {
        read_json(&p.home.join("settings.json")).and_then(|s| s.get(name).and_then(Value::as_bool)).unwrap_or(false)
    }

    fn setting_on(p: &Paths, name: &str) -> bool {
        read_json(&p.home.join("settings.json")).and_then(|s| s.get(name).and_then(Value::as_bool)).unwrap_or(true)
    }

    fn kill_on_close_job() -> HANDLE {
        unsafe {
            let job = CreateJobObjectW(null(), null());
            if job.is_null() {
                return job;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(job, JobObjectExtendedLimitInformation, &info as *const _ as *const c_void, std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32);
            job
        }
    }

    // ---------- the runtime, in session 0 ----------

    struct Runtime {
        child: Option<Child>,
        job: HANDLE,
        started: Instant,
        /// When this runtime started, by the clock files are stamped with: its session link file is newer.
        since: SystemTime,
        retry: Duration,
        next: Instant,
    }

    fn keep_runtime(p: &Paths, rt: &mut Runtime) {
        if let Some(child) = rt.child.as_mut() {
            match child.try_wait() {
                Ok(None) => return,
                Ok(Some(status)) => {
                    log(p, &format!("runtime ended ({status})"));
                    rt.child = None;
                    rt.retry = if rt.started.elapsed() > Duration::from_secs(60) { Duration::from_secs(2) } else { (rt.retry * 2).min(Duration::from_secs(60)) };
                    rt.next = Instant::now() + rt.retry;
                }
                Err(_) => return,
            }
        }
        if Instant::now() < rt.next {
            return;
        }
        // The daemon writes the runtime's log (home\logs\runtime.log) and starts it again after a crash.
        let mut command = Command::new(&p.node);
        command.arg(&p.program).arg("daemon").env("LINXIQ_HOME", &p.home).env("LINXIQ_MODE", "service").current_dir(&p.install)
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).creation_flags(CREATE_NO_WINDOW);
        match command.spawn() {
            Ok(child) => {
                // Stopping the service closes the job, which ends the runtime and what it started here.
                if !rt.job.is_null() {
                    unsafe { AssignProcessToJobObject(rt.job, child.as_raw_handle() as HANDLE) };
                }
                log(p, &format!("runtime started (pid {})", child.id()));
                rt.child = Some(child);
                rt.started = Instant::now();
                rt.since = SystemTime::now();
            }
            Err(error) => {
                log(p, &format!("starting the runtime failed: {error}"));
                rt.next = Instant::now() + rt.retry;
            }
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
        if WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, id, class, &mut buffer, &mut bytes) == 0 || buffer.is_null() {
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
            if WTSEnumerateSessionsW(WTS_CURRENT_SERVER_HANDLE, 0, 1, &mut info, &mut count) == 0 || info.is_null() {
                return Vec::new();
            }
            let list = std::slice::from_raw_parts(info, count as usize);
            let found = list
                .iter()
                .map(|s| {
                    let user = query(s.SessionId, WTSUserName);
                    let domain = if user.is_empty() { String::new() } else { query(s.SessionId, WTSDomainName) };
                    Session { id: s.SessionId, state: s.State, user: if domain.is_empty() { user } else { format!("{domain}\\{user}") } }
                })
                .collect();
            WTSFreeMemory(info as *mut c_void);
            found
        }
    }

    /// The account this install belongs to (home\service\owner.json, written by the installer), when it names a person:
    /// an update run as SYSTEM over an install without one recorded the computer's own account (PC$).
    fn owner(p: &Paths) -> Option<String> {
        recorded_owner(p).filter(|u| crate::seats::is_person(u))
    }
    fn recorded_owner(p: &Paths) -> Option<String> {
        read_json(&p.home.join("service").join("owner.json")).and_then(|v| v["user"].as_str().map(str::to_string))
    }
    /// No owner, or not a person: the person signed in on the screen is (the installer would have recorded them).
    fn heal_owner(p: &Paths, person: &str) {
        if owner(p).is_some() || !crate::seats::is_person(person) { return }
        let was = recorded_owner(p);
        if fs::write(p.home.join("service").join("owner.json"), serde_json::json!({ "user": person }).to_string()).is_ok() {
            log(p, &format!("owner is now {person} (was {})", was.as_deref().unwrap_or("none")));
        }
    }

    // ---------- the session host, in the person's session ----------

    struct Host {
        session: u32,
        user: String,
        process: HANDLE,
        job: HANDLE,
        started: Instant,
    }

    impl Host {
        fn alive(&self) -> bool {
            unsafe { WaitForSingleObject(self.process, 0) != WAIT_OBJECT_0 }
        }
        /// Closing its job ends it and the programs it started.
        fn end(self) {
            unsafe {
                CloseHandle(self.job);
                CloseHandle(self.process);
            }
        }
    }

    unsafe fn environment(token: HANDLE, extra: &[(String, String)]) -> Vec<u16> {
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
        /// The person signed in there.
        Person,
        /// SYSTEM, as this service, but in that session: it sees the sign-in screen and UAC prompts (the secure
        /// desktop), which nobody signed in can.
        System,
    }

    /// This service's own token, as a primary token for [session].
    unsafe fn system_token(session: u32) -> HANDLE {
        let mut own: HANDLE = null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_ALL_ACCESS, &mut own) == 0 {
            return null_mut();
        }
        let mut token: HANDLE = null_mut();
        let duplicated = DuplicateTokenEx(own, TOKEN_ALL_ACCESS, null(), SecurityIdentification, TokenPrimary, &mut token);
        CloseHandle(own);
        if duplicated == 0 {
            return null_mut();
        }
        let id = session;
        if SetTokenInformation(token, TokenSessionId, &id as *const u32 as *const c_void, std::mem::size_of::<u32>() as u32) == 0 {
            CloseHandle(token);
            return null_mut();
        }
        token
    }

    /// Start [command] in [session] as [who]. With [job], it runs inside it; with [output], its stdout and stderr go to
    /// that file (opened here: the person cannot write the home). Hidden unless [show] (a window for the person).
    fn start_in_session(p: &Paths, session: u32, who: As, command: &str, extra: &[(String, String)], job: HANDLE, output: Option<&Path>, show: bool) -> Option<(HANDLE, u32)> {
        unsafe {
            let token = match who {
                As::Person => {
                    let mut token: HANDLE = null_mut();
                    if WTSQueryUserToken(session, &mut token) == 0 { null_mut() } else { token }
                }
                As::System => system_token(session),
            };
            if token.is_null() {
                log(p, &format!("no token for session {session} ({})", GetLastError()));
                return None;
            }
            let env = environment(token, extra);
            let mut line = wide(command);
            let mut desktop = wide("winsta0\\default");
            let directory = wide(&p.install.display().to_string());
            let file = output.and_then(|path| fs::OpenOptions::new().create(true).append(true).open(path).ok());
            let handle = file.as_ref().map(|f| f.as_raw_handle() as HANDLE).unwrap_or(null_mut());
            if !handle.is_null() {
                SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
            }
            let mut startup: STARTUPINFOW = std::mem::zeroed();
            startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
            startup.lpDesktop = desktop.as_mut_ptr();
            startup.dwFlags = (if show { 0 } else { STARTF_USESHOWWINDOW }) | (if handle.is_null() { 0 } else { STARTF_USESTDHANDLES });
            startup.wShowWindow = 0;
            startup.hStdOutput = handle;
            startup.hStdError = handle;
            let mut info: PROCESS_INFORMATION = std::mem::zeroed();
            let flags = CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW | if job.is_null() { 0 } else { CREATE_SUSPENDED };
            let ok = CreateProcessAsUserW(token, null(), line.as_mut_ptr(), null(), null(), i32::from(!handle.is_null()), flags, env.as_ptr() as *const c_void, directory.as_ptr(), &startup, &mut info);
            let error = GetLastError();
            CloseHandle(token);
            drop(file);
            if ok == 0 {
                log(p, &format!("starting `{command}` in session {session} failed ({error})"));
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

    fn quote(path: &Path) -> String {
        format!("\"{}\"", path.display())
    }

    /// What a host needs to reach the runtime: its session link, written by the runtime that is running now (after an
    /// update the one before left its file there a moment).
    fn host_environment(p: &Paths, session: u32, role: &str, since: SystemTime) -> Option<Vec<(String, String)>> {
        let file = p.home.join("service").join("session-link.json");
        if fs::metadata(&file).and_then(|m| m.modified()).map_or(true, |at| at < since) {
            return None;
        }
        let link = read_json(&file)?;
        let (port, token) = (link["port"].as_u64()?, link["token"].as_str()?.to_string());
        Some(vec![
            ("LINXIQ_HOME".to_string(), p.home.display().to_string()),
            ("LINXIQ_MODE".to_string(), "service".to_string()),
            ("LINXIQ_SESSION_PORT".to_string(), port.to_string()),
            ("LINXIQ_SESSION_TOKEN".to_string(), token),
            ("LINXIQ_SESSION_ID".to_string(), session.to_string()),
            ("LINXIQ_HOST_ROLE".to_string(), role.to_string()),
        ])
    }

    fn start_host(p: &Paths, session: &Session, since: SystemTime) -> Option<Host> {
        let extra = host_environment(p, session.id, "person", since)?;
        let job = kill_on_close_job();
        let command = format!("{} {} session-host", quote(&p.node), quote(&p.program));
        let log_file = p.home.join("logs").join("session-host.log");
        let Some((process, pid)) = start_in_session(p, session.id, As::Person, &command, &extra, job, Some(&log_file), false) else {
            unsafe { CloseHandle(job) };
            return None;
        };
        log(p, &format!("session host started in session {} for {} (pid {pid})", session.id, session.user));
        // The tray beside it, outside its job (it outlives a restart of the host; a second copy exits by itself).
        let tray = [("LINXIQ_HOME".to_string(), p.home.display().to_string()), ("LINXIQ_MODE".to_string(), "service".to_string())];
        if let Some((tray_process, _)) = start_in_session(p, session.id, As::Person, &quote(&p.tray), &tray, null_mut(), None, false) {
            unsafe { CloseHandle(tray_process) };
        }
        Some(Host { session: session.id, user: session.user.clone(), process, job, started: Instant::now() })
    }

    /// The screen host: the session host again, as SYSTEM in the session on the screen, whether or not anybody is signed
    /// in there. It runs the screen streamer, which follows the screen onto the sign-in screen, the lock screen and UAC
    /// prompts, and puts a remote person's keyboard and mouse there (owner, 2026-11-21: like UU 远程).
    fn start_screen_host(p: &Paths, session: u32, since: SystemTime) -> Option<Host> {
        let extra = host_environment(p, session, "screen", since)?;
        let job = kill_on_close_job();
        let command = format!("{} {} session-host", quote(&p.node), quote(&p.program));
        let log_file = p.home.join("logs").join("screen-host.log");
        let Some((process, pid)) = start_in_session(p, session, As::System, &command, &extra, job, Some(&log_file), false) else {
            unsafe { CloseHandle(job) };
            return None;
        };
        log(p, &format!("screen host started in session {session} (pid {pid})"));
        Some(Host { session, user: "SYSTEM".to_string(), process, job, started: Instant::now() })
    }

    // ---------- the installer the runtime asks for ----------

    fn run_install_request(p: &Paths) {
        let request = p.home.join("service").join("install-request.json");
        let Some(value) = read_json(&request) else { return };
        let _ = fs::remove_file(&request);
        let Some(file) = value["file"].as_str().map(PathBuf::from) else { return };
        let updates = p.home.join("updates");
        let name = file.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
        let inside = file.parent().map(|dir| dir.to_string_lossy().to_lowercase() == updates.to_string_lossy().to_lowercase()).unwrap_or(false);
        if !inside || !name.starts_with("linxiq-setup") || !name.ends_with(".exe") || !file.is_file() {
            log(p, &format!("refused install request for {}", file.display()));
            return;
        }
        log(p, &format!("running {} /S", file.display()));
        // Not in the runtime's job: the installer stops this service, then starts it again.
        if let Err(error) = Command::new(&file).arg("/S").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).creation_flags(CREATE_NO_WINDOW).spawn() {
            log(p, &format!("the installer did not start: {error}"));
        }
    }

    // ---------- programs the runtime opens for the person ----------

    /// One argument on a Windows command line, as CommandLineToArgvW reads it back.
    fn arg(text: &str) -> String {
        if !text.is_empty() && !text.contains(|c: char| c == ' ' || c == '\t' || c == '"') {
            return text.to_string();
        }
        let mut out = String::from("\"");
        let mut slashes = 0;
        for c in text.chars() {
            match c {
                '\\' => slashes += 1,
                '"' => { out.push_str(&"\\".repeat(slashes * 2 + 1)); out.push('"'); slashes = 0; }
                _ => { out.push_str(&"\\".repeat(slashes)); out.push(c); slashes = 0; }
            }
        }
        out.push_str(&"\\".repeat(slashes * 2));
        out.push('"');
        out
    }

    /// The programs the runtime asks to open for the person ({ file, args, at } in home\service\launch\*.json): a
    /// browser window it opens for them (installing the extension). Started in the session of the person's host, as
    /// them, outside every job of this service: a program the host starts lives in the host's job and closes with it,
    /// at every restart or update of linxiq (example-pc, 2026-11-28). Only SYSTEM and the administrators can write
    /// home\service (installer), and only an existing .exe given by its full path is started; a request older than a
    /// minute is dropped.
    fn run_launch_requests(p: &Paths, session: Option<u32>) {
        let dir = p.home.join("service").join("launch");
        let Ok(entries) = fs::read_dir(&dir) else { return };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let value = read_json(&path);
            let _ = fs::remove_file(&path);
            let Some(value) = value else { continue };
            let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
            if value["at"].as_u64().map_or(true, |at| now.saturating_sub(at) > 60_000) {
                continue;
            }
            let Some(file) = value["file"].as_str().map(PathBuf::from) else { continue };
            let exe = file.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("exe"));
            if !file.is_absolute() || !exe || !file.is_file() {
                log(p, &format!("refused launch request for {}", file.display()));
                continue;
            }
            let Some(session) = session else {
                log(p, &format!("launch request for {} dropped: nobody is signed in on the screen", file.display()));
                continue;
            };
            let args: Vec<String> = value["args"].as_array().map(|list| list.iter().filter_map(|a| a.as_str().map(arg)).collect()).unwrap_or_default();
            let command = std::iter::once(quote(&file)).chain(args).collect::<Vec<_>>().join(" ");
            match start_in_session(p, session, As::Person, &command, &[], null_mut(), None, true) {
                Some((process, pid)) => {
                    unsafe { CloseHandle(process) };
                    log(p, &format!("opened {} in session {session} (pid {pid})", file.display()));
                }
                None => log(p, &format!("could not open {} in session {session}", file.display())),
            }
        }
    }

    // ---------- the loop ----------

    fn run() {
        let p = paths();
        for dir in [p.home.clone(), p.home.join("logs"), p.home.join("service")] {
            let _ = fs::create_dir_all(dir);
        }
        log(&p, &format!("service started ({}), owner {}", env!("CARGO_PKG_VERSION"), recorded_owner(&p).as_deref().unwrap_or("none")));
        let mut rt = Runtime { child: None, job: kill_on_close_job(), started: Instant::now(), since: SystemTime::now(), retry: Duration::from_secs(2), next: Instant::now() };
        let mut host: Option<Host> = None;
        let mut host_retry = Duration::from_secs(3);
        let mut host_next = Instant::now();
        let mut screen: Option<Host> = None;
        let mut screen_retry = Duration::from_secs(3);
        let mut screen_next = Instant::now();
        let mut disconnected: HashMap<u32, Instant> = HashMap::new();
        let mut reattached: HashMap<u32, Instant> = HashMap::new();
        // A session already disconnected when the service starts waited long enough: put it back at once (a restart of
        // the service, an update, must not leave the screen at the sign-in for the reattach delay or longer).
        let mut first = true;
        let mut serving: Option<(u32, String)> = None;
        let mut awake: Option<bool> = None;
        while !STOP.load(Ordering::SeqCst) {
            keep_runtime(&p, &mut rt);
            run_install_request(&p);

            // Around the clock: the computer does not go to sleep while this runs (the screen may still turn off).
            let keep_awake = setting_on(&p, "keepAwake");
            if awake != Some(keep_awake) {
                unsafe { SetThreadExecutionState(if keep_awake { ES_CONTINUOUS | ES_SYSTEM_REQUIRED } else { ES_CONTINUOUS }) };
                awake = Some(keep_awake);
            }

            let list = sessions();
            let console = unsafe { WTSGetActiveConsoleSessionId() };
            let now = Instant::now();
            for s in &list {
                if s.state == WTSDisconnected && !s.user.is_empty() {
                    disconnected.entry(s.id).or_insert(if first { now.checked_sub(REATTACH_AFTER).unwrap_or(now) } else { now });
                } else {
                    disconnected.remove(&s.id);
                }
            }
            disconnected.retain(|id, _| list.iter().any(|s| s.id == *id));

            // Remote Desktop left the owner's session disconnected and the screen shows the sign-in: bring it back.
            let console_user = list.iter().find(|s| s.id == console).map(|s| s.user.clone()).unwrap_or_default();
            if console_user.is_empty() && setting_on(&p, "keepOnConsole") {
                let owner = owner(&p);
                let waiting: Vec<&Session> = list
                    .iter()
                    .filter(|s| disconnected.get(&s.id).is_some_and(|since| now.duration_since(*since) >= REATTACH_AFTER))
                    .filter(|s| owner.as_ref().map_or(true, |o| o.eq_ignore_ascii_case(&s.user)))
                    .collect();
                if let [session] = waiting.as_slice() {
                    if reattached.get(&session.id).map_or(true, |at| now.duration_since(*at) > Duration::from_secs(30)) {
                        reattached.insert(session.id, now);
                        let status = Command::new("tscon.exe").arg(session.id.to_string()).arg("/dest:console").creation_flags(CREATE_NO_WINDOW).status();
                        log(&p, &format!("put session {} ({}) back on the screen: {status:?}", session.id, session.user));
                        // Remote Desktop has ended: the owner may want the screen locked rather than their desktop shown.
                        if status.as_ref().is_ok_and(|s| s.success()) && setting_set(&p, "lockAfterRemote") {
                            std::thread::sleep(Duration::from_secs(1));
                            let rundll = std::env::var("SystemRoot").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from(r"C:\Windows")).join("System32").join("rundll32.exe");
                            if let Some((process, _)) = start_in_session(&p, session.id, As::Person, &format!("{} user32.dll,LockWorkStation", quote(&rundll)), &[], null_mut(), None, false) {
                                unsafe { CloseHandle(process) };
                                log(&p, &format!("locked session {} after Remote Desktop", session.id));
                            }
                        }
                    }
                }
            }

            // The session host follows the session the person uses: the one on the screen, or their Remote Desktop
            // session while Remote Desktop has it (seats.rs).
            let seats: Vec<crate::seats::Seat> = list.iter().map(|s| crate::seats::Seat { id: s.id, state: s.state, user: &s.user }).collect();
            if let Some(person) = list.iter().find(|s| s.id == console && s.state == crate::seats::ACTIVE && !s.user.is_empty()) {
                heal_owner(&p, &person.user);
            }
            let owner_name = owner(&p);
            let in_use = crate::seats::in_use(&seats, console, owner_name.as_deref());
            let target = list.iter().find(|s| Some(s.id) == in_use);
            let stale = match (&host, target) {
                (Some(h), Some(t)) => h.session != t.id || !h.user.eq_ignore_ascii_case(&t.user) || !h.alive(),
                (Some(_), None) => true,
                _ => false,
            };
            if stale {
                if let Some(old) = host.take() {
                    let quick = old.started.elapsed() < Duration::from_secs(30);
                    log(&p, &format!("session host for session {} ended", old.session));
                    old.end();
                    host_retry = if quick { (host_retry * 2).min(Duration::from_secs(60)) } else { Duration::from_secs(3) };
                    host_next = now + host_retry;
                }
            }
            if host.is_none() && now >= host_next {
                if let Some(t) = target {
                    host = start_host(&p, t, rt.since);
                    if host.is_none() {
                        host_next = now + host_retry;
                    }
                }
            }

            // Which session is served, for the tray (a tray in another session neither starts nor stops the service).
            let now_serving = host.as_ref().map(|h| (h.session, h.user.clone()));
            if now_serving != serving {
                let text = match &now_serving {
                    Some((id, user)) => format!("{{\"session\":{id},\"user\":{}}}", serde_json::to_string(user).unwrap_or_default()),
                    None => "{\"session\":null}".to_string(),
                };
                // In home, not home\service: that one is the service's own (SYSTEM only), and the tray runs as the person.
                let _ = fs::write(p.home.join("serving.json"), text);
                // Which sessions there were, to tell why (Remote Desktop, the screen changing hands).
                let seen: Vec<String> = list.iter().map(|s| format!("{}:{}{}", s.id, s.state, if s.user.is_empty() { String::new() } else { format!(":{}", s.user) })).collect();
                log(&p, &format!("serving {} (screen {console}; sessions {})", now_serving.as_ref().map_or("nobody".to_string(), |(id, _)| format!("session {id}")), seen.join(" ")));
                serving = now_serving;
            }

            // What the runtime opens for the person, in the session of their host.
            run_launch_requests(&p, host.as_ref().map(|h| h.session));

            // The screen host follows the session on the screen, signed in or not (none while it changes hands), or the
            // person's Remote Desktop session while they work there (seats.rs).
            let on_screen = crate::seats::streamed(&seats, console, owner_name.as_deref());
            if screen.as_ref().is_some_and(|h| Some(h.session) != on_screen || !h.alive()) {
                if let Some(old) = screen.take() {
                    let quick = old.started.elapsed() < Duration::from_secs(30);
                    // The screen moved to another session: follow at once (a viewer waits for it). Ended by itself: back off.
                    let moved = Some(old.session) != on_screen;
                    log(&p, &format!("screen host for session {} ended", old.session));
                    old.end();
                    screen_retry = if moved { Duration::ZERO } else if quick { (screen_retry * 2).min(Duration::from_secs(60)).max(Duration::from_secs(3)) } else { Duration::from_secs(3) };
                    screen_next = now + screen_retry;
                }
            }
            if screen.is_none() && now >= screen_next {
                if let Some(id) = on_screen {
                    screen = start_screen_host(&p, id, rt.since);
                    if screen.is_none() {
                        screen_next = now + screen_retry;
                    }
                }
            }
            first = false;
            std::thread::sleep(TICK);
        }
        log(&p, "service stopping");
        // Nobody is served any more: a tray elsewhere may start it again.
        let _ = fs::write(p.home.join("serving.json"), "{\"session\":null}");
        for h in [host.take(), screen.take()].into_iter().flatten() {
            h.end();
        }
        if let Some(mut child) = rt.child.take() {
            let _ = child.kill();
        }
        unsafe { CloseHandle(rt.job) };
        unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
    }
}
