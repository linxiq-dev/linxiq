import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import test from 'node:test'
import { registerHooks } from 'node:module'

// The product packager resolves this workspace alias from the pinned SDK.
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier === '@local/linxiq-runtime') return { url: new URL('../core/runtime/dist/index.js', import.meta.url).href, shortCircuit: true }
  return next(specifier, context)
} })
const { LinkController } = await import('../core/sdk/remote-controller/index.js')
hooks.deregister()

test('real controller saves credentials but not the one-time enrollment secret', async t => {
  const home = await mkdtemp(join(tmpdir(), 'enroll-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const token = randomBytes(32).toString('base64url')
  const server = createServer(async (request, response) => {
    if (request.url !== '/api/v1/auth/enroll') return response.writeHead(404).end()
    let body = ''
    for await (const chunk of request) body += chunk
    const input = JSON.parse(body)
    assert.equal(input.device.role, 'client')
    assert.equal(input.token, token)
    const secret = () => randomBytes(32).toString('base64url')
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ tokens: { accessToken: secret(), refreshToken: secret(),
      accessTokenExpiresAt: Date.now() + 600000, refreshTokenExpiresAt: Date.now() + 1200000 },
      enrollment: { vaultPolicy: 'none' }, account: 'account@example.invalid' }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const link = new LinkController({ home, server: 'http://127.0.0.1:' + server.address().port, name: 'worker', connectionSource: 'linxiq-agent',
    logger: { info() {}, warn() {}, error() {}, debug() {} } })
  await link.start()
  t.after(() => link.close())
  await assert.rejects(link.enrollWithToken('short'), { code: 'ENROLL_TOKEN_INVALID' })
  const enrolled = await link.enrollWithToken(token)
  assert.equal(enrolled.enrollment.vaultPolicy, 'none')
  assert.equal(link.api.currentAuthorization()?.account, 'account@example.invalid')
  for (const file of await readdir(home, { recursive: true, withFileTypes: true })) {
    if (file.isFile()) assert.equal((await readFile(join(file.parentPath, file.name), 'utf8')).includes(token), false)
  }
})
