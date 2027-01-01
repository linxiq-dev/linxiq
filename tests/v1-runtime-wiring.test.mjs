import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request as httpRequest } from 'node:http'
import { createR2CloudAdapter, startV1DriveSync } from '../products/linxiq-computer/storage/r2-cloud.js'
import { AccountVault, localKeeper } from '../products/linxiq-computer/vault.js'
import { newMasterKey, newX25519DeviceKey, openMasterKeyFromHandoff, sealMasterKeyForHandoff } from '../products/linxiq-computer/vault-crypto.js'
import { fetchAndVerifyLease, installFromMarket, pluginSigningPayload, verifyMarketSignature } from '../products/linxiq-computer/plugins/market.js'
import { createLocalMcpGateway } from '../products/linxiq-computer/mcp-gateway.js'
import { bindPluginHostToMcpGateway } from '../products/linxiq-computer/plugins/mcp-provider.js'
import { packPlugin, signPlugin } from '../products/linxiq-computer/plugins/runner.js'
import { webviewBinary } from '../products/linxiq-computer/webview-bridge.js'

test('the sole local MCP gateway registers link_secrets through the shared permission handler', () => {
  const source = readFileSync(join(import.meta.dirname, '../products/linxiq-computer/main.mjs'), 'utf8')
  assert.match(source, /'link\.secrets': secretsOperation,/)
  assert.match(source, /name: 'link_secrets',[\s\S]*?secretsOperation\(\{ \.\.\.args, action: op \}, \{ deviceId: `local-mcp:\$\{sessionId\}`[^}]*\}, \{ localAgent: agentLabel \}\)/)
  assert.match(source, /本机 MCP 的保险箱操作只能指定这台电脑/)
  assert.match(source, /persist: !local/)
  assert.match(source, /let pluginMcpBridge = null/)
  assert.match(source, /pluginMcpBridge = bindPluginHostToMcpGateway\(/)
  assert.match(source, /if \(existsSync\(cleanQuitFlag\(home\)\) \|\| existsSync\(trayQuitFlag\(home\)\)\) await agentRuntime\?\.shutdown\(\)/)
  assert.match(source, /else agentRuntime\?\.close\(\)/)
  assert.match(source, /openPrivacySettings: async pane =>/)
  assert.match(source, /Privacy_ScreenCapture/)
  assert.match(source, /const SERVICE_USER = process\.platform === 'win32' && process\.env\.LINXIQ_MODE === 'service-user'/)
  assert.match(source, /const install = \(SERVICE \|\| SERVICE_USER \|\| \(process\.platform === 'win32' && resolvedPaths\.mode === 'service'\)\)/)
})

function localRpc(port, body) {
  return new Promise((resolve, reject) => {
    const raw = JSON.stringify(body)
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      path: '/mcp',
      method: 'POST',
      headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) },
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
    })
    req.on('error', reject)
    req.end(raw)
  })
}

test('R2 cloud adapter + DriveSyncEngine: direct PUT, download checksum, and 409 conflict-stop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lxq-r2-adapter-'))
  const store = new Map()
  let revSeq = 0

  const fakeFetch = async (input, init = {}) => {
    const url = new URL(String(input))
    const method = (init.method || 'GET').toUpperCase()
    if (url.pathname === '/api/v1/storage/objects' && method === 'GET') {
      return new Response(JSON.stringify({ items: [...store.values()].map(({ bytes, ...meta }) => meta), nextCursor: null }), { status: 200 })
    }
    if (url.pathname === '/api/v1/storage/direct' && method === 'PUT') {
      const body = JSON.parse(init.body)
      const prev = store.get(body.path)
      const curRev = prev?.rev ?? 0
      if (body.baseRev !== curRev) {
        return new Response(JSON.stringify({
          error: {
            code: 'CONFLICT',
            message: 'revision conflict',
            details: { currentRev: curRev, sha256: prev.sha256, updatedAt: prev.updatedAt, updatedByDevice: prev.updatedByDevice },
          },
        }), { status: 409 })
      }
      const bytes = Buffer.from(body.contentBase64, 'base64')
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      const entry = { path: body.path, rev: curRev + 1, sizeBytes: bytes.length, sha256, deletedAt: null, updatedAt: Date.now(), updatedByDevice: 'dev-a', bytes }
      store.set(body.path, entry)
      const { bytes: _b, ...dto } = entry
      return new Response(JSON.stringify({ object: dto }), { status: 200 })
    }
    if (url.pathname === '/api/v1/storage/download' && method === 'GET') {
      const p = url.searchParams.get('path')
      const entry = store.get(p)
      if (!entry) return new Response(JSON.stringify({ error: { code: 'NOT_FOUND' } }), { status: 404 })
      return new Response(JSON.stringify({ url: `https://r2.invalid/blob/${encodeURIComponent(p)}`, sha256: entry.sha256 }), { status: 200 })
    }
    if (url.hostname === 'r2.invalid') {
      const p = decodeURIComponent(url.pathname.replace('/blob/', ''))
      return new Response(store.get(p).bytes, { status: 200 })
    }
    return new Response(JSON.stringify({ error: { code: 'NOT_FOUND' } }), { status: 404 })
  }

  try {
    const driveDir = join(dir, 'drive')
    mkdirSync(driveDir, { recursive: true })
    writeFileSync(join(driveDir, 'AGENTS.md'), '# Rule v1\n', 'utf8')

    const { cloud, engine } = await startV1DriveSync({
      metaDir: join(dir, 'meta'),
      driveDir,
      server: 'https://dev.linxiq.com',
      token: 'tok-1',
      deviceId: 'dev-a',
      registerSidebarShortcut: false,
      fetchImpl: fakeFetch,
    })

    const first = await engine.sync()
    assert.equal(first.conflicts.length, 0)
    assert.equal(store.get('AGENTS.md').rev, 1)

    // Remote device advances AGENTS.md to rev 2 while local edits same file -> 409 conflict-stop
    await cloud.putDirect({ path: 'AGENTS.md', baseRev: 1, bytes: Buffer.from('# Rule cloud v2\n', 'utf8') })
    writeFileSync(join(driveDir, 'AGENTS.md'), '# Rule local diverged\n', 'utf8')

    const second = await engine.sync()
    assert.equal(second.conflicts.length, 1)
    assert.equal(second.conflicts[0].path, 'AGENTS.md')
    assert.equal(second.conflicts[0].cloudRev, 2)
    assert.equal(readFileSync(join(driveDir, 'AGENTS.md'), 'utf8'), '# Rule local diverged\n')

    // Resolve choosing cloud overwrites local cleanly and clears conflict
    await engine.resolveConflict('AGENTS.md', 'cloud')
    assert.equal(engine.listConflicts().length, 0)
    assert.equal(readFileSync(join(driveDir, 'AGENTS.md'), 'utf8'), '# Rule cloud v2\n')

    await engine.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('R2 presigned upload streams the file with an exact content length', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lxq-r2-stream-'))
  try {
    const bytes = Buffer.alloc(2 * 1024 * 1024 + 17)
    for (let i = 0; i < bytes.length; i += 4096) bytes[i] = i % 251
    const file = join(dir, 'large.bin')
    writeFileSync(file, bytes)
    let uploaded = null
    let uploadInit = null
    const cloud = createR2CloudAdapter({
      server: 'https://dev.linxiq.com', token: 'tok-1',
      fetchImpl: async (_input, init) => {
        uploadInit = init
        const chunks = []
        for await (const chunk of init.body) chunks.push(Buffer.from(chunk))
        uploaded = Buffer.concat(chunks)
        return new Response(null, { status: 200 })
      },
    })
    await cloud.uploadToPresignedUrl('https://r2.invalid/upload', file, {
      sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
      headers: { 'x-amz-checksum-sha256': 'test-checksum' },
    })
    assert.ok(uploadInit.body instanceof ReadableStream)
    assert.equal(Buffer.isBuffer(uploadInit.body), false)
    assert.equal(uploadInit.duplex, 'half')
    assert.equal(uploadInit.headers['content-length'], String(bytes.length))
    assert.equal(uploadInit.headers['x-amz-checksum-sha256'], 'test-checksum')
    assert.deepEqual(uploaded, bytes)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('packaged macOS WebView resolves Contents/MacOS beside Contents/Resources', { skip: process.platform !== 'darwin' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'lxq-webview-path-'))
  try {
    const resources = join(dir, 'linxiq.app', 'Contents', 'Resources')
    const macos = join(dir, 'linxiq.app', 'Contents', 'MacOS')
    mkdirSync(resources, { recursive: true })
    mkdirSync(macos, { recursive: true })
    const binary = join(macos, 'linxiq-webview-shell')
    writeFileSync(binary, '')
    assert.equal(webviewBinary(resources), binary)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Plugin Market client + bindPluginHostToMcpGateway: Ed25519 signature, 24h lease, instructions & bridge status', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lxq-market-'))
  const pubKeyPair = generateKeyPairSync('ed25519')
  const pubPem = pubKeyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const privPem = pubKeyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const leaseKeyPair = generateKeyPairSync('ed25519')
  const leasePubRawB64u = leaseKeyPair.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url')

  try {
    // Build a real signed .lxp package
    const pkgDir = join(dir, 'pkg-src')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'index.mjs'), 'console.log("ok")\n')
    writeFileSync(join(pkgDir, 'plugin.json'), JSON.stringify({
      manifestVersion: 2,
      id: 'wechat',
      version: '1.8.0',
      title: 'WeChat',
      runtime: 'node',
      entry: 'index.mjs',
      platforms: [`${process.platform}-${process.arch}`],
      instructions: 'Use link_wechat_status before sending.',
      tools: [{ name: 'wechat_status', description: 'Check status', effect: 'read', scope: 'read', inputSchema: { type: 'object', properties: {} } }],
      events: [],
    }))
    signPlugin(pkgDir, 'wechat-pub-1', privPem)
    const lxpOut = join(dir, 'wechat-1.8.0.lxp')
    packPlugin(pkgDir, lxpOut)
    const lxpBytes = readFileSync(lxpOut)
    const lxpSha = createHash('sha256').update(lxpBytes).digest('hex')
    const marketSig = sign(null, Buffer.from(pluginSigningPayload('wechat', '1.8.0', lxpSha), 'utf8'), pubKeyPair.privateKey).toString('base64')

    assert.equal(verifyMarketSignature({ pluginId: 'wechat', version: '1.8.0', packageSha256: lxpSha, signatureB64: marketSig, publicKeys: [pubPem] }), true)

    // Mint a valid 24h Ed25519 lease using Control Plane's exact Unix-seconds iat/exp format
    const nowSec = Math.floor(Date.now() / 1000)
    const leasePayload = { v: 1, leaseId: 'lease-1', userId: 'u-1', deviceId: 'dev-1', pluginId: 'wechat', tier: 'pro', iat: nowSec - 10, exp: nowSec + 86_400 }
    const payloadB64u = Buffer.from(JSON.stringify(leasePayload), 'utf8').toString('base64url')
    const sigB64u = sign(null, Buffer.from(payloadB64u, 'ascii'), leaseKeyPair.privateKey).toString('base64url')
    const ticket = `${payloadB64u}.${sigB64u}`

    const fakeFetch = async (input, init = {}) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/v1/site') return new Response(JSON.stringify({
        pluginLeasePublicKey: leasePubRawB64u,
        trustedPluginPublicKeys: [pubKeyPair.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url')],
      }), { status: 200 })
      if (url.pathname === '/api/v1/plugins') {
        return new Response(JSON.stringify({
          items: [{
            id: 'wechat',
            publisher: 'official',
            tier: 'pro',
            status: 'active',
            activeVersion: {
              id: 'ver-180',
              version: '1.8.0',
              channel: 'dev',
              packageSha256: lxpSha,
              signatureB64: marketSig,
              manifest: { id: 'wechat', version: '1.8.0', instructions: 'Use link_wechat_status before sending.' },
            },
          }],
        }), { status: 200 })
      }
      if (url.pathname === '/api/v1/plugins/wechat/versions/ver-180/download') {
        return new Response(JSON.stringify({ downloadUrl: 'https://r2.invalid/wechat.lxp', packageSha256: lxpSha, signatureB64: marketSig }), { status: 200 })
      }
      if (url.pathname === '/api/v1/plugins/wechat/lease') {
        return new Response(JSON.stringify({ ticket }), { status: 200 })
      }
      if (url.hostname === 'r2.invalid') return new Response(lxpBytes, { status: 200 })
      return new Response('{}', { status: 404 })
    }

    const adminCalls = []
    const res = await installFromMarket({
      host: { admin: async (action, params) => { adminCalls.push({ action, params }); return { ok: true } } },
      server: 'https://dev.linxiq.com',
      token: 'tok-1',
      directory: join(dir, 'market'),
      pluginId: 'wechat',
      channel: 'dev',
      publisherPublicKeyPem: pubPem,
      userId: 'u-1',
      deviceId: 'dev-1',
      fetchImpl: fakeFetch,
    })
    assert.equal(res.ok, true)
    assert.equal(res.version, '1.8.0')
    assert.equal(res.lease.tier, 'pro')
    assert.deepEqual(adminCalls.map(c => c.action), ['trust', 'install', 'enable'])

    // A clean client needs no hand-entered PEM: the site's raw trusted key must
    // verify the inner package and become the publisher trust record.
    const siteTrustCalls = []
    const siteInstall = await installFromMarket({
      host: { admin: async (action, params) => { siteTrustCalls.push({ action, params }); return { ok: true } } },
      server: 'https://dev.linxiq.com', token: 'tok-1', directory: join(dir, 'market-site'),
      pluginId: 'wechat', channel: 'dev', userId: 'u-1', deviceId: 'dev-1', fetchImpl: fakeFetch,
    })
    assert.equal(siteInstall.ok, true)
    assert.equal(siteTrustCalls[0].action, 'trust')
    assert.equal(siteTrustCalls[0].params.keyId, 'wechat-pub-1')

    // The dev site chooses its own default channel when the caller omits it.
    // Explicit prod points at a historical package in this fixture; the
    // install must consume the same default catalog as listing.
    const requested = []
    const defaultInstall = await installFromMarket({
      host: { admin: async () => ({ ok: true }) },
      server: 'https://dev.example.invalid', token: 'tok-1', directory: join(dir, 'market-default'),
      pluginId: 'wechat', userId: 'u-1', deviceId: 'dev-1',
      fetchImpl: async (input, init) => {
        const url = new URL(String(input))
        if (url.pathname === '/api/v1/plugins') {
          requested.push(url.searchParams.get('channel'))
          if (url.searchParams.get('channel') === 'prod') return Response.json({ items: [] })
        }
        return fakeFetch(input, init)
      },
    })
    assert.deepEqual(requested, [null])
    assert.equal(defaultInstall.channel, 'dev')
    assert.equal(defaultInstall.version, '1.8.0')

    assert.equal(siteTrustCalls[0].params.publicKey, pubPem)

    await assert.rejects(
      () => installFromMarket({
        host: { admin: async () => ({ ok: true }) }, server: 'https://dev.linxiq.com', token: 'tok-1',
        directory: join(dir, 'market-untrusted'), pluginId: 'wechat', channel: 'dev', userId: 'u-1', deviceId: 'dev-1',
        fetchImpl: async (input, init) => {
          if (new URL(String(input)).pathname === '/api/v1/site') {
            return new Response(JSON.stringify({ pluginLeasePublicKey: leasePubRawB64u, trustedPluginPublicKeys: [] }), { status: 200 })
          }
          return fakeFetch(input, init)
        },
      }),
      err => err.code === 'PLUGIN_UNTRUSTED_SIGNER',
    )

    // Verify pluginBridge-shaped host (owner({action:'status'}) -> plugins:[{state:'ready', instructions}]) + rpc()
    const driveDir = join(dir, 'drive')
    mkdirSync(driveDir, { recursive: true })
    writeFileSync(join(driveDir, 'AGENTS.md'), '# Global Agents Rule\n', 'utf8')
    const gw = await createLocalMcpGateway({ dataDir: join(dir, 'data'), driveDir })
    try {
      const bridgeHost = {
        async owner({ action }) {
          if (action === 'status') {
            return {
              running: true,
              plugins: [{
                id: 'wechat',
                enabled: true,
                state: 'ready',
                instructions: 'Use link_wechat_status before sending.',
                tools: [{ name: 'wechat_status', description: 'Check status', inputSchema: { type: 'object', properties: {} } }],
              }],
            }
          }
          return {}
        },
        async rpc(_peer, connector, msg) {
          return { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `${connector}:${msg.params.name}` }] } }
        },
      }
      const mcpBridge = bindPluginHostToMcpGateway({
        pluginHost: bridgeHost,
        gateway: gw,
        getLease: () => ({ ticket }),
        leasePublicKeys: () => leasePubRawB64u,
        userId: () => 'u-1',
        deviceId: () => 'dev-1',
      })
      await mcpBridge.sync()
      const initRes = await localRpc(gw.port, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'codex' } } })
      assert.match(initRes.json.result.instructions, /Global Agents Rule/)
      assert.match(initRes.json.result.instructions, /Use link_wechat_status before sending/)

      const callRes = await localRpc(gw.port, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'link_wechat_status', arguments: {} } })
      assert.equal(callRes.json.result.content[0].text, 'plugin:wechat:wechat_status')
    } finally {
      await gw.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Vault handoff accepts both standard base64 & base64url, and migrates email-keyed local key to canonical UUID', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lxq-vault-mig-'))
  try {
    // 1. Standard base64 & base64url roundtrip
    const kp = newX25519DeviceKey()
    const mk = newMasterKey()
    const aad = { userId: '01a2b877-5cdc-7a8e-ace0-9a8c0786bee7', epoch: 1, targetDeviceId: 'dev-mac', targetPubkey: kp.publicKey }
    const stdB64 = sealMasterKeyForHandoff(kp.publicKey, mk, { ...aad, keyType: 'x25519' })
    const b64url = stdB64.replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
    assert.deepEqual(openMasterKeyFromHandoff(kp.privateKey, stdB64, aad), mk)
    assert.deepEqual(openMasterKeyFromHandoff(kp.privateKey, b64url, aad), mk)

    // 2. Email -> canonical UUID vault key migration
    const endpoint = 'https://dev.linxiq.com'
    const email = 'daily@example.invalid'
    const uuid = '01a2b877-5cdc-7a8e-ace0-9a8c0786bee7'
    const deviceId = '01a2b888-deec-7a80-b82f-a900f6131b5d'
    const session = {}
    let serverReturnsUuid = false
    const fakeApi = async (method, path) => {
      if (method === 'GET' && path === '/api/v1/vault/status') {
        return serverReturnsUuid
          ? { vaultEpoch: 1, userId: uuid, deviceId, confirmOnOldDevice: false }
          : { vaultEpoch: 0 }
      }
      if (method === 'POST' && path === '/api/v1/vault/init') return { epoch: 1 }
      throw new Error(`unexpected ${method} ${path}`)
    }
    const v1 = new AccountVault({
      file: join(dir, 'vault.json'),
      server: () => endpoint,
      session: () => session,
      account: () => email,
      deviceId: () => deviceId,
      api: fakeApi,
      keeper: localKeeper({ home: dir }),
    })
    const initRes = await v1.initVault()
    assert.equal(initRes.open, true)
    const originalKey = await v1.vaultKey()

    // Now Control Plane starts returning canonical UUID userId
    serverReturnsUuid = true
    const v2 = new AccountVault({
      file: join(dir, 'vault.json'),
      server: () => endpoint,
      session: () => session,
      account: () => email,
      deviceId: () => deviceId,
      api: fakeApi,
      keeper: localKeeper({ home: dir }),
    })
    const st = await v2.syncStatus()
    assert.equal(st.open, true)
    assert.equal(st.vaultEpoch, 1)
    assert.deepEqual(await v2.vaultKey(), originalKey)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
