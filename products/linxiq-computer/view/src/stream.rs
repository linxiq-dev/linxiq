//! Receiving the remote desktop: GStreamer webrtcbin makes the offer (H.264, TWCC, NACK/PLI),
//! the answer comes from the remote computer's dsh-screen through the linxiq runtime, and the
//! video is decoded in hardware where available and handed to the window as NV12.
use crate::video::Frame;
use anyhow::{anyhow, Context, Result};
use gst::prelude::*;
use serde_json::{json, Value};
use std::str::FromStr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const TWCC_URI: &str = "http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01";

/// Write one protocol line to stdout (read by the runtime).
pub fn emit(value: Value) {
    use std::io::Write;
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

#[derive(Default)]
pub struct Counters {
    pub frames: AtomicU64,
    pub plane_ns: AtomicU64,
    pub bytes: AtomicU64,
    /// The remote computer's sound received (RTP bytes).
    pub audio_bytes: AtomicU64,
}

pub struct Receiver {
    pub pipeline: gst::Pipeline,
    webrtc: gst::Element,
    /// The remote computer's sound, once it arrives (its volume element: mute).
    audio: Arc<Mutex<Option<gst::Element>>>,
    /// Muted here: also for the sound that arrives later.
    muted: Arc<std::sync::atomic::AtomicBool>,
    pub counters: Arc<Counters>,
    pub decoder: Arc<Mutex<String>>,
    pub first_frame: Arc<Mutex<Option<Duration>>>,
    /// The jitter buffers (one per stream) and how long they hold packets now (adapt_latency).
    buffers: Arc<Mutex<Vec<gst::glib::WeakRef<gst::Element>>>>,
    latency: Arc<std::sync::atomic::AtomicU32>,
    /// LINXIQ_VIEW_JITTER_MS given: held there, not adapted.
    fixed_latency: bool,
}

/// The jitter buffer's hold (ms) for what the network does now: a few times its jitter, 8 to 30 ms. On a link that lost
/// packets lately, long enough for a lost one to come back by NACK: the round trip and a little (60 ms when it is not
/// known yet), up to 100 ms. Held at 30, a retransmission from across the internet came after its deadline every time
/// (counted late, never recovered). The change is made only when it is at least 3 ms off.
pub fn latency_for(jitter_ms: f64, rtt_ms: Option<f64>, lost_lately: bool) -> u32 {
    let wanted = 2.5 * jitter_ms.max(0.0) + 4.0;
    if !lost_lately { return wanted.round().clamp(8.0, 30.0) as u32 }
    let repair = rtt_ms.filter(|rtt| *rtt > 0.0).map_or(60.0, |rtt| 1.2 * rtt + 10.0);
    wanted.max(repair).round().clamp(8.0, 100.0) as u32
}

/// GST_RTP_BUFFER_FLAG_RETRANSMISSION (GST_BUFFER_FLAG_LAST): a packet rtprtxreceive took from a retransmission.
const RTP_RETRANSMISSION: u32 = 1 << 20;

/// The SSRCs of the remote description's video m-lines (its a=ssrc lines).
fn remote_video_ssrcs(webrtc: &gst::Element) -> Vec<u32> {
    let Some(remote) = webrtc.property::<Option<gst_webrtc::WebRTCSessionDescription>>("remote-description") else { return Vec::new() };
    video_ssrcs(remote.sdp())
}

fn video_ssrcs(sdp: &gst_sdp::SDPMessageRef) -> Vec<u32> {
    sdp.medias().filter(|media| media.media() == Some("video"))
        .flat_map(|media| media.attributes().filter(|a| a.key() == "ssrc").filter_map(|a| a.value()?.split_whitespace().next()?.parse().ok()).collect::<Vec<u32>>())
        .collect()
}

#[cfg(test)]
#[test]
fn the_video_ssrcs_are_those_of_its_m_line() {
    gst::init().unwrap();
    let sdp = gst_sdp::SDPMessage::parse_buffer(b"v=0\r\no=- 1 0 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102 96\r\na=ssrc-group:FID 11 12\r\na=ssrc:11 cname:a\r\na=ssrc:12 cname:a\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=ssrc:21 cname:a\r\n").unwrap();
    assert_eq!(video_ssrcs(&sdp), vec![11, 12], "the sound's SSRC is not the picture's");
}

#[cfg(test)]
#[test]
fn the_hold_follows_the_network() {
    assert_eq!(latency_for(0.0, Some(2.0), false), 8, "a quiet LAN: the least");
    assert_eq!(latency_for(4.0, Some(30.0), false), 14, "jitter, no losses: a few times it");
    assert_eq!(latency_for(30.0, None, false), 30, "no losses: at most 30");
    assert_eq!(latency_for(1.0, Some(18.0), true), 32, "losses: room for a retransmission");
    assert_eq!(latency_for(1.0, None, true), 60, "losses, the round trip not known yet");
    assert_eq!(latency_for(1.0, Some(200.0), true), 100, "losses: at most 100");
}

/// Candidates worth sending: UDP over IPv4 (the remote side gathers IPv4 only; a Mac lists dozens of
/// IPv6 and tunnel addresses that would only slow the checks), relayed ones always.
fn useful(candidate: &str) -> bool {
    let parts: Vec<&str> = candidate.split_whitespace().collect();
    let (Some(protocol), Some(address)) = (parts.get(2), parts.get(4)) else { return true };
    if candidate.contains(" typ relay") { return true }
    protocol.eq_ignore_ascii_case("udp") && !address.contains(':') && !address.starts_with("169.254.")
}

/// Hardware decoders first; the software ones are the fallback.
fn decoder() -> Result<gst::Element> {
    let order: &[&str] = if cfg!(target_os = "macos") { &["vtdec_hw", "vtdec", "avdec_h264", "openh264dec"] }
        else if cfg!(windows) { &["d3d11h264dec", "nvh264dec", "qsvh264dec", "d3d12h264dec", "avdec_h264", "openh264dec"] }
        else { &["vah264dec", "nvh264dec", "avdec_h264", "openh264dec"] };
    for name in order {
        if let Ok(element) = gst::ElementFactory::make(name).name("dec").build() { return Ok(element) }
    }
    Err(anyhow!("no H.264 decoder in this GStreamer"))
}

/// The plugins webrtcbin loads as it makes the offer, in that order.
pub fn preload() {
    for name in ["webrtc", "rtpmanager", "coreelements", "dtls", "srtp", "nice", "rtp"] { let _ = gst::Plugin::load_by_name(name); }
    // The DTLS certificate: the first dtlsdec of a process generates it and every later one shares it (making the
    // offer waits for it otherwise).
    let _ = gst::ElementFactory::make("dtlsdec").build();
}

/// The hardware decoder's first session in a process takes 70–100 ms to make (VideoToolbox starts its decoder service,
/// D3D11 its device), and the first keyframe waited for it. Made once ahead of the picture, on this 64×64 black frame
/// (constrained baseline, like the stream), the first real one decodes in about 10 ms. Runs on its own thread, while
/// the answer and the connectivity checks come.
const WARM_IDR: &[u8] = &[
    0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xc0, 0x1f, 0xdc, 0x42, 0x6c, 0x04, 0x40, 0x00, 0x00, 0x03,
    0x00, 0x40, 0x00, 0x00, 0x0c, 0xa3, 0xc6, 0x0c, 0xe0, 0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x0f,
    0xc8, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x3a, 0x26, 0x28, 0x00, 0x09, 0x02, 0xc9, 0xc9, 0xc9,
    0xd7, 0x5d, 0x75, 0xd7, 0x5d, 0x75, 0xd7, 0x5d, 0x75, 0xe0,
];

pub fn warm_decoder() {
    static WARMED: std::sync::Once = std::sync::Once::new();
    WARMED.call_once(|| { std::thread::spawn(|| {
        let warmed = (|| -> Result<()> {
            let pipeline = gst::Pipeline::new();
            let src = gst_app::AppSrc::builder().caps(&gst::Caps::builder("video/x-h264").field("stream-format", "byte-stream").field("alignment", "au").build())
                .format(gst::Format::Time).build();
            let parse = gst::ElementFactory::make("h264parse").build()?;
            let dec = decoder()?;
            let convert = gst::ElementFactory::make("videoconvert").build()?;
            let sink = gst_app::AppSink::builder().caps(&gst::Caps::builder("video/x-raw").field("format", "NV12").build()).sync(false).build();
            let src_element = src.clone().upcast::<gst::Element>();
            let sink_element = sink.upcast::<gst::Element>();
            pipeline.add_many([&src_element, &parse, &dec, &convert, &sink_element])?;
            gst::Element::link_many([&src_element, &parse, &dec, &convert, &sink_element])?;
            pipeline.set_state(gst::State::Playing)?;
            let mut buffer = gst::Buffer::from_slice(WARM_IDR);
            if let Some(buffer) = buffer.get_mut() { buffer.set_pts(gst::ClockTime::ZERO) }
            let _ = src.push_buffer(buffer);
            let _ = src.end_of_stream();
            if let Some(bus) = pipeline.bus() { bus.timed_pop_filtered(gst::ClockTime::from_seconds(2), &[gst::MessageType::Eos, gst::MessageType::Error]); }
            pipeline.set_state(gst::State::Null)?;
            Ok(())
        })();
        if let Err(error) = warmed { eprintln!("warming the decoder: {error:#}") }
    }); });
}

fn configure_ice(webrtc: &gst::Element, servers: &Value, ice_tcp: bool) {
    let percent = |s: &str| s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect::<String>();
    let mut stun = false;
    for server in servers.as_array().into_iter().flatten() {
        let urls: Vec<String> = match &server["urls"] { Value::String(u) => vec![u.clone()], Value::Array(a) => a.iter().filter_map(|u| u.as_str().map(String::from)).collect(), _ => vec![] };
        for url in urls {
            if let Some(rest) = url.strip_prefix("stun:") {
                if !stun { webrtc.set_property("stun-server", format!("stun://{}", rest.split('?').next().unwrap_or(rest))); stun = true }
            } else if let Some((scheme, rest)) = url.split_once(':').filter(|(s, _)| *s == "turn" || *s == "turns") {
                let user = server["username"].as_str().map(percent).unwrap_or_default();
                let pass = server["credential"].as_str().map(percent).unwrap_or_default();
                let _ = webrtc.emit_by_name::<bool>("add-turn-server", &[&format!("{scheme}://{user}:{pass}@{rest}")]);
            }
        }
    }
    let ice = webrtc.property::<gst::glib::Object>("ice-agent");
    pace_checks(&ice);
    // The link to the other computer is on the LAN, over UDP: no ICE-TCP candidates or pairs (dsh-screen leaves them
    // out too, saving a Windows adapter listing per candidate there).
    if !ice_tcp && ice.find_property("ice-tcp").is_some_and(writable) { ice.set_property("ice-tcp", false) }
}

fn writable(spec: gst::glib::ParamSpec) -> bool {
    use gst::glib::ParamFlags;
    spec.flags().contains(ParamFlags::WRITABLE) && !spec.flags().contains(ParamFlags::CONSTRUCT_ONLY)
}

/// libnice sends one connectivity check per Ta tick (20 ms by default) and nominates on later ticks: three ticks at
/// least from the answer to a nominated pair (the first check, the nomination, the check that carries it), each about
/// 2.5 ms late on macOS (5 ms ticked every 7.5 ms). 2 ms, below RFC 8445's 5 ms: both ends are ours, on a few pairs,
/// and retransmissions keep their own 500 ms. LINXIQ_VIEW_ICE_TA_MS overrides it, to measure. dsh-screen paces its
/// side the same way.
fn pace_checks(ice: &gst::glib::Object) {
    use gst::glib::ParamFlags;
    if !ice.find_property("agent").is_some_and(|spec| spec.flags().contains(ParamFlags::READABLE)) { return }
    let agent = ice.property::<gst::glib::Object>("agent");
    let ta = std::env::var("LINXIQ_VIEW_ICE_TA_MS").ok().and_then(|ms| ms.parse::<u32>().ok()).unwrap_or(2).clamp(1, 50);
    if agent.find_property("stun-pacing-timer").is_some_and(writable) { agent.set_property("stun-pacing-timer", ta) }
    retransmit_soon(&agent);
}

/// A check through a NAT that had not opened for it yet is lost; libnice tried it again 200 ms on, then 400, 800…, and
/// video ICE across networks came up about 2 s after the answer in some opens. First again after 50 ms, then doubling
/// (50, 100, 200, 400, 800, 1600: the same 3 s in all). LINXIQ_VIEW_STUN_RTO_MS overrides it, to measure.
fn retransmit_soon(agent: &gst::glib::Object) {
    let rto = std::env::var("LINXIQ_VIEW_STUN_RTO_MS").ok().and_then(|ms| ms.parse::<u32>().ok()).unwrap_or(50).clamp(10, 500);
    if agent.find_property("stun-initial-timeout").is_some_and(writable) { agent.set_property("stun-initial-timeout", rto) }
    if agent.find_property("stun-max-retransmissions").is_some_and(writable) { agent.set_property("stun-max-retransmissions", if rto < 200 { 9u32 } else { 7u32 }) }
}

/// Where the remote computer's answer and candidates go: a receiver's webrtcbin.
#[derive(Clone)]
pub struct Signaling(gst::Element);

impl Signaling {
    pub fn answer(&self, sdp: &str) -> Result<()> {
        let message = gst_sdp::SDPMessage::parse_buffer(sdp.as_bytes()).context("parsing the answer")?;
        let answer = gst_webrtc::WebRTCSessionDescription::new(gst_webrtc::WebRTCSDPType::Answer, message);
        self.0.emit_by_name::<()>("set-remote-description", &[&answer, &None::<gst::Promise>]);
        Ok(())
    }

    pub fn candidate(&self, mline: u32, candidate: &str) {
        if candidate.is_empty() { return }
        self.0.emit_by_name::<()>("add-ice-candidate", &[&mline, &candidate]);
    }
}

impl Receiver {
    /// Build the pipeline for the runtime's init message (`iceServers`, `localAddresses`, `trickle`, `jitterMs`, `iceTcp`) and start
    /// gathering; `offer` is called once with the complete offer SDP.
    pub fn start(init: &Value, generation: u64, on_frame: impl Fn(Frame) + Send + Sync + 'static, offer: impl Fn(String) + Send + Sync + 'static) -> Result<Receiver> {
        let (ice_servers, local_addresses, trickle) = (&init["iceServers"], &init["localAddresses"], init["trickle"].as_bool() == Some(true));
        let pipeline = gst::Pipeline::new();
        let webrtc = gst::ElementFactory::make("webrtcbin").name("w").build().context("webrtcbin")?;
        webrtc.set_property_from_str("bundle-policy", "max-bundle");
        // Frames are shown as they arrive: a small jitter buffer only reorders and recovers losses (NACK). It holds
        // every packet this long, so the runtime asks for less where the other computer is on the LAN (a retransmission
        // there takes a few ms). LINXIQ_VIEW_JITTER_MS overrides it, to measure.
        let jitter = std::env::var("LINXIQ_VIEW_JITTER_MS").ok().and_then(|ms| ms.parse::<u64>().ok())
            .or_else(|| init["jitterMs"].as_u64()).unwrap_or(30).min(1000) as u32;
        webrtc.set_property("latency", jitter);
        // The first packet waited that long too (its deadline) before anything went on: each jitter buffer starts once
        // two packets in a row are in (the first keyframe comes as a burst). LINXIQ_VIEW_FASTSTART=0 turns it off.
        let faststart = std::env::var("LINXIQ_VIEW_FASTSTART").ok().and_then(|n| n.parse::<u32>().ok()).unwrap_or(2);
        let fixed_latency = std::env::var("LINXIQ_VIEW_JITTER_MS").is_ok();
        let buffers: Arc<Mutex<Vec<gst::glib::WeakRef<gst::Element>>>> = Arc::new(Mutex::new(Vec::new()));
        // LINXIQ_VIEW_TEST_DROP=N drops every Nth picture packet (not the retransmitted ones) on its way into the jitter
        // buffer, to see NACK repair it (jitterBuffer.nackRecovered in the stats).
        let test_drop = std::env::var("LINXIQ_VIEW_TEST_DROP").ok().and_then(|n| n.parse::<u64>().ok()).filter(|n| *n >= 2);
        if let Some(rtpbin) = webrtc.downcast_ref::<gst::Bin>().and_then(|bin| bin.by_name("rtpbin")) {
            let buffers = buffers.clone();
            let owner = webrtc.downgrade();
            rtpbin.connect("new-jitterbuffer", false, move |values| {
                if let Some(buffer) = values.get(1).and_then(|value| value.get::<gst::Element>().ok()) {
                    // The picture's NACKs: webrtcbin turns retransmission on only for an SSRC it maps to its transceiver,
                    // and with the remote computer's sound in the same bundle (Windows) it left the picture's off: a lost
                    // packet was never asked again. On here for an SSRC of the answer's video.
                    let ssrc = values.get(3).and_then(|value| value.get::<u32>().ok());
                    let video = ssrc.is_some_and(|ssrc| owner.upgrade().is_some_and(|webrtc| remote_video_ssrcs(&webrtc).contains(&ssrc)));
                    if video && buffer.find_property("do-retransmission").is_some() { buffer.set_property("do-retransmission", true) }
                    // The NACK itself goes out within ~10 ms: AVPF lets early feedback out once per regular RTCP interval,
                    // which with the RTCP share left at 5% of a quiet desktop's few hundred kbit/s was 150 ms and more, and
                    // the retransmission came after its deadline. A quarter, at least 10 ms apart: a few KB/s of reports.
                    if video {
                        let session = values.get(2).and_then(|value| value.get::<u32>().ok()).unwrap_or(0);
                        if let Some(rtpsession) = values.first().and_then(|value| value.get::<gst::Element>().ok()).and_then(|rtpbin| rtpbin.emit_by_name::<Option<gst::Element>>("get-session", &[&session])) {
                            rtpsession.set_property("rtcp-fraction", 0.25f64);
                            rtpsession.set_property("rtcp-min-interval", 10_000_000u64);
                        }
                    }
                    if let (true, Some(every), Some(pad)) = (video, test_drop, buffer.static_pad("sink")) {
                        let count = AtomicU64::new(0);
                        pad.add_probe(gst::PadProbeType::BUFFER, move |_, info| {
                            let retransmitted = info.buffer().is_some_and(|b| b.flags().bits() & RTP_RETRANSMISSION != 0);
                            if !retransmitted && (count.fetch_add(1, Ordering::Relaxed) + 1) % every == 0 { gst::PadProbeReturn::Drop } else { gst::PadProbeReturn::Ok }
                        });
                    }
                    if faststart > 0 && buffer.find_property("faststart-min-packets").is_some() { buffer.set_property("faststart-min-packets", faststart) }
                    if let Ok(mut list) = buffers.lock() { list.retain(|weak| weak.upgrade().is_some()); list.push(buffer.downgrade()) }
                }
                None
            });
        }
        configure_ice(&webrtc, ice_servers, init["iceTcp"] != false && init["preferRelay"].as_bool() != Some(true));
        // Relay-first recovery (direct path dropped): only gather TURN relay candidates on the receiver side too.
        if init["preferRelay"].as_bool() == Some(true) {
            webrtc.set_property_from_str("ice-transport-policy", "relay");
        }
        // Only these local addresses (the physical interfaces the runtime picked), when given: not every tunnel and
        // IPv6 address paired with the remote ones and checked in turn.
        let addresses: Vec<&str> = local_addresses.as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        if !addresses.is_empty() {
            // Windows: libnice parses the address with getaddrinfo, which fails before Winsock is started in this
            // process ("Failed to initialize NiceAddress") and then gathers on every interface. A std socket starts it.
            #[cfg(windows)]
            drop(std::net::UdpSocket::bind(("127.0.0.1", 0)));
            let agent = webrtc.property::<gst::glib::Object>("ice-agent");
            for address in addresses { let _ = agent.emit_by_name::<bool>("add-local-ip-address", &[&address]); }
        }
        pipeline.add(&webrtc)?;

        let caps = gst::Caps::from_str(&format!(
            "application/x-rtp,media=video,encoding-name=H264,payload=102,clock-rate=90000,packetization-mode=(string)1,profile-level-id=(string)42e01f,\
             rtcp-fb-nack=(boolean)true,rtcp-fb-nack-pli=(boolean)true,rtcp-fb-ccm-fir=(boolean)true,rtcp-fb-transport-cc=(boolean)true,extmap-3=(string){TWCC_URI}"))?;
        let transceiver = webrtc.emit_by_name::<gst_webrtc::WebRTCRTPTransceiver>("add-transceiver", &[&gst_webrtc::WebRTCRTPTransceiverDirection::Recvonly, &caps]);
        transceiver.set_property("do-nack", true);
        // The remote computer's sound (dsh-screen 0.10.0 answers it on Windows), when this computer can play Opus.
        if ["rtpopusdepay", "opusdec", "audioconvert", "audioresample", "volume", "autoaudiosink"].iter().all(|name| gst::ElementFactory::find(name).is_some()) {
            let audio_caps = gst::Caps::from_str("application/x-rtp,media=audio,encoding-name=OPUS,payload=111,clock-rate=48000,encoding-params=(string)2")?;
            webrtc.emit_by_name::<gst_webrtc::WebRTCRTPTransceiver>("add-transceiver", &[&gst_webrtc::WebRTCRTPTransceiverDirection::Recvonly, &audio_caps]);
        }
        let audio: Arc<Mutex<Option<gst::Element>>> = Arc::new(Mutex::new(None));
        let muted = Arc::new(std::sync::atomic::AtomicBool::new(false));

        let counters = Arc::new(Counters::default());
        let decoder_name = Arc::new(Mutex::new(String::new()));
        let started = Instant::now();
        let first_frame = Arc::new(Mutex::new(None));
        let on_frame = Arc::new(on_frame);

        // Media arrives: depayload, parse, decode, NV12 into the app sink.
        {
            let pipeline_weak = pipeline.downgrade();
            let counters = counters.clone();
            let decoder_name = decoder_name.clone();
            let first_frame = first_frame.clone();
            let audio = audio.clone();
            let audio_muted = muted.clone();
            let audio_counters = counters.clone();
            webrtc.connect_pad_added(move |_, pad| {
                if pad.direction() != gst::PadDirection::Src { return }
                let Some(pipeline) = pipeline_weak.upgrade() else { return };
                // Sound: depayload, decode, play (not held back for the picture).
                let is_audio = pad.current_caps().and_then(|caps| caps.structure(0).and_then(|s| s.get::<String>("media").ok())).as_deref() == Some("audio");
                if is_audio {
                    let built = (|| -> Result<()> {
                        let bin = gst::parse::bin_from_description("rtpopusdepay ! opusdec plc=true ! audioconvert ! audioresample ! volume name=volume ! autoaudiosink sync=false", true)?;
                        pipeline.add(&bin)?;
                        bin.sync_state_with_parent()?;
                        pad.link(&bin.static_pad("sink").context("audio input")?)?;
                        let volume = bin.by_name("volume");
                        if let Some(volume) = &volume { volume.set_property("mute", audio_muted.load(Ordering::Relaxed)) }
                        *audio.lock().unwrap() = volume;
                        let counters = audio_counters.clone();
                        pad.add_probe(gst::PadProbeType::BUFFER, move |_, info| {
                            if let Some(buffer) = info.buffer() { counters.audio_bytes.fetch_add(buffer.size() as u64, Ordering::Relaxed); }
                            gst::PadProbeReturn::Ok
                        });
                        Ok(())
                    })();
                    if let Err(error) = built { emit(json!({ "type": "error", "message": format!("sound: {error}") })) }
                    return
                }
                let built = (|| -> Result<()> {
                    let depay = gst::ElementFactory::make("rtph264depay").property("request-keyframe", true).property("wait-for-keyframe", true).build()?;
                    let parse = gst::ElementFactory::make("h264parse").build()?;
                    if let Some(src) = parse.static_pad("src") {
                        src.add_probe(gst::PadProbeType::BUFFER, move |_, info| {
                            if info.buffer().is_some_and(|b| b.pts().is_some() && !b.flags().contains(gst::BufferFlags::DELTA_UNIT)) {
                                emit(json!({ "type": "milestone", "stage": "receivedKeyUnit", "generation": generation }));
                                gst::PadProbeReturn::Remove
                            } else { gst::PadProbeReturn::Ok }
                        });
                    }
                    let dec = decoder()?;
                    *decoder_name.lock().unwrap() = dec.factory().map(|f| f.name().to_string()).unwrap_or_default();
                    let convert = gst::ElementFactory::make("videoconvert").build()?;
                    let sink = gst_app::AppSink::builder()
                        .caps(&gst::Caps::builder("video/x-raw").field("format", "NV12").build())
                        .sync(false).max_buffers(1).drop(true).build();
                    let frame_counters = counters.clone();
                    let on_frame = on_frame.clone();
                    let first_frame = first_frame.clone();
                    sink.set_callbacks(gst_app::AppSinkCallbacks::builder().new_sample(move |sink| {
                        let sample = sink.pull_sample().map_err(|_| gst::FlowError::Eos)?;
                        let (Some(buffer), Some(caps)) = (sample.buffer_owned(), sample.caps()) else { return Ok(gst::FlowSuccess::Ok) };
                        let Ok(info) = gst_video::VideoInfo::from_caps(caps) else { return Ok(gst::FlowSuccess::Ok) };
                        let copy_start = Instant::now();
                        let Some(frame) = Frame::map(buffer, &info) else { return Ok(gst::FlowSuccess::Ok) };
                        frame_counters.plane_ns.fetch_add(copy_start.elapsed().as_nanos() as u64, Ordering::Relaxed);
                        if frame_counters.frames.fetch_add(1, Ordering::Relaxed) == 0 {
                            *first_frame.lock().unwrap() = Some(started.elapsed());
                            emit(json!({ "type": "milestone", "stage": "decoded", "generation": generation }));
                        }
                        on_frame(frame);
                        Ok(gst::FlowSuccess::Ok)
                    }).build());
                    let sink = sink.upcast::<gst::Element>();
                    pipeline.add_many([&depay, &parse, &dec, &convert, &sink])?;
                    gst::Element::link_many([&depay, &parse, &dec, &convert, &sink])?;
                    for element in [&depay, &parse, &dec, &convert, &sink] { element.sync_state_with_parent()?; }
                    // Received bytes, for the bitrate.
                    let counters = counters.clone();
                    pad.add_probe(gst::PadProbeType::BUFFER, move |_, info| {
                        if let Some(buffer) = info.buffer() {
                            let bytes = buffer.size() as u64;
                            if bytes != 0 && counters.bytes.fetch_add(bytes, Ordering::Relaxed) == 0 {
                                emit(json!({ "type": "milestone", "stage": "firstVideoRtp", "generation": generation }));
                            }
                        }
                        gst::PadProbeReturn::Ok
                    });
                    pad.link(&depay.static_pad("sink").unwrap())?;
                    Ok(())
                })();
                if let Err(error) = built { emit(json!({ "type": "error", "message": format!("decoding: {error}") })) }
            });
        }

        // Trickle: the offer goes out at once and each candidate after it. Otherwise the offer goes out
        // complete (all candidates), once gathering finishes or after 3 s.
        if trickle {
            webrtc.connect("on-ice-candidate", false, move |values| {
                let mline = values[1].get::<u32>().unwrap_or(0);
                if let Ok(candidate) = values[2].get::<String>() { if useful(&candidate) { emit(json!({ "type": "candidate", "generation": generation, "sdpMLineIndex": mline, "candidate": candidate })) } }
                None
            });
        }
        let sent = Arc::new(std::sync::atomic::AtomicBool::new(false));
        // The decoder is warmed as the window starts (main.rs); here at the latest, once the offer is out (loading the
        // decoder's frameworks alongside held the offer up by about 40 ms).
        let offer = Arc::new(move |sdp: String| { offer(sdp); warm_decoder() });
        let send_offer = {
            let webrtc = webrtc.clone();
            let sent = sent.clone();
            let offer = offer.clone();
            move || {
                let Some(local) = webrtc.property::<Option<gst_webrtc::WebRTCSessionDescription>>("local-description") else { return };
                if sent.swap(true, Ordering::SeqCst) { return }
                if let Ok(sdp) = local.sdp().as_text() { offer(sdp) }
            }
        };
        {
            let send = send_offer.clone();
            webrtc.connect_notify(Some("ice-gathering-state"), move |webrtc, _| {
                if webrtc.property::<gst_webrtc::WebRTCICEGatheringState>("ice-gathering-state") == gst_webrtc::WebRTCICEGatheringState::Complete { send() }
            });
        }
        webrtc.connect("on-negotiation-needed", false, move |values| {
            let webrtc = values[0].get::<gst::Element>().unwrap();
            let send = send_offer.clone();
            let (sent, offer) = (sent.clone(), offer.clone());
            let promise = gst::Promise::with_change_func(move |reply| {
                let (sent, offer) = (&sent, &offer);
                let Ok(Some(reply)) = reply else { emit(json!({ "type": "error", "message": "creating the offer failed" })); return };
                let Ok(description) = reply.get::<gst_webrtc::WebRTCSessionDescription>("offer") else { emit(json!({ "type": "error", "message": "no offer" })); return };
                webrtc.emit_by_name::<()>("set-local-description", &[&description, &None::<gst::Promise>]);
                if trickle {
                    // The created offer itself: the local-description property is set a little later.
                    if !sent.swap(true, Ordering::SeqCst) { if let Ok(sdp) = description.sdp().as_text() { offer(sdp) } }
                } else {
                    let send = send.clone();
                    std::thread::spawn(move || { std::thread::sleep(Duration::from_secs(3)); send() });
                }
            });
            values[0].get::<gst::Element>().unwrap().emit_by_name::<()>("create-offer", &[&None::<gst::Structure>, &promise]);
            None
        });
        webrtc.connect_notify(Some("ice-connection-state"), move |w, _| {
            let state = w.property::<gst_webrtc::WebRTCICEConnectionState>("ice-connection-state");
            emit(json!({ "type": "ice-state", "generation": generation, "state": format!("{state:?}").to_lowercase() }));
        });
        pipeline.set_state(gst::State::Playing).context("starting the pipeline")?;
        Ok(Receiver { pipeline, webrtc, audio, muted, counters, decoder: decoder_name, first_frame, buffers, latency: Arc::new(std::sync::atomic::AtomicU32::new(jitter)), fixed_latency })
    }

    pub fn answer(&self, sdp: &str) -> Result<()> { self.signaling().answer(sdp) }

    /// A candidate of the remote computer (trickle).
    pub fn candidate(&self, mline: u32, candidate: &str) { self.signaling().candidate(mline, candidate) }

    /// The answer and candidates, from another thread (main.rs: the first receiver's, before the window's thread is free).
    pub fn signaling(&self) -> Signaling { Signaling(self.webrtc.clone()) }

    /// Connection details from webrtcbin's statistics: state, round trip, losses, candidate types.
    pub fn stats(&self, done: impl FnOnce(Value) + Send + 'static) {
        let done = Mutex::new(Some(done));
        // The jitter buffers' own counts: what NACK asked again and got back, what came too late or never. webrtcbin's
        // nack-count stays 0 for received video (it counts NACKs received), so these are the ones that say it works.
        let buffers = self.buffers.clone();
        let repair = move || {
            let (mut pushed, mut lost, mut late, mut asked, mut back, mut rtt, mut retransmission) = (0u64, 0u64, 0u64, 0u64, 0u64, 0u64, false);
            for buffer in buffers.lock().map(|list| list.iter().filter_map(|weak| weak.upgrade()).collect::<Vec<_>>()).unwrap_or_default() {
                if buffer.find_property("stats").is_none() { continue }
                let stats = buffer.property::<gst::Structure>("stats");
                let get = |key: &str| stats.get::<u64>(key).unwrap_or(0);
                pushed += get("num-pushed"); lost += get("num-lost"); late += get("num-late"); asked += get("rtx-count"); back += get("rtx-success-count");
                rtt = rtt.max(get("rtx-rtt"));
                if buffer.find_property("do-retransmission").is_some() { retransmission |= buffer.property::<bool>("do-retransmission") }
            }
            json!({ "pushed": pushed, "lost": lost, "late": late, "nackAsked": asked, "nackRecovered": back, "retransmission": retransmission, "rtxRttMs": rtt / 1_000_000 })
        };
        let state = format!("{:?}", self.webrtc.property::<gst_webrtc::WebRTCPeerConnectionState>("connection-state")).to_lowercase();
        let promise = gst::Promise::with_change_func(move |reply| {
            let mut out = json!({ "connection": state });
            if let Ok(Some(reply)) = reply {
                let mut inbound = Vec::new();
                let mut pairs = Vec::new();
                let mut selected_pair = None;
                let mut local_types = Vec::new();
                for (_, value) in reply.iter() {
                    let Ok(s) = value.get::<gst::Structure>() else { continue };
                    match s.get::<gst_webrtc::WebRTCStatsType>("type").ok() {
                        Some(gst_webrtc::WebRTCStatsType::InboundRtp) => inbound.push(s),
                        Some(gst_webrtc::WebRTCStatsType::RemoteOutboundRtp) | Some(gst_webrtc::WebRTCStatsType::RemoteInboundRtp) => {
                            if let Ok(rtt) = s.get::<f64>("round-trip-time") { if rtt > 0.0 { out["rttMs"] = json!((rtt * 1000.0).round()) } }
                        }
                        Some(gst_webrtc::WebRTCStatsType::LocalCandidate) => {
                            if let Ok(kind) = s.get::<String>("candidate-type") { local_types.push(kind) }
                        }
                        Some(gst_webrtc::WebRTCStatsType::Transport) => {
                            if let Ok(id) = s.get::<String>("selected-candidate-pair-id") { selected_pair = Some(id) }
                        }
                        Some(gst_webrtc::WebRTCStatsType::CandidatePair) => pairs.push(s),
                        _ => {}
                    }
                }
                if !local_types.is_empty() { out["localCandidates"] = json!(local_types) }
                // A bundled audio report must never replace the picture's jitter and loss.
                let picture = inbound.iter().filter(|s| s.get::<String>("kind").ok().as_deref() == Some("video"))
                    .max_by_key(|s| s.get::<u64>("packets-received").unwrap_or(0))
                    .or_else(|| inbound.first().filter(|s| inbound.len() == 1 && !s.has_field("kind")));
                if let Some(s) = picture {
                    if let Ok(lost) = s.get::<i64>("packets-lost") { out["packetsLost"] = json!(lost) }
                    if let Ok(jitter) = s.get::<f64>("jitter") { out["jitterMs"] = json!((jitter * 1000.0).round()) }
                    if let Ok(pli) = s.get::<u32>("pli-count") { out["videoPliCount"] = json!(pli) }
                    if let Ok(nack) = s.get::<u32>("nack-count") { out["videoNackCount"] = json!(nack) }
                }
                // This receiver uses max-bundle. Older versions can expose just the one pair.
                let pair = selected_pair.as_ref().and_then(|id| reply.get::<gst::Structure>(id.as_str()).ok())
                    .or_else(|| (pairs.len() == 1).then(|| pairs.remove(0)));
                if let Some(pair) = pair {
                    let kind = |key| pair.get::<String>(key).ok().and_then(|id| reply.get::<gst::Structure>(id.as_str()).ok())
                        .and_then(|candidate| candidate.get::<String>("candidate-type").ok());
                    if let (Some(local), Some(remote)) = (kind("local-candidate-id"), kind("remote-candidate-id")) {
                        out["relay"] = json!(local == "relay" || remote == "relay");
                        out["localType"] = json!(local);
                        out["remoteType"] = json!(remote);
                    }
                    if let Ok(rtt) = pair.get::<f64>("current-round-trip-time") { if rtt > 0.0 { out["pairRttMs"] = json!((rtt * 1000.0).round()) } }
                }
            }
            out["jitterBuffer"] = repair();
            if let Some(done) = done.lock().unwrap().take() { done(out) }
        });
        self.webrtc.emit_by_name::<()>("get-stats", &[&None::<gst::Pad>, &promise]);
    }

    pub fn stop(&self) { let _ = self.pipeline.set_state(gst::State::Null); }

    pub fn latency_ms(&self) -> u32 { self.latency.load(Ordering::Relaxed) }

    /// The jitter buffers' hold moved to what the network does now (latency_for), when it is at least 3 ms off; the
    /// new hold, if it changed. Not with LINXIQ_VIEW_JITTER_MS.
    pub fn adapt_latency(&self, jitter_ms: f64, rtt_ms: Option<f64>, lost_lately: bool) -> Option<u32> {
        if self.fixed_latency { return None }
        let wanted = latency_for(jitter_ms, rtt_ms, lost_lately);
        let now = self.latency.load(Ordering::Relaxed);
        if wanted.abs_diff(now) < 3 { return None }
        let buffers = self.buffers.lock().ok()?;
        for buffer in buffers.iter().filter_map(|weak| weak.upgrade()) {
            if buffer.find_property("latency").is_some() { buffer.set_property("latency", wanted) }
        }
        self.latency.store(wanted, Ordering::Relaxed);
        Some(wanted)
    }

    /// Whether the remote computer's sound plays here (it is there once it arrived).
    pub fn has_audio(&self) -> bool { self.audio.lock().unwrap().is_some() }
    pub fn set_muted(&self, muted: bool) {
        self.muted.store(muted, Ordering::Relaxed);
        if let Some(volume) = self.audio.lock().unwrap().as_ref() { volume.set_property("mute", muted) }
    }
}

#[cfg(test)]
mod ice_pacing {
    use gst::prelude::*;

    #[test]
    fn checks_go_again_soon_after_a_loss() {
        if gst::init().is_err() { return }
        let Ok(webrtc) = gst::ElementFactory::make("webrtcbin").build() else { return };
        let ice = webrtc.property::<gst::glib::Object>("ice-agent");
        super::pace_checks(&ice);
        let agent = ice.property::<gst::glib::Object>("agent");
        assert_eq!(agent.property::<u32>("stun-pacing-timer"), 2);
        if agent.find_property("stun-initial-timeout").is_some() {
            assert_eq!(agent.property::<u32>("stun-initial-timeout"), 50);
            assert_eq!(agent.property::<u32>("stun-max-retransmissions"), 9);
        }
    }
}
