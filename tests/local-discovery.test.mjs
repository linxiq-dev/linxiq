import test from 'node:test'
import assert from 'node:assert/strict'
import { localDiscoveryId, hasLocalDirectoryRow, admitLocalSchema } from '../products/linxiq-computer/local-discovery.js'
test('local schema discovery requires exact approved owner and actual controller identity', () => {
  const host={deviceId:'host',endpointId:'host',account:'qa@example.test',authorized:true,online:true}
  const client={deviceId:'controller',identityReady:true,signedIn:true,serverUrl:'https://local.test'}
  const checked=[]
  const options={hostId:'host',settings:{server:'https://local.test/',account:'QA@example.test'},runtime:{
    hostStatus:()=>host,currentIdentity:()=>({deviceId:'host'}),
  },link:{status:()=>client},control:{paused:false,check:peer=>checked.push(peer.deviceId)}}
  assert.equal(localDiscoveryId(options),'host')
  assert.deepEqual(checked,['controller'])
  for(const [key,value] of [['authorized',false],['online',false],['accountRequired',true],['deviceId',''],['endpointId','other'],['account','other@example.test']]){
    const previous=host[key];host[key]=value;assert.equal(localDiscoveryId(options),undefined,key);host[key]=previous
  }
  for(const [key,value] of [['signedIn',false],['identityReady',false],['deviceId',undefined],['account','other@example.test'],['serverUrl','https://other.test']]){
    const previous=client[key];client[key]=value;assert.equal(localDiscoveryId(options),undefined,key);client[key]=previous
  }
  assert.equal(localDiscoveryId({...options,busy:true}),undefined)
  assert.equal(localDiscoveryId({...options,guest:true}),undefined)
  assert.equal(localDiscoveryId({...options,control:{paused:true,check:()=>{throw Error('must not call')}}}),undefined)
  assert.equal(localDiscoveryId({...options,control:{check:peer=>{assert.equal(peer.deviceId,'controller');throw Error('owner blocked')}}}),undefined)
  assert.equal(localDiscoveryId({...options,hostId:'other'}),undefined)
  assert.equal(localDiscoveryId({...options,settings:{...options.settings,pendingLogout:true}}),undefined)
})

test('local schema direct path must be present in controller directory; grants and offline rows are excluded', () => {
  const row={deviceId:'host',name:'same',online:true}
  assert.equal(hasLocalDirectoryRow([row],'host'),true)
  assert.equal(hasLocalDirectoryRow([{...row,deviceId:'remote'}],'host'),false)
  for (const value of [{online:false},{organizationShare:{}},{assistGrant:{}},{harnessVersion:'1'}]) {
    assert.equal(hasLocalDirectoryRow([{...row,...value}],'host'),false)
  }
  assert.equal(hasLocalDirectoryRow(null,'host'),false)
  assert.equal(hasLocalDirectoryRow([{...row,endpointId:'other'}],'host'),false)
})


test('authoritative canonical self alias requires exact enrolled endpoint in the directory', () => {
  const host={deviceId:'canonical',endpointId:'host',account:'qa@example.test',authorized:true,online:true}
  const options={hostId:'host',settings:{server:'https://local.test/',account:host.account},
    runtime:{hostStatus:()=>host,currentIdentity:()=>({deviceId:'host'})},
    link:{status:()=>({deviceId:'controller',identityReady:true,signedIn:true,serverUrl:'https://local.test'})},control:{check(){}}}
  assert.equal(localDiscoveryId(options),'canonical')
  assert.equal(hasLocalDirectoryRow([{deviceId:'canonical',endpointId:'host',online:true}],'canonical','host'),true)
  assert.equal(hasLocalDirectoryRow([{deviceId:'canonical',endpointId:'other',online:true}],'canonical','host'),false)
  assert.equal(hasLocalDirectoryRow([{deviceId:'canonical',online:true}],'canonical','host'),false)
  host.endpointId='another'
  assert.equal(localDiscoveryId(options),undefined)
})

test('background self schema lookup fails closed instead of consuming a self channel on directory race', async () => {
  let current='host', lookups=0
  const request={deviceId:'host',current:()=>current,endpointId:'host',background:true,
    listed:async()=>{lookups++; throw Object.assign(Error('directory invalidated'),{code:'DIRECTORY_INVALIDATED'})}}
  let remote=0
  const classify=async opts=>{if (!(await admitLocalSchema(opts))) remote++}
  await assert.rejects(classify(request),{code:'LOCAL_SCHEMA_UNAVAILABLE'})
  assert.equal(remote,0)
  await classify({...request,deviceId:'nonlocal'})
  assert.equal(remote,1)
  assert.equal(lookups,1)
  await classify({...request,background:false})
  assert.equal(remote,2,'foreground still uses authoritative remote fallback')
  assert.equal(await admitLocalSchema({...request,listed:async()=>[{deviceId:'host',online:true}]}),true)
  await assert.rejects(admitLocalSchema({...request,currentEndpoint:()=> 'replaced-endpoint',listed:async()=>[{deviceId:'host',online:true}]}),{code:'LOCAL_SCHEMA_UNAVAILABLE'})
  await assert.rejects(admitLocalSchema({...request,listed:async()=>{current='new-host';return [{deviceId:'host',online:true}]}}),{code:'LOCAL_SCHEMA_UNAVAILABLE'})
})
