//! The windows and what happens in them: one event loop, fed by the runtime's lines, the pages and the clock.
use super::place::{self, Rect};
use super::{system, wire, Kind, Target, There};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::{borrow::Cow, time::{Duration, Instant}};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
use tao::window::{Window, WindowBuilder};
use tao::dpi::{LogicalPosition, LogicalSize, PhysicalPosition, PhysicalSize};
use wry::{http::{Request, Response}, WebContext, WebView, WebViewBuilder};

const LOOK_CSS: &str = include_str!("look.css");
const CARD_PAGE: &str = include_str!("card.html");
/// The page over a whole display that every mark and board on it is drawn in, a group each.
const INK_PAGE: &str = include_str!("ink.html");
/// canvas/ink.js as one script (canvas/ink-page.mjs makes it).
const INK_SCRIPT: &str = include_str!("ink.js");
const FREE_PAGE: &str = include_str!("free.html");
const DISCUSSION_PAGE: &str = include_str!("discussion.html");
const INSIDE: &str = include_str!("inside.html");
const CLEAN: &str = include_str!("clean.js");
const CARD_WIDTH: f64 = 320.0;
const WIDE_WIDTH: f64 = 480.0;
const COMPANY: (f64, f64) = (1100.0, 720.0);
/// How much of the display a discussion takes at most, and where its upper edge is until the person moves it.
const TALK: (f64, f64) = (0.7, 0.14);
/// The strip over a free drawing where whose it is shows up, as in free.html.
const STRIP: f64 = 36.0;
/// How often the windows that marks and drawings belong to are looked at; how often the pointer is, while drawings are up;
/// how often both, while a button is held or the pointer is in a drawing.
const LOOK: Duration = Duration::from_millis(250);
const GLANCE: Duration = Duration::from_millis(100);
const CLOSE: Duration = Duration::from_millis(16);
const IDLE: Duration = Duration::from_secs(60);
/// A window that takes part in this is looked at again once its scrolling or clicking is over.
const SETTLED: f64 = 0.3;
const BEAT: Duration = Duration::from_secs(10);
const ANSWER: Duration = Duration::from_secs(3);
/// So long a drawing may take to come up before it has to answer.
const BUILD: Duration = Duration::from_secs(10);
/// How long after the person pressed or typed in a drawing it may hand in their answer; how often its page may be lost.
const PRESSED: Duration = Duration::from_secs(2);
const LOST: u32 = 2;
/// Drawings that may move at once; one more stops the one that has moved longest.
const MOVING: usize = 4;
/// The share of a processor a drawing that stands still may take.
const RESTING: f64 = 0.10;
/// How long a drawing waits for its window to come back.
const LEFT: Duration = Duration::from_secs(30 * 60);
const FILE_MAX: u64 = 30 * 1024 * 1024;
/// What a company's page may do: its own files and inline code, pictures of its own; nothing from the network.
const RULES: &str = "default-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
/// Where a window's own files are served, as its rules name it and as an address; wry turns linxiq:// into http on Windows.
const OWN: (&str, &str) = if cfg!(windows) { ("http://linxiq.files", "http://linxiq.files/") } else { ("linxiq:", "linxiq://files/") };

/// What a picture is taken for.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum For { Asked, Still }
pub enum Happened {
    Line(Value), Bad(String), Page(String, Value), Lost(String), End,
    /// The window's own walls stand (no network for what runs in it), or why not.
    Walled(String, Result<(), String>),
    Pictured(String, PathBuf, For, bool),
    /// The process a window's page runs in.
    Runs(String, i32),
}
type Files = Arc<Mutex<HashMap<String, PathBuf>>>;

/// Marks and boards are a group in the sheet of their display (In: its id), which has the window.
enum Shown { Company(WebView, Window), Layer(system::Layer), In(String) }
impl Shown {
    fn view(&self) -> Option<&WebView> { match self { Shown::Company(view, _) => Some(view), Shown::Layer(layer) => Some(layer.view()), Shown::In(_) => None } }
    fn layer(&self) -> Option<&system::Layer> { match self { Shown::Layer(layer) => Some(layer), _ => None } }
    fn sheet(&self) -> Option<&str> { match self { Shown::In(sheet) => Some(sheet), _ => None } }
}
/// The window marks or a drawing belong to, as it was when last seen.
struct Anchor { window: i64, rect: Rect, places: Vec<(f64, f64)>, seen: Vec<bool>, stirred: bool, scrolled: bool, asked: Option<Instant>, left: Option<Instant> }
struct Free {
    size: (f64, f64),
    over: bool,
    /// Its size is what it needs (none was given).
    fit: bool,
    drawn: bool,
    hits: Vec<Rect>,
    inside: bool,
    /// When it began to move; none while it stands still.
    moving: Option<Instant>,
    spent: Option<(f64, Instant)>,
}
/// A sheet's: where its page takes the mouse (names that show, the board drawn on), the board the pointer is over, and the
/// one the person draws on with their own pen.
#[derive(Default)]
struct Hand { hits: Vec<Rect>, over: Option<String>, drawing: Option<String> }
/// Whether a page in which something of an Agent's runs still answers.
struct Beat { count: u64, asked: Option<Instant>, next: Instant, missed: bool }
impl Beat {
    fn from(now: Instant) -> Beat { Beat { count: 0, asked: None, next: now + BUILD, missed: false } }
    /// Not asked again before then.
    fn rest(&mut self, until: Instant) { (self.asked, self.missed, self.next) = (None, false, until) }
}
struct Page {
    kind: Kind,
    shown: Shown,
    /// What its page is made of, for when it has to start again.
    html: String,
    /// The page runs and takes content; what came for it before waits.
    up: bool,
    waiting: Vec<Value>,
    data: Value,
    /// Goes with every message of the page, where something else in the same window could speak too.
    key: String,
    files: Files,
    /// The window's walls stand, and what an Agent drew went in (free).
    walled: bool,
    sent: bool,
    process: Option<i32>,
    beat: Beat,
    /// How often its page was lost; the last press of the person's in it, good for one answer, and whether it still lasts.
    lost: u32,
    pressed: Option<Instant>,
    pressing: bool,
    /// A card's height as its page says (logical), a discussion's width too; whether it is on the screen; held by the person.
    height: f64,
    width: f64,
    placed: bool,
    held: Option<((f64, f64), Rect)>,
    /// A discussion's right upper corner: it opens and folds under it.
    corner: Option<(f64, f64)>,
    near: Value,
    until: Option<Instant>,
    anchor: Option<Anchor>,
    free: Option<Free>,
    /// Marks: where a click of the person's is waited for, where their window was then, and since when.
    watch: Value,
    from: (f64, f64),
    since: Instant,
    /// Marks: where their words are, for what comes up beside them.
    words: Vec<Rect>,
    /// Off the screen for now: its window is not there, or a password is being typed.
    away: bool,
    /// A group: where it is, in the system's units; a sheet: its display.
    area: Rect,
    hand: Hand,
}

fn emit(value: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}
fn problem(id: &str, text: impl std::fmt::Display) { emit(json!({ "error": true, "id": id, "text": text.to_string() })) }
/// The page's own function for what is sent to it.
fn heard_by(kind: Kind) -> &'static str { if kind == Kind::Company { "window.linxiq.receive" } else { "hear" } }
fn call(view: Option<&WebView>, function: &str, value: &Value) { if let Some(view) = view { let _ = view.evaluate_script(&format!("{function}({value})")); } }

struct App {
    pages: HashMap<String, Page>,
    context: WebContext,
    data: Option<PathBuf>,
    proxy: EventLoopProxy<Happened>,
    hidden: bool,
    deaf: bool,
    /// A password is being typed, or the system asks for one: cards and drawings are off the screen.
    secret: bool,
    changed: Option<Instant>,
    empty: Instant,
    looked: Instant,
    held: bool,
    made: u64,
}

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
    let now = Instant::now();
    let mut app = App { pages: HashMap::new(), context: WebContext::new(data.clone()), data, proxy, hidden: false, deaf: false, secret: false, changed: None, empty: now, looked: now, held: false, made: 0 };
    events.run(move |event, target, flow| {
        let mut over = false;
        match event {
            Event::NewEvents(tao::event::StartCause::Init) => { system::menu(); emit(json!({ "ready": true })) }
            Event::UserEvent(Happened::Line(line)) => app.line(target, &line),
            Event::UserEvent(Happened::Bad(text)) => emit(json!({ "error": true, "text": text })),
            Event::UserEvent(Happened::Page(id, message)) => app.heard(target, &id, &message),
            // The web control's own process ended (a crash, short of memory): the page starts again and gets its content again.
            Event::UserEvent(Happened::Lost(id)) => if let Some(page) = app.pages.get_mut(&id) {
                (page.up, page.sent) = (false, false);
                page.lost += 1;
                page.beat.rest(Instant::now() + BUILD);
                // What ends its own page each time goes.
                if page.lost > LOST { app.close(target, &id, "stuck") } else if let Some(view) = page.shown.view() { let _ = if page.html.is_empty() { view.reload() } else { view.load_html(&page.html) }; }
            },
            Event::UserEvent(Happened::Walled(id, done)) => match done {
                Ok(()) => { if let Some(page) = app.pages.get_mut(&id) { page.walled = true } app.begin(&id) }
                // Without its walls nothing of an Agent's runs.
                Err(text) => if app.pages.contains_key(&id) { problem(&id, format!("the drawing's sandbox did not come up: {text}")); app.close(target, &id, "stuck") },
            },
            Event::UserEvent(Happened::Pictured(id, file, why, done)) => app.pictured(&id, &file, why, done),
            Event::UserEvent(Happened::Runs(id, process)) => if let Some(page) = app.pages.get_mut(&id) { page.process = Some(process) },
            Event::UserEvent(Happened::End) => over = true,
            Event::WindowEvent { window_id, event, .. } => {
                let Some(id) = app.pages.iter().find(|(_, p)| matches!(&p.shown, Shown::Company(_, w) if w.id() == window_id)).map(|(id, _)| id.clone()) else { return };
                match event {
                    // One that asks first (a program runs in a terminal) is told; pressed once more, it goes.
                    WindowEvent::CloseRequested => match app.pages.get_mut(&id) {
                        Some(page) if page.data["asks"] == true && !page.pressed.is_some_and(|at| at.elapsed() < Duration::from_secs(3)) => {
                            page.pressed = Some(Instant::now());
                            emit(json!({ "from": true, "id": id, "message": { "closing": true } }));
                        }
                        _ => app.close(target, &id, "person"),
                    },
                    WindowEvent::Moved(_) | WindowEvent::Resized(_) => app.changed = Some(Instant::now() + Duration::from_secs(1)),
                    _ => {}
                }
            }
            #[cfg(windows)]
            Event::DeviceEvent { event, .. } => { system::heard(&event); if !matches!(event, tao::event::DeviceEvent::Button { .. }) { return } }
            _ => {}
        }
        let now = Instant::now();
        if app.changed.is_some_and(|at| at <= now) { app.remember() }
        let next = app.tick(target, now);
        if !app.pages.is_empty() { app.empty = now }
        if over || now - app.empty > IDLE { app.remember(); app.clear(); *flow = ControlFlow::Exit; return }
        let next = [app.changed, next, app.pages.is_empty().then(|| app.empty + IDLE + Duration::from_millis(50))].into_iter().flatten().min();
        *flow = next.map_or(ControlFlow::Wait, ControlFlow::WaitUntil);
    });
}

impl App {
    fn line(&mut self, target: &Target, line: &Value) {
        let id = line["id"].as_str().unwrap_or("").to_string();
        if line["hide"].is_boolean() {
            self.hidden = line["hide"] == true;
            for page in self.pages.values() { if let (Kind::Sheet | Kind::Free, Some(layer)) = (page.kind, page.shown.layer()) { layer.hide(self.hidden) } }
            return emit(json!({ "hidden": self.hidden }));
        }
        if line["deaf"].is_boolean() {
            self.deaf = line["deaf"] == true;
            // What an Agent pressed is nobody's answer.
            system::pressed();
            system::pressed_since();
            for page in self.pages.values_mut() {
                if !matches!(page.kind, Kind::Card | Kind::Free | Kind::Discussion) { continue }
                // A drawing takes the mouse again when the pointer is found in it.
                if let Some(free) = &mut page.free { free.inside = false }
                let quiet = self.deaf || page.kind == Kind::Free;
                if let Shown::Layer(layer) = &page.shown { layer.deaf(quiet); call(Some(layer.view()), "deaf", &json!(self.deaf)) }
            }
            // The person's pen waits while an Agent works: the board lets everything through, the keyboard goes back.
            for page in self.pages.values() {
                let (Kind::Sheet, Some(layer)) = (page.kind, page.shown.layer()) else { continue };
                if self.deaf { layer.deaf(true) }
                if page.hand.drawing.is_some() { layer.typing(!self.deaf); if self.deaf { if layer.keyed() { layer.back() } } else if !page.away { layer.front() } }
                call(Some(layer.view()), "deaf", &json!(self.deaf));
            }
            return emit(json!({ "deaf": self.deaf }));
        }
        if id.is_empty() { return emit(json!({ "error": true, "text": "id is missing" })) }
        if let Some(file) = line["picture"].as_str() {
            let Some(layer) = self.layer_of(&id) else { return emit(json!({ "picture": false, "id": id, "file": file })) };
            return layer.picture(&self.proxy, &id, Path::new(file), For::Asked);
        }
        // Development builds only: what a hand would do in the page, and what stands there.
        #[cfg(debug_assertions)]
        if let (Some(code), Some(view)) = (line["script"].as_str(), self.layer_of(&id).map(|l| l.view()).or_else(|| self.pages.get(&id).and_then(|p| p.shown.view()))) {
            let _ = view.evaluate_script_with_callback(code, move |said| emit(json!({ "script": serde_json::from_str::<Value>(&said).unwrap_or(Value::Null), "id": id })));
            return;
        }
        #[cfg(all(debug_assertions, target_os = "macos"))]
        if let (Some(at), Some(layer)) = (line["press"].as_array(), self.layer_of(&id)) {
            layer.press(at[0].as_f64().unwrap_or(0.0), at[1].as_f64().unwrap_or(0.0));
            return emit(json!({ "pressed": true, "id": id, "alpha": layer.state().0, "key": layer.state().1, "active": layer.state().2, "process": self.pages[&id].process, "rect": wire::written(&layer.rect()), "there": layer.state().3 }));
        }
        if line["find"] == true {
            let windows = system::windows();
            let found = wire::named(&line["near"], &windows);
            return emit(json!({ "found": found.is_some(), "id": id, "window": found.map(|w| w.id), "pid": found.map(|w| w.pid), "app": found.map(|w| &w.app), "title": found.map(|w| &w.title), "rect": found.map(|w| wire::written(&w.rect)) }));
        }
        if line["displays"] == true {
            // In pixels as a screenshot of the whole display has them: on a Mac its points times its scale.
            let list: Vec<Value> = system::displays().iter().zip(system::backing()).map(|(s, k)| {
                let pixels = if cfg!(windows) { (s.area.w, s.area.h) } else { (s.area.w * k, s.area.h * k) };
                json!({ "rect": wire::written(&s.area), "pixels": [pixels.0.round(), pixels.1.round()], "scale": k })
            }).collect();
            let at = system::pointer();
            return emit(json!({ "displays": list, "pointer": display_of(&Rect::new(at.0, at.1, 1.0, 1.0)), "id": id }));
        }
        if line["idle"] == true {
            let (idle, locked) = system::idle();
            return emit(json!({ "idle": idle, "locked": locked, "id": id }));
        }
        if line["open"] == true {
            let Some(kind) = wire::kind(&line["kind"]) else { return problem(&id, "unknown kind") };
            if let Err(text) = self.open(target, &id, kind, line) { self.pages.remove(&id); problem(&id, text) }
        } else if line["send"] == true {
            if self.pages.get(&id).is_some_and(|p| p.shown.sheet().is_some()) { return self.tell(&id, "hear", line["message"].clone()) }
            let Some(page) = self.pages.get_mut(&id) else { return problem(&id, "not open") };
            if page.kind == Kind::Free && line["message"].get("data").is_some() { page.data["data"] = line["message"]["data"].clone() }
            if !page.up { page.waiting.push(line["message"].clone()) }
            else { call(page.shown.view(), heard_by(page.kind), &line["message"]) }
        } else if line["move"] == true {
            if let Some(page) = self.pages.get_mut(&id).filter(|p| p.kind == Kind::Card) { page.near = line["near"].clone(); page.placed = false }
            self.place(&id);
        } else if let Some(more) = line["files"].as_object() {
            let Some(page) = self.pages.get(&id) else { return };
            if let Ok(mut files) = page.files.lock() { files.extend(more.iter().filter_map(|(name, path)| Some((name.clone(), PathBuf::from(path.as_str()?))))) }
        } else if line["sure"] == true {
            let marks = self.pages.get_mut(&id).is_some_and(|page| { if let Some(anchor) = &mut page.anchor { anchor.asked = None } page.kind == Kind::Marks });
            if marks { self.tell(&id, "unsure", json!(false)) }
        } else if line["close"] == true { self.close(target, &id, "host") }
        else { problem(&id, "unknown line") }
    }

    /// The window's files as the runtime names them, its page with the look in it and its key.
    fn prepared(&mut self, page: &str, line: &Value) -> (String, String, Files) {
        self.made += 1;
        let key = key();
        let files: HashMap<String, PathBuf> = line["files"].as_object().into_iter().flatten().filter_map(|(name, path)| Some((name.clone(), PathBuf::from(path.as_str()?)))).collect();
        let inside = INSIDE.replace("/*LOOK*/", LOOK_CSS);
        let lines = inside.matches('\n').count();
        let inside = serde_json::to_string(&inside.replace("__LINES__", &lines.to_string())).unwrap_or_default().replace("</", "<\\/");
        let html = page.replace("/*LOOK*/", LOOK_CSS).replace("__INSIDE__", &inside).replace("__OWN_URL__", OWN.1).replace("__OWN__", OWN.0).replace("/*CLEAN*/", CLEAN).replace("__KEY__", &key).replace("/*INK*/", INK_SCRIPT);
        (html, key, Arc::new(Mutex::new(files)))
    }
    /// What a page is told to show: its line, without the paths of its files.
    fn told(page: &Page) -> Value {
        let mut said = page.data.clone();
        if let Some(line) = said.as_object_mut() {
            line.remove("files");
            let names: Vec<String> = page.files.lock().map(|f| f.keys().cloned().collect()).unwrap_or_default();
            line.insert("assets".into(), json!(names));
            if let Some(free) = &page.free { line.insert("over".into(), json!(free.over)); line.insert("fit".into(), json!(free.fit)); }
        }
        said
    }

    fn open(&mut self, target: &Target, id: &str, kind: Kind, line: &Value) -> Result<(), String> {
        if self.pages.get(id).is_some_and(|p| p.kind != kind) { return Err("this id is another kind of window".into()) }
        match kind {
            Kind::Company => self.open_company(target, id, line),
            Kind::Card => {
                let typing = line["ask"].is_string();
                let until = until(line);
                if let Some(page) = self.pages.get_mut(id) {
                    if line["near"] != page.near || line["keep"] != page.data["keep"] || line["spot"] != page.data["spot"] || line["wide"] != page.data["wide"] { page.placed = false }
                    page.near = line["near"].clone();
                    page.data = line.clone();
                    page.until = until;
                    refile(page, line);
                    if let Some(layer) = page.shown.layer() { layer.typing(typing) }
                    if page.up { call(page.shown.view(), "show", &App::told(page)) }
                    return Ok(());
                }
                let (html, key, files) = self.prepared(CARD_PAGE, line);
                let layer = system::Layer::new(target, kind, "灵栖卡片", (CARD_WIDTH, 120.0), typing, WebViewBuilder::new_with_web_context(&mut self.context).small(&html, id, &files, &self.proxy))?;
                system::mind(&layer, &self.proxy, id);
                if self.deaf { layer.deaf(true) }
                let mut made = page(kind, Shown::Layer(layer), line, (html, key), files);
                made.until = until;
                self.pages.insert(id.into(), made);
                Ok(())
            }
            Kind::Discussion => {
                if let Some(page) = self.pages.get_mut(id) {
                    page.data = line.clone();
                    refile(page, line);
                    if page.up { call(page.shown.view(), "show", &App::told(page)) }
                    return Ok(());
                }
                let (html, key, files) = self.prepared(DISCUSSION_PAGE, line);
                let layer = system::Layer::new(target, kind, "灵栖讨论", (260.0, 46.0), true, WebViewBuilder::new_with_web_context(&mut self.context).small(&html, id, &files, &self.proxy))?;
                system::mind(&layer, &self.proxy, id);
                if self.deaf { layer.deaf(true) }
                self.pages.insert(id.into(), page(kind, Shown::Layer(layer), line, (html, key), files));
                Ok(())
            }
            Kind::Marks => self.open_marks(target, id, line),
            Kind::Ink => self.open_ink(target, id, line),
            Kind::Free => self.open_free(target, id, line),
            Kind::Sheet => Err("unknown kind".into()),
        }
    }

    fn open_marks(&mut self, target: &Target, id: &str, line: &Value) -> Result<(), String> {
        let list = wire::marks(line)?;
        let windows = system::windows();
        let places: Vec<(f64, f64)> = list.iter().map(|m| m.at.center()).collect();
        let anchor = match line["window"].as_i64() {
            None => None,
            Some(window) => {
                let seen: Vec<Result<(), String>> = places.iter().zip(&list).map(|(at, m)| if m.shape == place::Shape::Cover { Ok(()) } else { wire::seen(window, *at, &windows) }).collect();
                if let Some(Err(text)) = seen.first().filter(|_| seen.iter().all(Result::is_err)) { return Err(text.clone()) }
                let rect = windows.iter().find(|w| w.id == window).map(|w| w.rect).ok_or("that window is not on the screen now")?;
                Some(Anchor { window, rect, places, seen: seen.iter().map(Result::is_ok).collect(), stirred: false, scrolled: false, asked: None, left: None })
            }
        };
        // What was not found keeps its turn in the list, and takes no room.
        let said: Vec<&Value> = line["marks"].as_array().into_iter().flatten().collect();
        let found: Vec<place::Mark> = list.iter().zip(&said).filter(|(_, said)| said["lost"] != true).map(|(mark, _)| mark.clone()).collect();
        let drawing = place::marks(&found, &self.taken(id), &system::screens()).ok_or("marks: none has a place")?;
        let numbers = |r: &Rect| json!([r.x, r.y, r.w, r.h]);
        let words: Vec<Rect> = drawing.marks.iter().filter_map(|d| d.label).map(|r| Rect::new(r.x * drawing.scale + drawing.window.x, r.y * drawing.scale + drawing.window.y, r.w * drawing.scale, r.h * drawing.scale)).collect();
        let mut drawn = drawing.marks.iter();
        let marks: Vec<Value> = said.iter().map(|said| if said["lost"] == true { json!({ "lost": true }) } else { let d = drawn.next().cloned().unwrap_or_default(); json!({
            "shape": said["shape"], "at": numbers(&d.at), "to": d.to.as_ref().map(numbers), "branch": d.branch.map(|b| b.map(|p| [p.0, p.1])), "box": d.label.as_ref().map(numbers),
            "label": said["label"], "text": said["text"], "n": said["n"], "ground": said["ground"], "ink": said["ink"],
        }) }).collect();
        let until = line["ms"].as_u64().filter(|ms| *ms > 0).map(|ms| Instant::now() + Duration::from_millis(ms));
        let data = json!({ "marks": marks, "color": line["color"], "fresh": !self.pages.contains_key(id) });
        let sheet = self.sheet(target, display_of(&drawing.window))?;
        let old = self.pages.get(id).and_then(|p| p.shown.sheet()).map(str::to_string);
        let page = self.pages.entry(id.into()).or_insert_with(|| page(Kind::Marks, Shown::In(sheet.clone()), &data, Default::default(), Files::default()));
        (page.data, page.until, page.anchor, page.words, page.area, page.shown) = (data, until, anchor, words, drawing.window, Shown::In(sheet.clone()));
        watching(page, line);
        if let Some(old) = old.filter(|old| *old != sheet) { self.leave(target, id, &old) }
        self.put(id);
        Ok(())
    }

    /// A board: over the window it lies on (and with it), or over a whole display.
    fn open_ink(&mut self, target: &Target, id: &str, line: &Value) -> Result<(), String> {
        let (rect, anchor) = match line["window"].as_i64() {
            Some(window) => {
                let rect = system::windows().into_iter().find(|w| w.id == window).map(|w| w.rect).ok_or("that window is not on the screen now")?;
                (rect, Some(Anchor { window, rect, places: Vec::new(), seen: Vec::new(), stirred: false, scrolled: false, asked: None, left: None }))
            }
            None => {
                let displays = system::displays();
                let n = line["screen"].as_u64().unwrap_or(1).max(1) as usize;
                (displays.get(n - 1).or(displays.first()).map(|s| s.area).ok_or("there is no display")?, None)
            }
        };
        // As large as its pixels make it (unit: its pixels a unit of the system's), from the window's upper left: a board
        // does not grow with its window. Over a display it is made smaller to fit a smaller one.
        let rect = match (line["unit"].as_f64().filter(|u| *u > 0.0), pair_of(&line["size"])) {
            (Some(unit), Some((w, h))) if w > 0.0 && h > 0.0 => {
                let (w, h) = (w / unit, h / unit);
                let fit = if anchor.is_none() { (rect.w / w).min(rect.h / h).min(1.0) } else { 1.0 };
                Rect::new(rect.x, rect.y, w * fit, h * fit)
            }
            _ => rect,
        };
        // It stays where it lies unless it is told to lie elsewhere: a window made larger does not make its board larger.
        let moved = self.pages.get(id).is_none_or(|page| page.anchor.as_ref().map(|a| a.window) != anchor.as_ref().map(|a| a.window) || (anchor.is_none() && page.data["screen"] != line["screen"]));
        let old = self.pages.get(id).and_then(|p| p.shown.sheet()).map(str::to_string);
        let sheet = match (&old, moved) { (Some(old), false) => old.clone(), _ => self.sheet(target, match line["window"].as_i64() { Some(_) => display_of(&rect), None => line["screen"].as_u64().unwrap_or(1).max(1) as usize })? };
        let page = self.pages.entry(id.into()).or_insert_with(|| page(Kind::Ink, Shown::In(sheet.clone()), line, Default::default(), Files::default()));
        page.data = line.clone();
        if moved { (page.anchor, page.area, page.shown) = (anchor, rect, Shown::In(sheet.clone())) }
        if let Some(old) = old.filter(|old| *old != sheet) { self.leave(target, id, &old) }
        self.put(id);
        Ok(())
    }

    /// The sheet over display `n` (from 1): one window that every mark and board on it is drawn in, made when there is none.
    fn sheet(&mut self, target: &Target, n: usize) -> Result<String, String> {
        let displays = system::displays();
        let screen = displays.get(n.max(1) - 1).or(displays.first()).copied().ok_or("there is no display")?;
        let id = format!("\u{1}sheet {n}");
        if let Some(sheet) = self.pages.get_mut(&id) {
            // The display has another size now: the sheet takes it, and its groups stay where they are on the screen.
            if sheet.area != screen.area {
                (sheet.area, sheet.data["k"]) = (screen.area, json!(screen.scale));
                if let Some(layer) = sheet.shown.layer() { layer.set_rect(&screen.area) }
                for member in self.members(&id) { self.put(&member) }
            }
            return Ok(id);
        }
        let (html, key, files) = self.prepared(INK_PAGE, &json!({}));
        let layer = system::Layer::new(target, Kind::Sheet, "灵栖画笔", (screen.area.w / screen.scale, screen.area.h / screen.scale), false, WebViewBuilder::new_with_web_context(&mut self.context).small(&html, &id, &files, &self.proxy))?;
        system::mind(&layer, &self.proxy, &id);
        layer.set_rect(&screen.area);
        if self.secret { layer.off(true) }
        let mut made = page(Kind::Sheet, Shown::Layer(layer), &json!({ "k": screen.scale }), (html, key), files);
        (made.area, made.placed, made.away) = (screen.area, true, self.secret);
        self.pages.insert(id.clone(), made);
        Ok(id)
    }
    /// The groups in a sheet.
    fn members(&self, sheet: &str) -> Vec<String> { self.pages.iter().filter(|(_, p)| p.shown.sheet() == Some(sheet)).map(|(id, _)| id.clone()).collect() }
    /// A group into its sheet with all it shows: what is new in it is new once.
    fn put(&mut self, id: &str) {
        let Some(page) = self.pages.get(id) else { return };
        let Some(sheet) = page.shown.sheet() else { return };
        let mut group = if page.kind == Kind::Ink { App::told(page) } else { page.data.clone() };
        group["kind"] = json!(if page.kind == Kind::Ink { "ink" } else { "marks" });
        (group["rect"], group["away"]) = (self.local(sheet, &page.area), json!(page.away));
        if let (Kind::Marks, Some(anchor)) = (page.kind, &page.anchor) { group["seen"] = json!(anchor.seen) }
        let Some(view) = self.pages.get(sheet).filter(|s| s.up).and_then(|s| s.shown.view()) else { return };
        call(Some(view), "at", &json!([id, "put", group]));
        if let Some(page) = self.pages.get_mut(id) { page.data["fresh"] = if page.kind == Kind::Marks { json!(false) } else { json!([]) } }
    }
    /// Something for a group: move (to where it is now), away, seen, unsure, drop.
    fn tell(&self, id: &str, verb: &str, value: Value) {
        let Some(page) = self.pages.get(id) else { return };
        let Some(sheet) = page.shown.sheet() else { return };
        let value = if verb == "move" { self.local(sheet, &page.area) } else { value };
        if let Some(view) = self.pages.get(sheet).filter(|s| s.up).and_then(|s| s.shown.view()) { call(Some(view), "at", &json!([id, verb, value])) }
    }
    /// A rectangle of the system's as its sheet's page has it.
    fn local(&self, sheet: &str, r: &Rect) -> Value {
        let Some(s) = self.pages.get(sheet) else { return json!([0, 0, 0, 0]) };
        let k = s.data["k"].as_f64().filter(|k| *k > 0.0).unwrap_or(1.0);
        json!([(r.x - s.area.x) / k, (r.y - s.area.y) / k, r.w / k, r.h / k])
    }
    /// A group is no longer in `sheet`; a sheet without groups goes.
    fn leave(&mut self, target: &Target, id: &str, sheet: &str) {
        if self.pages.get(sheet).is_some_and(|s| s.hand.drawing.as_deref() == Some(id)) { self.pen(sheet, id, false) }
        call(self.pages.get(sheet).and_then(|s| s.shown.view()), "at", &json!([id, "drop"]));
        if self.members(sheet).is_empty() { self.close(target, sheet, "empty") }
    }
    /// The window a page is drawn in: its own, or its sheet's.
    fn layer_of(&self, id: &str) -> Option<&system::Layer> {
        let page = self.pages.get(id)?;
        page.shown.layer().or_else(|| self.pages.get(page.shown.sheet()?)?.shown.layer())
    }

    fn open_free(&mut self, target: &Target, id: &str, line: &Value) -> Result<(), String> {
        let size = &line["size"];
        let over = matches!(size.as_str(), Some("screen" | "all"));
        let given = size.as_array().filter(|s| s.len() == 2).and_then(|s| Some((s[0].as_f64()?.clamp(24.0, 8000.0), s[1].as_f64()?.clamp(24.0, 8000.0))));
        let anchor = line["window"].as_i64().and_then(|window| system::windows().into_iter().find(|w| w.id == window)).map(|w| Anchor { window: w.id, rect: w.rect, places: Vec::new(), seen: Vec::new(), stirred: false, scrolled: false, asked: None, left: None });
        let free = Free { size: given.unwrap_or((360.0, 240.0)), over, fit: !over && given.is_none(), drawn: false, hits: Vec::new(), inside: false, moving: None, spent: None };
        let until = until(line);
        if let Some(page) = self.pages.get_mut(id) {
            let same = ["at", "spot", "beside", "near", "window"].iter().all(|k| line[*k] == page.data[*k]);
            let inside = page.free.as_ref().is_some_and(|f| f.inside);
            page.sent = false;
            if !same || over { page.placed = false }
            page.data = line.clone(); page.near = line["near"].clone(); page.until = until; page.anchor = anchor;
            page.free = Some(Free { inside, ..free });
            refile(page, line);
            self.begin(id);
            return Ok(());
        }
        let (html, key, files) = self.prepared(FREE_PAGE, line);
        let layer = system::Layer::new(target, Kind::Free, "灵栖的画", (free.size.0, free.size.1 + STRIP), false, WebViewBuilder::new_with_web_context(&mut self.context).small(&html, id, &files, &self.proxy))?;
        system::mind(&layer, &self.proxy, id);
        let mut made = page(Kind::Free, Shown::Layer(layer), line, (html, key), files);
        (made.until, made.anchor, made.free) = (until, anchor, Some(free));
        self.pages.insert(id.into(), made);
        self.wall(id);
        Ok(())
    }
    /// What the rules of a page do not hold back is held back by its window; nothing of an Agent's goes in before that stands.
    fn wall(&self, id: &str) {
        if let Some(layer) = self.pages.get(id).and_then(|p| p.shown.layer()) { system::wall(layer, &self.proxy, id, self.data.as_deref()) }
    }
    /// What an Agent drew goes into its page once both are ready for it.
    fn begin(&mut self, id: &str) {
        let Some(page) = self.pages.get_mut(id) else { return };
        if !page.up || !page.walled || page.sent { return }
        page.sent = true;
        page.beat.rest(Instant::now() + BUILD);
        // Known before anything of an Agent's runs there: a page that hangs while it loads ends with its process, too.
        if let Some(layer) = page.shown.layer() { layer.process(&self.proxy, id) }
        let said = App::told(page);
        call(page.shown.view(), "show", &said);
        for said in page.waiting.drain(..) { call(page.shown.view(), "hear", &said) }
        if self.deaf { call(page.shown.view(), "deaf", &json!(true)) }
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
        let view = system::walls(WebViewBuilder::new_with_web_context(&mut self.context))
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
        self.pages.insert(id.into(), page(Kind::Company, Shown::Company(view, window), line, Default::default(), Files::default()));
        Ok(())
    }

    /// What a page says. Company: { ready } once, then whatever it sends; a card: { up } | { h } (its height) | { button, index } |
    /// { text } | { close } | { drag }; the others as their files say. All but the company's carry their window's key.
    fn heard(&mut self, target: &Target, id: &str, message: &Value) {
        let deaf = self.deaf;
        // The press an answer came from may not have been seen yet.
        if message["value"].is_string() || message["pressed"] == true { let held = system::pressed(); self.hover(held); }
        let Some(page) = self.pages.get_mut(id) else { return };
        if page.kind != Kind::Company && message["key"].as_str() != Some(page.key.as_str()) { return }
        if message[if page.kind == Kind::Company { "ready" } else { "up" }] == true {
            page.up = true;
            if page.kind == Kind::Free { return self.begin(id) }
            if page.kind == Kind::Sheet { for member in self.members(id) { self.put(&member) } return }
            let view = page.shown.view();
            if page.kind != Kind::Company { call(view, "show", &App::told(page)) }
            for said in page.waiting.drain(..) { call(view, heard_by(page.kind), &said) }
            if matches!(page.kind, Kind::Card | Kind::Discussion) && deaf { call(view, "deaf", &json!(true)) }
            if page.kind == Kind::Company { emit(self.up(id)) }
            return;
        }
        match page.kind {
            Kind::Company => emit(json!({ "from": true, "id": id, "message": message })),
            Kind::Sheet => if let Some(group) = message["drawn"].as_str() {
                if let Some(layer) = page.shown.layer() { if self.hidden { layer.hide(true) } if !page.away { layer.show() } }
                if self.pages.get(group).is_some_and(|p| p.shown.sheet() == Some(id)) {
                    let mut ready = self.up(group);
                    if message["boxes"].is_object() { ready["boxes"] = message["boxes"].clone() }
                    emit(ready);
                    // The person's own board, from linxiq's tray: their pen is on it at once.
                    let group = group.to_string();
                    if self.pages.get_mut(&group).is_some_and(|p| std::mem::take(&mut p.data["pen"]) == true) && !self.deaf { self.pen(id, &group, true) }
                }
            }
            else if let Some(hits) = message["hits"].as_array() { page.hand.hits = hits.iter().filter_map(wire::rect).collect(); self.hover(false); }
            // The person asks for their pen on a board: only if they have just pressed there. Done with it, at any time.
            else if let (Some(group), Some(on)) = (message["pen"].as_str(), message["on"].as_bool()) {
                let group = group.to_string();
                if !on { self.pen(id, &group, false) } else if !deaf && page.meant() && self.pages.get(&group).is_some_and(|p| p.shown.sheet() == Some(id) && p.kind == Kind::Ink && !p.away) { self.pen(id, &group, true) }
            }
            // For a group: its answer to what it was sent (a board's picture); what the person drew there, only while their pen
            // is on it; what they pressed on its name, only if they have just pressed.
            else if let (Some(group), true) = (message["to"].as_str(), message["message"].is_object()) {
                let said = &message["message"];
                let theirs = ["add", "erase", "last", "undo", "redo", "clear", "forget", "done"].iter().any(|k| !said[*k].is_null());
                let pressed = said["reply"] == true || said["close"] == true;
                let ok = if theirs { !deaf && page.hand.drawing.as_deref() == Some(group) } else if pressed { !deaf && page.meant() } else { said["picture"].is_number() || said["replayed"] == true };
                if ok && self.pages.get(group).is_some_and(|p| p.shown.sheet() == Some(id)) { emit(json!({ "from": true, "id": group, "message": said })) }
            },
            Kind::Marks | Kind::Ink => {}
            Kind::Card => if let Some(h) = message["h"].as_f64() {
                page.height = h.clamp(40.0, 2000.0);
                self.place(id);
                emit(self.up(id));
            }
            else if let Some(url) = message["link"].as_str() { if !deaf { outside(id, url) } }
            // Only the person's own hand: nothing counts while an Agent's input is under way.
            else if deaf {}
            else if let Some(step) = message["drag"].as_str() { self.drag(id, step) }
            else if message["close"] == true { self.close(target, id, "person") }
            else if message["button"].is_string() || message["text"].is_string() || message["refuse"] == true || message["reply"] == true { emit(json!({ "from": true, "id": id, "message": spoken(message) })) },
            Kind::Free => self.drawn(target, id, message),
            Kind::Discussion => if let Some((w, h)) = message["size"].as_array().and_then(|s| Some((s.first()?.as_f64()?, s.get(1)?.as_f64()?))) {
                (page.width, page.height) = (w.clamp(40.0, 800.0), h.clamp(30.0, 4000.0));
                self.place_talk(id);
                emit(self.up(id));
            }
            else if let Some(url) = message["link"].as_str() { if !deaf { outside(id, url) } }
            // Only the person's own hand, as on a card.
            else if deaf {}
            else if let Some(step) = message["drag"].as_str() { self.drag(id, step) }
            else if message["front"] == true { if let Some(layer) = page.shown.layer() { if !page.away { layer.front() } } }
            else if message["back"] == true { if let Some(layer) = page.shown.layer() { if layer.keyed() { layer.back() } } }
            else if message["close"] == true { self.close(target, id, "person") }
            else if message["say"].is_string() || message["name"].is_string() { emit(json!({ "from": true, "id": id, "message": spoken(message) })) },
        }
    }

    /// What a free drawing's own page says (free.html).
    fn drawn(&mut self, target: &Target, id: &str, message: &Value) {
        let (deaf, hidden) = (self.deaf, self.hidden);
        let Some(page) = self.pages.get_mut(id) else { return };
        let Some(free) = page.free.as_mut() else { return };
        if message["drawn"] == true {
            free.drawn = true; free.moving.get_or_insert_with(Instant::now); page.beat.rest(Instant::now() + BEAT);
            self.place_free(id);
            if let Some(page) = self.pages.get_mut(id) {
                if self.secret { page.away = true }
                if let Some(layer) = page.shown.layer() { if hidden { layer.hide(true) } if !page.away { layer.show() } }
            }
            self.hold_back(id);
            emit(self.up(id));
        } else if let Some(fit) = message["fit"].as_array() {
            if !free.fit { return }
            free.size = (fit[0].as_f64().unwrap_or(0.0).clamp(24.0, 4000.0), (fit[1].as_f64().unwrap_or(0.0) - STRIP).clamp(24.0, 4000.0));
            if page.placed { self.place_free(id) }
        } else if let Some(hits) = message["hits"].as_array() {
            free.hits = hits.iter().filter_map(wire::rect).collect();
            let keys = message["keys"] == true;
            if let Some(layer) = page.shown.layer() { layer.typing(keys) }
        } else if let Some(still) = message["still"].as_bool() {
            free.moving = (!still).then(Instant::now); free.spent = None;
            if !still { self.hold_back(id) }
        } else if message["pong"].as_u64() == Some(page.beat.count) { page.beat.rest(Instant::now() + BEAT) }
        else if let Some(errors) = message["errors"].as_array() { emit(json!({ "errors": errors, "id": id })) }
        // How it came out (inside.html), and that it was stopped for what it spent while it stood still (beat): for its Agent.
        else if message["report"].is_object() { emit(json!({ "report": message["report"], "id": id })) }
        else if message["frozen"] == true { emit(json!({ "frozen": true, "id": id })) }
        else if let Some(name) = message["want"].as_str() { let name = name.to_string(); self.give(id, &name) }
        else if message["state"].is_string() { emit(json!({ "from": true, "id": id, "message": spoken(message) })) }
        else if deaf {}
        else if let Some(step) = message["drag"].as_str() { self.drag(id, step) }
        else if message["close"] == true { self.close(target, id, "person") }
        // Its page may say so by itself; that a hand was there is known here.
        else if message["value"].is_string() && !page.meant() { call(page.shown.view(), "refused", &json!(true)) }
        else if message["value"].is_string() || message["pin"].is_boolean() || message["refuse"] == true || message["reply"] == true { emit(json!({ "from": true, "id": id, "message": spoken(message) })) }
    }

    /// A file of the window's own, asked for by name: to its page, as base64.
    fn give(&self, id: &str, name: &str) {
        let Some(page) = self.pages.get(id) else { return };
        let file = page.files.lock().ok().and_then(|files| files.get(name).cloned());
        let read = file.filter(|f| f.metadata().is_ok_and(|m| m.len() <= FILE_MAX)).and_then(|f| Some((std::fs::read(&f).ok()?, wire::content_type(&f))));
        let said = match read { Some((bytes, kind)) => json!({ "name": name, "type": kind, "data": wire::base64(&bytes) }), None => json!({ "name": name }) };
        call(page.shown.view(), "given", &said);
    }

    /// Not more than a few drawings move at once: the one that has moved longest stops.
    fn hold_back(&mut self, newest: &str) {
        let mut moving: Vec<(Instant, &String)> = self.pages.iter().filter_map(|(id, p)| Some((p.free.as_ref()?.moving?, id))).filter(|(_, id)| id.as_str() != newest).collect();
        if moving.len() < MOVING { return }
        moving.sort();
        for (_, id) in &moving[..moving.len() + 1 - MOVING] { call(self.pages[*id].shown.view(), "stop", &json!(true)) }
    }

    fn up(&self, id: &str) -> Value {
        let Some(page) = self.pages.get(id) else { return json!(null) };
        match &page.shown {
            Shown::Company(_, window) => json!({ "ready": true, "id": id, "window": system::company_number(window), "rect": wire::written(&system::company_rect(window)) }),
            Shown::Layer(layer) => json!({ "ready": true, "id": id, "window": layer.number(), "rect": wire::written(&layer.rect()) }),
            Shown::In(sheet) => json!({ "ready": true, "id": id, "window": self.pages.get(sheet).and_then(|s| s.shown.layer()).map(|l| l.number()), "rect": wire::written(&page.area) }),
        }
    }

    /// Where the cards and drawings on the screen are, and the words of marks, but `id`'s. A drawing over the whole display takes no place.
    fn taken(&self, id: &str) -> Vec<Rect> {
        self.pages.iter().filter(|(other, p)| other.as_str() != id && matches!(p.kind, Kind::Card | Kind::Free | Kind::Discussion) && p.placed && !p.free.as_ref().is_some_and(|f| f.over))
            .filter_map(|(_, p)| p.shown.layer().map(|layer| layer.rect()))
            .chain(self.pages.iter().filter(|(other, p)| other.as_str() != id && !p.away).flat_map(|(_, p)| p.words.iter().copied())).collect()
    }

    /// A card to its place: a new one beside its window; one already there stays and only takes its new height.
    fn place(&mut self, id: &str) {
        let taken = self.taken(id);
        let screens = system::screens();
        let secret = self.secret;
        let Some(page) = self.pages.get_mut(id) else { return };
        let Shown::Layer(layer) = &page.shown else { return };
        if page.height <= 0.0 { return }
        let width = if page.data["wide"] == true { WIDE_WIDTH } else { CARD_WIDTH };
        let rect = if page.placed {
            let at = layer.rect();
            let Some(screen) = place::screen_of(&screens, &at) else { return };
            let h = (page.height * screen.scale).min(screen.area.h * 0.8).round();
            if h == at.h { return }
            Rect::new(at.x, at.y, (width * screen.scale).round(), h).inside(&screen.area, 4.0)
        } else if let Some(spot) = pair(&page.data["spot"]) {
            let Some(screen) = screens.iter().find(|s| s.area.holds(system::pointer())).or(screens.first()) else { return };
            place::spot((width, page.height.min(screen.area.h / screen.scale * 0.8)), spot, &taken, screen)
        } else {
            let keep: Vec<Rect> = page.data["keep"].as_array().into_iter().flatten().filter_map(wire::rect).collect();
            let beside = wire::rect(&page.near["rect"]).or_else(|| wire::choose(&page.near, &system::windows()).map(|w| w.rect));
            place::note((width, page.height), beside, &keep, &taken, &screens)
        };
        layer.set_rect(&rect);
        if !page.placed { page.placed = true; if secret { page.away = true } else { layer.show() } }
    }

    /// A discussion to its place: at the right edge, or where the person moved one; folded or open, its right upper corner stays.
    fn place_talk(&mut self, id: &str) {
        let others: Vec<Rect> = self.pages.iter().filter(|(other, p)| other.as_str() != id && p.kind == Kind::Discussion && p.placed).filter_map(|(_, p)| p.shown.layer().map(|layer| layer.rect())).collect();
        let (screens, secret, kept) = (system::screens(), self.secret, pair_of(&self.places()["discussion"]));
        let Some(page) = self.pages.get_mut(id) else { return };
        let Shown::Layer(layer) = &page.shown else { return };
        let kept = kept.filter(|at| screens.iter().any(|s| s.area.holds((at.0 - 20.0 * s.scale, at.1 + 10.0 * s.scale))));
        let Some(screen) = (match page.corner.or(kept) { Some(at) => screens.iter().find(|s| s.area.holds((at.0 - 1.0, at.1 + 1.0))), None => screens.iter().find(|s| s.area.holds(system::pointer())) }).or(screens.first()) else { return };
        let (area, k) = (screen.area, screen.scale);
        let (w, h) = ((page.width * k).round(), (page.height * k).min(area.h * TALK.0).round());
        let corner = page.corner.unwrap_or_else(|| {
            let mut at = kept.unwrap_or((area.right() - 16.0 * k, area.y + (area.h * TALK.1).round()));
            // Under those that are there already.
            while let Some(other) = others.iter().find(|o| o.shared(&Rect::new(at.0 - w, at.1, w, h)) > 0.0) { let next = other.bottom() + 12.0 * k; if next + 46.0 * k > area.bottom() { break } at.1 = next }
            at
        });
        page.corner = Some(corner);
        layer.set_rect(&Rect::new(corner.0 - w, corner.1, w, h).inside(&area, 4.0));
        if !page.placed { page.placed = true; if secret { page.away = true } else { layer.show() } }
    }

    /// A drawing to its place: where it was put, beside what it is about, at a spot of the display, or beside the window in front.
    fn place_free(&mut self, id: &str) {
        let taken = self.taken(id);
        let (screens, displays) = (system::screens(), system::displays());
        let Some(page) = self.pages.get_mut(id) else { return };
        let (Shown::Layer(layer), Some(free)) = (&page.shown, page.free.as_ref()) else { return };
        let (w, h) = (free.size.0, free.size.1 + if free.over { 0.0 } else { STRIP });
        let line = &page.data;
        let rect = if free.over {
            let Some(first) = displays.iter().find(|s| s.area.holds(wire::rect(&line["at"]).map_or_else(system::pointer, |r| r.center()))).or(displays.first()) else { return };
            if line["size"] == "all" { displays.iter().fold(first.area, |all, s| all.with(&s.area)) } else { first.area }
        } else if page.placed {
            let at = layer.rect();
            let Some(screen) = place::screen_of(&screens, &at) else { return };
            Rect::new(at.x, at.y, (w * screen.scale).round().min(screen.area.w), (h * screen.scale).round().min(screen.area.h)).inside(&screen.area, 0.0)
        } else if let Some(at) = wire::rect(&line["at"]) {
            // Where the Agent put it, to the point: also half over the display's edge.
            let k = place::screen_of(&displays, &at).map_or(1.0, |s| s.scale);
            let (w, h) = (if at.w > 0.0 { at.w } else { w * k }, if at.h > 0.0 { at.h + STRIP * k } else { h * k });
            Rect::new(at.x.round(), (at.y - STRIP * k).round(), w.round(), h.round())
        } else if let Some(beside) = wire::rect(&line["beside"]) {
            place::note((w, h), Some(beside), &[beside], &taken, &screens)
        } else if let Some(spot) = pair(&line["spot"]) {
            let Some(screen) = screens.iter().find(|s| s.area.holds(system::pointer())).or(screens.first()) else { return };
            place::spot((w, h), spot, &taken, screen)
        } else {
            let keep: Vec<Rect> = line["keep"].as_array().into_iter().flatten().filter_map(wire::rect).collect();
            place::note((w, h), wire::choose(&page.near, &system::windows()).map(|w| w.rect), &keep, &taken, &screens)
        };
        layer.set_rect(&rect);
        page.placed = true;
    }

    fn drag(&mut self, id: &str, step: &str) {
        let Some(page) = self.pages.get_mut(id) else { return };
        let Shown::Layer(layer) = &page.shown else { return };
        let at = system::pointer();
        match (step, &page.held) {
            ("start", _) => page.held = Some((at, layer.rect())),
            ("move", Some((from, rect))) => layer.set_rect(&Rect::new(rect.x + at.0 - from.0, rect.y + at.1 - from.1, rect.w, rect.h)),
            _ => {
                let moved = page.held.take().is_some_and(|(from, _)| (from.0 - at.0).abs() + (from.1 - at.1).abs() > 4.0);
                if page.kind == Kind::Discussion && moved {
                    let rect = layer.rect();
                    page.corner = Some((rect.right(), rect.y));
                    self.kept("discussion", json!([rect.right(), rect.y]));
                }
            }
        }
    }

    fn close(&mut self, target: &Target, id: &str, by: &str) {
        if self.pages.get(id).is_some_and(|p| p.kind == Kind::Company) { self.remember() }
        // A sheet that goes takes its groups with it; it is linxiq-pages' own, and goes unsaid.
        if self.pages.get(id).is_some_and(|p| p.kind == Kind::Sheet) { for member in self.members(id) { self.close(target, &member, by) } }
        let Some(page) = self.pages.remove(id) else { return };
        let (kind, sheet) = (page.kind, page.shown.sheet().map(str::to_string));
        self.gone(page);
        if let Some(sheet) = sheet { self.leave(target, id, &sheet) }
        if kind == Kind::Company && !self.pages.values().any(|p| p.kind == Kind::Company) { system::in_dock(target, false) }
        if kind != Kind::Sheet { emit(json!({ "closed": true, "id": id, "by": by })) }
    }
    fn clear(&mut self) { while let Some(id) = self.pages.keys().next().cloned() { if let Some(page) = self.pages.remove(&id) { self.gone(page) } } }
    /// The window goes. What an Agent drew may still run when its window is closed (a page that never ends does, on both
    /// systems): its process goes with it, unless another window's page runs there too.
    fn gone(&self, page: Page) {
        let process = page.process.filter(|process| self.pages.values().all(|other| other.process != Some(*process)));
        drop(page);
        if let Some(process) = process { system::end(process) }
    }

    /// Looks after what is on the screen; → when to look again.
    fn tick(&mut self, target: &Target, now: Instant) -> Option<Instant> {
        let mut next: Option<Instant> = None;
        let mut soon = |at: Instant| next = Some(next.map_or(at, |n| n.min(at)));
        for id in self.pages.iter().filter(|(_, p)| p.until.is_some_and(|at| at <= now)).map(|(id, _)| id.clone()).collect::<Vec<_>>() { self.close(target, &id, "time") }
        for page in self.pages.values() { if let Some(at) = page.until { soon(at) } }
        let anchored = self.pages.values().any(|p| p.anchor.is_some());
        let drawings = self.pages.values().any(|p| p.free.as_ref().is_some_and(|f| f.drawn) || p.kind == Kind::Ink && !p.away && matches!(p.shown, Shown::In(_)));
        // Something of an Agent's runs, or is about to.
        let runs = self.pages.values().any(|p| p.sent);
        let shown = self.pages.values().any(|p| p.kind != Kind::Company);
        system::listen(target, anchored);
        if !shown { self.held = false; return next }

        let held = (anchored || drawings) && system::pressed();
        let followed = held || self.held;
        self.held = held;
        let look = now - self.looked >= LOOK;
        if look { self.looked = now; self.secrets() }
        if anchored && (look || followed) { self.follow(target, look) }
        self.watched(now);
        let inside = drawings && self.hover(held);
        if runs && look { self.beat(target, now) }
        soon(if held && anchored || inside { now + CLOSE } else if drawings || anchored { now + GLANCE } else { self.looked + LOOK });
        next
    }

    /// A password is being typed: cards and drawings wait off the screen.
    fn secrets(&mut self) {
        let now = system::secret();
        if now == self.secret { return }
        self.secret = now;
        for page in self.pages.values_mut() {
            if !matches!(page.kind, Kind::Card | Kind::Sheet | Kind::Free | Kind::Discussion) || !page.placed { continue }
            let there = page.anchor.as_ref().is_none_or(|a| a.window == 0 || matches!(system::window(a.window), There::Here(_)));
            let off = now || !there;
            if off != page.away { page.away = off; if let Shown::Layer(layer) = &page.shown { layer.off(off) } }
        }
        // A password is typed: nobody's pen stays on.
        if now {
            let drawn: Vec<(String, String)> = self.pages.iter().filter_map(|(id, p)| Some((id.clone(), p.hand.drawing.clone()?))).collect();
            for (sheet, group) in drawn { self.pen(&sheet, &group, false) }
        }
    }

    /// Marks and drawings go with the window they are in.
    fn follow(&mut self, target: &Target, whole: bool) {
        let windows = if whole { system::windows() } else { Vec::new() };
        let stirred = if whole { system::stirred() } else { f64::INFINITY };
        let mut ended = Vec::new();
        // What their sheets are told once all have been looked at; groups that moved.
        let mut told: Vec<(String, &str, Value)> = Vec::new();
        let mut moved = Vec::new();
        for (id, page) in self.pages.iter_mut() {
            let Some(anchor) = &mut page.anchor else { continue };
            let layer = page.shown.layer();
            if layer.is_none() && page.shown.sheet().is_none() { continue }
            let mut say = |verb: &'static str, value: Value| told.push((id.clone(), verb, value));
            let there = match windows.iter().find(|w| w.id == anchor.window) { Some(w) => There::Here(w.clone()), None => system::window(anchor.window) };
            let on = match there {
                There::Gone => { ended.push(id.clone()); continue }
                // Some programs keep a window they have closed: not waited for for ever.
                There::Away => { if anchor.left.get_or_insert_with(Instant::now).elapsed() > LEFT { ended.push(id.clone()) } false }
                There::Here(win) => {
                    anchor.left = None;
                    let (dx, dy) = (win.rect.x - anchor.rect.x, win.rect.y - anchor.rect.y);
                    let resized = (win.rect.w - anchor.rect.w).abs() > 1.0 || (win.rect.h - anchor.rect.h).abs() > 1.0;
                    if (dx, dy) != (0.0, 0.0) {
                        match layer {
                            Some(layer) => { let r = layer.rect(); layer.set_rect(&Rect::new(r.x + dx, r.y + dy, r.w, r.h)) }
                            None => { page.area = Rect::new(page.area.x + dx, page.area.y + dy, page.area.w, page.area.h); moved.push(id.clone()) }
                        }
                        for p in &mut anchor.places { *p = (p.0 + dx, p.1 + dy) }
                        for r in &mut page.words { *r = Rect::new(r.x + dx, r.y + dy, r.w, r.h) }
                    }
                    if resized { (anchor.stirred, anchor.scrolled) = (true, true); if page.kind == Kind::Marks { say("unsure", json!(true)) } }
                    anchor.rect = win.rect;
                    // A board stays as it was drawn: nothing on it is about a place that can scroll away.
                    if whole && page.kind != Kind::Ink {
                        // Scrolled or clicked in: what is in it may have moved; asked about once that is over.
                        if stirred < LOOK.as_secs_f64() && windows.iter().find(|w| w.rect.w >= 160.0).is_some_and(|front| front.id == anchor.window) && !anchor.stirred {
                            anchor.stirred = true;
                            if page.kind == Kind::Marks { say("unsure", json!(true)) }
                        }
                        anchor.scrolled |= anchor.stirred && system::scrolled() < LOOK.as_secs_f64();
                        if anchor.stirred && !resized && stirred > SETTLED && !self.held {
                            emit(json!({ "touched": true, "id": id, "scrolled": anchor.scrolled }));
                            (anchor.stirred, anchor.scrolled, anchor.asked) = (false, false, Some(Instant::now()));
                        }
                        // No answer: they stay as they are.
                        if anchor.asked.is_some_and(|at| at.elapsed() > ANSWER) { anchor.asked = None; if page.kind == Kind::Marks { say("unsure", json!(false)) } }
                        if page.kind == Kind::Marks {
                            let seen: Vec<bool> = anchor.places.iter().zip(page.data["marks"].as_array().into_iter().flatten()).map(|(at, mark)| mark["shape"] == "cover" || wire::seen(anchor.window, *at, &windows).is_ok()).collect();
                            if seen != anchor.seen { anchor.seen = seen; say("seen", json!(anchor.seen)) }
                        }
                    }
                    true
                }
            };
            // A password is being typed: a sheet goes off as a whole (secrets()).
            let off = !on || self.secret && page.kind == Kind::Free;
            if off != page.away { page.away = off; match layer { Some(layer) => layer.off(off), None => say("away", json!(off)) } }
        }
        for (id, verb, value) in told { self.tell(&id, verb, value) }
        for id in moved {
            // Gone over to another display: into that one's sheet.
            let Some((sheet, center)) = self.pages.get(&id).and_then(|p| Some((p.shown.sheet()?.to_string(), p.area.center()))) else { continue };
            if self.pages.get(&sheet).is_some_and(|s| s.area.holds(center)) { self.tell(&id, "move", Value::Null); continue }
            let Some(area) = self.pages.get(&id).map(|p| p.area) else { continue };
            let Ok(other) = self.sheet(target, display_of(&area)) else { self.tell(&id, "move", Value::Null); continue };
            if other == sheet { self.tell(&id, "move", Value::Null); continue }
            if let Some(page) = self.pages.get_mut(&id) { page.shown = Shown::In(other) }
            self.leave(target, &id, &sheet);
            self.put(&id);
        }
        for id in ended { self.close(target, &id, "gone") }
    }

    /// The person clicked where a mark asks them to (a lesson goes on).
    fn watched(&mut self, now: Instant) {
        let at = system::pointer();
        let ago = system::clicked();
        for (id, page) in self.pages.iter_mut() {
            let Some(rect) = wire::rect(&page.watch) else { continue };
            let since = (now - page.since).as_secs_f64();
            if self.deaf || ago >= since { continue }
            page.since = now;
            let shift = page.anchor.as_ref().map_or((0.0, 0.0), |a| (a.rect.x - page.from.0, a.rect.y - page.from.1));
            if Rect::new(rect.x + shift.0, rect.y + shift.1, rect.w, rect.h).grown(6.0).holds(at) { page.watch = Value::Null; emit(json!({ "from": true, "id": id, "message": { "hit": true } })) }
        }
    }

    /// Where the pointer is: a drawing takes the mouse only where it can be pressed, and shows whose it is while the pointer
    /// is over it. → whether the pointer is in one.
    fn hover(&mut self, held: bool) -> bool {
        // An Agent's input goes past everything; a press that began in a drawing stays its own until it ends.
        let (clicked, typed) = system::pressed_since();
        if self.deaf { for page in self.pages.values_mut() { (page.pressed, page.pressing) = (None, false) } return false }
        let at = system::pointer();
        let mut any = false;
        let now = Instant::now();
        for page in self.pages.values_mut() {
            if typed && page.shown.layer().is_some_and(|layer| layer.keyed()) { page.pressed = Some(now) }
            if page.pressing { if held { page.pressed = Some(now) } else { page.pressing = false } }
            let (Some(free), Shown::Layer(layer)) = (&mut page.free, &page.shown) else { continue };
            if !free.drawn || page.away { continue }
            let rect = layer.rect();
            let inside = rect.holds(at);
            any |= inside || page.held.is_some();
            if inside != free.inside { free.inside = inside; call(Some(layer.view()), "near", &json!(inside)) }
            if held && !clicked { continue }
            let k = if free.over { place::screen_of(&system::displays(), &rect).map_or(1.0, |s| s.scale) } else { place::screen_of(&system::screens(), &rect).map_or(1.0, |s| s.scale) };
            let local = ((at.0 - rect.x) / k, (at.1 - rect.y) / k);
            let on = inside && free.hits.iter().any(|r| r.grown(2.0).holds(local));
            if clicked && on { (page.pressed, page.pressing) = (Some(now), true) }
            if !held { layer.deaf(!on) }
        }
        // Sheets: a board's name shows while the pointer is over the board; the page takes the mouse only where it says.
        let sheets: Vec<String> = self.pages.iter().filter(|(_, p)| p.kind == Kind::Sheet && p.up && !p.away).map(|(id, _)| id.clone()).collect();
        for sheet in sheets {
            let over = self.members(&sheet).into_iter().rfind(|m| self.pages.get(m).is_some_and(|p| p.kind == Kind::Ink && !p.away && p.data["unseen"] != true && p.area.holds(at)));
            let Some(page) = self.pages.get_mut(&sheet) else { continue };
            if typed && page.shown.layer().is_some_and(|layer| layer.keyed()) { page.pressed = Some(now) }
            let old = (page.hand.over != over).then(|| std::mem::replace(&mut page.hand.over, over.clone()));
            let k = page.data["k"].as_f64().filter(|k| *k > 0.0).unwrap_or(1.0);
            let local = ((at.0 - page.area.x) / k, (at.1 - page.area.y) / k);
            let on = page.area.holds(at) && page.hand.hits.iter().any(|r| r.grown(2.0).holds(local));
            if clicked && on { (page.pressed, page.pressing) = (Some(now), true) }
            any |= on;
            let Some(layer) = page.shown.layer() else { continue };
            if let Some(old) = old {
                if let Some(old) = old { call(Some(layer.view()), "at", &json!([old, "near", false])) }
                if let Some(new) = &over { call(Some(layer.view()), "at", &json!([new, "near", true])) }
            }
            if !held { layer.deaf(!on) }
        }
        any
    }

    /// The person's pen on a board of a sheet, or no more: while it is on, the sheet takes the keyboard (the board's mouse is
    /// in what its page says it takes); after, the keyboard goes back where it was. Its page and its Agent hear of it.
    fn pen(&mut self, sheet: &str, group: &str, on: bool) {
        let deaf = self.deaf;
        let Some(page) = self.pages.get_mut(sheet) else { return };
        let was = page.hand.drawing.clone();
        if on == (was.as_deref() == Some(group)) { return }
        page.hand.drawing = on.then(|| group.to_string());
        let view = page.shown.view();
        if let Some(old) = was.as_ref().filter(|old| on && old.as_str() != group) { call(view, "at", &json!([old, "pen", false])); emit(json!({ "from": true, "id": old, "message": { "pen": false } })) }
        call(view, "at", &json!([group, "pen", on]));
        if let Some(layer) = page.shown.layer() {
            layer.typing(on && !deaf);
            if on && !deaf { layer.deaf(false); layer.front() } else if !on && layer.keyed() { layer.back() }
        }
        emit(json!({ "from": true, "id": group, "message": { "pen": on } }));
        self.hover(false);
    }

    /// Whether each drawing still answers, and that one that stands still takes no time of the processor.
    fn beat(&mut self, target: &Target, now: Instant) {
        let resting = system::saving() || system::idle().1;
        let mut stuck = Vec::new();
        let mut burning = Vec::new();
        for (id, page) in self.pages.iter_mut() {
            if !page.sent { continue }
            if let Some(asked) = page.beat.asked {
                if now - asked < ANSWER { continue }
                if page.beat.missed { stuck.push(id.clone()); continue }
                page.beat.missed = true;
            } else if now < page.beat.next { continue }
            page.beat.count += 1; page.beat.asked = Some(now);
            call(page.shown.view(), "ping", &json!(page.beat.count));
            let Some(free) = &mut page.free else { continue };
            if free.moving.is_some() { if resting { call(page.shown.view(), "stop", &json!(true)) } free.spent = None; continue }
            let Some(spent) = page.process.and_then(system::spent) else { continue };
            if let Some((before, at)) = free.spent { let passed = (now - at).as_secs_f64(); if passed > 5.0 && (spent - before) / passed > RESTING { burning.push(id.clone()) } }
            free.spent = Some((spent, now));
        }
        for id in stuck { self.close(target, &id, "stuck") }
        for id in burning {
            let Some(layer) = self.pages.get(&id).and_then(|p| p.shown.layer()) else { continue };
            let file = std::env::temp_dir().join(format!("linxiq-still-{}-{}.png", std::process::id(), self.made));
            layer.picture(&self.proxy, &id, &file, For::Still);
        }
    }

    fn pictured(&mut self, id: &str, file: &Path, why: For, done: bool) {
        // A group's picture is its sheet's: what of it is the group's, in shares of its width and height.
        let crop = self.pages.get(id).and_then(|p| Some((p.area, self.pages.get(p.shown.sheet()?)?.area))).map(|(g, s)| json!([(g.x - s.x) / s.w, (g.y - s.y) / s.h, g.w / s.w, g.h / s.h]));
        if why == For::Asked { return emit(json!({ "picture": done, "id": id, "file": file.to_string_lossy(), "crop": crop })) }
        if let (true, Some(page), Ok(bytes)) = (done, self.pages.get_mut(id), std::fs::read(file)) {
            call(page.shown.view(), "freeze", &json!(format!("data:image/png;base64,{}", wire::base64(&bytes))));
            if let Some(free) = &mut page.free { free.spent = None }
        }
        let _ = std::fs::remove_file(file);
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
        if places != before { self.store(&places) }
    }
    /// Where the person put something of this name.
    fn kept(&self, name: &str, value: Value) { let mut places = self.places(); places[name] = value; self.store(&places) }
    fn store(&self, places: &Value) {
        let Some(data) = &self.data else { return };
        let _ = std::fs::create_dir_all(data);
        let _ = std::fs::write(data.join("places.json"), places.to_string());
    }
}

fn page(kind: Kind, shown: Shown, line: &Value, (html, key): (String, String), files: Files) -> Page {
    Page { kind, shown, html, up: false, waiting: Vec::new(), data: line.clone(), key, files, walled: false, sent: false, process: None, beat: Beat::from(Instant::now()), lost: 0, pressed: None, pressing: false, height: 0.0, width: 0.0, placed: false, held: None, corner: None, near: line["near"].clone(), until: None, anchor: None, free: None, watch: Value::Null, from: (0.0, 0.0), since: Instant::now(), words: Vec::new(), away: false, area: Rect::default(), hand: Hand::default() }
}
impl Page {
    /// What the page hands in as the person's answer is theirs: they have just pressed there, and for one answer only.
    fn meant(&mut self) -> bool { self.pressed.take().is_some_and(|at| at.elapsed() < PRESSED) }
}
/// When a window goes by itself.
/// The display (from 1) a rectangle is on: the one its middle is in, else the one it has most of.
fn display_of(rect: &Rect) -> usize {
    let displays = system::displays();
    displays.iter().position(|s| s.area.holds(rect.center()))
        .or_else(|| displays.iter().enumerate().max_by(|a, b| a.1.area.shared(rect).total_cmp(&b.1.area.shared(rect))).map(|(i, _)| i))
        .map_or(1, |i| i + 1)
}
fn until(line: &Value) -> Option<Instant> { line["seconds"].as_f64().filter(|s| *s > 0.0).map(|s| Instant::now() + Duration::from_secs_f64(s.min(86_400.0))) }
/// 128 bits nobody can guess (the standard library seeds its hashers from the system's random numbers).
fn key() -> String {
    use std::hash::{BuildHasher, Hasher, RandomState};
    (0..2).map(|_| format!("{:016x}", RandomState::new().build_hasher().finish())).collect()
}
fn watching(page: &mut Page, line: &Value) {
    (page.watch, page.since) = (line["watch"].clone(), Instant::now());
    page.from = page.anchor.as_ref().map_or((0.0, 0.0), |a| (a.rect.x, a.rect.y));
}
fn refile(page: &mut Page, line: &Value) {
    if let Ok(mut files) = page.files.lock() { *files = line["files"].as_object().into_iter().flatten().filter_map(|(name, path)| Some((name.clone(), PathBuf::from(path.as_str()?)))).collect() }
}
/// A page's message without what is between it and this program.
fn spoken(message: &Value) -> Value { let mut said = message.clone(); if let Some(said) = said.as_object_mut() { said.remove("key"); } said }
fn pair(value: &Value) -> Option<(f64, f64)> { let list = value.as_array().filter(|l| l.len() == 2)?; Some((list[0].as_f64()?.clamp(0.0, 1.0), list[1].as_f64()?.clamp(0.0, 1.0))) }
/// A point of the screens.
fn pair_of(value: &Value) -> Option<(f64, f64)> { let list = value.as_array().filter(|l| l.len() == 2)?; Some((list[0].as_f64()?, list[1].as_f64()?)).filter(|at| at.0.is_finite() && at.1.is_finite()) }
/// linxiq:// as wry serves it (on Windows http://linxiq.<host>).
fn own(url: &str) -> bool { url.starts_with("linxiq://company/") || url.starts_with("http://linxiq.company/") || url == "about:blank" }
fn outside(id: &str, url: &str) { if url.starts_with("https://") || url.starts_with("http://") { emit(json!({ "link": true, "id": id, "url": url })) } }

/// One of the window's own files, whole or the part asked for (a film is read in parts).
fn served(files: &Files, request: &Request<Vec<u8>>) -> Response<Cow<'static, [u8]>> {
    let none = || Response::builder().status(404).body(Cow::from(Vec::new())).unwrap_or_default();
    let Some(name) = wire::unescaped(request.uri().path().trim_start_matches('/')) else { return none() };
    let Some(path) = files.lock().ok().and_then(|f| f.get(&name).cloned()) else { return none() };
    let (Ok(mut file), kind) = (std::fs::File::open(&path), wire::content_type(&path)) else { return none() };
    let size = file.metadata().map_or(0, |m| m.len());
    let answer = Response::builder().header("content-type", kind).header("access-control-allow-origin", "*").header("accept-ranges", "bytes").header("cache-control", "no-store");
    let part = request.headers().get("range").and_then(|v| v.to_str().ok()).and_then(|range| wire::range(range, size));
    let mut body = Vec::new();
    match part {
        Some((from, to)) => {
            // Not more than a few MB at a time: it asks again for the rest.
            let to = to.min(from + 4 * 1024 * 1024 - 1);
            if file.seek(SeekFrom::Start(from)).is_err() || file.take(to - from + 1).read_to_end(&mut body).is_err() { return none() }
            answer.status(206).header("content-range", format!("bytes {from}-{}/{size}", from + body.len().max(1) as u64 - 1)).body(Cow::from(body))
        }
        None => { if file.read_to_end(&mut body).is_err() { return none() } answer.body(Cow::from(body)) }
    }.unwrap_or_default()
}

trait Pages<'a> { fn small(self, html: &str, id: &str, files: &Files, proxy: &EventLoopProxy<Happened>) -> Self; fn heard(self, id: &str, proxy: &EventLoopProxy<Happened>) -> Self; }
impl<'a> Pages<'a> for WebViewBuilder<'a> {
    /// The page of a card, a mark, a drawing or a discussion: built in, nothing to load but the window's own files, nowhere to go.
    fn small(self, html: &str, id: &str, files: &Files, proxy: &EventLoopProxy<Happened>) -> Self {
        let files = files.clone();
        system::walls(self).with_html(html).with_incognito(true).with_accept_first_mouse(true)
            .with_custom_protocol("linxiq".into(), move |_, request| served(&files, &request))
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
