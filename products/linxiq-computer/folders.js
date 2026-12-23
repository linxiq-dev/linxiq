/**
 * The folders of this computer, for choosing where an Agent works. Names of folders only, one level at a time,
 * to the person whose computer it is; nothing in a file is read.
 */
import { access, mkdir, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, parse, posix, win32 } from 'node:path'

/** So many are shown; the rest is found by writing the path. */
const MOST = 400
/** Folders of the system in a person's home, or beside it: nobody works there. */
const HIDDEN = /^(?:[.$].*|Library|AppData|Application Data|NTUSER.*|System Volume Information|Recovery|PerfLogs|Windows|Program Files.*|ProgramData|Config\.Msi|MSOCache)$/i
/** A drive of another computer that is off answers after five seconds: one that is not there by now is left out, for a while. */
const DRIVE_MS = 400, PLACES_MS = 60_000
const REFUSED = new Set(['EPERM', 'EACCES'])

function folderError(code, message) {
  return Object.assign(new Error(message), { code })
}

function withTimeout(promise, ms, error) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(error), ms)
      timer.unref?.()
    }),
  ]).finally(() => clearTimeout(timer))
}

/** @param {{ platform?: string, home?: () => string, read?: typeof readdir, exists?: (path: string) => Promise<boolean>, now?: () => number }} options */
export function createFolders({ platform = process.platform, home = homedir, read = readdir, exists = path => access(path).then(() => true, () => false), now = Date.now } = {}) {
  const windows = platform === 'win32', path = windows ? win32 : posix
  /** A whole path on this computer. One on another machine's share would have Windows sign in there with the person's name. */
  function given(value) {
    if (typeof value !== 'string' || value.length > 1000 || /[\0\r\n]/.test(value) || !path.isAbsolute(value) || windows && (/^[\\/]{2}/.test(value) || !/^[a-z]:/i.test(value))) throw folderError('INVALID', `这不是这台电脑上的文件夹：${String(value).slice(0, 200)}`)
    return path.normalize(value)
  }
  const there = where => withTimeout(Promise.resolve(exists(where)), DRIVE_MS, new Error('no answer')).catch(() => false)
  let begun = -Infinity, found
  /** Where to begin. One look at a time, kept for a minute: each waits for drives that may not answer. */
  function places() {
    if (found && now() - begun < PLACES_MS) return found
    const at = home(), all = [['主目录', at], ['桌面', path.join(at, 'Desktop')], [windows ? '文档' : '文稿', path.join(at, 'Documents')], ...(windows ? [...'CDEFGHIJKLMNOPQRSTUVWXYZ'].map(letter => [`${letter} 盘`, `${letter}:\\`]) : [])]
    begun = now()
    return found = Promise.all(all.map(async ([name, where]) => await there(where) && { name, path: where })).then(list => list.filter(Boolean))
  }

  const operations = {
    /** → { path, parent?, folders: [name], more, places: [{ name, path }], home, sep } */
    async list(wanted) {
      const at = wanted ? given(wanted) : home()
      const around = places()
      let inside
      try { inside = await read(at, { withFileTypes: true }) } catch (error) {
        if (REFUSED.has(error.code)) throw folderError('NOT_ALLOWED', `系统不让灵栖看这个文件夹：${at}`)
        throw folderError('NOT_FOUND', `没有这个文件夹：${at}`)
      }
      const folders = inside.filter(one => one.isDirectory() && !HIDDEN.test(one.name)).map(one => one.name).sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true })), parent = path.dirname(at)
      return { path: at, ...(parent !== at ? { parent } : {}), folders: folders.slice(0, MOST), more: Math.max(0, folders.length - MOST), places: await around, home: home(), sep: path.sep }
    },
    /** There afterwards, whether or not it was before. → { path, made } */
    async make(wanted) {
      const at = given(wanted)
      const known = await stat(at).catch(() => undefined)
      if (known) { if (!known.isDirectory()) throw folderError('INVALID', `这里已经有一个同名的文件：${at}`); return { path: at, made: false } }
      try { await mkdir(at, { recursive: true }) } catch (error) { throw folderError(REFUSED.has(error.code) ? 'NOT_ALLOWED' : 'INVALID', REFUSED.has(error.code) ? `系统不让灵栖在这里建文件夹：${at}` : `没建成这个文件夹：${at}`) }
      return { path: at, made: true }
    },
  }
  /** { make: path } or { path? }. On a Windows service it runs in the person's own session (main.mjs), with their home and rights. */
  return ({ path: wanted, make } = {}) => make === undefined ? operations.list(wanted) : operations.make(make)
}

/** Personal Agent workspace root: explicitly approved folder, or default `<personal>/灵栖工作区`. */
export function personalWorkspace(personal, configured = () => undefined) {
  return {
    async root() {
      const chosen = configured()
      if (chosen) {
        if (typeof chosen !== 'string' || !isAbsolute(chosen) || /^[\\/]{2}/.test(chosen) || /[\p{Cc}]/u.test(chosen) ||
          chosen === parse(chosen).root || await realpath(chosen) !== chosen) {
          throw new Error('工作目录已变更')
        }
        return chosen
      }
      const base = personal()
      if (!base || !isAbsolute(base)) return undefined
      return join(await realpath(base), '灵栖工作区')
    },
  }
}

export const folderOperation = createFolders()
