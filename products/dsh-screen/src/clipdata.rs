//! The clipboard as it travels between linxiq's remote window and dsh-screen (products/linxiq-computer/view
//! includes this file): `{ kind: "text", data }` or `{ kind: "png", data: <base64 PNG> }`, read and written
//! with arboard. Text first: a copy that offers text and a picture (a cell from a spreadsheet) goes as text.
//! Copied files are not contents: they are offered for download (read_files) and put back as files (write_files).
#![allow(dead_code)]
use std::hash::{Hash, Hasher};

pub const MAX_TEXT: usize = 4 * 1024 * 1024;
pub const MAX_PNG_BASE64: usize = 24 * 1024 * 1024;

pub struct Content {
    pub kind: &'static str,
    pub data: String,
}

impl Content {
    /// Equal contents, equal fingerprints: what was set or sent last is not sent back.
    pub fn fingerprint(&self) -> u64 { fingerprint(self.kind, &self.data) }
}

pub fn fingerprint(kind: &str, data: &str) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    kind.hash(&mut hasher);
    data.hash(&mut hasher);
    hasher.finish()
}

/// What the clipboard holds now (text, else a picture), within the size limits.
pub fn read(images: bool) -> Option<Content> {
    let mut clipboard = arboard::Clipboard::new().ok()?;
    if let Ok(text) = clipboard.get_text() {
        if !text.is_empty() && text.len() <= MAX_TEXT { return Some(Content { kind: "text", data: text }) }
        if !text.is_empty() { return None }
    }
    if !images { return None }
    let image = clipboard.get_image().ok()?;
    let png = encode_png(image.width as u32, image.height as u32, &image.bytes)?;
    let data = base64(&png);
    (data.len() <= MAX_PNG_BASE64).then_some(Content { kind: "png", data })
}

/// Put what the other side copied on this clipboard.
pub fn write(kind: &str, data: &str) -> Result<(), String> {
    let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    match kind {
        "text" if data.len() <= MAX_TEXT => clipboard.set_text(data.to_string()).map_err(|e| e.to_string()),
        "png" if data.len() <= MAX_PNG_BASE64 => {
            let png = unbase64(data).ok_or("invalid base64")?;
            let (width, height, rgba) = decode_png(&png).ok_or("invalid PNG")?;
            clipboard.set_image(arboard::ImageData { width: width as usize, height: height as usize, bytes: rgba.into() }).map_err(|e| e.to_string())
        }
        _ => Err(format!("unsupported clipboard content {kind}")),
    }
}

/// The files the clipboard holds (copied in Explorer or Finder), when that is what it holds.
pub fn read_files() -> Option<Vec<String>> {
    let mut clipboard = arboard::Clipboard::new().ok()?;
    let files = clipboard.get().file_list().ok()?;
    let paths: Vec<String> = files.iter().filter_map(|path| path.to_str().map(String::from)).collect();
    (!paths.is_empty()).then_some(paths)
}

/// Put files on the clipboard, to paste in Explorer or Finder.
pub fn write_files(paths: &[String]) -> Result<(), String> {
    let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    clipboard.set().file_list(paths).map_err(|e| e.to_string())
}

pub fn encode_png(width: u32, height: u32, rgba: &[u8]) -> Option<Vec<u8>> {
    if width == 0 || height == 0 || rgba.len() != (width * height * 4) as usize { return None }
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder.write_header().ok()?;
        writer.write_image_data(rgba).ok()?;
    }
    Some(out)
}

fn decode_png(bytes: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::normalize_to_color8() | png::Transformations::ALPHA);
    let mut reader = decoder.read_info().ok()?;
    let mut buffer = vec![0; reader.output_buffer_size()?];
    let info = reader.next_frame(&mut buffer).ok()?;
    buffer.truncate(info.buffer_size());
    let pixels = (info.width * info.height) as usize;
    let rgba = match info.color_type {
        png::ColorType::Rgba => buffer,
        png::ColorType::GrayscaleAlpha => buffer.chunks(2).flat_map(|p| [p[0], p[0], p[0], p[1]]).collect(),
        _ => return None,
    };
    (rgba.len() == pixels * 4).then_some((info.width, info.height, rgba))
}

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | *chunk.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            out.push(if i <= chunk.len() { ALPHABET[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

pub fn unbase64(text: &str) -> Option<Vec<u8>> {
    let value = |c: u8| ALPHABET.iter().position(|a| *a == c).map(|p| p as u32);
    let clean: Vec<u8> = text.bytes().filter(|c| !c.is_ascii_whitespace()).collect();
    if clean.len() % 4 != 0 { return None }
    let mut out = Vec::with_capacity(clean.len() / 4 * 3);
    for chunk in clean.chunks(4) {
        let pad = chunk.iter().rev().take_while(|c| **c == b'=').count();
        let mut n = 0u32;
        for (i, c) in chunk.iter().enumerate() { n |= if *c == b'=' { 0 } else { value(*c)? } << (18 - 6 * i) }
        let bytes = [(n >> 16) as u8, (n >> 8) as u8, n as u8];
        out.extend_from_slice(&bytes[..3 - pad.min(2)]);
    }
    Some(out)
}
