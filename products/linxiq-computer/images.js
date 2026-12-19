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

/** The longer side of a picture an Agent gets of what it drew. */
const SEEN = 1100
const PLAIN = [214, 222, 235]
/**
 * A PNG with see-through parts (what an Agent drew, as its window shows it) as a small JPEG on a plain light ground, so
 * that dark and white strokes are both seen; or over what is under it: { width, height, data } of a picture of that
 * place, box the part of it the PNG covers ([x, y, w, h] in shares, all of it if none).
 */
export function compactPicture(bytes, ground = [214, 222, 235]) {
  const { width, height, data } = pngjs.PNG.sync.read(bytes), k = Math.max(1, Math.max(width, height) / SEEN), w = Math.max(1, Math.round(width / k)), h = Math.max(1, Math.round(height / k))
  const out = Buffer.alloc(w * h * 4, 255), plain = Array.isArray(ground) ? ground : PLAIN, under = Array.isArray(ground) ? undefined : ground, box = under?.box ?? [0, 0, 1, 1]
  /** The colour under a pixel of the PNG's, at x, y in shares of it. */
  const beneath = (fx, fy) => {
    if (!under) return plain
    const u = Math.floor((box[0] + fx * box[2]) * under.width), v = Math.floor((box[1] + fy * box[3]) * under.height)
    if (u < 0 || v < 0 || u >= under.width || v >= under.height) return plain
    const at = (v * under.width + u) * 4
    return [under.data[at], under.data[at + 1], under.data[at + 2]]
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const ground = beneath((x + .5) / w, (y + .5) / h)
    // The mean of the pixels it stands for.
    const x0 = Math.floor(x * k), x1 = Math.min(width, Math.max(x0 + 1, Math.floor((x + 1) * k))), y0 = Math.floor(y * k), y1 = Math.min(height, Math.max(y0 + 1, Math.floor((y + 1) * k)))
    let r = 0, g = 0, b = 0, a = 0, n = 0
    for (let row = y0; row < y1; row++) for (let column = x0; column < x1; column++) { const at = (row * width + column) * 4, alpha = data[at + 3] / 255; r += data[at] * alpha; g += data[at + 1] * alpha; b += data[at + 2] * alpha; a += alpha; n++ }
    const at = (y * w + x) * 4
    out[at] = (r + ground[0] * (n - a)) / n; out[at + 1] = (g + ground[1] * (n - a)) / n; out[at + 2] = (b + ground[2] * (n - a)) / n
  }
  return { mediaType: 'image/jpeg', dataBase64: Buffer.from(jpeg.encode({ data: out, width: w, height: h }, QUALITY).data).toString('base64') }
}

/** A PNG with see-through parts laid over a picture of what is beneath it (box as compactPicture's): a PNG as large as it. */
export function laidOver(bytes, ground) {
  const top = pngjs.PNG.sync.read(bytes), box = ground.box ?? [0, 0, 1, 1], out = new pngjs.PNG({ width: top.width, height: top.height })
  for (let y = 0; y < top.height; y++) for (let x = 0; x < top.width; x++) {
    const at = (y * top.width + x) * 4, alpha = top.data[at + 3] / 255
    const u = Math.floor((box[0] + (x + .5) / top.width * box[2]) * ground.width), v = Math.floor((box[1] + (y + .5) / top.height * box[3]) * ground.height)
    const inside = u >= 0 && v >= 0 && u < ground.width && v < ground.height, from = (v * ground.width + u) * 4
    for (let c = 0; c < 3; c++) out.data[at + c] = Math.round(top.data[at + c] * alpha + (inside ? ground.data[from + c] : PLAIN[c]) * (1 - alpha))
    out.data[at + 3] = 255
  }
  return pngjs.PNG.sync.write(out)
}
