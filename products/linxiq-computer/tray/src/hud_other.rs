//! Nothing on the screen on other systems (the tray icon and menu show who operates).
//! Same interface as hud.rs, so the tray's logic is one piece of code.
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, PartialEq, Default)]
pub enum Mode {
    #[default]
    Hidden,
    Ended,
    Agent,
    Attention,
}

#[derive(Clone, Copy, PartialEq, Default)]
pub struct Canvas { pub there: bool, pub up: bool, pub open: bool, pub dot: bool }

#[derive(Clone, PartialEq, Default)]
pub struct Model {
    pub mode: Mode,
    pub title: String,
    pub badge: &'static str,
    pub detail: String,
    pub buttons: Vec<Button>,
    pub running: bool,
    pub watch: bool,
    pub context: serde_json::Value,
    pub motion: bool,
    pub color: [u8; 3],
    pub canvas: Canvas,
}

#[derive(Clone, PartialEq, Default)]
pub struct Button {
    pub label: String,
    pub action: String,
    pub enabled: bool,
}

type Ask = fn(&Path, &str, serde_json::Value) -> Option<serde_json::Value>;

pub fn set_input_lock(_on: bool) {}
pub fn set_in_captures(_on: bool) {}
pub fn set(_model: Model) {}
pub fn debug(_line: &str) {}
pub fn start(_home: PathBuf, _ask: Ask) {}
pub fn key_taken() -> bool { false }
