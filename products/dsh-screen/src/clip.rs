//! The clipboard shared with the viewer in control (contents: clipdata.rs). What is copied here goes to that
//! viewer ({ "type": "clipboard", "peer", "kind", "data" } on stdout); what the viewer sends lands here
//! (stdin { "type": "clipboard", "kind", "data" }). Only while a viewer controls the screen, and only what is
//! copied during that control: the clipboard as it was when control began is not sent. What was set from
//! the viewer is not sent back. Copied files go as { "type": "clipboard-files", "peer", "paths" }: the
//! runtime offers them to the viewer for download (products/linxiq-computer/computer/file-transfer.js).
use crate::{clipdata, emit, input::Input};
use serde_json::json;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub struct Clip {
    /// The fingerprint of what was last sent or set here.
    last: Mutex<u64>,
    /// Windows' clipboard sequence number when it was last looked at.
    #[cfg_attr(not(windows), allow(dead_code))]
    seq: Mutex<u32>,
}

#[cfg(windows)]
fn sequence() -> u32 { unsafe { windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber() } }

impl Clip {
    pub fn start(input: Arc<Input>) -> Arc<Clip> {
        let clip = Arc::new(Clip { last: Mutex::new(0), seq: Mutex::new(0) });
        let shared = clip.clone();
        std::thread::spawn(move || {
            let mut controller: Option<String> = None;
            let mut round = 0u32;
            loop {
                std::thread::sleep(Duration::from_millis(250));
                round = round.wrapping_add(1);
                let now = input.controller();
                if now != controller {
                    // A new control session: what is on the clipboard now is not news to anyone.
                    controller = now;
                    #[cfg(windows)]
                    { *shared.seq.lock().unwrap() = sequence(); }
                    #[cfg(not(windows))]
                    if let Some(content) = clipdata::read(false) { *shared.last.lock().unwrap() = content.fingerprint(); }
                    continue;
                }
                let Some(peer) = &controller else { continue };
                // Windows says when the clipboard changed; elsewhere its text is compared once a second.
                #[cfg(windows)]
                {
                    let seq = sequence();
                    let mut seen = shared.seq.lock().unwrap();
                    if seq == *seen { continue }
                    *seen = seq;
                }
                #[cfg(not(windows))]
                if round % 4 != 0 { continue }
                // Files copied in Explorer (or Finder): offered to the viewer, which downloads them on request.
                // Windows reads them itself, and tries again for two seconds while whoever copied them still holds the
                // clipboard.
                #[cfg(windows)]
                let files = {
                    let mut tries = 0;
                    loop {
                        match crate::winput::copied_files() {
                            Err(error) if tries < 8 => { tries += 1; std::thread::sleep(Duration::from_millis(250)); let _ = error; }
                            Err(error) => { emit(json!({ "type": "clipboard-error", "message": error })); break None }
                            Ok(files) => break files,
                        }
                    }
                };
                #[cfg(not(windows))]
                let files = clipdata::read_files();
                if let Some(paths) = files {
                    let fingerprint = clipdata::fingerprint("files", &paths.join("\n"));
                    let mut last = shared.last.lock().unwrap();
                    if *last != fingerprint { *last = fingerprint; drop(last); emit(json!({ "type": "clipboard-files", "peer": peer, "paths": paths })); }
                    continue;
                }
                let Some(content) = clipdata::read(cfg!(windows)) else { continue };
                let fingerprint = content.fingerprint();
                let mut last = shared.last.lock().unwrap();
                if *last == fingerprint { continue }
                *last = fingerprint;
                drop(last);
                emit(json!({ "type": "clipboard", "peer": peer, "kind": content.kind, "data": content.data }));
            }
        });
        clip
    }

    /// The viewer's copy, put on this clipboard (and not sent back).
    pub fn set(&self, kind: &str, data: &str) {
        *self.last.lock().unwrap() = clipdata::fingerprint(kind, data);
        if let Err(error) = clipdata::write(kind, data) { emit(json!({ "type": "clipboard-error", "message": error })); }
        #[cfg(windows)]
        { *self.seq.lock().unwrap() = sequence(); }
    }
}
