//! One window drawn with wgpu: optional custom drawing (the remote picture) under an egui layer
//! (the toolbar).
use anyhow::{anyhow, Result};
use egui_wgpu::wgpu;
use egui_winit::winit::window::Window;
use std::sync::Arc;

pub struct Gfx {
    pub window: Arc<Window>,
    surface: wgpu::Surface<'static>,
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    pub config: wgpu::SurfaceConfiguration,
    pub egui: egui_winit::State,
    renderer: egui_wgpu::Renderer,
    pub backend: String,
}

/// Something drawn before egui in the same pass (into the whole surface).
pub trait Draw {
    fn prepare(&mut self, _device: &wgpu::Device, _queue: &wgpu::Queue) {}
    fn presented(&mut self) {}
    fn draw(&self, _pass: &mut wgpu::RenderPass<'static>, _size: (u32, u32)) {}
}

pub struct Blank;
impl Draw for Blank {}

/// The remote screen's present mode: mailbox (the newest picture at the next refresh, never waiting for one) where
/// the platform has it, else vsync. Immediate (AutoNoVsync's first choice) put a picture on the display mid-scan: what
/// moved sideways tore into steps, a maximized window on Windows the most. LINXIQ_VIEW_PRESENT (immediate, mailbox,
/// fifo) overrides it, to compare.
fn present_mode(low_latency: bool, available: &[wgpu::PresentMode]) -> wgpu::PresentMode {
    use wgpu::PresentMode::{AutoVsync, Fifo, Immediate, Mailbox};
    let asked = std::env::var("LINXIQ_VIEW_PRESENT").ok().and_then(|mode| match mode.as_str() {
        "immediate" => Some(Immediate), "mailbox" => Some(Mailbox), "fifo" => Some(Fifo), _ => None,
    });
    match asked {
        Some(mode) if available.contains(&mode) => mode,
        _ if low_latency && available.contains(&Mailbox) => Mailbox,
        _ => AutoVsync,
    }
}

impl Gfx {
    /// `low_latency`: the remote screen presents at once (mailbox) on the fast GPU; a form
    /// (the account window) waits for vsync on the power-saving one.
    pub fn new(window: Arc<Window>, ctx: egui::Context, low_latency: bool) -> Result<Self> {
        let mut descriptor = wgpu::InstanceDescriptor::new_without_display_handle_from_env();
        // Windows draws with Direct3D 12, else OpenGL. Vulkan only when asked for (WGPU_BACKEND): looking for Vulkan
        // adapters loads every installed Vulkan driver, and an old one (a 2015 Quadro driver) crashed the window at
        // once (0xC0000005) where Direct3D 12 and OpenGL drew fine.
        if cfg!(windows) && std::env::var_os("WGPU_BACKEND").is_none() {
            descriptor.backends = wgpu::Backends::DX12 | wgpu::Backends::GL;
        }
        let instance = wgpu::Instance::new(descriptor);
        let surface = instance.create_surface(window.clone())?;
        let open = |fallback: bool| -> Result<(wgpu::Adapter, (wgpu::Device, wgpu::Queue))> {
            let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
                power_preference: if low_latency { wgpu::PowerPreference::HighPerformance } else { wgpu::PowerPreference::LowPower },
                compatible_surface: Some(&surface),
                force_fallback_adapter: fallback,
                ..Default::default()
            }))?;
            let device = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor::default()))?;
            Ok((adapter, device))
        };
        // A computer without a working graphics driver (a fresh Windows on the basic display adapter, a remote
        // session) gets the software renderer (WARP) instead of no window at all.
        let (adapter, (device, queue)) = match open(false) {
            Ok(opened) => opened,
            Err(first) => match open(true) {
                Ok(opened) => { eprintln!("graphics: no usable GPU ({first:#}); using the software renderer"); opened }
                Err(second) => return Err(anyhow!("no usable graphics adapter: {first:#}; software renderer: {second:#}")),
            },
        };
        let info = adapter.get_info();
        eprintln!("graphics: {} ({:?}, {:?})", info.name, info.backend, info.device_type);
        let caps = surface.get_capabilities(&adapter);
        let format = caps.formats.iter().copied().find(|f| !f.is_srgb()).or(caps.formats.first().copied()).ok_or_else(|| anyhow!("no surface format"))?;
        let size = window.inner_size();
        let config = wgpu::SurfaceConfiguration {
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            format,
            width: size.width.max(1),
            height: size.height.max(1),
            present_mode: present_mode(low_latency, &caps.present_modes),
            desired_maximum_frame_latency: 1,
            alpha_mode: caps.alpha_modes[0],
            view_formats: vec![],
            color_space: Default::default(),
        };
        surface.configure(&device, &config);
        let renderer = egui_wgpu::Renderer::new(&device, format, egui_wgpu::RendererOptions::default());
        let egui = egui_winit::State::new(ctx, egui::ViewportId::ROOT, &window, Some(window.scale_factor() as f32), window.theme(), Some(device.limits().max_texture_dimension_2d as usize));
        let backend = format!("{:?}", adapter.get_info().backend);
        Ok(Gfx { window, surface, device, queue, config, egui, renderer, backend })
    }

    pub fn resize(&mut self, width: u32, height: u32) {
        if width == 0 || height == 0 { return }
        self.config.width = width;
        self.config.height = height;
        self.surface.configure(&self.device, &self.config);
    }

    /// Whether egui wants a frame for this window event. Never for RedrawRequested itself: egui reports
    /// it as wanting a repaint, and asking again there redraws without end (a GPU kept busy while idle).
    pub fn on_event(&mut self, event: &egui_winit::winit::event::WindowEvent) {
        let response = self.egui.on_window_event(&self.window, event);
        if response.repaint && !matches!(event, egui_winit::winit::event::WindowEvent::RedrawRequested) { self.window.request_redraw() }
    }

    /// After a frame: draw the next one right away only when egui asks for that (an animation, the spinner).
    pub fn follow(&self, repaint: Option<std::time::Duration>) {
        if repaint.is_some_and(|delay| delay.is_zero()) { self.window.request_redraw() }
    }

    /// Draw one frame. Returns how soon egui wants another one (None: not before the next event).
    pub fn render(&mut self, draw: &mut dyn Draw, mut ui: impl FnMut(&mut egui::Ui)) -> Option<std::time::Duration> {
        let raw = self.egui.take_egui_input(&self.window);
        let ctx = self.egui.egui_ctx().clone();
        let output = ctx.run_ui(raw, |root| ui(root));
        self.egui.handle_platform_output(&self.window, output.platform_output);
        let repaint = output.viewport_output.get(&egui::ViewportId::ROOT).map(|v| v.repaint_delay);
        let jobs = ctx.tessellate(output.shapes, output.pixels_per_point);
        // Font atlas and image changes apply whether or not this frame can be presented.
        let mut textures = output.textures_delta;
        for (id, deltas) in &textures.set { for delta in deltas.iter() { self.renderer.update_texture(&self.device, &self.queue, *id, delta) } }
        for id in &textures.free { self.renderer.free_texture(id) }
        textures.clear();
        let frame = match self.surface.get_current_texture() {
            wgpu::CurrentSurfaceTexture::Success(frame) | wgpu::CurrentSurfaceTexture::Suboptimal(frame) => frame,
            wgpu::CurrentSurfaceTexture::Outdated | wgpu::CurrentSurfaceTexture::Lost => { self.surface.configure(&self.device, &self.config); return Some(std::time::Duration::ZERO) }
            _ => return repaint,
        };
        let view = frame.texture.create_view(&wgpu::TextureViewDescriptor::default());
        let screen = egui_wgpu::ScreenDescriptor { size_in_pixels: [self.config.width, self.config.height], pixels_per_point: output.pixels_per_point };
        draw.prepare(&self.device, &self.queue);
        let mut encoder = self.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("frame") });
        let extra = self.renderer.update_buffers(&self.device, &self.queue, &mut encoder, &jobs, &screen);
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("frame"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view, resolve_target: None, depth_slice: None,
                    ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color { r: 0.07, g: 0.07, b: 0.08, a: 1.0 }), store: wgpu::StoreOp::Store },
                })],
                ..Default::default()
            }).forget_lifetime();
            draw.draw(&mut pass, (self.config.width, self.config.height));
            pass.set_viewport(0.0, 0.0, self.config.width as f32, self.config.height as f32, 0.0, 1.0);
            self.renderer.render(&mut pass, &jobs, &screen);
        }
        self.queue.submit(extra.into_iter().chain(std::iter::once(encoder.finish())));
        self.window.pre_present_notify();
        self.queue.present(frame);
        draw.presented();
        repaint
    }
}

/// linxiq's icon for a window's title bar and taskbar button (Windows; macOS shows the app's own icon).
pub fn window_icon() -> Option<egui_winit::winit::window::Icon> {
    let mut reader = png::Decoder::new(std::io::Cursor::new(include_bytes!("../../brand/generated/app-64.png"))).read_info().ok()?;
    let mut pixels = vec![0; reader.output_buffer_size()?];
    let info = reader.next_frame(&mut pixels).ok()?;
    if info.color_type != png::ColorType::Rgba || info.bit_depth != png::BitDepth::Eight { return None }
    pixels.truncate(info.buffer_size());
    egui_winit::winit::window::Icon::from_rgba(pixels, info.width, info.height).ok()
}

/// egui's built-in fonts have no Chinese: add the system's CJK font.
pub fn install_fonts(ctx: &egui::Context) {
    install_font_set(ctx, false);
}

pub fn install_panel_fonts(ctx: &egui::Context) {
    install_font_set(ctx, true);
}

fn install_font_set(ctx: &egui::Context, system_text: bool) {
    let candidates = [
        "/System/Library/Fonts/PingFang.ttc", "/System/Library/Fonts/STHeiti Medium.ttc", "/System/Library/Fonts/Hiragino Sans GB.ttc",
        "C:\\Windows\\Fonts\\msyh.ttc", "C:\\Windows\\Fonts\\msyh.ttf", "C:\\Windows\\Fonts\\simhei.ttf",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
    ];
    let mut fonts = egui::FontDefinitions::default();
    if let Some(bytes) = candidates.iter().find_map(|path| std::fs::read(path).ok()) {
        fonts.font_data.insert("cjk".into(), Arc::new(egui::FontData::from_owned(bytes)));
        for family in [egui::FontFamily::Proportional, egui::FontFamily::Monospace] {
            fonts.families.entry(family).or_default().push("cjk".into());
        }
    }
    if system_text {
        let paths = ["/System/Library/Fonts/Helvetica.ttc", "C:\\Windows\\Fonts\\segoeui.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"];
        if let Some(bytes) = paths.iter().find_map(|path| std::fs::read(path).ok()) {
            fonts.font_data.insert("system-ui".into(), Arc::new(egui::FontData::from_owned(bytes)));
            fonts.families.entry(egui::FontFamily::Proportional).or_default().insert(0, "system-ui".into());
        }
    }
    ctx.set_fonts(fonts);
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_window_icon_decodes() {
        assert!(super::window_icon().is_some());
    }
}
