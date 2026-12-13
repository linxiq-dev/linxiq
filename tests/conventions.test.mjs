import assert from 'node:assert/strict'
import test from 'node:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Conventions, checkEntry, conventionsFiles, keyIdOf, mergeDocs, summaryFor, purposes, approvalText } from '../products/linxiq-computer/conventions.js'

/** A computer's account notebook in a temporary home. */
function computer(t, name, { clock } = {}) {
  const home = mkdtempSync(join(tmpdir(), `lx-conv-${name}-`))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  let now = 1_000_000
  const files = conventionsFiles(home, 'https://remote.example', 'me@example.test')
  return { home, files, conventions: new Conventions({ ...files, device: () => name, now: clock ?? (() => now++) }) }
}

/** An entry as an older linxiq signed it with an approval key (Secure Enclave P-256, or Windows Hello RSA). */
function signedBefore(kind, entry) {
  const pair = kind === 'rsa' ? generateKeyPairSync('rsa', { modulusLength: 2048 }) : generateKeyPairSync('ec', { namedCurve: 'P-256' })
  let key
  if (kind === 'rsa') key = 'rsa:' + pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')
  else { const jwk = pair.publicKey.export({ format: 'jwk' }); key = '04' + Buffer.from(jwk.x, 'base64url').toString('hex') + Buffer.from(jwk.y, 'base64url').toString('hex') }
  const sig = sign('sha256', Buffer.from(approvalText(entry)), kind === 'rsa' ? pair.privateKey : { key: pair.privateKey, dsaEncoding: 'ieee-p1363' }).toString('hex')
  return { key, entry: { ...entry, approval: { key: keyIdOf(key), device: 'OldMac', sig } } }
}

test('what a notebook entry may say: a scope (servers too), 1–1000 characters, and no secrets', () => {
  assert.deepEqual(checkEntry({ scope: 'task', text: '  小红书依依号 → DESK-PC/Agent·小红书 ' }), { scope: 'task', text: '小红书依依号 → DESK-PC/Agent·小红书' })
  for (const scope of ['general', 'task', 'server', 'computer:DESK-PC', 'browser:DESK-PC/Agent·小红书']) assert.ok(checkEntry({ scope, text: 'x' }))
  for (const scope of ['', 'computers:x', 'browser:DESK-PC', 'computer:a/b', 'server:x', 'other']) assert.throws(() => checkEntry({ scope, text: 'x' }), { code: 'INVALID_ARGUMENT' }, scope)
  assert.ok(checkEntry({ scope: 'server', text: '中转机说明'.repeat(200) }))
  assert.throws(() => checkEntry({ scope: 'general', text: '中转机说明'.repeat(200) + '。' }), { code: 'INVALID_ARGUMENT' })
  assert.ok(checkEntry({ scope: 'server', text: 'hk-relay 203.0.113.10 端口 22 用户 root，中转用，不要在上面装东西' }))
  // Secret-shaped strings are made here, not written out (the repository's credential check refuses those).
  const fake = (prefix, length) => prefix + 'a'.repeat(length)
  for (const text of ['小红书密码：abc12345', 'password=hunter22', `key ${fake('s' + 'k-proj-', 20)}`, 'card 4111 1111 1111 1111', 'token: ' + 'A'.repeat(44), fake('g' + 'hp_', 36), 'hk-relay root 密码：abc12345'])
    assert.throws(() => checkEntry({ scope: 'general', text }), { code: 'SECRET_LIKE' }, text)
  for (const text of ['付款、发布、删除前先问我', '工作文件放 D:\\workspace\\xhs-yiyi', '2026-12-07 2026-12-08 两天的任务', 'https://github.com/linxiq-dev/linxiq-remote/blob/develop/products', '手机 13800138000'])
    assert.ok(checkEntry({ scope: 'general', text }), text)
})

test('the person changes the notebook in linxiq\'s window: no Touch ID or Windows Hello, the change says where it was made', async t => {
  const { conventions, files } = computer(t, 'MacBook')
  const added = await conventions.apply({ scope: 'general', text: '付款、发布、删除前先问我' })
  assert.equal(added.by, 'MacBook')
  assert.equal(added.approval, undefined)
  const edited = await conventions.apply({ id: added.id, text: '付款、发布、删除、发消息前先问我' })
  assert.equal(edited.id, added.id)
  assert.ok(edited.updatedAt > added.updatedAt)
  await conventions.apply({ scope: 'server', text: 'hk-relay 203.0.113.10:22 用户 root，中转用' })
  await conventions.apply({ id: added.id, remove: true })
  assert.equal(summaryFor(conventions.doc).text, '- 服务器：hk-relay 203.0.113.10:22 用户 root，中转用')
  // What is on disk comes back; a malformed entry in it is dropped.
  const saved = JSON.parse(readFileSync(files.file, 'utf8'))
  saved.entries.broken = { id: 'broken0001', scope: 'nowhere', text: 'x', updatedAt: 1 }
  writeFileSync(files.file, JSON.stringify(saved))
  const reloaded = new Conventions({ ...files, device: () => 'MacBook' })
  assert.equal(reloaded.doc.entries.broken, undefined)
  assert.equal(Object.keys(reloaded.doc.entries).length, 2)
})

test('sync between the account\'s computers: the later change wins, the same on both; malformed entries are not taken', async t => {
  const mac = computer(t, 'MacBook'), pc = computer(t, 'DESK-PC')
  const entry = await mac.conventions.apply({ scope: 'task', text: '小红书依依号 → DESK-PC/Agent·小红书' })
  assert.deepEqual(pc.conventions.merge(mac.conventions.doc), { changed: true, rejected: 0 })
  assert.equal(pc.conventions.doc.entries[entry.id].text, entry.text)
  assert.equal(pc.conventions.doc.entries[entry.id].by, 'MacBook')
  // A newer change replaces the older one; an older copy does not undo it.
  const older = structuredClone(mac.conventions.doc)
  await mac.conventions.apply({ id: entry.id, text: '小红书依依号 → DESK-PC/Agent·依依' })
  pc.conventions.merge(mac.conventions.doc)
  assert.deepEqual(pc.conventions.merge(older), { changed: false, rejected: 0 })
  assert.equal(pc.conventions.doc.entries[entry.id].text, '小红书依依号 → DESK-PC/Agent·依依')
  // Two changes at the same time on two computers: both end with the same one.
  const same = { id: 'tie0000001', scope: 'general', updatedAt: 5e12 }
  const a = { ...same, text: '甲', by: 'MacBook' }, b = { ...same, text: '乙', by: 'DESK-PC' }
  const one = mergeDocs(mergeDocs({ version: 1, entries: {}, proposals: {}, decided: {} }, { entries: { [a.id]: a } }, () => undefined).doc, { entries: { [b.id]: b } }, () => undefined).doc
  const two = mergeDocs(mergeDocs({ version: 1, entries: {}, proposals: {}, decided: {} }, { entries: { [b.id]: b } }, () => undefined).doc, { entries: { [a.id]: a } }, () => undefined).doc
  assert.equal(one.entries[same.id].text, two.entries[same.id].text)
  // Malformed: not taken.
  assert.equal(pc.conventions.merge({ entries: { x: { id: 'bad', scope: 'general', text: 'x', updatedAt: 1 } } }).rejected, 1)
  assert.equal(pc.conventions.merge({ entries: { y: { id: 'server0001', scope: 'server:x', text: 'x', updatedAt: 1 } } }).rejected, 1)
})

test('entries an older linxiq signed with an approval key (Mac and Windows) still sync, checked against the pinned key', async t => {
  const pc = computer(t, 'DESK-PC')
  for (const kind of ['p256', 'rsa']) {
    const { key, entry } = signedBefore(kind, { id: `old${kind}0001`.slice(0, 12), scope: 'general', text: `付款前先问我（${kind}）`, updatedAt: 2_000_000 })
    // Not pinned yet: not taken; pinned (from the older computer's description): taken.
    assert.equal(pc.conventions.merge({ entries: { [entry.id]: entry } }).rejected, 1, kind)
    assert.equal(pc.conventions.pin({ device: `old-${kind}`, name: 'OldMac', key }).added, true)
    assert.deepEqual(pc.conventions.merge({ entries: { [entry.id]: entry } }), { changed: true, rejected: 0 })
    // Its text changed after it was signed: refused.
    assert.equal(pc.conventions.merge({ entries: { [entry.id]: { ...entry, text: '随便用', updatedAt: 9e12 } } }).rejected, 1, kind)
    assert.equal(pc.conventions.doc.entries[entry.id].text, entry.text)
  }
  // A computer that later shows another key: refused, its pin stays.
  assert.equal(pc.conventions.pin({ device: 'old-p256', name: 'OldMac', key: signedBefore('p256', { id: 'x00000', scope: 'general', text: 'x', updatedAt: 1 }).key }).reason, 'changed')
  // The person edits an old signed entry here: it is unsigned from then on, and wins.
  const [id] = Object.keys(pc.conventions.doc.entries)
  const edited = await pc.conventions.apply({ id, text: '付款和发布前先问我' })
  assert.equal(edited.approval, undefined)
  assert.equal(pc.conventions.doc.entries[id].text, '付款和发布前先问我')
})

test('an Agent proposes, the person approves or rejects anywhere; decided proposals do not come back through sync', async t => {
  const mac = computer(t, 'MacBook'), pc = computer(t, 'DESK-PC')
  const asked = pc.conventions.propose({ change: { kind: 'add', scope: 'server', text: 'build-box 192.0.2.20 用户 ubuntu，编译用' }, reason: '用户说把编译机记下来', by: 'Codex', from: 'DESK-PC' })
  assert.throws(() => pc.conventions.propose({ change: { kind: 'add', scope: 'general', text: '密码是 abc12345' } }), { code: 'SECRET_LIKE' })
  mac.conventions.merge(pc.conventions.doc)
  assert.ok(mac.conventions.doc.proposals[asked.id], 'the proposal reached the Mac')
  // Approved on the computer where the Agent asked (as the account's 同意 does) or on another: the same.
  const { outcome, entry } = await pc.conventions.decide(asked.id, true)
  assert.equal(outcome, 'approved')
  assert.equal(entry.proposal, asked.id)
  assert.equal(entry.by, 'DESK-PC')
  mac.conventions.merge(pc.conventions.doc)
  assert.equal(mac.conventions.doc.proposals[asked.id], undefined)
  assert.equal(mac.conventions.doc.entries[entry.id].text, 'build-box 192.0.2.20 用户 ubuntu，编译用')
  await assert.rejects(mac.conventions.decide(asked.id, true), { code: 'NOT_FOUND' })
  // The old copy that still had the proposal does not bring it back.
  mac.conventions.merge({ proposals: { [asked.id]: asked } })
  assert.equal(mac.conventions.doc.proposals[asked.id], undefined)
  // Rejected and removal proposals.
  const no = pc.conventions.propose({ change: { kind: 'remove', id: entry.id }, by: 'Codex' })
  mac.conventions.merge(pc.conventions.doc)
  assert.equal((await mac.conventions.decide(no.id, false)).outcome, 'rejected')
  assert.equal(mac.conventions.doc.entries[entry.id].deleted, undefined)
  // A browser's purpose.
  const browser = mac.conventions.propose({ change: { kind: 'add', scope: 'browser:DESK-PC/Edge', text: '已登录 X：查 X 用它' }, by: 'Codex' })
  await mac.conventions.decide(browser.id, true)
  assert.deepEqual(purposes(mac.conventions.doc), { 'browser:DESK-PC/Edge': ['已登录 X：查 X 用它'] })
})

test('what an Agent reads first: general preferences, tasks and servers, within a limit', async t => {
  const { conventions } = computer(t, 'MacBook')
  await conventions.apply({ scope: 'general', text: '付款、发布、删除前先问我' })
  await conventions.apply({ scope: 'task', text: 'X 的查询和发帖 → DESK-PC/Edge' })
  await conventions.apply({ scope: 'server', text: 'hk-relay 203.0.113.10:22 root' })
  await conventions.apply({ scope: 'computer:DESK-PC', text: '主力机：短视频、小红书、Unity' })
  assert.deepEqual(summaryFor(conventions.doc), { text: '- 通用：付款、发布、删除前先问我\n- 任务：X 的查询和发帖 → DESK-PC/Edge\n- 服务器：hk-relay 203.0.113.10:22 root', more: 0 })
  assert.deepEqual(summaryFor(conventions.doc, 30), { text: '- 通用：付款、发布、删除前先问我', more: 2 })
})
