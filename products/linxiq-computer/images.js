/**
 * Smaller screenshots for the trip to a controller. The drivers return PNG, which for a busy screen
 * is megabytes; the encrypted channel moves about half a megabyte a second over the bundled WebRTC,
 * and carries at most 4 MB per message. A large PNG is sent as JPEG at the same size in pixels, so
 * image coordinates (and capture IDs) stay valid.
 */
import pngjs from 'pngjs'
import jpeg from 'jpeg-js'

/** PNGs above this (base64 characters) are converted; small ones (icons, simple windows) stay lossless. */
const CONVERT_ABOVE = 300_000
const QUALITY = 80

export function compactImage(image) {
  if (image?.mediaType !== 'image/png' || typeof image.dataBase64 !== 'string' || image.dataBase64.length <= CONVERT_ABOVE) return image
  try {
    const png = pngjs.PNG.sync.read(Buffer.from(image.dataBase64, 'base64'))
    const encoded = jpeg.encode({ data: png.data, width: png.width, height: png.height }, QUALITY).data
    const dataBase64 = Buffer.from(encoded).toString('base64')
    if (dataBase64.length >= image.dataBase64.length) return image
    return { ...image, mediaType: 'image/jpeg', dataBase64, ...(typeof image.name === 'string' ? { name: image.name.replace(/\.png$/i, '.jpg') } : {}) }
  } catch {
    return image
  }
}

function cut({ width, height, data }, [x, y, w, h]) {
  const left = Math.max(0, Math.round(x)), top = Math.max(0, Math.round(y)), right = Math.min(width, Math.round(x + w)), bottom = Math.min(height, Math.round(y + h))
  if (right - left < 2 || bottom - top < 2) return { width, height, data }
  const out = Buffer.alloc((right - left) * (bottom - top) * 4)
  for (let row = top; row < bottom; row++) data.copy(out, (row - top) * (right - left) * 4, (row * width + left) * 4, (row * width + right) * 4)
  return { width: right - left, height: bottom - top, data: out }
}
/** The longer side of a picture an Agent gets of what it drew. */
const SEEN = 1100
/**
 * A PNG with see-through parts (what an Agent drew, as its window shows it) as a small JPEG on a plain light ground, so
 * that dark and white strokes are both seen.
 */
/** `part` [x, y, w, h]: that of it only, in its pixels. */
export function compactPicture(bytes, part, ground = [214, 222, 235]) {
  const whole = pngjs.PNG.sync.read(bytes), { width, height, data } = part ? cut(whole, part) : whole, k = Math.max(1, Math.max(width, height) / SEEN), w = Math.max(1, Math.round(width / k)), h = Math.max(1, Math.round(height / k))
  const out = Buffer.alloc(w * h * 4, 255)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    // The mean of the pixels it stands for.
    const x0 = Math.floor(x * k), x1 = Math.min(width, Math.max(x0 + 1, Math.floor((x + 1) * k))), y0 = Math.floor(y * k), y1 = Math.min(height, Math.max(y0 + 1, Math.floor((y + 1) * k)))
    let r = 0, g = 0, b = 0, a = 0, n = 0
    for (let row = y0; row < y1; row++) for (let column = x0; column < x1; column++) { const at = (row * width + column) * 4, alpha = data[at + 3] / 255; r += data[at] * alpha; g += data[at + 1] * alpha; b += data[at + 2] * alpha; a += alpha; n++ }
    const at = (y * w + x) * 4
    out[at] = (r + ground[0] * (n - a)) / n; out[at + 1] = (g + ground[1] * (n - a)) / n; out[at + 2] = (b + ground[2] * (n - a)) / n
  }
  return { mediaType: 'image/jpeg', dataBase64: Buffer.from(jpeg.encode({ data: out, width: w, height: h }, QUALITY).data).toString('base64') }
}
