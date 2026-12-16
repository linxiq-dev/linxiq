// JSON lines (lines.js): whole, however they arrive and whatever stands in them.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { askPipe, pipePath, servePipe } from '../products/linxiq-computer/agent-runtime/pipe.js'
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

test('what is handed to the Agents on this computer arrives, with the line ends of a web page in it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lx-lines-')), path = pipePath(dir, 'demo'), server = await servePipe(path, async (method, params) => ({ method, ...params }))
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }) })
  const prompt = '做这件\u2028再做那件\u2029', late = AbortSignal.timeout(3_000)
  assert.deepEqual(await askPipe(path, 'start', { prompt }, late), { method: 'start', prompt })
})
