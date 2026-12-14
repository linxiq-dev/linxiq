import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createAsThePerson } from '../products/linxiq-computer/as-the-person.js'

const nobody = () => Object.assign(new Error('这台电脑上还没有人登录 Windows：登录后再接入 Agent'), { code: 'NO_PERSON' })

test('服务版没人登录 Windows 时：返回失败的 Promise，不同步抛错', async () => {
  const ran = []
  const asThePerson = createAsThePerson({ service: true, desktopSession: () => null, asPerson: (...args) => ran.push(args), nobody })
  let result
  assert.doesNotThrow(() => { result = asThePerson('agents', { op: 'refresh' }, () => {}) })
  await assert.rejects(result, { code: 'NO_PERSON' })
  assert.deepEqual(ran, [])
})

test('有人登录、或者不是服务版：照常交给那个人的会话去做', async () => {
  const local = () => {}
  const signedIn = createAsThePerson({ service: true, desktopSession: () => ({ user: 'DELL' }), asPerson: async (name, args) => ({ name, args }), nobody })
  assert.deepEqual(await signedIn('jev', { op: 'check' }, local), { name: 'jev', args: { op: 'check' } })
  const desktop = createAsThePerson({ service: false, desktopSession: () => null, asPerson: (name) => ({ updated: [name] }), nobody })
  assert.deepEqual(await desktop('agents', {}, local), { updated: ['agents'] })
})

test('启动 6 秒后的刷新只处理失败的 Promise：没人登录时运行时不再崩（以前每分钟崩一次、一直离线）', () => {
  const module = fileURLToPath(new URL('../products/linxiq-computer/as-the-person.js', import.meta.url))
  // The runtime's refresh, as main.mjs runs it: a timer that handles only a rejection.
  const script = `
    const { createAsThePerson } = await import(${JSON.stringify('file://' + module.replaceAll('\\', '/'))})
    const asThePerson = createAsThePerson({ service: true, desktopSession: () => null, asPerson: () => ({}), nobody: () => new Error('NO_PERSON') })
    setTimeout(() => {
      asThePerson('agents', { op: 'refresh' }).then(() => {}, () => {})
      asThePerson('jev', { op: 'check' }).catch(() => {})
      setTimeout(() => console.log('still running'), 50)
    }, 10)`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /still running/)
})
