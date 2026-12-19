#![cfg_attr(windows, windows_subsystem = "windows")]
//! linxiq-pages: linxiq's web windows on this computer, started and fed by the linxiq runtime (company/pages.js). One
//! process for all of them, drawn by the system's own web control:
//!
//!   company   an ordinary window with the company's page (files of one folder, over linxiq:// — no port); it remembers
//!             its place (<data>/places.json)
//!   card      a card beside the window the person looks at: words, a table, a chart, with up to three buttons or one line
//!             of input; stays until it is closed; shown without taking the focus
//!   marks     the pen: rings, branches with words, lights and covers at places of the screen; the mouse goes through;
//!             marks and boards are drawn in one window over their display (its sheet, pages/src/ink.html), a group each;
//!             they follow the window they are in, and step aside while it is covered or gone from the screen
//!   ink       a board of strokes and words over a window (going with it) or a whole display, kept until it is taken
//!             away (canvas/ink.js draws them, the same in linxiq and here); the mouse goes through
//!   free      anything an Agent drew as a page, without a frame. Its page runs in a sandbox: no files, no network, no other
//!             window; the mouse goes through but where it can be pressed (free.html, inside.html)
//!   discussion   the person and an Agent in their own words (讨论), at the right edge of the display: a strip, or the talk
//!             open under it; only linxiq's own page, words never as HTML (discussion.html)
//!
//! JSON lines. Rectangles are [x, y, width, height] in the system's units, origin at the primary display's top left
//! (points on a Mac, physical pixels on Windows: what the desktop driver gives). Sizes are logical.
//!
//!   args    --data <folder>      the web control's data and places.json; the person's own folder
//!   stdin   { open: true, id, kind: "company", title, file, asks? }        asks: closed by the person, it says { closing: true } and stays
//!           { open: true, id, kind: "card", from, agent?, color, text | html, buttons?: [..], ask?, turn?, near?, spot?, keep?: [rect, ..], wide?, files? }
//!                                 agent: the person can say that it is to draw no more (refuse); keep: never covered; turn: comes back with the answer, so it belongs to what was asked
//!           { open: true, id, kind: "marks", color, marks: [{ shape, at: rect, to?: rect, label?, text?, n?, ground?, ink?, lost? }], window?, ms?, watch?: rect }
//!                                 window: the one they are in; an error when none of them is seen there now; lost: keeps its turn, is not
//!                                 drawn; watch: say { hit: true } once the person has clicked there
//!           { open: true, id, kind: "ink", color, size: [w, h], scale, unit?, items: [..], fresh?: [n, ..], speed?, window? | screen? }
//!                                 size: the board's pixels; items: what is on it (canvas/ink.js), fresh: those that grow in turn;
//!                                 window: the one it lies on, else the whole display `screen` (1 the primary); unit: its
//!                                 pixels a unit of the system's, so large it is from the window's upper left (else its window)
//!           { open: true, id, kind: "free", from, agent?, color, html, size?: [w, h] | "screen" | "all", at?: rect | spot?: [0..1, 0..1] | beside?: rect | near?,
//!             window?, files?: { name: path }, data?, state?, ms?, pin? }     ms: how long it may move by itself (0: no end)
//!           { open: true, id, kind: "discussion", name, color, messages: [{ n, at, who, name, text, picture?, about?, did? }], listening, files?, about?, focus?,
//!             me?, you?, note?, away?, sending? }   with others than one Agent: which of the people this one is, and what they are called
//!                                 the same id again: the same window with the new content
//!           { send: true, id, message }       to the page: company's window.linxiq.receive(message); the others' hear(message)
//!           { move: true, id, near }          a card beside another window
//!           { files: { name: path }, id }      more files its page can ask for
//!           { sure: true, id }                marks asked about (touched) are still where they were
//!           { close: true, id }
//!           { picture: <file>, id }           what the window shows, as a PNG → { picture: true | false, id, file, crop? }
//!                                             marks and boards: their sheet's picture, crop [x, y, w, h] their part of it in shares
//!           { hide: true | false }            marks and drawings out of the picture, for a screenshot of linxiq → { hidden }
//!           { deaf: true | false }            nothing here takes mouse or keys, while an Agent's real input is under way → { deaf }
//!           { find: true, id, near }          which window that is → { found, id, window, pid, app, rect }
//!           { displays: true, id }               the displays, the primary first → { displays: [{ rect, pixels: [w, h], scale }], id }
//!           { idle: true, id }                how long nobody has touched mouse or keys, and whether the screen is locked
//!                                             → { idle: <ms>, locked, id }
//!   near    { window: <id> } | { name: <part of the app's name or the title> } | { rect } | absent: the window in front
//!           (a card whose window is not there goes beside the one in front; find says that it is not there)
//!   stdout  { ready: true }                   the program is up
//!           { ready: true, id, window?, rect }   the window is up and shows its content
//!           { from: true, id, message }       company: what the page sent; a card: { button, index, turn?, ticks? } | { text, .. } | { refuse } | { reply };
//!                                             free: { value } | { state } | { pin } | { refuse } | { reply };
//!                                             a discussion: { say, about?, picture? } | { name }
//!           { touched: true, id, scrolled }   the window the marks are in was clicked in, or scrolled or resized: are they still right?
//!           { errors: [text, ..], id }        what went wrong in a free page
//!           { closed: true, id, by: "person" | "host" | "time" | "gone" | "stuck" }
//!           { link: true, id, url }           a link of the company's page or a card: for the person's browser
//!           { error: true, id?, text }
//!
//! Nothing runs while nothing changes. While marks or drawings are up it looks where their window and the pointer are, a few
//! times a second; only while a button is held or the pointer is in a drawing, as often as the display changes. Without a
//! window for a minute the program ends; the runtime starts it again.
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
mod app;
#[cfg(any(windows, target_os = "macos"))]
fn main() { app::main() }

/// An ordinary window of another program.
#[derive(Debug, Clone, PartialEq)]
pub struct Win { pub id: i64, pub pid: i64, pub app: String, pub title: String, pub rect: place::Rect }
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Kind { Company, Card, Marks, Ink, Free, Discussion, Sheet }
/// Whether a window is on the screen, only off it now (minimized, another desktop), or closed for good.
#[derive(Debug, Clone, PartialEq)]
pub enum There { Here(Win), Away, Gone }
#[cfg(any(windows, target_os = "macos"))]
pub type Target = tao::event_loop::EventLoopWindowTarget<app::Happened>;

#[cfg(any(windows, target_os = "macos", test))]
mod wire {
    //! The lines' parts that need no window.
    use super::{place::{Mark, Rect, Shape}, Kind, Win};
    use serde_json::{json, Value};
    use std::path::{Component, Path, PathBuf};

    pub fn kind(value: &Value) -> Option<Kind> {
        match value.as_str()? {
            "company" => Some(Kind::Company), "card" => Some(Kind::Card), "marks" => Some(Kind::Marks), "ink" => Some(Kind::Ink), "free" => Some(Kind::Free), "discussion" => Some(Kind::Discussion), _ => None,
        }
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

    /// %20 and the like as the letters they stand for.
    pub fn unescaped(path: &str) -> Option<String> {
        let mut bytes = Vec::new();
        let mut rest = path.bytes();
        while let Some(b) = rest.next() {
            if b != b'%' { bytes.push(b); continue }
            let hex = [rest.next()?, rest.next()?];
            bytes.push(u8::from_str_radix(std::str::from_utf8(&hex).ok()?, 16).ok()?);
        }
        String::from_utf8(bytes).ok()
    }
    /// The file of `folder` a page asks for by `path`; nothing outside the folder.
    pub fn served(folder: &Path, path: &str) -> Option<PathBuf> {
        let path = unescaped(path)?;
        let path = Path::new(path.trim_start_matches('/'));
        if path.to_str()?.contains(['\\', ':', '\0']) || !path.components().all(|part| matches!(part, Component::Normal(_))) { return None }
        let (folder, file) = (folder.canonicalize().ok()?, folder.join(path).canonicalize().ok()?);
        (file.starts_with(&folder) && file.is_file()).then_some(file)
    }
    pub fn content_type(file: &Path) -> &'static str {
        match file.extension().and_then(|e| e.to_str()).unwrap_or("") {
            "html" => "text/html; charset=utf-8", "js" | "mjs" => "text/javascript; charset=utf-8", "css" => "text/css; charset=utf-8",
            "json" => "application/json", "svg" => "image/svg+xml", "png" => "image/png", "jpg" | "jpeg" => "image/jpeg", "webp" => "image/webp",
            "gif" => "image/gif", "avif" => "image/avif", "bmp" => "image/bmp", "woff2" => "font/woff2", "woff" => "font/woff", "ttf" => "font/ttf", "otf" => "font/otf",
            "mp4" | "m4v" => "video/mp4", "mov" => "video/quicktime", "webm" => "video/webm", "mp3" => "audio/mpeg", "m4a" => "audio/mp4", "wav" => "audio/wav", "ogg" => "audio/ogg", "flac" => "audio/flac",
            "glb" => "model/gltf-binary", "gltf" => "model/gltf+json", "pdf" => "application/pdf", "txt" | "csv" | "md" => "text/plain; charset=utf-8", _ => "application/octet-stream",
        }
    }

    /// The marks of a line, or what is wrong with them.
    pub fn marks(line: &Value) -> Result<Vec<Mark>, String> {
        let list = line["marks"].as_array().filter(|l| !l.is_empty()).ok_or("marks: at least one")?;
        list.iter().map(|m| {
            let shape = m["shape"].as_str().and_then(Shape::named).ok_or("shape: unknown")?;
            let at = rect(&m["at"]).ok_or("at: four numbers")?;
            Ok(Mark { shape, at, to: rect(&m["to"]), label: m["label"].as_str().unwrap_or("").chars().take(120).collect() })
        }).collect()
    }
    /// The part of a file of `size` bytes a request's Range header asks for: first and last byte.
    pub fn range(header: &str, size: u64) -> Option<(u64, u64)> {
        let (from, to) = header.strip_prefix("bytes=")?.split(',').next()?.split_once('-')?;
        if size == 0 { return None }
        let (from, to) = match (from.trim().parse::<u64>().ok(), to.trim().parse::<u64>().ok()) {
            (Some(from), to) => (from, to.unwrap_or(size - 1).min(size - 1)),
            (None, Some(last)) => (size.saturating_sub(last), size - 1),
            _ => return None,
        };
        (from <= to).then_some((from, to))
    }
    pub fn base64(bytes: &[u8]) -> String {
        const DIGITS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
        for part in bytes.chunks(3) {
            let n = (part[0] as u32) << 16 | (*part.get(1).unwrap_or(&0) as u32) << 8 | *part.get(2).unwrap_or(&0) as u32;
            for i in 0..4 { out.push(if i <= part.len() { DIGITS[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' }) }
        }
        out
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        #[test]
        fn a_film_is_read_in_parts() {
            assert_eq!(range("bytes=0-7", 100), Some((0, 7)));
            assert_eq!(range("bytes=90-", 100), Some((90, 99)));
            assert_eq!(range("bytes=-10", 100), Some((90, 99)));
            assert_eq!(range("bytes=0-999", 100), Some((0, 99)));
            for bad in ["bytes=100-", "bytes=9-3", "bytes=-", "x"] { assert_eq!(range(bad, 100), None, "{bad}") }
            assert_eq!(range("bytes=0-", 0), None);
        }
        #[test]
        fn bytes_as_base64() {
            for (text, coded) in [("", ""), ("f", "Zg=="), ("fo", "Zm8="), ("foo", "Zm9v"), ("foobar", "Zm9vYmFy")] { assert_eq!(base64(text.as_bytes()), coded) }
        }
        #[test]
        fn marks_need_a_known_shape_and_a_place() {
            assert_eq!(marks(&json!({ "marks": [{ "shape": "circle", "at": [1, 2, 3, 4], "label": "这里" }] })).unwrap()[0].label, "这里");
            for bad in [json!({}), json!({ "marks": [] }), json!({ "marks": [{ "shape": "star", "at": [1, 2, 3, 4] }] }), json!({ "marks": [{ "shape": "box" }] })] { assert!(marks(&bad).is_err()) }
        }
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
