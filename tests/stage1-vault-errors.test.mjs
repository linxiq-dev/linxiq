import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountVault, VAULT_ERRORS } from '../products/linxiq-computer/vault.js'
import { V1_ERROR_CODES } from '../core/sdk/remote-protocol/src/v1-contracts.ts'

async function withVault(configure, run) {
  const root = mkdtempSync(join(tmpdir(), 'lx-stage1-'))
  try {
    const state = {
      account: 'owner@example.test',
      server: 'https://dev.linxiq.test',
      session: 'session-alpha',
      enabled: true,
      vaultPolicy: 'auto',
      serverStatus: { vaultEpoch: 0, userId: 'user-1', deviceId: 'device-1' },
      localDoc: undefined,
      apiCalls: [],
    }

    // In-memory keeper and storage overrides: never touch OS keychains (DPAPI / Secure Enclave) or user files.
    const keeper = {
      kind: 'memory',
      async prepare() {},
      async seal(bytes) { return { via: 'memory', data: Buffer.from(bytes).toString('base64url') } },
      async unseal(kept) { return Buffer.from(kept.data, 'base64url') },
      async keep(bytes) { return { via: 'memory', data: Buffer.from(bytes).toString('base64url') } },
      async take(kept) { return Buffer.from(kept.data, 'base64url') },
    }

    const api = async (method, path, body) => {
      state.apiCalls.push({ method, path, body })
      if (method === 'GET' && path === '/api/v1/vault/status') return { ...state.serverStatus }
      return {}
    }

    const vault = new AccountVault({
      file: join(root, 'vault.json'),
      account: () => state.account,
      userId: () => 'user-1',
      deviceId: () => 'device-1',
      server: () => state.server,
      session: () => state.session,
      name: () => 'workstation-win',
      api,
      keeper,
      vaultEnabled: () => state.enabled,
      vaultPolicy: () => state.vaultPolicy,
    })
    vault.readLocal = () => state.localDoc
    vault.writeLocal = value => {
      state.localDoc = { ...value, version: 3, userId: 'user-1', deviceId: 'device-1' }
    }

    if (configure) await configure({ vault, state })
    await run({ vault, state })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('终态 §8.7 错误码常量存在、拼写正确且与协议契约 V1_ERROR_CODES 对齐', () => {
  assert.ok(VAULT_ERRORS && typeof VAULT_ERRORS === 'object')
  assert.equal(Object.isFrozen(VAULT_ERRORS), true)
  assert.equal(VAULT_ERRORS.DISABLED_ON_DEVICE, 'VAULT_DISABLED_ON_DEVICE')
  assert.equal(VAULT_ERRORS.AWAITING_HANDOFF, 'VAULT_AWAITING_HANDOFF')
  assert.equal(VAULT_ERRORS.ACCOUNT_SWITCHED, 'VAULT_ACCOUNT_SWITCHED')
  assert.equal(VAULT_ERRORS.EPOCH_MISMATCH, 'VAULT_EPOCH_MISMATCH')
  assert.equal(VAULT_ERRORS.LOCKED, 'VAULT_LOCKED')

  const coreCodes = [
    VAULT_ERRORS.DISABLED_ON_DEVICE,
    VAULT_ERRORS.AWAITING_HANDOFF,
    VAULT_ERRORS.ACCOUNT_SWITCHED,
  ]
  assert.equal(new Set(coreCodes).size, 3, '三个核心错误码互不相同，绝不互相混淆')
  for (const code of coreCodes) {
    assert.notEqual(code, 'VAULT_NOT_ALLOWED', '不得退化为通用 VAULT_NOT_ALLOWED')
    assert.ok(V1_ERROR_CODES.includes(code), `${code} 必须在共享协议 V1_ERROR_CODES 中`)
  }
  assert.equal(new Set(Object.values(VAULT_ERRORS)).size, Object.keys(VAULT_ERRORS).length)
})

test('健康基线：本机启用且账号范围一致时允许后台轮询', async () => {
  await withVault(null, async ({ vault }) => {
    assert.equal(vault.isDeviceEnabled(), true)
    assert.equal(vault.sameAccountScope(), true)
    assert.equal(vault.shouldPoll(), true)
    assert.equal(vault.pollingStopped, false)
  })
})

test('VAULT_DISABLED_ON_DEVICE：本设备关闭保险箱（403），立即停止轮询，区别于交接等待和账号切换', async () => {
  await withVault(
    ({ state }) => { state.enabled = false },
    async ({ vault, state }) => {
      assert.equal(vault.isDeviceEnabled(), false)
      assert.equal(vault.sameAccountScope(), true, '本机停用保险箱时账号范围仍然一致')
      assert.equal(vault.isOpen(), false)
      assert.equal(vault.shouldPoll(), false)
      assert.equal(vault.pollingStopped, true)

      assert.throws(() => vault.checkScope(), error => error.code === 'VAULT_DISABLED_ON_DEVICE'
        && error.status === 403
        && error.code !== VAULT_ERRORS.AWAITING_HANDOFF
        && error.code !== VAULT_ERRORS.ACCOUNT_SWITCHED)
      assert.equal(vault.state, 'disabled')

      const callsBefore = state.apiCalls.length
      await assert.rejects(vault.syncStatus(), { code: 'VAULT_DISABLED_ON_DEVICE', status: 403 })
      await assert.rejects(vault.vaultKey(), { code: 'VAULT_DISABLED_ON_DEVICE', status: 403 })
      await assert.rejects(vault.api('GET', '/api/v1/vault/status'), { code: 'VAULT_DISABLED_ON_DEVICE', status: 403 })
      assert.equal(state.apiCalls.length, callsBefore, '本机已停用保险箱时不得发出任何控制面请求')
      assert.equal(vault.shouldPoll(), false)
    },
  )

  // vaultPolicy 'none' 与 vaultEnabled 关闭殊途同归到 DISABLED_ON_DEVICE，而非其他错误码
  await withVault(
    ({ state }) => { state.vaultPolicy = 'none'; state.enabled = true },
    async ({ vault }) => {
      vault._vaultEnabledFn = () => vault.vaultPolicy() !== 'none'
      assert.equal(vault.isDeviceEnabled(), false)
      assert.equal(vault.shouldPoll(), false)
      await assert.rejects(vault.syncStatus(), { code: 'VAULT_DISABLED_ON_DEVICE', status: 403 })
    },
  )
})

test('VAULT_AWAITING_HANDOFF：账号已有 vault_epoch 但本机无密钥（409），停轮询等待交接且绝不覆盖重建', async () => {
  await withVault(
    ({ state }) => {
      state.serverStatus = { vaultEpoch: 2, userId: 'user-1', deviceId: 'device-1' }
      state.localDoc = undefined
    },
    async ({ vault, state }) => {
      const status = await vault.syncStatus()
      assert.equal(status.state, 'awaiting_handoff')
      assert.equal(status.open, false)
      assert.equal(status.vaultEpoch, 2)
      assert.equal(status.code, 'VAULT_AWAITING_HANDOFF')

      assert.equal(vault.state, 'awaiting_handoff')
      assert.equal(vault.isDeviceEnabled(), true, '交接等待时设备本身未关闭保险箱（区别于 VAULT_DISABLED_ON_DEVICE）')
      assert.equal(vault.sameAccountScope(), true, '交接等待时账号范围未变（区别于 VAULT_ACCOUNT_SWITCHED）')
      assert.equal(vault.isOpen(), false)
      assert.equal(vault.shouldPoll(), false, '进入交接等待后停止无意义的后台轮询，等 vault_handoff_notify 推送')
      assert.equal(vault.pollingStopped, true)

      await assert.rejects(vault.vaultKey(), error => error.code === 'VAULT_AWAITING_HANDOFF'
        && error.status === 409
        && error.code !== VAULT_ERRORS.DISABLED_ON_DEVICE
        && error.code !== VAULT_ERRORS.ACCOUNT_SWITCHED
        && error.code !== VAULT_ERRORS.LOCKED)

      await assert.rejects(vault.initVault(), { code: 'VAULT_AWAITING_HANDOFF', status: 409 })
      const initPosts = state.apiCalls.filter(call => call.method === 'POST' && call.path === '/api/v1/vault/init')
      assert.equal(initPosts.length, 0, '绝不在已有纪元的账号上发起 /vault/init 覆盖重建')
    },
  )

  // 对照组：epoch 0（账号尚未建保险箱）抛 VAULT_LOCKED 且保持 shouldPoll=true（可以轮询等待初始化），与交接等待严格区分
  await withVault(
    ({ state }) => { state.serverStatus = { vaultEpoch: 0, userId: 'user-1', deviceId: 'device-1' }; state.localDoc = undefined },
    async ({ vault }) => {
      await vault.syncStatus()
      assert.equal(vault.state, 'uninitialized')
      assert.equal(vault.shouldPoll(), true)
      await assert.rejects(vault.vaultKey(), { code: 'VAULT_LOCKED', status: 409 })
    },
  )
})

test('VAULT_ACCOUNT_SWITCHED：账号/服务器/会话切换（409）清内存密钥并停轮询，与设备停用严格区分', async () => {
  for (const switchKind of ['account', 'server', 'session']) {
    let switchScope = () => {}
    await withVault(
      ({ state, vault }) => {
        state.serverStatus = { vaultEpoch: 2, userId: 'user-1', deviceId: 'device-1' }
        const masterKey = Buffer.alloc(32, 7)
        vault.key = masterKey
        vault.cachedKeyData = 'kept-master-key'
        vault.identity = { userId: 'user-1', deviceId: 'device-1', vaultEpoch: 2, confirmOnOldDevice: false }
        state.localDoc = { version: 3, epoch: 2, userId: 'user-1', deviceId: 'device-1', key: { via: 'memory', data: masterKey.toString('base64url') } }

        // 先把已打开状态确认下来，再制造切换条件
        switchScope = () => {
          if (switchKind === 'account') state.account = 'other-owner@example.test'
          if (switchKind === 'server') state.server = 'https://other-dev.linxiq.test'
          if (switchKind === 'session') state.session = 'session-beta'
        }
      },
      async ({ vault, state }) => {
        assert.equal(vault.isOpen(), true)
        assert.equal(vault.shouldPoll(), true)

        switchScope()
        const keyRef = vault.key
        assert.equal(vault.sameAccountScope(), false)
        assert.equal(vault.isOpen(), false)
        assert.equal(vault.isDeviceEnabled(), true, '账号切换时设备开关状态本身没变（区别于 VAULT_DISABLED_ON_DEVICE）')
        assert.equal(vault.shouldPoll(), false, '账号切换后必须停止旧账号下的后台轮询')
        assert.equal(vault.pollingStopped, true)

        assert.throws(() => vault.checkScope(), error => error.code === 'VAULT_ACCOUNT_SWITCHED'
          && error.status === 409
          && error.code !== VAULT_ERRORS.DISABLED_ON_DEVICE
          && error.code !== VAULT_ERRORS.AWAITING_HANDOFF)
        assert.equal(vault.state, 'account_switched')

        // clearMemoryCache 会先把旧主密钥 Buffer 清零再释放引用
        assert.ok(keyRef.every(byte => byte === 0), '旧账号主密钥内存必须被清零')
        assert.equal(vault.key, undefined)
        assert.equal(vault.cachedKeyData, undefined)

        await assert.rejects(vault.syncStatus(), { code: 'VAULT_ACCOUNT_SWITCHED', status: 409 })
        await assert.rejects(vault.vaultKey(), { code: 'VAULT_ACCOUNT_SWITCHED', status: 409 })
        assert.equal(state.apiCalls.filter(c => c.path === '/api/v1/vault/status').length, 0, '账号切换后不得用旧会话发保险箱请求')
      },
    )
  }

  // 账号切换 + 设备停用同时发生时，优先报告 ACCOUNT_SWITCHED（不能把账号串号误报成本机停用）
  await withVault(
    ({ state }) => { state.account = 'other-owner@example.test'; state.enabled = false },
    async ({ vault }) => {
      assert.throws(() => vault.checkScope(), { code: 'VAULT_ACCOUNT_SWITCHED', status: 409 })
      assert.equal(vault.state, 'account_switched')
      assert.equal(vault.shouldPoll(), false)
    },
  )
})

test('三种错误的完整状态/HTTP 状态码/shouldPoll 映射互不重叠', async () => {
  const scenarios = [
    {
      name: 'disabled', expectedCode: 'VAULT_DISABLED_ON_DEVICE', expectedHttp: 403, expectedState: 'disabled',
      setup: ({ state }) => { state.enabled = false },
    },
    {
      name: 'awaiting_handoff', expectedCode: 'VAULT_AWAITING_HANDOFF', expectedHttp: 409, expectedState: 'awaiting_handoff',
      setup: ({ state }) => { state.serverStatus = { vaultEpoch: 5, userId: 'user-1', deviceId: 'device-1' }; state.localDoc = undefined },
    },
    {
      name: 'account_switched', expectedCode: 'VAULT_ACCOUNT_SWITCHED', expectedHttp: 409, expectedState: 'account_switched',
      setup: ({ state }) => { state.account = 'switched@example.test' },
    },
  ]

  for (const scenario of scenarios) {
    await withVault(scenario.setup, async ({ vault }) => {
      let thrown
      try {
        await vault.vaultKey()
      } catch (error) { thrown = error }
      assert.ok(thrown, `${scenario.name} 必须抛出错误`)
      assert.equal(thrown.code, scenario.expectedCode)
      assert.equal(thrown.status, scenario.expectedHttp)
      assert.equal(vault.state, scenario.expectedState)
      assert.equal(vault.shouldPoll(), false, `${scenario.name} 状态均必须停止后台轮询`)
    })
  }
})
