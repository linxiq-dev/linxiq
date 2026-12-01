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
