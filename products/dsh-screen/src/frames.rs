//! The "frames" source: JPEG pictures pushed by the device tools (a browser page's CDP
//! screencast) over a loopback TCP connection, each prefixed by its u32 big-endian length.
//!
//! A screencast only sends a frame when the page changes, so the last frame is repeated every
//! 500 ms: the encoder keeps producing pictures, and a viewer that joins (or asks for a keyframe)
//! gets one without waiting for the page to move.
use anyhow::{Context, Result};
use gst::prelude::*;
use std::io::Read;
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const REPEAT_AFTER: Duration = Duration::from_millis(500);
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;

/// H.264 (x264) needs even dimensions; a page's viewport often is not. Crop the odd pixel off
/// whenever the decoded size changes.
pub fn keep_even(decoder: &gst::Element, crop: &gst::Element) {
    let Some(pad) = decoder.static_pad("src") else { return };
    let crop = crop.clone();
    pad.add_probe(gst::PadProbeType::EVENT_DOWNSTREAM, move |_, info| {
        if let Some(gst::PadProbeData::Event(event)) = &info.data {
            if let gst::EventView::Caps(caps) = event.view() {
                if let Some(structure) = caps.caps().structure(0) {
                    let width = structure.get::<i32>("width").unwrap_or(0);
                    let height = structure.get::<i32>("height").unwrap_or(0);
                    crop.set_property("right", width % 2);
                    crop.set_property("bottom", height % 2);
                }
            }
        }
        gst::PadProbeReturn::Ok
    });
}

pub fn feed(appsrc: gst_app::AppSrc, port: u16) -> Result<()> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).with_context(|| format!("connecting to the frame feed on port {port}"))?;
    stream.set_nodelay(true).ok();
    let last: Arc<Mutex<(Option<gst::Buffer>, Instant)>> = Arc::new(Mutex::new((None, Instant::now())));
    let ended = Arc::new(AtomicBool::new(false));
    let push = |appsrc: &gst_app::AppSrc, buffer: gst::Buffer| { let _ = appsrc.push_buffer(buffer); };
    {
        let appsrc = appsrc.clone();
        let last = last.clone();
        let ended = ended.clone();
        std::thread::spawn(move || {
            let mut header = [0u8; 4];
            loop {
                if stream.read_exact(&mut header).is_err() { break }
                let length = u32::from_be_bytes(header) as usize;
                if length == 0 || length > MAX_FRAME_BYTES { break }
                let mut bytes = vec![0u8; length];
                if stream.read_exact(&mut bytes).is_err() { break }
                let buffer = gst::Buffer::from_mut_slice(bytes);
                if let Ok(mut slot) = last.lock() { *slot = (Some(buffer.clone()), Instant::now()) }
                push(&appsrc, buffer);
            }
            // The feed ended (page or device tools gone): end the stream.
            ended.store(true, Ordering::SeqCst);
            let _ = appsrc.end_of_stream();
        });
    }
    std::thread::spawn(move || loop {
        std::thread::sleep(REPEAT_AFTER / 2);
        if ended.load(Ordering::SeqCst) { break }
        let repeat = {
            let Ok(mut slot) = last.lock() else { break };
            let elapsed = slot.1.elapsed();
            match slot.0.clone() {
                Some(buffer) if elapsed >= REPEAT_AFTER => {
                    slot.1 = Instant::now();
                    // A fresh buffer without timestamps: appsrc stamps it with the current time.
                    let mut copy = buffer.copy();
                    if let Some(meta) = copy.get_mut() { meta.set_pts(gst::ClockTime::NONE); meta.set_dts(gst::ClockTime::NONE); meta.set_duration(gst::ClockTime::NONE) }
                    Some(copy)
                }
                _ => None,
            }
        };
        if let Some(buffer) = repeat { push(&appsrc, buffer) }
    });
    Ok(())
}
