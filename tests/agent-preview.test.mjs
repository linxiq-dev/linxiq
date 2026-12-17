// The read-only preview of an Agent (agent-preview.js): opening it, and ending it so that nobody looks any more.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAgentPreview } from '../products/linxiq-computer/agent-preview.js'

const device = { deviceId: 'd1', name: 'example-pc', online: true }

function scene(t, { desktop = false, openDesktop = async () => ({ deviceId: 'd1' }), closeDesktop, refuse = false, slow } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lx-preview-')), argv = process.argv[1]
  mkdirSync(join(dir, 'preview'))
  writeFileSync(join(dir, 'preview', 'index.html'), '<p>preview</p>')
  process.argv[1] = join(dir, 'linxiq.mjs')
  const calls = [], asked = []
  let count = 0
  const rpc = async (name, { request }) => {
    calls.push([name.replace('deviceTools/', ''), request.viewId].filter(Boolean).join(' '))
    if (name.endsWith('screenOpen')) { await slow; return { id: `v${++count}`, video: true } }
    if (name.endsWith('screenClose') && refuse) throw new Error('timed out')
    return {}
  }
  const preview = createAgentPreview({
    controller: async () => ({ connect: async () => ({ client: { rpc } }) }), name: 'Codex',
    canUseDesktop: async () => desktop, openDesktop,
    closeDesktop: async target => { asked.push(target.deviceId); return closeDesktop ? closeDesktop() : { closed: true } },
  })
  process.argv[1] = argv
  t.after(() => { preview.close(); rmSync(dir, { recursive: true, force: true }) })
  const page = url => ({
    state: () => fetch(url + 'state').then(reply => reply.status),
    rpc: (method, args = {}) => fetch(url + 'rpc', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: new URL(url).origin }, body: JSON.stringify({ method, args }) }).then(async reply => ({ status: reply.status, ...await reply.json() })),
  })
  return { preview, calls, asked, page }
}

test('停下时结束预览：那台电脑上不再有人在看，页面说已关闭；再打开是新的一次', async t => {
  const { preview, calls, page } = scene(t)
  const { url } = await preview.open(device), shown = page(url)
  assert.equal((await shown.rpc('previewOpen')).id, 'v1')
  assert.equal(preview.shows('d1'), true)
  assert.deepEqual(await preview.end(device), { ended: true, sure: true })
  assert.deepEqual(calls, ['screenOpen', 'screenClose v1'], 'told to that computer, not left to run out')
  assert.equal(preview.shows('d1'), false)
  assert.equal(await shown.state(), 404)
  assert.equal((await shown.rpc('previewOpen')).status, 404, 'an open tab cannot start looking again')
  assert.deepEqual(await preview.end(device), { ended: false, sure: true })
  assert.equal(preview.begin(device, { action: 'click' }), undefined, 'the next step there does not open it again')
  const again = await preview.open(device)
  assert.notEqual(again.url, url)
  assert.equal(await page(again.url).state(), 200)
})

test('没有桌面的电脑没有预览：不去打开它的终端，也不打开一个空页面', async t => {
  const { preview, asked } = scene(t, { desktop: true, openDesktop: async () => assert.fail('nothing to open') })
  const server = { ...device, platform: 'linux' }, box = { ...device, describe: { desktop: false } }
  for (const one of [server, box]) {
    await assert.rejects(preview.open(one), /没有桌面/)
    assert.equal(preview.begin(one, { action: 'click' }), undefined)
  }
  assert.equal(preview.shows('d1'), false)
  assert.deepEqual(asked, [])
})

test('那台电脑没有确认时如实说，不说已经断开', async t => {
  const { preview, page } = scene(t, { refuse: true })
  await page((await preview.open(device)).url).rpc('previewOpen')
  assert.deepEqual(await preview.end(device), { ended: true, sure: false })
})

test('正在连接时结束：连上以后马上断开，不留下一个没人管的查看', async t => {
  let connected
  const { preview, calls, page } = scene(t, { slow: new Promise(resolve => { connected = resolve }) })
  const opening = page((await preview.open(device)).url).rpc('previewOpen')
  for (let i = 0; i < 100 && !calls.length; i++) await new Promise(resolve => setTimeout(resolve, 10))
  await preview.end(device)
  connected()
  assert.equal((await opening).status, 400)
  assert.deepEqual(calls, ['screenOpen', 'screenClose v1'])
})

test('本机灵栖为预览开的窗口一起关；用户自己早就开着的、已经接手控制的，都留给用户', async t => {
  const own = scene(t, { desktop: true })
  assert.deepEqual(await own.preview.open(device), { desktop: true })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(own.preview.shows('d1'), true)
  assert.deepEqual(await own.preview.end(device), { ended: true, sure: true })
  assert.deepEqual(own.asked, ['d1'])

  const theirs = scene(t, { desktop: true, openDesktop: async () => ({ deviceId: 'd1', already: true }) })
  await theirs.preview.open(device)
  assert.deepEqual(await theirs.preview.end(device), { ended: true, sure: true })
  assert.deepEqual(theirs.asked, [], 'their window is not touched')

  const taken = scene(t, { desktop: true, closeDesktop: () => ({ kept: true }) })
  await taken.preview.open(device)
  assert.deepEqual(await taken.preview.end(device), { ended: true, sure: true, kept: true })
})
