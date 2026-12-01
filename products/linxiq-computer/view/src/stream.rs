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

fn configure_ice(webrtc: &gst::Element, servers: &Value) {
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
}

impl Receiver {
    /// Build the pipeline and start gathering; `offer` is called once with the complete offer SDP.
    pub fn start(ice_servers: &Value, trickle: bool, generation: u64, on_frame: impl Fn(Frame) + Send + Sync + 'static, offer: impl Fn(String) + Send + Sync + 'static) -> Result<Receiver> {
        let pipeline = gst::Pipeline::new();
        let webrtc = gst::ElementFactory::make("webrtcbin").name("w").build().context("webrtcbin")?;
        webrtc.set_property_from_str("bundle-policy", "max-bundle");
        // Frames are shown as they arrive: a small jitter buffer only reorders and recovers losses.
        webrtc.set_property("latency", 30u32);
        configure_ice(&webrtc, ice_servers);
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
                        if let Some(buffer) = info.buffer() { counters.bytes.fetch_add(buffer.size() as u64, Ordering::Relaxed); }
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
        let offer = Arc::new(offer);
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
        Ok(Receiver { pipeline, webrtc, audio, muted, counters, decoder: decoder_name, first_frame })
    }

    pub fn answer(&self, sdp: &str) -> Result<()> {
        let message = gst_sdp::SDPMessage::parse_buffer(sdp.as_bytes()).context("parsing the answer")?;
        let answer = gst_webrtc::WebRTCSessionDescription::new(gst_webrtc::WebRTCSDPType::Answer, message);
        self.webrtc.emit_by_name::<()>("set-remote-description", &[&answer, &None::<gst::Promise>]);
        Ok(())
    }

    /// A candidate of the remote computer (trickle).
    pub fn candidate(&self, mline: u32, candidate: &str) {
        if candidate.is_empty() { return }
        self.webrtc.emit_by_name::<()>("add-ice-candidate", &[&mline, &candidate]);
    }

    /// Connection details from webrtcbin's statistics: state, round trip, losses, candidate types.
    pub fn stats(&self, done: impl FnOnce(Value) + Send + 'static) {
        let done = Mutex::new(Some(done));
        let state = format!("{:?}", self.webrtc.property::<gst_webrtc::WebRTCPeerConnectionState>("connection-state")).to_lowercase();
        let promise = gst::Promise::with_change_func(move |reply| {
            let mut out = json!({ "connection": state });
            // The candidates' types by id, and the pair in use: relayed (TURN) or direct.
            let (mut types, mut pair) = (std::collections::HashMap::<String, String>::new(), None::<(String, String)>);
            if let Ok(Some(reply)) = &reply {
                for (_, value) in reply.iter() {
                    let Ok(s) = value.get::<gst::Structure>() else { continue };
                    match s.get::<gst_webrtc::WebRTCStatsType>("type").ok() {
                        Some(gst_webrtc::WebRTCStatsType::LocalCandidate) | Some(gst_webrtc::WebRTCStatsType::RemoteCandidate) => {
                            if let (Ok(id), Ok(t)) = (s.get::<String>("id"), s.get::<String>("candidate-type")) { types.insert(id, t); }
                        }
                        Some(gst_webrtc::WebRTCStatsType::CandidatePair) => {
                            if let (Ok(local), Ok(remote)) = (s.get::<String>("local-candidate-id"), s.get::<String>("remote-candidate-id")) { pair = Some((local, remote)) }
                        }
                        _ => {}
                    }
                }
            }
            if let Some((local, remote)) = pair {
                let (l, r) = (types.get(&local).cloned(), types.get(&remote).cloned());
                if let (Some(l), Some(r)) = (&l, &r) { out["relay"] = json!(l == "relay" || r == "relay"); out["localType"] = json!(l); out["remoteType"] = json!(r) }
            }
            if let Ok(Some(reply)) = reply {
                for (_, value) in reply.iter() {
                    let Ok(s) = value.get::<gst::Structure>() else { continue };
                    let kind = s.get::<gst_webrtc::WebRTCStatsType>("type").ok();
                    match kind {
                        Some(gst_webrtc::WebRTCStatsType::InboundRtp) => {
                            if let Ok(lost) = s.get::<i64>("packets-lost") { out["packetsLost"] = json!(lost) }
                            if let Ok(jitter) = s.get::<f64>("jitter") { out["jitterMs"] = json!((jitter * 1000.0).round()) }
                        }
                        Some(gst_webrtc::WebRTCStatsType::RemoteOutboundRtp) | Some(gst_webrtc::WebRTCStatsType::RemoteInboundRtp) => {
                            if let Ok(rtt) = s.get::<f64>("round-trip-time") { if rtt > 0.0 { out["rttMs"] = json!((rtt * 1000.0).round()) } }
                        }
                        Some(gst_webrtc::WebRTCStatsType::LocalCandidate) => { if let Ok(t) = s.get::<String>("candidate-type") { out["localCandidates"].as_array_mut().map(|a| a.push(json!(t))).unwrap_or_else(|| out["localCandidates"] = json!([t])) } }
                        Some(gst_webrtc::WebRTCStatsType::CandidatePair) => {
                            if let Ok(rtt) = s.get::<f64>("current-round-trip-time") { if rtt > 0.0 { out["pairRttMs"] = json!((rtt * 1000.0).round()) } }
                        }
                        _ => {}
                    }
                }
            }
            if let Some(done) = done.lock().unwrap().take() { done(out) }
        });
        self.webrtc.emit_by_name::<()>("get-stats", &[&None::<gst::Pad>, &promise]);
    }

    pub fn stop(&self) { let _ = self.pipeline.set_state(gst::State::Null); }

    /// Whether the remote computer's sound plays here (it is there once it arrived).
    pub fn has_audio(&self) -> bool { self.audio.lock().unwrap().is_some() }
    pub fn set_muted(&self, muted: bool) {
        self.muted.store(muted, Ordering::Relaxed);
        if let Some(volume) = self.audio.lock().unwrap().as_ref() { volume.set_property("mute", muted) }
    }
}
