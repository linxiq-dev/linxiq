#!/usr/bin/env node
/**
 * An Agent speaking ACP whose work the test does: each prompt goes to the test over the socket PLAYED_BY, which says what
 * the Agent does, a line of JSON each: { say }, { step }, { ask, options }, { crash }, { answer } (ends the turn).
 */
import { connect } from 'node:net'
import { createInterface } from 'node:readline'

const asked = new Map(), turns = new Map()
let next = 100
const write = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const request = (method, params) => new Promise(resolve => { const id = next++; asked.set(id, resolve); write({ id, method, params }) })
const update = (sessionId, body) => write({ method: 'session/update', params: { sessionId, update: body } })
const modes = { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'accept-edits', name: 'Accept edits' }] }

/** One line to the test, and the lines it answers with. */
function play(line, onLine) {
  const socket = connect(process.env.PLAYED_BY)
  socket.on('error', () => process.exit(4)).on('connect', () => socket.write(JSON.stringify(line) + '\n'))
  createInterface({ input: socket }).on('line', text => onLine(JSON.parse(text), socket))
  return socket
}
const known = session => new Promise(resolve => play({ known: session }, (line, socket) => { socket.destroy(); resolve(line.known) }))

const prompt = (sessionId, text) => new Promise(resolve => {
  let steps = 0, message = 0
  const socket = play({ session: sessionId, prompt: text }, async line => {
    if (line.crash) process.exit(3)
    // Words of their own message each, as a model says them between its steps.
    if (line.say !== undefined) update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: `m${message++}`, content: { type: 'text', text: line.say } })
    if (line.step) update(sessionId, { sessionUpdate: 'tool_call', toolCallId: `${sessionId}-${turns.size}-${steps++}`, title: 'Look', kind: 'read', status: 'completed' })
    if (line.ask !== undefined) {
      const reply = await request('elicitation/create', { mode: 'form', sessionId, message: line.ask, requestedSchema: { type: 'object', properties: { answer: { type: 'string', ...(line.options ? { enum: line.options } : {}) } }, required: ['answer'] } })
      socket.write(JSON.stringify({ heard: reply.content?.answer ?? null }) + '\n')
    }
    if (line.answer !== undefined) {
      update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: `m${message++}`, content: { type: 'text', text: line.answer } })
      turns.delete(sessionId); socket.destroy()
      resolve({ stopReason: 'end_turn', usage: { inputTokens: 1200, outputTokens: 34, totalTokens: 1234 } })
    }
  })
  turns.set(sessionId, () => { turns.delete(sessionId); socket.write(JSON.stringify({ stop: true }) + '\n'); socket.end(); resolve({ stopReason: 'cancelled' }) })
})

const methods = {
  initialize: () => ({ protocolVersion: 1, agentInfo: { name: 'Played', version: '1.0.0' }, agentCapabilities: { sessionCapabilities: { resume: {}, list: {} } } }),
  'session/new': () => ({ sessionId: `played-${process.pid}-${next++}`, modes }),
  'session/resume': async ({ sessionId }) => { if (!await known(sessionId)) throw { code: -32602, message: 'No such conversation' }; return { modes } },
  'session/list': () => ({ sessions: [] }),
  'session/set_mode': () => ({}),
  'session/prompt': ({ sessionId, prompt: content }) => prompt(sessionId, content.map(part => part.text).join('')),
}
createInterface({ input: process.stdin }).on('line', async line => {
  const message = JSON.parse(line)
  if (message.method === 'session/cancel') return turns.get(message.params.sessionId)?.()
  if (!message.method) return asked.get(message.id)?.(message.result ?? {})
  if (message.id === undefined) return
  try { write({ id: message.id, result: await methods[message.method](message.params) }) } catch (error) { write({ id: message.id, error: { code: error.code ?? -32603, message: error.message ?? `Method not found: ${message.method}` } }) }
}).on('close', () => process.exit(0))
