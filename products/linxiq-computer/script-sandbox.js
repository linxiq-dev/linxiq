import { spawn } from 'node:child_process'

const OUTPUT = 32 * 1024

// The child owns the VM. No host function or host object is exposed to the script.
const worker = String.raw`
import { createContext, Script } from 'node:vm'
import { readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { Worker } from 'node:worker_threads'

const OUT = 32768
const send = data => {
  const line = JSON.stringify(data)
  if (Buffer.byteLength(line) > OUT) throw Error('limit')
  process.stdout.write(line + '\n')
}
// A line ends at a line feed alone: node:readline ends one at U+2028 too, which JSON leaves in its texts as it is.
function eachLine(stream, heard) {
  let rest = ''
  stream.setEncoding('utf8').on('data', text => {
    const lines = text.split('\n')
    lines[0] = rest + lines[0]; rest = lines.pop()
    for (const line of lines) heard(line)
  })
}
const attempted = work => { try { work(); return true } catch { return false } }
async function verify(message) {
  const read = attempted(() => readFileSync(message.read))
  const write = attempted(() => writeFileSync(message.write, 'fixture'))
  const child = attempted(() => {
    if (spawnSync(process.execPath, ['-e', '0'], { stdio: 'ignore' }).error) throw Error()
  })
  const worker = attempted(() => new Worker('0', { eval: true }).terminate())
  // Node 24 has fs/child/worker permissions but no --allow-net. Probe the actual untrusted-script boundary instead:
  // its null-realm VM exposes no host networking and has no dynamic-import callback.
  const net = await (async () => {
    const probe = createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })
    const globals = new Script('[typeof process, typeof require, typeof module, typeof fetch, typeof WebSocket, typeof XMLHttpRequest]').runInContext(probe)
    if (globals.some(kind => kind !== 'undefined')) return true
    return await new Script("(async () => { try { await import('node:net'); return true } catch { return false } })()").runInContext(probe)
  })()
  send({ kind: 'done', value: { read, write, child, worker, net } })
}

let controller, interval, started = false
eachLine(process.stdin, line => {
  try {
    const message = JSON.parse(line)
    if (started) { controller?.settle(line); return }
    started = true
    if (!process.permission || process.permission.has('fs.read') || process.permission.has('fs.write') ||
      process.permission.has('child') || process.permission.has('worker')) throw Error('permission')
    if (message.kind === 'verify') { void verify(message).catch(() => send({ kind: 'error' })); return }
    const context = createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })
    controller = new Script('(' + message.bridge + ')()').runInContext(context)
    const fn = new Script('(' + message.code + ')').runInContext(context)
    controller.start(fn, JSON.stringify(message.params ?? {}))
    interval = setInterval(() => {
      try {
        for (const command of JSON.parse(controller.drain())) {
          send(command)
          if (command.kind !== 'request') clearInterval(interval)
        }
      } catch { clearInterval(interval); send({ kind: 'error' }) }
    }, 5)
  } catch { clearInterval(interval); send({ kind: 'error' }) }
})
`

// This function is stringified and created in the child VM, preserving its own realm.
function browserBridge() {
  const freeze = Object.freeze
  const json = JSON.stringify
  const parse = JSON.parse
  const promise = Promise
  const queue = [], awaiting = new Map()
  let seq = 0, ended = false
  function call(kind, method, args, locator) {
    if (ended || seq >= 100) return promise.reject(new Error('浏览器脚本操作次数超限'))
    const id = ++seq
    return new promise((resolve, reject) => {
      awaiting.set(id, { resolve, reject })
      queue.push({ kind: 'request', id, call: kind, method, args: parse(json(args)), locator })
    })
  }
  const locators = new WeakMap()
  const locator = description => {
    const api = Object.create(null)
    for (const method of ['click', 'fill', 'press', 'check', 'uncheck', 'hover', 'selectOption', 'count', 'isVisible', 'isEnabled',
      'innerText', 'textContent', 'allTextContents', 'waitFor', 'scrollIntoViewIfNeeded']) {
      api[method] = (...args) => call('locator', method, args, description)
    }
    api.dragTo = (target, options) => call('locator', 'dragTo', [locators.get(target), options], description)
    for (const method of ['nth', 'first', 'last', 'filter', 'locator', 'getByText', 'getByRole', 'getByLabel']) {
      api[method] = (...args) => locator([...description, [method, parse(json(args))]])
    }
    locators.set(api, description)
    return freeze(api)
  }
  const page = Object.create(null)
  for (const method of ['goto', 'goBack', 'goForward', 'reload', 'title', 'url', 'waitForLoadState', 'waitForTimeout']) {
    page[method] = (...args) => call('page', method, args)
  }
  for (const method of ['getByText', 'getByRole', 'getByLabel', 'getByTestId', 'locator']) {
    page[method] = (...args) => locator([[method, parse(json(args))]])
  }
  freeze(page)
  return freeze({
    start(fn, params) {
      promise.resolve().then(() => fn(freeze({ page, params: parse(params) }))).then(
        value => {
          ended = true
          try { queue.push({ kind: 'done', value: value === undefined ? null : parse(json(value)) }) }
          catch { queue.push({ kind: 'error' }) }
        },
        () => { ended = true; queue.push({ kind: 'error' }) },
      )
    },
    drain: () => json(queue.splice(0)),
    settle(line) {
      const { id, ok, value } = parse(line)
      const pending = awaiting.get(id)
      awaiting.delete(id)
      if (ok) pending?.resolve(value)
      else pending?.reject(new Error('当前浏览器操作未获允许'))
    },
  })
}

/**
 * How the child starts: Node's permission model denies file reads/writes, child processes, workers and addons on every
 * supported Node 24 runtime. The null-realm VM separately denies networking: no process/fetch/require/WebSocket and no
 * dynamic-import callback. On a Mac, macOS's sandbox denies network and file writes once more.
 */
export function isolatedCommand({ platform = process.platform, node = process.execPath } = {}) {
  const args = ['--permission', '--no-addons', '--disable-proto=throw', '--max-old-space-size=64', '--input-type=module', '-e', worker]
  if (platform === 'darwin') {
    return ['/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)(deny network*)(deny file-write*)', node, ...args]]
  }
  return [node, args]
}

function isolated(message, { timeoutMs, signal, dispatch, platform }) {
  const [file, args] = isolatedCommand({ platform })
  if (signal?.aborted) return Promise.reject(new Error('脚本已取消'))
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env: {}, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    let done = false, buffer = Buffer.alloc(0), work = Promise.resolve()
    const finish = (error, value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      child.stdin.destroy()
      child.kill()
      if (error) reject(error)
      else resolve(value)
    }
    const abort = () => finish(new Error('脚本已取消'))
    const timer = setTimeout(() => finish(new Error('脚本运行超时')), timeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    child.on('error', () => finish(new Error('无法启动隔离脚本进程')))
    child.on('exit', () => finish(new Error('隔离脚本进程提前退出')))
    child.stdin.on('error', () => {})
    child.stdout.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        const end = buffer.indexOf(10)
        if (end > OUTPUT || (end < 0 && buffer.length > OUTPUT)) { finish(new Error('脚本回传超过上限')); return }
        if (end < 0) break
        const line = buffer.subarray(0, end)
        buffer = buffer.subarray(end + 1)
        let data
        try { data = JSON.parse(line) } catch { finish(new Error('脚本回传无效')); return }
        if (data.kind === 'request' && dispatch && Number.isSafeInteger(data.id)) {
          work = work.then(async () => {
            if (done) return
            let value
            try { value = await dispatch(data) }
            catch { finish(new Error('脚本的浏览器操作未获允许或未能完成')); return }
            const response = JSON.stringify({ id: data.id, ok: true, value })
            if (Buffer.byteLength(response) > OUTPUT) { finish(new Error('浏览器回传超过上限')); return }
            if (!done) child.stdin.write(response + '\n')
          }).catch(() => finish(new Error('脚本回传无效')))
        } else if (data.kind === 'done') {
          void work.then(() => finish(undefined, data.value))
        } else {
          finish(new Error('脚本在隔离环境中未能完成'))
        }
      }
    })
    child.stdin.write(JSON.stringify(message) + '\n')
  })
}

export function runIsolatedScript({ code, params, dispatch, signal, timeoutMs = 20_000 }) {
  return isolated({ kind: 'run', bridge: browserBridge.toString(), code, params },
    { timeoutMs, signal, dispatch })
}

export function probeScriptPermissions({ read, write, port, platform }) {
  return isolated({ kind: 'verify', read, write, port }, { timeoutMs: 5000, platform })
}
