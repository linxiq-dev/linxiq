//! Which Windows session linxiq serves (the session host and tray, the screen host), from the session list
//! (WTSEnumerateSessions) and the session on the screen (WTSGetActiveConsoleSessionId). Plain data, so it is tested on
//! any platform.
//!
//! The person's session on the screen, when someone is signed in there. When Remote Desktop has taken the owner's
//! session off the screen (the screen then shows the sign-in), the person works in that Remote Desktop session: linxiq
//! serves it there. Before, linxiq served only the screen, so opening it inside a Remote Desktop session found no
//! background, and restarting the service did not help.
#![cfg_attr(not(windows), allow(dead_code))]

/// WTS_CONNECTSTATE_CLASS: WTSActive.
pub const ACTIVE: i32 = 0;

pub struct Seat<'a> {
    pub id: u32,
    pub state: i32,
    /// DOMAIN\name, or empty when nobody is signed in there.
    pub user: &'a str,
}

/// The session the person uses, if any: see the module.
pub fn in_use(seats: &[Seat], console: u32, owner: Option<&str>) -> Option<u32> {
    let screen = seats.iter().find(|s| s.id == console);
    if let Some(s) = screen.filter(|s| s.state == ACTIVE && !s.user.is_empty()) {
        return Some(s.id);
    }
    // Someone is signed in on the screen (locked, or another state): theirs, not a Remote Desktop session's.
    if screen.is_some_and(|s| !s.user.is_empty()) {
        return None;
    }
    let remote: Vec<&Seat> = seats
        .iter()
        .filter(|s| s.id != console && s.id != 0 && s.state == ACTIVE && !s.user.is_empty())
        .filter(|s| owner.map_or(true, |o| o.eq_ignore_ascii_case(s.user)))
        .collect();
    match remote.as_slice() {
        [one] => Some(one.id),
        _ => None,
    }
}

/// The session the screen host streams: the person's Remote Desktop session while they work there (what a viewer wants
/// to see), else the session on the screen, signed in or not (the sign-in and lock screens too).
pub fn streamed(seats: &[Seat], console: u32, owner: Option<&str>) -> Option<u32> {
    match in_use(seats, console, owner) {
        Some(id) if id != console => Some(id),
        _ => seats.iter().find(|s| s.id == console && s.id != 0).map(|s| s.id),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const DISCONNECTED: i32 = 4;
    const CONNECTED: i32 = 1;

    fn seat(id: u32, state: i32, user: &str) -> Seat<'_> { Seat { id, state, user } }

    #[test]
    fn the_person_on_the_screen() {
        let seats = [seat(0, DISCONNECTED, ""), seat(1, ACTIVE, r"PC\alex"), seat(65536, 6, "")];
        assert_eq!(in_use(&seats, 1, Some(r"PC\Alex")), Some(1));
        assert_eq!(streamed(&seats, 1, Some(r"PC\Alex")), Some(1));
    }

    #[test]
    fn remote_desktop_took_the_session_off_the_screen() {
        // The owner's session 1 is now a Remote Desktop one; the screen (session 9) shows the sign-in.
        let seats = [seat(0, DISCONNECTED, ""), seat(1, ACTIVE, r"PC\alex"), seat(9, CONNECTED, "")];
        assert_eq!(in_use(&seats, 9, Some(r"PC\Alex")), Some(1));
        assert_eq!(streamed(&seats, 9, Some(r"PC\Alex")), Some(1), "a viewer sees the desktop the person uses");
        // Not the owner's (another account's Remote Desktop session): the screen as before.
        assert_eq!(in_use(&seats, 9, Some(r"PC\someone")), None);
        assert_eq!(streamed(&seats, 9, Some(r"PC\someone")), Some(9));
        // No owner recorded: the one active session.
        assert_eq!(in_use(&seats, 9, None), Some(1));
    }

    #[test]
    fn remote_desktop_ended() {
        // Disconnected: nobody works in it (the service puts it back on the screen, keepOnConsole).
        let seats = [seat(0, DISCONNECTED, ""), seat(1, DISCONNECTED, r"PC\alex"), seat(9, CONNECTED, "")];
        assert_eq!(in_use(&seats, 9, Some(r"PC\alex")), None);
        assert_eq!(streamed(&seats, 9, Some(r"PC\alex")), Some(9));
    }

    #[test]
    fn someone_signed_in_on_the_screen_keeps_it() {
        // A server edition: one person on the screen (locked), another account's Remote Desktop session.
        let seats = [seat(1, DISCONNECTED + 3, r"PC\alex"), seat(2, ACTIVE, r"PC\alex")];
        assert_eq!(in_use(&seats, 1, Some(r"PC\alex")), None);
        // Two active Remote Desktop sessions of the owner: no guess.
        let seats = [seat(5, CONNECTED, ""), seat(2, ACTIVE, r"PC\alex"), seat(3, ACTIVE, r"PC\alex")];
        assert_eq!(in_use(&seats, 5, Some(r"PC\alex")), None);
        assert_eq!(streamed(&seats, 5, Some(r"PC\alex")), Some(5));
    }
}
