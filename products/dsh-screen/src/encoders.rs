//! H.264 encoders, hardware first.
//!
//! Candidates per platform, in order of preference:
//!   Windows  NVIDIA NVENC (nvd3d11h264enc / nvcudah264enc / nvh264enc), Intel Quick Sync
//!            (qsvh264enc), AMD AMF (amfh264enc), then x264, OpenH264
//!   Linux    NVENC (nvcudah264enc / nvh264enc), VA-API (vah264lpenc / vah264enc), Quick Sync,
//!            then x264, OpenH264
//!   macOS    VideoToolbox (vtenc_h264_hw), then x264, OpenH264
//!
//! GStreamer registers a hardware encoder only where its driver and device exist, but a present
//! encoder can still fail (no free NVENC session, a driver too old for the SDK): each candidate
//! encodes a few test frames first (self_test) and the next one is used when that fails.
//!
//! Property names and values differ between encoders and GStreamer versions, so each candidate
//! lists what it wants with alternatives; only properties the element has, with a value it
//! accepts, are set. Low latency means: no B-frames or lookahead, constant bitrate, a VBV of
//! about two frames, rare periodic keyframes (the viewer asks for one after loss).
use anyhow::{anyhow, bail, Result};
use gst::prelude::*;
use std::str::FromStr;
use std::time::{Duration, Instant};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum BitrateUnit { Kbps, Bps }

#[derive(Clone, Debug)]
pub struct Encoder {
    /// Family: nvenc, qsv, amf, va, vtenc, x264, openh264.
    pub label: &'static str,
    /// GStreamer element.
    pub factory: &'static str,
    pub hardware: bool,
    /// Raw format the encoder is fed.
    pub format: &'static str,
    /// "<element> name=enc <properties> ! <profile caps>" (profile settled by self_test).
    pub launch: String,
    pub unit: BitrateUnit,
    /// Windows: the encoder takes D3D11 textures, so capture, scaling and conversion stay on the
    /// GPU (set by self_test when that path works here).
    pub d3d11: bool,
    element: String,
    property_choices: Vec<Option<usize>>,
    /// Profiles still to try, most compatible first (None = no profile constraint).
    profiles: Vec<Option<&'static str>>,
}

impl Encoder {
    fn with_profile(&mut self, profile: Option<&'static str>) {
        self.launch = match profile { Some(p) => format!("{} ! video/x-h264,profile={p}", self.element), None => self.element.clone() };
    }
}

struct Spec { label: &'static str, factory: &'static str, hardware: bool, format: &'static str, unit: BitrateUnit, props: Vec<(&'static str, Vec<String>)>, first_profile: Option<&'static str> }

fn v(values: &[&str]) -> Vec<String> { values.iter().map(|s| s.to_string()).collect() }

fn specs(fps: u32, kbps: u32) -> Vec<Spec> {
    let gop = (fps * 10).to_string();
    let vbv_ms = (2000 / fps.max(1)).clamp(30, 100);
    let vbv_kbits = (kbps * vbv_ms / 1000).max(1).to_string();
    let k = kbps.to_string();
    let nvenc = |factory| Spec { label: "nvenc", factory, hardware: true, format: "NV12", unit: BitrateUnit::Kbps, first_profile: None, props: vec![
        // New NVENC elements (1.22+) and the legacy nvh264enc use different names and values.
        ("preset", v(&["p1", "low-latency-hp", "hp"])),
        ("tune", v(&["ultra-low-latency", "low-latency"])),
        ("rate-control", v(&["cbr"])), ("rc-mode", v(&["cbr-ld-hq", "cbr"])),
        ("bitrate", vec![k.clone()]), ("max-bitrate", vec![k.clone()]), ("vbv-buffer-size", vec![vbv_kbits.clone()]),
        ("gop-size", vec![gop.clone()]), ("b-frames", v(&["0"])), ("bframes", v(&["0"])),
        ("zero-reorder-delay", v(&["true"])), ("zerolatency", v(&["true"])), ("rc-lookahead", v(&["0"])),
        ("repeat-sequence-header", v(&["true"])),
    ] };
    let qsv = Spec { label: "qsv", factory: "qsvh264enc", hardware: true, format: "NV12", unit: BitrateUnit::Kbps, first_profile: None, props: vec![
        ("target-usage", v(&["7"])), ("rate-control", v(&["cbr"])), ("bitrate", vec![k.clone()]), ("max-bitrate", vec![k.clone()]),
        ("gop-size", vec![gop.clone()]), ("b-frames", v(&["0"])), ("ref-frames", v(&["1"])), ("low-latency", v(&["true"])),
    ] };
    let amf = Spec { label: "amf", factory: "amfh264enc", hardware: true, format: "NV12", unit: BitrateUnit::Kbps, first_profile: None, props: vec![
        ("usage", v(&["ultra-low-latency", "low-latency"])), ("preset", v(&["speed"])), ("rate-control", v(&["cbr"])),
        ("bitrate", vec![k.clone()]), ("max-bitrate", vec![k.clone()]), ("gop-size", vec![gop.clone()]), ("b-frames", v(&["0"])),
    ] };
    let va = |factory| Spec { label: "va", factory, hardware: true, format: "NV12", unit: BitrateUnit::Kbps, first_profile: None, props: vec![
        ("target-usage", v(&["7"])), ("rate-control", v(&["cbr"])), ("bitrate", vec![k.clone()]), ("cpb-size", vec![vbv_kbits.clone()]),
        ("key-int-max", vec![gop.clone()]), ("b-frames", v(&["0"])), ("ref-frames", v(&["1"])),
    ] };
    // VideoToolbox bounds the average only (data-rate-limits does not reach it through vtenc): a keyframe of a Retina
    // desktop is some 20 times a picture that follows (1 MB against 50 KB at 3024 wide), sent as one burst that
    // congestion control takes for a full link. So no keyframe on a timer: one when a viewer comes or asks for it (its
    // depayloader's PLI, the runtime's request), and asks close together make one.
    let vtenc = Spec { label: "vtenc", factory: "vtenc_h264_hw", hardware: true, format: "NV12", unit: BitrateUnit::Kbps, first_profile: Some("baseline"), props: vec![
        ("realtime", v(&["true"])), ("allow-frame-reordering", v(&["false"])), ("rate-control", v(&["cbr"])),
        ("bitrate", vec![k.clone()]), ("max-keyframe-interval", vec![(fps.max(1) * 3600).to_string()]),
        ("min-force-key-unit-interval", v(&["300000000"])),
    ] };
    let x264 = Spec { label: "x264", factory: "x264enc", hardware: false, format: "I420", unit: BitrateUnit::Kbps, first_profile: None, props: vec![
        ("tune", v(&["zerolatency"])), ("speed-preset", v(&["ultrafast"])), ("key-int-max", vec![gop.clone()]), ("bitrate", vec![k.clone()]),
        ("vbv-buf-capacity", vec![vbv_ms.to_string()]), ("threads", v(&["4"])), ("sliced-threads", v(&["true"])),
    ] };
    let openh264 = Spec { label: "openh264", factory: "openh264enc", hardware: false, format: "I420", unit: BitrateUnit::Bps, first_profile: None, props: vec![
        ("complexity", v(&["low"])), ("rate-control", v(&["bitrate"])), ("usage-type", v(&["screen"])),
        ("bitrate", vec![(kbps * 1000).to_string()]), ("gop-size", vec![gop.clone()]),
    ] };
    let mut list = Vec::new();
    if cfg!(target_os = "windows") { list.extend([nvenc("nvd3d11h264enc"), nvenc("nvcudah264enc"), nvenc("nvh264enc"), qsv, amf]) }
    else if cfg!(target_os = "macos") { list.push(vtenc) }
    else { list.extend([nvenc("nvcudah264enc"), nvenc("nvh264enc"), va("vah264lpenc"), va("vah264enc"), qsv]) }
    list.extend([x264, openh264]);
    list
}

/// Cache indices into the built-in property alternatives. Values passed to GStreamer
/// always come from the current spec, including the current frame rate and bitrate.
fn property_choices(spec: &Spec, cached: Option<&serde_json::Value>) -> Option<Vec<Option<usize>>> {
    if let Some(indices) = cached.and_then(|v| serde_json::from_value::<Vec<Option<usize>>>(v.clone()).ok()) {
        if indices.len() == spec.props.len() && indices.iter().zip(&spec.props).all(|(i, (_, values))| i.is_none_or(|i| i < values.len())) {
            return Some(indices)
        }
    }
    let element = gst::ElementFactory::make(spec.factory).build().ok()?;
    Some(spec.props.iter().map(|(name, values)| {
        let property = element.find_property(name)?;
        if !property.flags().contains(gst::glib::ParamFlags::WRITABLE) { return None }
        values.iter().position(|v| gst::glib::Value::deserialize(v, property.value_type()).is_ok())
    }).collect())
}

/// H.264 profiles to try, most compatible first: browsers decode all of them, but constrained
/// baseline is what an offer asks for first. Encoders whose template lists profiles keep only
/// those; others (VideoToolbox) are found out by self_test.
fn profiles(factory: &str) -> Vec<Option<&'static str>> {
    let caps = gst::ElementFactory::find(factory).and_then(|f| f.static_pad_templates().into_iter().find(|t| t.direction() == gst::PadDirection::Src)).map(|t| t.caps());
    let mut list: Vec<Option<&'static str>> = ["constrained-baseline", "baseline", "main", "high"].into_iter()
        .filter(|p| caps.as_ref().is_none_or(|caps| gst::Caps::from_str(&format!("video/x-h264,profile={p}")).is_ok_and(|want| caps.can_intersect(&want))))
        .map(Some).collect();
    list.push(None);
    list
}

/// Candidates available here, in order. `preferred`: a label ("nvenc", "x264"…) or element name
/// keeps only that one; "software" keeps x264 and OpenH264; "auto" or none keeps all.
fn available(preferred: Option<&str>, fps: u32, kbps: u32) -> impl Iterator<Item = Spec> + '_ {
    let preferred = preferred.filter(|p| !p.is_empty() && *p != "auto");
    specs(fps, kbps).into_iter()
        .filter(move |s| match preferred { None => true, Some("software") => !s.hardware, Some("hardware") => s.hardware, Some(p) => p == s.label || p == s.factory })
        .filter(|s| gst::ElementFactory::find(s.factory).is_some())
}

fn candidate(spec: Spec, choices: Option<&serde_json::Value>) -> Option<Encoder> {
    let property_choices = property_choices(&spec, choices)?;
    let props = spec.props.iter().zip(&property_choices).filter_map(|((name, values), choice)|
        choice.map(|index| format!("{name}={}", values[index]))).collect::<Vec<_>>().join(" ");
    let element = format!("{} name=enc {props}", spec.factory);
    let mut profiles = profiles(spec.factory);
    if let Some(first) = spec.first_profile { profiles.retain(|p| *p != Some(first)); profiles.insert(0, Some(first)) }
    let mut encoder = Encoder { label: spec.label, factory: spec.factory, hardware: spec.hardware, format: spec.format,
        unit: spec.unit, d3d11: false, launch: String::new(), element, profiles, property_choices };
    encoder.with_profile(encoder.profiles[0]);
    Some(encoder)
}

pub fn candidates(preferred: Option<&str>, fps: u32, kbps: u32) -> impl Iterator<Item = Encoder> + '_ {
    available(preferred, fps, kbps).filter_map(|spec| candidate(spec, None))
}

/// Encode a few small frames with this encoder, trying its profiles in order; on success the
/// encoder keeps the profile that worked. Err with the reason when none works here.
pub fn self_test(encoder: &mut Encoder, fps: u32) -> Result<Duration> {
    let started = Instant::now();
    let mut last = anyhow!("no profile to try");
    for profile in encoder.profiles.clone() {
        encoder.with_profile(profile);
        match encode_frames(encoder, fps, false) {
            Ok(()) => {
                encoder.profiles = vec![profile];
                encoder.d3d11 = takes_d3d11(encoder.factory) && encode_frames(encoder, fps, true).is_ok();
                return Ok(started.elapsed())
            }
            Err(error) => last = error,
        }
    }
    Err(anyhow!("{}: {last}", encoder.factory))
}

/// Windows hardware encoders whose input template accepts D3D11 textures.
fn takes_d3d11(factory: &str) -> bool {
    cfg!(target_os = "windows") && gst::ElementFactory::find(factory).is_some_and(|f| f.static_pad_templates().into_iter()
        .any(|t| t.direction() == gst::PadDirection::Sink && t.caps().to_string().contains("memory:D3D11Memory")))
}

/// `d3d11`: feed the frames as D3D11 textures (uploaded, converted on the GPU), as the Windows
/// desktop capture does when the encoder takes them.
fn encode_frames(encoder: &Encoder, fps: u32, d3d11: bool) -> Result<()> {
    let feed = if d3d11 { "videoconvert ! d3d11upload ! d3d11convert ! video/x-raw(memory:D3D11Memory),format=NV12".to_string() } else { format!("videoconvert ! video/x-raw,format={}", encoder.format) };
    let launch = format!("videotestsrc num-buffers=8 pattern=ball ! video/x-raw,width=640,height=360,framerate={fps}/1 ! {feed} ! {} ! h264parse ! fakesink name=sink", encoder.launch);
    let pipeline = gst::parse::launch(&launch)?.downcast::<gst::Pipeline>().map_err(|_| anyhow!("not a pipeline"))?;
    let frames = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
    if let Some(pad) = pipeline.by_name("sink").and_then(|sink| sink.static_pad("sink")) {
        let frames = frames.clone();
        pad.add_probe(gst::PadProbeType::BUFFER, move |_, _| { frames.fetch_add(1, std::sync::atomic::Ordering::Relaxed); gst::PadProbeReturn::Ok });
    }
    let bus = pipeline.bus().ok_or_else(|| anyhow!("no bus"))?;
    let result = if pipeline.set_state(gst::State::Playing).is_err() { Err(anyhow!("did not start")) } else {
        match bus.timed_pop_filtered(gst::ClockTime::from_seconds(6), &[gst::MessageType::Eos, gst::MessageType::Error]) {
            Some(message) => match message.view() {
                gst::MessageView::Error(err) => Err(anyhow!("{}", err.error())),
                _ if frames.load(std::sync::atomic::Ordering::Relaxed) == 0 => Err(anyhow!("produced no frames")),
                _ => Ok(()),
            },
            None => Err(anyhow!("timed out")),
        }
    };
    let _ = pipeline.set_state(gst::State::Null);
    result
}

// Encoders that passed their self-test recently, with the profile that worked, so a stream does
// not pay for a test encode (VideoToolbox and NVENC sessions take ~0.1–0.2 s to set up) every
// time. An encoder that fails while streaming is forgotten and tested again next time.
const CACHE_DAYS: u64 = 7;
/// Bumped whenever an entry gains a field a reader depends on (3: property choices), so entries written by an
/// older build of the same version are not trusted.
const CACHE_SCHEMA: u32 = 3;
fn cache_file() -> std::path::PathBuf { std::env::temp_dir().join(format!("dsh-screen-{}-encoders-v{CACHE_SCHEMA}.json", env!("CARGO_PKG_VERSION"))) }
fn read_cache() -> serde_json::Map<String, serde_json::Value> {
    std::fs::read_to_string(cache_file()).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
}
fn write_cache(cache: &serde_json::Map<String, serde_json::Value>) {
    let file = cache_file();
    let tmp = file.with_extension(format!("{}.tmp", std::process::id()));
    if std::fs::write(&tmp, serde_json::Value::Object(cache.clone()).to_string()).is_ok() && std::fs::rename(&tmp, file).is_err() {
        let _ = std::fs::remove_file(tmp);
    }
}
fn now_secs() -> u64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) }

/// Forget a cached encoder (it failed while streaming).
pub fn forget(factory: &str) {
    let mut cache = read_cache();
    let before = cache.len();
    cache.retain(|key, _| !key.starts_with(&format!("{factory}|")));
    if cache.len() != before { write_cache(&cache) }
}

/// The first candidate that works here (cached or test-encoded), with the reasons earlier ones failed.
pub fn choose(preferred: Option<&str>, fps: u32, kbps: u32) -> Result<(Encoder, Vec<String>, bool)> {
    let mut failures = Vec::new();
    let mut cache = read_cache();
    for spec in available(preferred, fps, kbps) {
        let key = format!("{}|{}", spec.factory, gst::version_string());
        let cached = cache.get(&key).filter(|entry| entry["at"].as_u64().is_some_and(|at| now_secs().saturating_sub(at) < CACHE_DAYS * 86_400));
        let Some(mut encoder) = candidate(spec, cached.and_then(|v| v.get("choices"))) else { continue };
        if let Some(entry) = cached {
            let profile = entry["profile"].as_str();
            if let Some(found) = encoder.profiles.iter().copied().find(|p| *p == profile) {
                encoder.with_profile(found); encoder.profiles = vec![found];
                encoder.d3d11 = entry["d3d11"] == true;
                return Ok((encoder, failures, true))
            }
        }
        match self_test(&mut encoder, fps) {
            Ok(_) => {
                cache.insert(key, serde_json::json!({ "profile": encoder.profiles[0], "d3d11": encoder.d3d11, "choices": encoder.property_choices, "at": now_secs() }));
                write_cache(&cache);
                return Ok((encoder, failures, false))
            }
            Err(error) => { cache.remove(&key); failures.push(format!("{error:#}")) }
        }
    }
    bail!("no H.264 encoder works here{}{}", preferred.map(|p| format!(" ({p})")).unwrap_or_default(),
        if failures.is_empty() { String::new() } else { format!(": {}", failures.join("; ")) })
}

/// Set the target bitrate in the encoder's unit and property type.
pub fn set_bitrate(encoder: &gst::Element, unit: BitrateUnit, bps: u32) {
    let value = match unit { BitrateUnit::Kbps => (bps / 1000).max(1), BitrateUnit::Bps => bps.max(1000) };
    let Some(spec) = encoder.find_property("bitrate") else { return };
    let ty = spec.value_type();
    if ty == u32::static_type() { encoder.set_property("bitrate", value) }
    else if ty == i32::static_type() { encoder.set_property("bitrate", value as i32) }
    else if ty == u64::static_type() { encoder.set_property("bitrate", value as u64) }
    else if ty == i64::static_type() { encoder.set_property("bitrate", value as i64) }
    // NVENC's max-bitrate and VBV follow, so constant bitrate stays constant.
    if let Some(spec) = encoder.find_property("max-bitrate") { if spec.value_type() == u32::static_type() && encoder.property::<u32>("max-bitrate") > 0 { encoder.set_property("max-bitrate", value) } }
}

/// The capture-to-encoder chain ending in "... ! h264parse". On Windows with an encoder that takes
/// D3D11 textures, the desktop never leaves the GPU: captured, scaled and converted to NV12 by
/// d3d11convert. Otherwise frames are scaled and converted on the CPU.
pub fn chain(source: &str, gpu_source: Option<&str>, encoder: &Encoder, max_width: u32) -> String {
    let room = encoder_room(encoder.factory);
    match gpu_source.filter(|_| encoder.d3d11) {
        Some(capture) => format!("{capture} ! queue name=capq max-size-buffers=1 leaky=downstream ! d3d11convert ! video/x-raw(memory:D3D11Memory),format=NV12,width=(int)[16,{max_width}],pixel-aspect-ratio=1/1 \
            ! queue name=encq max-size-buffers={room} leaky=downstream ! {} ! h264parse", encoder.launch),
        None => format!("{source} ! queue name=capq max-size-buffers=1 leaky=downstream ! videoscale ! video/x-raw,width=(int)[16,{max_width}],pixel-aspect-ratio=1/1 \
            ! videoconvert ! video/x-raw,format={} ! queue name=encq max-size-buffers={room} leaky=downstream ! {} ! h264parse", encoder.format, encoder.launch),
    }
}

/// Pictures that may wait for the encoder before the oldest is dropped (DSH_SCREEN_ENCODER_QUEUE overrides). One keeps
/// the delay lowest where the encoder takes each at once; VideoToolbox, some 40 ms from picture to bitstream, at times
/// holds one longer than a frame, and with room for one the next picture was dropped: a stutter.
fn encoder_room(factory: &str) -> u32 {
    std::env::var("DSH_SCREEN_ENCODER_QUEUE").ok().and_then(|v| v.parse::<u32>().ok()).filter(|n| (1..=8).contains(n))
        .unwrap_or(if factory.starts_with("vtenc") { 3 } else { 1 })
}
