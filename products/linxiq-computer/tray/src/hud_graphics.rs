//! Windows layered windows with premultiplied BGRA. GDI+ paints text and paths directly into
//! the reusable DIB. Transparent gaps let the actual desktop show through without capturing it.
use super::wide;
#[cfg(test)]
#[path = "hud_svg.rs"]
mod svg;
use crate::hud_layout::Plate;
use std::ptr::null_mut;
use windows_sys::Win32::Foundation::{HWND, POINT, SIZE};
use windows_sys::Win32::Graphics::{Gdi::*, GdiPlus as gp};
use windows_sys::Win32::UI::WindowsAndMessaging::{UpdateLayeredWindow, ULW_ALPHA};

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

    pub unsafe fn present(&self, hwnd: HWND, x: i32, y: i32, alpha: u8) -> bool {
        let at = POINT { x, y };
        let origin = POINT { x: 0, y: 0 };
        let size = SIZE { cx: self.width, cy: self.height };
        let blend = BLENDFUNCTION {
            BlendOp: AC_SRC_OVER as u8,
            BlendFlags: 0,
            SourceConstantAlpha: alpha,
            AlphaFormat: AC_SRC_ALPHA as u8,
        };
        UpdateLayeredWindow(hwnd, null_mut(), &at, &size, self.dc, &origin, 0, &blend, ULW_ALPHA) != 0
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
    Heading,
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
        #[cfg(test)]
        self.drawing.polygon(&points, fill, edge, weight);
        let points = points.map(|(x, y)| gp::PointF { X: x, Y: y });
        unsafe {
            gp::GdipFillPolygon2(self.graphics, self.fill(fill), points.as_ptr(), N as i32);
            self.stroke(edge, weight);
            gp::GdipDrawPolygon(self.graphics, self.pen, points.as_ptr(), N as i32);
        }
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
            Type::Heading => ("Microsoft YaHei UI", 16.0, gp::FontStyleBold),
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
