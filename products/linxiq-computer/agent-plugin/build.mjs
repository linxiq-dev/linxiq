/**
 * Assemble the Agent plugin: a Claude Code plugin marketplace whose one plugin carries the linxiq runtime
 * and runs it as the Agent's own controller (`linxiq mcp --as claude-code`).
 *
 *   node products/linxiq-computer/agent-plugin/build.mjs [--out <dir>]     default .artifacts/linxiq/agent-plugin
 *
 * The same directory serves Codex and other Agents: they register `node <dir>/linxiq/linxiq.mjs mcp --as <name>`
 * themselves (README.md here has the prompts).
 */
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url)), root = resolve(here, '../../..')
const args = process.argv.slice(2)
if (args.length && (args.length !== 2 || args[0] !== '--out')) throw new Error('Usage: node products/linxiq-computer/agent-plugin/build.mjs [--out <dir>]')
const out = resolve(args[1] ?? join(root, '.artifacts/linxiq/agent-plugin'))
const version = JSON.parse(readFileSync(join(here, '../package.json'), 'utf8')).version

rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })
cpSync(join(here, '.claude-plugin'), join(out, '.claude-plugin'), { recursive: true })
cpSync(join(here, 'linxiq'), join(out, 'linxiq'), { recursive: true })
cpSync(join(here, 'README.md'), join(out, 'README.md'))
const preview = join(out, 'linxiq/preview')
cpSync(join(here, 'preview'), preview, { recursive: true })
cpSync(join(root, 'core/device-tools/client/live-video.js'), join(preview, 'live-video.js'))
const manifest = join(out, 'linxiq/.claude-plugin/plugin.json')
writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')), version }, null, 2) + '\n')
execFileSync(process.execPath, [join(here, '../build.mjs'), '--out', join(out, 'linxiq/linxiq.mjs')], { stdio: ['ignore', 'ignore', 'inherit'] })
console.log(out)
