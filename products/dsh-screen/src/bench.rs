//! `dsh-screen --bench`: compare the H.264 encoders on this device without a viewer.
//!
//!   dsh-screen --bench [--encoder <name>] [--seconds 10] [--width 1920] [--height 1080]
//!                      [--fps 30] [--kbps 4000] [--pattern zone-plate] [--source desktop]
//!
//! A live synthetic source (moving zone plate: hard to encode), or with --source desktop this
//! device's screen through the stream's capture chain, is fed to each encoder that
//! passes its self-test (or only --encoder). Per encoder, one JSON line:
//!   { "type": "bench", "encoder", "hardware", "frames", "fps", "latencyMs": { p50, p95, max },
//!     "bitrateKbps", "targetKbps", "cpuPercent", "encodeCpuPercent" }
//! latency is encoder input to output (matched by timestamp): the part of the end-to-end delay
//! that differs between encoders. cpuPercent is this process (100 = one core); encodeCpuPercent
//! subtracts a run of the same source without an encoder. The first 2 s are not counted.
//! Then the target is halved for 3 s: halvedKbps / followsBitrate show whether congestion control
//! can steer this encoder while it runs.
use crate::emit;
use crate::encoders;
use anyhow::{anyhow, Context, Result};
use cpu_time::ProcessTime;
use gst::prelude::*;
use serde_json::json;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

struct Options { encoder: Option<String>, seconds: u64, width: u32, height: u32, fps: u32, kbps: u32, pattern: String, desktop: bool }

fn options(args: &[String]) -> Result<Options> {
    let value = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();
    let number = |name: &str, default: u64| -> Result<u64> { value(name).map(|v| v.parse::<u64>().with_context(|| format!("{name} {v}"))).unwrap_or(Ok(default)) };
    Ok(Options { encoder: value("--encoder"), seconds: number("--seconds", 10)?.clamp(3, 120), width: number("--width", 1920)? as u32, height: number("--height", 1080)? as u32,
        fps: number("--fps", 30)?.clamp(1, 120) as u32, kbps: number("--kbps", 4000)? as u32, pattern: value("--pattern").unwrap_or_else(|| "zone-plate".into()), desktop: value("--source").as_deref() == Some("desktop") })
}

fn source(o: &Options, format: &str) -> String {
    // This device's screen through the same capture chain as a stream (scaled to --width at most).
    if o.desktop {
        let capture = crate::source_launch(&crate::Source { kind: "desktop".into(), ..Default::default() }, o.fps, format).unwrap_or_default();
        return format!("{capture} ! queue max-size-buffers=1 leaky=downstream ! videoscale ! video/x-raw,width=(int)[16,{}],pixel-aspect-ratio=1/1 ! videoconvert ! video/x-raw,format={format}", o.width);
    }
    let pattern = if o.pattern == "zone-plate" { "zone-plate kx2=20 ky2=20 kt=1".to_string() } else { o.pattern.clone() };
    format!("videotestsrc is-live=true pattern={pattern} ! video/x-raw,width={},height={},framerate={}/1 ! videoconvert ! video/x-raw,format={format}", o.width, o.height, o.fps)
}

const WARMUP: Duration = Duration::from_secs(2);

/// Run `launch` for warmup + seconds; the closure-free measurement window is returned as
/// (cpu seconds, wall seconds). Fails on a pipeline error.
fn measure(launch: &str, seconds: u64, counting: &AtomicBool) -> Result<(f64, f64)> {
    let pipeline = gst::parse::launch(launch)?.downcast::<gst::Pipeline>().map_err(|_| anyhow!("not a pipeline"))?;
    let bus = pipeline.bus().context("bus")?;
    pipeline.set_state(gst::State::Playing).map_err(|_| anyhow!("the pipeline did not start"))?;
    let check = |wait: Duration| -> Result<()> {
        if let Some(message) = bus.timed_pop_filtered(gst::ClockTime::from_mseconds(wait.as_millis() as u64), &[gst::MessageType::Error]) {
            if let gst::MessageView::Error(err) = message.view() { return Err(anyhow!("{} ({:?})", err.error(), err.debug())) }
        }
        Ok(())
    };
    let result = (|| {
        check(WARMUP)?;
        counting.store(true, Ordering::SeqCst);
        let (cpu, wall) = (ProcessTime::now(), Instant::now());
        check(Duration::from_secs(seconds))?;
        counting.store(false, Ordering::SeqCst);
        Ok((cpu.elapsed().as_secs_f64(), wall.elapsed().as_secs_f64()))
    })();
    let _ = pipeline.set_state(gst::State::Null);
    result
}

fn percentile(sorted: &[f64], p: f64) -> f64 { if sorted.is_empty() { 0.0 } else { sorted[((sorted.len() - 1) as f64 * p).round() as usize] } }
fn round1(value: f64) -> f64 { (value * 10.0).round() / 10.0 }

pub fn run(args: Vec<String>) -> Result<()> {
    gst::init()?;
    let o = options(&args)?;
    // The same source without an encoder: what the source and conversion cost on their own.
    let idle = AtomicBool::new(false);
    let (base_cpu, base_wall) = measure(&format!("{} ! fakesink sync=false", source(&o, "I420")), o.seconds.min(5), &idle)?;
    let baseline = 100.0 * base_cpu / base_wall;
    emit(json!({ "type": "bench-baseline", "cpuPercent": round1(baseline), "width": o.width, "height": o.height, "fps": o.fps, "source": if o.desktop { "desktop".to_string() } else { o.pattern.clone() } }));

    for mut encoder in encoders::candidates(o.encoder.as_deref(), o.fps, o.kbps) {
        if let Err(error) = encoders::self_test(&mut encoder, o.fps) {
            emit(json!({ "type": "bench", "encoder": encoder.factory, "hardware": encoder.hardware, "ok": false, "error": format!("{error:#}") }));
            continue
        }
        // The desktop goes through the stream's own chain (on the GPU where the encoder allows).
        let launch = if o.desktop {
            let capture = crate::source_launch(&crate::Source { kind: "desktop".into(), ..Default::default() }, o.fps, encoder.format).unwrap_or_default();
            format!("{} ! fakesink sync=false", encoders::chain(&capture, crate::gpu_capture(&crate::Source { kind: "desktop".into(), ..Default::default() }, o.fps).as_deref(), &encoder, o.width))
        } else { format!("{} ! queue max-size-buffers=1 leaky=downstream ! {} ! h264parse ! fakesink sync=false", source(&o, encoder.format), encoder.launch) };
        let counting = Arc::new(AtomicBool::new(false));
        let pending: Arc<Mutex<VecDeque<Instant>>> = Arc::default();
        let (frames_in, frames_out) = (Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)));
        let latencies: Arc<Mutex<Vec<f64>>> = Arc::default();
        let bytes = Arc::new(AtomicU64::new(0));
        let stepped = Arc::new(AtomicU64::new(0));
        let main: Arc<Mutex<(usize, u64, u64)>> = Arc::default();
        // Probes go on the encoder once the pipeline exists: parse it here, attach, then measure.
        let pipeline_text = launch.clone();
        let result = (|| -> Result<(f64, f64)> {
            let pipeline = gst::parse::launch(&pipeline_text)?.downcast::<gst::Pipeline>().map_err(|_| anyhow!("not a pipeline"))?;
            let enc = pipeline.by_name("enc").context("encoder")?;
            {
                let (pending, frames_in, counting) = (pending.clone(), frames_in.clone(), counting.clone());
                // Encoders rewrite timestamps (x264 offsets them by 1000 h), but with no B-frames
                // pictures leave in the order they arrive: pair them first in, first out.
                enc.static_pad("sink").context("encoder sink")?.add_probe(gst::PadProbeType::BUFFER, move |_, _| {
                    if let Ok(mut queue) = pending.lock() { queue.push_back(Instant::now()); if queue.len() > 600 { queue.pop_front(); } }
                    if counting.load(Ordering::Relaxed) { frames_in.fetch_add(1, Ordering::Relaxed); }
                    gst::PadProbeReturn::Ok
                });
            }
            {
                let (pending, latencies, bytes, counting, frames_out) = (pending.clone(), latencies.clone(), bytes.clone(), counting.clone(), frames_out.clone());
                enc.static_pad("src").context("encoder src")?.add_probe(gst::PadProbeType::BUFFER, move |_, info| {
                    if let Some(buffer) = info.buffer() {
                        let started = pending.lock().ok().and_then(|mut queue| queue.pop_front());
                        if counting.load(Ordering::Relaxed) {
                            frames_out.fetch_add(1, Ordering::Relaxed);
                            bytes.fetch_add(buffer.size() as u64, Ordering::Relaxed);
                            if let Some(started) = started { if let Ok(mut list) = latencies.lock() { list.push(started.elapsed().as_secs_f64() * 1000.0) } }
                        }
                    }
                    gst::PadProbeReturn::Ok
                });
            }
            let bus = pipeline.bus().context("bus")?;
            pipeline.set_state(gst::State::Playing).map_err(|_| anyhow!("the pipeline did not start"))?;
            let check = |wait: Duration| -> Result<()> {
                if let Some(message) = bus.timed_pop_filtered(gst::ClockTime::from_mseconds(wait.as_millis() as u64), &[gst::MessageType::Error]) {
                    if let gst::MessageView::Error(err) = message.view() { return Err(anyhow!("{} ({:?})", err.error(), err.debug())) }
                }
                Ok(())
            };
            let measured = (|| {
                check(WARMUP)?;
                counting.store(true, Ordering::SeqCst);
                let (cpu, wall) = (ProcessTime::now(), Instant::now());
                check(Duration::from_secs(o.seconds))?;
                counting.store(false, Ordering::SeqCst);
                let result = (cpu.elapsed().as_secs_f64(), wall.elapsed().as_secs_f64());
                // The main window's frames, before the bitrate step adds more.
                main.lock().map(|mut m| *m = (latencies.lock().map(|l| l.len()).unwrap_or(0), frames_in.load(Ordering::Relaxed), frames_out.load(Ordering::Relaxed))).ok();
                // Congestion control changes the bitrate while streaming: halve it and see
                // whether the encoder follows.
                let before = bytes.load(Ordering::Relaxed);
                encoders::set_bitrate(&enc, encoder.unit, o.kbps * 500);
                check(Duration::from_secs(1))?;
                let step_start = (bytes.load(Ordering::Relaxed), Instant::now());
                counting.store(true, Ordering::SeqCst);
                check(Duration::from_secs(3))?;
                counting.store(false, Ordering::SeqCst);
                let step_bytes = bytes.load(Ordering::Relaxed) - step_start.0;
                stepped.store((step_bytes as f64 * 8.0 / step_start.1.elapsed().as_secs_f64() / 1000.0) as u64, Ordering::SeqCst);
                bytes.store(before, Ordering::SeqCst);
                Ok(result)
            })();
            let _ = pipeline.set_state(gst::State::Null);
            measured
        })();
        match result {
            Ok((cpu, wall)) => {
                let (count, main_in, main_out) = main.lock().map(|m| *m).unwrap_or_default();
                let mut list = latencies.lock().map(|l| l[..count.min(l.len())].to_vec()).unwrap_or_default();
                list.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
                let cpu_percent = 100.0 * cpu / wall;
                emit(json!({ "type": "bench", "encoder": encoder.factory, "family": encoder.label, "hardware": encoder.hardware, "gpuPipeline": o.desktop && encoder.d3d11, "ok": true,
                    "frames": list.len(), "fps": round1(list.len() as f64 / wall), "framesIn": main_in, "framesOut": main_out,
                    "latencyMs": { "p50": round1(percentile(&list, 0.5)), "p95": round1(percentile(&list, 0.95)), "max": round1(list.last().copied().unwrap_or(0.0)) },
                    "bitrateKbps": (bytes.load(Ordering::Relaxed) as f64 * 8.0 / wall / 1000.0).round(), "targetKbps": o.kbps, "halvedKbps": stepped.load(Ordering::Relaxed), "followsBitrate": (stepped.load(Ordering::Relaxed) as f64) < (o.kbps as f64) * 0.75,
                    "cpuPercent": round1(cpu_percent), "encodeCpuPercent": round1((cpu_percent - baseline).max(0.0)), "launch": encoder.launch }));
            }
            Err(error) => emit(json!({ "type": "bench", "encoder": encoder.factory, "hardware": encoder.hardware, "ok": false, "error": format!("{error:#}") })),
        }
    }
    Ok(())
}
