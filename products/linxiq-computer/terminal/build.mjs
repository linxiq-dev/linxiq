/**
 * What the terminal needs beside the runtime (build.mjs): <folder>/worker.mjs with node-pty and its prebuilt parts for the
 * computers this build is for, and the window's page in <folder>/ui (on the computers with a screen).
 */
import { build } from 'esbuild'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const here = import.meta.dirname

export async function buildTerminalPage(folder) {
  mkdirSync(folder, { recursive: true })
  await build({ absWorkingDir: here, entryPoints: [join(here, 'ui/terminal.js')], outfile: join(folder, 'terminal.js'), bundle: true, format: 'iife', platform: 'browser',
    target: ['safari16', 'chrome110'], minify: true, legalComments: 'eof', logLevel: 'warning' })
  const require = createRequire(import.meta.url)
  writeFileSync(join(folder, 'terminal.css'), readFileSync(require.resolve('@xterm/xterm/css/xterm.css'), 'utf8') + readFileSync(join(here, 'ui/terminal.css'), 'utf8'))
  cpSync(join(here, 'ui/index.html'), join(folder, 'index.html'))
  cpSync(join(dirname(require.resolve('@xterm/xterm/package.json')), 'LICENSE'), join(folder, 'LICENSE-xterm.txt'))
}

/** `linux`: for the Agent CLI package, which Linux servers of either kind install, and which has no window to show. */
export async function buildTerminal(folder, { linux = false } = {}) {
  rmSync(folder, { recursive: true, force: true })
  mkdirSync(folder, { recursive: true })
  await build({ absWorkingDir: here, entryPoints: [join(here, 'worker.mjs')], outfile: join(folder, 'worker.mjs'), bundle: true, format: 'esm', platform: 'node', target: 'node22',
    legalComments: 'eof', logLevel: 'warning', external: ['@lydell/node-pty'], banner: { js: '// linxiq terminal (linxiq). Built file; source: products/linxiq-computer/terminal/worker.mjs.' } })
  // node-pty as it is published: it looks for its own files beside itself (the native part, a helper process on Windows).
  const pty = dirname(createRequire(import.meta.url).resolve('@lydell/node-pty/package.json')), scope = dirname(pty), to = join(folder, 'node_modules/@lydell')
  const wanted = ['node-pty', `node-pty-${process.platform}-${process.arch}`, ...(linux ? ['node-pty-linux-x64', 'node-pty-linux-arm64'] : [])]
  for (const name of new Set(wanted)) {
    if (!existsSync(join(scope, name, 'package.json'))) throw new Error(`${name} is not installed: pnpm install (pnpm-workspace.yaml, supportedArchitectures)`)
    cpSync(join(scope, name), join(to, name), { recursive: true, dereference: true, filter: path => !/\.(?:pdb|d\.ts|map)$/.test(path) })
  }
  if (!linux) await buildTerminalPage(join(folder, 'ui'))
}
