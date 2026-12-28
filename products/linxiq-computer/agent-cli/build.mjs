/**
 * The Agent CLI package: linxiq's runtime as the `linxiq` command for a computer without the linxiq app, so that its
 * Agents get linxiq's MCP server and the linxiq skill (`linxiq agent setup`). It needs Node 22 or newer there.
 *
 *   node products/linxiq-computer/agent-cli/build.mjs [--out <dir>]     default .artifacts/linxiq/agent-cli
 *
 * Writes into <dir>:
 *   linxiq-agent/                       linxiq.mjs, linxiq-agent-keeper.mjs, adapters/, terminal/, preview/, skills/linxiq/, README.md
 *   linxiq-agent-<version>.tar.gz/.zip  that folder, for the Remote's resource linxiq-agent
 *   install.sh, install.ps1, host.sh    published with them; the Remote serves them at /install/agent.sh|ps1 and
 *                                       /install/host.sh (a Linux server: this runtime as a systemd service) with
 *                                       __LINXIQ_SERVER__ replaced by its own address
 */
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildTerminal } from '../terminal/build.mjs'
import { RELEASE_KEYS } from '../release-keys.js'

const here = dirname(fileURLToPath(import.meta.url)), root = resolve(here, '../../..')
const args = process.argv.slice(2)
if (args.length && (args.length !== 2 || args[0] !== '--out')) throw new Error('Usage: node products/linxiq-computer/agent-cli/build.mjs [--out <dir>]')
const out = resolve(args[1] ?? join(root, '.artifacts/linxiq/agent-cli'))
const version = JSON.parse(readFileSync(join(here, '../package.json'), 'utf8')).version

rmSync(out, { recursive: true, force: true })
const folder = join(out, 'linxiq-agent')
mkdirSync(folder, { recursive: true })
// The runtime; build.mjs writes preview/ and skills/linxiq/ beside it.
execFileSync(process.execPath, [join(here, '../build.mjs'), '--out', join(folder, 'linxiq.mjs')], { stdio: ['ignore', 'ignore', 'inherit'] })
// No screen here for the canvas to draw on.
rmSync(join(folder, 'canvas'), { recursive: true, force: true })
// Nor a window for terminals; but a Linux server of either kind gives one.
await buildTerminal(join(folder, 'terminal'), { linux: true })
cpSync(join(here, 'README.md'), join(folder, 'README.md'))
cpSync(join(here, 'install.ps1'), join(out, 'install.ps1'))
cpSync(join(here, '../installer/install.sh'), join(out, 'install-unified.sh'))
cpSync(join(here, '../installer/install.ps1'), join(out, 'install-unified.ps1'))
cpSync(join(here, '../linux/linxiq.service'), join(folder, 'linxiq.service'))
const installer = readFileSync(join(here, 'install.sh'), 'utf8')
  .replace('__LINXIQ_RELEASE_KEYS__', JSON.stringify(RELEASE_KEYS))
// One implementation for both public names: host.sh is the existing 添加电脑 URL, agent.sh the Agent CLI URL.
for (const name of ['install.sh', 'host.sh']) writeFileSync(join(out, name), installer, { mode: 0o755 })

const name = `linxiq-agent-${version}`
// No macOS metadata or extended attributes in the archive: GNU tar on Linux warns about every one.
const plain = process.platform === 'darwin' ? ['--no-mac-metadata', '--no-xattrs'] : ['--no-xattrs']
execFileSync('tar', [...plain, '-czf', `${name}.tar.gz`, 'linxiq-agent'], { cwd: out, env: { ...process.env, COPYFILE_DISABLE: '1' } })
// Windows ships libarchive's tar with ZIP support but no separate zip executable.
if (process.platform === 'win32') execFileSync('tar', ['-a', '-cf', `${name}.zip`, 'linxiq-agent'], { cwd: out })
else execFileSync('zip', ['-qr', '-X', `${name}.zip`, 'linxiq-agent'], { cwd: out })
console.log(out)
