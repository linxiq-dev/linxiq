//! `dsh-screen --assist-web`: raw H.264 (Annex B) byte-stream tap + local input injection + text clipboard sync
//! for Linxiq 1.0 Web Remote Assist (`assist-web-bridge.js` wraps every frame in AES-256-GCM E2EE before the relay).
//!
//! Protocol (all JSON lines on stdin/stdout, never raw binary on stdout so clipboard/cursor notices never interleave):
//!   stdin first line  { "source": { "kind": "desktop" | "test" }, "fps": 15, "maxWidth": 1920, "startKbps": 2600,
//!                       "encoder": "auto" | ... (optional) }
//!   stdout            { "type": "started", "encoder": "...", "hardwareEncoder": true,
//!                       "displays": [{ "id", "name", "width", "height", "primary" }], "activeDisplay": "...", "width", "height" }
//!                     { "type": "video", "codec": 1, "keyframe": bool, "timestampUs": N, "width": W, "height": H,
//!                       "data": "<base64 Annex B, keyframes always carry SPS/PPS>" }
//!                     { "type": "clipboard", "peer": "assist-web", "kind": "text", "data": "..." }  (copied on this Mac)
//!                     { "type": "error", "message": "..." }
//!   stdin later lines { "type": "control", "allow": bool }
//!                     { "type": "input", "data": "<input message JSON string or object>" }  (input.rs format)
//!                     { "type": "clipboard", "kind": "text", "data": "..." }
//!                     { "type": "keyframe" } | { "type": "bitrate", "kbps": 2600 }
//! Closing stdin (or bus error/eos) releases all held input and stops the pipeline.

use crate::{clip, emit, encoders, input, source_launch, Source};
use gst::glib;
use anyhow::{anyhow, Context, Result};
use gst::prelude::*;
use serde::Deserialize;
use serde_json::json;
use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex};

#[cfg(target_os = "macos")]
use crate::sck;

const PEER: &str = "assist-web";

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct TapRequest {
    #[serde(default)]
    source: TapSource,
    #[serde(default = "default_fps")]
    fps: u32,
    #[serde(default = "default_max_width")]
    max_width: u32,
    #[serde(default = "default_start_kbps")]
    start_kbps: u32,
    #[serde(default)]
    encoder: Option<String>,
    #[serde(default = "default_true")]
    clipboard: bool,
}

#[derive(Deserialize, Default)]
struct TapSource {
    #[serde(default)]
    kind: String,
    #[serde(default)]
    display: Option<String>,
    #[serde(default)]
    width: Option<u32>,
    #[serde(default)]
    height: Option<u32>,
    #[serde(default)]
    monitor: Option<String>,
}

fn default_fps() -> u32 { 15 }
fn default_max_width() -> u32 { 1920 }
fn default_start_kbps() -> u32 { 2600 }
fn default_true() -> bool { true }

/// Standard base64 (RFC 4648 with padding) without external crates (keeps Cargo.lock untouched).
fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((triple >> 6) & 0x3f) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(triple & 0x3f) as usize] as char } else { '=' });
    }
    out
}

/// Positions of Annex B start codes (`00 00 01` or `00 00 00 01`), returning `(start_of_code, start_of_nal)`.
fn start_codes(data: &[u8]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut i = 0;
    while i + 2 < data.len() {
        if data[i] == 0 && data[i + 1] == 0 {
            if data[i + 2] == 1 {
                out.push((i, i + 3));
                i += 3;
                continue;
            }
            if i + 3 < data.len() && data[i + 2] == 0 && data[i + 3] == 1 {
                out.push((i, i + 4));
                i += 4;
                continue;
            }
        }
        i += 1;
    }
    out
}

/// Splits an Annex B access unit into NAL units without start codes (empty NALs skipped).
fn annex_b_nals(data: &[u8]) -> Vec<&[u8]> {
    let codes = start_codes(data);
    let mut nals = Vec::with_capacity(codes.len());
    for (idx, &(_, nal_start)) in codes.iter().enumerate() {
        let end = codes.get(idx + 1).map(|c| c.0).unwrap_or(data.len());
        let mut stop = end;
        while stop > nal_start && data[stop - 1] == 0 { stop -= 1; }
        if stop > nal_start { nals.push(&data[nal_start..stop]); }
    }
    nals
}

fn with_start_code(nal: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(nal.len() + 4);
    v.extend_from_slice(&[0, 0, 0, 1]);
    v.extend_from_slice(nal);
    v
}

fn set_prop_str(element: &gst::Element, name: &str, value: &str) {
    if element.find_property(name).is_some() {
        element.set_property_from_str(name, value);
    }
}

fn force_keyframe(pipeline: &gst::Pipeline) {
    if let Some(enc) = pipeline.by_name("enc") {
        let event = gst_video::UpstreamForceKeyUnitEvent::builder().all_headers(true).build();
        let _ = enc.send_event(event);
    }
}

pub fn run() -> Result<()> {
    gst::init()?;
    super::preload_plugins();

    let mut line = String::new();
    std::io::stdin().lock().read_line(&mut line).context("reading the assist-web request")?;
    let request: TapRequest = serde_json::from_str(line.trim()).context("parsing the assist-web request")?;
    let fps = request.fps.clamp(1, 60);
    let max_width = request.max_width.clamp(64, 3840);
    let start_kbps = request.start_kbps.clamp(200, 50_000);

    #[cfg(windows)]
    crate::winput::dpi_aware();

    #[allow(unused_mut)]
    let mut source_req = Source {
        kind: request.source.kind.clone(),
        display: request.source.display.clone(),
        width: request.source.width,
        height: request.source.height,
        port: None,
        monitor: request.source.monitor.clone(),
        handle: None,
    };
    #[cfg(windows)]
    let screens = if matches!(source_req.kind.as_str(), "" | "desktop") {
        let monitors = crate::winput::monitors();
        let chosen = source_req.monitor.as_deref().and_then(|id| monitors.iter().find(|m| m.id == id)).or(monitors.first()).cloned();
        if let Some(monitor) = &chosen {
            crate::winput::set_target(monitor);
            source_req.handle = Some(monitor.handle);
        }
        let active = chosen.as_ref().map(|m| m.id.clone()).unwrap_or_default();
        let (w, h) = chosen.as_ref().map(|m| (m.width, m.height)).unwrap_or((0, 0));
        let list: Vec<serde_json::Value> = monitors.iter().enumerate().map(|(i, m)| json!({
            "id": m.id, "name": format!("Display {}", i + 1), "x": m.x, "y": m.y, "width": m.width, "height": m.height,
            "primary": active == m.id,
        })).collect();
        (json!(list), active, w, h)
    } else { (json!([]), String::new(), 0, 0) };

    let (encoder, _fallbacks, _cached) = encoders::choose(request.encoder.as_deref(), fps, start_kbps)?;

    #[cfg(target_os = "macos")]
    let capture = if matches!(source_req.kind.as_str(), "" | "desktop") { Some(sck::Capture::open(fps, max_width)?) } else { None };
    #[cfg(target_os = "macos")]
    let source = match &capture { Some(c) => c.launch(), None => source_launch(&source_req, fps, encoder.format)? };
    #[cfg(not(target_os = "macos"))]
    let source = source_launch(&source_req, fps, encoder.format)?;

    let chain = format!(
        "{} ! video/x-h264,stream-format=byte-stream,alignment=au ! queue name=webq max-size-buffers=12 ! appsink name=websink emit-signals=false sync=false max-buffers=12 drop=false",
        encoders::chain(&source, crate::gpu_capture(&source_req, fps).as_deref(), &encoder, max_width)
    );
    let pipeline = gst::parse::launch(&chain)
        .context("building the assist-web capture pipeline")?
        .downcast::<gst::Pipeline>()
        .map_err(|_| anyhow!("not a pipeline"))?;

    // WebCodecs VideoDecoder needs periodic and on-demand IDRs (not VideoToolbox's default 1-hour GOP), and SPS/PPS on keyframes.
    if let Some(enc) = pipeline.by_name("enc") {
        let gop = (fps.max(1) * 2).to_string();
        set_prop_str(&enc, "max-keyframe-interval", &gop);
        set_prop_str(&enc, "key-int-max", &gop);
        set_prop_str(&enc, "gop-size", &gop);
        set_prop_str(&enc, "min-force-key-unit-interval", "100000000");
    }
    for element in pipeline.iterate_elements().into_iter().flatten() {
        if element.factory().is_some_and(|f| f.name() == "h264parse") {
            set_prop_str(&element, "config-interval", "-1");
        }
    }

    // Cached SPS (type 7) and PPS (type 8) NALs *with* 4-byte start codes, prepended to any keyframe missing SPS.
    let parameter_sets: Arc<Mutex<(Vec<u8>, Vec<u8>)>> = Arc::new(Mutex::new((Vec::new(), Vec::new())));
    let last_ts_us = Arc::new(Mutex::new(0u64));
    let dims: Arc<Mutex<(u32, u32)>> = Arc::new(Mutex::new((0, 0)));
    let started_at = std::time::Instant::now();

    let appsink = pipeline
        .by_name("websink")
        .context("websink")?
        .downcast::<gst_app::AppSink>()
        .map_err(|_| anyhow!("websink is not an appsink"))?;
    {
        let params_for_cb = parameter_sets.clone();
        let ts_for_cb = last_ts_us.clone();
        let dims_for_cb = dims.clone();
        appsink.set_callbacks(
            gst_app::AppSinkCallbacks::builder()
                .new_sample(move |sink| {
                    let sample = sink.pull_sample().map_err(|_| gst::FlowError::Eos)?;
                    let buffer = sample.buffer().ok_or(gst::FlowError::Error)?;
                    let map = buffer.map_readable().map_err(|_| gst::FlowError::Error)?;
                    let raw = map.as_slice();
                    let keyframe = !buffer.flags().contains(gst::BufferFlags::DELTA_UNIT);

                    let nals = annex_b_nals(raw);
                    let has_sps = nals.iter().any(|n| n[0] & 0x1f == 7);
                    if keyframe || has_sps {
                        if let Ok(mut guard) = params_for_cb.lock() {
                            for n in &nals {
                                match n[0] & 0x1f {
                                    7 => guard.0 = with_start_code(n),
                                    8 => guard.1 = with_start_code(n),
                                    _ => {}
                                }
                            }
                        }
                    }

                    let mut payload = Vec::with_capacity(raw.len() + 64);
                    if keyframe && !has_sps {
                        if let Ok(guard) = params_for_cb.lock() {
                            if !guard.0.is_empty() {
                                payload.extend_from_slice(&guard.0);
                                payload.extend_from_slice(&guard.1);
                            }
                        }
                    }
                    payload.extend_from_slice(raw);

                    let candidate_ts = buffer
                        .pts()
                        .map(|pts| pts.nseconds() / 1_000)
                        .unwrap_or_else(|| started_at.elapsed().as_micros() as u64);
                    let ts_us = if let Ok(mut last) = ts_for_cb.lock() {
                        let next = candidate_ts.max(*last + 1);
                        *last = next;
                        next
                    } else {
                        candidate_ts
                    };

                    let mut width = 0u32;
                    let mut height = 0u32;
                    if let Some(caps) = sample.caps().and_then(|c| c.structure(0)) {
                        width = caps.get::<i32>("width").map(|v| v.max(0) as u32).unwrap_or(0);
                        height = caps.get::<i32>("height").map(|v| v.max(0) as u32).unwrap_or(0);
                    }
                    if let Ok(mut d) = dims_for_cb.lock() {
                        if width == 0 { width = d.0 } else { d.0 = width }
                        if height == 0 { height = d.1 } else { d.1 = height }
                    }

                    emit(json!({
                        "type": "video",
                        "codec": 1,
                        "keyframe": keyframe,
                        "timestampUs": ts_us,
                        "width": width,
                        "height": height,
                        "data": base64_encode(&payload),
                    }));
                    Ok(gst::FlowSuccess::Ok)
                })
                .build(),
        );
    }

    let input_handle = input::Input::start();
    let clipboard = request.clipboard.then(|| clip::Clip::start(input_handle.clone()));

    #[cfg(target_os = "macos")]
    if let Some(capture) = &capture {
        capture.feed(
            pipeline.by_name("sck").context("capture source")?
                .downcast::<gst_app::AppSrc>().map_err(|_| anyhow!("capture source is not an appsrc"))?,
        );
    }

    let main_loop = glib::MainLoop::new(None, false);
    let bus = pipeline.bus().context("bus")?;
    let loop_for_bus = main_loop.clone();
    let input_for_bus = input_handle.clone();
    let encoder_factory = encoder.factory;
    let _watch = bus.add_watch(move |_, message| {
        match message.view() {
            gst::MessageView::Error(err) => {
                if err.src().is_some_and(|src| src.name() == "enc") { encoders::forget(encoder_factory) }
                emit(json!({ "type": "error", "message": format!("{} ({:?})", err.error(), err.debug()) }));
                input_for_bus.set_allowed(PEER, false);
                loop_for_bus.quit();
            }
            gst::MessageView::Eos(_) => {
                input_for_bus.set_allowed(PEER, false);
                loop_for_bus.quit();
            }
            _ => {}
        }
        glib::ControlFlow::Continue
    })?;

    pipeline.set_state(gst::State::Playing).context("starting the assist-web capture")?;

    #[cfg(target_os = "macos")]
    let (displays, active_display, picture_w, picture_h) = if let Some(capture) = &capture {
        (json!([{ "id": "main", "name": "Main Display", "width": capture.width, "height": capture.height, "primary": true }]),
            "main".to_string(), capture.width, capture.height)
    } else {
        (json!([]), String::new(), 0, 0)
    };
    #[cfg(windows)]
    let (displays, active_display, picture_w, picture_h) = screens;
    #[cfg(not(any(target_os = "macos", windows)))]
    let (displays, active_display, picture_w, picture_h) = (json!([]), String::new(), 0, 0);

    emit(json!({
        "type": "started",
        "encoder": encoder.factory,
        "hardwareEncoder": encoder.hardware,
        "displays": displays,
        "activeDisplay": active_display,
        "width": picture_w,
        "height": picture_h,
    }));
    force_keyframe(&pipeline);

    // stdin command reader: ends when the parent bridge closes stdin (or kills us).
    {
        let pipeline = pipeline.clone();
        let input_handle = input_handle.clone();
        let clipboard = clipboard.clone();
        let unit = encoder.unit;
        let loop_handle = main_loop.clone();
        std::thread::spawn(move || {
            let stdin = std::io::stdin();
            let mut reader = std::io::BufReader::new(stdin.lock());
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let Ok(message) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
                        match message["type"].as_str() {
                            Some("control") => input_handle.set_allowed(PEER, message["allow"] == true),
                            Some("input") => {
                                let text = match &message["data"] {
                                    serde_json::Value::String(s) => s.clone(),
                                    other => other.to_string(),
                                };
                                input_handle.receive(PEER, &text);
                            }
                            Some("clipboard") => {
                                if let Some(clip) = &clipboard {
                                    let kind = message["kind"].as_str().unwrap_or("text").to_string();
                                    let data = message["data"].as_str().unwrap_or("").to_string();
                                    let clip = clip.clone();
                                    std::thread::spawn(move || clip.set(&kind, &data));
                                }
                            }
                            Some("keyframe") => force_keyframe(&pipeline),
                            Some("bitrate") => {
                                if let Some(kbps) = message["kbps"].as_u64().map(|k| k.clamp(200, 50_000) as u32) {
                                    if let Some(enc) = pipeline.by_name("enc") { encoders::set_bitrate(&enc, unit, kbps * 1000); }
                                }
                            }
                            Some("display") => {
                                #[cfg(windows)]
                                if let Some(id) = message["id"].as_str() {
                                    if let Some(monitor) = crate::winput::monitors().into_iter().find(|m| m.id == id) {
                                        crate::winput::set_target(&monitor);
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
            input_handle.set_allowed(PEER, false);
            let loop_to_quit = loop_handle.clone();
            glib::idle_add_once(move || loop_to_quit.quit());
        });
    }

    main_loop.run();
    input_handle.set_allowed(PEER, false);
    let _ = pipeline.set_state(gst::State::Null);
    let _ = std::io::stdout().flush();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_rfc4648_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(base64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64_encode(&[0xff, 0xee, 0xdd, 0x00]), "/+7dAA==");
    }

    #[test]
    fn annex_b_parses_three_and_four_byte_start_codes() {
        // 4-byte SPS (0x67), 3-byte PPS (0x68), 4-byte IDR slice (0x65)
        let au = [0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1f, 0, 0, 1, 0x68, 0xce, 0, 0, 0, 1, 0x65, 0x88, 0x84];
        let nals = annex_b_nals(&au);
        assert_eq!(nals.len(), 3);
        assert_eq!(nals[0], &[0x67, 0x42, 0x00, 0x1f]);
        assert_eq!(nals[1], &[0x68, 0xce]);
        assert_eq!(nals[2], &[0x65, 0x88, 0x84]);
        assert_eq!(with_start_code(nals[0]), vec![0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1f]);
    }

    #[test]
    fn annex_b_skips_empty_and_trailing_zero_padding() {
        let au = [0, 0, 1, 0x67, 0xaa, 0, 0, 1, 0, 0, 0, 1, 0x65, 0x01, 0, 0];
        let nals = annex_b_nals(&au);
        assert_eq!(nals.len(), 2);
        assert_eq!(nals[0], &[0x67, 0xaa]);
        assert_eq!(nals[1], &[0x65, 0x01]);
    }
}
