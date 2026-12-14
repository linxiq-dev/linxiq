/**
 * The task panel with the sample cards (cards.json), on 127.0.0.1, to look at or measure what it draws:
 *   node products/linxiq-computer/hud/samples/preview.mjs [--port 0] [--page <built task panel .html>] [--motion]
 * Prints the address. --page serves another build (an older one, to compare); --motion turns 提示动效 on.
 */
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { port: { type: 'string', default: '0' }, page: { type: 'string' }, motion: { type: 'boolean', default: false } } })
import { validateTree } from '../../task-tree.js'
// As the runtime hands them to the page: each tree validated (and so filled in, props and all).
const samples = JSON.parse(readFileSync(new URL('./cards.json', import.meta.url), 'utf8'))
for (const card of samples.cards) card.tree = validateTree(card.tree)
const page = values.page ? readFileSync(values.page, 'utf8') : await (await import('../build.mjs')).buildHudPage(true)
const state = () => ({ interactive: true, local: samples.cards, devices: [], motion: values.motion })
const server = createServer((req, res) => {
  const route = new URL(req.url, 'http://x').pathname
  if (route === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page); return }
  res.writeHead(200, { 'content-type': 'application/json' })
  if (route === '/state') { res.end(JSON.stringify(state())); return }
  res.end(JSON.stringify({ seq: 1, fields: {}, token: 'x', used: [] }))
})
server.listen(Number(values.port), '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}/`))
