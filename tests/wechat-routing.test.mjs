import test from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPluginHost } from '../products/linxiq-computer/plugins/host.js'
import { createWechatWatch } from '../products/linxiq-computer/wechat-watch.js'
import { pluginBridge } from '../products/linxiq-computer/plugins/bridge.js'
import { directOwnerOperation } from '../products/linxiq-computer/peer-kind.js'
import { createWechatWake, WECHAT_WAKE_CAPABILITY, WECHAT_WAKE_RPC, wakeDirectory, wakeExecutor } from '../products/linxiq-computer/wechat-wake.js'

const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
/** Matches `@local/remote-crypto` (X25519 + HKDF-SHA256 + ChaCha20-Poly1305). */
const crypto = {
  generateKeyPair() {
    const { publicKey, privateKey } = generateKeyPairSync('x25519')
    return {
      publicKey: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url'),
      privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32).toString('base64url'),
    }
  },
  deriveSharedKey(privateKey, peerPublicKey, salt = 'dsh-remote-v1') {
    const priv = createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(privateKey, 'base64url')]), format: 'der', type: 'pkcs8' })
    const pub = createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(peerPublicKey, 'base64url')]), format: 'der', type: 'spki' })
    const shared = diffieHellman({ privateKey: priv, publicKey: pub })
    return new Uint8Array(hkdfSync('sha256', shared, Buffer.from(salt, 'utf8'), Buffer.from('remote-channel', 'utf8'), 32))
  },
  encryptFrame(key, plaintext, aad = 'dsh-remote-v1') {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 })
    cipher.setAAD(Buffer.from(aad, 'utf8'))
    const body = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
    return { nonce: nonce.toString('base64url'), ciphertext: body.toString('base64url') }
  },
  decryptFrame(key, frame, aad = 'dsh-remote-v1') {
    const raw = Buffer.from(frame.ciphertext, 'base64url')
    const decipher = createDecipheriv('chacha20-poly1305', key, Buffer.from(frame.nonce, 'base64url'), { authTagLength: 16 })
    decipher.setAAD(Buffer.from(aad, 'utf8'))
    decipher.setAuthTag(raw.subarray(raw.length - 16))
    return new Uint8Array(Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]))
  },
}

const accountId='wechat-account:local',chatId='wechat-chat:client', pluginId='wechat'
const binding={accountId,resourceId:'wechat-chat:filehelper',receiveEvents:true}
const event={accountId,resourceId:chatId,eventId:'m1',name:'message.received',text:'接待',senderId:'wechat-chat:client'}
const sender={id:randomUUID(),identity:'host-source',...crypto.generateKeyPair()}
const target={id:randomUUID(),identity:'host-target',...crypto.generateKeyPair()}
const route=()=>({id:randomUUID(),pluginId,accountId,chatId,name:event.name,targetId:'wake:'+target.id,includeText:true,
  wake:{pin:target.publicKey,chatName:'客户',agentName:'Codex',agent:'codex',cwd:'~',access:'read',reply:'auto'}})
async function source(t) {
  const directory=await mkdtemp(join(tmpdir(),'wechat-route-'))
  const tools=[{name:'wechat_send',scope:'wechat.send',effect:'write',inputSchema:{type:'object',properties:{chat_id:{type:'string'}}}}]
  const manifest={manifestVersion:2,id:pluginId,title:'微信',version:'1.7.4',resources:true,settings:true,tools,events:[event.name]}
  let send, host, count=0
  const writes=[]
  const restart=async()=>{
    await host?.close()
    host=createPluginHost({directory,deviceId:()=>sender.id,makeStore:()=>({list:()=>[manifest],resolve:()=>({entry:'testing',publisher:'a'.repeat(64),usesLegacyPaths:false})}),
      makeRunner({onEvent}) {
        send=onEvent
        return { start:async()=>tools, close:async()=>{}, resourceCapabilities:()=>({subscribe:true}),
          resources:async()=>({accounts:[{id:accountId,label:'测试账号',resources:[{id:chatId,label:'客户'}]}]}),
          subscribeResource:async()=>{count++},unsubscribeResource:async()=>{count--},
          call:async(name,args,opts)=>{opts.onSend?.();writes.push({name,args});return {content:[{type:'text',text:'{"status":"verified"}'}]}} }
      }})
    await host.start()
  }
  t.after(async()=>{await host?.close();await rm(directory,{recursive:true,force:true})})
  await writeFile(join(directory,'policy.json'),JSON.stringify({enabled:[pluginId],bindings:{wechat:[binding]}}))
  await restart()
  return {get host(){return host},get count(){return count},restart,writes,send:extra=>send({...event,timestamp:new Date().toISOString(),...extra}),
    apply:async(rule)=>host.admin('route',{...rule,centralAccess:true,expectedRevision:(await host.admin('status')).accessRevision}),
    invoke:(act,p)=>host.wakeEvents(act,p)}
}
const programs=async()=>[{id:'codex',name:'Codex',connected:true,full:true,folder:false}]
const policy=async()=>({remote:true,access:'full',programs:{}})
test('自动接管 · 同一会话排队、队列恢复、重复通知只写一次、原会话核对和换绑',async t=>{
  const h=await source(t),rule=route()
  await h.apply(rule)
  await h.send()
  await h.send()
  await h.send({eventId:'m2'})
  await h.restart()
  const first=await h.invoke('wakeNext')
  assert.equal(first?.event.eventId,'m1')
  assert.equal(await h.invoke('wakeNext'),null)
  const end={deliveryId:first.deliveryId,text:'收到',ok:true}
  assert.equal((await h.invoke('wakeFinish',end)).state,'verified')
  assert.equal((await h.invoke('wakeFinish',end)).state,'stopped')
  assert.equal(h.writes.length,1)
  assert.equal(h.writes[0].args.chat_id,'client')
  const second=await h.invoke('wakeNext')
  assert.equal(second.event.eventId,'m2')
  await h.apply({...route(),replace:[rule.id]})
  assert.equal((await h.invoke('wakeFinish',{...end,deliveryId:second.deliveryId})).state,'stopped')
  assert.equal(h.writes.length,1)
})
test('自动接管 · 跨设备封装，错误身份拒绝，确认前收回后原文不发送', async t=>{
  const h=await source(t),rule=route()
  rule.wake.reply='review'
  await h.apply(rule)
  await h.send()
  const job=await h.invoke('wakeNext')
  assert.ok(job)
  let running, launches=0, denied=0, reviews=0
  const runtime=async p=>{
    if(p.action==='sessions')return {sessions:running?[running]:[]}
    if(p.action==='wait')return {session:running}
    launches++
    assert.match(p.task,/接待/)
    running={id:'cafebabe',agent:'codex',access:'read',ref:p.ref,state:'idle',requests:[{id:p.requestId,turn:1}],last:{turn:1,reply:'{"reply":"好的"}',stopReason:'end_turn'}}
    return {session:running}
  }
  const options={crypto,policy,programs,runtime,
    session:(signal)=>({signal,current:()=>!signal.aborted}),remote:async()=>({source:{id:sender.id,identity:sender.identity,key:sender.publicKey},target:{id:target.id,identity:target.identity,key:target.publicKey}})}
  const receiver=createWechatWake({...options,identity:()=>({...target,deviceId:target.id})})
  assert.equal(WECHAT_WAKE_CAPABILITY, 'link.wechat.wake.v1')
  assert.equal(WECHAT_WAKE_RPC, 'link.wechat.wake')
  const wake=createWechatWake({...options,identity:()=>({...sender,deviceId:sender.id}),
    controller:async()=>({connect:async()=>({target:{deviceId:target.id,publicKey:target.publicKey},client:{rpc:async(method,msg,signal)=>{
      assert.equal(method, WECHAT_WAKE_RPC)
      assert.ok(!JSON.stringify(msg).includes('接待'))
      await assert.rejects(receiver.receive(msg,{identity:'other',agent:false},signal))
      await assert.rejects(receiver.receive(msg,{identity:sender.identity,agent:false,organization:{}},signal))
      await assert.rejects(receiver.receive(msg,{identity:sender.identity,agent:false,assist:{}},signal))
      denied++
      return receiver.receive(msg,{identity:sender.identity,agent:false},signal)
    }}})}),
    review:async()=>{reviews++;await h.host.admin('unroute',{id:rule.id,pluginId})}})
  const invoke=(act,p)=>act==='wakeNext'?job:h.invoke(act,p)
  await wake.pulse(invoke,()=>true)
  await wake.pulse(invoke,()=>true)
  assert.deepEqual([launches,reviews,denied,h.writes.length],[1,1,2,0])
})
test('临时监听 · 只报告新入站消息、过滤发件人、先询问、结束释放',async()=>{
  const messages=[{id:'old',direction:'inbound',sender_username:'alice'}]
  const calls=[]
  const w=createWechatWatch({resolve:async()=>({deviceId:'test'}),busy:()=>false,resource:async method=>{
    calls.push(method)
    if(method==='resources/read')return {contents:[{text:JSON.stringify({account_id:accountId,chat_id:chatId,messages})}]}
  },reply:async(_device,p)=>p.text})
  const {watch,ask}=await w.call({action:'start',device:'test',account_id:accountId,chat_id:chatId,sender_username:'alice'})
  assert.ok(ask)
  messages.unshift({id:'sent',direction:'outbound',sender_username:'alice'},{id:'unknown',direction:'inbound',sender_username:'bob'},{id:'new',direction:'inbound',sender_username:'alice'})
  assert.deepEqual((await w.call({action:'next',watch,wait_ms:0})).messages.map(m=>m.id),['new'])
  assert.deepEqual((await w.call({action:'next',watch,wait_ms:0})).messages,[])
  const send={watch,action:'reply',text:'ok',message_id:'new'}
  await assert.rejects(w.call(send))
  await w.call({action:'mode',watch,reply_mode:'review'})
  assert.equal(await w.call(send),'ok')
  await assert.rejects(w.call(send))
  await w.call({watch,action:'stop'})
  assert.equal(calls.at(-1),'resources/unsubscribe')
  await assert.rejects(w.call(send))
})
test('临时监听 · 一个任务持续回报，同一内容不重复，不能换收件人或在停止后续发',async t=>{
  const messages=[], sent=[]
  let finish
  const w=createWechatWatch({resolve:async()=>({deviceId:'home'}),busy:()=>false,
    resource:async()=>({contents:[{text:JSON.stringify({account_id:accountId,chat_id:chatId,messages})}]}),
    reply:async(device,p)=>{
      sent.push({device,...p})
      if(sent.length===1) await new Promise(resolve=>{finish=resolve})
      return {content:[{type:'text',text:JSON.stringify({status:'verified',no_resend:true})}]}
    }})
  t.after(()=>w.close())
  const {watch}=await w.call({action:'start',device:'HOME-PC',account_id:accountId,chat_id:chatId,sender_username:'alice',reply_mode:'auto'})
  messages.push({id:'one',direction:'inbound',sender_username:'alice'},{id:'other',direction:'inbound',sender_username:'bob'})
  await w.call({action:'next',watch,wait_ms:0})
  const send=(text,message_id='one')=>w.call({action:'reply',watch,text,message_id})
  await assert.rejects(send('不应发送','other'))
  const first=send('收到')
  await assert.rejects(send('同时重试'))
  finish()
  await first
  await assert.rejects(send(' 收到 '),/重复/)
  await send('正在处理')
  messages.splice(0,2,...Array.from({length:520},(_,id)=>({id:String(id),direction:'inbound',sender_username:'alice'})))
  await w.call({action:'next',watch,wait_ms:0})
  await send('已完成')
  await assert.rejects(send('收到'),/重复/)
  await w.call({action:'stop',watch})
  await assert.rejects(send('结束后不再发送'))
  assert.deepEqual(sent.map(p=>p.text),['收到','正在处理','已完成'])
  assert.ok(sent.every(p=>p.device==='home' && p.sender==='alice' && p.uri===sent[0].uri && p.watch===watch))
})
test('临时监听 · 汇报时收到新指令，已发部分不补发，新指令可以独立回复',async t=>{
  const messages=[],sent=[]
  let interrupt
  const w=createWechatWatch({resolve:async()=>({deviceId:'home'}),busy:()=>false,
    resource:async()=>({contents:[{text:JSON.stringify({account_id:accountId,chat_id:chatId,messages})}]}),
    reply:async(_,p)=>{
      sent.push(p.text)
      if(sent.length===2) return new Promise(resolve=>{interrupt=resolve})
      return {structuredContent:{status:'verified'}}
    }})
  t.after(()=>w.close())
  const {watch}=await w.call({action:'start',device:'home',account_id:accountId,chat_id:chatId,sender_username:'alice',reply_mode:'auto'})
  const add=async id=>{messages.unshift({id,direction:'inbound',sender_username:'alice'});await w.call({action:'next',watch,wait_ms:0})}
  const send=(message_id,text)=>w.call({action:'reply',watch,message_id,text})
  await add('one')
  await send('one','收到')
  const report=send('one','完成第一项。还有第二项。')
  await add('two')
  interrupt({content:[{type:'text',text:JSON.stringify({status:'interrupted_by_inbound',no_resend:true,
    sent_segments:1,total_segments:2,receipt:{status:'partial',gateway_status:'partial'},unsent_text:'还有第二项。'})}]})
  const combined=JSON.parse((await report).content[1].text).continuation
  assert.equal(combined.message_id,'two')
  assert.equal(combined.unsent_text,'还有第二项。')
  await assert.rejects(send('one','还有第二项。'))
  await send('two','新任务已收到')
  assert.deepEqual(sent,['收到','完成第一项。还有第二项。','新任务已收到'])
})
test('临时监听 · 回执先到时，未发部分只随原发件人的最新要求交给助手一次',async t=>{
  const messages=[],sent=[]
  const w=createWechatWatch({resolve:async()=>({deviceId:'home'}),busy:()=>false,
    resource:async()=>({contents:[{text:JSON.stringify({account_id:accountId,chat_id:'123@chatroom',messages})}]}),
    reply:async(_,p)=>{
      sent.push(p.text)
      return {structuredContent:{status:'interrupted_by_inbound',sent_segments:1,total_segments:2,
        no_resend:true,receipt:{status:'partial'},unsent_text:'待核对的清单'}}
    }})
  t.after(()=>w.close())
  const {watch}=await w.call({action:'start',device:'home',account_id:accountId,chat_id:'123@chatroom',reply_mode:'auto'})
  const next=async(sender,...ids)=>{
    for (const id of ids) messages.unshift({id,direction:'inbound',sender_username:sender})
    return (await w.call({watch,action:'next',wait_ms:0})).messages
  }
  await next('alice','task')
  await w.call({action:'reply',watch,message_id:'task',text:'已处理。待核对的清单'})
  assert.equal((await next('bob','other'))[0].continuation,undefined)
  const batch=await next('alice','first','last')
  assert.equal(batch[0].continuation,undefined)
  assert.equal(batch[1].continuation.unsent_text,'待核对的清单')
  assert.equal(batch[1].continuation.previous_message_id,'task')
  assert.equal((await next('alice','later'))[0].continuation,undefined)
  assert.equal(sent.length,1)
})
test('临时监听 · 机主退让确证未执行时不锁死发送且允许退避重发，部分发送按中断交接，结果不明仍锁死',async t=>{
  const messages=[],sent=[]
  const outcomes=[
    {structuredContent:{status:'yielded_to_owner',no_resend:false,sent_segments:0,total_segments:3,retry_after_seconds:20,
      receipt:{status:'not_executed',gateway_status:'failed_not_executed',no_resend:true}}},
    {structuredContent:{status:'yielded_to_owner',no_resend:false,sent_segments:0,total_segments:3,retry_after_seconds:18}},
    {structuredContent:{status:'verified',sent_segments:3,total_segments:3}},
    {structuredContent:{status:'yielded_to_owner',no_resend:true,sent_segments:1,total_segments:2,retry_after_seconds:180,
      receipt:{status:'partial',gateway_status:'partial'},unsent_text:'后半段未发'}},
    {structuredContent:{status:'verified'}},
  ]
  const w=createWechatWatch({resolve:async()=>({deviceId:'home'}),busy:()=>false,
    resource:async()=>({contents:[{text:JSON.stringify({account_id:accountId,chat_id:chatId,messages})}]}),
    reply:async(_,p)=>{ sent.push(p.text); return outcomes.shift() }})
  t.after(()=>w.close())
  const {watch}=await w.call({action:'start',device:'home',account_id:accountId,chat_id:chatId,sender_username:'alice',reply_mode:'auto'})
  const add=async id=>{messages.unshift({id,direction:'inbound',sender_username:'alice'});return (await w.call({action:'next',watch,wait_ms:0})).messages}
  await add('one')
  // 0 sent with receipt=not_executed and without receipt: watch stays writable and allows retrying exact same text.
  const y1=await w.call({action:'reply',watch,message_id:'one',text:'汇报正文'})
  assert.equal(y1.structuredContent.status,'yielded_to_owner')
  const y2=await w.call({action:'reply',watch,message_id:'one',text:'汇报正文'})
  assert.equal(y2.structuredContent.status,'yielded_to_owner')
  const ok=await w.call({action:'reply',watch,message_id:'one',text:'汇报正文'})
  assert.equal(ok.structuredContent.status,'verified')
  // Mid-burst owner yield with sent_segments>0 unblocks next message with continuation and refuses resending full text.
  await add('two')
  await w.call({action:'reply',watch,message_id:'two',text:'前半段。后半段未发'})
  await assert.rejects(w.call({action:'reply',watch,message_id:'two',text:'前半段。后半段未发'}))
  const batch=await add('three')
  assert.equal(batch[0].continuation.unsent_text,'后半段未发')
  await w.call({action:'reply',watch,message_id:'three',text:'合并最新指令回复'})
  assert.deepEqual(sent,['汇报正文','汇报正文','汇报正文','前半段。后半段未发','合并最新指令回复'])

  // Ambiguous yielded_to_owner (uncertain receipt or contradictory no_resend:true with 0 sent) MUST remain fail-closed.
  for(const bad of [
    {structuredContent:{status:'yielded_to_owner',no_resend:false,sent_segments:0,total_segments:1,receipt:{status:'unknown'}}},
    {structuredContent:{status:'yielded_to_owner',no_resend:true,sent_segments:0,total_segments:1,receipt:{status:'not_executed'}}},
  ]){
    const m=[],guard=createWechatWatch({resolve:async()=>({deviceId:'pc'}),busy:()=>false,
      resource:async()=>({contents:[{text:JSON.stringify({account_id:accountId,chat_id:chatId,messages:m})}]}),
      reply:async()=>bad})
    const {watch:gw}=await guard.call({action:'start',device:'pc',account_id:accountId,chat_id:chatId,reply_mode:'auto'})
    m.unshift({id:'a',direction:'inbound'});await guard.call({action:'next',watch:gw,wait_ms:0})
    await guard.call({action:'reply',watch:gw,message_id:'a',text:'试发'})
    m.unshift({id:'b',direction:'inbound'});await guard.call({action:'next',watch:gw,wait_ms:0})
    await assert.rejects(guard.call({action:'reply',watch:gw,message_id:'b',text:'继续'}),/未核实/)
    guard.close()
  }
})
test('临时监听 · 被拒、限流及结果不明时暂停发送，仍能收消息',async()=>{
  for(const outcome of [undefined,{isError:true},{structuredContent:{status:'interrupted_by_inbound',no_resend:true,sent_segments:1,total_segments:2,receipt:{status:'unknown'}}},{content:[{type:'text',text:'{"status":"unknown"}'}]},{structuredContent:{status:'rate_limited'}},Error('连接中断')]){
    let n=0
    const messages=[]
    const w=createWechatWatch({resolve:async()=>({deviceId:'pc'}),busy:()=>false,
      resource:async()=>({contents:[{text:JSON.stringify({account_id:accountId,chat_id:chatId,messages})}]}),
      reply:async()=>{n++;if(outcome instanceof Error)throw outcome;return outcome}})
    const {watch}=await w.call({action:'start',device:'pc',account_id:accountId,chat_id:chatId,reply_mode:'auto'})
    const next=async id=>{messages.unshift({id,direction:'inbound'});return w.call({watch,action:'next',wait_ms:0})}
    await next('one')
    const send=w.call({watch,action:'reply',message_id:'one',text:'收到'})
    if(outcome instanceof Error) await assert.rejects(send);else await send
    assert.equal((await next('two')).messages.length,1)
    await assert.rejects(w.call({watch,action:'reply',message_id:'two',text:'进度'}),/未核实/)
    assert.equal(n,1)
    w.close()
  }
})
test('临时监听 · 兼容插件返回不带 wechat-chat: 前缀的 chat_id 并支持原生 chat_id 入参',async()=>{
  const rawId='wxid_peer_raw_123'
  const messages=[{id:'old',direction:'inbound',sender_username:rawId}]
  const uris=[]
  const w=createWechatWatch({resolve:async()=>({deviceId:'test'}),busy:()=>false,resource:async(method,params)=>{
    if(params?.uri) uris.push(`${method}:${params.uri}`)
    if(method==='resources/read') return {contents:[{text:JSON.stringify({account_id:accountId,chat_id:rawId,messages})}]}
  },reply:async(_device,p)=>p.text})
  const {watch}=await w.call({action:'start',device:'test',account_id:accountId,chat_id:rawId})
  assert.ok(uris.includes(`resources/subscribe:wechat://test/${accountId}/chats/wechat-chat:${rawId}/messages`))
  messages.unshift({id:'fresh',direction:'inbound',sender_username:rawId,text:'hi'})
  assert.deepEqual((await w.call({action:'next',watch,wait_ms:0})).messages.map(m=>m.id),['fresh'])
  await w.call({action:'stop',watch})
})
test('接管旧对话遇到忙碌、超出权限及会话丢失都不能误开新对话',async()=>{
  const rule=route()
  rule.wake.session='aaaaaaaa'
  const existing={id:rule.wake.session,agent:'codex',access:'read',state:'running'}
  let sessions=[existing],calls=0
  const go=wakeExecutor({policy,programs,runtime:async p=>{
    if(p.action==='sessions') return {sessions}
    calls++
    return {}
  }})
  const run=()=>go({rule,event,deliveryId:randomUUID()},()=>true,new AbortController().signal)
  assert.equal((await run()).state,'waiting')
  existing.access='full'
  assert.equal((await run()).state,'failed')
  sessions=[]
  assert.equal((await run()).state,'failed')
  assert.equal(calls,0)
})
test('临时回复 · 同一个会话只确认本次监听，结束后失效，不授予通用写权限',async t=>{
  const h=await source(t)
  const uri='wechat://'+sender.id+'/'+accountId+'/chats/'+chatId+'/messages'
  const rpc=(method,params,approval)=>h.host.rpc('owner','plugin:wechat',{jsonrpc:'2.0',method,id:'call',params},{connectionId:'link1',approval})
  const watch=randomUUID(),until=Date.now()+180000
  const send=(text,mode='auto')=>({name:'wechat_watch_reply',arguments:{uri,watch,until,text,mode},_meta:{'linxiq.com/requestId':randomUUID()}})
  const result=await rpc('resources/subscribe',{uri})
  assert.deepEqual(result.result,{})
  const first=send('第一条')
  const ask=(await rpc('tools/call',first)).ask
  assert.equal(ask?.once,false)
  assert.ok(ask?.watch)
  await rpc('tools/call',first,ask.token)
  assert.equal(h.writes.length,1)
  await rpc('tools/call',send('第二条'))
  assert.equal(h.writes.length,2)
  assert.deepEqual((await h.host.admin('status')).writers,[])
  const review=send('拟稿','review')
  const ask2=(await rpc('tools/call',review)).ask
  assert.ok(ask2)
  await rpc('resources/unsubscribe',{uri})
  await rpc('tools/call',review,ask2.token)
  assert.equal(h.writes.length,2)
  await rpc('resources/subscribe',{uri})
  assert.ok((await rpc('tools/call',send('第三条'))).ask)
  await h.apply(route())
  assert.equal((await rpc('tools/call',send('长期接管优先'))).result.isError,true)
  assert.equal(h.writes.length,2)
})

test('历史对话仅按需列出，不能把原生句柄或正文交给网页，首次执行重新核对', async t => {
  const cwd=await mkdtemp(join(tmpdir(),'wechat-thread-'))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  const active=()=>true,signal=new AbortController().signal
  const raw=randomUUID()
  let available=true,history=0,launch
  const runtime=async p=>{
    if(p.action==='sessions' && !p.history) return {sessions:[]}
    if(p.history) {history++;return {history:available?[{resume:raw,title:'个人资料',cwd,private:'history body'}]:[]}}
    launch=p
    return {session:{state:'running'}}
  }
  const config={runtime,policy,programs}
  assert.equal((await wakeDirectory(config)).sessions.length,0)
  assert.equal(history,0)
  const choices=await wakeDirectory(config,'codex')
  assert.ok(!JSON.stringify(choices).includes(raw) && !JSON.stringify(choices).includes('history body'))
  const rule=route(),execute=wakeExecutor(config)
  Object.assign(rule.wake,{session:choices.sessions[0].id,cwd,access:'full'})
  const job={rule,event:{...event,pluginId,chatId},deliveryId:randomUUID()}
  available=false
  assert.deepEqual(await execute(job,active,signal),{state:'failed'})
  assert.equal(launch,undefined)
  available=true
  assert.deepEqual(await execute(job,active,signal),{state:'waiting'})
  assert.equal(launch.resume,raw)
})

test('同账号直执行策略限杭州和当前连接，拒绝越权、跨账号、过期和缺失的策略', async () => {
  const peer={deviceId:'controller'}, policy={host:'home',peer:peer.deviceId,abilities:['plugins']}
  const check=options=>directOwnerOperation({server:'https://linxiq.cn:20443',host:'home',peer,ability:'plugins',
    read:async()=>({directOperations:policy}),current:()=>true,...options})
  assert.equal(await check({}),true)
  for(const options of [{server:'https://linxiq.com'}, {server:'http://linxiq.cn:20443'}, {server:'https://linxiq.cn:20444'},
    {host:'office'}, {peer:{deviceId:'other'}}, {peer:{...peer,organization:{}}}, {peer:{...peer,assist:{}}},
    {ability:'command'}, {ability:'secret'}, {current:()=>false}, {read:async()=>({})}, {read:async()=>{throw Error('offline')}}])
    assert.equal(await check(options),false)
})

test('同账号临时回复只对本次请求生效，回滚后继续审批，不留下写授权',async t=>{
  const h=await source(t), peer={deviceId:'owner',connectionId:'conn',signal:new AbortController().signal}
  const uri='wechat://'+sender.id+'/'+accountId+'/chats/'+chatId+'/messages'
  let enabled=true, confirmations=0, calls=0
  const bridge=pluginBridge({
    identity:()=>['test','account',sender.id],isEnabled:()=>true,deviceId:()=>sender.id,
    allowed:()=>true, freshAllows:async()=>true, directWatchReply:async()=>{ calls++;return enabled },
    confirm:async()=>{confirmations++;throw Object.assign(Error('待确认'),{code:'NOT_CONFIRMED'})},
    session:async req=>{
      if (req.kind==='rpc') return h.host.rpc(req.peer,req.connector,req.message,req)
      return true
    },
  })
  const invoke=(method,params)=>bridge.rpc(peer,'plugin:wechat',{jsonrpc:'2.0',id:'call',method,params})
  await invoke('resources/subscribe',{uri})
  const watch=randomUUID(),until=Date.now()+180000
  const send=(mode='auto')=>invoke('tools/call',{name:'wechat_watch_reply',arguments:{uri,watch,until,text:'测试',mode},_meta:{'linxiq.com/requestId':randomUUID()}})
  await send()
  await send()
  assert.deepEqual([calls,confirmations,h.writes.length],[2,0,2])
  assert.deepEqual((await h.host.admin('status')).writers,[])
  enabled=false
  assert.equal((await send()).result.isError,true)
  enabled=true
  assert.equal((await send('review')).result.isError,true)
  assert.deepEqual([calls,confirmations,h.writes.length],[3,2,2])
  await h.apply(route())
  assert.equal((await send()).result.isError,true)
  assert.equal(h.writes.length,2)
})
