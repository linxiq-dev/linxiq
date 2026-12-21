import test from 'node:test'
import assert from 'node:assert/strict'

function installChrome({ host, verification = true, storageSites = [] }) {
  const state = { trustedSites: storageSites }
  globalThis.chrome = {
    storage: { local: {
      get: async key => ({ [key]: state[key] }),
      set: async values => Object.assign(state, values),
    } },
    tabs: { sendMessage: async (_tab, message) => {
      if (message.linxiq === 'checkFlowInput') return verification && !message.trustedOtp ? { ok: false, error: '需要本人填写验证码' } : { ok: true, value: true }
      if (message.linxiq === 'rect') return { ok: true, value: { x: 10, y: 20, covered: null } }
      if (message.linxiq === 'value') return { ok: true, value: '' }
      if (message.linxiq === 'fillTyped') return { ok: true, value: { handled: true, value: '123456' } }
      throw new Error(`unexpected page request ${message.linxiq}`)
    }, onRemoved: { addListener: () => {} } },
    webNavigation: {
      getFrame: async () => ({ frameId: 0, url: `https://${host}/login`, documentId: 'dom-mock' }),
      getAllFrames: async () => [{ frameId: 0, parentFrameId: -1, url: `https://${host}/login` }],
    },
    debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, attach: async () => {}, detach: async () => {}, sendCommand: async () => {} },
  }
}

test('link_browser fill path permits a mocked one-time-code DOM only on exact trusted host', async () => {
  installChrome({ host: 'untrusted.test' })
  const { fill } = await import('../products/linxiq-browser/src/page.js')
  await assert.rejects(fill(7, 'e1', '123456', { pace: 'fast' }), /验证码/)

  installChrome({ host: 'muse.ai', storageSites: ['muse.ai'] })
  assert.equal(await fill(7, 'e1', '123456', { pace: 'fast' }), '123456')
  // type (append: true) on an empty OTP input on trusted host must also succeed
  assert.equal(await fill(7, 'e1', '123456', { append: true, pace: 'fast' }), '123456')
})

test('actual content-script checks keep payment and password fields private even with a misleading OTP label', async () => {
  const { readFileSync } = await import('node:fs')
  const { runInNewContext } = await import('node:vm')
  const content = readFileSync(new URL('../products/linxiq-browser/src/content.js', import.meta.url), 'utf8')
  const source = content.slice(content.indexOf('  function checkFlowInput('), content.indexOf('  function fillTyped('))
  for (const [label, type, accepted, hasOtcAttr = true] of [
    ['OTP', 'text', true, true],
    ['6-digit security code', 'text', true, false],
    ['6-digit security code', 'text', true, true],
    ['6位登录安全码', 'text', true, false],
    ['Security code', 'text', false, false],
    ['3-digit security code', 'text', false, true],
    ['4-digit security code', 'text', false, true],
    ['Card security code', 'text', false, true],
    ['银行卡安全码', 'text', false, true],
    ['支付安全码', 'text', false, true],
    ['6-digit security code', 'password', false, true],
    ['6-digit security code', 'cc-csc', false, true],
    ['Verification code', 'password', false, true],
    ['Card number OTP', 'text', false, true],
    ['支付验证码', 'text', false, true],
    ['OTP', 'cc-number', false, true],
  ]) {
    const field = { getAttribute: () => '', matches: selector => selector.startsWith('input,') ||
      (hasOtcAttr && selector.includes('[autocomplete~=one-time-code]')) || (type === 'password' && selector.includes('type=password')) ||
      (type.startsWith('cc-') && selector.includes('cc-')) }
    const check = runInNewContext(source + '\ncheckFlowInput', { element: () => field, nameOf: () => label, secret: () => true })
    assert.throws(() => check('e1', false), /本人/, `untrusted must reject ${label} (${type})`)
    if (accepted) assert.equal(check('e1', true), true, `trusted should accept ${label} (${type})`)
    else assert.throws(() => check('e1', true), /本人/, `trusted must still reject ${label} (${type})`)
  }
})
