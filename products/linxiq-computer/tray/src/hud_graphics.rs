//! Windows layered windows with premultiplied BGRA. GDI+ paints text and paths directly into
//! the reusable DIB. Transparent gaps let the actual desktop show through without capturing it.
//! The pixels reach the screen through DirectComposition (see [composed]).
use super::wide;
#[cfg(test)]
#[path = "hud_svg.rs"]
mod svg;
use crate::hud_layout::Plate;
use std::ptr::null_mut;
use windows_sys::Win32::Foundation::HWND;
use windows_sys::Win32::Graphics::{Gdi::*, GdiPlus as gp};
use windows_sys::Win32::UI::WindowsAndMessaging::{SetLayeredWindowAttributes, LWA_ALPHA, WS_EX_NOREDIRECTIONBITMAP};

/// Extended style a HUD window adds to WS_EX_LAYERED | WS_EX_TRANSPARENT: it draws through DirectComposition.
pub const COMPOSED: u32 = WS_EX_NOREDIRECTIONBITMAP;

/// Ready a HUD window made with [COMPOSED], right after it is made: a layered window needs its attributes before
/// SetWindowDisplayAffinity takes on Windows 10.
pub unsafe fn prepare(hwnd: HWND) {
    SetLayeredWindowAttributes(hwnd, 0, 255, LWA_ALPHA);
}

pub struct GraphicsRuntime(usize);
impl GraphicsRuntime {
    pub unsafe fn start() -> Option<Self> {
        let mut input: gp::GdiplusStartupInput = std::mem::zeroed();
        input.GdiplusVersion = 1;
        let mut token = 0;
        (gp::GdiplusStartup(&mut token, &input, null_mut()) == gp::Ok).then_some(Self(token))
    }
}
impl Drop for GraphicsRuntime {
    fn drop(&mut self) {
        unsafe {
            if self.0 != 0 {
                gp::GdiplusShutdown(self.0)
            }
        }
    }
}

pub struct Dib {
    dc: HDC,
    bitmap: HBITMAP,
    old: HGDIOBJ,
    bits: *mut u8,
    pub width: i32,
    pub height: i32,
}

impl Dib {
    pub unsafe fn new(width: i32, height: i32) -> Option<Self> {
        if width <= 0 || height <= 0 || i64::from(width) * i64::from(height) > 16_777_216 {
            return None;
        }
        let dc = CreateCompatibleDC(null_mut());
        if dc.is_null() {
            return None;
        }
        let mut info: BITMAPINFO = std::mem::zeroed();
        info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        info.bmiHeader.biWidth = width;
        info.bmiHeader.biHeight = -height;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB as _;
        let mut bits = null_mut();
        let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
        if bitmap.is_null() || bits.is_null() {
            if !bitmap.is_null() {
                DeleteObject(bitmap as _);
            }
            DeleteDC(dc);
            return None;
        }
        let old = SelectObject(dc, bitmap as _);
        if old.is_null() || old as isize == -1 {
            DeleteObject(bitmap as _);
            DeleteDC(dc);
            return None;
        }
        Some(Self { dc, bitmap, old, bits: bits.cast(), width, height })
    }

    pub fn pixels(&mut self) -> &mut [u8] {
        unsafe { std::slice::from_raw_parts_mut(self.bits, (self.width * self.height * 4) as usize) }
    }

    /// Show the pixels in `hwnd`, placed at (x, y) and sized to them, at `alpha`.
    pub unsafe fn present(&self, hwnd: HWND, x: i32, y: i32, alpha: u8) -> bool {
        GdiFlush();
        composed::present(hwnd, x, y, self.width, self.height, self.bits, alpha)
    }

    /// Only the opacity of what `hwnd` already shows (the edges' breathing): no pixels go to the GPU again. False
    /// when it shows nothing yet ([present] first).
    pub unsafe fn fade(&self, hwnd: HWND, alpha: u8) -> bool {
        composed::fade(hwnd, alpha)
    }
}

/// The HUD's windows show their pixels through DirectComposition, not UpdateLayeredWindow: Windows 10 cannot keep a
/// window drawn with UpdateLayeredWindow out of screen captures (SetWindowDisplayAffinity fails with error 8, and remote
/// desktops and the Agent's screenshots showed the HUD), while it can for a layered window with attributes
/// ([prepare]) that draws through DirectComposition ([COMPOSED]). Windows 11 takes either.
mod composed {
    use std::{cell::RefCell, collections::HashMap, ffi::c_void};
    use windows::core::Interface;
    use windows::Win32::Foundation::{HMODULE, HWND as Window, POINT};
    use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP};
    use windows::Win32::Graphics::Direct3D11::*;
    use windows::Win32::Graphics::DirectComposition::*;
    use windows::Win32::Graphics::Dxgi::Common::{DXGI_ALPHA_MODE_PREMULTIPLIED, DXGI_FORMAT_B8G8R8A8_UNORM};
    use windows::Win32::Graphics::Dxgi::{IDXGIAdapter, IDXGIDevice};
    use windows_sys::Win32::Foundation::{HWND, RECT};
    use windows_sys::Win32::UI::WindowsAndMessaging::*;

    struct Device {
        context: ID3D11DeviceContext,
        composition: IDCompositionDesktopDevice,
        _d3d: ID3D11Device,
    }
    /// One window's content: its own target and visual, and a surface the size of its pixels.
    struct Layer {
        token: usize,
        _target: IDCompositionTarget,
        visual: IDCompositionVisual2,
        surface: Option<(IDCompositionSurface, i32, i32)>,
    }
    thread_local! {
        // Per thread: the HUD and the pointer each present from their own.
        static DEVICE: RefCell<Option<Device>> = const { RefCell::new(None) };
        static LAYERS: RefCell<HashMap<usize, Layer>> = RefCell::new(HashMap::new());
    }
    static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(1);
    const PROP: &str = "LinxiqComposedLayer";

    unsafe fn device() -> windows::core::Result<Device> {
        let mut failure = None;
        for kind in [D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP] {
            let (mut d3d, mut context) = (None, None);
            match D3D11CreateDevice(None::<&IDXGIAdapter>, kind, HMODULE::default(), D3D11_CREATE_DEVICE_BGRA_SUPPORT, None,
                D3D11_SDK_VERSION, Some(&mut d3d), None, Some(&mut context)) {
                Ok(()) => {
                    let (Some(d3d), Some(context)) = (d3d, context) else { continue };
                    let dxgi: IDXGIDevice = d3d.cast()?;
                    let composition: IDCompositionDesktopDevice = DCompositionCreateDevice2(&dxgi)?;
                    return Ok(Device { context, composition, _d3d: d3d });
                }
                Err(error) => failure = Some(error),
            }
        }
        Err(failure.unwrap_or_else(windows::core::Error::empty))
    }

    unsafe fn draw(device: &Device, layers: &mut HashMap<usize, Layer>, hwnd: HWND, width: i32, height: i32, pixels: *const u8,
        alpha: u8) -> windows::core::Result<()> {
        let prop = super::wide(PROP);
        // Windows that are gone, or whose handle a new window took, give up their layer.
        layers.retain(|&window, layer| IsWindow(window as HWND) != 0 && GetPropW(window as HWND, prop.as_ptr()) as usize == layer.token);
        let layer = match layers.entry(hwnd as usize) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                let target = device.composition.CreateTargetForHwnd(Window(hwnd), false)?;
                let visual = device.composition.CreateVisual()?;
                target.SetRoot(&visual)?;
                let token = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                SetPropW(hwnd, prop.as_ptr(), token as _);
                entry.insert(Layer { token, _target: target, visual, surface: None })
            }
        };
        if layer.surface.as_ref().is_none_or(|(_, w, h)| (*w, *h) != (width, height)) {
            let surface = device.composition.CreateSurface(width as u32, height as u32, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_ALPHA_MODE_PREMULTIPLIED)?;
            layer.visual.SetContent(&surface)?;
            layer.surface = Some((surface, width, height));
        }
        let (surface, _, _) = layer.surface.as_ref().expect("surface made above");
        let mut offset = POINT::default();
        let texture: ID3D11Texture2D = surface.BeginDraw(None, &mut offset)?;
        let area = D3D11_BOX { left: offset.x as u32, top: offset.y as u32, front: 0, right: (offset.x + width) as u32, bottom: (offset.y + height) as u32, back: 1 };
        device.context.UpdateSubresource(&texture, 0, Some(&area), pixels as *const c_void, width as u32 * 4, 0);
        surface.EndDraw()?;
        layer.visual.cast::<IDCompositionVisual3>()?.SetOpacity2(f32::from(alpha) / 255.0)?;
        device.composition.Commit()
    }

    /// The opacity of `hwnd`'s layer alone, its pixels as they are.
    pub unsafe fn fade(hwnd: HWND, alpha: u8) -> bool {
        DEVICE.with(|slot| {
            let slot = slot.borrow();
            let Some(device) = slot.as_ref() else { return false };
            LAYERS.with(|layers| {
                let layers = layers.borrow();
                let Some(layer) = layers.get(&(hwnd as usize)).filter(|layer| layer.surface.is_some()) else { return false };
                let Ok(visual) = layer.visual.cast::<IDCompositionVisual3>() else { return false };
                visual.SetOpacity2(f32::from(alpha) / 255.0).is_ok() && device.composition.Commit().is_ok()
            })
        })
    }

    /// Show `pixels` (premultiplied BGRA, top-down, `width`×`height`) in `hwnd`, moved to (x, y) and sized to them.
    pub unsafe fn present(hwnd: HWND, x: i32, y: i32, width: i32, height: i32, pixels: *const u8, alpha: u8) -> bool {
        if hwnd.is_null() || pixels.is_null() || width <= 0 || height <= 0 { return false }
        let drawn = DEVICE.with(|slot| {
            let mut slot = slot.borrow_mut();
            if slot.is_none() { *slot = device().ok(); }
            let Some(device) = slot.as_ref() else { return false };
            let drawn = LAYERS.with(|layers| draw(device, &mut layers.borrow_mut(), hwnd, width, height, pixels, alpha));
            if drawn.is_err() {
                // A lost device (a driver update, a GPU reset) is made again for the next frame.
                *slot = None;
                LAYERS.with(|layers| layers.borrow_mut().clear());
            }
            drawn.is_ok()
        });
        if !drawn { return false }
        let mut rect: RECT = std::mem::zeroed();
        GetWindowRect(hwnd, &mut rect);
        if (rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top) != (x, y, width, height) {
            SetWindowPos(hwnd, std::ptr::null_mut(), x, y, width, height, SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER);
        }
        true
    }
}
impl Drop for Dib {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.dc, self.old);
            DeleteObject(self.bitmap as _);
            DeleteDC(self.dc);
        }
    }
}

pub const ICE: u32 = 0xff9aeeff;
pub const CYAN: u32 = 0xff53d7f1;
pub const AMBER: u32 = 0xffffb44f;
pub const CORAL: u32 = 0xffff916f;
pub const WHITE: u32 = 0xfff0f8fc;
pub const SOFT: u32 = 0xffb6cad5;
pub const MUTED: u32 = 0xff89a1ad;
const INK: u32 = 0xff112639;

pub fn opacity(rgb: u32, a: u8) -> u32 {
    (rgb & 0x00ff_ffff) | (u32::from(a) << 24)
}
pub fn operator_color(c: [u8; 3]) -> u32 {
    u32::from_be_bytes([255, c[0], c[1], c[2]])
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Type {
    Brand,
    Button,
    Body,
    Caption,
}

pub struct Surface {
    pub dib: Dib,
    pub scale: f32,
    bitmap: *mut gp::GpBitmap,
    graphics: *mut gp::GpGraphics,
    pen: *mut gp::GpPen,
    brush: *mut gp::GpSolidFill,
    format: *mut gp::GpStringFormat,
    fonts: Vec<(Type, *mut gp::GpFont)>,
    base: Vec<u8>,
    #[cfg(test)]
    drawing: svg::Drawing,
}

impl Surface {
    pub unsafe fn new(width: i32, height: i32, scale: f32) -> Option<Self> {
        let dib = Dib::new(width, height)?;
        let mut layer = Self {
            dib,
            scale,
            bitmap: null_mut(),
            graphics: null_mut(),
            pen: null_mut(),
            brush: null_mut(),
            format: null_mut(),
            fonts: Vec::new(),
            base: Vec::new(),
            #[cfg(test)]
            drawing: svg::Drawing::default(),
        };
        // PixelFormat32bppPARGB, as specified by gdipluspixelformats.h.
        let pargb =
            (11 | (32 << 8) | gp::PixelFormatAlpha | gp::PixelFormatPAlpha | gp::PixelFormatGDI) as i32;
        if gp::GdipCreateBitmapFromScan0(width, height, width * 4, pargb, layer.dib.bits, &mut layer.bitmap)
            != gp::Ok
            || gp::GdipGetImageGraphicsContext(layer.bitmap.cast(), &mut layer.graphics) != gp::Ok
            || gp::GdipCreatePen1(WHITE, 1.0, gp::UnitWorld, &mut layer.pen) != gp::Ok
            || gp::GdipCreateSolidFill(WHITE, &mut layer.brush) != gp::Ok
            || gp::GdipCreateStringFormat(gp::StringFormatFlagsNoWrap, 0, &mut layer.format) != gp::Ok
        {
            return None;
        }
        gp::GdipSetPageUnit(layer.graphics, gp::UnitPixel);
        gp::GdipScaleWorldTransform(layer.graphics, scale, scale, gp::MatrixOrderPrepend);
        gp::GdipSetSmoothingMode(layer.graphics, gp::SmoothingModeAntiAlias);
        gp::GdipSetTextRenderingHint(layer.graphics, gp::TextRenderingHintAntiAliasGridFit);
        gp::GdipSetStringFormatTrimming(layer.format, gp::StringTrimmingEllipsisCharacter);
        gp::GdipSetStringFormatLineAlign(layer.format, gp::StringAlignmentCenter);
        Some(layer)
    }

    pub fn width(&self) -> f32 {
        self.dib.width as f32 / self.scale
    }
    pub fn height(&self) -> f32 {
        self.dib.height as f32 / self.scale
    }
    pub fn clear(&mut self) {
        #[cfg(test)]
        self.drawing.clear();
        unsafe {
            gp::GdipGraphicsClear(self.graphics, 0);
        }
    }
    fn flush(&self) {
        unsafe {
            gp::GdipFlush(self.graphics, gp::FlushIntentionSync);
        }
    }
    #[cfg(test)]
    pub fn pixels(&mut self) -> &[u8] {
        self.flush();
        self.dib.pixels()
    }
    #[cfg(test)]
    pub fn svg(&self) -> String {
        self.drawing.document(self.width(), self.height(), self.scale)
    }

    /// Cache the text and stationary lines; active frames only add a short sweep or a pulse.
    pub fn remember(&mut self) {
        #[cfg(test)]
        self.drawing.remember();
        self.flush();
        self.base.clear();
        self.base.extend_from_slice(self.dib.pixels());
    }
    pub fn restore(&mut self) {
        #[cfg(test)]
        self.drawing.restore();
        self.flush();
        if !self.base.is_empty() {
            self.dib.pixels().copy_from_slice(&self.base);
        }
    }
    pub unsafe fn present(&self, hwnd: HWND, x: i32, y: i32, alpha: u8) -> bool {
        self.flush();
        self.dib.present(hwnd, x, y, alpha)
    }

    fn stroke(&self, color: u32, width: f32) {
        unsafe {
            gp::GdipSetPenColor(self.pen, color);
            gp::GdipSetPenWidth(self.pen, width);
        }
    }
    fn fill(&self, color: u32) -> *mut gp::GpBrush {
        unsafe {
            gp::GdipSetSolidFillColor(self.brush, color);
        }
        self.brush.cast()
    }
    pub fn line(&self, points: &[(f32, f32)], color: u32, width: f32) {
        #[cfg(test)]
        self.drawing.line(points, color, width);
        self.stroke(color, width);
        for pair in points.windows(2) {
            unsafe {
                gp::GdipDrawLine(self.graphics, self.pen, pair[0].0, pair[0].1, pair[1].0, pair[1].1);
            }
        }
    }
    pub fn arc(&self, center: (f32, f32), radius: f32, start: f32, degrees: f32, color: u32, width: f32) {
        #[cfg(test)]
        self.drawing.arc(center, radius, start, degrees, color, width);
        self.stroke(color, width);
        unsafe {
            gp::GdipDrawArc(
                self.graphics,
                self.pen,
                center.0 - radius,
                center.1 - radius,
                radius * 2.0,
                radius * 2.0,
                start,
                degrees,
            );
        }
    }
    pub fn dot(&self, x: f32, y: f32, radius: f32, color: u32) {
        #[cfg(test)]
        self.drawing.dot(x, y, radius, color);
        unsafe {
            gp::GdipFillEllipse(
                self.graphics,
                self.fill(color),
                x - radius,
                y - radius,
                radius * 2.0,
                radius * 2.0,
            );
        }
    }
    pub fn polygon<const N: usize>(&self, points: [(f32, f32); N], fill: u32, edge: u32, weight: f32) {
        self.shape(&points, fill, edge, weight);
    }

    fn shape(&self, points: &[(f32, f32)], fill: u32, edge: u32, weight: f32) {
        #[cfg(test)]
        self.drawing.polygon(points, fill, edge, weight);
        let points: Vec<gp::PointF> = points.iter().map(|&(x, y)| gp::PointF { X: x, Y: y }).collect();
        unsafe {
            gp::GdipFillPolygon2(self.graphics, self.fill(fill), points.as_ptr(), points.len() as i32);
            if weight > 0.0 && edge >> 24 != 0 {
                self.stroke(edge, weight);
                gp::GdipDrawPolygon(self.graphics, self.pen, points.as_ptr(), points.len() as i32);
            }
        }
    }

    /// A rounded rectangle (a pill when `radius` is half its height), filled and edged: the minimal HUD.
    pub fn rounded(&self, r: Plate, radius: f32, fill: u32, edge: u32, weight: f32) {
        let radius = radius.min(r.w / 2.0).min(r.h / 2.0).max(0.0);
        let corners = [(r.x + r.w - radius, r.y + radius, -90.0_f32), (r.x + r.w - radius, r.y + r.h - radius, 0.0),
            (r.x + radius, r.y + r.h - radius, 90.0), (r.x + radius, r.y + radius, 180.0)];
        let points: Vec<(f32, f32)> = corners.iter().flat_map(|&(cx, cy, start)| (0..=8).map(move |i| {
            let angle = (start + i as f32 * 90.0 / 8.0).to_radians();
            (cx + radius * angle.cos(), cy + radius * angle.sin())
        })).collect();
        self.shape(&points, fill, edge, weight);
    }
    /// Nearly transparent backing for a WebView2 visual in a per-pixel-alpha window.
    pub fn web_backdrop(&self, p: Plate) {
        self.polygon([(p.x, p.y), (p.x + p.w, p.y), (p.x + p.w, p.y + p.h), (p.x, p.y + p.h)],
            0x01000000, 0x01000000, 1.0);
    }

    pub fn plate(&self, r: Plate, tint: u32, strength: u8, fill_alpha: u8) {
        let b = r.bevel();
        let (l, t, right, bottom) = (r.x, r.y, r.x + r.w, r.y + r.h);
        let corners = [(l + b, t), (right, t), (right - b, bottom), (l, bottom)];
        // The dark keyline keeps the hairline readable on light windows.
        self.polygon(corners, opacity(INK, fill_alpha), opacity(INK, 172), 2.8);
        self.line(
            &[corners[0], corners[1], corners[2], corners[3], corners[0]],
            opacity(tint, strength),
            1.0,
        );
        self.line(
            &[(l + b, t + 1.0), (l + b + (r.w * 0.22).min(27.0), t + 1.0)],
            opacity(WHITE, strength / 2),
            1.0,
        );
    }

    fn font(&mut self, style: Type) -> *mut gp::GpFont {
        if let Some((_, font)) = self.fonts.iter().find(|(kind, _)| *kind == style) {
            return *font;
        }
        let (family, height, flags) = match style {
            Type::Brand => ("Segoe UI", 18.0, gp::FontStyleBoldItalic),
            Type::Body => ("Microsoft YaHei UI", 13.0, gp::FontStyleRegular),
            Type::Button => ("Microsoft YaHei UI", 14.0, gp::FontStyleBold),
            Type::Caption => ("Microsoft YaHei UI", 11.0, gp::FontStyleRegular),
        };
        unsafe {
            let mut native = null_mut();
            if gp::GdipCreateFontFamilyFromName(wide(family).as_ptr(), null_mut(), &mut native) != gp::Ok
                && gp::GdipGetGenericFontFamilySansSerif(&mut native) != gp::Ok
            {
                return null_mut();
            }
            let mut font = null_mut();
            gp::GdipCreateFont(native, height, flags, gp::UnitPixel, &mut font);
            gp::GdipDeleteFontFamily(native);
            self.fonts.push((style, font));
            font
        }
    }

    pub fn label(&mut self, value: &str, r: Plate, style: Type, color: u32, centered: bool) {
        if value.is_empty() || r.w <= 0.0 {
            return;
        }
        let font = self.font(style);
        if font.is_null() {
            return;
        }
        let units: Vec<u16> = value.encode_utf16().collect();
        #[cfg(test)]
        self.drawing.label(value, r, style, color, centered);
        let mut rect = gp::RectF { X: r.x, Y: r.y + 1.0, Width: r.w, Height: r.h };
        unsafe {
            gp::GdipSetStringFormatAlign(
                self.format,
                if centered { gp::StringAlignmentCenter } else { gp::StringAlignmentNear },
            );
            gp::GdipDrawString(
                self.graphics,
                units.as_ptr(),
                units.len() as i32,
                font,
                &rect,
                self.format,
                self.fill(0xb007121b),
            );
            rect.Y -= 1.0;
            gp::GdipDrawString(
                self.graphics,
                units.as_ptr(),
                units.len() as i32,
                font,
                &rect,
                self.format,
                self.fill(color),
            );
        }
    }
}

impl Drop for Surface {
    fn drop(&mut self) {
        unsafe {
            for (_, font) in self.fonts.drain(..) {
                if !font.is_null() {
                    gp::GdipDeleteFont(font);
                }
            }
            if !self.format.is_null() {
                gp::GdipDeleteStringFormat(self.format);
            }
            if !self.pen.is_null() {
                gp::GdipDeletePen(self.pen);
            }
            if !self.brush.is_null() {
                gp::GdipDeleteBrush(self.brush.cast());
            }
            if !self.graphics.is_null() {
                gp::GdipDeleteGraphics(self.graphics);
            }
            if !self.bitmap.is_null() {
                gp::GdipDisposeImage(self.bitmap.cast());
            }
        }
    }
}

#[cfg(test)]
mod composed_tests {
    use super::*;
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::WindowsAndMessaging::*;

    /// The HUD's glow and bar windows keep out of screen captures on Windows 10 too, where a window drawn with
    /// UpdateLayeredWindow could not (SetWindowDisplayAffinity failed, error 8).
    #[test]
    fn a_composed_hud_window_shows_its_pixels_where_asked_and_keeps_out_of_captures() {
        unsafe {
            let instance = GetModuleHandleW(std::ptr::null());
            let class = wide("LinxiqComposedTest");
            let mut definition: WNDCLASSW = std::mem::zeroed();
            definition.lpfnWndProc = Some(DefWindowProcW);
            definition.hInstance = instance;
            definition.lpszClassName = class.as_ptr();
            RegisterClassW(&definition);
            let style = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | COMPOSED;
            let window = CreateWindowExW(style, class.as_ptr(), std::ptr::null(), WS_POPUP, 0, 0, 1, 1, null_mut(), null_mut(), instance, std::ptr::null());
            assert!(!window.is_null());
            prepare(window);
            let mut dib = Dib::new(120, 40).unwrap();
            for pixel in dib.pixels().chunks_exact_mut(4) { pixel.copy_from_slice(&[0x40, 0x30, 0x00, 0x80]); }
            assert!(dib.present(window, -30_000, -30_000, 200));
            // Presented again at another alpha and place: the same layer, moved.
            assert!(dib.present(window, -29_000, -30_000, 90));
            let mut rect: RECT = std::mem::zeroed();
            GetWindowRect(window, &mut rect);
            assert_eq!((rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top), (-29_000, -30_000, 120, 40));
            assert_ne!(SetWindowDisplayAffinity(window, 0x11), 0, "excluding the window from captures failed: {}",
                windows_sys::Win32::Foundation::GetLastError());
            let mut affinity = 0;
            GetWindowDisplayAffinity(window, &mut affinity);
            assert_eq!(affinity, 0x11);
            ShowWindow(window, SW_SHOWNOACTIVATE);
            assert!(dib.present(window, -29_000, -30_000, 255));
            DestroyWindow(window);
            // A new window that happens to get the same handle gets a layer of its own.
            let again = CreateWindowExW(style, class.as_ptr(), std::ptr::null(), WS_POPUP, 0, 0, 1, 1, null_mut(), null_mut(), instance, std::ptr::null());
            prepare(again);
            assert!(dib.present(again, -30_000, -29_000, 255));
            DestroyWindow(again);
        }
    }

    /// What a screen capture reads at (x, y), as 0xRRGGBB.
    unsafe fn captured(x: i32, y: i32) -> u32 {
        let screen = GetDC(null_mut());
        let memory = CreateCompatibleDC(screen);
        let bitmap = CreateCompatibleBitmap(screen, 1, 1);
        let old = SelectObject(memory, bitmap as _);
        BitBlt(memory, 0, 0, 1, 1, screen, x, y, SRCCOPY | CAPTUREBLT);
        let color = GetPixel(memory, 0, 0);
        SelectObject(memory, old);
        DeleteObject(bitmap as _);
        DeleteDC(memory);
        ReleaseDC(null_mut(), screen);
        ((color & 0xff) << 16) | (color & 0xff00) | ((color >> 16) & 0xff)
    }

    /// On the signed-in desktop: the window's pixels are on screen (in a capture while allowed there), and gone from
    /// captures once excluded. Briefly shows a magenta square in the top left corner.
    #[test]
    #[ignore = "requires a signed-in Windows desktop; shows a square on screen for a moment"]
    fn a_composed_window_is_drawn_and_its_exclusion_from_captures_takes() {
        unsafe {
            let instance = GetModuleHandleW(std::ptr::null());
            let class = wide("LinxiqComposedCaptureTest");
            let mut definition: WNDCLASSW = std::mem::zeroed();
            definition.lpfnWndProc = Some(DefWindowProcW);
            definition.hInstance = instance;
            definition.lpszClassName = class.as_ptr();
            RegisterClassW(&definition);
            let style = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | COMPOSED;
            let window = CreateWindowExW(style, class.as_ptr(), std::ptr::null(), WS_POPUP, 0, 0, 1, 1, null_mut(), null_mut(), instance, std::ptr::null());
            prepare(window);
            let mut dib = Dib::new(80, 80).unwrap();
            for pixel in dib.pixels().chunks_exact_mut(4) { pixel.copy_from_slice(&[0xff, 0x00, 0xff, 0xff]); }
            let (x, y) = (120, 120);
            let before = captured(x + 40, y + 40);
            assert!(dib.present(window, x, y, 255));
            SetWindowDisplayAffinity(window, 0);
            ShowWindow(window, SW_SHOWNOACTIVATE);
            let settle = || { for _ in 0..10 { windows_sys::Win32::Graphics::Dwm::DwmFlush(); } std::thread::sleep(std::time::Duration::from_millis(150)); };
            settle();
            let drawn = captured(x + 40, y + 40);
            assert_ne!(SetWindowDisplayAffinity(window, 0x11), 0, "exclusion refused: {}", windows_sys::Win32::Foundation::GetLastError());
            settle();
            let excluded = captured(x + 40, y + 40);
            DestroyWindow(window);
            eprintln!("before {before:06x}, drawn {drawn:06x}, excluded {excluded:06x}");
            assert_eq!(drawn, 0xff00ff, "the window's pixels are not on screen");
            assert_ne!(excluded, 0xff00ff, "the window still shows in captures");
        }
    }
}
