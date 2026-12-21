import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createKeeper } from '../products/linxiq-computer/agent-runtime/keeper.js'
import { ancestors, descendants } from '../products/linxiq-computer/agent-runtime/processes.js'
import { startable } from '../products/linxiq-computer/agent-runtime/connection.js'
import { askElsewhere, computerNamed, sessionAt, sessionName } from '../products/linxiq-computer/agent-runtime/remote.js'
import { createAgentRuntime } from '../products/linxiq-computer/agent-runtime/client.js'
import { createAllowedAgents } from '../products/linxiq-computer/agent-runtime/allowed.js'
import { createAgentsPage } from '../products/linxiq-computer/agents-window.js'
import { askKeeper, askPipe } from '../products/linxiq-computer/agent-runtime/pipe.js'
import { createAdapters } from '../products/linxiq-computer/agent-runtime/adapters.js'
import { accessWithin, findCommand, steersByPrompt } from '../products/linxiq-computer/agent-runtime/catalog.js'
import { runAgentRuntimeCli } from '../products/linxiq-computer/agent-runtime/cli.js'
import { transcript, transcriptText } from '../products/linxiq-computer/agent-runtime/transcript.js'
import { commandAgent } from '../products/linxiq-computer/agent-tool.js'
import { OwnerControl } from '../products/linxiq-computer/control.js'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'
import { runMcpHub } from '../products/linxiq-computer/mcp-hub.js'

const FAKE = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url))
/** What a test leaves is undone last thing first: on Windows a folder goes only after the Agent that works in it. */
const undone = new WeakMap()
function after(t, step) {
  if (!undone.has(t)) {
    undone.set(t, [])
    t.after(async () => { for (const last of undone.get(t).reverse()) await last() })
  }
  undone.get(t).push(step)
}
const folder = t => { const dir = mkdtempSync(join(tmpdir(), 'lxa-')); after(t, () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 })); return dir }

const posix = { skip: process.platform === 'win32' && 'the fake Agent is a script' }

function keeper(t, { steer = 'method', home = folder(t), ...options } = {}) {
  const made = createKeeper({ home, version: 'test', environment: async () => ({ PATH: process.env.PATH, FAKE_STEER: steer, FAKE_STORE: home }), adapter: async () => assert.fail('no adapter wanted'),
    agents: () => [{ id: 'fake', name: 'Fake', command: process.execPath, args: [FAKE], steers: steer === 'prompt' ? [1, 5, 0] : undefined, modes: { edit: 'accept-edits' } }], ...options })
  after(t, () => made.close())
  return { home, keeper: made, ask: (method, params) => made.handle(method, params) }
}
const start = (ask, home, task, more = {}) => ask('start', { agent: 'fake', cwd: home, task, ...more }).then(({ session }) => session)
const done = async (ask, id, until = info => !['starting', 'running', 'waiting'].includes(info.state)) => {
  for (let i = 0; i < 200; i++) { const { session } = await ask('wait', { session: id, after: i ? session_.signal : undefined, waitMs: 2000 }); var session_ = session; if (until(session)) return session }
  assert.fail('It never got there')
}

test('at "folder" the conversation is given back once nothing is left to do, and tried again when that did not work', posix, async t => {
  const home = folder(t), work = realpathSync(folder(t)), given = []
  let fails = 1
  const agent = { id: 'fake', name: 'Fake', command: process.execPath, args: [FAKE], folder: { mode: 'accept-edits', platforms: [process.platform], ready: async () => ({}),
    giveBack: async ({ thread, cwd }) => { given.push([thread, cwd]); if (fails-- > 0) throw new Error('busy') } } }
  const { ask } = keeper(t, { home, agents: () => [agent], parkMs: 200 })
  const { session: { id } } = await ask('start', { agent: 'fake', cwd: work, task: 'tools please', access: 'folder' })
  const { nativeId } = await done(ask, id), held = () => JSON.parse(readFileSync(join(home, 'agent-sessions', id, 'session.json'), 'utf8')).held
  for (let i = 0; given.length < 2 || held(); i++) { assert.ok(i < 200); await delay(20) }
  assert.deepEqual(given, [[nativeId, work], [nativeId, work]])
  // Taken up again, it is linxiq's until that is done as well; one that is gone is not asked after for ever.
  fails = 99
  await ask('send', { session: id, text: 'tools please' }); await done(ask, id)
  for (let i = 0; given.length < 5 || held(); i++) { assert.ok(i < 200); await delay(20) }
  await delay(600)
  assert.equal(given.length, 5)
})

test('a session: the Agent starts with the mode and model wanted, works, and its last words are the answer', async t => {
  const { ask, home } = keeper(t)
  const begun = await start(ask, home, 'tools please', { model: 'large', by: 'claude-code' })
  assert.equal(begun.state, 'running')
  assert.equal(begun.title, 'tools please')
  const info = await done(ask, begun.id)
  assert.equal(info.last.stopReason, 'end_turn')
  assert.equal(info.last.reply, 'It says hello.')
  assert.equal(info.by, 'claude-code')
  const { text, next } = await ask('read', { session: info.id })
  assert.equal(text, '[任务] tools please\nLet me look.\n[工具] ✓ Read notes.txt\nIt says hello.\n[结束] end_turn')
  assert.equal((await ask('read', { session: info.id, since: next })).text, '')
  await ask('send', { session: info.id, text: 'env' })
  assert.match((await done(ask, info.id)).last.reply, /mode accept-edits model large$/)
  const raw = await ask('read', { session: info.id, raw: true })
  assert.ok(raw.entries.some(entry => entry.from === 'agent' && entry.method === 'session/update'), 'the protocol as it came')
  assert.deepEqual(raw.entries.map(entry => entry.seq), raw.entries.map((_, i) => i + 1))
  await assert.rejects(start(ask, home, 'x', { model: 'huge' }), /has no model "huge"; it has small, large/)
})

for (const steer of ['method', 'prompt', 'none']) test(`a word while it works, Agent steering by ${steer}`, async t => {
  const { ask, home } = keeper(t, { steer })
  const { id } = await start(ask, home, 'slow')
  while (!(await ask('read', { session: id })).text.includes('Working')) await delay(10)
  if (steer === 'none') {
    assert.equal((await ask('send', { session: id, text: 'say later' })).delivered, 'queued')
    await delay(50)
    assert.equal((await ask('wait', { session: id, waitMs: 0 })).session.queued, 1)
    return
  }
  assert.equal((await ask('send', { session: id, text: 'turn left' })).delivered, 'steered')
  const info = await done(ask, id)
  assert.equal(info.turns, 1)
  assert.match(info.last.reply, /Now: turn left$/)
})

test('queued messages are turns of their own, and stop ends the turn and what waits', async t => {
  const { ask, home } = keeper(t)
  const { id } = await start(ask, home, 'slow')
  assert.equal((await ask('send', { session: id, text: 'say one', queue: true })).delivered, 'queued')
  await ask('stop', { session: id })
  let info = await done(ask, id)
  assert.equal(info.last.stopReason, 'cancelled')
  assert.equal(info.turns, 1)
  const { next } = await ask('read', { session: id })
  await ask('send', { session: id, text: 'slow' })
  while (!(await ask('read', { session: id, since: next })).text.includes('Working')) await delay(10)
  await ask('send', { session: id, text: 'say two', queue: true })
  assert.equal((await ask('send', { session: id, text: 'go on' })).delivered, 'steered')
  info = await done(ask, id, session => session.turns >= 3 && session.state === 'idle')
  assert.equal(info.last.reply, 'two')
  assert.match((await ask('read', { session: id, since: next })).text, /Now: go on/)
})

test('an Agent that does not act on stop is ended, and the next message takes the conversation up again', async t => {
  const { ask, home } = keeper(t, { stopMs: 100 })
  const { id } = await start(ask, home, 'deaf')
  await ask('stop', { session: id })
  const info = await done(ask, id)
  assert.equal(info.last.stopReason, 'cancelled')
  assert.equal(info.live, false)
  await ask('send', { session: id, text: 'history' })
  assert.equal((await done(ask, id)).last.reply, 'deaf')
})

test('stop ends what the Agent still runs as well; what is said meanwhile is the next turn', async t => {
  const { ask, home } = keeper(t)
  const { id } = await start(ask, home, 'hold')
  let pid
  while (!(pid = Number(/pid (\d+)/.exec((await ask('read', { session: id })).text)?.[1]))) await delay(10)
  const there = () => { try { process.kill(pid, 0); return true } catch { return false } }
  assert.ok(there())
  await ask('stop', { session: id })
  await ask('send', { session: id, text: 'history' })
  const info = await done(ask, id, session => session.turns === 2 && session.state === 'idle')
  assert.equal(info.last.reply, 'hold')
  assert.equal(there(), false, 'the program it had started')
})

test('a step it asks about: the person allows, a commander only refuses', async t => {
  const { ask, home } = keeper(t)
  const { id } = await start(ask, home, 'permit')
  const held = await done(ask, id, info => info.asks.length)
  assert.equal(held.state, 'waiting')
  assert.deepEqual(held.asks[0].details, ['rm -rf build'])
  await assert.rejects(ask('answer', { session: id, ask: held.asks[0].id, decision: 'allow' }), { code: 'PERSON_ONLY' })
  assert.equal((await ask('asks', {})).asks.length, 1)
  await ask('answer', { session: id, ask: held.asks[0].id, decision: 'allow', person: true, by: 'person' })
  assert.equal((await done(ask, id)).last.reply, 'Decision: yes')
  await assert.rejects(ask('answer', { session: id, ask: held.asks[0].id, decision: 'reject' }), { code: 'ASK_GONE' })

  const { id: other } = await start(ask, home, 'permit')
  const again = await done(ask, other, info => info.asks.length)
  await ask('answer', { session: other, ask: again.asks[0].id, decision: 'reject', by: 'codex' })
  assert.equal((await done(ask, other)).last.reply, 'Decision: no')
  assert.match((await ask('read', { session: other })).text, /\[答复\] reject \(codex\): Run a command/)
})

test('an Agent that ends its turn at a refusal: the turn says why, and the reason given goes on as the next one', async t => {
  const { ask, home } = keeper(t)
  const { id } = await start(ask, home, 'permit strict')
  const { asks: [first] } = await done(ask, id, info => info.asks.length)
  await ask('answer', { session: id, ask: first.id, decision: 'reject' })
  const info = await done(ask, id)
  assert.equal(info.last.stopReason, 'cancelled')
  assert.equal(info.last.refused, 'Run a command')
  await ask('send', { session: id, text: 'permit strict' })
  const { asks: [second] } = await done(ask, id, session => session.asks.length)
  await ask('answer', { session: id, ask: second.id, decision: 'reject', reason: 'say then leave it' })
  assert.equal((await done(ask, id, session => session.turns === 3 && session.state === 'idle')).last.reply, 'then leave it')
})

test('read refuses and full allows by themselves; stopping takes a question back', async t => {
  const { ask, home } = keeper(t)
  assert.equal((await done(ask, (await start(ask, home, 'permit', { access: 'read' })).id)).last.reply, 'Decision: no')
  assert.equal((await done(ask, (await start(ask, home, 'permit', { access: 'full' })).id)).last.reply, 'Decision: yes')
  const { id } = await start(ask, home, 'permit')
  await done(ask, id, info => info.asks.length)
  await ask('stop', { session: id })
  const info = await done(ask, id)
  assert.equal(info.last.stopReason, 'cancelled')
  assert.equal(info.asks.length, 0)
})

test('a question of its own is the commander\'s to answer', async t => {
  const { ask, home } = keeper(t)
  const { id } = await start(ask, home, 'ask')
  const { asks: [question] } = await done(ask, id, info => info.asks.length)
  assert.equal(question.kind, 'question')
  assert.deepEqual(question.fields, [{ name: 'colour', type: 'string', choices: ['red', 'blue'], required: true }])
  assert.equal((await ask('asks', {})).asks.length, 0, 'not the person\'s')
  await assert.rejects(ask('answer', { session: id, ask: question.id, values: {} }), /colour/)
  await ask('answer', { session: id, ask: question.id, values: { colour: 'blue' } })
  assert.equal((await done(ask, id)).last.reply, 'Answer: accept blue')
})

test('an Agent that dies says so, and the session goes on from where it was', async t => {
  const { ask, home } = keeper(t)
  const { id } = await start(ask, home, 'say hello')
  await done(ask, id)
  await ask('send', { session: id, text: 'crash' })
  const info = await done(ask, id)
  assert.match(info.last.error, /Fake ended/)
  await ask('send', { session: id, text: 'history' })
  assert.equal((await done(ask, id)).last.reply, 'say hello | crash')
})

test('sessions outlive their keeper; one at work then is told as ended', async t => {
  const first = keeper(t)
  const { id } = await start(first.ask, first.home, 'say hello')
  await done(first.ask, id)
  const { id: cut } = await start(first.ask, first.home, 'slow')
  await first.keeper.close()
  // As after the computer went down in the middle of it.
  const file = join(first.home, 'agent-sessions', cut, 'session.json')
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), state: 'running' }))
  const { ask } = keeper(t, { home: first.home })
  const { sessions } = await ask('sessions', {})
  assert.equal(sessions.length, 2)
  assert.match(sessions.find(item => item.id === cut).last.error, /while it worked/)
  await ask('send', { session: id.slice(0, 5), text: 'history' })
  assert.equal((await done(ask, id)).last.reply, 'say hello')
  assert.match((await ask('read', { session: id })).text, /say hello[\s\S]*history/)
})

test('an idle session lets its process go', async t => {
  const { ask, home } = keeper(t, { parkMs: 30 })
  const { id } = await start(ask, home, 'say hello')
  await done(ask, id)
  for (let i = 0; i < 100 && (await ask('wait', { session: id, waitMs: 0 })).session.live; i++) await delay(20)
  assert.equal((await ask('wait', { session: id, waitMs: 0 })).session.live, false)
  await ask('send', { session: id, text: 'history' })
  assert.equal((await done(ask, id)).last.reply, 'say hello')
})

test('an Agent at work here may have others run, and those none further: known by the process that asks', posix, async t => {
  const { ask, home } = keeper(t)
  const pidOf = async id => Number(/pid (\d+)/.exec((await done(ask, id)).last.reply)[1])
  const first = await start(ask, home, 'env', { caller: process.pid })
  const second = await start(ask, home, 'env', { caller: await pidOf(first.id) })
  const depth = id => JSON.parse(readFileSync(join(home, 'agent-sessions', id, 'session.json'), 'utf8'))
  assert.deepEqual([depth(first.id).depth, depth(second.id).depth, depth(second.id).parent], [1, 2, first.id])
  await assert.rejects(start(ask, home, 'env', { caller: await pidOf(second.id) }), { code: 'TOO_DEEP' })
  // What an Agent starts (its linxiq tools, a command) asks as that Agent.
  const third = await start(ask, home, 'tool')
  assert.equal(depth((await start(ask, home, 'env', { caller: await pidOf(third.id) })).id).parent, third.id)
})

test('the same request again does nothing new; wrong ones are told why', async t => {
  const { ask, home } = keeper(t)
  const [one, two] = await Promise.all([start(ask, home, 'say hi', { requestId: 'r1' }), start(ask, home, 'say hi', { requestId: 'r1' })])
  assert.equal(one.id, two.id)
  assert.equal((await ask('sessions', {})).sessions.length, 1)
  await assert.rejects(start(ask, home, 'x', { cwd: join(home, 'nowhere') }), /Not a folder/)
  await assert.rejects(ask('start', { agent: 'other', cwd: home, task: 'x' }), /other is not installed on this computer; installed: fake/)
  await assert.rejects(ask('send', { session: 'ffffffff', text: 'x' }), { code: 'NO_SESSION' })
  await assert.rejects(ask('start', { agent: 'fake', cwd: home }), /start needs task/)
  await assert.rejects(start(ask, home, 'x', { images: [join(home, 'a.txt')] }), /Not an image/)
  writeFileSync(join(home, 'a.png'), 'png')
  assert.equal((await done(ask, (await start(ask, home, 'say look', { images: [join(home, 'a.png')] })).id)).last.reply, 'look +image')
  assert.deepEqual((await ask('sessions', { agent: 'fake', history: true })).history[0], { resume: 'old-1', title: 'Earlier work', cwd: '/work', updatedAt: '2026-12-01T00:00:00Z' })
})

test('access "folder": only where a sandbox holds the Agent, taken up before it works, and whatever it asks is refused', async t => {
  const places = []
  const fake = more => ({ agents: () => [{ id: 'fake', name: 'Fake', command: process.execPath, args: [FAKE], modes: { edit: 'accept-edits' }, ...more }], platform: 'lab' })
  const { ask, home } = keeper(t, fake({ folder: { mode: 'accept-edits', platforms: ['lab'], ready: async place => { places.push(place); return { env: { ...place.env, TMPDIR: place.temp } } } } }))
  assert.deepEqual((await ask('agents', {})).agents, [{ id: 'fake', name: 'Fake', folder: true }])
  const { id } = await start(ask, home, 'steps look build', { access: 'folder' })
  const info = await done(ask, id)
  assert.deepEqual([info.access, info.last.reply], ['folder', 'Decisions: no no'])
  assert.equal((await ask('read', { session: id })).text.includes('[请求]'), false, 'nobody is asked')
  assert.deepEqual([places[0].cwd, places[0].home, places[0].temp], [realpathSync(home), home, join(home, 'agent-sessions', id, 'tmp')])
  if (process.platform !== 'win32') { // No sh there for the Agent of these tests to say it with.
    await ask('send', { session: id, text: 'sh echo $TMPDIR' })
    assert.equal((await done(ask, id)).last.reply, places[0].temp)
  }

  // No sandbox at all, one not proven on this system, one that cannot be set up, one the Agent does not take up.
  const refused = async (more, why) => {
    const other = keeper(t, fake(more))
    await assert.rejects(start(other.ask, other.home, 'x', { access: 'folder' }), { code: 'ACCESS_UNAVAILABLE', message: why })
    return other
  }
  const bare = await refused({}, /"folder" is not available for Fake on this computer/)
  assert.deepEqual((await bare.ask('sessions', {})).sessions, [])
  assert.deepEqual((await bare.ask('agents', {})).agents, [{ id: 'fake', name: 'Fake' }])
  await refused({ folder: { mode: 'accept-edits', platforms: ['elsewhere'], ready: () => assert.fail('not here') } }, /not available/)
  await refused({ folder: { mode: 'accept-edits', platforms: ['lab'], ready: async () => { throw Object.assign(new Error('it let a file through'), { code: 'ACCESS_UNAVAILABLE' }) } } }, /it let a file through/)
  await refused({ folder: { mode: 'sealed', platforms: ['lab'], ready: async () => ({}) } }, /did not take up the sandbox/)
})

test('limits of a turn: the step or the time beyond them stops it, what it did stays, and it goes on when told', async t => {
  const { ask, home } = keeper(t)
  const { id } = await start(ask, home, 'steps a b c d', { access: 'full', maxSteps: 2 })
  let info = await done(ask, id)
  assert.equal(info.state, 'limit')
  assert.doesNotMatch((await ask('read', { session: id })).text, /allow \([^)]*\): Run c/, 'the step beyond is not allowed any more')
  assert.deepEqual([info.last.limit, info.last.steps, info.last.stopReason, info.limits], ['maxSteps', 3, 'cancelled', { maxSteps: 2 }])
  assert.match((await ask('read', { session: id })).text, /Run a\n[\s\S]*limit reached: maxSteps 2\n[\s\S]*\[结束\] cancelled$/)
  // As many again with the next message; a turn within them ends by itself.
  await ask('send', { session: id, text: 'steps e f' })
  info = await done(ask, id)
  assert.deepEqual([info.state, info.last.reply, info.last.limit], ['idle', 'Decisions: yes yes', undefined])

  // Time, for one that works on and leaves a program running; what waits after it does not start by itself.
  const { id: slow } = await start(ask, home, 'hold', { maxMs: 400 })
  await ask('send', { session: slow, text: 'say more', queue: true })
  info = await done(ask, slow)
  assert.deepEqual([info.state, info.last.limit, info.turns], ['limit', 'maxMs', 1])
  const pid = Number(/pid (\d+)/.exec(info.last.reply)[1])
  for (let i = 0; i < 100; i++) { try { process.kill(pid, 0) } catch { break } await delay(50) }
  assert.throws(() => process.kill(pid, 0), 'what it still ran is ended')
  await ask('send', { session: slow, text: 'history' })
  assert.equal((await done(ask, slow)).last.reply, 'hold')
  for (const wrong of [{ maxMs: 0 }, { maxMs: null }, { maxSteps: 1.5 }, { maxSteps: '3' }, { maxMs: 1e12 }]) await assert.rejects(start(ask, home, 'x', wrong), { code: 'INVALID' })
  // linxiq was ended meanwhile: it still stands at its limit.
  const { id: third } = await start(ask, home, 'steps a b', { access: 'full', maxSteps: 1 })
  await done(ask, third)
  const { ask: later } = keeper(t, { home })
  assert.equal((await later('sessions', {})).sessions.find(item => item.id === third).state, 'limit')
})

test('a session for a task carries its ref, and what it did is handed over once, also after a restart', async t => {
  const first = keeper(t), { ask, home } = first
  const { id } = await start(ask, home, 'steps look build', { access: 'full', ref: ' ACME / 12 ' })
  assert.equal((await done(ask, id)).ref, 'ACME / 12')
  assert.match((await ask('read', { session: id })).text, /^\[任务\] \(ACME \/ 12\) steps look build/)
  const plain = await start(ask, home, 'steps look', { access: 'full' })
  await done(ask, plain.id)
  const { lines, next } = await ask('records', {})
  assert.ok(lines.every(line => line.session === id && line.ref === 'ACME / 12' && line.event === 'agent-work' && line.agent === 'fake'), 'only those with a ref')
  assert.deepEqual(lines.map(({ did, title, decision, stopReason }) => [did, title ?? stopReason, decision]), [['turn', undefined, undefined], ['answered', 'Find `*.md`', 'allow'], ['answered', 'Run build', 'allow'],
    ['step', 'Find `*.md`', undefined], ['step', 'build', undefined], ['turn-end', 'end_turn', undefined]])
  assert.ok(!JSON.stringify(lines).includes('steps look build'), 'what was done, not what was said')
  assert.ok(lines.filter(line => line.did === 'step').every(line => line.ok === undefined), 'the Agent did not say how these went: they are not put down as failed')
  // Until linxiq says it has them they are given again.
  assert.equal((await ask('records', {})).lines.length, lines.length)
  await first.keeper.close()
  const { ask: later } = keeper(t, { home })
  assert.equal((await later('records', {})).lines.length, lines.length)
  assert.equal((await later('records', { taken: next })).lines.length, 0)
  await later('send', { session: id, text: 'tools' })
  await done(later, id)
  assert.deepEqual((await later('records', {})).lines.map(line => [line.did, line.title, line.ok]), [['turn', undefined, undefined], ['step', 'Read notes.txt', true], ['turn-end', undefined, undefined]])
  for (const ref of ['', ' ', 'x'.repeat(121), 'two\nlines', 12, null]) await assert.rejects(start(later, home, 'x', { ref }), /ref: 1–120 characters/)
})

test('what an Agent at work for a task has others do carries the same ref', posix, async t => {
  const { ask, home } = keeper(t)
  const first = await start(ask, home, 'env', { ref: 'ACME-12' })
  const caller = Number(/pid (\d+)/.exec((await done(ask, first.id)).last.reply)[1])
  assert.equal((await start(ask, home, 'say x', { caller })).ref, 'ACME-12')
  assert.equal((await start(ask, home, 'say x', { caller, ref: 'ACME-13' })).ref, 'ACME-13')
  // For those it has work on another computer, which cannot look it up here.
  assert.deepEqual(await ask('depth', { caller }), { depth: 1, ref: 'ACME-12' })
  assert.deepEqual(await ask('depth', { caller: process.pid }), { depth: 0 })
})

// ── linxiq's side ───────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The keeper as its own process, for a person whose home is `home` and whose shell finds the fake Agent as `gemini`, ahead
 * of one really installed here.
 */
function runtime(t, options = {}) {
  const home = folder(t), bin = join(home, '.local', 'bin')
  mkdirSync(bin, { recursive: true })
  symlinkSync(FAKE, join(bin, 'gemini'))
  writeFileSync(join(home, '.profile'), `export PATH="${bin}:$PATH" FAKE_STORE="${home}"\n`)
  const main = fileURLToPath(new URL('../products/linxiq-computer/agent-runtime/keeper-main.mjs', import.meta.url))
  const pids = new Set()
  const made = createAgentRuntime({ home, version: 'dev', device: 'LAB-PC', ...options, launch: async () => {
    const { spawn } = await import('node:child_process')
    const child = spawn(process.execPath, [main, home], { detached: true, stdio: 'ignore', env: { HOME: home, SHELL: '/bin/sh', PATH: process.env.PATH } })
    child.unref(); pids.add(child.pid)
  } })
  after(t, async () => { made.close(); await askKeeper(home, 'quit').catch(() => {}); await delay(100); for (const pid of pids) try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } })
  return { home, runtime: made, call: params => made.handle(params) }
}

test('linxiq starts the keeper when it is wanted, and the person is asked what only they may allow', posix, async t => {
  const steps = []
  let allow
  const { call, home } = runtime(t, { confirm: step => { steps.push(step); return new Promise((resolve, reject) => { allow = ok => ok ? resolve({ allowed: true }) : reject(Object.assign(new Error('no'), { refused: true })) }) } })
  const { agents, limit } = await call({ action: 'agents' })
  assert.ok(agents.some(agent => agent.id === 'gemini'))
  assert.equal(limit, 'edit')
  const { session } = await call({ action: 'start', agent: 'gemini', cwd: home, task: 'permit' })
  for (let i = 0; i < 100 && !steps.length; i++) await delay(20)
  assert.equal(steps[0].title, '让 LAB-PC 上的 Gemini CLI 自己动手干活')
  assert.match(steps[0].details.join('\n'), /只问这一次.*收回/)
  assert.match(steps[0].technical, /Run a command\nrm -rf build/)
  // Whoever commands cannot say it is the person.
  const { asks: [held] } = (await call({ action: 'wait', session: session.id })).session
  await assert.rejects(call({ action: 'answer', session: session.id, ask: held.id, decision: 'allow', person: true }), { code: 'PERSON_ONLY' })
  allow(true)
  let info = (await call({ action: 'wait', session: session.id, after: held && 1, waitMs: 5000 })).session
  assert.equal(info.last.reply, 'Decision: yes')
  // Asked once: it goes on by itself from then on, in other sessions too.
  const other = (await call({ action: 'start', agent: 'gemini', cwd: home, task: 'steps look build tool test' })).session
  info = await settled(call, other.id)
  assert.equal(info.last.reply, 'Decisions: yes yes yes yes')
  assert.equal(steps.length, 1)
})

/** A session once its turn is over, whatever it asked meanwhile. */
async function settled(call, session) {
  for (let i = 0; i < 40; i++) {
    const { session: info } = await call({ action: 'wait', session, after: 1_000_000, waitMs: 500 })
    if (!['starting', 'running', 'waiting'].includes(info.state)) return info
  }
  throw new Error('it still works')
}
const no = () => Object.assign(new Error('no'), { refused: true })

test('an Agent\'s steps: what only looks asks no one, all the rest is one question; a no holds for the session', posix, async t => {
  const steps = [], allowed = createAllowedAgents({ home: mkdtempSync(join(tmpdir(), 'linxiq-allowed-')) })
  let answer = async () => { throw no() }
  const { call, home } = runtime(t, { allowed, confirm: step => { steps.push(step); return answer(step) } })
  const start = (task, more) => call({ action: 'start', agent: 'gemini', cwd: home, task, ...more }).then(({ session }) => session.id)
  // It only looks: nothing to ask, whatever it may do.
  assert.equal((await settled(call, await start('steps look look'))).last.reply, 'Decisions: yes yes')
  assert.equal((await settled(call, await start('steps look build', { access: 'read' }))).last.reply, 'Decisions: yes no')
  assert.equal(steps.length, 0)
  // Refused: the rest of this session is refused without another email, the next turn too.
  const refused = await start('steps build test tool')
  const did = async session => { await settled(call, session); await delay(50); await settled(call, session); return (await call({ action: 'read', session })).text }
  const text = await did(refused)
  assert.match(text, /Decisions: no no no/)
  assert.equal(text.match(/\[任务\] The person has not let/g).length, 1, 'told why once')
  await call({ action: 'send', session: refused, text: 'steps build' })
  assert.match(await did(refused), /Decisions: no$/m)
  assert.equal(steps.length, 1)
  // The request named the tool by its id alone: the person reads what it is.
  answer = async () => ({ allowed: true, by: 'me@example.test' })
  assert.equal((await settled(call, await start('steps tool build'))).last.reply, 'Decisions: yes yes')
  assert.equal(steps.length, 2)
  assert.match(steps[1].technical, /mcp__linxiq__link_devices/)
  assert.doesNotMatch(steps[1].details.join('\n'), /mcp__/, 'what only a programmer reads is folded away')
  assert.deepEqual(allowed.list().map(({ agent, by }) => [agent, by]), [['gemini', 'me@example.test']])
  // Taken back: asked again. With access "ask", every step is.
  allowed.revoke('gemini')
  assert.equal((await settled(call, await start('steps build'))).last.reply, 'Decisions: yes')
  assert.equal(steps.length, 3)
  assert.equal((await settled(call, await start('steps build look test', { access: 'ask' }))).last.reply, 'Decisions: yes yes yes')
  assert.deepEqual(steps.slice(3).map(step => step.title), ['LAB-PC 上的 Gemini CLI 要做下一步', 'LAB-PC 上的 Gemini CLI 要做下一步'])
  assert.throws(() => allowed.revoke('codex'), /没有/)
})

test('where the person lets Agents run commands, one working there is not asked about', posix, async t => {
  const steps = []
  const { call, home } = runtime(t, { trusting: () => true, confirm: async step => { steps.push(step); return { allowed: true } } })
  const run = async (task, more) => (await settled(call, (await call({ action: 'start', agent: 'gemini', cwd: home, task, ...more })).session.id)).last.reply
  assert.equal(await run('steps build test tool'), 'Decisions: yes yes yes')
  assert.equal(steps.length, 0)
  assert.equal(await run('steps build', { access: 'ask' }), 'Decisions: yes')
  assert.equal(steps.length, 1, 'a session that is to ask still does')
})

test('an Agent\'s steps: no answer in time holds for the turn; two sessions ask once; a person who wants every command confirmed is asked each', posix, async t => {
  const steps = []
  let answer = async () => { throw new Error('nobody answered') }, every = false
  const { call, home } = runtime(t, { each: () => every, confirm: step => { steps.push(step); return answer(step) } })
  const start = task => call({ action: 'start', agent: 'gemini', cwd: home, task }).then(({ session }) => session.id)
  const away = await start('steps build test')
  await settled(call, away); await delay(50); await settled(call, away)
  assert.match((await call({ action: 'read', session: away })).text, /Decisions: no no/)
  assert.equal(steps.length, 1)
  // Back again: the next message asks anew, for both sessions that work meanwhile.
  let allow
  answer = () => new Promise(resolve => { allow = () => resolve({ allowed: true }) })
  await call({ action: 'send', session: away, text: 'steps build' })
  const second = await start('steps test')
  for (let i = 0; i < 200; i++) { const { asks } = await askKeeper(home, 'asks', {}); if (asks.length === 2) break; await delay(20) }
  await delay(100)
  assert.equal(steps.length, 2)
  allow()
  assert.equal((await settled(call, away)).last.reply, 'Decisions: yes')
  assert.equal((await settled(call, second)).last.reply, 'Decisions: yes')
  every = true
  answer = async () => ({ allowed: true })
  assert.equal((await settled(call, await start('steps build test'))).last.reply, 'Decisions: yes yes')
  assert.equal(steps.length, 4)
})

test('who works here without asking is seen and taken back: in linxiq agent allowed / revoke, and on the Agent 接入 page', async t => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-allowed-')), seen = []
  after(t, () => rmSync(home, { recursive: true, force: true }))
  const allowed = createAllowedAgents({ home, now: () => '2026-12-15T09:00:00Z', audit: entry => seen.push(entry.event) })
  allowed.add('codebuddy', { name: 'CodeBuddy', by: 'me@example.test' }); allowed.add('codex', { name: 'Codex' })
  const lines = []
  const cli = (...args) => runAgentRuntimeCli({ args, output: line => lines.push(line), here: () => assert.fail('not asked of the keeper'),
    allowances: async ({ revoke }) => { if (revoke) allowed.revoke(revoke); return { agents: allowed.list() } } })
  await cli('allowed')
  assert.match(lines[0], /codebuddy  CodeBuddy .*me@example\.test 同意的\ncodex  Codex/)
  await cli('revoke', 'codebuddy')
  assert.match(lines[1], /已收回 codebuddy/)
  await assert.rejects(cli('revoke'), /用法/)
  let state
  const page = createAgentsPage({ agents: async () => ({ agents: [], shared: {} }), jev: async () => ({}), command: () => 'linxiq', allowed }).open(message => { state = message })
  await page.refresh()
  assert.deepEqual(state.allowed.map(item => item.name), ['Codex'])
  await page.handle({ type: 'disallow', agent: 'codex' })
  assert.deepEqual([state.allowed, state.notice], [[], '已收回。Codex 下次要运行命令时会再问你。'])
  assert.deepEqual(seen, ['agent-allowed', 'agent-allowed', 'agent-allowance-revoked', 'agent-allowance-revoked'])
})

test('an Agent stopped while the person is asked: the question is withdrawn, and asked again next time', posix, async t => {
  const steps = []
  const { call, home } = runtime(t, { confirm: step => { steps.push(step); return new Promise((_, reject) => step.signal.addEventListener('abort', () => reject(new Error('withdrawn')), { once: true })) } })
  const { session } = await call({ action: 'start', agent: 'gemini', cwd: home, task: 'steps build' })
  for (let i = 0; i < 200 && !steps.length; i++) await delay(20)
  await call({ action: 'stop', session: session.id })
  for (let i = 0; i < 200 && !steps[0].signal.aborted; i++) await delay(20)
  assert.equal(steps[0].signal.aborted, true)
  await settled(call, session.id)
  await call({ action: 'send', session: session.id, text: 'steps build' })
  for (let i = 0; i < 200 && steps.length < 2; i++) await delay(20)
  assert.equal(steps.length, 2)
  await call({ action: 'stop', session: session.id })
})

test('this computer\'s limit on how far an Agent may go', posix, async t => {
  let limit
  const { call, home } = runtime(t, { limit: () => limit })
  const begin = more => call({ action: 'start', agent: 'gemini', cwd: home, task: 'env', ...more })
  await assert.rejects(begin({ access: 'full' }), { code: 'ACCESS_LIMIT' })
  limit = 'read'
  assert.equal((await begin()).session.access, 'read')
  await assert.rejects(begin({ access: 'edit' }), /at most "read"/)
  // The levels in their order: one computer's limit takes in all that stand before it.
  limit = 'ask'
  await assert.rejects(begin({ access: 'folder' }), { code: 'ACCESS_LIMIT' })
  limit = 'folder'
  assert.equal((await begin({ access: 'ask' })).session.access, 'ask')
  await assert.rejects(begin({ access: 'edit' }), { code: 'ACCESS_LIMIT' })
  await assert.rejects(begin(), { code: 'ACCESS_UNAVAILABLE' }) // it is the default then, and this Agent has no sandbox
  limit = 'full'
  assert.equal((await begin({ access: 'full' })).session.access, 'full')
  await assert.rejects(call({ action: 'quit' }), { code: 'INVALID' })
})

test('linxiq restarts while an Agent works: the next one finds it, and a keeper of another version goes once idle', posix, async t => {
  const { call, home } = runtime(t)
  const { session } = await call({ action: 'start', agent: 'gemini', cwd: home, task: 'slow' })
  const before = (await askKeeper(home, 'hello')).pid
  const steps = []
  const again = createAgentRuntime({ home, version: 'dev', confirm: async step => { steps.push(step) }, launch: () => assert.fail('there is one already') })
  after(t, () => again.close())
  await again.resume()
  assert.equal((await again.handle({ action: 'send', session: session.id, text: 'carry on' })).delivered, 'steered')
  assert.match((await again.handle({ action: 'wait', session: session.id, waitMs: 5000 })).session.last.reply, /carry on/)
  assert.equal((await askKeeper(home, 'hello')).pid, before)
})

test('what a session with a ref did comes into the operation record, each thing once, also what linxiq slept through', posix, async t => {
  const lines = []
  const { call, home, runtime: first } = runtime(t, { limit: () => 'full', confirm: () => assert.fail('nothing to ask'), record: line => lines.push(line) })
  const { session } = await call({ action: 'start', agent: 'gemini', cwd: home, task: 'steps look build', access: 'full', ref: 'ACME-12' })
  await settled(call, session.id)
  for (let i = 0; i < 100 && lines.at(-1)?.did !== 'turn-end'; i++) await delay(20)
  const did = () => lines.map(line => line.did)
  assert.deepEqual(did(), ['turn', 'answered', 'answered', 'step', 'step', 'turn-end'])
  assert.deepEqual([lines[4].ref, lines[4].session, lines[4].agentName, lines[4].title, lines[4].kind], ['ACME-12', session.id, 'Gemini CLI', 'build', 'execute'])
  // linxiq goes; the Agent works on.
  first.close()
  lines.length = 0
  await askKeeper(home, 'send', { session: session.id, text: 'tools' })
  await settled(call, session.id)
  const again = createAgentRuntime({ home, version: 'dev', record: line => lines.push(line), launch: () => assert.fail('there is one already') })
  await again.resume()
  assert.deepEqual(did(), ['turn', 'step', 'turn-end'])
  await again.resume()
  await again.handle({ action: 'close', session: session.id })
  for (let i = 0; i < 100 && lines.length < 4; i++) await delay(20)
  assert.deepEqual(did(), ['turn', 'step', 'turn-end', 'closed'])
  // One that did not start.
  await assert.rejects(again.handle({ action: 'start', agent: 'gemini', cwd: home, task: 'x', model: 'huge', ref: 'ACME-13' }), /no model/)
  for (let i = 0; i < 100 && lines.length < 5; i++) await delay(20)
  assert.deepEqual([lines.at(-1).did, lines.at(-1).ref], ['failed', 'ACME-13'])
})

test('what happens while the record is being fetched is fetched as well', async t => {
  const lines = [], there = [{ seq: 1 }]
  let taken = 0, answer
  const made = createAgentRuntime({ home: 'x', version: 'test', record: line => lines.push(line.seq), ask: async (_home, method, params) => {
    if (method !== 'records') return {}
    taken = params.taken?.s ?? taken
    const fresh = there.filter(line => line.seq > taken) // as it is now; the answer takes its time
    if (!fresh.length && !answer) await new Promise(resolve => { answer = resolve })
    return { lines: fresh, next: fresh.length ? { s: fresh.at(-1).seq } : {} }
  } })
  after(t, () => made.close())
  await made.handle({ action: 'close', session: 'a' })
  while (!answer) await delay(1)
  there.push({ seq: 2 })
  await made.handle({ action: 'close', session: 'a' })
  await delay(5)
  answer()
  await delay(20)
  assert.deepEqual(lines, [1, 2])
})

test('what Agents did for a task has a file of its own beside the operation record, and does not push that out', t => {
  const home = folder(t), control = new OwnerControl({ home, settings: {}, runtime: () => null })
  const read = name => readFileSync(join(home, name), 'utf8').trim().split('\n').map(line => JSON.parse(line).event)
  control.audit({ event: 'paused-by-owner' })
  writeFileSync(join(home, 'agent-work.jsonl'), 'x'.repeat(6 * 1024 * 1024))
  for (let i = 0; i < 40; i++) control.audit({ event: 'agent-work', title: 'ls' })
  control.audit({ event: 'resumed-by-owner' })
  assert.deepEqual(read('audit.jsonl'), ['paused-by-owner', 'resumed-by-owner'])
  assert.equal(read('agent-work.jsonl').length, 40)
  assert.ok(existsSync(join(home, 'agent-work.1.jsonl')) && !existsSync(join(home, 'audit.1.jsonl')))
})

test('a keeper that takes its time to end leaves the next one alone', posix, async t => {
  const { call, home } = runtime(t)
  await call({ action: 'start', agent: 'gemini', cwd: home, task: 'deaf' })
  const { pid } = await askKeeper(home, 'hello')
  process.kill(pid, 'SIGTERM')
  await delay(200)
  await call({ action: 'agents' })
  const next = (await askKeeper(home, 'hello')).pid
  assert.notEqual(next, pid)
  for (let i = 0; i < 300; i++) { try { process.kill(pid, 0) } catch { break } await delay(50) }
  assert.throws(() => process.kill(pid, 0), 'the earlier one ended')
  assert.equal((await askKeeper(home, 'hello')).pid, next)
})

test('link_agent: what a commanding Agent reads', async t => {
  const { keeper: made, home } = keeper(t)
  const request = ({ action, ...params }, signal) => made.handle(action, params, signal)
  const tool = args => commandAgent(args, { here: request, by: 'claude-code' }).then(reply => reply.content[0].text)
  const started = await tool({ action: 'start', agent: 'fake', cwd: home, task: 'ask' })
  assert.match(started, /^Started\. Session [0-9a-f]{8} — Fake: ask\nstate: at work/)
  const id = /Session ([0-9a-f]{8})/.exec(started)[1]
  const waiting = await tool({ action: 'wait', session: id, wait_ms: 5000 })
  assert.match(waiting, /asks \(question [0-9a-f]{8}\): Which colour\?\nfields: \[\{"name":"colour"/)
  await tool({ action: 'answer', session: id, ask: /question ([0-9a-f]{8})/.exec(waiting)[1], values: { colour: 'red' } })
  assert.match(await tool({ action: 'wait', session: id, wait_ms: 5000 }), /last turn: end_turn, 0 s\n\nAnswer: accept red$/)
  assert.match(await tool({ action: 'read', session: id }), /\[任务\] ask[\s\S]*next: \d+/)
  const limited = /Session ([0-9a-f]{8})/.exec(await tool({ action: 'start', agent: 'fake', cwd: home, task: 'steps a b', access: 'full', ref: 'ACME-12', maxSteps: 1 }))[1]
  assert.match(await tool({ action: 'wait', session: limited, wait_ms: 5000 }), /^Session [0-9a-f]{8} — Fake: steps a b \(for ACME-12\)\nstate: stopped at its limit[\s\S]*last turn: cancelled, 0 s — it reached maxSteps 1 after 2 steps/)
  assert.match(await tool({ action: 'sessions' }), /\(for ACME-12\)/)
  const refused = await commandAgent({ action: 'send', session: 'nope1234', text: 'x' }, { here: request })
  assert.equal(refused.isError, true)
})

test('link_agent on another computer: asked there, named after it, and told how many stand behind', async () => {
  const asked = [], behind = { depth: 1 }
  const info = { id: 'aaaabbbb', agentName: 'Codex', state: 'running', access: 'edit', cwd: '/work', turns: 1, signal: 0, queued: 0, asks: [] }
  const tool = args => commandAgent(args, { by: 'claude-code', as: 'claude', caller: 4242,
    here: async params => { asked.push(['here', params]); return params.action === 'depth' ? behind : { agents: [{ id: 'codex', name: 'Codex' }], limit: 'edit', session: info } },
    elsewhere: async (deviceId, params) => { asked.push([deviceId, params]); if (deviceId === 'd3') throw new Error('offline now'); return { agents: [], limit: 'read', session: info, sessions: undefined } },
    resolve: async name => name === 'DESK-PC' ? { deviceId: 'd1', name, here: true } : name === 'LAB-PC' ? { deviceId: 'd2', name, here: false } : Promise.reject(new Error(`No device named "${name}"`)),
    computers: async () => [{ deviceId: 'd1', name: 'DESK-PC', here: true }, { deviceId: 'd2', name: 'LAB-PC', here: false }, { deviceId: 'd3', name: 'TOWER-PC', here: false }] }).then(reply => reply.content[0].text)
  assert.equal(await tool({ action: 'agents' }), 'Agents linxiq can run:\n- DESK-PC (this computer): codex (Codex); access up to "edit"\n- LAB-PC: none linxiq can run\n- TOWER-PC: not now: offline now')
  const withOrg = await commandAgent({ action: 'agents' }, {
    here: async () => ({ agents: [{ id: 'codex', name: 'Codex' }], limit: 'edit' }),
    elsewhere: async () => { throw new Error('should not query unavailable org-shared computer') },
    computers: async () => [{ deviceId: 'd1', name: 'DESK-PC', here: true }, { deviceId: 'd4', name: 'SHARED-PC', here: false, unavailable: 'organization-shared computer (owner account only)' }],
  }).then(reply => reply.content[0].text)
  assert.equal(withOrg, 'Agents linxiq can run:\n- DESK-PC (this computer): codex (Codex); access up to "edit"\n- SHARED-PC: not available (organization-shared computer (owner account only))')
  asked.length = 0
  const started = await tool({ action: 'start', agent: 'codex', device: 'LAB-PC', cwd: '~', task: 'x' })
  assert.match(started, /^Started\. Session LAB-PC\/aaaabbbb/)
  assert.match(started, /run in the background: linxiq agent wait LAB-PC\/aaaabbbb --as claude$/)
  assert.deepEqual(asked, [['here', { action: 'depth', caller: 4242 }], ['d2', { action: 'start', agent: 'codex', cwd: '~', task: 'x', depth: 1 }]])
  assert.match(await tool({ action: 'start', agent: 'codex', device: 'LAB-PC', cwd: '~', task: 'x', ref: 'ACME-12', maxMs: 1000 }), /older and passed over ref, maxMs/)
  // It works for a task here itself: what it has done there is for the same, unless it names another.
  behind.ref = 'ACME-12'
  assert.match(await tool({ action: 'start', agent: 'codex', device: 'LAB-PC', cwd: '~', task: 'x' }), /passed over ref\.\n/)
  assert.equal(asked.at(-1)[1].ref, 'ACME-12')
  await tool({ action: 'start', agent: 'codex', device: 'LAB-PC', cwd: '~', task: 'x', ref: 'ACME-13' })
  assert.equal(asked.at(-1)[1].ref, 'ACME-13')
  await tool({ action: 'send', session: 'LAB-PC/aaaabbbb', text: 'hi' })
  assert.deepEqual(asked.at(-1), ['d2', { action: 'send', text: 'hi', session: 'aaaabbbb' }])
  await tool({ action: 'stop', session: 'DESK-PC/aaaabbbb' })
  assert.deepEqual(asked.at(-1), ['here', { action: 'stop', session: 'aaaabbbb' }])
  assert.match(await tool({ action: 'wait', session: 'NO-PC/aaaabbbb' }), /No device named/)
})

test('linxiq agent run follows to the end; wait tells the outcome', async t => {
  const { keeper: made, home } = keeper(t)
  const call = ({ action, ...params }) => made.handle(action, params)
  const run = async (...args) => { const lines = []; const code = await runAgentRuntimeCli({ args, here: call, cwd: home, output: line => lines.push(line) }); return { code, text: lines.join('\n') } }
  const told = await run('run', 'fake', 'tools', 'please')
  assert.equal(told.code, 0)
  assert.match(told.text, /^会话 [0-9a-f]{8}[^\n]*\n▶ tools please\nLet me look\.\n {2}✓ Read notes\.txt\nIt says hello\.\n■ end_turn$/)
  const { text } = await run('run', 'fake', 'slow', '--detach')
  const id = /^([0-9a-f]{8})/.exec(text)[1]
  const waiting = run('wait', id)
  while (!(await run('read', id)).text.includes('Working')) await delay(10)
  assert.equal((await run('send', id, 'finish')).text, '已插进正在做的这一轮')
  const outcome = await waiting
  assert.equal(outcome.code, 0)
  assert.match(outcome.text, /这一轮做完了[\s\S]*Now: finish$/)
  assert.equal((await run('run', 'fake', 'crash')).code, 1)
  const stopped = /^([0-9a-f]{8})/.exec((await run('run', 'fake', 'slow', '--detach')).text)[1]
  await run('stop', stopped)
  assert.match((await run('wait', stopped)).text, /这一轮停下了/)
  assert.match((await run('sessions')).text, /Fake {2}这一轮做完了 {2}tools please/)
  const limited = await run('run', 'fake', 'steps', 'a', 'b', '--access', 'full', '--ref', 'ACME-12', '--max-steps', '1')
  assert.equal(limited.code, 1, 'not done')
  assert.match(limited.text, /limit reached: maxSteps 1/)
  assert.match((await run('sessions')).text, /Fake {2}到上限停下了 {2}\[ACME-12\] steps a b/)
  await assert.rejects(run('run', 'fake', 'x', '--max-minutes', 'soon'), /maxMs: a whole number/)
  // An older linxiq on another computer: --json stays JSON.
  const lines = [], older = { id: 'aaaabbbb', agentName: 'Codex', state: 'idle', asks: [] }, asked = []
  const there = async params => { asked.push(params); return { session: older } }
  await runAgentRuntimeCli({ args: ['run', 'codex', 'x', '--on', 'LAB-PC', '--cwd', '~', '--max-steps', '3', '--json', '--detach'], here: async () => ({ depth: 1, ref: 'ACME-12' }),
    elsewhere: async () => there, cwd: home, output: line => lines.push(line) })
  assert.deepEqual(JSON.parse(lines.join('\n')).passedOver, ['ref', 'maxSteps'])
  assert.deepEqual([asked[0].depth, asked[0].ref], [1, 'ACME-12'])
})

test('an Agent sees link_agent where linxiq here runs Agents, and commands under its own name', async t => {
  const asked = [], input = new PassThrough(), output = new PassThrough(), waiting = new Map()
  createInterface({ input: output }).on('line', line => { const message = JSON.parse(line); waiting.get(message.id)?.(message.result) })
  const serve = ({ caller, ...controller }) => {
    const served = serveLocalMcp({ caller, controller: { devices: async () => [], tools: async () => ({ tools: [] }), resolve: async () => undefined, call: async () => ({ content: [] }), ...controller }, version: 'test', input, output })
    after(t, () => { input.end(); return served })
  }
  let next = 1
  const request = (method, params) => new Promise(resolve => { waiting.set(next, resolve); input.write(JSON.stringify({ jsonrpc: '2.0', id: next++, method, params }) + '\n') })
  serve({ caller: 4242, agents: async params => { asked.push(params); return { agents: [{ id: 'codex', name: 'Codex' }], limit: 'edit', session: { id: 'aaaabbbb', agentName: 'Codex', state: 'running', access: 'edit', cwd: '/work', turns: 1, signal: 0, queued: 0, asks: [] } } } })
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '1' } })
  assert.ok((await request('tools/list', {})).tools.some(tool => tool.name === 'link_agent'))
  assert.match((await request('tools/call', { name: 'link_agent', arguments: { action: 'agents' } })).content[0].text, /- this computer \(this computer\): codex \(Codex\); access up to "edit"/)
  await request('tools/call', { name: 'link_agent', arguments: { action: 'start', agent: 'codex', cwd: '/work', task: 'look' } })
  assert.deepEqual(asked[1], { action: 'start', agent: 'codex', cwd: '/work', task: 'look', by: 'claude-code', caller: 4242 })
})

test('windows of one Agent share a process, and each asks as the Agent it belongs to', posix, async t => {
  const { keeper: made, ask, home } = keeper(t), hubHome = folder(t)
  const pidOf = async () => { const { id } = await start(ask, home, 'env'); return { id, pid: Number(/pid (\d+)/.exec((await done(ask, id)).last.reply)[1]) } }
  const agents = [await pidOf(), await pidOf()]
  const controller = { devices: async () => [], tools: async () => ({ tools: [] }), resolve: async () => undefined, call: async () => ({ content: [] }),
    agents: ({ action, ...params }, signal) => made.handle(action, params, signal) }
  const running = runMcpHub({ home: hubHome, key: 'codex-1', version: 'test', idleMs: 100, session: streams => serveLocalMcp({ controller, version: 'test', ...streams }) })
  const file = join(hubHome, 'mcp-hub', 'codex-1.json')
  while (!existsSync(file)) await delay(10)
  const { pipe, token } = JSON.parse(readFileSync(file, 'utf8'))
  const sockets = []
  const parents = await Promise.all([...agents, { pid: process.pid }].map(async ({ pid }, at) => {
    const [up, down] = ['in', 'out'].map(side => { const socket = connect(pipe); sockets.push(socket); socket.on('error', () => {}); socket.write(JSON.stringify({ token, session: `window-${at}`, side, pid }) + '\n'); return socket })
    const lines = createInterface({ input: down })[Symbol.asyncIterator]()
    await lines.next()
    up.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'link_agent', arguments: { action: 'start', agent: 'fake', cwd: home, task: 'env' } } }) + '\n')
    for (;;) { const reply = JSON.parse((await lines.next()).value); if (reply.id === 1) { const id = /Session ([0-9a-f]{8})/.exec(reply.result.content[0].text)[1]; return JSON.parse(readFileSync(join(home, 'agent-sessions', id, 'session.json'), 'utf8')).parent } }
  }))
  for (const socket of sockets) socket.destroy()
  assert.deepEqual(parents, [agents[0].id, agents[1].id, undefined])
  await running
})

// ── parts ───────────────────────────────────────────────────────────────────────────────────────────────────────────

test('what Claude Code needs comes from npm only as linxiq knows it, all or nothing', async t => {
  const home = folder(t), source = folder(t)
  mkdirSync(join(source, 'package', 'dist'), { recursive: true })
  writeFileSync(join(source, 'package', 'dist', 'index.js'), 'export {}')
  execFileSync('tar', ['-czf', join(source, 'p.tgz'), '-C', source, 'package'])
  const bytes = readFileSync(join(source, 'p.tgz')), integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  const packages = [{ name: '@x/main', version: '1.0.0', integrity }, { name: 'other', version: '2.0.0', integrity }]
  const asked = []
  const fetch = async url => { asked.push(String(url)); return String(url).includes('npmjs.org') ? new Response('', { status: 503 }) : new Response(bytes) }
  const adapters = createAdapters({ bundled: source, home, packages, fetch })
  const [entry, same] = await Promise.all([adapters.path('claude-agent-acp'), adapters.path('claude-agent-acp')])
  assert.equal(entry, same)
  assert.equal(readFileSync(entry, 'utf8'), 'export {}')
  assert.deepEqual(asked.filter(url => url.includes('npmmirror')), ['https://registry.npmmirror.com/@x/main/-/main-1.0.0.tgz', 'https://registry.npmmirror.com/other/-/other-2.0.0.tgz'])
  const bad = createAdapters({ bundled: source, home: folder(t), packages: [packages[0], { ...packages[1], integrity: 'sha512-AAAA' }], fetch })
  await assert.rejects(bad.path('claude-agent-acp'), { code: 'ADAPTER_INTEGRITY' })
  await assert.rejects(bad.path('codex-acp'), { code: 'ADAPTER_MISSING' })
})

test('finding Agents, access levels, steering by version', { skip: process.platform === 'win32' }, t => {
  const home = folder(t)
  mkdirSync(join(home, '.local', 'bin'), { recursive: true })
  symlinkSync(FAKE, join(home, '.local', 'bin', 'agy'))
  writeFileSync(join(home, '.local', 'bin', 'codex'), 'not a program')
  assert.equal(findCommand('agy', { env: { PATH: '/nowhere' }, home }), join(home, '.local', 'bin', 'agy'))
  assert.notEqual(findCommand('codex', { env: { PATH: '/nowhere' }, home }), join(home, '.local', 'bin', 'codex'))
  assert.ok(accessWithin('read', 'edit') && accessWithin('edit', 'edit') && !accessWithin('full', 'edit'))
  assert.ok(accessWithin('folder', 'edit') && accessWithin('ask', 'folder') && !accessWithin('folder', 'ask') && !accessWithin('edit', 'folder'))
  assert.deepEqual(['1.4.9', '1.5.0', 'v1.10.2', undefined].map(version => steersByPrompt({ steers: [1, 5, 0] }, version)), [false, true, true, false])
})

test('another computer is asked again on a new link, without doing a thing twice', async () => {
  const lost = () => Object.assign(new Error('the connection closed'), { code: 'CONNECTION_CLOSED' })
  const link = answers => { const seen = { asked: [], dropped: 0 }; return { seen, drop: () => { seen.dropped++ }, alive: async () => true, rpc: async params => { seen.asked.push(params); const next = answers.shift(); if (next instanceof Error) throw next; return typeof next === 'function' ? next() : next } } }
  const broken = link([lost(), { ok: 1 }])
  assert.deepEqual(await askElsewhere(broken, { action: 'start', task: 'x' }), { ok: 1 })
  assert.equal(broken.seen.dropped, 1)
  assert.ok(broken.seen.asked[0].requestId && broken.seen.asked[0].requestId === broken.seen.asked[1].requestId, 'the same request')
  // Down for good: a tool says so at once; a command that waits goes on asking for a while.
  await assert.rejects(askElsewhere(link([lost(), lost()]), { action: 'wait' }), /closed/)
  assert.deepEqual(await askElsewhere(link([lost(), new Error('Host is offline.'), new Error('Host is offline.'), { ok: 2 }]), { action: 'wait' }, undefined, { patienceMs: 5000, pauseMs: 1 }), { ok: 2 })
  let time = 0
  await assert.rejects(askElsewhere(link(Array.from({ length: 9 }, lost)), { action: 'wait' }, undefined, { patienceMs: 3, pauseMs: 1, now: () => time++ }), /closed/)
  // Refusals are answers.
  const refused = link([Object.assign(new Error('not allowed'), { code: 'PERMISSION_DENIED' })])
  await assert.rejects(askElsewhere(refused, { action: 'start' }, undefined, { patienceMs: 5000 }), /not allowed/)
  assert.equal(refused.seen.asked.length, 1)
  await assert.rejects(askElsewhere(link([Object.assign(new Error('no such method'), { code: 'METHOD_NOT_FOUND' })]), { action: 'agents' }), /too old/)
  // One that went down without a word is found out while its answer is awaited.
  const silent = link([() => new Promise(() => {}), { ok: 3 }])
  silent.alive = async () => silent.seen.dropped > 0
  assert.deepEqual(await askElsewhere(silent, { action: 'send' }, undefined, { aliveMs: 5 }), { ok: 3 })
})

test('a name several computers have means the one that is online and runs Agents', async () => {
  const runs = { capabilities: ['link.agents.v1'] }, several = async name => { throw new Error(`"${name}" names 3 devices`) }
  const list = [{ deviceId: 'old', name: 'LAB-PC', online: false, describe: runs }, { deviceId: 'lab', name: 'LAB-PC', online: true, describe: { capabilities: [] } }, { deviceId: 'now', name: 'LAB-PC', online: true, describe: runs }]
  assert.equal((await computerNamed('LAB-PC', { resolve: several, devices: async () => list })).deviceId, 'now')
  await assert.rejects(computerNamed('LAB-PC', { resolve: several, devices: async () => [...list, { deviceId: 'two', name: 'LAB-PC', online: true, describe: runs }] }), /names 3 devices/)
  // Listed without it: only those of the name are asked, and one that does not answer is not waited for.
  const asked = [], bare = [...list, { deviceId: 'else', name: 'DESK-PC', online: true }].map(({ describe, ...device }) => device)
  const describe = async deviceId => { asked.push(deviceId); return deviceId === 'now' ? runs : new Promise(() => {}) }
  assert.equal((await computerNamed('LAB-PC', { resolve: several, devices: async () => bare, describe, describeMs: 20 })).deviceId, 'now')
  assert.deepEqual(asked, ['lab', 'now'])
  await assert.rejects(computerNamed('LAB-PC', { resolve: several, devices: async () => { throw new Error('offline') } }), /names 3 devices/)
  assert.equal((await computerNamed('x', { resolve: async () => ({ deviceId: 'd', name: 'x' }), devices: () => assert.fail('not needed') })).deviceId, 'd')
})

test('sessions on another computer are named after it', () => {
  assert.deepEqual([sessionAt('ab12cd34'), sessionAt('LAB-PC/ab12cd34'), sessionAt(undefined)], [{ session: 'ab12cd34' }, { device: 'LAB-PC', session: 'ab12cd34' }, { session: undefined }])
  assert.deepEqual([sessionName(undefined, 'a'), sessionName('LAB-PC', 'a')], ['a', 'LAB-PC/a'])
})

test('on Windows: npm\'s commands go through cmd.exe, and a parent whose number was given away is not one', async () => {
  assert.deepEqual(startable('C:\\npm dir\\gemini.cmd', ['--acp'], 'win32', { ComSpec: 'C:\\cmd.exe' }),
    { command: 'C:\\cmd.exe', args: ['/d', '/s', '/c', '""C:\\npm dir\\gemini.cmd" "--acp""'], windowsVerbatimArguments: true })
  assert.deepEqual(startable('C:\\codex.exe', ['x'], 'win32'), { command: 'C:\\codex.exe', args: ['x'] })
  assert.deepEqual(startable('/bin/agy.cmd', ['acp'], 'linux'), { command: '/bin/agy.cmd', args: ['acp'] })
  const list = async () => [[10, 4, 100], [20, 10, 200], [30, 20, 300], [40, 50, 100], [50, 10, 900]]
  assert.deepEqual(await ancestors(30, list), [30, 20, 10, 4])
  assert.deepEqual(await ancestors(40, list), [40], 'the one it names began later')
  assert.deepEqual(await ancestors(undefined, list), [])
  assert.deepEqual((await descendants(10, list)).sort(), [20, 30, 50], 'and 40 began before 50 did')
})

test('an Agent that is there only as a desktop app: the newest program the app keeps', { skip: process.platform === 'win32' }, t => {
  const home = folder(t), apps = { [process.platform]: '%KEPT%/bin/*/codex' }
  for (const [version, at] of [['aaa', 1000], ['bbb', 3000], ['ccc', 2000]]) {
    mkdirSync(join(home, 'bin', version), { recursive: true })
    writeFileSync(join(home, 'bin', version, 'codex'), '#!/bin/sh\n', { mode: 0o755 })
    utimesSync(join(home, 'bin', version, 'codex'), at, at)
  }
  mkdirSync(join(home, 'bin', 'empty'))
  const found = (env, kept = apps) => findCommand('no-such-agent', { env, home, apps: kept })
  assert.equal(found({ PATH: '/nowhere', KEPT: home }), join(home, 'bin', 'bbb', 'codex'))
  assert.equal(found({ PATH: '/nowhere' }), undefined)
  assert.equal(found({ PATH: '/nowhere' }, undefined), undefined)
})

test('a long transcript keeps its end', () => {
  const entries = Array.from({ length: 50 }, (_, i) => ({ seq: i + 1, event: 'turn', text: `task ${i}` }))
  const text = transcriptText(transcript(entries), { limit: 100 })
  assert.match(text, /^… \(\d+ earlier left out\)\n/)
  assert.match(text, /task 49$/)
  assert.ok(text.length < 140)
})

test('several that start at once where a killed one left its socket: one serves, and everybody reaches that one', { skip: process.platform === 'win32' && 'a named pipe has one owner' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lx-pipe-')), path = join(dir, 'desk.sock'), module = new URL('../products/linxiq-computer/agent-runtime/pipe.js', import.meta.url).href
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const run = (code, until) => new Promise(done => { const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] }); let out = ''; child.stdout.on('data', data => { out += data; if (out.includes('\n')) done({ out: out.trim(), child }) }); child.once('close', () => done({ out: out.trim(), child })) })
  for (let round = 0; round < 10; round++) {
    await run(`import { createServer } from 'node:net'; import { rmSync } from 'node:fs'; rmSync(${JSON.stringify(path)}, { force: true }); createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, 'SIGKILL'))`)
    const at = Date.now() + 500
    const all = await Promise.all(Array.from({ length: 8 }, () => run(`import { servePipe } from ${JSON.stringify(module)}; while (Date.now() < ${at}); servePipe(${JSON.stringify(path)}, async () => process.pid).then(() => console.log('serves'), error => { console.log(error.code); process.exit() })`)))
    const serving = all.filter(({ out }) => out === 'serves')
    try { assert.equal(serving.length, 1, `round ${round}: ${all.map(({ out }) => out)}`); assert.equal(await askPipe(path, 'who'), serving[0].child.pid) } finally { for (const { child } of all) child.kill() }
  }
  assert.deepEqual(readdirSync(dir).filter(name => name !== 'desk.sock'), [])
})

test('桌面接入一次生效，保存失败可直接重试，未接入的程序不会改变设备设置', async () => {
  const initial = { remote:true, company:true, access:'full', programs:{} }
  const row = { id:'codex', name:'Codex', state:'ready' }
  const writes = []
  let sharing = { device:'local', revision:null, policy:null }, state, setup = 0, offline = false
  const page = createAgentsPage({
    agents: async ({op, id}) => {
      if (op !== 'setup') return { agents:[row] }
      setup++
      return { results:[id === 'manual' ? { ...row, state:'partial' } : row] }
    },
    jev:async () => ({}), command:() => 'linxiq',
    devicePolicy:async edit => {
      if (!edit) return sharing
      writes.push(edit)
      if (offline) throw new Error('offline')
      sharing = { ...edit, revision: String(writes.length) }
      return sharing
    }
  }).open(message => { state = message })
  await page.refresh()
  await page.handle({ type:'setup', id:'manual', policy:initial })
  assert.equal(writes.length, 0)
  await page.handle({ type:'setup', id:'codex', policy:initial })
  assert.deepEqual(writes, [{device:'local', revision:null, policy:initial}])
  assert.equal(state.sharing.policy.access, 'full')
  assert.match(state.notice, /已生效/)
  assert.doesNotMatch(state.notice, /申请|邮件|邮箱/)
  const restricted = { ...initial, company:false }
  offline = true
  await page.handle({ type:'setup', policy:restricted })
  assert.match(state.error, /程序已接入.*设置未保存/)
  assert.equal(state.sharing.policy.company, true)
  offline = false
  await page.handle({ type:'sharing', policy:restricted })
  assert.equal(setup, 3)
  assert.equal(state.sharing.policy.company, false)
  assert.equal(writes.at(-1).revision, '1')
  assert.match(state.notice, /已生效/)
})
