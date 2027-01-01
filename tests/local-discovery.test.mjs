import test from 'node:test'
import assert from 'node:assert/strict'
import { localDiscoveryId, hasLocalDirectoryRow } from '../products/linxiq-computer/local-discovery.js'
test('local schema discovery requires exact approved owner and actual controller identity', () => {
  const host={deviceId:'host',endpointId:'host',account:'qa@example.test',authorized:true,online:true}
  const client={deviceId:'controller',identityReady:true,signedIn:true,serverUrl:'https://local.test'}
  const checked=[]
  const options={hostId:'host',settings:{server:'https://local.test/',account:'QA@example.test'},runtime:{
    hostStatus:()=>host,currentIdentity:()=>({deviceId:'host'}),
  },link:{status:()=>client},control:{paused:false,check:peer=>checked.push(peer.deviceId)}}
  assert.equal(localDiscoveryId(options),'host')
  assert.deepEqual(checked,['controller'])
  for(const [key,value] of [['authorized',false],['online',false],['accountRequired',true],['deviceId','other'],['endpointId','other'],['account','other@example.test']]){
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
})
