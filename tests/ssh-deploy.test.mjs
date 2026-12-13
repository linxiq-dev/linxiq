import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn, spawnSync } from 'node:child_process'
import { createHmac, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { addKeyScript, checkTarget, configIncluding, configWith, deployKey, knownHostState } from '../products/linxiq-computer/ssh-deploy.js'

// ssh2 is the computer's dependency (products/linxiq-computer), not the repository root's.
const ssh2 = createRequire(new URL('../products/linxiq-computer/package.json', import.meta.url))('ssh2')
const hasKeygen = spawnSync('ssh-keygen', ['-?']).error === undefined
const hostKey = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' })

/**
 * A server for one user (alex, with `password`) whose home is `home`: commands run in a real sh there, and a key in
 * its authorized_keys signs in.
 */
async function server(t, { home, password, key = hostKey() }) {
  const sshd = new ssh2.Server({ hostKeys: [key] }, client => {
    client.on('authentication', ctx => {
      if (ctx.username !== 'alex') return ctx.reject()
      if (ctx.method === 'password') return ctx.password === password ? ctx.accept() : ctx.reject()
      if (ctx.method === 'publickey') {
        const file = join(home, '.ssh', 'authorized_keys')
        const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []
        const match = lines.map(line => ssh2.utils.parseKey(line)).find(parsed => !(parsed instanceof Error) && parsed.getPublicSSH().equals(ctx.key.data))
        if (!match) return ctx.reject()
        if (!ctx.signature) return ctx.accept()
        return match.verify(ctx.blob, ctx.signature, ctx.hashAlgo) ? ctx.accept() : ctx.reject()
      }
      ctx.reject(['password', 'publickey'])
    })
    client.on('ready', () => client.on('session', accept => accept().on('exec', (accept, _reject, info) => {
      const stream = accept()
      const child = spawn('sh', ['-c', info.command], { env: { ...process.env, HOME: home } })
      // Not ended by the pipes: the exit status goes first, as sshd sends it.
      child.stdout.pipe(stream, { end: false }); child.stderr.pipe(stream.stderr, { end: false })
      child.on('close', code => { stream.exit(code ?? 1); stream.end() })
    })))
    client.on('error', () => {})
  })
  await new Promise(resolve => sshd.listen(0, '127.0.0.1', resolve))
  t.after(() => sshd.close())
  return sshd.address().port
}

const homes = t => {
  const dir = mkdtempSync(join(tmpdir(), 'lx-ssh-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { client: join(dir, 'client'), server: join(dir, 'server') }
}

test('what a deployment takes: an address, a port, a user name, a name for ssh', () => {
  assert.deepEqual(checkTarget({ host: ' 203.0.113.10 ', user: 'root' }), { host: '203.0.113.10', port: 22, user: 'root' })
  assert.deepEqual(checkTarget({ host: '[2001:db8::1]', port: '2222', user: 'alex', name: 'hk-relay' }), { host: '2001:db8::1', port: 2222, user: 'alex', name: 'hk-relay' })
  for (const bad of [{ host: 'a b', user: 'x' }, { host: 'x;rm', user: 'x' }, { host: 'h', user: 'a b' }, { host: 'h', user: 'x', port: 70000 }, { host: 'h', user: 'x', name: '-o ProxyCommand' }])
    assert.throws(() => checkTarget(bad), { code: 'INVALID_ARGUMENT' }, JSON.stringify(bad))
  assert.throws(() => addKeyScript("ssh-ed25519 AAAA x'; rm -rf ~", 'AAAA'), /格式/)
})

test('known_hosts: a server already there (plain or hashed), another key of the same type is a change', () => {
  const salt = Buffer.from('saltsaltsaltsaltsalt')
  const hashed = `|1|${salt.toString('base64')}|${createHmac('sha1', salt).update('hashed.example').digest('base64')}`
  const text = `# x\nsrv.example ssh-ed25519 AAAAone\n[srv.example]:2222 ssh-rsa AAAArsa\n${hashed} ssh-ed25519 AAAAhashed\n`
  assert.equal(knownHostState(text, 'srv.example', 'ssh-ed25519', 'AAAAone'), 'present')
  assert.equal(knownHostState(text, 'srv.example', 'ssh-ed25519', 'AAAAother'), 'changed')
  assert.equal(knownHostState(text, 'srv.example', 'ecdsa-sha2-nistp256', 'AAAAx'), 'unknown')
  assert.equal(knownHostState(text, '[srv.example]:2222', 'ssh-rsa', 'AAAArsa'), 'present')
  assert.equal(knownHostState(text, 'other.example', 'ssh-ed25519', 'AAAAone'), 'unknown')
  assert.equal(knownHostState(text, 'hashed.example', 'ssh-ed25519', 'AAAAhashed'), 'present')
  assert.equal(knownHostState(text, 'hashed.example', 'ssh-ed25519', 'AAAAnew'), 'changed')
})

test('~/.ssh: linxiq_config holds the names (one block each, replaced by name), config includes it first, once', () => {
  const one = configWith('', { name: 'hk-relay', host: '203.0.113.10', port: 22, user: 'root', identity: '/h/.ssh/id_ed25519' })
  const two = configWith(one, { name: 'build-box', host: '192.0.2.20', port: 2222, user: 'ubuntu', identity: '/h/.ssh/id_ed25519' })
  const again = configWith(two, { name: 'hk-relay', host: '203.0.113.11', port: 22, user: 'root', identity: '/h/.ssh/id_ed25519' })
  assert.equal((again.match(/^Host hk-relay$/gm) ?? []).length, 1)
  assert.match(again, /Host build-box\n  HostName 192\.0\.2\.20\n  Port 2222\n  User ubuntu/)
  assert.match(again, /Host hk-relay\n  HostName 203\.0\.113\.11/)
  assert.match(configIncluding('Host old\n  User me\n'), /^# .*\nInclude linxiq_config\n\nHost old/)
  assert.equal(configIncluding('Include linxiq_config\nHost old\n'), null)
})

test('deploying with the password: the key goes into authorized_keys once, known_hosts and the name are written, the key then signs in', { skip: !hasKeygen && 'no ssh-keygen here' }, async t => {
  const home = homes(t)
  const port = await server(t, { home: home.server, password: 'right-pass' })
  const target = { host: '127.0.0.1', port, user: 'alex', name: 'test-box', device: 'MacBook', home: home.client }
  // An authorized_keys without a final line break keeps its last line whole.
  spawnSync('mkdir', ['-p', join(home.server, '.ssh')])
  writeFileSync(join(home.server, '.ssh', 'authorized_keys'), 'ssh-ed25519 AAAAotherkey someone@else')

  const first = await deployKey({ ...target, password: 'right-pass' })
  assert.equal(first.made, true, 'a computer with no key gets one')
  assert.equal(first.added, true)
  assert.equal(first.knownHosts, 'added')
  assert.equal(first.config, 'test-box')
  assert.equal(first.verified, true, 'the key signs in after')
  assert.match(first.publicKey, /^ssh-ed25519 \S+ linxiq:MacBook$/)
  assert.match(first.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/)
  const authorized = readFileSync(join(home.server, '.ssh', 'authorized_keys'), 'utf8').split('\n')
  assert.equal(authorized[0], 'ssh-ed25519 AAAAotherkey someone@else')
  assert.equal(authorized[1], first.publicKey)
  assert.match(readFileSync(join(home.client, '.ssh', 'known_hosts'), 'utf8'), new RegExp(`^\\[127\\.0\\.0\\.1\\]:${port} ssh-rsa `))
  assert.match(readFileSync(join(home.client, '.ssh', 'linxiq_config'), 'utf8'), new RegExp(`Host test-box\\n  HostName 127\\.0\\.0\\.1\\n  Port ${port}\\n  User alex\\n  IdentityFile .*id_ed25519`))
  assert.match(readFileSync(join(home.client, '.ssh', 'config'), 'utf8'), /^# .*\nInclude linxiq_config\n/)

  await assert.rejects(deployKey({ ...target, password: 'wrong' }), { code: 'SSH_AUTH_FAILED' })
  // Again: nothing added twice, the same key.
  const second = await deployKey({ ...target, password: 'right-pass' })
  assert.equal(second.made, false); assert.equal(second.added, false); assert.equal(second.knownHosts, 'present')
  assert.equal(readFileSync(join(home.server, '.ssh', 'authorized_keys'), 'utf8').split('\n').filter(line => line.includes('linxiq:MacBook')).length, 1)
})

test('a server that now shows another host key than known_hosts has: refused before the password is sent', { skip: !hasKeygen && 'no ssh-keygen here' }, async t => {
  const home = homes(t)
  let port = await server(t, { home: home.server, password: 'pw' })
  await deployKey({ host: '127.0.0.1', port, user: 'alex', password: 'pw', device: 'MacBook', home: home.client })
  // Another server on a port known_hosts already names with the first one's key.
  const other = await server(t, { home: home.server, password: 'pw' })
  const known = join(home.client, '.ssh', 'known_hosts')
  writeFileSync(known, readFileSync(known, 'utf8').replace(`[127.0.0.1]:${port}`, `[127.0.0.1]:${other}`))
  port = other
  await assert.rejects(deployKey({ host: '127.0.0.1', port, user: 'alex', password: 'pw', device: 'MacBook', home: home.client }), { code: 'SSH_HOST_KEY_CHANGED' })
})
