/**
 * One terminal of this computer: a shell on a pseudo terminal (node-pty), in a process of its own. host.js starts it as the
 * person (in a Windows service install in their session, session-link.js), so a shell that brings its program down takes
 * nothing of linxiq with it, and the terminal ends when linxiq does.
 *
 *   stdin    JSON, one a line: first { file, args, cwd, cols, rows }, then { w: "typed" } | { r: [cols, rows] } |
 *            { p: true | false } (hold the output back, let it go on) | { busy: n } | { k: true } (end it)
 *   stdout   what the terminal shows, byte for byte
 *   stderr   JSON, one a line: { pid } | { exit, signal } | { error } | { busy: n, name } (what runs in it besides the shell)
 */
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { eachLine } from '../lines.js'

const tell = value => process.stderr.write(`${JSON.stringify(value)}\n`)
let pty

const asked = (file, args) => new Promise(resolve => execFile(file, args, { windowsHide: true, timeout: 5000 }, (_error, stdout) => resolve(String(stdout ?? '').trim())))
/** What runs in the terminal in front of its shell, or null: the process group that has the terminal, when that is not the shell's. */
async function running() {
  if (process.platform === 'win32') {
    const name = await asked('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${pty.pid}' | Where-Object Name -ne 'conhost.exe' | Select-Object -First 1).Name`])
    return name.replace(/\.exe$/i, '') || null
  }
  if (process.platform === 'linux') {
    // After the name in brackets, which may hold anything: state, ppid, pgrp, session, tty, and whose the terminal is.
    const front = Number(readFileSync(`/proc/${pty.pid}/stat`, 'utf8').split(') ').at(-1).split(' ')[5])
    return front > 0 && front !== pty.pid ? readFileSync(`/proc/${front}/comm`, 'utf8').trim() : null
  }
  const front = Number(await asked('/bin/ps', ['-o', 'tpgid=', '-p', String(pty.pid)]))
  return front > 0 && front !== pty.pid ? basename(await asked('/bin/ps', ['-o', 'comm=', '-p', String(front)])) || null : null
}

async function open({ file, args = [], cwd, cols = 80, rows = 24 }) {
  const { spawn } = await import('@lydell/node-pty')
  pty = spawn(file, args, { name: 'xterm-256color', cwd, cols, rows, env: process.env, encoding: null })
  pty.onData(data => process.stdout.write(typeof data === 'string' ? Buffer.from(data, 'utf8') : data))
  pty.onExit(({ exitCode, signal }) => {
    tell({ exit: exitCode ?? 0, signal: signal || undefined })
    // What it showed last is still on its way out.
    process.stdout.write('', () => setTimeout(() => process.exit(0), 20))
  })
  tell({ pid: pty.pid })
}

const end = () => { try { pty?.kill() } catch { /* it is gone */ } setTimeout(() => process.exit(0), 1500).unref() }
let begun = false
eachLine(process.stdin, async line => {
  let order
  try { order = JSON.parse(line) } catch { return }
  try {
    if (!begun) { begun = true; await open(order); return }
    if (!pty) return
    if (typeof order.w === 'string') pty.write(order.w)
    else if (Array.isArray(order.r)) pty.resize(order.r[0], order.r[1])
    else if (typeof order.p === 'boolean') order.p ? pty.pause() : pty.resume()
    else if (order.busy !== undefined) tell({ busy: order.busy, name: await running() })
    else if (order.k) end()
  } catch (error) {
    tell({ error: error.message })
    if (!pty) process.exit(1)
  }
}, end)
process.stdout.on('error', () => {})
