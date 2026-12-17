/**
 * What the terminal needs beside the runtime (build.mjs): <folder>/worker.mjs with node-pty and its prebuilt parts for the
 * computers this build is for, and the window's page in <folder>/ui (on the computers with a screen).
 */
import { build } from 'esbuild'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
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
}

export async function buildTerminal(folder) {
  rmSync(folder, { recursive: true, force: true })
  mkdirSync(folder, { recursive: true })
  await build({ absWorkingDir: here, entryPoints: [join(here, 'worker.mjs')], outfile: join(folder, 'worker.mjs'), bundle: true, format: 'esm', platform: 'node', target: 'node22',
    legalComments: 'eof', logLevel: 'warning', external: ['@lydell/node-pty'], banner: { js: '// linxiq terminal (linxiq). Built file; source: products/linxiq-computer/terminal/worker.mjs.' } })
  // node-pty as it is published: it looks for its own files beside itself (the native part, a helper process on Windows).
  const pty = dirname(createRequire(import.meta.url).resolve('@lydell/node-pty/package.json')), scope = dirname(pty), to = join(folder, 'node_modules/@lydell')
  for (const name of readdirSync(scope).filter(name => /^node-pty(?:-|$)/.test(name) && existsSync(join(scope, name, 'package.json')))) {
    cpSync(join(scope, name), join(to, name), { recursive: true, dereference: true, filter: path => !/\.(?:pdb|d\.ts|map)$/.test(path) })
  }
  await buildTerminalPage(join(folder, 'ui'))
}
