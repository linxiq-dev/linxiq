import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {TaskCards} from '../products/linxiq-computer/task-cards.js'
import {TaskBoard} from '../products/linxiq-computer/task-board.js'
import {validateTree,taskTreeCatalog,indexTree} from '../products/linxiq-computer/task-tree.js'
const caller={deviceId:'assistant',connectionId:'peer1',operator:'assistant:one',assistant:'Codex',task:'素材归档'}
const tree={version:1,title:'处理同名文件',root:{type:'stack',id:'body',children:[
  {type:'checkbox',id:'all',props:{label:'应用到同组',value:false}},
  {type:'input',id:'name',props:{label:'备注'}},
  {type:'progress',id:'scan',props:{value:42}},
  ...['keep','skip'].map(action=>({type:'button',id:action,props:{action,label:action,group:'photo',params:{photo:17}}}))
]}}
async function push(store,args={tree},options={caller}){
 const p=store.call({id:'review',...args},options)
 const c=store.visible().find(c=>c.id==='review')
 if(c)store.painted(c.instance,c.token)
 const value=await p;return {...JSON.parse(value.text),invitation:value.taskView}
}
test('catalog → tree → business selection → patch → wait; no desktop takeover needed',async()=>{
 const s=new TaskCards()
 assert.equal(JSON.parse((await s.call({catalog:true},{caller})).text).components.checkbox.version,1)
 const initial=await push(s);assert.equal(initial.shown,true)
 let [card]=s.visible()
 const change=await s.interact(card.instance,{node:'all',token:card.token},'target')
 assert.equal(change.fields.all,true)
 const oldToken=card.token;card=s.visible()[0]
 await s.interact(card.instance,{node:'name',token:card.token,value:'保留原图'},'controller')
 const next=await push(s,{treePatch:{revision:1,changes:[{id:'scan',props:{value:90}}]}})
 assert.equal(next.revision,2);card=s.visible()[0];assert.equal(card.fields.name,'保留原图');assert.equal(card.fields.all,true)
 await assert.rejects(s.call({id:'review',treePatch:{revision:1,changes:[]}},{caller}),/版本/)
 await assert.rejects(s.interact(card.instance,{node:'keep',token:oldToken},'controller'),/已更新/)
 const waiting=s.call({id:'review',wait:5,after:0,waitFor:'keep'},{caller})
 const race=await Promise.allSettled(['keep','skip'].map(node=>s.interact(card.instance,{node,token:card.token},'controller')))
 assert.equal(race.filter(r=>r.status==='fulfilled').length,1)
 const event=JSON.parse((await waiting).text);assert.equal(event.action.params.photo,17);assert.equal(event.fields.all,true)
 assert.deepEqual(JSON.parse((await s.call({id:'review',wait:0,waitFor:'keep',after:0},{caller})).text),event)
 await assert.rejects(s.interact(card.instance,{node:'skip',token:s.visible()[0].token},'target'),/已经提交/)
 assert.equal(s.snapshot(card.instance,'wrong'),null)
 assert.equal(s.snapshot(card.instance,initial.invitation.ticket).events.length,3)
 await assert.rejects(s.call({id:'review',inspect:true},{caller:{...caller,operator:'other'}}),/没有/)
})
test('registry composes business widgets, DivKit literals, fallback; invalid patches are atomic',async()=>{
 const s=new TaskCards()
 const result=validateTree({version:1,title:'目录',definitions:{'business.row':{defaults:{title:'标题'},root:{type:'stack',children:[{type:'text',id:'title',props:{text:{param:'title'}}}]}}},root:{id:'row',type:'business.row',props:{title:'照片'}}})
 assert.equal(result.root.children[0].id,'row.title');assert.equal(result.root.children[0].props.text,'照片')
 assert.equal(validateTree({version:1,title:'测试',root:{type:'divkit',id:'dk',props:{div:{type:'container',items:[{type:'text',text:'同意',actions:[{url:'linxiq://card-action?name=agree'}]}]}}}}).root.children[0].props.action,'agree')
 assert.equal(validateTree({version:1,title:'旧设备',root:{type:'future',id:'unknown',fallback:{type:'text',props:{text:'兼容显示'}}}}).root.id,'unknown')
 await push(s)
 await assert.rejects(s.call({id:'review',treePatch:{revision:1,changes:[{id:'scan',props:{value:88}},{id:'missing',props:{}}]}},{caller}),/找不到/)
 assert.equal(s.visible()[0].tree.root.children[2].props.value,42)
 assert.throws(()=>validateTree({...tree,root:{id:'x',type:'image',props:{src:'javascript:alert(1)',alt:'test'}}}))
 assert.ok(taskTreeCatalog.components.timeline&&taskTreeCatalog.components.waveform)
})
test('workbench templates discovered by show_card can be edited, painted and updated',async()=>{
 const s=new TaskCards()
 const catalog=async query=>JSON.parse((await s.call({catalog:query},{caller})).text)
 const directory=await catalog(true)
 assert.ok(directory.slots.includes('workbench'))
 assert.equal(directory.components.JHeatmap.interaction,'display')
 assert.equal(directory.components.checkbox.interaction,'inline-field')
 assert.equal(directory.components.select.interaction,'workspace')
 const names=Object.keys(directory.workbenchTemplates)
 const {templates}=await catalog({templates:names})
 for(const name of names)assert.equal(validateTree(templates[name].tree).slot,'workbench')
 const batch=templates['batch-health'].tree
 batch.title='交付包转换'
 assert.equal((await push(s,{tree:batch})).slot,'workbench')
 const changes=[{id:'matrix',props:{data:[[{value:100},{value:77}],[{value:86},{value:12}]]}}]
 assert.equal((await push(s,{treePatch:{revision:1,changes}})).revision,2)
 const [card]=s.visible()
 assert.equal(indexTree(card.tree).get('matrix').props.data[1][0].value,86)
 assert.equal((await s.interact(card.instance,{node:'retry',token:card.token},'target')).action.name,'retry_failed')
 assert.throws(()=>validateTree({...batch,root:{id:'heatmap',type:'JHeatmap',props:{data:[[{value:1}],[]]}}}),/等长/)
 await assert.rejects(catalog({templates:['unknown']}),/未知工作台/)
})
test('the authenticated operator reattaches to journal and form state; close settles waiters',async()=>{
 const d=mkdtempSync(join(tmpdir(),'linxiq-tree-')),opts={file:join(d,'state.json'),scope:'account-one'}
 try{
  let s=new TaskCards(opts)
  const shown=await push(s);const c=s.visible()[0];await s.interact(c.instance,{node:'all',token:c.token},'target')
  s.detach('peer1');assert.deepEqual(s.visible(),[])
  s=new TaskCards(opts);assert.equal(s.visible().length,0)
  const got=JSON.parse((await s.call({id:'review',inspect:true},{caller:{...caller,connectionId:'peer2'}})).text)
  assert.equal(got.fields.all,true);assert.equal(got.instance,shown.invitation.instance)
  const wait=s.call({id:'review',after:1,wait:5},{caller});s.end(caller.operator);assert.equal(JSON.parse((await wait).text).closed,true)
  assert.equal(new TaskCards({...opts,scope:'different'}).cards.size,0)
 }finally{rmSync(d,{recursive:true,force:true})}
})
test('master workspace is grouped per Agent; a read URL cannot submit a human choice',async()=>{
 const s=new TaskCards();const c=await push(s);let interactive
 const board=new TaskBoard({page:async()=>'<main>任务</main>',localState:async()=>[],localAction:()=>assert.fail(),view:()=>{},launch:url=>{interactive=url},
 remote:async (device,params)=>params.mode==='snapshot'?{cards:params.items.map(r=>s.snapshot(r.instance,r.ticket)).filter(Boolean)}:s.interact(params.instance,params.event,'controller')})
 try{
 const link=await board.offer('A',c.invitation,'first')
 const poll=await(await fetch(link.url+'state')).json()
 assert.equal(poll.interactive,false);assert.equal(poll.devices[0].cards[0].id,'review')
 assert.equal((await(await fetch((await board.url('other'))+'state')).json()).devices.length,0)
 const card=s.visible()[0],body=JSON.stringify({instance:card.instance,event:{node:'keep',token:card.token}})
 assert.equal((await fetch(link.url+'action',{method:'POST',headers:{origin:new URL(link.url).origin},body})).status,403)
 assert.equal((await fetch(interactive+'action',{method:'POST',headers:{origin:'http://wrong'},body})).status,403)
 assert.equal((await fetch(interactive+'action',{method:'POST',headers:{origin:new URL(interactive).origin},body})).status,200)
 assert.equal(s.visible()[0].seq,1)
 }finally{board.close()}
})
