import test from 'node:test'
import assert from 'node:assert/strict'
import { DesktopControl, LOCAL_OWNER } from '../products/linxiq-computer/desktop-assistance.js'
import { OwnerControl } from '../products/linxiq-computer/control.js'
import { createCards } from '../products/linxiq-computer/cards.js'
const sender = { deviceId: 'agent', connectionId: 'link', operator: 'agent:one', name: 'Codex', master: 'MacBook' }
const local = { viewer: LOCAL_OWNER, from: '本机用户', local: true }
const remote = { viewer: 'view-a', from: 'MacBook' }
const query = (s, id) => s.helpState(id, 0, sender)
function offer(s, text = '请选择素材目录') {
  const result = s.requestHelp(text, sender)
  assert.equal(result.holder, 'none')
  assert.equal(s.status('local','desktop').handoff.ticket, undefined)
  return { id: result.handoff.id, revision: result.handoff.revision, ticket: result.ticket }
}

for (const [first, second] of [[local, remote], [remote, local]]) {
  test('同一个求助只由一端领取、在领取端交还 ' + first.viewer, async () => {
    const s = new DesktopControl(), req = offer(s)
    assert.equal(s.requestHelp('请选择素材目录', sender).handoff.id,req.id)
    const a=s.claim(req,first)
    await assert.rejects(s.claim(req,second), e=>e.code==='HANDOFF_CLAIMED')
    const held=await a
    assert.equal(held.human.viewer,first.viewer)
    assert.equal((await query(s,req.id)).result,'claimed')
    await assert.rejects(s.agent('local','desktop',()=>assert.fail()),/人工步骤/)
    s.release('local','desktop',{viewer:second.viewer})
    assert.equal(s.publicHelp().phase,'claimed')
    s.release('local','desktop',{viewer:first.viewer})
    assert.equal(s.publicHelp(),undefined)
    const returned=await query(s,req.id)
    assert.equal(returned.result,'completed')
    assert.equal(returned.handback.handoff.id,req.id)
    assert.match(returned.handback.note,/Observe/)
    await assert.rejects(s.claim(req,first), e=>e.code==='HANDOFF_STALE')
  })
}

function ownerPipe(screens) {
  const owner = new OwnerControl({ home: '.', settings: {}, runtime: () => null, screens })
  owner.audit = () => {}
  owner.checkHelpGrant = async id => assert.equal(id, sender.deviceId)
  return owner
}

test('两端用接管处理当前求助，本机看见主控已接管后可接续同一步', async () => {
  const s = new DesktopControl(), pipe = ownerPipe(s), req = offer(s)
  const held = await s.claim(req,remote)
  assert.equal((await s.claim(req,remote)).handoff.revision, held.handoff.revision)
  await assert.rejects(pipe.handle('interrupt',req), e => e.code === 'HANDOFF_CLAIMED')
  await assert.rejects(pipe.handle('interrupt',{id:null}), /求助已更新/)
  const here = await pipe.handle('interrupt',held.handoff)
  assert.equal(here.desktop.assistance.id,req.id)
  assert.equal(here.desktop.assistance.side,'target')
  assert.equal(here.desktop.assistance.phase,'claimed')
  assert.throws(() => s.checkReturn(held.handoff, remote.viewer), e => e.code === 'HANDOFF_STALE')
  await assert.rejects(s.claim({...req,revision:here.desktop.assistance.revision},remote), e=>e.code==='LOCAL_PRIORITY')
  await assert.rejects(pipe.handle('handback',{id:null}), /求助已更新/)
  await pipe.handle('handback',here.desktop.assistance)
  assert.equal((await query(s,req.id)).result,'completed')
})

test('无求助时接管仅占用本机，新求助需要当次接管才能完成', async () => {
  const s = new DesktopControl(), pipe = ownerPipe(s)
  await assert.rejects(pipe.handle('hold'), /Unknown method/)
  await assert.rejects(s.take('local','desktop',{...remote,paused:true}), e=>e.code==='INVALID_ARGUMENT')
  await pipe.handle('interrupt',{id:null})
  const first = s.requestHelp('请选择目录',sender).handoff
  await pipe.handle('handback',{id:null})
  assert.equal((await query(s,first.id)).result,'pending')
  const replacement = s.requestHelp('核对第二个目录',sender).handoff
  await assert.rejects(pipe.handle('interrupt',first), /求助已更新/)
  const localClaim = await pipe.handle('interrupt',replacement)
  assert.equal(localClaim.desktop.assistance.side,'target')
  await pipe.handle('handback',localClaim.desktop.assistance)
  assert.equal((await query(s,replacement.id)).result,'completed')
  assert.equal((await query(s,first.id)).result,'replaced')
})

test('旧版普通接管入口也绑定当前求助', async () => {
  const s = new DesktopControl(), pipe = ownerPipe(s), req = offer(s)
  const status = await pipe.handle('interrupt')
  assert.equal(status.desktop.assistance.id,req.id)
  await pipe.handle('handback',status.desktop.assistance)
  assert.equal((await query(s,req.id)).result,'completed')
})

test('任务与邀请票据隔离，主控未送达时本机仍可处理', async()=>{
  const s=new DesktopControl(), first=offer(s)
  await assert.rejects(s.claim({...first,ticket:'different'},remote),e=>e.code==='HANDOFF_NOT_INVITED')
  assert.throws(()=>s.requestHelp('另一任务',{...sender,operator:'second'}),e=>e.code==='HANDOFF_BUSY')
  const wait=s.helpState(first.id,1500,sender)
  const next=offer(s,'请确认第二批目录')
  assert.equal((await wait).result,'replaced')
  await assert.rejects(s.claim(first,local),e=>e.code==='HANDOFF_STALE')
  await s.claim(next,local)
  s.senderClosed({connectionId:'other'})
  assert.ok(s.publicHelp())
  s.senderClosed({connectionId:sender.connectionId})
  assert.equal((await query(s,next.id)).result,'sender-disconnected')
  assert.equal(s.status('local','desktop').human.viewer,LOCAL_OWNER)
})
test('交还后重传同一次工具调用仍返回已完成的请求', async () => {
  const s = new DesktopControl()
  const first = s.requestHelp('核对文件夹', sender, 'same-call')
  await s.claim(first.handoff, local)
  s.release('local', 'desktop', local)
  const duplicate = s.requestHelp('核对文件夹', sender, 'same-call')
  assert.equal(duplicate.requestId, first.requestId)
  assert.equal(duplicate.result, 'completed')
  assert.equal(s.publicHelp(), undefined)
  const next = s.requestHelp('核对文件夹', sender, 'new-call')
  assert.notEqual(next.requestId, first.requestId)
})

test('本机取回后，进行中的写入和排队的旧点击都不能在交还后补发', async () => {
  const s = new DesktopControl()
  const lifetime = s.writeLifetime.signal
  let finish
  const active = s.agent('local', 'desktop', () => new Promise(resolve => { finish = resolve }))
  let clicked = false
  const queued = s.agent('local', 'desktop', () => { clicked = true })
  const denied = assert.rejects(queued, /控制权已变更|user is controlling/)
  const holding = s.take('local', 'desktop', local)
  assert.equal(lifetime.aborted, true)
  assert.equal(s.status('local', 'desktop').human.viewer, LOCAL_OWNER)
  s.release('local', 'desktop', local)
  finish()
  await Promise.all([active, holding, denied])
  assert.equal(clicked, false)
  assert.equal(await s.agent('local', 'desktop', () => '新操作'), '新操作')
})
test('关闭查看器不会被记作完成，同账号两台设备互不占用键鼠', async()=>{
  const a=new DesktopControl(), b=new DesktopControl(), req=offer(a)
  await a.claim(req,remote)
  a.releaseViewer(remote.viewer)
  assert.equal((await query(a,req.id)).result,'pending')
  await ownerPipe(a).handle('interrupt',a.publicHelp())
  assert.equal(await b.agent('local','desktop',async()=>42,'独立预览'),42)
  await assert.rejects(a.claim({...req,revision:a.publicHelp().revision},remote),e=>e.code==='LOCAL_PRIORITY')
})
test('更新确认的题目使旧题等待结束，一次点击只答当前问题', async()=>{
  const cards=createCards({hudSession:()=> 'active'})
  const push=async args=>JSON.parse((await cards.call({id:'task',...args},{caller:sender})).text)
  async function ask(title){const p=push({component:{type:'jarvis.confirm',version:1,props:{title}}});cards.hudEvent({token:cards.hudState().token,action:'shown',renderer:'jarvis-ui'});return p}
  await ask('问题 A');const oldToken=cards.hudState().token, old=push({wait:2})
  await ask('问题 B');assert.equal((await old).closedBy,'replaced')
  assert.equal(cards.hudEvent({token:oldToken,action:'continue',renderer:'jarvis-ui'}).accepted,false)
  const current=push({wait:2});cards.hudEvent({token:cards.hudState().token,action:'continue',renderer:'jarvis-ui'})
  assert.equal((await current).action.name,'continue')
  cards.close()
})
