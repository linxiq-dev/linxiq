//! The remote picture: decoded NV12 frames uploaded as two textures (Y, interleaved UV) and
//! converted to RGB in the shader (BT.709, limited range, as dsh-screen encodes), placed in the
//! window as the 屏幕 menu says (fit, one to one, or stretched). Only the part inside the window is
//! drawn: the viewport is clipped to it and the texture coordinates follow (a uniform).
use crate::gfx::Draw;
use crate::prefs::Scale;
use egui_wgpu::wgpu;
use gst_video::VideoFrameExt;

/// Keep the decoder buffer mapped until the upload or screenshot has read its NV12 planes.
pub struct Frame {
    pub width: u32,
    pub height: u32,
    mapped: gst_video::VideoFrame<gst_video::video_frame::Readable>,
    pub y_stride: u32,
    pub uv_stride: u32,
}

impl Frame {
    pub fn map(buffer: gst::Buffer, info: &gst_video::VideoInfo) -> Option<Self> {
        let mapped = gst_video::VideoFrame::from_buffer_readable(buffer, info).ok()?;
        let (width, height) = (mapped.width(), mapped.height());
        let stride = |plane: usize, row_bytes: u32, rows: u32| -> Option<u32> {
            let stride = u32::try_from(*mapped.plane_stride().get(plane)?).ok()?;
            let len = stride.checked_mul(rows)? as usize;
            (stride >= row_bytes && mapped.plane_data(plane as u32).ok()?.len() >= len).then_some(stride)
        };
        let y_stride = stride(0, width, height)?;
        let uv_stride = stride(1, width.div_ceil(2).checked_mul(2)?, height.div_ceil(2))?;
        Some(Frame { width, height, mapped, y_stride, uv_stride })
    }

    fn plane(&self, index: u32) -> &[u8] {
        self.mapped.plane_data(index).expect("validated NV12 plane")
    }


    /// The frame as RGB (8 bits a channel), for a screenshot.
    pub fn rgb(&self) -> Vec<u8> {
        let (w, h) = (self.width as usize, self.height as usize);
        let mut out = Vec::with_capacity(w * h * 3);
        let (luma, chroma) = (self.plane(0), self.plane(1));
        for row in 0..h {
            for col in 0..w {
                let y = (luma[row * self.y_stride as usize + col] as f32 - 16.0) * 1.1644;
                let at = (row / 2) * self.uv_stride as usize + (col / 2) * 2;
                let (u, v) = (chroma[at] as f32 - 128.0, chroma[at + 1] as f32 - 128.0);
                out.push((y + 1.7927 * v).clamp(0.0, 255.0) as u8);
                out.push((y - 0.2132 * u - 0.5329 * v).clamp(0.0, 255.0) as u8);
                out.push((y + 2.1124 * u).clamp(0.0, 255.0) as u8);
            }
        }
        out
    }
}

const SHADER: &str = r#"
struct Out { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> };
@group(0) @binding(3) var<uniform> crop: vec4<f32>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> Out {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var o: Out;
  o.pos = vec4(p[i], 0.0, 1.0);
  o.uv = crop.xy + vec2((p[i].x + 1.0) * 0.5, (1.0 - p[i].y) * 0.5) * crop.zw;
  return o;
}
@group(0) @binding(0) var ty: texture_2d<f32>;
@group(0) @binding(1) var tuv: texture_2d<f32>;
@group(0) @binding(2) var s: sampler;
@fragment fn fs(i: Out) -> @location(0) vec4<f32> {
  let y = (textureSample(ty, s, i.uv).r - 0.0627) * 1.1644;
  let c = textureSample(tuv, s, i.uv).rg - vec2(0.5, 0.5);
  let r = y + 1.7927 * c.y;
  let g = y - 0.2132 * c.x - 0.5329 * c.y;
  let b = y + 2.1124 * c.x;
  return vec4(clamp(vec3(r, g, b), vec3(0.0), vec3(1.0)), 1.0);
}
"#;

struct Planes { y: wgpu::Texture, uv: wgpu::Texture, bind: wgpu::BindGroup, width: u32, height: u32 }

pub struct Video {
    pipeline: wgpu::RenderPipeline,
    layout: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
    crop: wgpu::Buffer,
    planes: Option<Planes>,
    pub pending: Option<Frame>,
    uploaded: bool,
    pub submitted: u64,
    pub upload_ns: u64,
    /// The last frame shown (a screenshot saves it).
    pub last: Option<Frame>,
    /// Where the whole picture is, in physical pixels: x, y, width, height (beyond the window when one to one).
    pub rect: Option<(f32, f32, f32, f32)>,
    pub scale: Scale,
    /// One to one: which part shows when the picture is larger than the window, 0–1 each way (the pointer's place).
    pub pan: (f32, f32),
    pub top_inset: u32,
    window: (u32, u32),
    /// The visible part: the viewport and its texture coordinates (offset, size).
    visible: Option<((f32, f32, f32, f32), [f32; 4])>,
}

impl Video {
    pub fn new(device: &wgpu::Device, format: wgpu::TextureFormat) -> Self {
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("nv12"), source: wgpu::ShaderSource::Wgsl(SHADER.into()) });
        let texture = |binding| wgpu::BindGroupLayoutEntry { binding, visibility: wgpu::ShaderStages::FRAGMENT, count: None,
            ty: wgpu::BindingType::Texture { multisampled: false, sample_type: wgpu::TextureSampleType::Float { filterable: true }, view_dimension: wgpu::TextureViewDimension::D2 } };
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor { label: Some("nv12"), entries: &[
            texture(0), texture(1),
            wgpu::BindGroupLayoutEntry { binding: 2, visibility: wgpu::ShaderStages::FRAGMENT, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None },
            wgpu::BindGroupLayoutEntry { binding: 3, visibility: wgpu::ShaderStages::VERTEX, count: None,
                ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None } },
        ] });
        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: Some("nv12"), bind_group_layouts: &[Some(&layout)], immediate_size: 0 });
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("nv12"),
            layout: Some(&pipeline_layout),
            vertex: wgpu::VertexState { module: &module, entry_point: Some("vs"), buffers: &[], compilation_options: Default::default() },
            fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some("fs"), targets: &[Some(wgpu::ColorTargetState { format, blend: None, write_mask: wgpu::ColorWrites::ALL })], compilation_options: Default::default() }),
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            multiview_mask: None,
            cache: None,
        });
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor { mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, ..Default::default() });
        let crop = device.create_buffer(&wgpu::BufferDescriptor { label: Some("crop"), size: 16, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        Video { pipeline, layout, sampler, crop, planes: None, pending: None, uploaded: false, submitted: 0, upload_ns: 0, last: None, rect: None, scale: Scale::Fit, pan: (0.5, 0.5), top_inset: 0, window: (1, 1), visible: None }
    }

    pub fn size(&self) -> Option<(u32, u32)> { self.pending.as_ref().map(|f| (f.width, f.height)).or_else(|| self.planes.as_ref().map(|p| (p.width, p.height))) }

    /// Place the picture in a window of this size, as the scaling says.
    pub fn fit(&mut self, window: (u32, u32)) {
        self.window = (window.0.max(1), window.1.max(1));
        let top = self.top_inset.min(self.window.1 - 1) as f32;
        let (w, bottom) = (self.window.0 as f32, self.window.1 as f32);
        self.rect = self.size().map(|frame| picture_rect(frame, (w, bottom - top), top, self.scale, self.pan));
        self.visible = self.rect.and_then(|(x, y, rw, rh)| {
            let (left, top, right, bottom) = (x.max(0.0), y.max(top), (x + rw).min(w), (y + rh).min(bottom));
            (right > left && bottom > top && rw > 0.0 && rh > 0.0).then(|| ((left, top, right - left, bottom - top), [(left - x) / rw, (top - y) / rh, (right - left) / rw, (bottom - top) / rh]))
        });
    }
}

fn picture_rect(frame: (u32, u32), viewport: (f32, f32), top: f32, scale: Scale, pan: (f32, f32)) -> (f32, f32, f32, f32) {
    let (w, h) = viewport;
    let (vw, vh) = (frame.0 as f32, frame.1 as f32);
    match scale {
        Scale::Fit => {
            let scale = (w / vw).min(h / vh);
            let (dw, dh) = ((vw * scale).round(), (vh * scale).round());
            (((w - dw) / 2.0).floor(), top + ((h - dh) / 2.0).floor(), dw, dh)
        }
        Scale::Stretch => (0.0, top, w, h),
        Scale::Original => {
            let place = |window: f32, picture: f32, pan: f32| {
                if picture <= window { ((window - picture) / 2.0).floor() }
                else { -((picture - window) * pan.clamp(0.0, 1.0)).round() }
            };
            (place(w, vw, pan.0), top + place(h, vh, pan.1), vw, vh)
        }
    }
}

impl Draw for Video {
    fn prepare(&mut self, device: &wgpu::Device, queue: &wgpu::Queue) {
        if let Some((_, crop)) = self.visible { queue.write_buffer(&self.crop, 0, &crop.iter().flat_map(|v| v.to_le_bytes()).collect::<Vec<u8>>()) }
        let Some(frame) = self.pending.take() else { return };
        if self.planes.as_ref().map(|p| (p.width, p.height)) != Some((frame.width, frame.height)) {
            let make = |w, h, format| device.create_texture(&wgpu::TextureDescriptor {
                label: Some("plane"), size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 }, mip_level_count: 1, sample_count: 1,
                dimension: wgpu::TextureDimension::D2, format, usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST, view_formats: &[],
            });
            let y = make(frame.width, frame.height, wgpu::TextureFormat::R8Unorm);
            let uv = make(frame.width.div_ceil(2), frame.height.div_ceil(2), wgpu::TextureFormat::Rg8Unorm);
            let bind = device.create_bind_group(&wgpu::BindGroupDescriptor { label: Some("nv12"), layout: &self.layout, entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&y.create_view(&Default::default())) },
                wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(&uv.create_view(&Default::default())) },
                wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::Sampler(&self.sampler) },
                wgpu::BindGroupEntry { binding: 3, resource: self.crop.as_entire_binding() },
            ] });
            self.planes = Some(Planes { y, uv, bind, width: frame.width, height: frame.height });
        }
        let planes = self.planes.as_ref().unwrap();
        let write = |texture: &wgpu::Texture, data: &[u8], stride: u32, w: u32, h: u32| queue.write_texture(
            wgpu::TexelCopyTextureInfo { texture, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
            data, wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(stride), rows_per_image: Some(h) },
            wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 });
        let start = std::time::Instant::now();
        write(&planes.y, frame.plane(0), frame.y_stride, frame.width, frame.height);
        write(&planes.uv, frame.plane(1), frame.uv_stride, frame.width.div_ceil(2), frame.height.div_ceil(2));
        self.upload_ns += start.elapsed().as_nanos() as u64;
        self.uploaded = true;
        self.last = Some(frame);
    }

    fn presented(&mut self) {
        if std::mem::take(&mut self.uploaded) && self.visible.is_some() { self.submitted += 1 }
    }

    fn draw(&self, pass: &mut wgpu::RenderPass<'static>, _size: (u32, u32)) {
        let (Some(planes), Some(((x, y, w, h), _))) = (&self.planes, self.visible) else { return };
        pass.set_viewport(x, y, w, h, 0.0, 1.0);
        pass.set_pipeline(&self.pipeline);
        pass.set_bind_group(0, &planes.bind, &[]);
        pass.draw(0..3, 0..1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn toolbar_reserves_space_without_distorting_or_rescaling_one_to_one() {
        let frame = (1920, 1080);
        let pan = (0.0, 0.0);
        assert_eq!(picture_rect(frame, (800.0, 556.0), 44.0, Scale::Fit, pan), (0.0, 97.0, 800.0, 450.0));
        assert_eq!(picture_rect(frame, (800.0, 556.0), 44.0, Scale::Original, pan), (0.0, 44.0, 1920.0, 1080.0));
        assert_eq!(picture_rect(frame, (800.0, 600.0), 0.0, Scale::Original, pan), (0.0, 0.0, 1920.0, 1080.0));
    }

    #[test]
    fn mapped_nv12_keeps_padded_planes_alive_for_a_screenshot() {
        gst::init().unwrap();
        let info = gst_video::VideoInfo::builder(gst_video::VideoFormat::Nv12, 6, 4).build().unwrap();
        let mut buffer = gst::Buffer::with_size(info.size()).unwrap();
        {
            let mut bytes = buffer.get_mut().unwrap().map_writable().unwrap();
            bytes.fill(128);
            for row in 0..4 {
                let at = info.offset()[0] + row * info.stride()[0] as usize;
                bytes[at..at + 6].fill(if row % 2 == 0 { 16 } else { 235 });
            }
        }
        let frame = Frame::map(buffer, &info).unwrap();
        assert!(frame.y_stride > frame.width);
        let rgb = frame.rgb();
        for (row, pixels) in rgb.chunks_exact(6 * 3).enumerate() {
            assert!(pixels.iter().all(|&v| if row % 2 == 0 { v == 0 } else { v >= 254 }));
        }
    }
}
