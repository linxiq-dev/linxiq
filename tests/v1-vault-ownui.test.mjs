import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  openItem,
  openMasterKeyFromHandoff,
  pubkeyFingerprint,
  sealItem,
  vaultHandoffChallengeMessage,
  verifyHandoffChallenge,
} from '../products/linxiq-computer/vault-crypto.js'
import { AccountVault, VAULT_ERRORS, localKeeper } from '../products/linxiq-computer/vault.js'
import { OWN_UI_CODE, isOwnApp } from '../products/linxiq-computer/own-ui.js'
import { LINXIQ_OWN_UI_CODE, isLinxiqOwnDomain, protectedPage } from '../products/linxiq-browser/src/protected.js'

function createMemKeeper() {
  const store = new Map()
  let seq = 0
  return {
    async seal(bytes) {
      const id = `s-${++seq}`
      store.set(id, Buffer.from(bytes))
      return { store: 'mem', data: id }
    },
    async unseal(kept) {
      return Buffer.from(store.get(kept.data))
    },
    async keep(bytes) { return this.seal(bytes) },
    async take(kept) { return this.unseal(kept) },
  }
}

test('M3.3 vault-crypto & vault.js contain zero Argon2id / password KDF / recovery code remnants', () => {
  const cryptoSrc = readFileSync(join(import.meta.dirname, '..', 'products', 'linxiq-computer', 'vault-crypto.js'), 'utf8')
  const vaultSrc = readFileSync(join(import.meta.dirname, '..', 'products', 'linxiq-computer', 'vault.js'), 'utf8')
  for (const forbidden of ['hash-wasm', 'argon2', 'deriveFromPassword', 'rescueCode', 'recoveryCode']) {
    assert.ok(!cryptoSrc.toLowerCase().includes(forbidden.toLowerCase()), `vault-crypto.js must not contain ${forbidden}`)
    assert.ok(!vaultSrc.toLowerCase().includes(forbidden.toLowerCase()), `vault.js must not contain ${forbidden}`)
  }
})

test('M3.3 Vault Route A zero-click handoff + §3.5 pubkey/epoch/challenge verification + polling stop', async () => {
  const dirA = mkdtempSync(join(tmpdir(), 'lxq-vault-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'lxq-vault-b-'))
  try {
    // In-memory mock Control Plane for /api/v1/vault/*
    let serverEpoch = 0
    let rebuildPending = false
    const devices = new Map()
    const handoffs = new Map()
    let handoffSeq = 0

    const makeApi = (userId, deviceId) => async (method, path, body) => {
      if (method === 'GET' && path === '/api/v1/vault/status') {
        const pendingHandoff = [...handoffs.values()].findLast(item => item.targetDeviceId === deviceId && item.epoch === serverEpoch && item.status !== 'cancelled') ?? null
        return { userId, deviceId, epoch: serverEpoch, confirmOnOldDevice: false, rebuildPending, pendingHandoff }
      }
      if (method === 'POST' && path === '/api/v1/vault/init') {
        if (serverEpoch >= 1 && !rebuildPending) throw Object.assign(new Error('already exists'), { code: VAULT_ERRORS.AWAITING_HANDOFF })
        if (serverEpoch === 0) serverEpoch = 1
        rebuildPending = false
        return { epoch: serverEpoch }
      }
      if (method === 'POST' && path === '/api/v1/vault/handoffs/request') {
        // Enforce server.ts .strict() schema: { targetPubkey, expectedEpoch? }
        assert.deepEqual(Object.keys(body).sort(), ['expectedEpoch', 'targetPubkey'])
        const id = `ho-${++handoffSeq}`
        const challengeNonce = `chal-${handoffSeq}-xyz`
        devices.set(deviceId, { id: deviceId, userId, status: 'active', name: deviceId, identityPubkey: body.targetPubkey })
        const rec = {
          id,
          userId,
          targetDeviceId: deviceId,
          targetPubkey: body.targetPubkey,
          epoch: body.expectedEpoch ?? serverEpoch,
          challengeNonce,
          challengeVerified: false,
          confirmRequired: false,
          status: 'pending',
          sealedMasterKeyB64: null,
        }
        handoffs.set(id, rec)
        const challengeMessage = vaultHandoffChallengeMessage({
          handoffId: rec.id,
          userId: rec.userId,
          epoch: rec.epoch,
          targetDeviceId: rec.targetDeviceId,
          targetPubkey: rec.targetPubkey,
          challengeNonce,
        })
        return { handoff: rec, challengeNonce, challengeMessage }
      }
      const verifyMatch = /^\/api\/v1\/vault\/handoffs\/([^/]+)\/verify-challenge$/.exec(path)
      if (method === 'POST' && verifyMatch) {
        // Enforce server.ts .strict() schema: { signature } verified directly against row.target_pubkey (single keypair!)
        assert.deepEqual(Object.keys(body), ['signature'])
        const rec = handoffs.get(decodeURIComponent(verifyMatch[1]))
        const expectedMsg = [
          'linxiq-vault-handoff-v1',
          rec.id,
          rec.userId,
          String(rec.epoch),
          rec.targetDeviceId,
          rec.targetPubkey,
          rec.challengeNonce,
        ].join(':')
        const ok = verifyHandoffChallenge(rec.targetPubkey, body.signature, expectedMsg)
        rec.challengeVerified = ok
        rec.challengeVerifiedAt = ok ? Date.now() : null
        return { handoff: rec }
      }
      if (method === 'GET' && path === '/api/v1/vault/handoffs/pending') {
        return { items: [...handoffs.values()].filter(h => !h.sealedMasterKeyB64) }
      }
      if (method === 'GET' && path === '/api/v1/devices') {
        return { items: [...devices.values()] }
      }
      const deliverMatch = /^\/api\/v1\/vault\/handoffs\/([^/]+)\/deliver$/.exec(path)
      if (method === 'POST' && deliverMatch) {
        // Enforce server.ts .strict() schema
        assert.deepEqual(
          Object.keys(body).sort(),
          ['expectedEpoch', 'expectedTargetDeviceId', 'expectedTargetPubkey', 'expectedUserId', 'sealedMasterKeyB64'],
        )
        const rec = handoffs.get(decodeURIComponent(deliverMatch[1]))
        rec.sealedMasterKeyB64 = body.sealedMasterKeyB64
        rec.status = 'delivered'
        return { handoff: rec }
      }
      const confirmMatch = /^\/api\/v1\/vault\/handoffs\/([^/]+)\/confirm$/.exec(path)
      if (method === 'POST' && confirmMatch) {
        assert.deepEqual(Object.keys(body).sort(), ['approve', 'targetDeviceId', 'targetPubkey'])
        const rec = handoffs.get(decodeURIComponent(confirmMatch[1]))
        rec.confirmedAt = Date.now()
        return { handoff: rec }
      }
      const getMatch = /^\/api\/v1\/vault\/handoffs\/([^/]+)$/.exec(path)
      if (method === 'GET' && getMatch) {
        return { handoff: handoffs.get(decodeURIComponent(getMatch[1])) }
      }
      throw new Error(`Unhandled mock API: ${method} ${path}`)
    }

    let accountA = 'alice@example.com'
    let enabledA = true
    const vaultA = new AccountVault({
      file: join(dirA, 'vault.json'),
      account: () => accountA,
      userId: () => 'user-1',
      deviceId: () => 'dev-a',
      server: () => 'https://linxiq.com',
      api: makeApi('user-1', 'dev-a'),
      keeper: createMemKeeper(),
      vaultEnabled: () => enabledA,
    })

    // 1. Device A initializes epoch 1 vault & encrypts a secret item
    const initA = await vaultA.initVault()
    assert.equal(initA.epoch, 1)
    assert.equal(vaultA.isOpen(), true)
    const keyA = await vaultA.vaultKey()
    const box = sealItem(keyA, { id: 'sec-1', epoch: 1, keyVersion: 1 }, { name: 'OPENAI_API_KEY', value: 'sk-test-12345' })

    // 2. Fresh Device B sees epoch=1 -> VAULT_AWAITING_HANDOFF, stops polling, NEVER overwrites
    let accountB = 'alice@example.com'
    let enabledB = true
    const vaultB = new AccountVault({
      file: join(dirB, 'vault.json'),
      account: () => accountB,
      userId: () => 'user-1',
      deviceId: () => 'dev-b',
      server: () => 'https://linxiq.com',
      api: makeApi('user-1', 'dev-b'),
      keeper: createMemKeeper(),
      vaultEnabled: () => enabledB,
    })
    const stB = await vaultB.syncStatus()
    assert.equal(stB.state, 'awaiting_handoff')
    assert.equal(stB.code, VAULT_ERRORS.AWAITING_HANDOFF)
    assert.equal(vaultB.shouldPoll(), false)
    await assert.rejects(() => vaultB.initVault(), { code: VAULT_ERRORS.AWAITING_HANDOFF })

    // 3. Device B requests handoff and signs canonical linxiq-vault-handoff-v1:... challenge with its SINGLE targetPubkey keypair!
    const reqB = await vaultB.requestHandoff()
    assert.equal(reqB.challengeVerified, true)
    assert.equal(vaultB.shouldPoll(), false)

    // 4. §3.5 tampering checks on Device A before delivery:
    const rec = handoffs.get(reqB.handoffId)
    // 4a. Unverified challenge -> rejected with VAULT_HANDOFF_CHALLENGE_FAILED
    rec.challengeVerified = false
    rec.challengeVerifiedAt = null
    const rejChal = await vaultA.fulfillPendingHandoffs()
    assert.equal(rejChal.delivered.length, 0)
    assert.equal(rejChal.rejected[0].code, VAULT_ERRORS.HANDOFF_CHALLENGE_FAILED)
    rec.challengeVerified = true
    rec.challengeVerifiedAt = Date.now()

    // 4b. Mismatched pubkey in verified device list -> rejected with VAULT_HANDOFF_PUBKEY_MISMATCH
    const origPub = devices.get('dev-b').identityPubkey
    devices.get('dev-b').identityPubkey = 'tampered-pubkey'
    const rejPub = await vaultA.fulfillPendingHandoffs()
    assert.equal(rejPub.delivered.length, 0)
    assert.equal(rejPub.rejected[0].code, VAULT_ERRORS.HANDOFF_PUBKEY_MISMATCH)
    devices.get('dev-b').identityPubkey = origPub

    // 4c. Optional old-device confirmation toggle -> rejected until confirmed, includes fingerprint
    rec.confirmRequired = true
    let seenFp = null
    const rejConf = await vaultA.fulfillPendingHandoffs({
      onConfirmRequired: async info => { seenFp = info.fingerprint; return false },
    })
    assert.equal(seenFp, pubkeyFingerprint(origPub))
    assert.equal(rejConf.rejected[0].code, VAULT_ERRORS.HANDOFF_CONFIRM_REQUIRED)
    rec.confirmRequired = false

    // 5. Legitimate zero-click delivery succeeds -> Device B unseals master key & decrypts Device A's item!
    const okDeliver = await vaultA.fulfillPendingHandoffs()
    assert.deepEqual(okDeliver.delivered, [reqB.handoffId])

    // Verify wrong AAD on raw envelope fails decryption
    const keysB = await vaultB.ensureDeviceKeys()
    const privB = await keysB.unsealPrivateKey()
    assert.throws(() => openMasterKeyFromHandoff(privB, rec.sealedMasterKeyB64, {
      userId: 'user-1',
      epoch: 1,
      targetDeviceId: 'evil-dev',
      targetPubkey: keysB.publicKey,
    }))

    // Device B can recover the delivered handoff ID from status after a restart, without another request.
    const resumedB = await vaultB.syncStatus()
    assert.equal(resumedB.pendingHandoff.status, 'delivered')
    assert.equal(resumedB.pendingHandoff.id, reqB.handoffId)
    const recvB = await vaultB.receiveHandoff()
    assert.equal(recvB.open, true)
    const keyB = await vaultB.vaultKey()
    assert.deepEqual(openItem(keyB, { id: 'sec-1', epoch: 1 }, box), { name: 'OPENAI_API_KEY', value: 'sk-test-12345' })

    // Explicit reset: the stale key is dropped, then exactly one new-epoch initialization is permitted.
    serverEpoch = 2
    rebuildPending = true
    await assert.rejects(() => vaultB.syncStatus(), { code: VAULT_ERRORS.EPOCH_MISMATCH })
    const resetStatus = await vaultB.syncStatus()
    assert.equal(resetStatus.rebuildPending, true)
    assert.equal(resetStatus.open, false)
    const rebuilt = await vaultB.initVault()
    assert.equal(rebuilt.epoch, 2)
    assert.equal(vaultB.isOpen(), true)
    await assert.rejects(() => vaultB.initVault(), { code: VAULT_ERRORS.AWAITING_HANDOFF })

    // 6. Device disabled -> VAULT_DISABLED_ON_DEVICE & stops polling
    enabledB = false
    await assert.rejects(() => vaultB.syncStatus(), { code: VAULT_ERRORS.DISABLED_ON_DEVICE })
    assert.equal(vaultB.shouldPoll(), false)

    // 7. Account switched -> VAULT_ACCOUNT_SWITCHED & stops polling
    enabledB = true
    accountB = 'bob@example.com'
    await assert.rejects(() => vaultB.syncStatus(), { code: VAULT_ERRORS.ACCOUNT_SWITCHED })
    assert.equal(vaultB.shouldPoll(), false)
  } finally {
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test('M3.3 LINXIQ_OWN_UI hard deny in own-ui.js, protected.js, and vault-fill.js', async () => {
  // Desktop own-ui recognizes linxiq-webview-shell.exe & linxiq-webview too
  assert.equal(OWN_UI_CODE, 'LINXIQ_OWN_UI')
  assert.equal(isOwnApp('linxiq-webview-shell.exe'), true)
  assert.equal(isOwnApp('linxiq-webview-shell'), true)
  assert.equal(isOwnApp('linxiq-webview'), true)
  assert.equal(isOwnApp('linxiq-view'), true)
  assert.equal(isOwnApp('linxiq-tray'), true)
  assert.equal(isOwnApp('notepad'), false)

  // Browser protected.js blocks all Linxiq domains & /app, /a paths
  assert.equal(LINXIQ_OWN_UI_CODE, 'LINXIQ_OWN_UI')
  for (const url of [
    'https://linxiq.com/app/vault',
    'https://dev.linxiq.com/a/abc123',
    'https://linxiq.cn/app/settings',
    'http://linxiq.local/app/devices',
  ]) {
    assert.equal(isLinxiqOwnDomain(url), true, `expected own domain for ${url}`)
    assert.equal(protectedPage(url), true, `expected protectedPage for ${url}`)
  }
  assert.equal(isLinxiqOwnDomain('https://example.com/app'), false)

  // Browser vault-fill.js hard-denies autofill into any Linxiq domain with LINXIQ_OWN_UI
  const noopEvent = { addListener() {} }
  const nsProxy = (overrides = {}) => new Proxy(overrides, {
    get: (t, p) => (p in t ? t[p] : (String(p).startsWith('on') ? noopEvent : async () => ({}))),
  })
  globalThis.chrome = new Proxy(
    {
      tabs: nsProxy({
        get: async id => ({ id, groupId: 7, url: 'https://linxiq.com/app/vault' }),
      }),
      tabGroups: nsProxy({
        query: async () => [{ id: 7, title: 'linxiq' }],
      }),
      webNavigation: nsProxy({
        getFrame: async () => ({ documentId: 'doc-1', url: 'https://linxiq.com/app/vault' }),
      }),
      storage: {
        session: { set: async () => {}, get: async () => ({}) },
        local: {
          get: async key => (key === 'sessions' ? { sessions: { s1: 1 } } : {}),
          set: async () => {},
          remove: async () => {},
        },
      },
    },
    { get: (t, p) => (p in t ? t[p] : nsProxy()) },
  )
  const { fillFromVault } = await import('../products/linxiq-browser/src/vault-fill.js')
  let resolvedVaultCalled = false
  await assert.rejects(
    () => fillFromVault(
      's1',
      { ref: 'e1', text: { secret: 'MY_KEY', field: 'password' } },
      {
        locate: async () => 'e1',
        resolveVault: async () => { resolvedVaultCalled = true; return { value: 'leaked' } },
        vaultResult: async () => {},
        checkUrl: () => {},
      },
    ),
    { code: 'LINXIQ_OWN_UI' },
  )
  assert.equal(resolvedVaultCalled, false, 'resolveVault must NEVER be called on Linxiq domain')
})
