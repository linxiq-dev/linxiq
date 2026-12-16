/** A picture as a PDF of one page its size: a JPEG in the fewest objects a PDF needs. */
import jpeg from 'jpeg-js'
import pngjs from 'pngjs'

export function onePage(png, points = 72 / 144) {
  const { width, height, data } = pngjs.PNG.sync.read(png)
  // On white, as paper is.
  for (let at = 0; at < data.length; at += 4) { const a = data[at + 3] / 255; for (let part = 0; part < 3; part++) data[at + part] = data[at + part] * a + 255 * (1 - a) }
  const picture = Buffer.from(jpeg.encode({ data, width, height }, 90).data), w = (width * points).toFixed(2), h = (height * points).toFixed(2), drawn = `q ${w} 0 0 ${h} 0 0 cm /I Do Q`
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /I 4 0 R >> >> /Contents 5 0 R >>`,
    [`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${picture.length} >>\nstream\n`, picture, '\nendstream'], `<< /Length ${drawn.length} >>\nstream\n${drawn}\nendstream`]
  const parts = [Buffer.from('%PDF-1.4\n')], offsets = []
  let size = parts[0].length
  const write = part => { const bytes = Buffer.from(part); parts.push(bytes); size += bytes.length }
  objects.forEach((object, at) => { offsets.push(size); write(`${at + 1} 0 obj\n`); for (const part of [object].flat()) write(part); write('\nendobj\n') })
  const start = size
  write(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(at => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`)
  return Buffer.concat(parts)
}
