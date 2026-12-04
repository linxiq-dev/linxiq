//! macOS desktop capture with ScreenCaptureKit (the system's current API). The old
//! AVCaptureScreenInput (avfvideosrc capture-screen) is deprecated: since macOS 15 the system asks
//! again and again before it may record, and on macOS 26 every new capture brings the prompt.
//!
//! The stream is configured to deliver the main display already scaled to the encoder's size, in
//! NV12 (video range, BT.709), at up to `fps`; each frame's two planes are copied into a GStreamer
//! buffer and pushed to the `appsrc` named "sck". ScreenCaptureKit sends nothing while the screen
//! does not change, so the last frame is repeated every 500 ms: the encoder keeps producing
//! pictures and a viewer that joins (or asks for a keyframe) gets one at once.
//!
//! Needs Screen Recording (asked as the app that started this process, e.g. linxiq).
use anyhow::{anyhow, bail, Context, Result};
use block2::RcBlock;
use dispatch2::DispatchQueue;
use gst::prelude::*;
use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2::{define_class, msg_send, AllocAnyThread, DefinedClass};
use objc2_core_media::{CMSampleBuffer, CMTime};
use objc2_core_video::{
    CVPixelBufferGetBaseAddressOfPlane, CVPixelBufferGetBytesPerRowOfPlane, CVPixelBufferGetHeightOfPlane, CVPixelBufferLockBaseAddress,
    CVPixelBufferLockFlags, CVPixelBufferUnlockBaseAddress,
};
use objc2_foundation::{NSArray, NSError, NSObject, NSObjectProtocol};
use objc2_screen_capture_kit::{
    SCContentFilter, SCDisplay, SCShareableContent, SCStream, SCStreamConfiguration, SCStreamOutput, SCStreamOutputType,
};
use std::sync::mpsc::channel;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const REPEAT_AFTER: Duration = Duration::from_millis(500);
/// kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange ('420v'): NV12, video range.
const NV12_VIDEO_RANGE: u32 = u32::from_be_bytes(*b"420v");

struct Shared {
    width: usize,
    height: usize,
    appsrc: Mutex<Option<gst_app::AppSrc>>,
    last: Mutex<(Option<gst::Buffer>, Instant)>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[name = "DshScreenCaptureOutput"]
    #[ivars = Arc<Shared>]
    struct Output;

    unsafe impl NSObjectProtocol for Output {}

    unsafe impl SCStreamOutput for Output {
        #[unsafe(method(stream:didOutputSampleBuffer:ofType:))]
        fn stream_did_output(&self, _stream: &SCStream, sample: &CMSampleBuffer, kind: SCStreamOutputType) {
            if kind != SCStreamOutputType::Screen { return }
            let shared = self.ivars();
            if let Some(buffer) = copy_frame(sample, shared.width, shared.height) { push(shared, buffer) }
        }
    }
);

impl Output {
    fn new(shared: Arc<Shared>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(shared);
        unsafe { msg_send![super(this), init] }
    }
}

/// The frame's NV12 planes, packed with GStreamer's default strides (width rounded up to 4).
fn copy_frame(sample: &CMSampleBuffer, width: usize, height: usize) -> Option<gst::Buffer> {
    // Idle and blank frames carry no picture.
    let image = unsafe { sample.image_buffer() }?;
    let pixels: &objc2_core_video::CVPixelBuffer = &image;
    if unsafe { CVPixelBufferLockBaseAddress(pixels, CVPixelBufferLockFlags::ReadOnly) } != 0 { return None }
    let stride = (width + 3) & !3;
    let (luma, chroma_rows) = (stride * height, height.div_ceil(2));
    let mut buffer = gst::Buffer::with_size(luma + stride * chroma_rows).ok();
    if let Some(buffer) = buffer.as_mut() {
        let mut map = buffer.get_mut().unwrap().map_writable().ok();
        if let Some(out) = map.as_mut() {
            for (plane, (offset, rows)) in [(0usize, (0usize, height)), (1, (luma, chroma_rows))] {
                let base = CVPixelBufferGetBaseAddressOfPlane(pixels, plane) as *const u8;
                let pitch = CVPixelBufferGetBytesPerRowOfPlane(pixels, plane);
                let rows = rows.min(CVPixelBufferGetHeightOfPlane(pixels, plane));
                if base.is_null() { continue }
                for row in 0..rows {
                    let source = unsafe { std::slice::from_raw_parts(base.add(row * pitch), pitch.min(stride)) };
                    out[offset + row * stride..offset + row * stride + source.len()].copy_from_slice(source);
                }
            }
        }
    }
    unsafe { CVPixelBufferUnlockBaseAddress(pixels, CVPixelBufferLockFlags::ReadOnly) };
    buffer
}

/// kDisplayModeNativeFlag: the mode at the panel's own resolution.
const NATIVE_MODE: u32 = 0x0200_0000;

/// The panel's width in pixels: its native mode's, when the display lists one.
fn native_pixel_width(display: u32) -> Option<f64> {
    use objc2_core_graphics::{CGDisplayCopyAllDisplayModes, CGDisplayMode};
    let modes = unsafe { CGDisplayCopyAllDisplayModes(display, None) }?;
    let widest = (0..modes.count()).filter_map(|i| {
        let mode = unsafe { modes.value_at_index(i) } as *const CGDisplayMode;
        let mode = unsafe { mode.as_ref() }?;
        (CGDisplayMode::io_flags(Some(mode)) & NATIVE_MODE != 0).then(|| CGDisplayMode::pixel_width(Some(mode)))
    }).max()?;
    (widest >= 16).then_some(widest as f64)
}

fn push(shared: &Shared, buffer: gst::Buffer) {
    if let Some(appsrc) = shared.appsrc.lock().unwrap().as_ref() { let _ = appsrc.push_buffer(buffer.clone()); }
    *shared.last.lock().unwrap() = (Some(buffer), Instant::now());
}

/// A running capture of the main display; it lives as long as the process.
pub struct Capture {
    shared: Arc<Shared>,
    pub width: u32,
    pub height: u32,
    fps: u32,
}

/// Wait for a completion handler (ScreenCaptureKit answers on its own queue).
fn wait<T: Send + 'static>(start: impl FnOnce(std::sync::mpsc::Sender<T>)) -> Result<T> {
    let (sender, receiver) = channel();
    start(sender);
    receiver.recv_timeout(Duration::from_secs(10)).map_err(|_| anyhow!("ScreenCaptureKit did not answer"))
}

/// ScreenCaptureKit's objects may be used from any thread; this carries one out of its handler.
struct Sent<T>(T);
unsafe impl<T> Send for Sent<T> {}

fn error_text(error: *mut NSError) -> Option<String> {
    (!error.is_null()).then(|| unsafe { (*error).localizedDescription().to_string() })
}

impl Capture {
    /// Find the main display and decide the picture size: at most `max_width` wide, even sides.
    pub fn open(fps: u32, max_width: u32) -> Result<Capture> {
        let content: Result<Sent<Retained<SCShareableContent>>, String> = wait(|sender| {
            let sender = Mutex::new(Some(sender));
            let block = RcBlock::new(move |content: *mut SCShareableContent, error: *mut NSError| {
                let result = match (unsafe { Retained::retain(content) }, error_text(error)) {
                    (Some(content), _) => Ok(Sent(content)),
                    (None, error) => Err(error.unwrap_or_else(|| "no shareable content".into())),
                };
                if let Some(sender) = sender.lock().unwrap().take() { let _ = sender.send(result); }
            });
            unsafe { SCShareableContent::getShareableContentWithCompletionHandler(&block) };
        })?;
        let Sent(content) = content.map_err(|error| anyhow!("这台 Mac 不允许录制屏幕（系统设置 → 隐私与安全性 → 屏幕录制）：{error}"))?;
        let main = objc2_core_graphics::CGMainDisplayID();
        let displays = unsafe { content.displays() };
        let display: Retained<SCDisplay> = displays.iter().find(|d| unsafe { d.displayID() } == main).or_else(|| displays.iter().next()).context("no display to capture")?;
        // Points times two is what a Retina display renders; never above the panel's own pixels (a scaled "more space"
        // mode renders more and shrinks them onto it: 3600 wide on a 3024 panel, a third more to send and nothing more
        // to see) nor max_width.
        let (points_w, points_h) = unsafe { (display.width() as f64, display.height() as f64) };
        if points_w < 16.0 || points_h < 16.0 { bail!("the display reports no size") }
        let panel = native_pixel_width(unsafe { display.displayID() }).unwrap_or(f64::MAX);
        let width = (points_w * 2.0).min(panel).min(max_width as f64);
        let height = width * points_h / points_w;
        let even = |v: f64| ((v.round() as u32) & !1).max(16);
        let (width, height) = (even(width), even(height));
        let shared = Arc::new(Shared { width: width as usize, height: height as usize, appsrc: Mutex::new(None), last: Mutex::new((None, Instant::now())) });
        let filter = unsafe { SCContentFilter::initWithDisplay_excludingWindows(SCContentFilter::alloc(), &display, &NSArray::new()) };
        let config = unsafe { SCStreamConfiguration::new() };
        unsafe {
            config.setWidth(width as usize);
            config.setHeight(height as usize);
            config.setPixelFormat(NV12_VIDEO_RANGE);
            // A little under the frame interval: an application drawing at 60 Hz has frames 16.7 ms apart give or take
            // the compositor's jitter, and with exactly 1/fps the early ones were skipped (54 of 60 pictures). Content
            // drawn at 120 Hz (ProMotion) still comes at most every second frame.
            config.setMinimumFrameInterval(CMTime::new(9, (fps.max(1) * 10) as i32));
            // No cursor in the picture: the viewers draw it from where it is (pointer.rs).
            config.setShowsCursor(false);
            config.setQueueDepth(4);
            config.setColorMatrix(objc2_core_graphics::kCGDisplayStreamYCbCrMatrix_ITU_R_709_2);
        }
        let stream = unsafe { SCStream::initWithFilter_configuration_delegate(SCStream::alloc(), &filter, &config, None) };
        let output = Output::new(shared.clone());
        let queue = DispatchQueue::new("dsh-screen.capture", None);
        unsafe { stream.addStreamOutput_type_sampleHandlerQueue_error(ProtocolObject::from_ref(&*output), SCStreamOutputType::Screen, Some(&queue)) }
            .map_err(|error| anyhow!("adding the capture output: {}", error.localizedDescription()))?;
        let started: Option<String> = wait(|sender| {
            let sender = Mutex::new(Some(sender));
            let block = RcBlock::new(move |error: *mut NSError| { if let Some(sender) = sender.lock().unwrap().take() { let _ = sender.send(error_text(error)); } });
            unsafe { stream.startCaptureWithCompletionHandler(Some(&block)) };
        })?;
        if let Some(error) = started { bail!("这台 Mac 不允许录制屏幕（系统设置 → 隐私与安全性 → 屏幕录制）：{error}") }
        // The stream, its output and queue stay for the life of the process.
        std::mem::forget((stream, output, queue, filter, config, content));
        Ok(Capture { shared, width, height, fps })
    }

    /// The pipeline's source for this capture.
    pub fn launch(&self) -> String {
        format!("appsrc name=sck is-live=true do-timestamp=true format=time caps=video/x-raw,format=NV12,width={},height={},framerate={}/1,colorimetry=bt709,pixel-aspect-ratio=1/1", self.width, self.height, self.fps)
    }

    /// Start feeding the pipeline's appsrc, and repeat the last frame while the screen is still.
    pub fn feed(&self, appsrc: gst_app::AppSrc) {
        appsrc.set_property("max-buffers", 2u64);
        appsrc.set_property_from_str("leaky-type", "downstream");
        *self.shared.appsrc.lock().unwrap() = Some(appsrc);
        let shared = self.shared.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_millis(100));
            let repeat = { let last = shared.last.lock().unwrap(); last.0.clone().filter(|_| last.1.elapsed() >= REPEAT_AFTER) };
            if let Some(buffer) = repeat { push(&shared, buffer.copy()) }
        });
    }
}
