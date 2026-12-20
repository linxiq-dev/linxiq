import { lstat, mkdir, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

// A directory is created only by a verified company enrollment on this computer.
// A caller-supplied custom path must already exist. No user text becomes a path component.
export function companyWorkspace(personal) {
  async function root() {
    const base = personal()
    if (!base || !isAbsolute(base)) return undefined
    return join(await realpath(base), '灵栖工作区')
  }
  async function ensure(path) {
    try { await mkdir(path, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path) throw new Error('请核对工作区位置')
  }
  async function prepare(scope, enrollment) {
    if (!/^[a-f0-9-]{36}$/.test(enrollment) || !/^[a-z0-9-]{1,60}$/.test(scope.agent)) return
    const base = await root()
    if (!base || scope.cwd !== join(base, scope.agent + '-' + enrollment.slice(0, 8))) return
    await ensure(base)
    await ensure(scope.cwd)
  }
  return { root, prepare }
}
