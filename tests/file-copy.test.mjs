import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { copyCommand, fetchFile, onlyIn, SEND_PIECE_BYTES, sendFile } from '../products/linxiq-computer/file-copy.js'
import { partOf, partOperation, place, sweep } from '../products/linxiq-computer/computer/file-parts.js'
import { createConnectors } from '../products/linxiq-computer/connectors.js'
import { OwnerControl } from '../products/linxiq-computer/control.js'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
/** Two folders, one on each computer; a request goes to the other as it is, or through `between`. */
function computers(t, between = (args, run) => run(args)) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'linxiq-copy-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const here = join(base, 'here'), there = join(base, 'there'), asked = []
  mkdirSync(here); mkdirSync(there)
  const ask = async args => { asked.push(args.action); return between(args, partOperation) }
  return { base, here, there, asked, ask, waits: [1, 1, 1, 1] }
}
const away = () => Object.assign(new Error('Control socket failed'), { code: 'NOT_SENT' })

test('a file goes there and comes back whole: its SHA-256 is compared, nothing else is left beside it', async t => {
  const { here, there, ask, asked } = computers(t)
  for (const size of [0, 1, 1_048_576, 6_500_123]) {
    const bytes = randomBytes(size), from = join(here, `f${size}.bin`), seen = []
    writeFileSync(from, bytes)
    const sent = await sendFile({ ask, local: from, path: join(there, 'new folder', `g${size}.bin`), onProgress: (done, total) => seen.push([done, total]) })
    assert.deepEqual([sent.bytes, sent.sha256], [size, sha(bytes)])
    assert.ok(readFileSync(sent.to).equals(bytes))
    if (size) { assert.deepEqual(seen.at(-1), [size, size]); assert.ok(seen.every(([done], i) => !i || done > seen[i - 1][0])) }
    const back = await fetchFile({ ask, path: sent.to, local: join(here, 'back', 'x', `h${size}.bin`) })
    assert.ok(readFileSync(back.to).equals(bytes))
  }
  assert.equal(readdirSync(join(there, 'new folder')).length, 4)
  assert.equal(readdirSync(join(here, 'back', 'x')).length, 4)
  const expectedPuts = [0, 1, 1_048_576, 6_500_123].reduce((sum, size) => sum + (size ? Math.ceil(size / SEND_PIECE_BYTES) : 0), 0)
  assert.equal(asked.filter(action => action === 'put').length, expectedPuts)
})

test('into a folder under its own name; an existing file stays, unless it is to be replaced', async t => {
  const { here, there, ask } = computers(t), from = join(here, '报告.txt')
  writeFileSync(from, 'new')
  assert.equal((await sendFile({ ask, local: from, path: there })).to, join(there, '报告.txt'))
  assert.equal((await fetchFile({ ask, path: join(there, '报告.txt'), local: join(here, 'in') + '/' })).to, join(here, 'in', '报告.txt'))
  writeFileSync(join(there, '报告.txt'), 'old'); writeFileSync(join(here, 'in', '报告.txt'), 'mine')
  await assert.rejects(sendFile({ ask, local: from, path: join(there, '报告.txt') }), /already exists; pass overwrite/)
  await assert.rejects(fetchFile({ ask, path: join(there, '报告.txt'), local: join(here, 'in') }), /already exists here; pass overwrite/)
  assert.deepEqual([readFileSync(join(there, '报告.txt'), 'utf8'), readFileSync(join(here, 'in', '报告.txt'), 'utf8')], ['old', 'mine'])
  await sendFile({ ask, local: from, path: join(there, '报告.txt'), overwrite: true })
  await fetchFile({ ask, path: join(there, '报告.txt'), local: join(here, 'in'), overwrite: true })
  assert.deepEqual([readFileSync(join(there, '报告.txt'), 'utf8'), readFileSync(join(here, 'in', '报告.txt'), 'utf8')], ['new', 'new'])
  await assert.rejects(sendFile({ ask, local: here, path: there }), /is not a file but a folder/)
  await assert.rejects(fetchFile({ ask, path: there, local: here }), /is not a file but a folder/)
  await assert.rejects(sendFile({ ask, local: join(here, 'none'), path: there }), /There is no file/)
})

test('a file that came there meanwhile is not replaced', async t => {
  const { there } = computers(t), part = join(there, 'part'), file = join(there, 'file')
  writeFileSync(part, 'copy'); writeFileSync(file, 'theirs')
  await assert.rejects(place(part, file, false), /already exists/)
  assert.equal(readFileSync(file, 'utf8'), 'theirs')
})

test('a copy that stops halfway leaves nothing: not under its name, not beside it', async t => {
  let left = 3
  const breaks = computers(t, (args, run) => { if (['put', 'get'].includes(args.action) && left-- <= 0) throw new Error('No space left on device'); return run(args) })
  const from = join(breaks.here, 'big.bin')
  writeFileSync(from, randomBytes(8_000_000))
  const error = await sendFile({ ...breaks, local: from, path: join(breaks.there, 'big.bin') }).catch(error => error)
  assert.match(error.message, /No space left on device\. It stopped after [\d.]+ MB of 8\.0 MB; no part of the file was left\./)
  assert.deepEqual(readdirSync(breaks.there), [])
  writeFileSync(join(breaks.there, 'big.bin'), randomBytes(8_000_000)); left = 3
  await assert.rejects(fetchFile({ ...breaks, path: join(breaks.there, 'big.bin'), local: join(breaks.here, 'got.bin') }), /No space left/)
  assert.deepEqual(readdirSync(breaks.here), ['big.bin'])
  // Cancelled by the Agent, the same; the other computer is told to drop it.
  left = Infinity
  const stop = new AbortController()
  await assert.rejects(sendFile({ ...breaks, local: from, path: join(breaks.there, 'c.bin'), signal: stop.signal, onProgress: () => stop.abort(new Error('cancelled')) }), /cancelled/)
  assert.deepEqual(readdirSync(breaks.there), ['big.bin'])
  assert.equal(breaks.asked.at(-1), 'put-drop')
})

test('what is damaged on the way, or changes meanwhile, is not kept', async t => {
  const { here, there, ask, ...rest } = computers(t, (args, run) => run(args.action === 'put' && args.offset ? { ...args, data: randomBytes(Buffer.from(args.data, 'base64').length).toString('base64') } : args))
  const from = join(here, 'a.bin')
  writeFileSync(from, randomBytes(3_000_000))
  await assert.rejects(sendFile({ ...rest, ask, local: from, path: join(there, 'a.bin') }), /not the file that was sent/)
  assert.deepEqual(readdirSync(there), [])
  writeFileSync(join(there, 'b.bin'), randomBytes(3_000_000))
  const changing = async args => { const reply = await partOperation(args); if (args.action === 'sha256') writeFileSync(join(there, 'b.bin'), randomBytes(3_000_000)); return reply }
  await assert.rejects(fetchFile({ ...rest, ask: changing, path: join(there, 'b.bin'), local: join(here, 'b.bin') }), /not what that computer has/)
  assert.deepEqual(readdirSync(here), ['a.bin'])
})

test('the link goes away in between: the copy waits and goes on, also when an answer was lost and the request comes twice', async t => {
  let n = 0
  const { here, there, ask, waits } = computers(t, async (args, run) => {
    n++
    if (n > 1 && n % 5 === 0) throw away()
    const reply = await run(args)
    if (args.action === 'put-end' && !ended++ || n % 7 === 0) throw Object.assign(new Error('RPC link.mcp terminated'), { code: 'TRANSPORT_CLOSED' })
    return reply
  })
  let ended = 0
  const bytes = randomBytes(9_000_000)
  writeFileSync(join(here, 'a.bin'), bytes)
  const { to } = await sendFile({ ask, waits, local: join(here, 'a.bin'), path: join(there, 'a.bin') })
  assert.ok(readFileSync(to).equals(bytes))
  assert.deepEqual(readdirSync(there), ['a.bin'])
  await assert.rejects(sendFile({ ask: async args => { if (args.action === 'put') throw away(); return partOperation(args) }, waits, local: join(here, 'a.bin'), path: join(there, 'b.bin') }), /Control socket failed.*no part of the file was left/)
  // Gone for good: nothing under the file's name, and the answer says what may be left beside it.
  let put = 0
  await assert.rejects(sendFile({ ask: async args => { if (args.action !== 'put-begin' && ++put > 2) throw away(); return partOperation(args) }, waits, local: join(here, 'a.bin'), path: join(there, 'c.bin') }), /c\.bin was not made, but .*\.linxiq-part/)
  assert.ok(!existsSync(join(there, 'c.bin')))
})

test('an older linxiq there says it cannot, in words', async t => {
  const { here, there } = computers(t)
  writeFileSync(join(here, 'a'), 'x')
  await assert.rejects(sendFile({ ask: async () => { throw new Error('Supply a file operation and path') }, local: join(here, 'a'), path: join(there, 'a') }), /too old to copy files/)
})

test('parts a linxiq left when it ended are swept a day later, other files never', async t => {
  const { there } = computers(t), old = partOf(join(there, 'a.bin'), 'a'.repeat(32)), fresh = partOf(join(there, 'a.bin'), 'b'.repeat(32)), hidden = join(there, '.mine')
  for (const file of [old, fresh, hidden]) writeFileSync(file, 'x')
  const ago = (Date.now() - 2 * 24 * 3_600_000) / 1000
  for (const file of [old, hidden]) utimesSync(file, ago, ago)
  await sweep(there)
  assert.deepEqual(readdirSync(there).sort(), [hidden, fresh].map(file => file.slice(there.length + 1)).sort())
})

test('only inside the workspace: nothing hidden, nothing a link leads out to, no home folder as a workspace', { skip: process.platform === 'win32' && 'making links needs a right there' }, async t => {
  const { base, here, there, ask } = computers(t), secret = join(base, 'secret.txt')
  writeFileSync(secret, 'secret'); writeFileSync(join(here, '.env'), 'KEY'); mkdirSync(join(here, '.git')); writeFileSync(join(here, '.git', 'config'), 'x'); writeFileSync(join(here, 'a.txt'), 'a')
  symlinkSync(secret, join(here, 'link.txt')); symlinkSync(base, join(here, 'up'))
  const check = await onlyIn([here], { home: join(base, 'home') })
  const refused = { code: 'OUTSIDE_WORKSPACE' }
  for (const local of [secret, join(here, '..', 'secret.txt'), join(here, 'link.txt'), join(here, 'up', 'secret.txt'), join(here, '.env'), join(here, '.git', 'config'), join(base, 'not there')])
    await assert.rejects(sendFile({ ask, local, path: join(there, 'x'), check }), refused, local)
  writeFileSync(join(there, 'from.txt'), 'theirs')
  for (const local of [join(base, 'out.txt'), join(here, 'up', 'out.txt'), join(here, '.env2'), join(here, '.git', 'hooks', 'pre-commit'), join(base, 'new', 'deep', 'x')])
    await assert.rejects(fetchFile({ ask, path: join(there, 'from.txt'), local, check }), refused, local)
  assert.ok(!existsSync(join(base, 'out.txt')) && !existsSync(join(base, 'new')) && !existsSync(join(here, '.git', 'hooks')))
  // Over a link: the link is replaced, what it led to stays.
  await fetchFile({ ask, path: join(there, 'from.txt'), local: join(here, 'link.txt'), overwrite: true, check })
  assert.deepEqual([readFileSync(secret, 'utf8'), readFileSync(join(here, 'link.txt'), 'utf8')], ['secret', 'theirs'])
  assert.equal((await sendFile({ ask, local: join(here, 'a.txt'), path: join(there, 'a.txt'), check })).bytes, 1)
  // The home folder, one around it, and no folder at all are no workspace; one inside the home folder is.
  for (const folders of [[here], [base], ['/'], []]) {
    const none = await onlyIn(folders, { home: here })
    assert.throws(() => none(join(here, 'a.txt')), refused, folders.join())
  }
  mkdirSync(join(here, 'project'))
  ;(await onlyIn([join(here, 'project')], { home: here }))(join(here, 'project', 'a.txt'))
})

test('a folder turned into a link between the check and the opening leads nowhere', { skip: process.platform === 'win32' && 'making links needs a right there' }, async t => {
  const { base, here, there, ask } = computers(t), secrets = join(base, 'secrets'), inside = await onlyIn([here], { home: join(base, 'home') })
  mkdirSync(secrets); mkdirSync(join(here, 'dir'))
  writeFileSync(join(secrets, 'a.txt'), 'secret'); writeFileSync(join(here, 'dir', 'a.txt'), 'mine'); writeFileSync(join(there, 'x'), 'x')
  // Swapped right after the n-th check.
  const swapping = n => path => { inside(path); if (--n === 0) { renameSync(join(here, 'dir'), join(here, 'was')); symlinkSync(secrets, join(here, 'dir')) } }
  const back = () => { rmSync(join(here, 'dir')); renameSync(join(here, 'was'), join(here, 'dir')) }
  await assert.rejects(sendFile({ ask, local: join(here, 'dir', 'a.txt'), path: join(there, 'got'), check: swapping(1) }), { code: 'OUTSIDE_WORKSPACE' })
  back()
  for (const n of [1, 2]) { await assert.rejects(fetchFile({ ask, path: join(there, 'x'), local: join(here, 'dir', 'new.txt'), check: swapping(n) }), { code: 'OUTSIDE_WORKSPACE' }); back() }
  assert.deepEqual([readdirSync(secrets), readdirSync(there)], [['a.txt'], ['x']])
})

test('hundreds of pieces go through the files tool of a computer, and leave a line in its record, not hundreds', async t => {
  const { base, here, there } = computers(t), { connectors, call } = createConnectors({ files: true })
  assert.ok(connectors.get('computer').tools.has('files'))
  const ask = async args => JSON.parse((await call('computer', 'files', args, {})).text)
  const bytes = randomBytes(90 * 1_048_576)
  writeFileSync(join(here, 'a.bin'), bytes)
  const { to } = await sendFile({ ask, local: join(here, 'a.bin'), path: join(there, 'a.bin') })
  assert.equal(statSync(to).size, bytes.length)
  assert.equal((await fetchFile({ ask, path: to, local: join(here, 'b.bin') })).sha256, sha(bytes))
  const control = new OwnerControl({ home: base, settings: {}, runtime: () => null }), lines = []
  control.audit = line => lines.push(line)
  const peer = { deviceId: 'p', signal: new AbortController().signal }
  const guard = (args, ok = true) => control.guard(peer, 'computer', { method: 'tools/call', params: { name: 'files', arguments: args } }, async () => ok ? {} : { message: { result: { isError: true } } })
  await guard({ action: 'put-begin', path: 'a' })
  for (let i = 0; i < 50; i++) await guard({ action: 'put', path: 'a', offset: i })
  await guard({ action: 'put', path: 'b', offset: 9 })
  await guard({ action: 'put', path: 'a', offset: 99 }, false)
  await guard({ action: 'put-end', path: 'a' })
  for (let i = 0; i < 3; i++) await guard({ action: 'read', path: 'a' })
  assert.deepEqual(lines.map(line => [line.action, line.ok]), [['put-begin', true], ['put', true], ['put', true], ['put', false], ['put-end', true], ['read', true], ['read', true], ['read', true]])
})

test('link_files send and fetch: inside the folders the app opened, progress told; elsewhere the command for the Agent\'s own shell', async t => {
  const { base, here, there } = computers(t), { call } = createConnectors({ files: true }), done = [], diagnostics = []
  const pc = { deviceId: 'pc', name: 'TOWER-PC', platform: 'win32', online: true, describe: { product: 'linxiq', appVersion: '1', connectors: [{ type: 'computer', tools: ['files'] }] } }
  const input = new PassThrough(), output = new PassThrough(), waiting = new Map(), told = []
  let roots = [here], asked = 0
  createInterface({ input: output }).on('line', line => {
    const message = JSON.parse(line)
    if (message.method === 'roots/list') { asked++; input.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { roots: roots.map(root => ({ uri: pathToFileURL(root).href })) } }) + '\n') }
    else if (message.method === 'notifications/progress') told.push(message.params)
    else waiting.get(message.id)?.(message)
  })
  const served = serveLocalMcp({ version: 'test', input, output, diagnostic: note => diagnostics.push(note), controller: { agentName: 'codex', command: 'linxiq', devices: async () => [pc], resolve: async () => pc,
    tools: async () => ({ tools: [{ name: 'files', description: 'Files.', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['read', 'write'] }, path: { type: 'string' } }, required: ['action', 'path'] } }] }),
    call: async (deviceId, connector, name, args, options) => { done.push([args.action, options.requestId]); return { content: [{ type: 'text', text: (await call(connector, name, args, { requestId: options.requestId })).text }] } } } })
  t.after(() => { input.end(); return served })
  let next = 1
  const request = (method, params) => new Promise(resolve => { const id = next++; waiting.set(id, resolve); input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  const files = args => request('tools/call', { name: 'link_files', arguments: { device: 'TOWER-PC', ...args }, _meta: { progressToken: 'p1' } }).then(reply => reply.result)
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: { roots: { listChanged: true } }, clientInfo: { name: 'codex', version: '1' } })
  const tool = (await request('tools/list', {})).result.tools.find(item => item.name === 'link_files')
  assert.deepEqual(tool.inputSchema.properties.action.enum, ['read', 'write', 'send', 'fetch'])
  assert.ok(tool.inputSchema.properties.local)

  writeFileSync(join(here, 'a.bin'), randomBytes(2_500_000)); writeFileSync(join(base, 'b.bin'), 'x')
  const sent = await files({ action: 'send', local: join(here, 'a.bin'), path: there })
  assert.notEqual(sent.isError, true, sent.content[0].text)
  assert.match(sent.content[0].text, /^Copied to TOWER-PC: .*a\.bin, 2500000 bytes \(2\.5 MB\).*SHA-256 [0-9a-f]{64}, the same on both computers\.$/)
  assert.deepEqual([told.at(-1).progressToken, told.at(-1).progress, told.at(-1).total], ['p1', 2_500_000, 2_500_000])
  assert.match(done[0][1], /^[a-f0-9]{32}$/)
  assert.ok(done.length > 1, 'composite send uses multiple connector requests')
  assert.equal(new Set(done.map(([, id]) => id)).size, done.length, 'each distinct file part request has its own id')
  assert.equal(diagnostics.find(note => note.phase === 'directory-resolve' && note.outcome === 'started').requestTag,
    createHash('sha256').update(done[0][1]).digest('hex').slice(0, 16), 'first request matches directory trace')
  assert.notEqual((await files({ action: 'fetch', path: join(there, 'a.bin'), local: join(here, 'sub', 'c.bin') })).isError, true)
  assert.equal(asked, 1, 'the folders are asked for once')
  assert.equal(new Set(done.map(([, id]) => id)).size, done.length, 'send and fetch never share a deduplication id')

  const before = done.length
  const refused = await files({ action: 'send', local: join(base, 'b.bin'), path: 'C:\\Users\\me\\b.bin' })
  assert.equal(refused.isError, true)
  assert.match(refused.content[0].text, /not inside your workspace/)
  assert.ok(refused.content[0].text.endsWith(copyCommand({ action: 'send', local: join(base, 'b.bin'), path: 'C:\\Users\\me\\b.bin', device: 'TOWER-PC', as: 'codex' })))
  assert.equal(done.length, before, 'nothing was asked of that computer')
  assert.match((await files({ action: 'send', local: 'a.bin', path: 'x' })).content[0].text, /a full path on this computer/)
  roots = [base]
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' }) + '\n')
  assert.notEqual((await files({ action: 'send', local: join(base, 'b.bin'), path: there })).isError, true)
})

test('the command is one a shell takes as it is', { skip: process.platform === 'win32' && 'quoted for PowerShell there' }, () => {
  assert.equal(copyCommand({ action: 'fetch', local: "/Users/me/it's here", path: 'C:\\a b.txt', device: 'TOWER-PC', as: 'codex', overwrite: true }), `linxiq files fetch 'TOWER-PC:C:\\a b.txt' '/Users/me/it'\\''s here' --overwrite`)
})

test('rc.24: 10 MiB sendFile uses 256 KiB pieces (<=4 concurrent), throttles to serial recovery on link drop, and verifies SHA-256', async t => {
  let inflight = 0, maxInflight = 0, maxPiece = 0, putCalls = 0, droppedOnce = false, drainedAfterDrop = false
  let postDropMaxInflight = 0, postDropChecks = 0
  const { here, there, ask, waits } = computers(t, async (args, run) => {
    if (args.action === 'put') {
      const callNo = ++putCalls
      const len = Buffer.from(args.data, 'base64').length
      if (len > maxPiece) maxPiece = len
      inflight++
      if (inflight > maxInflight) maxInflight = inflight
      if (drainedAfterDrop && postDropChecks < 3) {
        postDropChecks++
        if (inflight > postDropMaxInflight) postDropMaxInflight = inflight
      }
      try {
        await new Promise(r => setTimeout(r, 2))
        // Simulate a transport drop right around 1.0 MB (5th 256 KiB piece).
        if (!droppedOnce && callNo === 5) {
          droppedOnce = true
          throw Object.assign(new Error('RPC link.mcp terminated because the remote transport closed'), { code: 'TRANSPORT_CLOSED' })
        }
        return await run(args)
      } finally {
        inflight--
        if (droppedOnce && inflight === 0) drainedAfterDrop = true
      }
    }
    return run(args)
  })
  const size = 10 * 1024 * 1024
  const bytes = randomBytes(size)
  const from = join(here, 'ten-mib.bin')
  writeFileSync(from, bytes)
  const sent = await sendFile({ ask, waits, local: from, path: join(there, 'ten-mib.bin') })
  assert.equal(sent.bytes, size)
  assert.equal(sent.sha256, sha(bytes))
  assert.ok(readFileSync(sent.to).equals(bytes))
  assert.equal(maxPiece, SEND_PIECE_BYTES, 'sendFile must split into 256 KiB pieces')
  assert.ok(maxInflight <= 4, `expected <=4 concurrent puts, saw ${maxInflight}`)
  assert.equal(droppedOnce, true)
  assert.ok(postDropChecks >= 1, 'expected recovery pieces after transport drop')
  assert.equal(postDropMaxInflight, 1, 'recovery after link drop must throttle to serial (window=1)')
})
