#!/usr/bin/env node
/**
 * An Agent speaking ACP for the tests of agent-runtime/: it does what its prompt says, without a model.
 *
 *   say <words>   answers them, a word at a time          tools     runs a tool, then answers
 *   steps <step>…  asks for each: look (a search), tool (through another tool), or a command
 *   permit strict  the same, and ends its turn when refused (as Codex does)
 *   slow          works until stopped or told something   permit    asks to run a command, and answers what was decided
 *   ask           asks a question with a form             crash     ends its process in the middle
 *   history       answers what it was told before         env       answers its process id, mode and model
 *   sh <command>  runs it and answers what it printed
 *   hold          starts a program, answers its process id and works until stopped, which leaves the program running
 *   tool          starts a program and answers its process id
 *
 * FAKE_STEER: method (_session/steering) | prompt | none. FAKE_STORE: a folder that keeps its conversations.
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const steer = process.env.FAKE_STEER ?? 'method', store = process.env.FAKE_STORE
const sessions = new Map()
const asked = new Map()
let next = 100, stubborn
const write = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const request = (method, params) => new Promise(resolve => { const id = next++; asked.set(id, resolve); write({ id, method, params }) })
const update = (sessionId, body) => write({ method: 'session/update', params: { sessionId, update: body } })
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const say = async (sessionId, words) => { for (const word of words.match(/\S+\s*/g) ?? []) { update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: word } }); await pause(1) } }
const file = id => join(store, `${id}.json`)
const save = (id, session) => { if (store) writeFileSync(file(id), JSON.stringify(session.told)) }
const modes = current => ({ currentModeId: current, availableModes: [{ id: 'default', name: 'Default' }, { id: 'accept-edits', name: 'Accept edits' }] })
const options = [{ id: 'model', category: 'model', name: 'Model', type: 'select', currentValue: 'small', options: [{ value: 'small', name: 'Small' }, { value: 'large', name: 'Large' }] }]

async function prompt(sessionId, words) {
  const session = sessions.get(sessionId)
  session.told.push(words)
  save(sessionId, session)
  if (session.running && steer === 'prompt') { session.steered?.(words); return new Promise(resolve => session.ends.push(resolve)) }
  session.running = true
  // A word into this turn waits until the turn takes one: what the turn before left to call hears nothing any more.
  session.steered = undefined
  session.ends = []
  const result = await work(sessionId, session, words)
  session.running = false
  for (const end of session.ends) end(result)
  return result
}
async function work(sessionId, session, words) {
  const [verb, ...rest] = words.split(' ')
  const cancelled = new Promise(resolve => { session.cancel = () => resolve({ stopReason: 'cancelled' }) })
  if (verb === 'crash') process.exit(3)
  if (verb === 'tools') {
    await say(sessionId, 'Let me look.')
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read notes.txt', kind: 'read', status: 'pending' })
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' })
    await say(sessionId, 'It says hello.')
  } else if (verb === 'slow') {
    const told = new Promise(resolve => { session.steered = resolve })
    await say(sessionId, 'Working…')
    const word = await Promise.race([cancelled, told])
    if (word.stopReason) return word
    await say(sessionId, `Now: ${word}`)
  } else if (verb === 'hold') {
    // Like a command that goes on when its turn is stopped.
    await say(sessionId, `pid ${spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', detached: process.platform !== 'win32' }).pid}`)
    return cancelled
  } else if (verb === 'deaf') {
    stubborn = setInterval(() => {}, 1000)
    await new Promise(() => {})
  } else if (verb === 'permit') {
    const reply = await Promise.race([cancelled, request('session/request_permission', { sessionId,
      toolCall: { toolCallId: 't2', title: 'Run a command', kind: 'execute', rawInput: { command: 'rm -rf build' } },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] })])
    if (reply.stopReason) return reply
    if (rest[0] === 'strict' && reply.outcome.optionId === 'no') return { stopReason: 'cancelled' }
    await say(sessionId, `Decision: ${reply.outcome.optionId ?? reply.outcome.outcome}`)
  } else if (verb === 'steps') {
    // Several steps, as CodeBuddy asks: the request names the call by its id alone, what it is was told before.
    const said = []
    for (const [index, what] of rest.entries()) {
      const toolCallId = `${sessionId}-${session.told.length}-${index}`
      const call = { look: { title: 'Find `*.md`', kind: 'search', rawInput: { pattern: '*.md' } }, tool: { title: 'DeferExecuteTool', kind: 'other', rawInput: { toolName: 'mcp__linxiq__link_devices' } } }[what] ??
        { title: `Run ${what}`, kind: 'execute', rawInput: { command: what } }
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId, title: call.title, kind: call.kind, status: 'pending' })
      const reply = await Promise.race([cancelled, request('session/request_permission', { sessionId, toolCall: { toolCallId, rawInput: call.rawInput },
        options: [{ optionId: 'always', kind: 'allow_always' }, { optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }] })])
      if (reply.stopReason) return reply
      said.push(reply.outcome.optionId ?? reply.outcome.outcome)
    }
    await say(sessionId, `Decisions: ${said.join(' ')}`)
  } else if (verb === 'ask') {
    const reply = await request('elicitation/create', { mode: 'form', sessionId, message: 'Which colour?', requestedSchema: { type: 'object', properties: { colour: { type: 'string', enum: ['red', 'blue'] } }, required: ['colour'] } })
    await say(sessionId, `Answer: ${reply.action} ${reply.content?.colour ?? ''}`.trim())
  } else if (verb === 'history') await say(sessionId, session.told.slice(0, -1).join(' | '))
  else if (verb === 'sh') await say(sessionId, await new Promise(resolve => execFile('/bin/sh', ['-c', rest.join(' ')], (_error, stdout, stderr) => resolve(`${stdout}${stderr}`.trim() || 'done'))))
  else if (verb === 'tool') await say(sessionId, `pid ${spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' }).pid}`)
  else if (verb === 'env') await say(sessionId, `pid ${process.pid} mode ${session.mode} model ${session.model}`)
  else await say(sessionId, rest.join(' ') || words)
  return { stopReason: 'end_turn' }
}

const methods = {
  initialize: () => ({ protocolVersion: 1, agentInfo: { name: 'Fake', version: '1.5.0' }, agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, list: {} } },
    ...(steer === 'method' ? { _meta: { steering: { supported: true } } } : {}) }),
  'session/new': () => { const id = `fake-${Date.now()}-${next++}`; sessions.set(id, { told: [], mode: 'default', model: 'small' }); return { sessionId: id, modes: modes('default'), configOptions: options } },
  'session/resume': ({ sessionId }) => {
    if (!store || !existsSync(file(sessionId))) throw { code: -32602, message: 'No such conversation' }
    sessions.set(sessionId, { told: JSON.parse(readFileSync(file(sessionId), 'utf8')), mode: 'default', model: 'small' })
    return { modes: modes('default'), configOptions: options }
  },
  'session/list': () => ({ sessions: [{ sessionId: 'old-1', title: 'Earlier work', cwd: '/work', updatedAt: '2026-12-01T00:00:00Z' }] }),
  'session/set_mode': ({ sessionId, modeId }) => { sessions.get(sessionId).mode = modeId; return {} },
  'session/set_config_option': ({ sessionId, value }) => { sessions.get(sessionId).model = value; return { configOptions: options } },
  'session/prompt': ({ sessionId, prompt: content }) => prompt(sessionId, content.filter(part => part.type === 'text').map(part => part.text).join(' ') + (content.some(part => part.type === 'image') ? ' +image' : '')),
  '_session/steering': ({ sessionId, prompt: content }) => {
    const session = sessions.get(sessionId)
    if (!session.running || !session.steered) return { outcome: 'promptRequired', reason: 'noRunningTurn' }
    session.told.push(content[0].text)
    session.steered(content[0].text)
    return { outcome: 'injected' }
  },
}
createInterface({ input: process.stdin }).on('line', async line => {
  const message = JSON.parse(line)
  if (message.method === 'session/cancel') return sessions.get(message.params.sessionId)?.cancel?.()
  if (!message.method) return asked.get(message.id)?.(message.result ?? { error: message.error })
  if (message.id === undefined) return
  try {
    if (!methods[message.method]) throw { code: -32601, message: `Method not found: ${message.method}` }
    write({ id: message.id, result: await methods[message.method](message.params) })
  } catch (error) { write({ id: message.id, error: { code: error.code ?? -32603, message: error.message } }) }
}).on('close', () => { if (!stubborn) process.exit(0) })
