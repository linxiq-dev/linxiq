#![cfg_attr(windows, windows_subsystem = "windows")]
//! linxiq-pages: linxiq's web windows on this computer, started and fed by the linxiq runtime (company/pages.js). One
//! process for three kinds of windows, all drawn by the system's own web control:
//!
//!   company   an ordinary window with the company's page (files of one folder, over linxiq:// — no port); it remembers
//!             its place (<data>/places.json)
//!   note      便签: a short text beside the window the person looks at, with up to three buttons or one line of input;
//!             stays until it is closed; shown without taking the focus
//!   point     指点: an arrow or a circle at a place of the screen, with a short label; the mouse goes through; gone after
//!             some seconds, or as soon as the window it points into moves, closes or is covered
//!
//! JSON lines. Rectangles are [x, y, width, height] in the system's units, origin at the primary display's top left
//! (points on a Mac, physical pixels on Windows: what the desktop driver gives).
//!
//!   args    --data <folder>      the web control's data and places.json; the person's own folder
//!   stdin   { open: true, id, kind: "company", title, file }
//!           { open: true, id, kind: "note", from, text, buttons?: [..], ask?, turn?, near?, keep?: [rect, ..] }
//!                                 keep: never covered; turn: comes back with the answer, so it belongs to what was asked
//!           { open: true, id, kind: "point", at: rect, window?, shape: "arrow" | "circle", label?, ms }
//!                                 window: the one `at` is in; an error when it is covered there or gone
//!                                 the same id again: the same window with the new content
//!           { send: true, id, message }       to the page: company's window.linxiq.receive(message); a note: { done: text }
//!           { move: true, id, near }          a note beside another window
//!           { close: true, id }
//!           { hide: true | false }            marks out of the picture, for a screenshot of linxiq → { hidden }
//!           { deaf: true | false }            notes take no mouse and no keys, while an Agent's real input is under way → { deaf }
//!           { find: true, id, near }          which window that is → { found, id, window, pid, app, rect }
//!           { idle: true, id }                how long nobody has touched mouse or keys, and whether the screen is locked
//!                                             → { idle: <ms>, locked, id }
//!   near    { window: <id> } | { name: <part of the app's name or the title> } | { rect } | absent: the window in front
//!           (a note whose window is not there goes beside the one in front; find says that it is not there)
//!   stdout  { ready: true }                   the program is up
//!           { ready: true, id, window?, rect }   the window is up and shows its content
//!           { from: true, id, message }       company: what the page sent (window.ipc.postMessage with JSON), but its { ready: true },
//!                                             from when on it takes messages; a note: { button, index, turn? } | { text, turn? }
//!           { closed: true, id, by: "person" | "host" | "time" | "moved" }
//!           { link: true, id, url }           a link of the company's page: for the person's browser
//!           { error: true, id?, text }
//!
//! Nothing runs while nothing changes: no animation, no timer except while a mark is up (it looks 4 times a second
//! whether its window is still there). Without a window for a minute the program ends; the runtime starts it again.
#[cfg(target_os = "macos")]
#[path = "mac.rs"]
mod system;
mod place;
#[cfg(windows)]
#[path = "win.rs"]
mod system;

#[cfg(not(any(windows, target_os = "macos")))]
fn main() { eprintln!("linxiq-pages runs on Windows and macOS"); std::process::exit(1) }
#[cfg(any(windows, target_os = "macos"))]
fn main() { app::main() }

/// An ordinary window of another program.
#[derive(Debug, Clone, PartialEq)]
pub struct Win { pub id: i64, pub pid: i64, pub app: String, pub title: String, pub rect: place::Rect }
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Kind { Company, Note, Point }
#[cfg(any(windows, target_os = "macos"))]
pub type Target = tao::event_loop::EventLoopWindowTarget<app::Happened>;

#[cfg(any(windows, target_os = "macos", test))]
mod wire {
    //! The lines' parts that need no window.
    use super::{place::Rect, Kind, Win};
    use serde_json::{json, Value};
    use std::path::{Component, Path, PathBuf};

    pub fn kind(value: &Value) -> Option<Kind> {
        match value.as_str()? { "company" => Some(Kind::Company), "note" => Some(Kind::Note), "point" => Some(Kind::Point), _ => None }
    }
    pub fn rect(value: &Value) -> Option<Rect> {
        let n: Vec<f64> = value.as_array()?.iter().filter_map(Value::as_f64).filter(|n| n.is_finite() && n.abs() < 1e6).collect();
        (n.len() == 4 && n[2] >= 0.0 && n[3] >= 0.0).then(|| Rect::new(n[0], n[1], n[2], n[3]))
    }
    pub fn written(r: &Rect) -> Value { json!([r.x.round(), r.y.round(), r.w.round(), r.h.round()]) }

    /// linxiq's small windows are not what the person is looking at.
    fn looked_at(w: &Win) -> bool {
        w.rect.w >= 160.0 && w.rect.h >= 100.0 && !["linxiq-tray", "linxiq-card", "linxiq-pet", "小糯米"].iter().any(|own| w.app.eq_ignore_ascii_case(own))
    }
    /// The window `near` means among `windows` (front first): the one it names, if that is there; the one in front when it names none.
    pub fn named<'a>(near: &Value, windows: &'a [Win]) -> Option<&'a Win> {
        if let Some(id) = near["window"].as_i64() { return windows.iter().find(|w| w.id == id) }
        let mut seen = windows.iter().filter(|w| looked_at(w));
        let Some(name) = near["name"].as_str().map(|n| n.trim().to_lowercase()).filter(|n| !n.is_empty()) else { return seen.next() };
        let has = |text: &str| text.to_lowercase().contains(&name);
        seen.clone().find(|w| has(&w.app)).or_else(|| seen.find(|w| has(&w.title)))
    }
    /// Where a note goes: the same, else the window in front.
    pub fn choose<'a>(near: &Value, windows: &'a [Win]) -> Option<&'a Win> { named(near, windows).or_else(|| named(&Value::Null, windows)) }

    /// Whether `at` in `window` is seen there, or why not: an arrow at what lies over it would point at the wrong thing.
    /// Another window of the same program counts as it (a sheet, a dialog, a list that dropped down).
    pub fn seen(window: i64, at: (f64, f64), windows: &[Win]) -> Result<(), String> {
        let Some(own) = windows.iter().find(|w| w.id == window) else { return Err("that window is not on the screen now".into()) };
        match windows.iter().find(|w| w.rect.holds(at)) {
            Some(top) if top.pid == own.pid => Ok(()),
            Some(top) => Err(format!("a window of {} lies over that place", if top.app.is_empty() { "another program" } else { &top.app })),
            None => Err("that place is scrolled or moved out of its window".into()),
        }
    }

    /// The file of `folder` a page asks for by `path`; nothing outside the folder.
    pub fn served(folder: &Path, path: &str) -> Option<PathBuf> {
        let mut bytes = Vec::new();
        let mut rest = path.bytes();
        while let Some(b) = rest.next() {
            if b != b'%' { bytes.push(b); continue }
            let hex = [rest.next()?, rest.next()?];
            bytes.push(u8::from_str_radix(std::str::from_utf8(&hex).ok()?, 16).ok()?);
        }
        let path = String::from_utf8(bytes).ok()?;
        let path = Path::new(path.trim_start_matches('/'));
        if path.to_str()?.contains(['\\', ':', '\0']) || !path.components().all(|part| matches!(part, Component::Normal(_))) { return None }
        let (folder, file) = (folder.canonicalize().ok()?, folder.join(path).canonicalize().ok()?);
        (file.starts_with(&folder) && file.is_file()).then_some(file)
    }
    pub fn content_type(file: &Path) -> &'static str {
        match file.extension().and_then(|e| e.to_str()).unwrap_or("") {
            "html" => "text/html; charset=utf-8", "js" | "mjs" => "text/javascript; charset=utf-8", "css" => "text/css; charset=utf-8",
            "json" => "application/json", "svg" => "image/svg+xml", "png" => "image/png", "jpg" | "jpeg" => "image/jpeg", "webp" => "image/webp",
            "woff2" => "font/woff2", _ => "application/octet-stream",
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        fn win(id: i64, app: &str, title: &str) -> Win { Win { id, pid: 1, app: app.into(), title: title.into(), rect: Rect::new(0.0, 0.0, 800.0, 600.0) } }

        #[test]
        fn near_is_the_named_window_else_the_one_in_front() {
            let mut list = vec![win(1, "linxiq-card", "灵栖卡片"), win(2, "Notes", "Shopping"), win(3, "Safari", "Notes on Rust"), win(4, "Safari", "Mail")];
            list[0].rect.w = 380.0;
            let id = |near: Value| choose(&near, &list).map(|w| w.id);
            assert_eq!(id(json!(null)), Some(2), "not linxiq's own card");
            assert_eq!(id(json!({ "window": 4 })), Some(4));
            assert_eq!(id(json!({ "window": 99 })), Some(2), "gone: the one in front");
            assert_eq!(id(json!({ "name": "safari" })), Some(3), "its front window");
            assert_eq!(id(json!({ "name": "notes" })), Some(2), "the app's name before a title");
            assert_eq!(id(json!({ "name": "mail" })), Some(4));
            assert_eq!(id(json!({ "name": "  " })), Some(2));
            assert_eq!(choose(&json!(null), &[]), None);
            for gone in [json!({ "window": 99 }), json!({ "name": "pages" })] { assert_eq!(named(&gone, &list), None, "asked for by name: not another one") }
            assert_eq!(named(&json!(null), &list).map(|w| w.id), Some(2));
        }
        #[test]
        fn a_place_is_seen_only_where_its_own_program_is_on_top() {
            let mut list = vec![win(1, "Safari", ""), win(2, "Notes", "Open"), win(3, "Notes", "Shopping")];
            list[0].pid = 7; list[0].rect = Rect::new(0.0, 0.0, 300.0, 300.0);
            assert!(seen(3, (100.0, 100.0), &list).unwrap_err().contains("Safari"));
            assert_eq!(seen(3, (400.0, 100.0), &list), Ok(()), "its own dialog lies there");
            assert!(seen(3, (900.0, 100.0), &list).is_err());
            assert!(seen(9, (400.0, 100.0), &list).is_err());
        }
        #[test]
        fn a_page_reads_only_its_own_folder() {
            let root = std::env::temp_dir().join(format!("linxiq-pages-{}", std::process::id()));
            let folder = root.join("ui");
            std::fs::create_dir_all(folder.join("a b")).unwrap();
            for file in ["ui/index.html", "ui/a b/x.js", "secret.txt"] { std::fs::write(root.join(file), "x").unwrap() }
            assert!(served(&folder, "/index.html").is_some());
            assert!(served(&folder, "/a%20b/x.js").is_some());
            for path in ["/../secret.txt", "/%2e%2e/secret.txt", "/a%20b/../../secret.txt", "/", "/missing", "/%zz", "//etc/hosts", "/..%5csecret.txt", "/C:/x"] {
                assert_eq!(served(&folder, path), None, "{path}");
            }
            #[cfg(unix)]
            { std::os::unix::fs::symlink(root.join("secret.txt"), folder.join("link")).unwrap(); assert_eq!(served(&folder, "/link"), None); }
            std::fs::remove_dir_all(&root).unwrap();
        }
        #[test]
        fn rectangles_come_as_four_numbers() {
            assert_eq!(rect(&json!([1, 2.5, 3, 4])), Some(Rect::new(1.0, 2.5, 3.0, 4.0)));
            for bad in [json!([1, 2, 3]), json!([1, 2, -3, 4]), json!("x"), json!([1, 2, 3, 1e9]), json!(null)] { assert_eq!(rect(&bad), None) }
        }
    }
}

#[cfg(any(windows, target_os = "macos"))]
mod app {
    use super::place::{self, Rect};
    use super::{system, wire, Kind, Target};
    use serde_json::{json, Value};
    use std::{borrow::Cow, collections::HashMap, io::{BufRead, Write}, path::{Path, PathBuf}, time::{Duration, Instant}};
    use tao::event::{Event, WindowEvent};
    use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
    use tao::window::{Window, WindowBuilder};
    use tao::dpi::{LogicalPosition, LogicalSize, PhysicalPosition, PhysicalSize};
    use wry::{http::Response, WebContext, WebView, WebViewBuilder};

    const NOTE_PAGE: &str = include_str!("note.html");
    const POINT_PAGE: &str = include_str!("point.html");
    const NOTE_WIDTH: f64 = 320.0;
    const COMPANY: (f64, f64) = (1100.0, 720.0);
    /// How often a mark looks whether what it points at is still there.
    const LOOK: Duration = Duration::from_millis(250);
    const IDLE: Duration = Duration::from_secs(60);
    /// What a company's page may do: its own files and inline code, pictures of its own; nothing from the network.
    const RULES: &str = "default-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
    pub enum Happened { Line(Value), Bad(String), Page(String, Value), Lost(String), End }

    enum Shown { Company(WebView, Window), Layer(system::Layer) }
    impl Shown {
        fn view(&self) -> &WebView { match self { Shown::Company(view, _) => view, Shown::Layer(layer) => layer.view() } }
    }
    struct Page {
        kind: Kind,
        shown: Shown,
        /// The page runs and takes content; what came for it before waits.
        up: bool,
        waiting: Vec<Value>,
        data: Value,
        /// A note's height as its page says (logical); whether it is on the screen; moved there by the person.
        height: f64,
        placed: bool,
        held: Option<((f64, f64), Rect)>,
        near: Value,
        /// A mark: until when, and the window it points into as it was.
        until: Option<Instant>,
        into: Option<(i64, Rect)>,
        center: (f64, f64),
    }

    fn emit(value: Value) {
        let mut out = std::io::stdout().lock();
        let _ = writeln!(out, "{value}");
        let _ = out.flush();
    }
    fn problem(id: &str, text: impl std::fmt::Display) { emit(json!({ "error": true, "id": id, "text": text.to_string() })) }
    /// The page's own function for what is sent to it.
    fn heard_by(kind: Kind) -> &'static str { if kind == Kind::Company { "window.linxiq.receive" } else { "hear" } }
    fn call(view: &WebView, function: &str, value: &Value) { let _ = view.evaluate_script(&format!("{function}({value})")); }

    struct App { pages: HashMap<String, Page>, context: WebContext, data: Option<PathBuf>, proxy: EventLoopProxy<Happened>, hidden: bool, deaf: bool, changed: Option<Instant>, empty: Instant }

    pub fn main() {
        let data = std::env::args().skip_while(|a| a != "--data").nth(1).map(PathBuf::from);
        #[allow(unused_mut)]
        let mut events = EventLoopBuilder::<Happened>::with_user_event().build();
        #[cfg(target_os = "macos")]
        {
            use tao::platform::macos::{ActivationPolicy, EventLoopExtMacOS};
            system::plain_typing();
            events.set_activation_policy(ActivationPolicy::Accessory);
            events.set_activate_ignoring_other_apps(false);
        }
        let proxy = events.create_proxy();
        std::thread::spawn({ let proxy = proxy.clone(); move || {
            for line in std::io::stdin().lock().lines().map_while(Result::ok) {
                if line.trim().is_empty() { continue }
                let said = serde_json::from_str::<Value>(&line).map(Happened::Line).unwrap_or_else(|e| Happened::Bad(e.to_string()));
                if proxy.send_event(said).is_err() { return }
            }
            let _ = proxy.send_event(Happened::End);
        }});
        let mut app = App { pages: HashMap::new(), context: WebContext::new(data.clone()), data, proxy, hidden: false, deaf: false, changed: None, empty: Instant::now() };
        events.run(move |event, target, flow| {
            let mut over = false;
            match event {
                Event::NewEvents(tao::event::StartCause::Init) => { system::menu(); emit(json!({ "ready": true })) }
                Event::UserEvent(Happened::Line(line)) => app.line(target, &line),
                Event::UserEvent(Happened::Bad(text)) => emit(json!({ "error": true, "text": text })),
                Event::UserEvent(Happened::Page(id, message)) => app.heard(target, &id, &message),
                // The web control's own process ended (a crash, short of memory): the page starts again and gets its content again.
                Event::UserEvent(Happened::Lost(id)) => if let Some(page) = app.pages.get_mut(&id) { page.up = false; let _ = page.shown.view().reload(); },
                Event::UserEvent(Happened::End) => over = true,
                Event::WindowEvent { window_id, event, .. } => {
                    let Some(id) = app.pages.iter().find(|(_, p)| matches!(&p.shown, Shown::Company(_, w) if w.id() == window_id)).map(|(id, _)| id.clone()) else { return };
                    match event {
                        WindowEvent::CloseRequested => app.close(target, &id, "person"),
                        WindowEvent::Moved(_) | WindowEvent::Resized(_) => app.changed = Some(Instant::now() + Duration::from_secs(1)),
                        _ => {}
                    }
                }
                _ => {}
            }
            let now = Instant::now();
            if app.changed.is_some_and(|at| at <= now) { app.remember() }
            app.marks(target, now);
            if !app.pages.is_empty() { app.empty = now }
            if over || now - app.empty > IDLE { app.remember(); app.pages.clear(); *flow = ControlFlow::Exit; return }
            let mut next = app.changed;
            let mut soon = |at: Instant| next = Some(next.map_or(at, |n| n.min(at)));
            if app.pages.is_empty() { soon(app.empty + IDLE + Duration::from_millis(50)) }
            if app.pages.values().any(|p| p.until.is_some()) { soon(now + LOOK) }
            *flow = next.map_or(ControlFlow::Wait, ControlFlow::WaitUntil);
        });
    }

    impl App {
        fn line(&mut self, target: &Target, line: &Value) {
            let id = line["id"].as_str().unwrap_or("").to_string();
            if line["hide"].is_boolean() {
                self.hidden = line["hide"] == true;
                for page in self.pages.values() { if let (Kind::Point, Shown::Layer(layer)) = (page.kind, &page.shown) { layer.hide(self.hidden) } }
                return emit(json!({ "hidden": self.hidden }));
            }
            if line["deaf"].is_boolean() {
                self.deaf = line["deaf"] == true;
                for page in self.pages.values() { if let (Kind::Note, Shown::Layer(layer)) = (page.kind, &page.shown) { layer.deaf(self.deaf); call(layer.view(), "deaf", &json!(self.deaf)) } }
                return emit(json!({ "deaf": self.deaf }));
            }
            if id.is_empty() { return emit(json!({ "error": true, "text": "id is missing" })) }
            #[cfg(all(debug_assertions, target_os = "macos"))]
            if let Some(file) = line["picture"].as_str() {
                let number = self.pages.get(&id).map_or(0, |p| match &p.shown { Shown::Layer(layer) => layer.number(), Shown::Company(_, window) => {
                    use tao::platform::macos::WindowExtMacOS;
                    let number: isize = unsafe { objc2::msg_send![window.ns_window() as *mut objc2::runtime::AnyObject, windowNumber] };
                    number as i64
                } });
                return emit(json!({ "picture": system::picture(number, file), "id": id }));
            }
            // Development builds only: what a hand would do in the page, and what stands there.
            #[cfg(debug_assertions)]
            if let (Some(code), Some(page)) = (line["script"].as_str(), self.pages.get(&id)) {
                let _ = page.shown.view().evaluate_script_with_callback(code, move |said| emit(json!({ "script": serde_json::from_str::<Value>(&said).unwrap_or(Value::Null), "id": id })));
                return;
            }
            #[cfg(all(debug_assertions, target_os = "macos"))]
            if let (Some(at), Some(Shown::Layer(layer))) = (line["press"].as_array(), self.pages.get(&id).map(|p| &p.shown)) {
                layer.press(at[0].as_f64().unwrap_or(0.0), at[1].as_f64().unwrap_or(0.0));
                return emit(json!({ "pressed": true, "id": id, "alpha": layer.state().0, "key": layer.state().1, "active": layer.state().2 }));
            }
            if line["find"] == true {
                let windows = system::windows();
                let found = wire::named(&line["near"], &windows);
                return emit(json!({ "found": found.is_some(), "id": id, "window": found.map(|w| w.id), "pid": found.map(|w| w.pid), "app": found.map(|w| &w.app), "rect": found.map(|w| wire::written(&w.rect)) }));
            }
            if line["idle"] == true {
                let (idle, locked) = system::idle();
                return emit(json!({ "idle": idle, "locked": locked, "id": id }));
            }
            if line["open"] == true {
                let Some(kind) = wire::kind(&line["kind"]) else { return problem(&id, "unknown kind") };
                if let Err(text) = self.open(target, &id, kind, line) { self.pages.remove(&id); problem(&id, text) }
            } else if line["send"] == true {
                let Some(page) = self.pages.get_mut(&id) else { return problem(&id, "not open") };
                if !page.up { page.waiting.push(line["message"].clone()) }
                else { call(page.shown.view(), heard_by(page.kind), &line["message"]) }
            } else if line["move"] == true {
                if let Some(page) = self.pages.get_mut(&id).filter(|p| p.kind == Kind::Note) { page.near = line["near"].clone(); page.placed = false }
                self.place(&id);
            } else if line["close"] == true { self.close(target, &id, "host") }
            else { problem(&id, "unknown line") }
        }

        fn open(&mut self, target: &Target, id: &str, kind: Kind, line: &Value) -> Result<(), String> {
            if self.pages.get(id).is_some_and(|p| p.kind != kind) { return Err("this id is another kind of window".into()) }
            match kind {
                Kind::Company => self.open_company(target, id, line),
                Kind::Note => {
                    let typing = line["ask"].is_string();
                    if let Some(page) = self.pages.get_mut(id) {
                        if line["near"] != page.near || line["keep"] != page.data["keep"] { page.placed = false }
                        page.near = line["near"].clone();
                        page.data = line.clone();
                        if let Shown::Layer(layer) = &page.shown { layer.typing(typing) }
                        if page.up { call(page.shown.view(), "show", line) }
                        return Ok(());
                    }
                    let layer = system::Layer::new(target, kind, "灵栖便签", (NOTE_WIDTH, 120.0), typing, WebViewBuilder::new_with_web_context(&mut self.context).small(NOTE_PAGE, id, &self.proxy))?;
                    if self.deaf { layer.deaf(true) }
                    self.pages.insert(id.into(), page(kind, Shown::Layer(layer), line));
                    Ok(())
                }
                Kind::Point => {
                    let at = wire::rect(&line["at"]).ok_or("at: four numbers")?;
                    if let Some(window) = line["window"].as_i64() { wire::seen(window, at.center(), &system::windows())? }
                    let notes = self.notes("");
                    let mark = place::mark(at, line["shape"] == "circle", line["label"].as_str().is_some_and(|l| !l.is_empty()), &notes, &system::screens());
                    self.pages.remove(id);
                    let layer = system::Layer::new(target, kind, "灵栖指点", (mark.window.w / mark.scale, mark.window.h / mark.scale), false, WebViewBuilder::new_with_web_context(&mut self.context).small(POINT_PAGE, id, &self.proxy))?;
                    layer.set_rect(&mark.window);
                    let label = mark.label.map(|r| json!({ "box": [r.x, r.y, r.w, r.h], "text": line["label"] }));
                    let data = json!({ "target": [mark.target.x, mark.target.y, mark.target.w, mark.target.h], "arrow": mark.arrow.map(|(a, b)| [a.0, a.1, b.0, b.1]), "label": label });
                    let mut made = page(kind, Shown::Layer(layer), &data);
                    made.until = Some(Instant::now() + Duration::from_millis(line["ms"].as_u64().unwrap_or(8000).clamp(500, 60_000)));
                    made.center = at.center();
                    made.into = under(made.center);
                    self.pages.insert(id.into(), made);
                    Ok(())
                }
            }
        }

        fn open_company(&mut self, target: &Target, id: &str, line: &Value) -> Result<(), String> {
            let title = line["title"].as_str().unwrap_or("灵栖");
            if let Some(Shown::Company(_, window)) = self.pages.get(id).map(|p| &p.shown) {
                window.set_title(title);
                window.set_minimized(false);
                window.set_visible(true);
                window.set_focus();
                emit(self.up(id));
                return Ok(());
            }
            let file = PathBuf::from(line["file"].as_str().ok_or("file is missing")?);
            let (Some(folder), Some(name)) = (file.parent().map(Path::to_path_buf), file.file_name().and_then(|n| n.to_str())) else { return Err("file is missing".into()) };
            if !file.is_file() { return Err(format!("there is no {}", file.display())) }
            system::in_dock(target, true);
            let mut builder = WindowBuilder::new().with_title(title).with_inner_size(LogicalSize::new(COMPANY.0, COMPANY.1)).with_min_inner_size(LogicalSize::new(720.0, 480.0)).with_visible(false);
            let kept = self.places()[id].clone();
            let kept = wire::rect(&kept["at"]).filter(|r| place::usable(*r, &system::screens()));
            if let Some(r) = kept {
                builder = if cfg!(windows) { builder.with_inner_size(PhysicalSize::new(r.w, r.h)) } else { builder.with_inner_size(LogicalSize::new(r.w, r.h)) };
            }
            let window = builder.build(target).map_err(|e| e.to_string())?;
            // Once it is there: given to the builder, a Mac counts the title bar in and it would creep up each time.
            if let Some(r) = kept {
                if cfg!(windows) { window.set_outer_position(PhysicalPosition::new(r.x, r.y)) } else { window.set_outer_position(LogicalPosition::new(r.x, r.y)) }
            }
            let proxy = self.proxy.clone();
            let view = WebViewBuilder::new_with_web_context(&mut self.context)
                .with_custom_protocol("linxiq".into(), move |_, request| {
                    let file = wire::served(&folder, request.uri().path());
                    match file.and_then(|file| Some((std::fs::read(&file).ok()?, wire::content_type(&file)))) {
                        Some((body, kind)) => Response::builder().header("content-type", kind).header("content-security-policy", RULES).header("cache-control", "no-store").body(Cow::from(body)),
                        None => Response::builder().status(404).body(Cow::from(Vec::new())),
                    }.unwrap_or_default()
                })
                .with_navigation_handler({ let id = id.to_string(); move |url: String| own(&url) || { outside(&id, &url); false } })
                .with_new_window_req_handler({ let id = id.to_string(); move |url: String, _| { outside(&id, &url); wry::NewWindowResponse::Deny } })
                .heard(id, &proxy)
                .with_url(format!("linxiq://company/{}", name.replace('%', "%25").replace(' ', "%20").replace('#', "%23").replace('?', "%3F")))
                .build(&window).map_err(|e| { e.to_string() })?;
            window.set_visible(true);
            window.set_focus();
            self.pages.insert(id.into(), page(Kind::Company, Shown::Company(view, window), line));
            Ok(())
        }

        /// What a page says. Company: { ready } once, then whatever it sends; note: { up } | { h } (its height) | { button, index } | { text } | { close } | { drag }.
        fn heard(&mut self, target: &Target, id: &str, message: &Value) {
            let deaf = self.deaf;
            let Some(page) = self.pages.get_mut(id) else { return };
            if message[if page.kind == Kind::Company { "ready" } else { "up" }] == true {
                page.up = true;
                let view = page.shown.view();
                if page.kind != Kind::Company { call(view, "show", &page.data) }
                for said in page.waiting.drain(..) { call(view, heard_by(page.kind), &said) }
                if page.kind == Kind::Note && deaf { call(view, "deaf", &json!(true)) }
                if page.kind == Kind::Company { emit(self.up(id)) }
                return;
            }
            match page.kind {
                Kind::Company => emit(json!({ "from": true, "id": id, "message": message })),
                Kind::Point => if message["drawn"] == true {
                    if let Shown::Layer(layer) = &page.shown { if self.hidden { layer.hide(true) } layer.show() }
                    emit(self.up(id));
                },
                Kind::Note => if let Some(h) = message["h"].as_f64() {
                    page.height = h.clamp(40.0, 2000.0);
                    self.place(id);
                    emit(self.up(id));
                }
                // Only the person's own hand: nothing counts while an Agent's input is under way.
                else if deaf {}
                else if let Some(step) = message["drag"].as_str() { self.drag(id, step) }
                else if message["close"] == true { self.close(target, id, "person") }
                else if message["button"].is_string() || message["text"].is_string() { emit(json!({ "from": true, "id": id, "message": message })) },
            }
        }

        fn up(&self, id: &str) -> Value {
            let Some(page) = self.pages.get(id) else { return json!(null) };
            match &page.shown {
                Shown::Company(_, window) => json!({ "ready": true, "id": id, "rect": wire::written(&system::company_rect(window)) }),
                Shown::Layer(layer) => json!({ "ready": true, "id": id, "window": layer.number(), "rect": wire::written(&layer.rect()) }),
            }
        }

        /// The notes on the screen but `id`.
        fn notes(&self, id: &str) -> Vec<Rect> {
            self.pages.iter().filter(|(other, p)| other.as_str() != id && p.kind == Kind::Note && p.placed)
                .filter_map(|(_, p)| match &p.shown { Shown::Layer(layer) => Some(layer.rect()), _ => None }).collect()
        }

        /// A note to its place: a new one beside its window; one already there stays and only takes its new height.
        fn place(&mut self, id: &str) {
            let taken = self.notes(id);
            let screens = system::screens();
            let Some(page) = self.pages.get_mut(id) else { return };
            let Shown::Layer(layer) = &page.shown else { return };
            if page.height <= 0.0 { return }
            let rect = if page.placed {
                let at = layer.rect();
                let Some(screen) = place::screen_of(&screens, &at) else { return };
                let h = (page.height * screen.scale).min(screen.area.h * 0.8).round();
                if h == at.h { return }
                Rect::new(at.x, at.y, (NOTE_WIDTH * screen.scale).round(), h).inside(&screen.area, 4.0)
            } else {
                let keep: Vec<Rect> = page.data["keep"].as_array().into_iter().flatten().filter_map(wire::rect).collect();
                let beside = wire::rect(&page.near["rect"]).or_else(|| wire::choose(&page.near, &system::windows()).map(|w| w.rect));
                place::note((NOTE_WIDTH, page.height), beside, &keep, &taken, &screens)
            };
            layer.set_rect(&rect);
            if !page.placed { page.placed = true; layer.show() }
        }

        fn drag(&mut self, id: &str, step: &str) {
            let Some(page) = self.pages.get_mut(id) else { return };
            let Shown::Layer(layer) = &page.shown else { return };
            let at = system::pointer();
            match (step, &page.held) {
                ("start", _) => page.held = Some((at, layer.rect())),
                ("move", Some((from, rect))) => layer.set_rect(&Rect::new(rect.x + at.0 - from.0, rect.y + at.1 - from.1, rect.w, rect.h)),
                _ => page.held = None,
            }
        }

        fn close(&mut self, target: &Target, id: &str, by: &str) {
            if self.pages.get(id).is_some_and(|p| p.kind == Kind::Company) { self.remember() }
            let Some(page) = self.pages.remove(id) else { return };
            let kind = page.kind;
            drop(page);
            if kind == Kind::Company && !self.pages.values().any(|p| p.kind == Kind::Company) { system::in_dock(target, false) }
            emit(json!({ "closed": true, "id": id, "by": by }));
        }

        /// Marks whose time is up, or whose window moved, went or was covered.
        fn marks(&mut self, target: &Target, now: Instant) {
            let gone: Vec<(String, &str)> = self.pages.iter().filter_map(|(id, p)| {
                let until = p.until?;
                if until <= now { Some((id.clone(), "time")) } else if under(p.center) != p.into { Some((id.clone(), "moved")) } else { None }
            }).collect();
            for (id, by) in gone { self.close(target, &id, by) }
        }

        fn places(&self) -> Value {
            self.data.as_ref().and_then(|d| std::fs::read_to_string(d.join("places.json")).ok()).and_then(|t| serde_json::from_str(&t).ok()).filter(Value::is_object).unwrap_or_else(|| json!({}))
        }
        fn remember(&mut self) {
            self.changed = None;
            let mut places = self.places();
            let before = places.clone();
            for (id, page) in &self.pages {
                if let Shown::Company(_, window) = &page.shown {
                    if !window.is_minimized() && !window.is_maximized() && window.fullscreen().is_none() { places[id] = json!({ "at": wire::written(&system::company_rect(window)) }) }
                }
            }
            if let (Some(data), true) = (&self.data, places != before) {
                let _ = std::fs::create_dir_all(data);
                let _ = std::fs::write(data.join("places.json"), places.to_string());
            }
        }
    }

    fn page(kind: Kind, shown: Shown, line: &Value) -> Page {
        Page { kind, shown, up: false, waiting: Vec::new(), data: line.clone(), height: 0.0, placed: false, held: None, near: line["near"].clone(), until: None, into: None, center: (0.0, 0.0) }
    }
    /// The window at a point of the screen, and where it is.
    fn under(at: (f64, f64)) -> Option<(i64, Rect)> { system::windows().into_iter().find(|w| w.rect.holds(at)).map(|w| (w.id, w.rect)) }
    /// linxiq:// as wry serves it (on Windows http://linxiq.<host>).
    fn own(url: &str) -> bool { url.starts_with("linxiq://company/") || url.starts_with("http://linxiq.company/") || url == "about:blank" }
    fn outside(id: &str, url: &str) { if url.starts_with("https://") || url.starts_with("http://") { emit(json!({ "link": true, "id": id, "url": url })) } }

    trait Pages<'a> { fn small(self, html: &str, id: &str, proxy: &EventLoopProxy<Happened>) -> Self; fn heard(self, id: &str, proxy: &EventLoopProxy<Happened>) -> Self; }
    impl<'a> Pages<'a> for WebViewBuilder<'a> {
        /// The page of a note or a mark: built in, nothing to load, nowhere to go.
        fn small(self, html: &str, id: &str, proxy: &EventLoopProxy<Happened>) -> Self {
            self.with_html(html).with_incognito(true).with_accept_first_mouse(true)
                .with_navigation_handler(|url: String| url.starts_with("about:") || url.starts_with("data:"))
                .with_new_window_req_handler(|_, _| wry::NewWindowResponse::Deny).heard(id, proxy)
        }
        fn heard(self, id: &str, proxy: &EventLoopProxy<Happened>) -> Self {
            let builder = self.with_devtools(false).with_ipc_handler({ let (id, proxy) = (id.to_string(), proxy.clone()); move |request| {
                if let Ok(message) = serde_json::from_str::<Value>(request.body()) { let _ = proxy.send_event(Happened::Page(id.clone(), message)); }
            }});
            #[cfg(target_os = "macos")]
            let builder = { use wry::WebViewBuilderExtDarwin; let (id, proxy) = (id.to_string(), proxy.clone()); builder.with_on_web_content_process_terminate_handler(move || { let _ = proxy.send_event(Happened::Lost(id.clone())); }) };
            builder
        }
    }
}
