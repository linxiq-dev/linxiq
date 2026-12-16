// JSON lines (lines.js): whole, however they arrive and whatever stands in them.
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { eachLine } from '../products/linxiq-computer/lines.js'

test('lines end at a line feed alone, in pieces of one byte too; the end is said once', async () => {
  for (const size of [1, 5, 10_000]) {
    const stream = new PassThrough(), heard = []; let over = 0
    eachLine(stream, line => heard.push(line), () => over++)
    const given = ['{"a":"一\u2028二\u2029三"}', '', `"${'长'.repeat(3000)}"`, '"crlf"\r'], bytes = Buffer.from(`${given.join('\n')}\nnot ended`)
    for (let at = 0; at < bytes.length; at += size) stream.write(bytes.subarray(at, at + size))
    stream.end(); await new Promise(done => stream.once('close', done))
    assert.deepEqual(heard, given); assert.equal(over, 1)
  }
  const broken = new PassThrough(); let over = 0
  eachLine(broken, () => {}, () => over++); broken.on('error', () => {}); broken.destroy(new Error('gone')); await new Promise(setImmediate); assert.equal(over, 1)
})
