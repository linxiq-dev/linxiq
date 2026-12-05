import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { personEnvironment } from '../products/linxiq-computer/person-env.js'
import { createSessionLink, runSessionHost } from '../products/linxiq-computer/session-link.js'

const service = {
  PATH: '/usr/bin:/bin', USERPROFILE: 'C:\\Users\\me', ProgramFiles: 'C:\\Program Files',
  LINXIQ_HOME: 'C:\\ProgramData\\linxiq', LINXIQ_MODE: 'service', LINXIQ_SESSION_ID: '1', LINXIQ_PERSON_DSH_HOME: '',
  DSH_HOME: 'C:\\ProgramData\\linxiq', DSH_CUA_UIA: 'C:\\Program Files\\linxiq UIA\\linxiq-uia.exe',
  HTTPS_PROXY: 'http://127.0.0.1:7897',
}

test('a command gets the person\'s environment: no service home or mode, no session link, their own DSH_HOME', () => {
  const clean = personEnvironment(service)
  assert.deepEqual(clean, { PATH: '/usr/bin:/bin', USERPROFILE: 'C:\\Users\\me', ProgramFiles: 'C:\\Program Files', HTTPS_PROXY: 'http://127.0.0.1:7897' })
  assert.equal(personEnvironment({ ...service, LINXIQ_PERSON_DSH_HOME: 'D:\\dsh' }).DSH_HOME, 'D:\\dsh')
  assert.equal(personEnvironment({ ...service, DSH_CUA_UIA: 'D:\\mine\\uia.exe' }).DSH_CUA_UIA, 'D:\\mine\\uia.exe', 'a UIA worker of the person\'s own stays')
  // Not a service install: LINXIQ_HOME is the person's own linxiq home, which `linxiq` in the command should use.
  const mac = personEnvironment({ HOME: '/Users/me', LINXIQ_HOME: '/Users/me/.local/share/linxiq', DSH_HOME: '/Users/me/.local/share/linxiq', LINXIQ_PERSON_DSH_HOME: '/Users/me/.dsh' })
  assert.deepEqual(mac, { HOME: '/Users/me', LINXIQ_HOME: '/Users/me/.local/share/linxiq', DSH_HOME: '/Users/me/.dsh' })
  assert.deepEqual(personEnvironment({ HOME: '/h', LINXIQ_MODE: 'lab', LINXIQ_HOME: '/lab' }), { HOME: '/h', LINXIQ_MODE: 'lab', LINXIQ_HOME: '/lab' })
})

test('the session host starts a command for the runtime with the person\'s environment, other programs with its own', { skip: process.platform === 'win32' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lx-env-'))
  const saved = { ...process.env }
  t.after(() => {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]
    Object.assign(process.env, saved)
    rmSync(dir, { recursive: true, force: true })
  })
  const link = await createSessionLink({ linkFile: join(dir, 'link.json') })
  t.after(() => link.close())
  const { port, token } = JSON.parse(readFileSync(join(dir, 'link.json'), 'utf8'))
  // The host's environment as the service gives it, after main.mjs switched DSH_HOME.
  Object.assign(process.env, { LINXIQ_HOME: '/programdata/linxiq', LINXIQ_MODE: 'service', LINXIQ_SESSION_ID: '1', LINXIQ_PERSON_DSH_HOME: '/home/me/.dsh', DSH_HOME: '/programdata/linxiq', LINXIQ_TEST_KEEP: 'kept' })
  const ready = new Promise(resolve => { const off = link.onChange(host => { if (host) { off(); resolve() } }) })
  void runSessionHost({ port, token, controlPipe: join(dir, 'c.sock') }).catch(() => {})
  await ready
  const run = options => new Promise((resolve, reject) => {
    const child = link.spawn('/bin/sh', ['-c', 'env'], options)
    let text = ''
    child.stdout.on('data', bytes => { text += bytes })
    child.once('error', reject)
    child.once('close', () => resolve(Object.fromEntries(text.trim().split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))))
  })
  const command = await run({ person: true, env: personEnvironment() })
  assert.equal(command.LINXIQ_HOME, undefined)
  assert.equal(command.LINXIQ_MODE, undefined)
  assert.equal(command.LINXIQ_SESSION_ID, undefined)
  assert.equal(command.LINXIQ_PERSON_DSH_HOME, undefined)
  assert.equal(command.DSH_HOME, '/home/me/.dsh')
  assert.equal(command.LINXIQ_TEST_KEEP, 'kept')
  const own = await run({})
  assert.equal(own.LINXIQ_HOME, '/programdata/linxiq', 'the runtime\'s own programs (drivers) keep its home')
  assert.equal(own.DSH_HOME, '/programdata/linxiq')
})
