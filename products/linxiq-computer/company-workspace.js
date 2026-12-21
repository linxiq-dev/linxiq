import { lstat, mkdir, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isAbsolute, join, relative, sep, parse } from 'node:path'

// A directory is created only by a verified company enrollment on this computer.
// A caller-supplied custom path must already exist. Managed paths require safe single segments bound to both identities.
export function companyWorkspace(personal, configured = () => undefined) {
  async function root() {
    const chosen = configured()
    if (chosen) {
      if (!isAbsolute(chosen) || chosen === parse(chosen).root || await realpath(chosen) !== chosen) throw new Error('公司工作目录已变更')
      return chosen
    }
    const base = personal()
    if (!base || !isAbsolute(base)) return undefined
    return join(await realpath(base), '灵栖工作区')
  }
  async function ensure(path) {
    try { await mkdir(path, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path) throw new Error('请核对工作区位置')
  }
  async function prepare(scope, enrollment, companyId) {
    if (!/^[a-z0-9-]{1,60}$/.test(scope.agent)) return
    const base = await root()
    if (!base) return
    if (/^[a-f0-9-]{36}$/.test(enrollment) && scope.cwd === join(base, scope.agent + '-' + enrollment.slice(0, 8))) {
      await ensure(base)
      await ensure(scope.cwd)
      return
    }
    if (!/^[a-f0-9]{32}$/.test(enrollment) || !companyId) return
    const [company, employee, ...extra] = relative(base, scope.cwd).split(sep)
    const matches = (segment, key) => segment && /^[\p{L}\p{N}_ -]{1,46}-[a-f0-9]{12}$/u.test(segment) &&
      segment.endsWith('-' + createHash('sha256').update(key).digest('hex').slice(0, 12))
    if (extra.length || !matches(company, companyId) || !matches(employee, enrollment) ||
        scope.cwd !== join(base, company, employee)) return false
    await ensure(base)
    await ensure(join(base, company))
    await ensure(scope.cwd)
  }
  return { root, prepare }
}
