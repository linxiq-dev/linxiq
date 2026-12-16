/**
 * JSON lines from a stream: heard(line) for each, over() once when the stream ends or breaks.
 *
 * Not node:readline. That also ends a line at U+2028 and U+2029, which JSON leaves in its strings as they are and which come
 * along in text copied from web pages and documents: such a message then arrived in pieces, and whoever waited for its
 * answer waited for ever.
 */
import { StringDecoder } from 'node:string_decoder'

export function eachLine(stream, heard, over = () => {}) {
  const decoder = new StringDecoder('utf8')
  let parts = [], ended = false
  const end = () => { if (!ended) { ended = true; over() } }
  stream.on('data', bytes => {
    let text = typeof bytes === 'string' ? bytes : decoder.write(bytes)
    for (let at; (at = text.indexOf('\n')) >= 0; text = text.slice(at + 1)) {
      const line = parts.join('') + text.slice(0, at)
      parts = []
      heard(line)
    }
    if (text) parts.push(text)
  })
  // A stream that breaks says so to its owner too; here it is only over.
  stream.on('end', end).on('close', end).on('error', end)
}
