/**
 * The programs between ACP and an Agent that does not speak it itself.
 *
 *   codex-acp          comes with linxiq (build.mjs bundles it): it drives the Codex installed here
 *   claude-agent-acp   fetched from npm the first time Claude Code is wanted, these versions and no others: it contains
 *                      Anthropic's Agent SDK, which linxiq does not hand out. It drives the Claude Code installed here
 *
 * Both speak for the Agent's own program with the person's own sign-in; neither brings one.
 */
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { failure } from './connection.js'

/** claude-agent-acp and all it needs, as published on npm (the Agent SDK without its own copy of Claude Code). */
export const CLAUDE_PACKAGES = [
  { name: '@agentclientprotocol/claude-agent-acp', version: '0.117.1',
    integrity: 'sha512-Rop5/GkKlJxsEolZKiWgXafiEWv5zFV4EjiMekAGYJAhGGZRoHuAZ6iIptRIuxfeswGKc7QCwOymkSzbpFUOXw==' },
  { name: '@agentclientprotocol/sdk', version: '2.14.0',
    integrity: 'sha512-gIfxCVWL2utf8I84YBmQZN69QodUSrgAyaU2rWyd2eNQ+ZXQbue/hPGIAPye4x3zJ4RwAjJpe9qdaRg59xhjyg==' },
  { name: '@anthropic-ai/claude-agent-sdk', version: '0.3.341',
    integrity: 'sha512-9GtZkaI4F8a9l9PwbpVuVge9APCz60EfLYSHCeVH8QaBq9WYtvPlLRasBFqTrD7MetGCnQQgf0uuHCaFA0n4nA==' },
  { name: 'zod', version: '4.6.7',
    integrity: 'sha512-g8W2D2kU6a8untc053fX1uVBKzM7yqAxW/3zwk83+6RyF2+SKOuV+c0wBDhUwzV1PaGapmZH+rmcUzPf+3CGwg==' },
  { name: 'diff', version: '9.0.0',
    integrity: 'sha512-svtcdpS8CgJyqAjEQIXdb3OjhFVVYjzGAPO8WGCmRbrml64SPw/jJD4GoE98aR7r25A0XcgrK3F02yw9R/vhQw==' },
]
/** npm, and its mirror in mainland China: what either gives is checked against the hashes above. */
const REGISTRIES = ['https://registry.npmjs.org', 'https://registry.npmmirror.com']
const MAX_PACKAGE = 64 * 1024 * 1024

async function fetchPackage({ name, version, integrity }, request) {
  let problem
  for (const registry of REGISTRIES) {
    try {
      const response = await request(`${registry}/${name}/-/${name.split('/').at(-1)}-${version}.tgz`, { signal: AbortSignal.timeout(60_000) })
      if (!response.ok) throw failure(`${new URL(registry).host} answered ${response.status} for ${name}`, 'ADAPTER_DOWNLOAD')
      const bytes = Buffer.from(await response.arrayBuffer())
      if (bytes.length > MAX_PACKAGE || `sha512-${createHash('sha512').update(bytes).digest('base64')}` !== integrity) throw failure(`${name} ${version} from ${new URL(registry).host} is not the one linxiq knows`, 'ADAPTER_INTEGRITY')
      return bytes
    } catch (error) { problem = error }
  }
  throw failure(`Could not fetch what Claude Code needs: ${problem.message}`, problem.code ?? 'ADAPTER_DOWNLOAD')
}

/** tar comes with macOS, Linux and Windows 10 and later. */
const unpack = (file, folder) => promisify(execFile)('tar', ['-xzf', file, '-C', folder, '--strip-components', '1'], { windowsHide: true })

export function createAdapters({ bundled, home, packages = CLAUDE_PACKAGES, fetch: request = globalThis.fetch }) {
  let claude
  async function installClaude() {
    const [main] = packages, folder = join(home, 'agent-adapters', `claude-agent-acp-${main.version}`)
    const entry = join(folder, 'node_modules', main.name, 'dist', 'index.js')
    if (existsSync(entry)) return entry
    const staging = join(home, 'agent-adapters', `.${randomUUID()}`)
    try {
      for (const item of packages) {
        const target = join(staging, 'node_modules', item.name), file = join(staging, 'package.tgz')
        mkdirSync(target, { recursive: true, mode: 0o700 })
        writeFileSync(file, await fetchPackage(item, request), { mode: 0o600 })
        await unpack(file, target)
        rmSync(file)
      }
      rmSync(folder, { recursive: true, force: true })
      renameSync(staging, folder)
      return entry
    } finally { rmSync(staging, { recursive: true, force: true }) }
  }
  return {
    async path(name) {
      if (name === 'claude-agent-acp') return await (claude ??= installClaude().finally(() => { claude = undefined }))
      const file = join(bundled, `${name}.mjs`)
      if (!existsSync(file)) throw failure(`This linxiq came without ${name}`, 'ADAPTER_MISSING')
      return file
    },
  }
}
