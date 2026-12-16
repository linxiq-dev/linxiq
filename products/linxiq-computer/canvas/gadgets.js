/**
 * The small tools a person pinned (a timer, a colour picker, a score board): drawings kept by name, the same on each of the
 * account's computers. They go from one computer to the other over the link between them, end to end (link.canvas), never
 * through the Server as they are: each says what it has and since when, then only what is newer goes, one tool at a time.
 *
 *   <folder>/<name in base64url>.json     { name, at, from, free, size, saved, files, … }; gone.json: what was unpinned, and when
 */
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'

/** Files of a tool that go along to another computer; with more it stays where it was pinned. */
const ALONG = 2 * 1024 * 1024
const MOST = 60
/** Clocks differ a little; a tool from further ahead than this is not believed: nothing could replace it any more. */
const AHEAD_MS = 10 * 60_000

/** @param {{ folder?: string, keep?: (name: string, data: string) => Promise<string>, changed?: (how: 'tool' | 'state') => void, log?: (line: string) => void }} options  keep: base64 bytes as one of the canvas's files → its path; changed: a tool came or went, or only what it keeps */
export function createGadgets({ folder, keep = async () => undefined, changed = () => {}, log = () => {} }) {
  const fileOf = name => join(folder, `${Buffer.from(name).toString('base64url')}.json`)
  const read = path => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return undefined } }
  const gone = () => folder && read(join(folder, 'gone.json')) || {}
  const write = (path, value) => { mkdirSync(folder, { recursive: true, mode: 0o700 }); writeFileAtomic(path, JSON.stringify(value), 0o600) }
  const names = () => { try { return readdirSync(folder).filter(name => name.endsWith('.json') && name !== 'gone.json').map(name => Buffer.from(name.slice(0, -5), 'base64url').toString('utf8')).sort() } catch { return [] } }
  const get = name => folder ? read(fileOf(name)) : undefined
  return {
    names, get,
    put(name, tool) {
      if (!folder) return
      if (names().length >= MOST && !get(name)) throw new Error(`最多钉住 ${MOST} 个，先取消几个`)
      write(fileOf(name), { ...tool, name, at: tool.at ?? Date.now() }); changed('tool')
    },
    /** What a tool keeps for itself (linxiq.save): the tool stays as it is and whose it is. */
    keep(name, saved, at = Date.now()) { const tool = get(name); if (!tool) return; write(fileOf(name), { ...tool, saved, at }); changed('state') },
    drop(name, at = Date.now()) { if (!folder || !get(name)) return; rmSync(fileOf(name), { force: true }); write(join(folder, 'gone.json'), { ...gone(), [name]: at }); changed('tool') },
    /** What is here and since when, and what was unpinned: { have: { name: at }, gone }. */
    index: () => ({ have: Object.fromEntries(names().map(name => [name, get(name)?.at ?? 0])), gone: gone() }),
    /** One tool with its files, as another computer gets it (merge): {} where it is gone or too large. */
    doc(name) {
      const tools = {}, tool = get(name)
      if (tool) {
        try {
          const files = Object.fromEntries(Object.entries(tool.files ?? {}).map(([own, path]) => [own, { end: path.split('.').pop(), data: readFileSync(path).toString('base64') }]))
          if (Object.values(files).reduce((sum, one) => sum + one.data.length, 0) <= ALONG * 4 / 3) tools[name] = { ...tool, files }
        } catch (error) { log(`canvas: ${name} stays here (${error.message})`) }
      }
      return { tools }
    },
    /** Takes over what is newer on another computer. → whether anything changed here */
    async merge(doc) {
      if (!folder || !doc || typeof doc !== 'object') return false
      let any = false
      const late = Date.now() + AHEAD_MS
      for (const [name, at] of Object.entries(doc.gone ?? {})) if (Number.isFinite(at) && at < late && get(name)?.at < at) { rmSync(fileOf(name), { force: true }); write(join(folder, 'gone.json'), { ...gone(), [name]: at }); any = true }
      for (const [name, tool] of Object.entries(doc.tools ?? {}).slice(0, MOST)) {
        const here = get(name)
        if (typeof tool?.free !== 'string' || !(tool.at < late) || [...name].length > 40 || here?.at >= tool.at || gone()[name] >= tool.at) continue
        const files = {}
        for (const [own, { end, data } = {}] of Object.entries(tool.files ?? {}).slice(0, 40)) if (typeof data === 'string' && /^[a-z0-9]{1,5}$/i.test(end)) files[own] = await keep(`x.${end}`, data)
        write(fileOf(name), { ...tool, name, files }); any = true
      }
      if (any) changed('tool')
      return any
    },
  }
}
