//! What the person chose in the remote window's menus, kept for next time in their own settings folder
//! (`linxiq/view.json` under Application Support, %APPDATA% or ~/.config): the window's habits for every
//! computer, and per computer its display, quality preset and scaling.
use serde_json::{json, Value};
use std::path::PathBuf;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Scale {
    /// The whole picture in the window, its proportions kept.
    #[default]
    Fit,
    /// One remote pixel to one pixel here; the picture follows the pointer where it is larger than the window.
    Original,
    /// The whole window, proportions not kept.
    Stretch,
}

impl Scale {
    pub fn name(self) -> &'static str { match self { Scale::Fit => "fit", Scale::Original => "original", Scale::Stretch => "stretch" } }
    fn parse(name: &str) -> Scale { match name { "original" => Scale::Original, "stretch" => Scale::Stretch, _ => Scale::Fit } }
}

pub struct Prefs {
    file: Option<PathBuf>,
    all: Value,
    device: String,
    // The window's habits.
    pub pinned: bool,
    pub on_top: bool,
    pub system_keys: bool,
    pub clipboard: bool,
    pub muted: bool,
    pub stats: bool,
    // This computer's.
    pub quality: String,
    pub display: Option<String>,
    pub scale: Scale,
}

pub(crate) fn folder() -> Option<PathBuf> {
    if let Some(folder) = std::env::var_os("LINXIQ_VIEW_CONFIG_DIR") { return Some(PathBuf::from(folder)) }
    let base = if cfg!(target_os = "macos") { std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library").join("Application Support")) }
        else if cfg!(windows) { std::env::var_os("APPDATA").map(PathBuf::from) }
        else { std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config"))) };
    base.map(|b| b.join("linxiq"))
}

impl Prefs {
    pub fn load() -> Prefs {
        let file = folder().map(|f| f.join("view.json"));
        let all = file.as_ref().and_then(|f| std::fs::read(f).ok()).and_then(|b| serde_json::from_slice::<Value>(&b).ok()).filter(Value::is_object).unwrap_or_else(|| json!({}));
        let window = &all["window"];
        let flag = |name: &str, default: bool| window[name].as_bool().unwrap_or(default);
        Prefs { pinned: flag("pinned", false), on_top: flag("onTop", false), system_keys: flag("systemKeys", true),
            clipboard: flag("clipboard", true), muted: flag("muted", false), stats: flag("stats", false),
            quality: "balanced".into(), display: None, scale: Scale::Fit, device: String::new(), file, all }
    }

    /// The defaults, kept nowhere (the look review).
    #[cfg(test)]
    pub fn blank() -> Prefs {
        Prefs { pinned: false, on_top: false, system_keys: true, clipboard: true, muted: false, stats: false,
            quality: "balanced".into(), display: None, scale: Scale::Fit, device: String::new(), file: None, all: json!({}) }
    }

    /// The computer the window shows (its device ID): its own choices apply.
    pub fn for_device(&mut self, device: &str) {
        self.device = device.to_string();
        let own = &self.all["devices"][device];
        self.quality = own["quality"].as_str().filter(|q| ["smooth", "balanced", "sharp"].contains(q)).unwrap_or("balanced").to_string();
        self.display = own["display"].as_str().map(String::from);
        self.scale = Scale::parse(own["scale"].as_str().unwrap_or(""));
    }

    /// Written at once (off this thread): small, and the window may be closed any time.
    pub fn save(&mut self) {
        self.all["window"] = json!({ "pinned": self.pinned, "onTop": self.on_top, "systemKeys": self.system_keys,
            "clipboard": self.clipboard, "muted": self.muted, "stats": self.stats });
        if !self.device.is_empty() {
            if !self.all["devices"].is_object() { self.all["devices"] = json!({}) }
            self.all["devices"][&self.device] = json!({ "quality": self.quality, "display": self.display, "scale": self.scale.name() });
        }
        let (Some(file), text) = (self.file.clone(), self.all.to_string()) else { return };
        std::thread::spawn(move || {
            if let Some(dir) = file.parent() { let _ = std::fs::create_dir_all(dir); }
            let temporary = file.with_extension("json.tmp");
            if std::fs::write(&temporary, text).is_ok() { let _ = std::fs::rename(&temporary, &file); }
        });
    }
}
