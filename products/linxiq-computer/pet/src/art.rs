//! 小糯米's pixels, the same on every system: her frames (WebP, decoded when first shown, scaled to her size by area
//! averaging, premultiplied BGRA — little-endian ARGB — kept packed and compressed within a budget) and her bubble's shape.
use crate::behavior::Meta;
use crate::emit;
use serde_json::json;
use std::path::PathBuf;

#[cfg(any(not(target_os = "macos"), test))]
/// For each target pixel along one axis, the source pixels it covers and how much of each (area averaging).
fn spans(source: usize, target: usize) -> Vec<Vec<(usize, f32)>> {
    let step = source as f32 / target as f32;
    (0..target).map(|i| {
        let (a, b) = (i as f32 * step, (i as f32 + 1.0) * step);
        let mut span = Vec::new();
        let mut x = a.floor() as usize;
        while (x as f32) < b && x < source {
            let w = b.min(x as f32 + 1.0) - a.max(x as f32);
            if w > 0.0 { span.push((x, w)) }
            x += 1;
        }
        span
    }).collect()
}

#[cfg(any(not(target_os = "macos"), test))]
/// RGBA (straight alpha) or RGB → premultiplied BGRA of `dw`×`dh`, each target pixel the average of the area it covers.
pub fn resample(src: &[u8], sw: usize, sh: usize, channels: usize, dw: usize, dh: usize) -> Vec<u8> {
    let (xs, ys) = (spans(sw, dw), spans(sh, dh));
    let mut rows = vec![0f32; dw * sh * 4];
    for y in 0..sh {
        let row = &src[y * sw * channels..(y + 1) * sw * channels];
        for (dx, span) in xs.iter().enumerate() {
            let mut acc = [0f32; 4];
            for &(x, w) in span {
                let p = &row[x * channels..x * channels + channels];
                let a = if channels == 4 { p[3] as f32 } else { 255.0 } * w;
                acc[0] += p[0] as f32 * a; acc[1] += p[1] as f32 * a; acc[2] += p[2] as f32 * a; acc[3] += a;
            }
            rows[(y * dw + dx) * 4..(y * dw + dx) * 4 + 4].copy_from_slice(&acc);
        }
    }
    let area = (sw as f32 / dw as f32) * (sh as f32 / dh as f32);
    let mut out = vec![0u8; dw * dh * 4];
    for (dy, span) in ys.iter().enumerate() {
        for dx in 0..dw {
            let mut acc = [0f32; 4];
            for &(y, w) in span { let t = &rows[(y * dw + dx) * 4..(y * dw + dx) * 4 + 4]; for c in 0..4 { acc[c] += t[c] * w } }
            let a = (acc[3] / area).clamp(0.0, 255.0);
            let o = (dy * dw + dx) * 4;
            // acc[0..3] are colour × alpha (0..255²): back to premultiplied 0..255.
            let premultiplied = |v: f32| (v / area / 255.0).clamp(0.0, a).round() as u8;
            out[o] = premultiplied(acc[2]); out[o + 1] = premultiplied(acc[1]); out[o + 2] = premultiplied(acc[0]); out[o + 3] = a.round() as u8;
        }
    }
    out
}

/// How many frames' worth of raw pixels the kept frames may take, packed and compressed (about four clips): 36 MB at
/// twice the pixels of a 100% screen (a Retina Mac), 9 MB at 100%.
const BUDGET_FRAMES: usize = 40;

/// A frame without its transparent pixels (most of it): per row, runs of (skip u16, count u16, count pixels), until the
/// row is full. Then LZ4 (compress_prepend_size): kept frames take about a quarter of their size; unpacking is about a
/// quarter of a millisecond for a Retina frame.
fn pack(pixels: &[u8], w: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(pixels.len() / 3);
    for row in pixels.chunks(w * 4) {
        let mut x = 0;
        while x < w {
            let start = x;
            while x < w && row[x * 4 + 3] == 0 && x - start < u16::MAX as usize { x += 1 }
            let skip = x - start;
            let from = x;
            while x < w && row[x * 4 + 3] != 0 && x - from < u16::MAX as usize { x += 1 }
            let count = x - from;
            out.extend_from_slice(&(skip as u16).to_le_bytes());
            out.extend_from_slice(&(count as u16).to_le_bytes());
            out.extend_from_slice(&row[from * 4..x * 4]);
        }
    }
    out
}

fn unpack(packed: &[u8], out: &mut [u8]) {
    let (mut at, mut i) = (0usize, 0usize);
    while at + 4 <= packed.len() && i < out.len() {
        let skip = u16::from_le_bytes([packed[at], packed[at + 1]]) as usize * 4;
        let count = u16::from_le_bytes([packed[at + 2], packed[at + 3]]) as usize * 4;
        at += 4;
        let skip_end = (i + skip).min(out.len());
        out[i..skip_end].fill(0);
        i = skip_end;
        let n = count.min(out.len() - i).min(packed.len() - at);
        out[i..i + n].copy_from_slice(&packed[at..at + n]);
        i += n; at += count;
    }
    out[i..].fill(0);
}

/// The frames of the clips she plays: decoded when first shown and kept packed and compressed, as many clips as fit
/// the budget (the least recently played go first; the idle clip of her pose stays). The frame asked for last is kept
/// unpacked: drawing it and checking where the cursor is use the same one.
pub struct Frames {
    assets: PathBuf,
    size: (usize, usize),
    /// Most recently used last.
    clips: Vec<(String, Vec<Option<Vec<u8>>>)>,
    bytes: usize,
    pinned: String,
    current: Option<(String, usize)>,
    pixels: Vec<u8>,
    failed: bool,
}

impl Frames {
    pub fn new(assets: PathBuf) -> Frames {
        Frames { assets, size: (0, 0), clips: Vec::new(), bytes: 0, pinned: String::new(), current: None, pixels: Vec::new(), failed: false }
    }

    /// The clip kept whatever else she plays (her idle clip in the pose she is in).
    pub fn pin(&mut self, clip: &str) { if self.pinned != clip { self.pinned = clip.to_string() } }

    /// For troubleshooting: the clips kept, how many of their frames are decoded and the bytes they take.
    pub fn stats(&self) -> serde_json::Value {
        let frames: usize = self.clips.iter().map(|(_, f)| f.iter().filter(|x| x.is_some()).count()).sum();
        json!({ "clips": self.clips.iter().map(|(c, _)| c.clone()).collect::<Vec<_>>(), "frames": frames, "bytes": self.bytes,
            "budget": self.size.0 * self.size.1 * 4 * BUDGET_FRAMES, "pinned": self.pinned, "size": [self.size.0, self.size.1] })
    }

    pub fn get(&mut self, meta: &Meta, clip: &str, index: usize, size: (usize, usize)) -> Option<&[u8]> {
        if self.size != size { self.size = size; self.clips.clear(); self.bytes = 0; self.current = None; }
        if self.current.as_ref().map(|(c, i)| c == clip && *i == index).unwrap_or(false) { return Some(&self.pixels) }
        match self.clips.iter().position(|(name, _)| name == clip) {
            Some(at) => { let entry = self.clips.remove(at); self.clips.push(entry); }
            None => self.clips.push((clip.to_string(), vec![None; meta.clips.get(clip).map(|c| c.frames).unwrap_or(0)])),
        }
        let frames = &mut self.clips.last_mut()?.1;
        if index >= frames.len() { return None }
        self.pixels.resize(size.0 * size.1 * 4, 0);
        match &frames[index] {
            Some(kept) => match lz4_flex::block::decompress_size_prepended(kept) {
                Ok(packed) => unpack(&packed, &mut self.pixels),
                Err(_) => { frames[index] = None; return None }
            },
            None => {
                let path = self.assets.join("clips").join(clip).join(format!("{index:03}.webp"));
                match decode(&path, size) {
                    Ok(pixels) => {
                        let kept = lz4_flex::block::compress_prepend_size(&pack(&pixels, size.0));
                        self.bytes += kept.len();
                        frames[index] = Some(kept);
                        self.pixels = pixels;
                    }
                    Err(error) => { if !self.failed { self.failed = true; emit(json!({ "type": "error", "message": format!("{}: {error}", path.display()) })); } return None }
                }
            }
        }
        self.current = Some((clip.to_string(), index));
        // Over the budget: the clips played longest ago go (never the one playing nor the pinned one).
        let budget = size.0 * size.1 * 4 * BUDGET_FRAMES;
        while self.bytes > budget {
            let Some(at) = self.clips.iter().position(|(name, _)| name != clip && *name != self.pinned) else { break };
            let (_, frames) = self.clips.remove(at);
            self.bytes -= frames.iter().flatten().map(|f| f.len()).sum::<usize>();
        }
        Some(&self.pixels)
    }
}

/// A frame file decoded and scaled to `dw`×`dh`, premultiplied BGRA. On macOS ImageIO and Core Graphics do it (mac.rs),
/// several times faster than decoding here; elsewhere image-webp and area averaging.
pub fn decode(path: &std::path::Path, size: (usize, usize)) -> Result<Vec<u8>, String> {
    #[cfg(target_os = "macos")]
    { crate::mac::decode(path, size) }
    #[cfg(not(target_os = "macos"))]
    { decode_here(path, size) }
}

#[cfg(any(not(target_os = "macos"), test))]
pub fn decode_here(path: &std::path::Path, (dw, dh): (usize, usize)) -> Result<Vec<u8>, String> {
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let mut decoder = image_webp::WebPDecoder::new(std::io::Cursor::new(bytes)).map_err(|e| e.to_string())?;
    let (w, h) = decoder.dimensions();
    let channels = if decoder.has_alpha() { 4 } else { 3 };
    let mut buffer = vec![0u8; decoder.output_buffer_size().ok_or("too large")?];
    decoder.read_image(&mut buffer).map_err(|e| e.to_string())?;
    Ok(resample(&buffer, w as usize, h as usize, channels, dw, dh))
}

#[cfg(target_os = "macos")]
/// The alpha of a pixel of a frame (`w` wide, BGRA), at (x, y): 0 outside.
pub fn alpha_at(pixels: &[u8], w: usize, x: i64, y: i64) -> u8 {
    if x < 0 || y < 0 || x >= w as i64 { return 0 }
    pixels.get((y as usize * w + x as usize) * 4 + 3).copied().unwrap_or(0)
}

// ── Her bubble ────────────────────────────────────────────────────────────────────────────────────────────────

const BUBBLE_FILL: [f32; 3] = [255.0, 250.0, 246.0];
const BUBBLE_EDGE: [f32; 3] = [243.0, 183.0, 195.0];
/// The colour of her words, #6b4a4a.
pub const BUBBLE_TEXT: [f32; 3] = [107.0, 74.0, 74.0];
/// Her bubble's padding around the words, in pixels at scale `k` (1 = 96 DPI on Windows, 1 = one point on macOS).
pub fn bubble_padding(k: f64) -> (i32, i32) { ((11.0 * k).round() as i32, (7.0 * k).round() as i32) }
/// The widest her words may be, in pixels at scale `k` (the bubble is at most 176 px wide).
pub fn bubble_text_width(k: f64) -> i32 { ((176.0 - 22.0) * k).round() as i32 }
/// The arrow under the bubble, in pixels at scale `k`.
pub fn bubble_arrow(k: f64) -> i32 { (7.0 * k).round() as i32 }

/// The bubble around words of `text_w`×`text_h` pixels: (premultiplied BGRA pixels, width, height, the arrow's tip).
/// `text` is how much the words cover each pixel (0..1, drawn by the system into the same size), or None when the
/// system draws the words over the bubble itself.
pub fn bubble_pixels(text_w: i32, text_h: i32, k: f64, text: Option<&[f32]>) -> (Vec<u8>, i32, i32, (i32, i32)) {
    let (pad_x, pad_y) = bubble_padding(k);
    let (radius, border, arrow) = (14.0 * k, (1.5 * k).max(1.0), bubble_arrow(k));
    let (body_w, body_h) = (text_w + 2 * pad_x, text_h + 2 * pad_y);
    let (w, h) = (body_w + 2, body_h + arrow + 2);
    // The shape, 4×4 samples a pixel: a rounded box and the arrow under its middle; the edge is the outer 1.5 px.
    let (x0, y0, x1, y1) = (1.0, 1.0, 1.0 + body_w as f64, 1.0 + body_h as f64);
    let cx = (x0 + x1) / 2.0;
    let tip_y = y1 + arrow as f64;
    let inside_box = |px: f64, py: f64, inset: f64| {
        let (l, t, r, b, rad) = (x0 + inset, y0 + inset, x1 - inset, y1 - inset, (radius - inset).max(0.0));
        if px < l || px > r || py < t || py > b { return false }
        let dx = (l + rad - px).max(px - (r - rad)).max(0.0);
        let dy = (t + rad - py).max(py - (b - rad)).max(0.0);
        dx * dx + dy * dy <= rad * rad
    };
    let inside_arrow = |px: f64, py: f64, inset: f64| {
        let half = 6.0 * k - inset * 1.6;
        let (top, bottom) = (y1 - 2.0, tip_y - inset * 2.0);
        if py < top || py > bottom || half <= 0.0 { return false }
        (px - cx).abs() <= half * (bottom - py) / (bottom - top)
    };
    let mut pixels = vec![0u8; (w * h * 4) as usize];
    for y in 0..h {
        for x in 0..w {
            let (mut outer, mut inner) = (0u32, 0u32);
            for sy in 0..4 { for sx in 0..4 {
                let (px, py) = (x as f64 + (sx as f64 + 0.5) / 4.0, y as f64 + (sy as f64 + 0.5) / 4.0);
                if inside_box(px, py, 0.0) || inside_arrow(px, py, 0.0) { outer += 1 }
                if inside_box(px, py, border) || inside_arrow(px, py, border) { inner += 1 }
            } }
            if outer == 0 { continue }
            let i = ((y * w + x) * 4) as usize;
            let alpha = outer as f32 / 16.0;
            let fill = inner as f32 / outer as f32;
            let covered = text.and_then(|t| t.get((y * w + x) as usize)).copied().unwrap_or(0.0);
            let mut color = [0f32; 3];
            for c in 0..3 {
                let base = BUBBLE_EDGE[c] + (BUBBLE_FILL[c] - BUBBLE_EDGE[c]) * fill;
                color[c] = base + (BUBBLE_TEXT[c] - base) * covered;
            }
            pixels[i] = (color[2] * alpha).round() as u8;
            pixels[i + 1] = (color[1] * alpha).round() as u8;
            pixels[i + 2] = (color[0] * alpha).round() as u8;
            pixels[i + 3] = (alpha * 255.0).round() as u8;
        }
    }
    (pixels, w, h, (cx.round() as i32, tip_y.round() as i32))
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    /// The macOS decoder gives the same frame as the one Windows uses: upright, same size, nearly the same pixels.
    #[test]
    fn macos_decoder_matches() {
        let Ok(dir) = std::env::var("PET_FRAMES") else { return };
        let path = std::path::Path::new(&dir).join("clips/A1/000.webp");
        let size = (369, 675);
        let started = std::time::Instant::now();
        let mac = crate::mac::decode(&path, size).unwrap();
        let mac_ms = started.elapsed().as_secs_f64() * 1000.0;
        let started = std::time::Instant::now();
        let here = super::decode_here(&path, size).unwrap();
        let here_ms = started.elapsed().as_secs_f64() * 1000.0;
        let rows = |p: &[u8]| { let opaque: Vec<usize> = (0..size.1).filter(|y| (0..size.0).any(|x| p[(y * size.0 + x) * 4 + 3] > 0)).collect(); (opaque[0], *opaque.last().unwrap()) };
        let diff = mac.iter().zip(&here).map(|(a, b)| (*a as i32 - *b as i32).abs() as u64).sum::<u64>() as f64 / mac.len() as f64;
        println!("macOS {mac_ms:.1} ms, here {here_ms:.1} ms; opaque rows {:?} vs {:?}; mean difference {diff:.2}", rows(&mac), rows(&here));
        assert_eq!(rows(&mac).0.abs_diff(rows(&here).0) < 3, true);
        assert!(diff < 3.0);
        // Speed over a whole clip (the first call above paid for loading ImageIO).
        let files: Vec<_> = (0..45).map(|i| std::path::Path::new(&dir).join(format!("clips/A1/{i:03}.webp"))).collect();
        let started = std::time::Instant::now();
        for f in &files { crate::mac::decode(f, size).unwrap(); }
        let mac_avg = started.elapsed().as_secs_f64() * 1000.0 / files.len() as f64;
        let started = std::time::Instant::now();
        for f in &files { super::decode_here(f, size).unwrap(); }
        let here_avg = started.elapsed().as_secs_f64() * 1000.0 / files.len() as f64;
        println!("a clip: macOS {mac_avg:.1} ms a frame, here {here_avg:.1} ms a frame");
        // How much LZ4 takes off the packed frames, and how fast they come back.
        let (mut raw, mut packed, mut squeezed, mut back) = (0usize, 0usize, 0usize, 0f64);
        for f in &files {
            let pixels = crate::mac::decode(f, size).unwrap();
            let p = super::pack(&pixels, size.0);
            let z = lz4_flex::block::compress_prepend_size(&p);
            let started = std::time::Instant::now();
            let unz = lz4_flex::block::decompress_size_prepended(&z).unwrap();
            back += started.elapsed().as_secs_f64() * 1000.0;
            assert_eq!(unz, p);
            raw += pixels.len(); packed += p.len(); squeezed += z.len();
        }
        println!("packed {:.0}% of raw, lz4 {:.0}% of raw ({:.0} KB a frame), lz4 back {:.2} ms a frame", packed as f64 * 100.0 / raw as f64, squeezed as f64 * 100.0 / raw as f64, squeezed as f64 / 1024.0 / files.len() as f64, back / files.len() as f64);
    }

    /// For looking at clips (PET_CLIPS="C2,C3"): per frame, where she is in it — the rows of her head and feet, her
    /// left and right edges and her middle (alpha > 40), in pixels of the original frames.
    #[test]
    fn clip_geometry() {
        let (Ok(dir), Ok(list)) = (std::env::var("PET_FRAMES"), std::env::var("PET_CLIPS")) else { return };
        let size = (410, 750);
        for clip in list.split(',') {
            println!("{clip}: frame top bottom left right middle");
            for i in 0.. {
                let path = std::path::Path::new(&dir).join(format!("clips/{clip}/{i:03}.webp"));
                if !path.exists() { break }
                let p = super::decode_here(&path, size).unwrap();
                let (mut top, mut bottom, mut left, mut right, mut sum, mut n) = (usize::MAX, 0, usize::MAX, 0, 0f64, 0f64);
                for y in 0..size.1 { for x in 0..size.0 { if p[(y * size.0 + x) * 4 + 3] > 40 {
                    top = top.min(y); bottom = bottom.max(y); left = left.min(x); right = right.max(x); sum += x as f64; n += 1.0;
                } } }
                println!("  {i:3} {top:4} {bottom:4} {left:4} {right:4} {:6.1}", sum / n);
            }
        }
    }
}
