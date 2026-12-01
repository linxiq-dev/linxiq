//! winit's physical key codes are the W3C KeyboardEvent.code names dsh-screen expects, except
//! that the logo keys are Super here and Meta there.
use crate::winit::keyboard::KeyCode;

pub fn code(key: KeyCode) -> Option<String> {
    let name = match key {
        KeyCode::SuperLeft => "MetaLeft".to_string(),
        KeyCode::SuperRight => "MetaRight".to_string(),
        other => format!("{other:?}"),
    };
    (!name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric())).then_some(name)
}
