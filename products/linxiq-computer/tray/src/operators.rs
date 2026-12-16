//! Who is at work on this computer, for the screen: from the runtime's status (coordinator.js snapshot).
#[derive(Clone, PartialEq, Default, Debug)]
pub struct Operator {
    pub id: String,
    pub color: [u8; 3],
    pub title: String,
    pub status: String,
    pub running: bool,
    pub window: Option<isize>,
    pub quiet: bool,
    pub pointer: Option<Pointer>,
}

#[derive(Clone, PartialEq, Default, Debug)]
pub struct Pointer {
    pub x: i32,
    pub y: i32,
    pub click: bool,
    pub seq: u64,
    pub window: Option<isize>,
    /// Actual screen bounds of the operated element when the driver supplied them.
    pub bounds: Option<[i32; 4]>,
}
