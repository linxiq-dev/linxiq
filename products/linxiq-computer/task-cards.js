import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { discoverTree, taskTreeCatalog, treeRegistry, validateTree, patchTree, indexTree, defaults, fieldValue } from './task-tree.js'

const GRACE = 120000, MAX_TOTAL = 768 * 1024
const address = (caller,id) => JSON.stringify([caller?.deviceId??'local',caller?.operator??caller?.connectionId??'local',id])
const ownerOf = caller => address(caller,'')
const group = n => n.props.group || n.id
const groupSignature = (nodes,k) => JSON.stringify([...nodes.values()].filter(n=>n.type==='button'&&group(n)===k).map(n=>[n.id,n.props.label,n.props.action,n.props.params]))
const json = data => ({text:JSON.stringify(data)})
function publicCard(c){
  const {id,instance,task,device,origin,tree,fields,used,revision,token,seq,detached}=c
  return {id,instance,task,device,origin,tree,fields,used,revision,token,seq,detached:Boolean(detached)}
}

// The target owns both form values and the ordered action journal. A view never commits
// a decision locally. Card identity survives patches; render tokens fence stale clicks.
export class TaskCards {
  constructor({file,scope,device,windows=true,checkGrant,openLocal}={}){
    this.file=file;this.scope=scope;this.device=device;this.windows=windows
    this.checkGrant=checkGrant;this.openLocal=openLocal
    this.cards=new Map();this.waiters=new Map();this.frames=new Map()
    if(file)try{
      const saved=JSON.parse(readFileSync(file,'utf8'))
      if(saved.scope===scope)for(const [key,c] of saved.cards){
        if(c.expires>Date.now()&&(!c.detached||c.detached>Date.now()))this.cards.set(key,{...c,detached:Math.min(c.detached||Infinity,Date.now()+GRACE)})
      }
    }catch(error){if(error.code!=='ENOENT')throw error}
    this.scheduleExpiry()
  }
  scheduleExpiry(){
    clearTimeout(this.expiryTimer)
    if(!this.cards.size)return
    const next=Math.min(...[...this.cards.values()].map(c=>Math.min(c.expires,c.detached||Infinity)))
    this.expiryTimer=setTimeout(()=>this.purge(),Math.max(1,next-Date.now()));this.expiryTimer.unref?.()
  }
  persist(next){
    if(this.file)writeFileAtomic(this.file,JSON.stringify({scope:this.scope,cards:[...next]}))
    this.cards=next;this.scheduleExpiry()
  }
  put(k,c){const next=new Map(this.cards);next.set(k,c);this.persist(next);this.notify(k)}
  drop(k,reason){
    if(!this.cards.has(k))return
    const instance=this.cards.get(k).instance
    const next=new Map(this.cards);next.delete(k);this.persist(next);this.frames.delete(instance)
    this.notify(k,reason)
  }
  purge(){for(const [key,c] of this.cards)if(c.expires<=Date.now()||(c.detached&&c.detached<=Date.now()))this.drop(key,'expired')}
  clear(reason){for(const key of [...this.cards.keys()])this.drop(key,reason)}
  detach(connectionId){
    for(const [k,c] of this.cards)if(c.connectionId===connectionId&&!c.detached)this.put(k,{...c,detached:Date.now()+GRACE})
  }
  end(operator){for(const [k,c] of this.cards)if(c.operator===operator)this.drop(k,'operator-ended')}
  notify(k,reason){for(const fn of [...(this.waiters.get(k)??[])])fn(reason)}
  wait(k,read,ms,signal){
    signal?.throwIfAborted()
    const now=read();if(now!==undefined||ms<=0)return Promise.resolve(now)
    return new Promise((resolve,reject)=>{
      const set=this.waiters.get(k)??new Set();this.waiters.set(k,set)
      const finish=(value,error)=>{clearTimeout(timer);set.delete(check);if(!set.size)this.waiters.delete(k);signal?.removeEventListener('abort',abort);if(error)reject(error);else resolve(value)}
      const check=reason=>{try{const value=reason?{closed:true,closedBy:reason}:read();if(value!==undefined)finish(value)}catch(error){finish(null,error)}}
      const abort=()=>finish(null,signal.reason??Error('Cancelled'))
      const timer=setTimeout(()=>finish(undefined),ms);timer.unref?.();set.add(check)
      signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort()
    })
  }
  visible(){this.purge();return [...this.cards.values()].filter(c=>!c.detached).map(publicCard)}
  has(caller,id){return this.cards.has(address(caller,id))}
  async call(args,{caller,signal,requestId}={}){
    this.purge()
    const owner=ownerOf(caller),id=args.id
    if([args.catalog,args.inspect,args.close,args.tree!==undefined,args.treePatch!==undefined].filter(Boolean).length>1)throw Error('一次调用只指定一个任务卡操作')
    if(args.catalog)return json(discoverTree(args.catalog,this.windows?['hud','workspace']:['workspace']))
    if(args.inspect&&!id){
      const list=[...this.cards.values()].filter(c=>c.owner===owner)
      return json({cards:list.map(c=>({id:c.id,title:c.tree.title,slot:c.tree.slot,revision:c.revision,seq:c.seq}))})
    }
    if(typeof id!=='string'||!id.trim()||id.length>128)throw Error('任务卡需要稳定的 id')
    const k=address(caller,id);let c=this.cards.get(k)
    if(c&&(c.detached||c.connectionId!==caller?.connectionId)){c={...c,detached:0,connectionId:caller?.connectionId};this.put(k,c)}
    if(args.close){this.drop(k,'agent');return json({id,closed:!!c})}
    if(args.inspect){if(!c)throw Error('没有这张任务卡');return {...json({...publicCard(c),events:c.events}),taskView:{ticket:c.ticket,id,instance:c.instance}}}
    if(args.tree!==undefined||args.treePatch!==undefined){
      if((args.tree!==undefined&&args.treePatch!==undefined)||args.card!==undefined||args.component!==undefined||args.patch!==undefined)throw Error('每次只能发布一种内容或补丁')
      if(!c&&args.treePatch!==undefined)throw Error('没有可修改的任务卡')
      if(!c&&this.cards.size>=taskTreeCatalog.limits.cards)throw Error('任务卡已满，请关闭已完成的卡片')
      const replay=requestId&&c?.requests?.includes(requestId)
      if(!replay){
        const tree=args.treePatch===undefined?validateTree(args.tree):patchTree(c.tree,args.treePatch,c.revision)
        const size=Buffer.byteLength(JSON.stringify(tree))
        if([...this.cards.values()].reduce((sum,v)=>sum+(v===c?0:v.size),size)>MAX_TOTAL)throw Error('设备上的任务 UI 内容过大，请缩小预览或关闭旧卡片')
        const nodes=indexTree(tree),prior=c&&indexTree(c.tree),fields=defaults(tree,c?.fields),used=(c?.used??[]).filter(g=>groupSignature(nodes,g)===groupSignature(prior,g))
        const seconds=args.dismissAfter
        if(seconds!==undefined&&(!Number.isFinite(seconds)||seconds<0||seconds>86400))throw Error('dismissAfter 需要 0 至 86400 秒')
        c={...c,id,owner,device:this.device?.()??'本机',origin:caller?.assistant||caller?.name||'Agent',task:caller?.task||c?.task||tree.title,
          sender:caller?.deviceId,operator:caller?.operator,connectionId:caller?.connectionId,instance:c?.instance??randomUUID(),ticket:c?.ticket??randomUUID(),
          tree,size,fields,used,events:c?.events??[],seq:c?.seq??0,read:c?.read??0,revision:(c?.revision??0)+1,token:randomUUID(),
          expires:seconds===undefined&&c?c.expires:Date.now()+(seconds||86400)*1000,detached:0,requests:requestId?[...(c?.requests??[]).slice(-31),requestId]:(c?.requests??[])}
        this.put(k,c)
      }
      const token=c.token,revision=c.revision
      if(!this.windows&&this.openLocal&&revision===1&&!replay)await this.openLocal(c.instance)
      const drawn=await this.wait(k,()=>this.frames.get(c.instance)?.token===token?true:this.cards.get(k)?.token!==token?false:undefined,3000,signal)
      const result={id,published:true,shown:drawn===true,slot:c.tree.slot,revision,seq:c.seq,surface:drawn===true?this.frames.get(c.instance).surface:(this.windows?'hud':'workspace')}
      if(args.wait>0)Object.assign(result,await this.waitAction(k,args,signal))
      return {...json(result),taskView:{id,ticket:c.ticket,instance:c.instance}}
    }
    if(!c)throw Error('任务卡不存在或已结束')
    if(args.wait===undefined)throw Error('请选择 tree、treePatch、inspect、wait 或 close')
    return json({id,...await this.waitAction(k,args,signal)})
  }
  async waitAction(k,args,signal){
    const c=this.cards.get(k),after=args.after??c.read
    if(!Number.isSafeInteger(after)||after<0||!Number.isFinite(args.wait)||args.wait<0||args.wait>600)throw Error('wait 或 after 无效')
    const result=await this.wait(k,()=>{
      const current=this.cards.get(k);if(!current)return {closed:true}
      if(current.events.length&&after<current.events[0].seq-1)throw Error('事件游标已过期，请 inspect 并读取最新状态')
      return current.events.find(e=>e.seq>after&&(!args.waitFor||e.action.name===args.waitFor))
    },args.wait*1000,signal)
    if(result?.seq){const latest=this.cards.get(k);if(latest&&result.seq>latest.read)this.put(k,{...latest,read:result.seq})}
    return result??{timeout:true,seq:this.cards.get(k)?.seq??after}
  }
  entry(instance){return [...this.cards.entries()].find(([,c])=>c.instance===instance)}
  painted(instance,token,surface='hud'){
    const entry=this.entry(instance);if(!entry||entry[1].token!==token)return false
    this.frames.set(instance,{token,surface});this.notify(entry[0]);return true
  }
  async interact(instance,event,side){
    this.purge()
    const entry=this.entry(instance);if(!entry)throw Error('任务卡已关闭')
    const [k,original]=entry
    await this.checkGrant?.(original.sender)
    const c=this.cards.get(k)
    if(!c||c.detached||event.token!==c.token)throw Error('界面已更新，请按当前内容操作')
    const n=indexTree(c.tree).get(event.node)
    if(!n||n.props.disabled)throw Error('控件当前不可操作')
    const next={...c,fields:{...c.fields},used:[...c.used],token:randomUUID(),seq:c.seq+1}
    let name,params
    if(treeRegistry[n.type].field){
      const value=n.type==='checkbox'&&event.value===undefined?!c.fields[n.id]:event.value
      next.fields[n.id]=fieldValue(n,value);name='change';params={field:n.id,value}
    }else if(n.type==='button'){
      if(!n.props.repeatable&&c.used.includes(group(n)))throw Error('这个选择已经提交')
      if(!n.props.repeatable)next.used.push(group(n))
      name=n.props.action;params=n.props.params??{}
    }else throw Error('展示组件不接收动作')
    const result={seq:next.seq,id:c.id,device:c.device,task:c.task,revision:c.revision,nodeId:n.id,side,action:{name,params},fields:next.fields}
    next.events=[...c.events.slice(-63),result];this.put(k,next);return result
  }
  snapshot(instance,ticket){
    this.purge();const c=this.entry(instance)?.[1];if(!c||c.ticket!==ticket)return null
    return {...publicCard(c),events:c.events.slice(-8)}
  }
}
