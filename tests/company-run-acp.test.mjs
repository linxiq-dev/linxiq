import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createKeeper } from '../products/linxiq-computer/agent-runtime/keeper.js'
import { createAcpRunExecutor } from '../products/linxiq-computer/company-run-acp.js'
import { createCompanyResidentRuns } from '../products/linxiq-computer/company-resident-runs.js'

const FAKE = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url))
const now = () => Date.now(), mono = () => Number(process.hrtime.bigint() / 1_000_000n)
const deadline = (ms = 30_000) => ({ expiresAt: now() + ms, monotonicExpiresAt: mono() + ms })

test('ACP adapter uses the existing keeper: start, wait, terminal reply, stop and recovery by request', async t => {
  const home = mkdtempSync(join(tmpdir(), 'lx-acp-run-')), work = realpathSync(mkdtempSync(join(tmpdir(), 'lx-acp-work-')))
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }) })
  const keeper = createKeeper({ home, version: 'test', environment: async () => ({ PATH: process.env.PATH }), adapter: async () => assert.fail('no adapter wanted'),
    agents: () => [{ id: 'fake', name: 'Fake', command: process.execPath, args: [FAKE], modes: { read: 'default', edit: 'accept-edits' } }] })
  t.after(() => keeper.close())
  const runtime = (request, signal) => keeper.handle(request.action, request, signal)
  const stat = statSync(work, { bigint: true })
  const spec = { fence: 'b'.repeat(64), companyId: '12345678-abcd-1234-1234-abcdef012345', serviceId: 'svc', endpointId: 'ep', expectedDeviceId: 'device', targetDeviceId: 'device',
    targetUserId: 'u', residentUserId: 'u', residentDeviceId: 'res', memberId: 'm', dispatcherMemberId: null, taskSource: 'web', runId: 'r1', taskId: 'LX-1', lease: 1, round: 0,
    grantId: 'grant', scope: { agent: 'fake', cwd: work, access: 'read' }, inode: `${stat.dev}:${stat.ino}` }
  const executor = createAcpRunExecutor({ runtime, deviceId: 'device' })
  assert.equal(await executor.prove(spec, new AbortController().signal), true)
  assert.equal(await executor.prove({ ...spec, targetDeviceId: 'elsewhere' }, new AbortController().signal), false)
  const order = { kind: 'work', task: { id: 'LX-1', title: '合成任务', number: 1 }, prompt: 'say hello from ACP', limits: { ms: 15_000, steps: 8 }, deadline: deadline() }
  const running = await executor.start(spec, order, new AbortController().signal)
  assert.equal(executor.renew(spec, deadline(1), deadline()) === false, true)
  const result = await running.done
  assert.equal(result.stopped, true)
  assert.equal(result.update.state, 'ended')
  assert.equal(result.update.stop, 'end')
  assert.match(result.update.reply, /hello from ACP/)
  // A new adapter (after main restarted) finds and stops the existing session by its request number.
  const secondSpec = { ...spec, fence: 'c'.repeat(64), runId: 'r2', taskId: 'LX-2' }, cancel = new AbortController()
  const next = createAcpRunExecutor({ runtime, deviceId: 'device' })
  await next.start(secondSpec, { ...order, prompt: 'slow work' }, cancel.signal)
  await new Promise(resolve => setTimeout(resolve, 250))
  const recovered = createAcpRunExecutor({ runtime, deviceId: 'device' })
  assert.equal(await recovered.stop(secondSpec), true)
  const { sessions } = await keeper.handle('sessions', { request: 'company-run:' + secondSpec.fence })
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].state === 'closed' || sessions[0].state === 'idle', true)
  cancel.abort()
})

test('ACP adapter only advertises methods to company runs when a real runtime executor is supplied', async t => {
  const no = createCompanyResidentRuns({ executor: undefined })
  assert.deepEqual(no.methods, [])
  const home = mkdtempSync(join(tmpdir(), 'lx-acp-run2-')), work = realpathSync(mkdtempSync(join(tmpdir(), 'lx-acp-work2-')))
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }) })
  const keeper = createKeeper({ home, version: 'test', environment: async () => ({ PATH: process.env.PATH }), adapter: async () => assert.fail('no adapter wanted'),
    agents: () => [{ id: 'fake', name: 'Fake', command: process.execPath, args: [FAKE], modes: { read: 'default' } }] })
  t.after(() => keeper.close())
  const executor = createAcpRunExecutor({ runtime: (request, signal) => keeper.handle(request.action, request, signal), deviceId: 'device' })
  const runs = createCompanyResidentRuns({ executor, target: { deviceId: 'device', ownerUserId: 'owner' }, file: join(home, 'fences.sqlite'), resolveCurrent: async () => { throw new Error('not used') } })
  assert.deepEqual([...runs.methods].sort(), ['linxiq/companyRunStart', 'linxiq/companyRunStop'])
})

test('company run controller can drive a real ACP session through the adapter and receive its final update', async t => {
  const home = mkdtempSync(join(tmpdir(), 'lx-acp-e2e-')), work = realpathSync(mkdtempSync(join(tmpdir(), 'lx-acp-e2e-work-')))
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }) })
  const keeper = createKeeper({ home, version: 'test', environment: async () => ({ PATH: process.env.PATH }), adapter: async () => assert.fail('no adapter wanted'),
    agents: () => [{ id: 'fake', name: 'Fake', command: process.execPath, args: [FAKE], modes: { read: 'default' } }] })
  t.after(() => keeper.close())
  const executor = createAcpRunExecutor({ runtime: (request, signal) => keeper.handle(request.action, request, signal), deviceId: 'fixture-target' })
  const reports = [], life = new AbortController()
  const target = { deviceId: 'fixture-target', ownerUserId: 'fixture-owner' }
  const refs = { companyId: '11111111-1111-4111-8111-111111111111', serviceId: 'fixture-service', taskId: 'LX-9', runId: 'rabc9', lease: 1,
    endpointId: 'fixture-endpoint', expectedDeviceId: 'fixture-target', memberId: 'fixture-member', round: 1, dispatcherMemberId: null, taskSource: 'web' }
  const grantId = 'fixture-grant'
  const identity = { companyId: refs.companyId, serviceId: refs.serviceId, residentUserId: 'fixture-owner', residentDeviceId: 'fixture-resident',
    targetUserId: 'fixture-owner', targetDeviceId: 'fixture-target', signal: life.signal, async rpc(method, body, signal) {
      if (method === 'linxiq/companyRunLease') return { valid: true, validUntil: body.validUntil }
      if (method === 'linxiq/companyRunReport') { reports.push(body.update); return {} }
      if (method === 'linxiq/companyRunCheck') return { active: true }
      throw new Error(`unexpected ACP run RPC ${method}`)
    } }
  const stat = statSync(work, { bigint: true })
  const scope = { agent: 'fake', cwd: work, access: 'read' }
  const controller = createCompanyResidentRuns({ file: join(home, 'fences.sqlite'), target, executor, now: Date.now,
    resolveCurrent: async (r, a) => ({ binding: { ...r, ...a }, state: 'active', ownerApproved: true, deviceAccess: 'owned', grantId,
      notBefore: Date.now() - 1000, expiresAt: Date.now() + 900_000, scope }) })
  t.after(() => controller.close())
  const request = `run-start:${(await import('../products/linxiq-computer/company-resident-runs-state.js')).digestRun([refs.companyId, refs.serviceId, refs.runId, refs.lease])}`
  const permit = await controller.handle('linxiq/companyRunStart', { ...refs, op: 'authorize', requestId: request }, identity)
  assert.equal(permit.state, 'authorized')
  const started = await controller.handle('linxiq/companyRunStart', { ...refs, op: 'start', requestId: request, grantId: permit.grantId,
    validUntil: permit.validUntil, scope: permit.scope, kind: 'work', task: { id: 'LX-9', title: '合成 ACP 派活', number: 9 },
    prompt: 'say completed through ACP', limits: { ms: 20_000, steps: 8 } }, identity)
  assert.equal(started.state, 'running')
  for (let i = 0; i < 100 && !reports.some(update => update.state === 'ended'); i++) await new Promise(resolve => setTimeout(resolve, 50))
  const ended = reports.find(update => update.state === 'ended')
  assert.ok(ended, 'ACP 会话的最终回报应送交公司运行控制')
  assert.equal(ended.stop, 'end')
  assert.match(ended.reply, /completed through ACP/)
})

test('同一台电脑派活仍核验机主、在岗身份和租约，丢失终态回执重试，不重复启动', async t => {
  const {createCompanyRunChannel}=await import('../products/linxiq-computer/company-run-channel.js')
  const {digestRun}=await import('../products/linxiq-computer/company-resident-runs-state.js')
  const home=realpathSync(mkdtempSync(join(tmpdir(),'lx-local-run-'))),work=realpathSync(mkdtempSync(join(tmpdir(),'lx-local-cwd-')))
  const keeper=createKeeper({home,version:'test',environment:async()=>({PATH:process.env.PATH}),adapter:async()=>assert.fail('unexpected adapter'),agents:()=>[{id:'fake',name:'Fake',command:process.execPath,args:[FAKE],modes:{read:'default'}}]})
  let starts=0,checks=0,leases=0,proofs=0,badKey=false
  const reports=[],life=new AbortController(),target={deviceId:'same',ownerUserId:'owner'}
  const executor=createAcpRunExecutor({deviceId:'same',runtime:(request,signal)=>{if(request.action==='start')starts++;return keeper.handle(request.action,request,signal)}})
  const refs={companyId:'11111111-1111-4111-8111-111111111111',serviceId:'fixture-service',taskId:'LX-9',runId:'rabc9',lease:1,endpointId:'employee',expectedDeviceId:'same',memberId:'employee',round:1,dispatcherMemberId:null,taskSource:'web'}
  const scope={agent:'fake',cwd:work,access:'read'},device={id:'same',owner:'owner',key:'public'}
  const grant={id:'grant',source:device,target:device,company:refs.companyId,service:refs.serviceId,scope,enrolledAgent:refs.endpointId,notBefore:Date.now()-50,expiresAt:253402300799000}
  const channel=createCompanyRunChannel({target,executor,crypto:{},file:join(home,'fences.sqlite'),identity:()=>({deviceId:'same',publicKey:badKey?'wrong':'public'}),current:()=>true,lifetime:life.signal,residentReady:()=>true,
    call:async(path,p)=>{
      if(path.endsWith('authority')){proofs++;return {...grant,source:'same',target:'same',sourceUser:'owner',targetUser:'owner',deviceAccess:'owned',state:'active',ownerApproved:true}}
      if(p.op==='locate')return {grant}
      if(p.op==='retire')return {}
      assert.fail('same computer unexpectedly used relay: '+p.op)
    },residentCall:async(method,p)=>{
      if(method.endsWith('Check')){checks++;return {active:true}}
      if(method.endsWith('Lease')){leases++;return {valid:true,validUntil:p.validUntil}}
      if(method.endsWith('Report')){
        if(p.update.state==='ended'){reports.push(p.update);if(reports.length===1)throw new Error('lost acknowledgement')}
        return {}
      }
      assert.fail('unexpected reverse method')
    }})
  t.after(async()=>{await channel.close();await keeper.close();for(const d of [home,work])rmSync(d,{recursive:true,force:true})})
  const requestId='run-start:'+digestRun([refs.companyId,refs.serviceId,refs.runId,refs.lease])
  const invoke=extra=>channel.command('linxiq/companyRunStart',{...refs,requestId,...extra},life.signal)
  badKey=true;await assert.rejects(invoke({op:'authorize'}),{code:'PERMISSION_DENIED'});badKey=false
  const permit=await invoke({op:'authorize'})
  const begin=await invoke({op:'start',grantId:grant.id,validUntil:permit.validUntil,scope,kind:'work',task:{id:'LX-9',title:'同机核查',number:9},prompt:'say completed',limits:{ms:20000,steps:8}})
  assert.equal(begin.state,'running')
  for(let i=0;i<120&&reports.length<2;i++)await new Promise(resolve=>setTimeout(resolve,50))
  assert.equal(starts,1);assert.ok(leases>0&&proofs>0&&checks>0);assert.equal(reports.length,2);assert.deepEqual(reports[0],reports[1]);assert.equal(reports[1].stop,'end')
})
