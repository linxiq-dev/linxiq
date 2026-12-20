import assert from 'node:assert/strict'
import test from 'node:test'
import { createConventionsPage } from '../products/linxiq-computer/conventions-window.js'

test('账号记事本页：新增、直接修改一条（带它的 ID，类别不变）、删除，都由本人在这里马上生效', async () => {
  const saved = [], states = []
  const page = createConventionsPage({ view: () => ({ entries: [], proposals: [], canApprove: true }), approvals: async () => 'https://example.test/app/access',
    save: async request => { saved.push(request); if (request.text === '密码：abc12345') throw new Error('记事本不记密码'); return { id: request.id ?? 'n1' } } })
  const panel = page.open(state => states.push(state))
  await panel.handle({ type: 'save', scope: 'general', text: '付款前先问我' })
  assert.equal(states.at(-1).notice, '已保存，会同步到账号里的其他电脑')
  await panel.handle({ type: 'save', id: 'a2', scope: 'task', text: '小红书 → DESK-PC/Agent·小红书，发布前先给我看' })
  assert.equal(states.at(-1).notice, '已修改，会同步到账号里的其他电脑')
  await panel.handle({ type: 'save', id: 'a2', scope: 'task', text: '密码：abc12345' })
  assert.equal(states.at(-1).error, '记事本不记密码')
  await panel.handle({ type: 'remove', id: 'a2' })
  assert.deepEqual(saved, [
    { scope: 'general', text: '付款前先问我' },
    { id: 'a2', scope: 'task', text: '小红书 → DESK-PC/Agent·小红书，发布前先给我看' },
    { id: 'a2', scope: 'task', text: '密码：abc12345' },
    { id: 'a2', remove: true },
  ])
})

test('账号记事本的待确认只跳转网页，并提示使用同一账号', async () => {
  const states = []
  const opening = Promise.withResolvers()
  const panel = createConventionsPage({ view: () => ({ entries: [], proposals: [] }),
    save: () => assert.fail('审批跳转不保存记事本'), approvals: () => opening.promise }).open(state => states.push(state))
  const action = panel.handle({ type: 'approvals' })
  assert.match(states.at(-1).busy, /正在打开/)
  opening.resolve('https://example.test/app/access')
  await action
  assert.match(states.at(-1).notice, /同一账号/)
})
