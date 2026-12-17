//! linxiq-mcp: what an Agent runs as its linxiq MCP server, once for every window (`linxiq-mcp [mcp] --as <name>`).
//! It passes the Agent's lines on to the one linxiq process that serves all sessions of that Agent (mcp-hub.js, where
//! the protocol between the two is written down), starts it when none runs, and takes a new one when it goes away: the
//! Agent's session goes on, and only what was running in it is answered with an error.
//!
//! Where it cannot (no --as, LINXIQ_MCP_HUB=0, no hub within the time a person would wait), it runs
//! `node linxiq.mjs mcp …` itself, as Agents did before.
//!
//! Node and linxiq.mjs are found beside this program: an installed Windows linxiq keeps them in its folder, the Mac
//! app in Contents/Resources. LINXIQ_MCP_NODE and LINXIQ_MCP_SCRIPT name others (tests, a build in a source tree);
//! LINXIQ_MCP_WAIT is how many seconds the hub may take to start, LINXIQ_MCP_AGAIN how many a lost one may take to come back.
#![cfg_attr(not(test), deny(unused_must_use))]

use serde::Deserialize;
use serde_json::value::RawValue;
use std::collections::BTreeSet;
use std::env;
use std::ffi::OsString;
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{exit, Child, Command, Stdio};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// How long the first hub may take before this program runs linxiq itself (an Agent may give up on a server after ten
/// seconds). One that ends at once is not waited for.
const FIRST_WAIT: Duration = Duration::from_secs(6);
/// How long a lost hub may take to come back: linxiq may be replacing itself with a newer version. After that the Agent is
/// told so, and the hub is looked for now and then: an Agent does not start this program again when it ends.
const AGAIN_WAIT: Duration = Duration::from_secs(90);
/// After a lost hub none is started for a moment: an installer ends all of linxiq at once and then replaces its Node,
/// which a process started in between would hold on to.
const SETTLE: Duration = Duration::from_secs(4);
/// A hub that has not come by then is started once more.
const START_AGAIN: Duration = Duration::from_secs(8);
/// The hub's last words after the Agent has gone (it lets go of windows and tabs).
const FAREWELL: Duration = Duration::from_secs(10);
const AGAIN_ID: &str = "\"linxiq-mcp-again\"";
/// Between two looks for a hub that did not come back in time.
const AWAY_PAUSE: Duration = Duration::from_secs(20);
/// A window opened while linxiq is being replaced waits this long for it.
const REPLACED_WAIT: Duration = Duration::from_secs(60);
const AWAY: &str = "linxiq on this computer is not running (it may be updating). Nothing was sent: try again in a minute, or ask the person to open linxiq.";
const RESTARTED: &str = "linxiq on this computer restarted while this was running. It is not known how far it got: look at the result before doing it again.";

struct Runtime {
    node: PathBuf,
    script: PathBuf,
}

#[derive(Deserialize)]
struct Hub {
    pipe: String,
    token: String,
}

/// What this program looks at in a line: whether it asks, answers or tells.
#[derive(Deserialize)]
struct Head<'a> {
    #[serde(borrow)]
    id: Option<&'a RawValue>,
    #[serde(borrow)]
    method: Option<&'a RawValue>,
}

// ---- Connections -----------------------------------------------------------------------------------------------

type Up = Box<dyn Write + Send>;
type Down = BufReader<Box<dyn Read + Send>>;

#[cfg(unix)]
fn connect(pipe: &str) -> io::Result<(Box<dyn Read + Send>, Up)> {
    let stream = std::os::unix::net::UnixStream::connect(pipe)?;
    Ok((Box::new(stream.try_clone()?), Box::new(stream)))
}

#[cfg(windows)]
fn connect(pipe: &str) -> io::Result<(Box<dyn Read + Send>, Up)> {
    const PIPE_BUSY: i32 = 231;
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match fs::OpenOptions::new().read(true).write(true).open(pipe) {
            Ok(file) => return Ok((Box::new(file.try_clone()?), Box::new(file))),
            Err(error) if error.raw_os_error() == Some(PIPE_BUSY) && Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
            Err(error) => return Err(error),
        }
    }
}

/// One session with a hub: its two connections, once the hub said it is ready.
fn open(hub: &Hub) -> io::Result<(Up, Down)> {
    let session = format!(
        "{}-{}",
        std::process::id(),
        SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_nanos())
    );
    let hello = |side: &str| format!("{}\n", serde_json::json!({ "token": hub.token, "session": session, "side": side, "pid": std::process::id() }));
    let (_, mut up) = connect(&hub.pipe)?;
    up.write_all(hello("in").as_bytes())?;
    let (down, mut ask) = connect(&hub.pipe)?;
    ask.write_all(hello("out").as_bytes())?;
    // `ask` is the same connection as `down`: it is read from now on, and stays open while the session lasts.
    let mut down = BufReader::with_capacity(64 * 1024, down);
    let (said, heard) = mpsc::channel();
    thread::spawn(move || {
        let mut line = String::new();
        let ready = down.read_line(&mut line).is_ok() && line.contains("\"ready\":true");
        let _ = said.send(ready.then_some((down, ask)));
    });
    match heard.recv_timeout(Duration::from_secs(10)) {
        Ok(Some((down, ask))) => {
            // Kept for the life of the process: dropped, a Mac would close that half of the connection.
            std::mem::forget(ask);
            Ok((up, down))
        }
        _ => Err(io::Error::new(io::ErrorKind::TimedOut, "the hub did not take the session")),
    }
}

// ---- The hub ---------------------------------------------------------------------------------------------------

fn find_runtime() -> Option<Runtime> {
    let named = |key: &str| env::var_os(key).map(PathBuf::from);
    if let (Some(node), Some(script)) = (named("LINXIQ_MCP_NODE"), named("LINXIQ_MCP_SCRIPT")) {
        return Some(Runtime { node, script });
    }
    let program = env::current_exe().ok()?;
    // A link to this program (or the folder it is in) leads to the real one; Windows gives its own path already.
    let program = if cfg!(windows) { program } else { program.canonicalize().ok()? };
    let here = program.parent()?;
    [
        (here.join("node").join("node.exe"), here.join("linxiq.mjs")),
        (here.join("../Resources/node/bin/node"), here.join("../Resources/linxiq.mjs")),
    ]
    .into_iter()
    .find(|(node, script)| node.is_file() && script.is_file())
    .map(|(node, script)| Runtime { node, script })
}

/// The same, waited for while a Windows installer has node.exe out of the way (windows/replace.nsh).
fn find_runtime_replaced() -> Option<Runtime> {
    let deadline = Instant::now() + REPLACED_WAIT;
    loop {
        let found = find_runtime();
        let replaced = || env::current_exe().is_ok_and(|program| program.with_file_name("node").is_dir());
        if found.is_some() || !replaced() || Instant::now() >= deadline {
            return found;
        }
        thread::sleep(Duration::from_millis(200));
    }
}

/// linxiq's own folder for this person (main.mjs baseHome).
fn home() -> Option<PathBuf> {
    let set = |key: &str| env::var_os(key).filter(|value| !value.is_empty()).map(PathBuf::from);
    if let Some(own) = set("LINXIQ_HOME") {
        return Some(own);
    }
    let base = set("LOCALAPPDATA")
        .or_else(|| set("XDG_STATE_HOME"))
        .or_else(|| set(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(|user| user.join(".local").join("share")))?;
    Some(base.join("linxiq"))
}

fn fnv(parts: &[String]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for part in parts {
        for byte in part.as_bytes().iter().chain([0u8].iter()) {
            hash = (hash ^ u64::from(*byte)).wrapping_mul(0x0100_0000_01b3);
        }
    }
    hash
}

/// Sessions share a hub when it would be the same process: this linxiq (a newer one has another linxiq.mjs) and the
/// environment it reads (the proxy to go out through, linxiq's own settings).
fn hub_key(name: &str, runtime: &Runtime) -> String {
    let file = fs::metadata(&runtime.script).ok();
    let changed = file.as_ref().and_then(|data| data.modified().ok()).and_then(|time| time.duration_since(UNIX_EPOCH).ok());
    let mut parts = vec![
        runtime.script.to_string_lossy().into_owned(),
        file.map_or(0, |data| data.len()).to_string(),
        changed.map_or(0, |time| time.as_millis()).to_string(),
    ];
    let mut environment: Vec<String> = env::vars_os()
        .filter_map(|(key, value)| {
            let key = key.to_string_lossy().to_uppercase();
            let counts = key.starts_with("LINXIQ_") || key.starts_with("DSH_") || key.starts_with("NODE_") || key.ends_with("_PROXY") || key == "HOME";
            (counts && !key.starts_with("LINXIQ_MCP_")).then(|| format!("{key}={}", value.to_string_lossy()))
        })
        .collect();
    environment.sort();
    environment.dedup();
    parts.extend(environment);
    format!("{name}-{:016x}", fnv(&parts))
}

fn read_hub(file: &Path) -> Option<Hub> {
    serde_json::from_slice(&fs::read(file).ok()?).ok()
}

/// The pipes the Agent gave this program are this program's only: a hub started with them open too would keep them open
/// after this program has ended, and the Agent would go on waiting for that end.
#[cfg(windows)]
fn keep_own_pipes() {
    use std::os::windows::io::{AsRawHandle, RawHandle};
    const INHERIT: u32 = 1;
    #[link(name = "kernel32")]
    extern "system" {
        fn SetHandleInformation(handle: RawHandle, mask: u32, flags: u32) -> i32;
    }
    for handle in [io::stdin().as_raw_handle(), io::stdout().as_raw_handle(), io::stderr().as_raw_handle()] {
        // SAFETY: this process's own standard handles; one that is not there (null) is refused.
        unsafe { SetHandleInformation(handle, INHERIT, 0) };
    }
}

/// Starts a hub that outlives this window.
fn start_hub(runtime: &Runtime, name: &str, key: &str) -> io::Result<Child> {
    let command = || {
        let mut command = Command::new(&runtime.node);
        command.arg(&runtime.script).args(["mcp-hub", "--as", name, "--key", key]);
        command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        command
    };
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // A group of its own: what ends this window's group leaves it alone.
        command().process_group(0).spawn()
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const NO_WINDOW: u32 = 0x0800_0000;
        const NEW_GROUP: u32 = 0x0000_0200;
        const BREAK_AWAY: u32 = 0x0100_0000;
        // Out of the Agent's job, where that is allowed: the job ends all it holds when the Agent closes.
        command()
            .creation_flags(NO_WINDOW | NEW_GROUP | BREAK_AWAY)
            .spawn()
            .or_else(|_| command().creation_flags(NO_WINDOW | NEW_GROUP).spawn())
    }
}

/// The one program of those waiting for the same hub that starts it (an Agent's windows all lose theirs at once, or open
/// together): a file only one of them can make. One left behind counts for as long as a hub may take to start.
struct Turn(PathBuf);

impl Turn {
    fn take(directory: &Path, key: &str) -> Option<Self> {
        let file = directory.join(format!("{key}.starting"));
        let left = fs::metadata(&file).and_then(|data| data.modified()).ok();
        if left.is_some_and(|at| at.elapsed().is_ok_and(|age| age > START_AGAIN)) {
            let _ = fs::remove_file(&file);
        }
        fs::create_dir_all(directory).ok()?;
        fs::OpenOptions::new().write(true).create_new(true).open(&file).ok().map(|_| Self(file))
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// A session with the hub, started when none answers (`settle`: not before that).
fn session(runtime: &Runtime, directory: &Path, name: &str, wait: Duration, settle: Duration) -> Option<(Up, Down)> {
    let began = Instant::now();
    let deadline = began + wait;
    let mut started: Option<(Instant, io::Result<Child>, Turn)> = None;
    loop {
        let key = hub_key(name, runtime);
        let found = read_hub(&directory.join(format!("{key}.json")));
        if let Some(link) = found.and_then(|hub| open(&hub).ok()) {
            return Some(link);
        }
        // Once more after a while: the first one may have found linxiq half replaced.
        if started.as_ref().is_some_and(|(at, ..)| at.elapsed() > START_AGAIN) {
            started = None;
        }
        if started.is_none() && began.elapsed() >= settle {
            // Looked for once more with the turn taken: the one before may have just brought it up.
            if let Some(turn) = Turn::take(directory, &key) {
                if let Some(link) = read_hub(&directory.join(format!("{key}.json"))).and_then(|hub| open(&hub).ok()) {
                    return Some(link);
                }
                started = Some((Instant::now(), start_hub(runtime, name, &key), turn));
            }
        }
        let failed = match &mut started {
            Some((_, Ok(hub), _)) => matches!(hub.try_wait(), Ok(Some(status)) if !status.success()),
            Some((_, Err(_), _)) => true,
            None => false,
        };
        if failed && settle.is_zero() {
            return None;
        }
        if Instant::now() >= deadline {
            return None;
        }
        thread::sleep(Duration::from_millis(40));
    }
}

// ---- The Agent's session ---------------------------------------------------------------------------------------

#[derive(Default)]
struct Shared {
    /// The way to the hub; none while it is away.
    up: Mutex<Option<Up>>,
    back: Condvar,
    /// The Agent's requests without an answer yet.
    pending: Mutex<BTreeSet<String>>,
    /// Its opening lines, said again to a new hub.
    opening: Mutex<(Option<String>, Option<String>)>,
    gone: Mutex<bool>,
    /// The hub did not come back in time: the Agent is told, instead of waiting.
    away: Mutex<bool>,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|held| held.into_inner())
}

/// The opening request with an ID of this program's, so that its answer is not passed on.
fn opening_again(line: &str) -> Option<String> {
    let mut message: serde_json::Value = serde_json::from_str(line).ok()?;
    message["id"] = serde_json::from_str(AGAIN_ID).ok()?;
    Some(format!("{message}\n"))
}

/// The Agent's lines, to the hub: one the hub did not take whole is said again to the next.
fn from_agent(shared: &Shared, input: impl Read) {
    let mut input = BufReader::with_capacity(64 * 1024, input);
    let mut bytes = Vec::new();
    'lines: loop {
        bytes.clear();
        match input.read_until(b'\n', &mut bytes) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        // Not UTF-8: passed on as far as it can be read, for linxiq to refuse.
        let mut line = String::from_utf8_lossy(&bytes).into_owned();
        if line.trim().is_empty() {
            continue;
        }
        if !line.ends_with('\n') {
            line.push('\n');
        }
        let head: Option<Head> = serde_json::from_str(&line).ok();
        let method = head.as_ref().and_then(|head| head.method).map(RawValue::get);
        let id = head.as_ref().and_then(|head| head.id).map(|id| id.get().to_owned()).filter(|id| method.is_some() && id != "null");
        match method {
            Some("\"initialize\"") => lock(&shared.opening).0 = Some(line.clone()),
            Some("\"notifications/initialized\"") => lock(&shared.opening).1 = Some(line.clone()),
            _ => {}
        }
        let mut up = lock(&shared.up);
        loop {
            while up.is_none() {
                if *lock(&shared.away) {
                    if let Some(id) = &id {
                        refuse(id, AWAY);
                    }
                    continue 'lines;
                }
                up = shared.back.wait(up).unwrap_or_else(|held| held.into_inner());
            }
            if let Some(id) = &id {
                lock(&shared.pending).insert(id.clone());
            }
            let way = up.as_mut().expect("a hub");
            if way.write_all(line.as_bytes()).and_then(|()| way.flush()).is_ok() {
                break;
            }
            if let Some(id) = &id {
                lock(&shared.pending).remove(id);
            }
            *up = None;
        }
    }
    // The Agent has gone: the hub hears it as the end of the input, and may still say goodbye.
    *lock(&shared.gone) = true;
    *lock(&shared.up) = None;
    thread::sleep(FAREWELL);
    exit(0);
}

/// The hub's lines, to the Agent, until the hub goes away.
fn to_agent(shared: &Shared, down: &mut Down) {
    let mut line = Vec::new();
    loop {
        line.clear();
        match down.read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => return,
            Ok(_) if !line.ends_with(b"\n") => return,
            Ok(_) => {}
        }
        let head: Option<Head> = std::str::from_utf8(&line).ok().and_then(|text| serde_json::from_str(text).ok());
        if let Some(Head { id: Some(id), method: None }) = head {
            if id.get() == AGAIN_ID {
                continue;
            }
            lock(&shared.pending).remove(id.get());
        }
        say(&line);
    }
}

fn say(line: &[u8]) {
    let mut out = io::stdout().lock();
    if out.write_all(line).and_then(|()| out.flush()).is_err() {
        // Nobody reads any more.
        exit(0);
    }
}

fn refuse(id: &str, why: &str) {
    let text = serde_json::Value::from(why);
    say(format!("{{\"jsonrpc\":\"2.0\",\"id\":{id},\"error\":{{\"code\":-32000,\"message\":{text}}}}}\n").as_bytes());
}

fn answer_lost(shared: &Shared) {
    let lost = std::mem::take(&mut *lock(&shared.pending));
    for id in lost {
        refuse(&id, RESTARTED);
    }
}

/// The hub again after it went away, however long that takes (the Agent's end ends this program, from_agent).
fn session_again(shared: &Shared, runtime: &Runtime, directory: &Path, name: &str) -> (Up, Down) {
    if let Some(link) = session(runtime, directory, name, seconds("LINXIQ_MCP_AGAIN", AGAIN_WAIT), SETTLE) {
        return link;
    }
    eprintln!("linxiq-mcp: linxiq on this computer did not come back yet");
    {
        // Said with the way held: a line that waits for it hears of this, and none begins to wait after it.
        let _up = lock(&shared.up);
        *lock(&shared.away) = true;
        shared.back.notify_all();
    }
    loop {
        thread::sleep(AWAY_PAUSE.min(seconds("LINXIQ_MCP_AGAIN", AWAY_PAUSE)));
        if let Some(link) = session(runtime, directory, name, FIRST_WAIT, Duration::ZERO) {
            return link;
        }
    }
}

fn seconds(key: &str, otherwise: Duration) -> Duration {
    env::var(key).ok().and_then(|text| text.parse().ok()).map_or(otherwise, Duration::from_secs)
}

fn run_directly(runtime: &Runtime, arguments: &[OsString]) -> ! {
    let mut command = Command::new(&runtime.node);
    command.arg(&runtime.script).arg("mcp").args(arguments);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let error = command.exec();
        eprintln!("linxiq-mcp: {error}");
        exit(1);
    }
    #[cfg(not(unix))]
    match command.status() {
        Ok(status) => exit(status.code().unwrap_or(1)),
        Err(error) => {
            eprintln!("linxiq-mcp: {error}");
            exit(1);
        }
    }
}

fn agent_name(arguments: &[OsString]) -> Option<String> {
    let at = arguments.iter().position(|argument| argument == "--as");
    let name = match at {
        Some(at) => arguments.get(at + 1)?.to_str()?.to_owned(),
        None => env::var("LINXIQ_AS").ok()?,
    };
    let plain = |letter: char| letter.is_ascii_alphanumeric() || matches!(letter, '_' | '.' | '-');
    (!name.is_empty() && name.len() <= 64 && name.chars().all(plain)).then_some(name)
}

fn main() {
    let mut arguments: Vec<OsString> = env::args_os().skip(1).collect();
    if arguments.first().is_some_and(|first| first == "mcp") {
        arguments.remove(0);
    }
    let Some(runtime) = find_runtime_replaced() else {
        eprintln!("linxiq-mcp: linxiq is not installed here (no Node or linxiq.mjs beside this program)");
        exit(1);
    };
    // Other options of `linxiq mcp` are for a process of its own.
    let name = agent_name(&arguments).filter(|_| arguments.len() <= 2 && env::var("LINXIQ_MCP_HUB").as_deref() != Ok("0"));
    let (Some(name), Some(home)) = (name, home()) else { run_directly(&runtime, &arguments) };
    let directory = home.join("mcp-hub");
    #[cfg(windows)]
    keep_own_pipes();
    let wait = seconds("LINXIQ_MCP_WAIT", FIRST_WAIT);
    let Some((up, mut down)) = session(&runtime, &directory, &name, wait, Duration::ZERO) else { run_directly(&runtime, &arguments) };

    let shared = Arc::new(Shared::default());
    *lock(&shared.up) = Some(up);
    let agent = Arc::clone(&shared);
    thread::spawn(move || from_agent(&agent, io::stdin()));
    loop {
        to_agent(&shared, &mut down);
        if *lock(&shared.gone) {
            exit(0);
        }
        // The hub went away. Nobody writes while it is gone; a line it did not take waits for the next one.
        *lock(&shared.up) = None;
        answer_lost(&shared);
        let (mut up, next) = session_again(&shared, &runtime, &directory, &name);
        down = next;
        let (opening, opened) = lock(&shared.opening).clone();
        let said = opening.as_deref().and_then(opening_again).into_iter().chain(opened);
        let taken = said.into_iter().all(|line| up.write_all(line.as_bytes()).is_ok());
        if taken && up.flush().is_ok() {
            *lock(&shared.up) = Some(up);
            *lock(&shared.away) = false;
            shared.back.notify_all();
            // Its tools may be others now (a newer linxiq): the Agent asks for them again.
            say(b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/tools/list_changed\"}\n");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_plain_agent_name_shares_a_hub() {
        let args = |list: &[&str]| list.iter().map(OsString::from).collect::<Vec<_>>();
        assert_eq!(agent_name(&args(&["--as", "claude-code"])).as_deref(), Some("claude-code"));
        assert_eq!(agent_name(&args(&["--as", "../else"])), None);
        assert_eq!(agent_name(&args(&["--as"])), None);
    }

    #[test]
    fn the_opening_is_said_again_under_an_id_of_its_own() {
        let again = opening_again(r#"{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"clientInfo":{"name":"codex"}}}"#).unwrap();
        let head: Head = serde_json::from_str(&again).unwrap();
        assert_eq!(head.id.unwrap().get(), AGAIN_ID);
        assert!(again.ends_with('\n') && again.contains("codex"));
    }

    #[test]
    fn the_key_changes_with_the_runtime_only() {
        let file = env::temp_dir().join(format!("linxiq-mcp-key-{}", std::process::id()));
        fs::write(&file, "one").unwrap();
        let runtime = Runtime { node: PathBuf::from("node"), script: file.clone() };
        let first = hub_key("codex", &runtime);
        assert_eq!(first, hub_key("codex", &runtime));
        assert_ne!(first, hub_key("claude-code", &runtime));
        fs::write(&file, "another version").unwrap();
        assert_ne!(first, hub_key("codex", &runtime));
        fs::remove_file(file).unwrap();
    }
}
