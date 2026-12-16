/**
 * The folders of this computer, for choosing where an Agent works (the company's pages: hiring, changing a member). Names of
 * folders only, one level at a time, to the person whose computer it is (index.js sees to that); nothing in a file is read.
 */
import { existsSync } from 'node:fs'
import { mkdir, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { companyError } from './service.js'

/** So many are shown; the rest is found by writing the path. */
const MOST = 400
/** Folders of the system in a person's home, or beside it: nobody works there. */
const HIDDEN = /^(?:[.$].*|Library|AppData|Application Data|NTUSER.*|System Volume Information|Recovery|PerfLogs|Windows|Program Files.*|ProgramData|Config\.Msi|MSOCache)$/i
const REFUSED = new Set(['EPERM', 'EACCES'])

/** @param {{ platform?: string, home?: () => string, read?: typeof readdir, exists?: (path: string) => boolean }} options */
export function createFolders({ platform = process.platform, home = homedir, read = readdir, exists = existsSync } = {}) {
  const windows = platform === 'win32', path = windows ? win32 : posix
  /** A whole path on this computer. One on another machine's share would have Windows sign in there with the person's name. */
  function given(value) {
    if (typeof value !== 'string' || value.length > 1000 || /[\0\r\n]/.test(value) || !path.isAbsolute(value) || windows && (/^[\\/]{2}/.test(value) || !/^[a-z]:/i.test(value))) throw companyError('INVALID', `这不是这台电脑上的文件夹：${String(value).slice(0, 200)}`)
    return path.normalize(value)
  }
  const drives = () => [...'CDEFGHIJKLMNOPQRSTUVWXYZ'].map(letter => `${letter}:\\`).filter(exists)
  function places() {
    const at = home(), known = [['主目录', at], ['桌面', path.join(at, 'Desktop')], [windows ? '文档' : '文稿', path.join(at, 'Documents')]]
    return [...known.filter(([, where]) => exists(where)), ...(windows ? drives().map(drive => [`${drive[0]} 盘`, drive]) : [])].map(([name, where]) => ({ name, path: where }))
  }

  const operations = {
    /** → { path, parent?, folders: [name], more, places: [{ name, path }], home, sep } */
    async list(wanted) {
      const at = wanted ? given(wanted) : home()
      let found
      try { found = await read(at, { withFileTypes: true }) } catch (error) {
        if (REFUSED.has(error.code)) throw companyError('NOT_ALLOWED', `系统不让灵栖看这个文件夹：${at}`)
        throw companyError('NOT_FOUND', `没有这个文件夹：${at}`)
      }
      const folders = found.filter(one => one.isDirectory() && !HIDDEN.test(one.name)).map(one => one.name).sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true })), parent = path.dirname(at)
      return { path: at, ...(parent !== at ? { parent } : {}), folders: folders.slice(0, MOST), more: Math.max(0, folders.length - MOST), places: places(), home: home(), sep: path.sep }
    },
    /** There afterwards, whether or not it was before. → { path, made } */
    async make(wanted) {
      const at = given(wanted)
      const there = await stat(at).catch(() => undefined)
      if (there) { if (!there.isDirectory()) throw companyError('INVALID', `这里已经有一个同名的文件：${at}`); return { path: at, made: false } }
      try { await mkdir(at, { recursive: true }) } catch (error) { throw companyError(REFUSED.has(error.code) ? 'NOT_ALLOWED' : 'INVALID', REFUSED.has(error.code) ? `系统不让灵栖在这里建文件夹：${at}` : `没建成这个文件夹：${at}`) }
      return { path: at, made: true }
    },
  }
  /** { make: path } or { path? }. On a Windows service it runs in the person's own session (main.mjs), with their home and rights. */
  return ({ path: wanted, make } = {}) => make === undefined ? operations.list(wanted) : operations.make(make)
}
export const folderOperation = createFolders()
