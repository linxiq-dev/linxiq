//! Offline text/scroll calibration with the streaming helper's encoder and bitrate controls.
//! Input is a 3840 x 2520 BGRA office page. Output is a 7 s Annex B stream at the specified width.
#[allow(dead_code)]
#[path = "../src/encoders.rs"]
mod encoders;

use anyhow::{bail, Context, Result};
use gst::prelude::*;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

const WIDTH: usize = 3840;
const HEIGHT: usize = 2160;

fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().collect();
    if args.len() != 6 { bail!("Usage: text_quality page.bgra output.h264 width fps startKbps") }
    let width: u32 = args[3].parse()?;
    let fps: u32 = args[4].parse()?;
    let kbps: u32 = args[5].parse()?;
    if !(16..=3840).contains(&width) || width % 32 != 0 || !(1..=120).contains(&fps) || !(300..=30000).contains(&kbps) {
        bail!("Invalid quality profile")
    }
    gst::init()?;
    let page = std::fs::read(&args[1])?;
    if page.len() != WIDTH * (HEIGHT + 360) * 4 { bail!("Expected a 3840 x 2520 BGRA page") }
    let (encoder, _, _) = encoders::choose(None, fps, kbps)?;
    let height = width * 9 / 16;
    let scale = if encoder.d3d11 {
        format!("d3d11upload ! d3d11convert ! video/x-raw(memory:D3D11Memory),format=NV12,width={width},height={height}")
    } else {
        format!("videoscale ! videoconvert ! video/x-raw,format={},width={width},height={height}", encoder.format)
    };
    let launch = format!("appsrc name=src format=time block=true caps=video/x-raw,format=BGRA,width={WIDTH},height={HEIGHT},framerate={fps}/1 ! {scale} ! {} ! h264parse ! video/x-h264,stream-format=byte-stream,alignment=au ! filesink name=out sync=false", encoder.launch);
    let pipe = gst::parse::launch(&launch)?.downcast::<gst::Pipeline>().ok().context("pipeline")?;
    pipe.by_name("out").context("output")?.set_property("location", &args[2]);
    let src = pipe.by_name("src").context("source")?.downcast::<gst_app::AppSrc>().ok().context("appsrc")?;
    let enc = pipe.by_name("enc").context("encoder")?;
    let weak = enc.downgrade();
    let count = Arc::new(AtomicU32::new(0));
    let seen = count.clone();
    enc.static_pad("sink").context("encoder input")?.add_probe(gst::PadProbeType::BUFFER, move |_, _| {
        let n = seen.fetch_add(1, Ordering::Relaxed);
        if n == 3 * fps || n == 5 * fps {
            if let Some(enc) = weak.upgrade() { encoders::set_bitrate(&enc, encoder.unit, if n == 3 * fps { 900_000 } else { kbps * 1000 }) }
        }
        gst::PadProbeReturn::Ok
    });
    pipe.set_state(gst::State::Playing)?;
    let result = (|| -> Result<()> {
        for n in 0..7 * fps {
            let offset = (n.saturating_sub(fps) * 72 / fps).min(360) as usize * WIDTH * 4;
            let mut buffer = gst::Buffer::from_mut_slice(page[offset..offset + WIDTH * HEIGHT * 4].to_vec());
            let data = buffer.get_mut().unwrap();
            data.set_pts(gst::ClockTime::from_nseconds(n as u64 * 1_000_000_000 / fps as u64));
            data.set_duration(gst::ClockTime::SECOND / fps as u64);
            src.push_buffer(buffer)?;
        }
        src.end_of_stream()?;
        let msg = pipe.bus().context("bus")?.timed_pop_filtered(gst::ClockTime::from_seconds(30), &[gst::MessageType::Error, gst::MessageType::Eos]).context("encoding timeout")?;
        if let gst::MessageView::Error(e) = msg.view() { bail!("{}", e.error()) }
        Ok(())
    })();
    pipe.set_state(gst::State::Null)?;
    result?;
    println!("{}", serde_json::json!({"encoder":encoder.factory,"gpuInput":encoder.d3d11,"width":width,"height":height,"fps":fps,"frames":count.load(Ordering::Relaxed),"startKbps":kbps}));
    Ok(())
}
