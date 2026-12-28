//! dsh-screen: one viewer's screen stream for DSH device tools.
//!
//! Protocol (JSON lines):
//!   stdin, first line   { "offer": { "sdp": "..." }, "source": { "kind": "desktop" | "test" | "raw", ... },
//!                         "fps": 30, "maxWidth": 1920, "startKbps": 3000, "minKbps": 300, "maxKbps": 8000,
//!                         (Windows desktop: "source": { "monitor": "\\.\DISPLAY2" } picks a display)
//!                         "iceServers": [{ "urls": [...], "username": "...", "credential": "..." }],
//!                         "encoder": "auto" | "software" | "hardware" | "nvenc" | "qsv" | "amf" | "va" | "vtenc"
//!                                    | "x264" | "openh264" | an element name (optional), "relayOnly": false }
//!   stdout              { "type": "answer", "sdp": "...", "encoder": "...", "hardwareEncoder": true, "payloadType": 108,
//!                         "displays": [{ "id", "x", "y", "width", "height", "primary" }], "display": "<id streamed>" }
//!                       { "type": "encoder-fallback", "encoder": "x264enc", "failed": ["nvd3d11h264enc: ..."] }
//!                       { "type": "stats", "bitrateKbps": 2800, "connection": "connected" } every 2 s
//!                       { "type": "error", "message": "..." }
//!                       { "type": "cursor", "peer", "shape" }  the cursor's shape for the viewer in control (Windows)
//!                       { "type": "clipboard", "peer", "kind", "data" }  copied here, for the viewer in control (clip.rs)
//!   stdin, later lines  { "type": "control", "allow": true | false }  grant or withdraw input
//!                       { "type": "input", "data": "<input message>" }  one viewer input message
//!                       { "type": "clipboard", "kind": "text" | "png", "data" }  the controlling viewer's copy
//!                         (relayed by the device tools from the viewer's own input connection)
//!   Closing stdin stops the stream. "raw" reads I420 frames from fd 3 (benchmarks).
//!
//! Input: when the offer carries a data channel labelled "input", the viewer's keyboard and
//! mouse arrive on it (see input.rs) and are injected only while control is granted. Stats then
//! include { "input": { "allowed", "clicks", "keys", "characters", "scrolls" } }.
//!
//! Pipeline: native capture -> NV12 / I420 -> low-latency H.264 (hardware first, encoders.rs) -> rtph264pay (+TWCC) -> webrtcbin, with
//! rtpgccbwe (Google Congestion Control) driving the encoder bitrate from the viewer's feedback.
mod bench;
mod assist_web;
mod encoders;
mod frames;
mod focus;
mod clip;
mod clipdata;
mod input;
mod keymap;
mod pointer;
#[cfg(windows)]
mod adapters;
#[cfg(windows)]
mod winput;
#[cfg(windows)]
mod desktop;
#[cfg(windows)]
mod shud;
#[cfg(target_os = "macos")]
mod sck;

use anyhow::{anyhow, bail, Context, Result};
use gst::glib;
use gst::prelude::*;
use gst_rtp::prelude::*;
use serde::Deserialize;
use serde_json::json;
use std::io::{BufRead, Write};
use std::sync::atomic::Ordering;
use std::str::FromStr;
use std::sync::{Arc, Mutex};

const TWCC_URI: &str = "http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    offer: Sdp,
    #[serde(default)]
    source: Source,
    #[serde(default = "default_fps")]
    fps: u32,
    #[serde(default = "default_max_width")]
    max_width: u32,
    #[serde(default)]
    software_max_width: Option<u32>,
    #[serde(default = "default_start_kbps")]
    start_kbps: u32,
    #[serde(default = "default_min_kbps")]
    min_kbps: u32,
    #[serde(default = "default_max_kbps")]
    max_kbps: u32,
    #[serde(default)]
    ice_servers: Vec<IceServer>,
    #[serde(default)]
    encoder: Option<String>,
    #[serde(default)]
    relay_only: bool,
    /// This viewer asks for TURN relay candidates only (its direct path dropped; TURN recovery). Per-peer: does not
    /// change the process-wide `relay_only` mode or other viewers sharing this stream.
    #[serde(default)]
    prefer_relay: bool,
    #[serde(default = "default_true")]
    congestion_control: bool,
    /// Restrict ICE to these local addresses (benchmarks and pinned interfaces); empty = all.
    #[serde(default)]
    local_addresses: Vec<String>,
    /// This first viewer's id (later viewers join with { "type": "peer" }).
    #[serde(default)]
    peer: Option<String>,
    /// Answer at once and exchange ICE candidates as they appear.
    #[serde(default)]
    trickle: bool,
    /// ICE-TCP candidates too (false: the viewer reached this computer over UDP).
    #[serde(default = "default_true")]
    ice_tcp: bool,
    /// Share this computer's clipboard with the viewer in control. Off where this process cannot reach the person's
    /// clipboard (SYSTEM, linxiq's screen host): a `--clipboard` helper in their session does it.
    #[serde(default = "default_true")]
    clipboard: bool,
}
fn default_true() -> bool { true }
fn default_fps() -> u32 { 30 }
fn default_max_width() -> u32 { 1920 }
fn default_start_kbps() -> u32 { 3000 }
fn default_min_kbps() -> u32 { 300 }
fn default_max_kbps() -> u32 { 8000 }

#[derive(Deserialize)]
struct Sdp { sdp: String }

#[derive(Deserialize, Default)]
struct Source {
    #[serde(default)]
    kind: String,
    display: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    /// "frames": loopback TCP port delivering JPEG frames, each prefixed by its u32 big-endian length.
    port: Option<u16>,
    /// Windows desktop: the display to capture, by its device name ("\\.\DISPLAY2"; the answer lists them). The
    /// primary one when absent or no longer there.
    #[cfg_attr(not(windows), allow(dead_code))]
    monitor: Option<String>,
    /// Its handle in this process, found from `monitor`.
    #[serde(skip)]
    handle: Option<usize>,
}

#[derive(Deserialize, Clone)]
struct IceServer { urls: Urls, username: Option<String>, credential: Option<String> }

#[derive(Deserialize, Clone)]
#[serde(untagged)]
enum Urls { One(String), Many(Vec<String>) }

fn emit(value: serde_json::Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

/// The viewer's H.264 payload type (packetization-mode=1, constrained baseline preferred) and
/// the transport-wide congestion control header extension id, from its offer.
struct OfferInfo { payload_type: u32, twcc_id: Option<u32>, video_mline: u32, audio: Option<(u32, u32)> }

/// This computer's sound can be captured (Windows, with the bundle's wasapi2 and opus plugins).
fn audio_source_available() -> bool {
    ["wasapi2src", "opusenc", "rtpopuspay", "audioconvert", "audioresample"].iter().all(|name| gst::ElementFactory::find(name).is_some())
}

fn read_offer(sdp: &str) -> Result<OfferInfo> {
    let mut in_video = false;
    let mut h264 = Vec::new();
    // The viewer's audio (0.10.0): the Opus payload type of its first audio m-line, and the m-lines' order.
    let (mut mline, mut video_mline, mut audio_mline, mut in_audio, mut opus) = (-1i32, None, None, false, None);
    for line in sdp.lines() {
        if let Some(rest) = line.strip_prefix("m=") {
            mline += 1;
            in_audio = rest.starts_with("audio") && audio_mline.is_none();
            if in_audio { audio_mline = Some(mline as u32) }
            if rest.starts_with("video") && video_mline.is_none() { video_mline = Some(mline as u32) }
            continue
        }
        if in_audio && opus.is_none() {
            if let Some((pt, codec)) = line.strip_prefix("a=rtpmap:").and_then(|rest| rest.split_once(' ')) {
                if codec.to_ascii_uppercase().starts_with("OPUS/48000") { opus = pt.parse::<u32>().ok() }
            }
        }
    }
    let mut fmtp = std::collections::HashMap::new();
    let mut twcc_id = None;
    for line in sdp.lines() {
        if let Some(rest) = line.strip_prefix("m=") { in_video = rest.starts_with("video"); continue }
        if !in_video { continue }
        if let Some(rest) = line.strip_prefix("a=rtpmap:") {
            let mut parts = rest.split_whitespace();
            if let (Some(pt), Some(codec)) = (parts.next(), parts.next()) {
                if codec.to_ascii_uppercase().starts_with("H264/") { h264.push(pt.parse::<u32>()?) }
            }
        } else if let Some(rest) = line.strip_prefix("a=fmtp:") {
            if let Some((pt, params)) = rest.split_once(' ') { fmtp.insert(pt.parse::<u32>()?, params.to_ascii_lowercase()); }
        } else if let Some(rest) = line.strip_prefix("a=extmap:") {
            if let Some((id, uri)) = rest.split_once(' ') {
                if uri.trim() == TWCC_URI { twcc_id = id.split('/').next().and_then(|v| v.parse().ok()) }
            }
        }
    }
    let score = |pt: &u32| {
        let params = fmtp.get(pt).map(String::as_str).unwrap_or("");
        if !params.contains("packetization-mode=1") { return 0 }
        if params.contains("profile-level-id=42e01f") { 4 } else if params.contains("profile-level-id=42001f") { 3 } else if params.contains("profile-level-id=42") { 2 } else { 1 }
    };
    let payload_type = h264.iter().copied().filter(|pt| score(pt) > 0).max_by_key(|pt| score(pt))
        .ok_or_else(|| anyhow!("the viewer offered no H.264 with packetization-mode=1"))?;
    Ok(OfferInfo { payload_type, twcc_id, video_mline: video_mline.unwrap_or(0), audio: opus.zip(audio_mline) })
}

fn source_launch(source: &Source, fps: u32, format: &str) -> Result<String> {
    Ok(match source.kind.as_str() {
        "test" => "videotestsrc is-live=true pattern=ball".to_string(),
        // Browser pages (CDP screencast) and other pushed pictures: JPEG frames from frames.rs.
        "frames" => "appsrc name=frames is-live=true do-timestamp=true format=time caps=image/jpeg,framerate=30/1 ! jpegdec name=decode ! videocrop name=even".to_string(),
        "raw" => {
            let (w, h) = (source.width.context("raw source needs width")?, source.height.context("raw source needs height")?);
            format!("fdsrc fd=3 do-timestamp=true ! rawvideoparse width={w} height={h} format=i420 framerate={fps}/1")
        }
        "" | "desktop" => {
            // No cursor in the picture on Windows and macOS: the viewers draw it from where it is (pointer.rs).
            if cfg!(target_os = "macos") { format!("avfvideosrc name=capture capture-screen=true capture-screen-cursor=false ! video/x-raw,framerate={fps}/1") }
            // Colour conversion on the GPU: the CPU only copies the finished frame, already in the
            // encoder's format (NV12 for hardware encoders, I420 for x264).
            else if cfg!(target_os = "windows") { format!("d3d11screencapturesrc name=capture{} show-cursor=false ! video/x-raw(memory:D3D11Memory),framerate={fps}/1 ! d3d11convert ! video/x-raw(memory:D3D11Memory),format={format} ! d3d11download", monitor_handle(source)) }
            else {
                let display = source.display.as_deref().map(|d| format!(" display-name={d}")).unwrap_or_default();
                format!("ximagesrc name=capture use-damage=false show-pointer=true{display} ! video/x-raw,framerate={fps}/1")
            }
        }
        other => bail!("unknown source kind {other}"),
    })
}

/// Windows desktop capture left in D3D11 textures, for encoders that take them (encoders::chain).
pub(crate) fn gpu_capture(source: &Source, fps: u32) -> Option<String> {
    (cfg!(target_os = "windows") && matches!(source.kind.as_str(), "" | "desktop"))
        .then(|| format!("d3d11screencapturesrc name=capture{} show-cursor=false ! video/x-raw(memory:D3D11Memory),framerate={fps}/1", monitor_handle(source)))
}

fn monitor_handle(source: &Source) -> String { source.handle.map(|handle| format!(" monitor-handle={handle}")).unwrap_or_default() }

fn percent(value: &str) -> String {
    value.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

/// A candidate line's kind: 0 host, 1 server reflexive, 2 relay (peer reflexive and others: None).
fn candidate_kind(candidate: &str) -> Option<usize> {
    let mut words = candidate.split_whitespace();
    words.find(|word| *word == "typ")?;
    match words.next()? { "host" => Some(0), "srflx" => Some(1), "relay" => Some(2), _ => None }
}

#[cfg(test)]
#[test]
fn candidate_kinds() {
    assert_eq!(candidate_kind("candidate:1 1 UDP 2015363327 192.168.1.2 57615 typ host"), Some(0));
    assert_eq!(candidate_kind("candidate:2 1 UDP 1679819007 203.0.113.7 9047 typ srflx raddr 192.168.1.2 rport 57615"), Some(1));
    assert_eq!(candidate_kind("candidate:3 1 UDP 505413887 198.51.100.20 49196 typ relay raddr 192.168.1.2 rport 62929"), Some(2));
    assert_eq!(candidate_kind(""), None);
}

fn configure_ice(webrtc: &gst::Element, servers: &[IceServer], ice_tcp: bool) {
    let mut stun_set = false;
    for server in servers {
        let urls = match &server.urls { Urls::One(u) => vec![u.clone()], Urls::Many(v) => v.clone() };
        for url in urls {
            if let Some(rest) = url.strip_prefix("stun:") {
                if !stun_set { webrtc.set_property("stun-server", format!("stun://{}", rest.split('?').next().unwrap_or(rest))); stun_set = true }
            } else if let Some((scheme, rest)) = url.split_once(':').filter(|(s, _)| *s == "turn" || *s == "turns") {
                let user = server.username.as_deref().map(percent).unwrap_or_default();
                let pass = server.credential.as_deref().map(percent).unwrap_or_default();
                let turn = format!("{scheme}://{user}:{pass}@{rest}");
                let _ = webrtc.emit_by_name::<bool>("add-turn-server", &[&turn]);
            }
        }
    }
    if !stun_set { webrtc.set_property("stun-server", None::<String>) }
    let ice = webrtc.property::<glib::Object>("ice-agent");
    pace_checks(&ice);
    // The viewer reached this computer over UDP already (its link is on the LAN): no ICE-TCP. Its three host
    // candidates per address cost libnice a Windows adapter listing each (GetAdaptersAddresses, 3 to 5 ms) before the
    // first candidate goes out, and their pairs take check ticks.
    if !ice_tcp && ice.find_property("ice-tcp").is_some_and(writable) { ice.set_property("ice-tcp", false) }
}

fn writable(spec: glib::ParamSpec) -> bool { spec.flags().contains(glib::ParamFlags::WRITABLE) && !spec.flags().contains(glib::ParamFlags::CONSTRUCT_ONLY) }

/// libnice sends one connectivity check per Ta tick (20 ms by default) and nominates on later ticks: three ticks at
/// least from the viewer's answer to a nominated pair (its first check, the nomination, the check that carries it),
/// and a timer here fires a little late. 2 ms, below RFC 8445's 5 ms: both ends are ours, on a few pairs, and
/// retransmissions keep their own 500 ms. DSH_SCREEN_ICE_TA_MS overrides it, to measure. The viewer (linxiq-view)
/// paces its side the same way.
fn pace_checks(ice: &glib::Object) {
    if !ice.find_property("agent").is_some_and(|spec| spec.flags().contains(glib::ParamFlags::READABLE)) { return }
    let agent = ice.property::<glib::Object>("agent");
    let ta = std::env::var("DSH_SCREEN_ICE_TA_MS").ok().and_then(|ms| ms.parse::<u32>().ok()).unwrap_or(2).clamp(1, 50);
    if agent.find_property("stun-pacing-timer").is_some_and(writable) { agent.set_property("stun-pacing-timer", ta) }
    // A check lost before the NAT opened for it is tried again 50 ms on, then doubling, instead of after 200 ms (video
    // ICE across networks came up about 2 s after the answer in some opens). DSH_SCREEN_STUN_RTO_MS overrides it.
    let rto = std::env::var("DSH_SCREEN_STUN_RTO_MS").ok().and_then(|ms| ms.parse::<u32>().ok()).unwrap_or(50).clamp(10, 500);
    if agent.find_property("stun-initial-timeout").is_some_and(writable) { agent.set_property("stun-initial-timeout", rto) }
    if agent.find_property("stun-max-retransmissions").is_some_and(writable) { agent.set_property("stun-max-retransmissions", if rto < 200 { 9u32 } else { 7u32 }) }
}


/// One stream process: capture and encode once, then one payloader and webrtcbin per viewer.
struct Stream {
    pipeline: gst::Pipeline,
    tee: gst::Element,
    encoder_unit: encoders::BitrateUnit,
    encoder_name: &'static str,
    encoder_hardware: bool,
    encoder_gpu: bool,
    min_bps: u32,
    max_bps: u32,
    start_bps: u32,
    /// The bitrate the encoder was last given (apply_bitrate).
    applied_bps: std::sync::atomic::AtomicU32,
    congestion_control: bool,
    relay_only: bool,
    local_addresses: Vec<String>,
    input: Arc<input::Input>,
    peers: Mutex<std::collections::HashMap<String, Peer>>,
    /// The first viewer: messages without a peer id (older device tools) mean this one.
    first: String,
    /// This computer's sound (what it plays), Opus-encoded, for the viewers that asked for audio: made for the first.
    audio: Mutex<Option<gst::Element>>,
    /// Its source and the encoded buffers so far (stats), or why it stopped.
    audio_state: Arc<Mutex<(String, u64, Option<String>)>>,
    /// This computer's displays and the one streamed, for the viewers' screen menu: { "displays": [...], "display" }.
    screens: serde_json::Value,
    /// The encoder made its first key unit (a viewer's keyframe is asked for from then on).
    encoded: Arc<std::sync::atomic::AtomicBool>,
    /// A webrtcbin made ahead (spare_webrtc), for the first viewer.
    spare: Mutex<Option<gst::Element>>,
    /// Pictures captured, given to the encoder and encoded, and the encoder's bitrate changes, so far (stats "flow").
    flow: Arc<Flow>,
}

/// When a viewer's video goes into its branch (add_peer): from a keyframe, the frames after it kept whole while ICE and
/// DTLS connect. webrtcbin holds the branch's first RTP packet until DTLS is up; the branch's queue (4 buffers, leaky)
/// keeps EARLY_FRAMES more behind it, and past those the stream waits for DTLS and a new keyframe as before.
#[derive(Default)]
struct Gate(Mutex<GateState>);

#[derive(Default)]
struct GateState { phase: Phase, after_key: u8, dtls: bool }

#[derive(Default, Clone, Copy, PartialEq)]
enum Phase { #[default] Closed, Key, Early, Held, Open }

const EARLY_FRAMES: u8 = 3;

/// The H.264 NAL units of `data` without filler data (type 12), or None when it has none. `length`: AVC's NAL length
/// size (bytes before each unit), None for Annex B start codes. A constant-bitrate encoder pads each picture to its
/// share of the bitrate: VideoToolbox filled a still Retina picture repeated twice a second to 1.8 MB at 30 Mbps, almost
/// all filler. Decoders drop it; sent, it was a burst of a thousand packets twice a second while nothing moved.
fn strip_filler(data: &[u8], length: Option<usize>) -> Option<Vec<u8>> {
    let units: Vec<(usize, usize)> = match length {
        Some(n) if (1..=4).contains(&n) => {
            let mut units = Vec::new();
            let mut at = 0;
            while at + n <= data.len() {
                let size = data[at..at + n].iter().fold(0usize, |v, b| (v << 8) | usize::from(*b));
                if size == 0 || at + n + size > data.len() { return None }
                units.push((at, at + n + size));
                at += n + size;
            }
            if at != data.len() { return None }
            units
        }
        Some(_) => return None,
        None => {
            let mut starts = Vec::new();
            let mut i = 0;
            while i + 3 <= data.len() {
                if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 { starts.push(if i > 0 && data[i - 1] == 0 { i - 1 } else { i }); i += 3 } else { i += 1 }
            }
            starts.iter().enumerate().map(|(k, &s)| (s, starts.get(k + 1).copied().unwrap_or(data.len()))).collect()
        }
    };
    let header = |(from, _): &(usize, usize)| -> Option<u8> {
        let skip = match length { Some(n) => n, None => if data.get(from + 2) == Some(&1) { 3 } else { 4 } };
        data.get(from + skip).map(|b| b & 0x1f)
    };
    if !units.iter().any(|u| header(u) == Some(12)) { return None }
    Some(units.iter().filter(|u| header(u) != Some(12)).flat_map(|&(from, to)| data[from..to].iter().copied()).collect())
}

#[cfg(test)]
mod filler_tests {
    use super::strip_filler;

    #[test]
    fn filler_data_goes_and_the_picture_stays() {
        // AVC, 4-byte lengths: a slice, filler, a slice.
        let avc = [0, 0, 0, 2, 0x41, 0xaa, 0, 0, 0, 3, 0x0c, 0xff, 0xff, 0, 0, 0, 1, 0x41];
        assert_eq!(strip_filler(&avc, Some(4)).unwrap(), vec![0, 0, 0, 2, 0x41, 0xaa, 0, 0, 0, 1, 0x41]);
        assert!(strip_filler(&avc[..6], Some(4)).is_none(), "nothing to strip");
        assert!(strip_filler(&avc[..8], Some(4)).is_none(), "a cut unit is left alone");
        // Annex B: access unit delimiter, slice, filler.
        let annexb = [0, 0, 0, 1, 0x09, 0xf0, 0, 0, 1, 0x65, 0x88, 0, 0, 0, 1, 0x0c, 0xff, 0xff];
        assert_eq!(strip_filler(&annexb, None).unwrap(), vec![0, 0, 0, 1, 0x09, 0xf0, 0, 0, 1, 0x65, 0x88]);
    }
}

/// Where pictures go between the capture and the encoder (the queues before both drop the oldest when full).
#[derive(Default)]
struct Flow { filler_bytes: std::sync::atomic::AtomicU64, captured: std::sync::atomic::AtomicU64, queued: std::sync::atomic::AtomicU64, to_encoder: std::sync::atomic::AtomicU64, encoded: std::sync::atomic::AtomicU64, bitrate_sets: std::sync::atomic::AtomicU64 }

impl Flow {
    /// Counts the buffers through the capture queue, the encoder's queue and the encoder.
    fn watch(self: &Arc<Self>, pipeline: &gst::Pipeline) {
        let count = |element: &str, pad: &str, field: fn(&Flow) -> &std::sync::atomic::AtomicU64| {
            let Some(pad) = pipeline.by_name(element).and_then(|e| e.static_pad(pad)) else { return };
            let flow = self.clone();
            pad.add_probe(gst::PadProbeType::BUFFER, move |_, _| { field(&flow).fetch_add(1, Ordering::Relaxed); gst::PadProbeReturn::Ok });
        };
        count("capq", "sink", |f| &f.captured);
        count("encq", "sink", |f| &f.queued);
        count("enc", "sink", |f| &f.to_encoder);
        count("enc", "src", |f| &f.encoded);
        if let Some(pad) = pipeline.by_name("enc").and_then(|e| e.static_pad("src")) {
            let flow = self.clone();
            pad.add_probe(gst::PadProbeType::BUFFER, move |pad, info| {
                // AVC (VideoToolbox, NVENC): the NAL length size is in codec_data; else Annex B.
                let length = pad.current_caps().and_then(|caps| {
                    let s = caps.structure(0)?;
                    if s.get::<&str>("stream-format").ok()? != "avc" { return Some(None) }
                    let data = s.get::<gst::Buffer>("codec_data").ok()?;
                    let map = data.map_readable().ok()?;
                    Some(Some(usize::from(map.get(4)? & 3) + 1))
                }).unwrap_or(None);
                if let Some(gst::PadProbeData::Buffer(ref mut buffer)) = info.data {
                    let stripped = buffer.map_readable().ok().and_then(|map| strip_filler(&map, length).map(|kept| (map.len() - kept.len(), kept)));
                    if let Some((removed, kept)) = stripped {
                        let mut out = gst::Buffer::from_mut_slice(kept);
                        if buffer.copy_into(out.get_mut().unwrap(), gst::BufferCopyFlags::FLAGS | gst::BufferCopyFlags::TIMESTAMPS | gst::BufferCopyFlags::META, ..).is_ok() {
                            *buffer = out;
                            flow.filler_bytes.fetch_add(removed as u64, Ordering::Relaxed);
                        }
                    }
                }
                gst::PadProbeReturn::Ok
            });
        }
    }
}

/// How far above the encoder's ceiling congestion control may estimate (and pace): DSH_SCREEN_PACING overrides it.
const PACING: f64 = 2.5;

/// Whether the encoder takes `next` (apply_bitrate): a drop of a tenth or more at once (congestion), a rise of a quarter
/// or more, or the last step up to the ceiling. Each change stalls VideoToolbox and drops 2 to 5 pictures.
fn bitrate_step(applied: u32, next: u32, ceiling: u32) -> bool {
    let (applied, next) = (u64::from(applied), u64::from(next));
    applied == 0 || (next < applied && (applied - next) * 10 >= applied)
        || (next > applied && ((next - applied) * 4 >= applied || (next >= u64::from(ceiling) && (next - applied) * 10 >= applied)))
}

#[cfg(test)]
mod bitrate_tests {
    use super::bitrate_step;

    #[test]
    fn the_encoder_drops_at_once_and_rises_in_large_steps() {
        let max = 30_000_000;
        assert!(!bitrate_step(30_000_000, 30_000_000, max), "the same estimate at the ceiling");
        assert!(!bitrate_step(30_000_000, 28_000_000, max), "less than a tenth down");
        assert!(bitrate_step(30_000_000, 27_000_000, max) && bitrate_step(30_000_000, 2_400_000, max), "a tenth or more down at once");
        assert!(!bitrate_step(8_000_000, 9_600_000, max) && bitrate_step(8_000_000, 10_000_000, max), "a quarter up");
        assert!(bitrate_step(26_000_000, 30_000_000, max) && !bitrate_step(29_000_000, 30_000_000, max), "the last step to the ceiling");
        assert!(bitrate_step(0, 4_000_000, max));
    }
}

#[cfg(test)]
mod hot_path_tests {
    use super::Request;

    #[test]
    fn prefer_relay_maps_from_camel_case_and_defaults_off() {
        let base = serde_json::json!({ "offer": { "sdp": "v=0\r\n" } });
        let plain: Request = serde_json::from_value(base.clone()).expect("minimal request");
        assert!(!plain.prefer_relay);
        assert!(!plain.relay_only);
        assert!(plain.ice_tcp);

        let mut relay = base;
        relay["preferRelay"] = serde_json::json!(true);
        relay["iceTcp"] = serde_json::json!(false);
        let parsed: Request = serde_json::from_value(relay).expect("preferRelay request");
        assert!(parsed.prefer_relay, "camelCase preferRelay maps to prefer_relay");
        assert!(!parsed.ice_tcp);
        assert!(!parsed.relay_only, "per-peer preferRelay must not turn on process-wide relay_only");
    }
}

#[cfg(test)]
mod gate_tests {
    use super::Gate;

    #[test]
    fn an_early_keyframe_waits_for_dtls_with_the_frames_after_it() {
        let gate = Gate::default();
        assert!(!gate.pass(true), "nothing before the answer");
        assert!(gate.answered());
        assert!(!gate.pass(false), "not from a delta frame");
        assert!(gate.pass(true));
        assert!(gate.pass(false) && gate.pass(false) && gate.pass(false));
        assert!(!gate.connected(), "the keyframe is on its way: none asked for");
        assert!(gate.pass(false));
    }

    #[test]
    fn past_the_queue_room_it_waits_for_dtls_and_a_new_keyframe() {
        let gate = Gate::default();
        gate.answered();
        assert!(gate.pass(true));
        for _ in 0..3 { assert!(gate.pass(false)) }
        assert!(!gate.pass(false) && !gate.pass(true), "held until DTLS");
        assert!(gate.connected(), "a new keyframe is asked for");
        assert!(!gate.pass(false));
        assert!(gate.pass(true) && gate.pass(false));
    }

    #[test]
    fn a_keyframe_after_dtls_opens_it() {
        let gate = Gate::default();
        gate.answered();
        assert!(gate.connected(), "none came: asked for again");
        assert!(!gate.pass(false));
        assert!(gate.pass(true) && gate.pass(false) && gate.pass(false) && gate.pass(false) && gate.pass(false));
    }
}

impl Gate {
    fn state(&self) -> std::sync::MutexGuard<'_, GateState> { self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) }

    /// The answer is out and the branch linked: from the next keyframe. True the first time.
    fn answered(&self) -> bool {
        let mut gate = self.state();
        if gate.phase != Phase::Closed { return false }
        gate.phase = Phase::Key;
        true
    }

    /// DTLS is up. True when a keyframe should be asked for: none is on its way to the viewer.
    fn connected(&self) -> bool {
        let mut gate = self.state();
        gate.dtls = true;
        match gate.phase {
            Phase::Early => { gate.phase = Phase::Open; false }
            Phase::Open => false,
            Phase::Closed | Phase::Held | Phase::Key => { gate.phase = Phase::Key; true }
        }
    }

    /// Everything goes (a second after DTLS, keyframe or not).
    fn open(&self) { self.state().phase = Phase::Open }

    /// Whether a buffer (a keyframe or not) goes on.
    fn pass(&self, key: bool) -> bool {
        let mut gate = self.state();
        match gate.phase {
            Phase::Open => true,
            Phase::Key if key => {
                gate.phase = if gate.dtls { Phase::Open } else { Phase::Early };
                gate.after_key = 0;
                true
            }
            Phase::Early if gate.after_key < EARLY_FRAMES => { gate.after_key += 1; true }
            Phase::Early => { gate.phase = Phase::Held; false }
            _ => false,
        }
    }
}

struct Peer {
    /// Its audio branch and the audio tee's pad feeding it (none until link_audio linked it).
    audio: Option<(gst::Bin, Option<gst::Pad>)>,
    webrtc: gst::Element,
    media: Option<gst::Bin>,
    tee_pad: Option<gst::Pad>,
    bps: u32,
}

fn new_ssrc() -> u32 {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    ((nanos as u64 ^ ((std::process::id() as u64) << 32)).wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 32) as u32 | 1
}

impl Stream {
    fn encoder(&self) -> Option<gst::Element> { self.pipeline.by_name("enc") }

    /// The encoder follows the slowest viewer's congestion estimate.
    /// The encoder follows congestion control in steps of a tenth or more. Each estimate (several a second, the same
    /// one again at the ceiling) set as it came stalls VideoToolbox: vtenc reconfigures its session before the next
    /// frame and first waits for every frame inside the encoder (some 40 ms), while the leaky queue before it drops.
    fn apply_bitrate(&self) {
        let lowest = self.peers.lock().ok().and_then(|peers| peers.values().map(|p| p.bps).min()).unwrap_or(self.start_bps);
        let target = lowest.clamp(self.min_bps, self.max_bps);
        if !bitrate_step(self.applied_bps.load(Ordering::Relaxed), target, self.max_bps) { return }
        if let Some(enc) = self.encoder() {
            encoders::set_bitrate(&enc, self.encoder_unit, target);
            self.applied_bps.store(target, Ordering::Relaxed);
            self.flow.bitrate_sets.fetch_add(1, Ordering::Relaxed);
        }
    }

    fn current_bitrate(&self) -> u32 { self.peers.lock().ok().and_then(|peers| peers.values().map(|p| p.bps).min()).unwrap_or(self.start_bps) }

    fn request_keyframe(&self) {
        if let Some(enc) = self.encoder() {
            let event = gst_video::UpstreamForceKeyUnitEvent::builder().all_headers(true).build();
            enc.send_event(event);
        }
    }

    fn peer_id(&self, message: &serde_json::Value) -> String { message["peer"].as_str().map(str::to_string).unwrap_or_else(|| self.first.clone()) }

    /// Add a viewer: its webrtcbin answers the offer; the shared H.264 is payloaded for it.
    fn add_peer(self: &Arc<Self>, id: String, offer_sdp: &str, ice_servers: &[IceServer], trickle: bool, ice_tcp: bool, prefer_relay: bool) -> Result<()> {
        let offer = read_offer(offer_sdp)?;
        let (pt, twcc_id, ssrc) = (offer.payload_type, offer.twcc_id, new_ssrc());
        let with_audio = offer.audio.is_some() && audio_source_available();
        // The sound's capture (WASAPI) starts alongside: made while the offer is applied it held the answer, and the
        // gathering after it, about 7 ms. Its branch takes the tee once it is there.
        if with_audio { let stream = self.clone(); std::thread::spawn(move || { let _ = stream.audio_tee(); }); }
        let rtp_caps = format!("application/x-rtp,media=video,encoding-name=H264,payload={pt},clock-rate=90000,packetization-mode=(string)1,ssrc=(uint){ssrc}");
        let spare = self.spare.lock().ok().and_then(|mut spare| spare.take());
        let webrtc = match spare { Some(webrtc) => { webrtc.set_property("name", format!("w-{id}")); webrtc }
            None => gst::ElementFactory::make("webrtcbin").name(format!("w-{id}")).build().context("webrtcbin (gst-plugins-bad webrtc)")? };
        webrtc.set_property_from_str("bundle-policy", "max-bundle");
        configure_ice(&webrtc, ice_servers, ice_tcp);
        // This viewer's video starts at a keyframe (Gate). The one asked for with the answer goes into its branch at
        // once and waits there, with the frames after it, while ICE and DTLS connect: webrtcbin holds the first RTP
        // packet until DTLS is up, then sends them together. Waiting for DTLS to ask for one cost a capture and an
        // encode (about 25 ms) after it.
        let gate = Arc::new(Gate::default());
        let stream = Arc::downgrade(self);
        let keyframe = move || {
            let stream = stream.clone();
            glib::idle_add_once(move || { if let Some(stream) = stream.upgrade() { stream.request_keyframe() } });
        };
        {
            let (gate, keyframe) = (gate.clone(), keyframe.clone());
            let connected = std::sync::atomic::AtomicBool::new(false);
            webrtc.connect_notify(Some("connection-state"), move |w, _| {
                if w.property::<gst_webrtc::WebRTCPeerConnectionState>("connection-state") == gst_webrtc::WebRTCPeerConnectionState::Connected
                    && !connected.swap(true, Ordering::AcqRel) {
                    if gate.connected() { keyframe() }
                    // After a second it goes whatever it is (the viewer asks for a keyframe itself then).
                    let gate = gate.clone();
                    glib::timeout_add_once(std::time::Duration::from_secs(1), move || gate.open());
                }
            });
        }
        if !self.local_addresses.is_empty() {
            // Windows: libnice parses the address with getaddrinfo, which fails before Winsock is started in this
            // process ("Failed to initialize NiceAddress") and then gathers on every interface. A std socket starts it.
            #[cfg(windows)]
            drop(std::net::UdpSocket::bind(("127.0.0.1", 0)));
            let agent = webrtc.property::<gst::glib::Object>("ice-agent");
            for address in &self.local_addresses {
                if !agent.emit_by_name::<bool>("add-local-ip-address", &[address]) { emit(json!({ "type": "debug", "message": format!("ICE address {address} not used") })) }
            }
        }
        if self.relay_only || prefer_relay { webrtc.set_property_from_str("ice-transport-policy", "relay") }
        // Congestion control per viewer (GCC from its TWCC feedback); the encoder takes the lowest.
        {
            let stream = Arc::downgrade(self);
            let peer = id.clone();
            let (congestion_control, min_bps, max_bps, start_bps) = (self.congestion_control, self.min_bps, self.max_bps, self.start_bps);
            webrtc.connect("request-aux-sender", false, move |_| {
                if !congestion_control { return Some(None::<gst::Element>.to_value()) }
                // rtpgccbwe paces at its estimate: capped at the encoder's ceiling, a picture's packets left over its whole
                // frame interval (or longer) and their tail came after the viewer's jitter buffer gave up on it. Its
                // estimate may go above the ceiling (at most 1.5 times what arrives), so the encoder's output drains faster.
                let pacing = std::env::var("DSH_SCREEN_PACING").ok().and_then(|v| v.parse::<f64>().ok()).unwrap_or(PACING).clamp(1.0, 4.0);
                let Ok(gcc) = gst::ElementFactory::make("rtpgccbwe")
                    .property("min-bitrate", min_bps).property("max-bitrate", (f64::from(max_bps) * pacing) as u32).property("estimated-bitrate", start_bps)
                    .build() else { return Some(None::<gst::Element>.to_value()) };
                let stream = stream.clone();
                let peer = peer.clone();
                gcc.connect_notify(Some("estimated-bitrate"), move |gcc, _| {
                    let bps = gcc.property::<u32>("estimated-bitrate").clamp(min_bps, max_bps);
                    let Some(stream) = stream.upgrade() else { return };
                    if let Ok(mut peers) = stream.peers.lock() { if let Some(p) = peers.get_mut(&peer) { p.bps = bps } }
                    stream.apply_bitrate();
                });
                Some(gcc.to_value())
            });
        }
        if trickle {
            // The kinds gathered (host, srflx, relay), told once the gathering is done: a TURN server given and no relay
            // candidate (its allocation refused or unanswered) is said there, without the credentials (relay-missing).
            let kinds = Arc::new(Mutex::new([0u32; 3]));
            let peer = id.clone();
            let counted = kinds.clone();
            webrtc.connect("on-ice-candidate", false, move |values| {
                let mline = values[1].get::<u32>().unwrap_or(0);
                if let Ok(candidate) = values[2].get::<String>() {
                    if let Some(kind) = candidate_kind(&candidate) { if let Ok(mut kinds) = counted.lock() { kinds[kind] += 1 } }
                    emit(json!({ "type": "candidate", "peer": peer, "sdpMLineIndex": mline, "candidate": candidate }))
                }
                None
            });
            let peer = id.clone();
            let turn = ice_servers.iter().any(|server| match &server.urls { Urls::One(u) => u.starts_with("turn"), Urls::Many(v) => v.iter().any(|u| u.starts_with("turn")) });
            let told = std::sync::atomic::AtomicBool::new(false);
            webrtc.connect_notify(Some("ice-gathering-state"), move |w, _| {
                if w.property::<gst_webrtc::WebRTCICEGatheringState>("ice-gathering-state") != gst_webrtc::WebRTCICEGatheringState::Complete || told.swap(true, Ordering::AcqRel) { return }
                let [host, srflx, relay] = kinds.lock().map(|kinds| *kinds).unwrap_or_default();
                emit(json!({ "type": "gathered", "peer": peer, "host": host, "srflx": srflx, "relay": relay, "turn": turn,
                    "problem": if turn && relay == 0 { Some("relay-missing") } else { None } }));
            });
        }
        self.pipeline.add(&webrtc)?;
        if let Ok(mut peers) = self.peers.lock() { peers.insert(id.clone(), Peer { audio: None, webrtc: webrtc.clone(), media: None, tee_pad: None, bps: self.start_bps }); }
        webrtc.sync_state_with_parent()?;

        // Answer when gathering completes (or after 3 s); with trickle, at once.
        let answered = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let send_answer = {
            let webrtc = webrtc.clone();
            let answered = answered.clone();
            let peer = id.clone();
            let encoder_name = self.encoder_name;
            let encoder_hardware = self.encoder_hardware;
            let encoder_gpu = self.encoder_gpu;
            let screens = self.screens.clone();
            // `created`: the answer as webrtcbin made it (trickle: candidates follow; its local description may not be
            // set yet), else the local description with the candidates gathered.
            move |created: Option<gst_webrtc::WebRTCSessionDescription>| {
                if answered.swap(true, Ordering::SeqCst) { return }
                let Some(local) = created.or_else(|| webrtc.property::<Option<gst_webrtc::WebRTCSessionDescription>>("local-description")) else { answered.store(false, Ordering::SeqCst); return };
                let gathering = format!("{:?}", webrtc.property::<gst_webrtc::WebRTCICEGatheringState>("ice-gathering-state")).to_lowercase();
                match local.sdp().as_text() {
                    Ok(sdp) => emit(json!({ "type": "answer", "peer": peer, "sdp": sdp, "encoder": encoder_name, "hardwareEncoder": encoder_hardware, "gpuPipeline": encoder_gpu, "payloadType": pt, "gathering": gathering,
                        "congestionControl": gst::ElementFactory::find("rtpgccbwe").is_some(), "input": false, "stdinInput": true, "multiPeer": true, "trickle": trickle, "audio": with_audio,
                        "displays": screens["displays"], "display": screens["display"] })),
                    Err(e) => emit(json!({ "type": "error", "peer": peer, "message": format!("answer: {e}") })),
                }
            }
        };
        if !trickle {
            let send = send_answer.clone();
            webrtc.connect_notify(Some("ice-gathering-state"), move |webrtc, _| {
                if webrtc.property::<gst_webrtc::WebRTCICEGatheringState>("ice-gathering-state") == gst_webrtc::WebRTCICEGatheringState::Complete {
                    let send = send.clone();
                    glib::idle_add_once(move || send(None));
                }
            });
        }
        // Create the send-only transceiver before applying the offer: GStreamer 1.24 only creates
        // transceivers for a remote offer while answering, 1.28 while applying it.
        let own_transceiver = webrtc.emit_by_name::<gst_webrtc::WebRTCRTPTransceiver>("add-transceiver", &[
            &gst_webrtc::WebRTCRTPTransceiverDirection::Sendonly, &gst::Caps::from_str(&rtp_caps).context("RTP caps")?,
        ]);
        // The viewer asked for this computer's sound too, and it can be captured here.
        let audio_caps = offer.audio.filter(|_| audio_source_available()).map(|(apt, _)| format!("application/x-rtp,media=audio,encoding-name=OPUS,payload={apt},clock-rate=48000,encoding-params=(string)2,ssrc=(uint){}", new_ssrc()));
        if let Some(caps) = &audio_caps {
            webrtc.emit_by_name::<gst_webrtc::WebRTCRTPTransceiver>("add-transceiver", &[&gst_webrtc::WebRTCRTPTransceiverDirection::Sendonly, &gst::Caps::from_str(caps).context("audio RTP caps")?]);
        }
        let (video_mline, audio) = (offer.video_mline, offer.audio);
        let sdp = gst_sdp::SDPMessage::parse_buffer(offer_sdp.as_bytes()).context("parsing the offer")?;
        let remote = gst_webrtc::WebRTCSessionDescription::new(gst_webrtc::WebRTCSDPType::Offer, sdp);
        let stream = self.clone();
        let peer = id.clone();
        let webrtc_for_answer = webrtc.clone();
        let (keyframe_for_answer, encoded) = (keyframe.clone(), self.encoded.clone());
        let on_remote = gst::Promise::with_change_func(move |reply| {
            let webrtc = webrtc_for_answer.clone();
            if let Ok(Some(reply)) = reply {
                if let Ok(error) = reply.value("error") { emit(json!({ "type": "error", "peer": peer, "message": format!("applying the offer: {error:?}") })); return }
            }
            // The branches are linked to the shared tee only once the answer is made: data reaching webrtcbin before
            // then gives its sink pad caps (the encoder's own profile-level-id) that it intersects with the offer, and a
            // browser offering only 42e01f then has its video rejected (seen when attaching the sound took a moment).
            let attach = || -> Result<Vec<(gst::Pad, gst::Pad)>> {
                let mut links = Vec::new();
                let transceiver = webrtc.emit_by_name::<Option<gst_webrtc::WebRTCRTPTransceiver>>("get-transceiver", &[&(video_mline as i32)]).unwrap_or_else(|| own_transceiver.clone());
                transceiver.set_property("direction", gst_webrtc::WebRTCRTPTransceiverDirection::Sendonly);
                // Answer the viewer's NACKs with retransmissions (RTX).
                transceiver.set_property("do-nack", true);
                let mut preferences = rtp_caps.clone();
                if let Some(id) = twcc_id { preferences.push_str(&format!(",extmap-{id}=(string)\"{TWCC_URI}\"")) }
                transceiver.set_property("codec-preferences", gst::Caps::from_str(&preferences).context("codec preferences")?);
                let media = gst::parse::bin_from_description(&format!(
                    "queue max-size-buffers=4 leaky=downstream ! rtph264pay name=pay pt={pt} ssrc={ssrc} config-interval=-1 aggregate-mode=zero-latency mtu=1200 ! capsfilter caps=\"{rtp_caps}\""), true)
                    .context("building the viewer's payloader")?;
                stream.pipeline.add(&media)?;
                {
                    let gate = gate.clone();
                    media.static_pad("sink").context("payloader input")?.add_probe(gst::PadProbeType::BUFFER, move |_, info| {
                        let key = info.buffer().is_some_and(|buffer| !buffer.flags().contains(gst::BufferFlags::DELTA_UNIT));
                        if gate.pass(key) { gst::PadProbeReturn::Ok } else { gst::PadProbeReturn::Drop }
                    });
                }
                // An ALLOCATION query (the encoder asks every branch again when a viewer joins) is serialized: the
                // branch's queue holds it until its buffers are out. A viewer whose DTLS never came up never takes them
                // (webrtcbin keeps its first packet until then), so the query and the shared encoder behind it waited for
                // good: every viewer joining after it got no picture, and the branch could not be unlinked either. The
                // RTP branch has nothing to say about the encoder's buffers: answered here, it never waits.
                media.static_pad("sink").context("payloader input")?.add_probe(gst::PadProbeType::QUERY_DOWNSTREAM, |_, info| {
                    if info.query().is_some_and(|query| matches!(query.view(), gst::QueryView::Allocation(_))) { gst::PadProbeReturn::Handled } else { gst::PadProbeReturn::Ok }
                });
                if let Some(id) = twcc_id {
                    let pay = media.by_name("pay").context("payloader")?;
                    let ext = gst_rtp::RTPHeaderExtension::create_from_uri(TWCC_URI).context("TWCC header extension (rtpmanager)")?;
                    ext.set_id(id);
                    pay.emit_by_name::<()>("add-extension", &[&ext]);
                }
                let sink = webrtc.request_pad_simple(&format!("sink_{video_mline}")).context("webrtcbin video sink")?;
                media.static_pad("src").context("payloader output")?.link(&sink)?;
                media.sync_state_with_parent()?;
                let tee_pad = stream.tee.request_pad_simple("src_%u").context("tee output")?;
                links.push((tee_pad.clone(), media.static_pad("sink").context("payloader input")?));
                if let Ok(mut peers) = stream.peers.lock() { if let Some(p) = peers.get_mut(&peer) { p.media = Some(media); p.tee_pad = Some(tee_pad) } }
                // This computer's sound, on the viewer's audio m-line.
                if let (Some(caps), Some((_, audio_mline))) = (&audio_caps, audio) {
                    let attached = (|| -> Result<gst::Bin> {
                        if let Some(transceiver) = webrtc.emit_by_name::<Option<gst_webrtc::WebRTCRTPTransceiver>>("get-transceiver", &[&(audio_mline as i32)]) {
                            transceiver.set_property("direction", gst_webrtc::WebRTCRTPTransceiverDirection::Sendonly);
                            transceiver.set_property("codec-preferences", gst::Caps::from_str(caps).context("audio codec preferences")?);
                        }
                        let branch = gst::parse::bin_from_description(&format!("queue max-size-time=200000000 leaky=downstream ! rtpopuspay dtx=true ! capsfilter caps=\"{caps}\""), true).context("the viewer's audio payloader")?;
                        stream.pipeline.add(&branch)?;
                        branch.static_pad("src").context("audio payloader output")?.link(&webrtc.request_pad_simple(&format!("sink_{audio_mline}")).context("webrtcbin audio sink")?)?;
                        branch.sync_state_with_parent()?;
                        Ok(branch)
                    })();
                    match attached {
                        // Fed from the sound's tee once the answer is made (link_audio).
                        Ok(branch) => if let Ok(mut peers) = stream.peers.lock() { if let Some(p) = peers.get_mut(&peer) { p.audio = Some((branch, None)) } },
                        // Without sound the picture still goes.
                        Err(error) => emit(json!({ "type": "audio-error", "peer": peer, "message": format!("{error:#}") })),
                    }
                }
                Ok(links)
            };
            let links = match attach() { Ok(links) => links, Err(error) => { emit(json!({ "type": "error", "peer": peer, "message": format!("{error:#}") })); return } };
            let send = send_answer.clone();
            let stream_for_audio = stream.clone();
            let webrtc_for_local = webrtc.clone();
            let peer_for_answer = peer.clone();
            let on_answer = gst::Promise::with_change_func(move |reply| {
                let answer = match reply { Ok(Some(reply)) => reply.value("answer").ok().and_then(|v| v.get::<gst_webrtc::WebRTCSessionDescription>().ok()), _ => None };
                let Some(answer) = answer else { emit(json!({ "type": "error", "peer": peer_for_answer, "message": "webrtcbin produced no answer" })); return };
                webrtc_for_local.emit_by_name::<()>("set-local-description", &[&answer, &None::<gst::Promise>]);
                for (source, sink) in &links { if let Err(error) = source.link(sink) { emit(json!({ "type": "error", "peer": peer_for_answer, "message": format!("linking the viewer's stream: {error:?}") })) } }
                // Its sound: the capture may still be starting (8–10 ms, WASAPI), which the answer does not wait for.
                let branch = stream_for_audio.peers.lock().ok().and_then(|peers| peers.get(&peer_for_answer)
                    .and_then(|p| p.audio.as_ref().filter(|(_, pad)| pad.is_none()).map(|(branch, _)| branch.clone())));
                if let Some(branch) = branch {
                    let (stream, peer) = (stream_for_audio.clone(), peer_for_answer.clone());
                    std::thread::spawn(move || stream.link_audio(&peer, branch));
                }
                // Its first keyframe: asked for now (a new encoder's first frame is one anyway), and waiting in the
                // branch for DTLS.
                if gate.answered() && encoded.load(Ordering::Acquire) { keyframe_for_answer() }
                // Trickle: at once, from here (the main loop may be busy); otherwise once gathered or after 3 s.
                if trickle { send(Some(answer)) }
                else { glib::timeout_add_once(std::time::Duration::from_secs(3), move || send(None)); }
            });
            webrtc.emit_by_name::<()>("create-answer", &[&None::<gst::Structure>, &on_answer]);
        });
        webrtc.emit_by_name::<()>("set-remote-description", &[&remote, &on_remote]);
        Ok(())
    }

    /// Feeds a viewer's audio branch (on its webrtcbin since its answer) from the sound's tee, once that is made.
    fn link_audio(&self, peer: &str, branch: gst::Bin) {
        let linked = (|| -> Result<()> {
            let tee = self.audio_tee()?;
            let sink = branch.static_pad("sink").context("audio payloader input")?;
            let mut peers = self.peers.lock().map_err(|_| anyhow!("peers lock"))?;
            // Gone meanwhile: remove_peer took its branch away.
            let Some(entry) = peers.get_mut(peer).and_then(|p| p.audio.as_mut()).filter(|(b, _)| *b == branch) else { return Ok(()) };
            let pad = tee.request_pad_simple("src_%u").context("audio tee output")?;
            if let Err(error) = pad.link(&sink) { tee.release_request_pad(&pad); bail!("linking the viewer's sound: {error:?}") }
            entry.1 = Some(pad);
            Ok(())
        })();
        if let Err(error) = linked { emit(json!({ "type": "audio-error", "peer": peer, "message": format!("{error:#}") })) }
    }

    /// This computer's sound for the viewers: the system's mix (WASAPI loopback), Opus at 48 kHz, made once.
    fn audio_tee(&self) -> Result<gst::Element> {
        let mut audio = self.audio.lock().map_err(|_| anyhow!("audio lock"))?;
        if let Some(tee) = audio.as_ref() { return Ok(tee.clone()) }
        // The classic WASAPI source (MMDevice) works for a SYSTEM process in the person's session; wasapi2 (WinRT) as
        // the fallback, or chosen with DSH_SCREEN_AUDIO=wasapi2.
        let source = match std::env::var("DSH_SCREEN_AUDIO").ok().as_deref() {
            Some("wasapi2") => "wasapi2src",
            _ if gst::ElementFactory::find("wasapisrc").is_some() => "wasapisrc",
            _ => "wasapi2src",
        };
        // Capture and encode in the "audio" bin (its errors stop only the sound); the tee beside the viewers' branches.
        let bin = gst::parse::bin_from_description(&format!(
            "{source} loopback=true low-latency=true ! queue max-size-time=200000000 leaky=downstream ! audioconvert ! audioresample ! audio/x-raw,rate=48000,channels=2 \
             ! opusenc name=opus bitrate=96000 bitrate-type=vbr frame-size=20 dtx=true"), true).context("capturing this computer's sound (wasapi, opus)")?;
        bin.set_property("name", "audio");
        let tee = gst::ElementFactory::make("tee").name("audio-tee").property("allow-not-linked", true).build().context("audio tee")?;
        if let Ok(mut state) = self.audio_state.lock() { *state = (source.to_string(), 0, None) }
        let counter = self.audio_state.clone();
        tee.static_pad("sink").context("audio tee input")?.add_probe(gst::PadProbeType::BUFFER, move |_, _| {
            if let Ok(mut state) = counter.lock() { state.1 += 1 }
            gst::PadProbeReturn::Ok
        });
        // Silence is not sent: after half a second below -60 dBFS the encoder gets nothing until sound comes back (the
        // viewer's decoder fills the gap). Opus DTX alone does not apply to music-mode encoding.
        let quiet_since: Arc<Mutex<Option<std::time::Instant>>> = Arc::new(Mutex::new(None));
        bin.by_name("opus").context("opus encoder")?.static_pad("sink").context("opus input")?.add_probe(gst::PadProbeType::BUFFER, move |_, info| {
            let Some(buffer) = info.buffer() else { return gst::PadProbeReturn::Ok };
            let Ok(map) = buffer.map_readable() else { return gst::PadProbeReturn::Ok };
            let peak = map.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]).unsigned_abs()).max().unwrap_or(0);
            let Ok(mut quiet) = quiet_since.lock() else { return gst::PadProbeReturn::Ok };
            if peak > 33 { *quiet = None; return gst::PadProbeReturn::Ok }
            if quiet.get_or_insert_with(std::time::Instant::now).elapsed() > std::time::Duration::from_millis(500) { gst::PadProbeReturn::Drop } else { gst::PadProbeReturn::Ok }
        });
        self.pipeline.add_many([bin.upcast_ref::<gst::Element>(), &tee])?;
        bin.link(&tee).context("linking the sound to its tee")?;
        tee.sync_state_with_parent()?;
        bin.sync_state_with_parent()?;
        *audio = Some(tee.clone());
        Ok(tee)
    }

    /// A viewer's ICE candidate (trickle).
    fn add_candidate(&self, id: &str, mline: u32, candidate: &str) {
        let webrtc = self.peers.lock().ok().and_then(|peers| peers.get(id).map(|p| p.webrtc.clone()));
        if let Some(webrtc) = webrtc { if !candidate.is_empty() { webrtc.emit_by_name::<()>("add-ice-candidate", &[&mline, &candidate]) } }
    }

    /// Remove a viewer: unlink its branch when idle, then stop and drop its elements.
    fn remove_peer(self: &Arc<Self>, id: &str) {
        let Some(mut peer) = self.peers.lock().ok().and_then(|mut peers| peers.remove(id)) else { return };
        #[cfg(windows)]
        let controlled = self.input.controller().as_deref() == Some(id);
        self.input.set_allowed(id, false);
        #[cfg(windows)]
        if controlled && self.input.controller().is_none() { shud::set_person(None); }
        if let Some((branch, None)) = &peer.audio {
            // Not fed from the tee yet (link_audio).
            let (stream, branch) = (self.clone(), branch.clone());
            peer.audio = None;
            std::thread::spawn(move || { let _ = branch.set_state(gst::State::Null); let _ = stream.pipeline.remove(&branch); });
        }
        if let Some((branch, Some(pad))) = peer.audio.take() {
            let stream = self.clone();
            let slot = Mutex::new(Some(branch));
            pad.add_probe(gst::PadProbeType::IDLE, move |pad, _| {
                if let Some(peer_pad) = pad.peer() { let _ = pad.unlink(&peer_pad); }
                if let Some(branch) = slot.lock().ok().and_then(|mut s| s.take()) {
                    let (stream, pad) = (stream.clone(), pad.clone());
                    std::thread::spawn(move || {
                        let _ = branch.set_state(gst::State::Null);
                        let _ = stream.pipeline.remove(&branch);
                        if let Some(tee) = pad.parent_element() { tee.release_request_pad(&pad) }
                    });
                }
                gst::PadProbeReturn::Remove
            });
        }
        let stream = self.clone();
        let finish = move |peer: Peer| {
            if let Some(media) = &peer.media { let _ = media.set_state(gst::State::Null); let _ = stream.pipeline.remove(media); }
            let _ = peer.webrtc.set_state(gst::State::Null);
            let _ = stream.pipeline.remove(&peer.webrtc);
            if let Some(pad) = &peer.tee_pad { stream.tee.release_request_pad(pad) }
            stream.apply_bitrate();
        };
        match peer.tee_pad.clone() {
            Some(pad) => {
                let slot = Mutex::new(Some((peer, finish)));
                pad.add_probe(gst::PadProbeType::IDLE, move |pad, _| {
                    if let Some(peer_pad) = pad.peer() { let _ = pad.unlink(&peer_pad); }
                    // Off the main loop: a webrtcbin whose viewer is gone can take long to stop (its ICE and DTLS),
                    // and a new viewer's answer must not wait for it.
                    if let Some((peer, finish)) = slot.lock().ok().and_then(|mut s| s.take()) { std::thread::spawn(move || finish(peer)); }
                    gst::PadProbeReturn::Remove
                });
            }
            None => { std::thread::spawn(move || finish(peer)); }
        }
        emit(json!({ "type": "closed", "peer": id }));
    }

    fn stats(&self) -> serde_json::Value {
        let peers: serde_json::Map<String, serde_json::Value> = self.peers.lock().map(|peers| peers.iter().map(|(id, p)| {
            let state = p.webrtc.property::<gst_webrtc::WebRTCPeerConnectionState>("connection-state");
            let ice = p.webrtc.property::<gst_webrtc::WebRTCICEConnectionState>("ice-connection-state");
            (id.clone(), json!({ "connection": format!("{state:?}").to_lowercase(), "ice": format!("{ice:?}").to_lowercase(), "bitrateKbps": p.bps / 1000 }))
        }).collect()).unwrap_or_default();
        let first = peers.get(&self.first).cloned().unwrap_or(json!({}));
        // Top-level connection/ice describe the first viewer (device tools before 0.5.0 read these).
        let flow = |n: &std::sync::atomic::AtomicU64| n.load(Ordering::Relaxed);
        json!({ "type": "stats", "bitrateKbps": self.current_bitrate() / 1000, "connection": first["connection"], "ice": first["ice"], "peers": peers, "input": self.input.stats(),
            "flow": { "captured": flow(&self.flow.captured), "queued": flow(&self.flow.queued), "toEncoder": flow(&self.flow.to_encoder), "encoded": flow(&self.flow.encoded), "bitrateSets": flow(&self.flow.bitrate_sets), "fillerKB": flow(&self.flow.filler_bytes) / 1024 },
            "audio": self.audio_state.lock().ok().filter(|state| !state.0.is_empty()).map(|state| json!({ "source": state.0, "buffers": state.1, "error": state.2 })) })
    }
}

/// Load the plugins a desktop stream uses before the request arrives. Loading them is most of a cold start (Windows:
/// d3d11 about 0.8 s, enumerating the adapters; nvcodec about 0.25 s, probing CUDA and NVENC), so the runtime starts a
/// process ahead and leaves it waiting for its request with them loaded. Factories missing here are skipped.
fn preload_plugins() {
    let names: &[&str] = if cfg!(target_os = "windows") {
        &["d3d11screencapturesrc", "d3d11convert", "d3d11download", "nvd3d11h264enc", "qsvh264enc", "amfh264enc", "mfh264enc", "x264enc",
          "wasapisrc", "wasapi2src"]
    } else if cfg!(target_os = "macos") {
        &["vtenc_h264_hw", "vtenc_h264", "x264enc", "videoconvert", "videoscale", "appsrc"]
    } else {
        &["ximagesrc", "vah264enc", "vaapih264enc", "x264enc", "videoconvert", "videoscale"]
    };
    let common = ["h264parse", "tee", "queue", "capsfilter", "webrtcbin", "rtph264pay", "rtpgccbwe", "nicesrc", "nicesink", "dtlssrtpenc", "dtlssrtpdec",
        "srtpenc", "srtpdec", "rtpbin", "opusenc", "rtpopuspay", "audioconvert", "audioresample"];
    for name in names.iter().chain(common.iter()) {
        if let Some(factory) = gst::ElementFactory::find(name) { let _ = factory.load(); }
    }
    // The DTLS certificate: the first dtlsdec of a process generates it (about 8 ms, TOWER-PC) and every later one
    // shares it. Made here, applying the offer does not wait for it.
    let _ = gst::ElementFactory::make("dtlsdec").build();
}

/// A webrtcbin for the first viewer, made ahead with what setting one up uses first: on Windows Winsock and libnice's
/// address parsing (about 2 ms with the first local address), and webrtcbin's own making (about 1 ms).
fn spare_webrtc() -> Option<gst::Element> {
    #[cfg(windows)]
    {
        drop(std::net::UdpSocket::bind(("127.0.0.1", 0)));
        if let Ok(warm) = gst::ElementFactory::make("webrtcbin").build() {
            let _ = warm.property::<gst::glib::Object>("ice-agent").emit_by_name::<bool>("add-local-ip-address", &[&"127.0.0.1"]);
        }
    }
    gst::ElementFactory::make("webrtcbin").build().ok()
}

/// The hardware encoder this computer streams with (the cached choice for the default preset), opened ahead and held in
/// READY. On Windows that makes the D3D11 device for the encoder's adapter: about 160 ms of the stream's start, the
/// first device of the process. The stream's pipeline gets that device (shared_device) and makes none. Skipped with
/// DSH_SCREEN_NO_WARM, without a hardware encoder, or when none is cached yet and testing one would take long.
fn warm_encoder() -> Option<gst::Element> {
    if std::env::var_os("DSH_SCREEN_NO_WARM").is_some() || !cfg!(windows) { return None }
    let preferred = std::env::var("DSH_SCREEN_ENCODER").ok().filter(|value| !value.trim().is_empty());
    let skip = |why: String| { emit(json!({ "type": "debug", "message": format!("encoder not warmed: {why}") })); None };
    let (encoder, _, cached) = encoders::choose(preferred.as_deref(), 60, 4000).ok()?;
    if !encoder.hardware || !cached { return None }
    // Its launch line ends in the profile caps, which need an element after them.
    let warm = match gst::parse::launch(&format!("{} ! fakesink", encoder.launch)) { Ok(warm) => warm, Err(error) => return skip(format!("{}: {error}", encoder.launch)) };
    if let Err(error) = warm.set_state(gst::State::Ready) { let _ = warm.set_state(gst::State::Null); return skip(format!("{}: {error}", encoder.factory)) }
    if std::env::var("DSH_SCREEN_WARM_SESSION").map_or(true, |value| value != "0") {
        let started = std::time::Instant::now();
        let result = warm_session(&encoder, shared_device(&warm).as_ref());
        emit(json!({ "type": "debug", "message": format!("encoder session warmed in {} ms: {}", started.elapsed().as_millis(), result.err().map_or("ok".into(), |e| e.to_string())) }));
    }
    Some(warm)
}

/// Encodes two small frames on the warmed encoder's device and closes again. A stream's capture takes its first frame
/// only once the encoder has opened its session (the caps reach it first), and NVENC's first session in a process takes
/// about 45 ms to open (TOWER-PC); the ones after it open faster.
fn warm_session(encoder: &encoders::Encoder, device: Option<&gst::Context>) -> Result<()> {
    let upload = if encoder.d3d11 { "d3d11upload ! video/x-raw(memory:D3D11Memory),format=NV12 ! " } else { "" };
    let launch = format!("videotestsrc num-buffers=2 ! video/x-raw,format=NV12,width=640,height=360,framerate=30/1 ! {upload}{} ! fakesink", encoder.launch);
    let pipeline = gst::parse::launch(&launch)?.downcast::<gst::Pipeline>().map_err(|_| anyhow!("not a pipeline"))?;
    if let Some(device) = device { pipeline.set_context(device) }
    let bus = pipeline.bus().context("bus")?;
    let result = match pipeline.set_state(gst::State::Playing) {
        Err(error) => Err(anyhow!("{error}")),
        Ok(_) => match bus.timed_pop_filtered(gst::ClockTime::from_seconds(3), &[gst::MessageType::Eos, gst::MessageType::Error]) {
            Some(message) => match message.view() { gst::MessageView::Error(err) => Err(anyhow!("{}", err.error())), _ => Ok(()) },
            None => Err(anyhow!("timed out")),
        },
    };
    let _ = pipeline.set_state(gst::State::Null);
    result
}

/// The warmed encoder's D3D11 device, for the stream's pipeline (its elements take it instead of making their own when
/// it is on their adapter).
fn shared_device(warm: &gst::Element) -> Option<gst::Context> {
    // Asked of the encoder's own pad: an element query would go to the peer of its (unlinked) input.
    let pad = warm.downcast_ref::<gst::Bin>()?.by_name("enc")?.static_pad("src")?;
    let mut query = gst::query::Context::new("gst.d3d11.device.handle");
    if !pad.query(&mut query) { return None }
    query.context_owned()
}

fn run() -> Result<()> {
    let start = std::time::Instant::now();
    emit(json!({ "type": "startup", "stage": "processEntry", "ms": 0 }));
    gst::init()?;
    emit(json!({ "type": "startup", "stage": "gstInit", "ms": start.elapsed().as_millis() as u64 }));
    preload_plugins();
    #[cfg(windows)]
    let adapters = adapters::install();
    let spare = spare_webrtc();
    let warm = warm_encoder();
    emit(json!({ "type": "startup", "stage": "preloaded", "ms": start.elapsed().as_millis() as u64, "warmEncoder": warm.is_some() }));
    let mut line = String::new();
    std::io::stdin().lock().read_line(&mut line).context("reading the request")?;
    // A process the runtime started ahead (its standby) has waited here; stages after this one are what a viewer waits for.
    emit(json!({ "type": "startup", "stage": "request", "ms": start.elapsed().as_millis() as u64 }));
    // The network adapters, for libnice's gathering in some 15 ms (adapters.rs).
    #[cfg(windows)]
    if adapters { adapters::refresh() }
    // Windows wakes a process's timers on its 15.6 ms clock tick unless the process asks for a finer one: libnice's
    // checks (every 20 ms) and GLib's and GStreamer's short timeouts then wait up to a tick longer each. While this
    // process streams it asks for 1 ms (its exit gives it back; a standby waiting above has not asked).
    #[cfg(windows)]
    unsafe { windows_sys::Win32::Media::timeBeginPeriod(1); }
    #[allow(unused_mut)]
    let mut request: Request = serde_json::from_str(&line).context("parsing the request")?;
    // Windows desktop: the display asked for (the primary one by default); input goes to it.
    // The streamed display, where the pointer's position becomes a fraction of the picture (pointer.rs).
    #[allow(unused_mut)]
    let mut pointer_area: Option<pointer::Area> = None;
    #[cfg(target_os = "macos")]
    if matches!(request.source.kind.as_str(), "" | "desktop") { pointer_area = Some(pointer::main_display()) }
    #[cfg(windows)]
    let screens = if matches!(request.source.kind.as_str(), "" | "desktop") {
        winput::dpi_aware();
        let monitors = winput::monitors();
        let chosen = request.source.monitor.as_deref().and_then(|id| monitors.iter().find(|m| m.id == id)).or(monitors.first()).cloned();
        if let Some(monitor) = &chosen {
            winput::set_target(monitor);
            request.source.handle = Some(monitor.handle);
            pointer_area = Some(pointer::Area { x: f64::from(monitor.x), y: f64::from(monitor.y), width: f64::from(monitor.width), height: f64::from(monitor.height) });
        }
        json!({ "displays": monitors, "display": chosen.map(|m| m.id) })
    } else { json!({ "displays": [], "display": null }) };
    #[cfg(not(windows))]
    let screens = json!({ "displays": [], "display": null });
    let select_start = std::time::Instant::now();
    let (encoder, encoder_fallbacks, cache_hit) = encoders::choose(request.encoder.as_deref(), request.fps, request.start_kbps)?;
    emit(json!({ "type": "startup", "stage": "encoderSelected", "ms": start.elapsed().as_millis() as u64,
        "selectMs": select_start.elapsed().as_millis() as u64, "cacheHit": cache_hit }));
    if !encoder.hardware {
        if let Some(cap) = request.software_max_width { request.max_width = request.max_width.min(cap.max(16)); }
    }
    if !encoder_fallbacks.is_empty() { emit(json!({ "type": "encoder-fallback", "encoder": encoder.factory, "failed": encoder_fallbacks })) }
    // macOS desktop: ScreenCaptureKit, scaled to the encoder's size by the system (sck.rs).
    #[cfg(target_os = "macos")]
    let capture = if matches!(request.source.kind.as_str(), "" | "desktop") { Some(sck::Capture::open(request.fps, request.max_width)?) } else { None };
    #[cfg(target_os = "macos")]
    let source = match &capture { Some(capture) => capture.launch(), None => source_launch(&request.source, request.fps, encoder.format)? };
    #[cfg(not(target_os = "macos"))]
    let source = source_launch(&request.source, request.fps, encoder.format)?;
    // Capture and encode once; each viewer gets its own branch of the tee.
    let chain = format!("{} ! tee name=t allow-not-linked=true", encoders::chain(&source, gpu_capture(&request.source, request.fps).as_deref(), &encoder, request.max_width));
    let pipeline = gst::parse::launch(&chain).context("building the capture and encoder chain")?.downcast::<gst::Pipeline>().map_err(|_| anyhow!("not a pipeline"))?;
    let tee = pipeline.by_name("t").context("tee")?;
    if let Some(context) = warm.as_ref().and_then(shared_device) { pipeline.set_context(&context) }
    let encoded = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flow = Arc::new(Flow::default());
    flow.watch(&pipeline);
    if let Some(enc) = pipeline.by_name("enc") {
        for (pad_name, stage) in [("sink", "firstCapturedAtEncoder"), ("src", "firstKeyUnit")] {
            if let Some(pad) = enc.static_pad(pad_name) {
                let encoded = encoded.clone();
                pad.add_probe(gst::PadProbeType::BUFFER, move |_, info| {
                    if pad_name == "src" && info.buffer().is_none_or(|b| b.flags().contains(gst::BufferFlags::DELTA_UNIT) || b.pts().is_none()) {
                        return gst::PadProbeReturn::Ok
                    }
                    if pad_name == "src" { encoded.store(true, Ordering::Release) }
                    emit(json!({ "type": "startup", "stage": stage, "ms": start.elapsed().as_millis() as u64 }));
                    gst::PadProbeReturn::Remove
                });
            }
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(capture) = &capture {
        capture.feed(pipeline.by_name("sck").context("capture source")?.downcast::<gst_app::AppSrc>().map_err(|_| anyhow!("capture source is not an appsrc"))?);
    }
    if request.source.kind == "frames" {
        let port = request.source.port.context("the frames source needs a port")?;
        let appsrc = pipeline.by_name("frames").context("frames source")?.downcast::<gst_app::AppSrc>().map_err(|_| anyhow!("frames source is not an appsrc"))?;
        if let (Some(decoder), Some(crop)) = (pipeline.by_name("decode"), pipeline.by_name("even")) { frames::keep_even(&decoder, &crop) }
        frames::feed(appsrc, port)?;
    }
    let first = request.peer.clone().unwrap_or_else(|| "0".to_string());
    let stream = Arc::new(Stream {
        pipeline: pipeline.clone(), tee, encoder_unit: encoder.unit, encoder_name: encoder.factory, encoder_hardware: encoder.hardware, encoder_gpu: encoder.d3d11 && gpu_capture(&request.source, request.fps).is_some(),
        min_bps: request.min_kbps * 1000, max_bps: request.max_kbps * 1000, start_bps: request.start_kbps * 1000,
        applied_bps: std::sync::atomic::AtomicU32::new(request.start_kbps * 1000),
        congestion_control: request.congestion_control, relay_only: request.relay_only, local_addresses: request.local_addresses.clone(),
        input: input::Input::start(), peers: Mutex::new(Default::default()), first: first.clone(), audio: Mutex::new(None), audio_state: Arc::new(Mutex::new((String::new(), 0, None))),
        screens, encoded, spare: Mutex::new(spare), flow: flow.clone(),
    });

    let main_loop = glib::MainLoop::new(None, false);
    let bus = pipeline.bus().context("bus")?;
    let loop_for_bus = main_loop.clone();
    let encoder_factory = encoder.factory;
    let audio_state = stream.audio_state.clone();
    let _watch = bus.add_watch(move |_, message| {
        match message.view() {
            // The sound failing (no device, no access) leaves the picture going: its elements stop, the viewers keep video.
            gst::MessageView::Error(err) if err.src().is_some_and(|src| src.path_string().contains(":audio/")) => {
                let text = format!("{} ({:?})", err.error(), err.debug());
                if let Ok(mut state) = audio_state.lock() { state.2 = Some(text.clone()) }
                emit(json!({ "type": "audio-error", "message": text }));
                if let Some(bin) = err.src().and_then(|src| { let mut at = src.clone(); while let Some(parent) = at.parent() { if parent.name() == "audio" { return parent.downcast::<gst::Element>().ok() } at = parent } None }) {
                    glib::idle_add_once(move || { let _ = bin.set_state(gst::State::Null); });
                }
            }
            gst::MessageView::Error(err) => {
                // An encoder failing mid-stream is tested again (and maybe skipped) next time.
                if err.src().is_some_and(|src| src.name() == "enc") { encoders::forget(encoder_factory) }
                emit(json!({ "type": "error", "message": format!("{} ({:?})", err.error(), err.debug()) })); loop_for_bus.quit()
            }
            gst::MessageView::Eos(_) => loop_for_bus.quit(),
            _ => {}
        }
        glib::ControlFlow::Continue
    })?;
    // The capture starts before the first viewer's offer is applied. Applied first (the pipeline in READY), the answer
    // came 5 ms sooner but the capture waited 30–65 ms for webrtcbin (its lock, held while gathering), and the keyframe
    // with it.
    pipeline.set_state(gst::State::Playing).context("starting the capture and encoder")?;
    emit(json!({ "type": "startup", "stage": "capturePlaying", "ms": start.elapsed().as_millis() as u64 }));
    // The stream holds its own reference to the shared device now.
    if let Some(warm) = warm { std::thread::spawn(move || { let _ = warm.set_state(gst::State::Null); }); }
    #[cfg(windows)]
    shud::start();
    let clipboard = request.clipboard.then(|| clip::Clip::start(stream.input.clone()));
    stream.add_peer(first, &request.offer.sdp, &request.ice_servers, request.trickle, request.ice_tcp, request.prefer_relay)?;

    // Stats every 2 s; stdin closing ends the stream.
    {
        let stream = stream.clone();
        glib::timeout_add_seconds(2, move || { emit(stream.stats()); glib::ControlFlow::Continue });
    }
    // The pointer for every viewer (the picture has none): { "type": "pointer", "x", "y", "visible" } when it moves,
    // { "type": "cursor", "shape", "id"?, "w", "h", "hx", "hy", "rgba"? } when its shape changes, the picture only the
    // first time it is seen (the runtime keeps it for viewers that join later). Read 60 times a second while anyone
    // watches (Windows, macOS).
    #[cfg(any(windows, target_os = "macos"))]
    if let Some(area) = pointer_area {
        let stream = stream.clone();
        std::thread::spawn(move || {
            let mut reader = pointer::Reader::new();
            let (mut last, mut shape) = (None::<pointer::Position>, None::<(&'static str, Option<String>)>);
            let mut sent = std::collections::HashSet::new();
            loop {
                std::thread::sleep(std::time::Duration::from_millis(16));
                if stream.peers.lock().map(|peers| peers.is_empty()).unwrap_or(true) { (last, shape) = (None, None); continue }
                #[cfg(windows)]
                winput::follow_input_desktop();
                let Some((position, name, image)) = reader.read(area) else { continue };
                if last.is_none_or(|before| position.differs(&before)) { emit(position.message()); last = Some(position) }
                let key = (name, image.as_ref().map(|image| image.id.clone()));
                if shape.as_ref() != Some(&key) {
                    let fresh = image.as_ref().is_some_and(|image| sent.insert(image.id.clone()));
                    emit(pointer::shape_message(name, image.as_ref(), fresh));
                    shape = Some(key);
                }
            }
        });
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    let _ = pointer_area;
    {
        let main_loop = main_loop.clone();
        let stream = stream.clone();
        let clipboard = clipboard.clone();
        std::thread::spawn(move || {
            let mut line = String::new();
            while std::io::stdin().lock().read_line(&mut line).map(|n| n > 0).unwrap_or(false) {
                if let Ok(message) = serde_json::from_str::<serde_json::Value>(&line) {
                    let peer = stream.peer_id(&message);
                    match message["type"].as_str() {
                        Some("keyframe") => stream.request_keyframe(),
                        Some("input") => if let Some(data) = message["data"].as_str() { stream.input.receive(&peer, data) },
                        // Only from the viewer in control; decoding a picture does not hold up the input.
                        Some("clipboard") => if let Some(clipboard) = clipboard.clone().filter(|_| stream.input.controller().as_deref() == Some(peer.as_str())) {
                            let (kind, data) = (message["kind"].as_str().unwrap_or("").to_string(), message["data"].as_str().unwrap_or("").to_string());
                            std::thread::spawn(move || clipboard.set(&kind, &data));
                        },
                        Some("control") => {
                            stream.input.set_allowed(&peer, message["allow"] == true);
                            // The banner on the secure desktop names who controls (the runtime's label for them).
                            #[cfg(windows)]
                            shud::set_person(stream.input.controller().map(|_| message["who"].as_str().unwrap_or("").chars().take(40).collect()));
                        }
                        Some("candidate") => {
                            let stream = stream.clone();
                            let (mline, candidate) = (message["sdpMLineIndex"].as_u64().unwrap_or(0) as u32, message["candidate"].as_str().unwrap_or("").to_string());
                            glib::MainContext::default().invoke(move || stream.add_candidate(&peer, mline, &candidate));
                        }
                        Some("peer") => {
                            let stream = stream.clone();
                            let offer = message["offer"]["sdp"].as_str().unwrap_or("").to_string();
                            let servers: Vec<IceServer> = serde_json::from_value(message["iceServers"].clone()).unwrap_or_default();
                            let (trickle, ice_tcp, prefer_relay) = (message["trickle"] == true, message["iceTcp"] != false && message["preferRelay"] != true, message["preferRelay"] == true);
                            glib::MainContext::default().invoke(move || {
                                if let Err(error) = stream.add_peer(peer.clone(), &offer, &servers, trickle, ice_tcp, prefer_relay) { emit(json!({ "type": "error", "peer": peer, "message": format!("{error:#}") })) }
                            });
                        }
                        Some("peer-close") => { let stream = stream.clone(); glib::MainContext::default().invoke(move || stream.remove_peer(&peer)); }
                        _ => {}
                    }
                }
                line.clear()
            }
            stream.input.set_allowed(&stream.first, false);
            #[cfg(windows)]
            shud::set_person(None);
            main_loop.quit();
        });
    }
    main_loop.run();
    pipeline.set_state(gst::State::Null)?;
    Ok(())
}

/// Elements dsh-screen needs (`--probe`): the stream cannot start without the required ones.
/// Capture sources are per platform; encoders need at least one; GCC is optional.
fn probe() -> Result<bool> {
    gst::init()?;
    let capture = if cfg!(target_os = "macos") { "avfvideosrc" } else if cfg!(target_os = "windows") { "d3d11screencapturesrc" } else { "ximagesrc" };
    let required = ["queue", "capsfilter", "fdsrc", "videotestsrc", "rawvideoparse", "videoconvert", "videoscale", "h264parse", "rtph264pay",
        "webrtcbin", "rtpbin", "rtpfunnel", "dtlssrtpenc", "dtlssrtpdec", "srtpenc", "srtpdec", "nicesrc", "nicesink", capture];
    // The computer's sound (Windows) and, for linxiq's remote window on this GStreamer, playing one.
    let optional = ["rtpgccbwe", "sctpenc", "sctpdec", "appsrc", "jpegdec", "videocrop", "wasapi2src", "audioconvert", "audioresample", "opusenc", "rtpopuspay", "rtpopusdepay", "opusdec", "volume", "autoaudiosink"];
    let locate = |name: &str| gst::ElementFactory::find(name).map(|factory| {
        factory.plugin().and_then(|plugin| plugin.filename()).map(|path| path.display().to_string()).unwrap_or_default()
    });
    let mut elements = serde_json::Map::new();
    for name in required.iter().chain(optional.iter()) { elements.insert(name.to_string(), json!(locate(name))); }
    let missing: Vec<&str> = required.iter().copied().filter(|name| locate(name).is_none()).collect();
    // Every encoder present here, each test-encoded: the first that works is the one streams use.
    let tested: Vec<serde_json::Value> = encoders::candidates(None, 30, 3000).into_iter().map(|mut e| {
        let result = encoders::self_test(&mut e, 30);
        json!({ "encoder": e.factory, "family": e.label, "hardware": e.hardware, "ok": result.is_ok(), "ms": result.as_ref().map(|d| d.as_millis() as u64).ok(), "d3d11": e.d3d11, "error": result.err().map(|err| format!("{err:#}")), "launch": e.launch, "plugin": locate(e.factory) })
    }).collect();
    let encoder = tested.iter().find(|t| t["ok"] == true).and_then(|t| t["encoder"].as_str()).map(str::to_string);
    let ok = missing.is_empty() && encoder.is_some();
    emit(json!({ "type": "probe", "ok": ok, "gstreamer": gst::version_string().to_string(), "missing": missing, "encoder": encoder,
        "hardwareEncoder": tested.iter().find(|t| t["ok"] == true).map(|t| t["hardware"] == true).unwrap_or(false), "encoders": tested,
        "congestionControl": locate("rtpgccbwe").is_some(), "audio": audio_source_available(), "input": locate("sctpenc").is_some(), "frames": locate("appsrc").is_some() && locate("jpegdec").is_some() && locate("videocrop").is_some(), "elements": elements }));
    Ok(ok)
}

/// `--clipboard`: only the clipboard shared with the viewer in control, run as the person signed in here when the
/// stream itself runs where their clipboard is out of reach (SYSTEM). stdin: { "type": "control", "peer", "allow" }
/// and { "type": "clipboard", "peer", "kind", "data" }; stdout: clipboard, clipboard-files and clipboard-error (clip.rs).
fn clipboard_only() {
    let input = input::Input::start();
    let clipboard = clip::Clip::start(input.clone());
    let mut line = String::new();
    while std::io::stdin().lock().read_line(&mut line).map(|n| n > 0).unwrap_or(false) {
        if let Ok(message) = serde_json::from_str::<serde_json::Value>(&line) {
            let peer = message["peer"].as_str().unwrap_or("0").to_string();
            match message["type"].as_str() {
                Some("control") => input.set_allowed(&peer, message["allow"] == true),
                Some("clipboard") if input.controller().as_deref() == Some(peer.as_str()) => {
                    let (clipboard, kind, data) = (clipboard.clone(), message["kind"].as_str().unwrap_or("").to_string(), message["data"].as_str().unwrap_or("").to_string());
                    std::thread::spawn(move || clipboard.set(&kind, &data));
                }
                _ => {}
            }
        }
        line.clear();
    }
}

fn main() {
    if std::env::args().any(|arg| arg == "--probe") {
        match probe() {
            Ok(ok) => std::process::exit(if ok { 0 } else { 2 }),
            Err(error) => { emit(json!({ "type": "error", "message": format!("{error:#}") })); std::process::exit(1) }
        }
    }
    if std::env::args().any(|arg| arg == "--version") { println!("dsh-screen {}", env!("CARGO_PKG_VERSION")); return }
    if std::env::args().any(|arg| arg == "--clipboard") { clipboard_only(); return }
    if std::env::args().any(|arg| arg == "--assist-web") {
        if let Err(error) = assist_web::run() {
            emit(json!({ "type": "error", "message": format!("{error:#}") }));
            std::process::exit(1);
        }
        return
    }
    #[cfg(windows)]
    if std::env::args().any(|arg| arg == "--desktop") { desktop::run(); return }
    if std::env::args().any(|arg| arg == "--bench") {
        if let Err(error) = bench::run(std::env::args().collect()) { emit(json!({ "type": "error", "message": format!("{error:#}") })); std::process::exit(1) }
        return
    }
    if let Err(error) = run() {
        emit(json!({ "type": "error", "message": format!("{error:#}") }));
        std::process::exit(1);
    }
}
