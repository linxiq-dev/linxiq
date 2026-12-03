import { workbenchTemplates } from './hud-workbench-templates.js'

// The wire vocabulary and its catalogue come from the same registry. New renderers register
// their props here and their view in hud/task-tree.jsx; agents only send data.
const str = (maxLength = 240) => ({ type: 'string', maxLength })
const num = (minimum, maximum) => ({ type: 'number', minimum, maximum })
const flag = { type: 'boolean' }
const choices = (...values) => ({ enum: values })
const list = (items, maxItems = 48) => ({ type: 'array', items, maxItems })
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
const key = { ...str(64), pattern: '^[a-zA-Z][a-zA-Z0-9_.:-]{0,63}$' }
const label = str(120), detail = str(2000)
const media = kind => ({...str(196608),pattern:kind==='image'?'^(https://[^ ]+|data:image/(png|jpeg|webp);base64,[a-zA-Z0-9+/]+={0,2})$':'^(https://[^ ]+|data:video/(mp4|webm);base64,[a-zA-Z0-9+/]+={0,2})$'})
const tint = choices('active','success','warning','error')
const params = { type: 'object', maxProperties: 16, additionalProperties: { type: ['string','number','boolean'], maxLength: 240 } }
const entry = (description, properties, required = [], children = false, field) =>
  ({ version: 1, description, props: obj(properties, required), children, ...(field ? { field } : {}) })
const color = choices('cyan','blue','amber','red','green','ghost','white')
const state = choices('idle','active','processing','warning','error','success')
const frame = choices('CornerBracket','Notched','SideRail','GlowBorder','PartialBorder','DangerPulse','Hexagonal','Radar','DoubleFrame')
const orientation = choices('horizontal','vertical')
const scalar = num(-1e12,1e12)
const chartData = list(obj({label,value:scalar},['label','value']),96)
const chartAxes = {showGrid:flag,showAxisLabels:flag,gridLines:num(1,12)}
const activity = obj({id:key,time:label,level:choices('active','warning','error','success','info'),message:str(400),source:label},['id','message'])
const heatmapCell = obj({value:num(0,100),label:str(12)},['value'])
export const treeRegistry = {
  stack: entry('纵向布局', {}, [], true), row: entry('换行横排', {}, [], true),
  grid: entry('自适应网格', { columns: choices(1,2,3,4) }, [], true),
  list: entry('有序列表', {}, [], true), section: entry('带标题的分区', { title: label }, ['title'], true),
  heading: entry('标题', { text: label }, ['text']), text: entry('正文', { text: detail }, ['text']),
  item: entry('键值行', { label, value: str(400) }, ['label','value']),
  status: entry('状态标签', { label, state: tint }, ['label']), notice: entry('提示', { title: label, detail, state: tint }, ['title']),
  progress: entry('进度', { label, value: num(0,100), variant: choices('bar','ticks') }, ['value']),
  divider: entry('分隔线', {}),
  image: entry('图片预览', { alt: label, src:media('image') }, ['alt','src']),
  clip: entry('视频片段，点预览在任务工作区播放', { label, src:media('video'), poster:media('image') }, ['label','src']),
  divkit: entry('内嵌 DivKit 的 container、text、image、separator、input 和业务动作', { div:{type:'object'} }, ['div']),
  diff: entry('两版文字对比', { before: detail, after: detail }, ['before','after']),
  waveform: entry('实际采样的波形', { label, samples: list(num(-1,1),256) }, ['samples']),
  timeline: entry('时间线片段', { segments:list(obj({ label, start:num(0,86400), end:num(0,86400) },['label','start','end'])) }, ['segments']),
  sparkline: entry('趋势线', { label, values:list(num(-1e12,1e12),128) }, ['values']),
  gauge: entry('仪表', { label, value:num(0,100) }, ['value']),
  button: entry('业务动作。相同 group 的一次性选择互斥', { label, action:key, params, group:key, repeatable:flag, disabled:flag, primary:flag }, ['label','action']),
  checkbox: entry('复选框', { label, value:flag, disabled:flag }, ['label'], false, 'boolean'),
  select: entry('单选', { label, options:list(str(80),16), value:str(80), disabled:flag }, ['label','options'], false,'option'),
  input: entry('文本输入', { label, value:str(1000), placeholder:label, disabled:flag }, ['label'],false,'text'),
  JHudFrame: entry('Jarvis 仪表框', {color,systemLabel:label,showTop:flag,showBottom:flag,showDots:flag,showLive:flag,showWaveform:flag,showTicks:flag,showRec:flag}, [], true),
  JHudFrameCard: entry('Jarvis 边框面板', {title:label,frameStyle:choices('Alpha','Beta','Gamma','Delta'),color,showStatusDot:flag}, [], true),
  JCard: entry('Jarvis 通用容器', {cardStyle:frame,color,header:label,footer:label}, [], true),
  JFormField: entry('字段分组与校验提示', {label,error:label,hint:label,required:flag}, [], true),
  JSpinner: entry('加载指示', {color,label,showLabel:flag}),
  JBadge: entry('Jarvis 徽章', {text:label,color,shape:choices('angular','hex','diamond','pill'),blink:flag,showDot:flag}, ['text']),
  JHudLabel: entry('仪表标签', {text:label,subText:label,value:label,color,variant:choices('chip','callout','circuit','badge','panel'),showDot:flag,showLine:flag}, ['text']),
  JStatCard: entry('指标卡与明细', {title:label,value:label,sub:label,state,badge:label,badgeColor:color,color,cardStyle:frame,barValue:num(0,100),showStatusDot:flag,dataRows:list(obj({label,value:label,barPercent:num(0,100)},['label','value']))}, ['title','value'], true),
  JDataRow: entry('带状态或进度刻度的键值行', {label,value:str(400),barPercent:num(0,100),state}, ['label','value']),
  JActivityFeed: entry('最近的任务里程碑，按时间顺序输入', {items:list(activity,48),maxRows:choices(3,4,5,6,7,8),showTime:flag,showSource:flag}, ['items']),
  JHeatmap: entry('任务矩阵，值域 0–100，行列规则排列', {data:list(list(heatmapCell,12),8),color:choices('cyan','amber','green','red'),showValue:flag,title:label}, ['data']),
  JArcMeter: entry('弧形表', {level:num(0,100),totalArcs:num(1,40),color,orientation,showLabel:flag,label,showValue:flag}, ['level']),
  JWaveform: entry('动态声纹指示', {barCount:num(1,96),color,active:flag}),
  JOrb: entry('Jarvis 状态球', {systemName:label,color,state,listening:flag}),
  JProgress: entry('Jarvis 进度条', {value:num(0,100),label,state,variant:choices('bar','ticks'),indeterminate:flag,showPercent:flag,total:num(1,100)}),
  JSparkline: entry('趋势线', {data:list(scalar,128),showArea:flag,showTrend:flag,trend:choices('auto','up','down','flat')}, ['data']),
  JBarChart: entry('柱状图', {data:chartData,orientation,showValues:flag,...chartAxes}, ['data']),
  JLineChart: entry('折线图', {data:chartData,showArea:flag,showDots:flag,...chartAxes}, ['data']),
  JDonutChart: entry('环形占比', {data:list(obj({label,value:num(0,1e12)},['label','value'])),centerValue:label,centerLabel:label,showLegend:flag,thickness:num(1,32)}, ['data']),
  JGaugeChart: entry('刻度仪表盘', {value:scalar,min:scalar,max:scalar,label,displayValue:label,showNeedle:flag,showTicks:flag,showMinMax:flag,ticks:num(1,32)}, ['value']),
  JRadarChart: entry('雷达图', {axes:list(obj({label,value:num(0,1e12),max:num(1,1e12)},['label','value']),24),rings:num(1,12),showLabels:flag}, ['axes']),
  JTable: entry('表格', {columns:list(obj({key,label,align:choices('left','center','right'),isBadge:flag},['key','label']),16),rows:list(params,48),showFooter:flag,footerLabel:label,stateColumn:key}, ['columns','rows']),
}
export const taskTreeCatalog = {
  protocol: 'linxiq.task-ui', version: 1, slots: ['panel','progress','workbench'],
  components: treeRegistry, formats:['jarvis.tree','divkit.card'],
  templates:'tree.definitions 可注册 business.* 组合组件，用 {param:"参数名"} 绑定属性。inspect 可查看展开后的节点 id。',
  workbenchTemplates: Object.fromEntries(Object.entries(workbenchTemplates).map(([name,value])=>[name,value.description])),
  limits:{ nodes:96, depth:10, bytes:196608, cards:12 },
  example:{id:'archive',tree:{version:1,title:'素材归档',root:{id:'body',type:'stack',children:[
    {id:'all',type:'checkbox',props:{label:'应用到同组文件',value:true}},
    {id:'keep',type:'button',props:{label:'保留两份',action:'keep',params:{file:'海岸_01.jpg'}}}]}}}
}
function interactionFor(type) {
  if (type === 'button') return 'action'
  if (type === 'checkbox') return 'inline-field'
  if (['input','select','clip'].includes(type)) return 'workspace'
  if (type === 'divkit') return 'translated'
  return 'display'
}
export function discoverTree(query, surfaces) {
  if (only(query, ['templates']) && Array.isArray(query.templates) && query.templates.length) {
    if (query.templates.length > 8 || query.templates.some(name => typeof name !== 'string' || !Object.hasOwn(workbenchTemplates,name))) {
      throw Error('未知工作台模板，请先查询 catalog:true')
    }
    const templates = Object.fromEntries(query.templates.map(name=>[name,structuredClone(workbenchTemplates[name])]))
    return { protocol: taskTreeCatalog.protocol, version: taskTreeCatalog.version, surfaces, templates }
  }
  let components
  if (query === true) {
    components = Object.fromEntries(Object.entries(treeRegistry).map(([type,d]) =>
      [type,{version:d.version,description:d.description,required:d.props.required,children:d.children,interaction:interactionFor(type)}]))
  } else {
    if (!only(query,['types']) || !Array.isArray(query.types) || !query.types.length || query.types.length>48)
      throw Error('catalog 使用 true 查询索引、{types:["button"]} 查询属性或 {templates:["task-overview"]} 查询模板')
    components = Object.fromEntries(query.types.map(type=>{
      if (typeof type !== 'string' || !Object.hasOwn(treeRegistry,type)) throw Error('未注册组件，请先用 catalog:true 查询')
      return [type,{...treeRegistry[type],interaction:interactionFor(type)}]
    }))
  }
  return {...taskTreeCatalog,components,surfaces,details:{catalog:{types:['button','JBarChart']},templateQuery:{catalog:{templates:['task-overview','file-review']}}}}
}
export const treeArguments = {
  catalog:{anyOf:[{type:'boolean'},obj({types:list(key,48)},['types']),obj({templates:list(key,8)},['templates'])],description:'true 查询目录，{types:["button","JBarChart"]} 查询属性，{templates:["task-overview"]} 获取可编辑工作台模板'},
  tree:{type:['object','string'],description:'任务卡 {version:1,title,slot?:panel|progress|workbench,root:{id,type,version?:1,props?,children?,fallback?}}。节点 id 在卡内唯一，用 catalog 查询目录。'},
  treePatch:{type:['object','string'],description:'局部修改 {revision,changes:[{id,props}|{id,replace:<node>}]}; revision 来自上一回执或 inspect'},
  inspect:{type:'boolean',description:'读取自己的任务卡、字段、事件游标和当前 revision。省略 id 读取本设备本会话的卡片'},
  waitFor:{type:'string',description:'wait 时只返回指定的业务动作名（字段修改为 change）'},
}
export function decode(value){return typeof value==='string'?JSON.parse(value):value}
function check(schema,value,path){
  const bad=()=>{throw new Error(path+' 不符合组件目录')};
  if(schema.enum){if(!schema.enum.includes(value))bad();return}
  const kind=Array.isArray(value)?'array':value===null?'null':typeof value
  if(!(Array.isArray(schema.type)?schema.type:[schema.type]).includes(kind))bad()
  if(kind==='string'&&(value.length>(schema.maxLength??Infinity)||(schema.pattern&&!new RegExp(schema.pattern).test(value))))bad()
  if(kind==='number'&&(!Number.isFinite(value)||value<(schema.minimum??-Infinity)||value>(schema.maximum??Infinity)))bad()
  if(kind==='array'){if(value.length>schema.maxItems)bad();for(const v of value)check(schema.items,v,path+'[]')}
  if(kind==='object'){
    if(Object.keys(value).length>(schema.maxProperties??Infinity))bad()
    for(const k of schema.required??[])if(!Object.hasOwn(value,k))bad()
    for(const [k,v] of Object.entries(value)){
      if(['__proto__','constructor','prototype'].includes(k))bad()
      const sub=Object.hasOwn(schema.properties??{},k)?schema.properties[k]:schema.additionalProperties
      if(!sub)bad();check(sub,v,path+'.'+k)
    }
  }
}
function only(o,keys){return o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).every(k=>keys.includes(k))}
function divNode(div,id,depth=0,budget={left:96}){
  if(depth>10||--budget.left<0||!div||typeof div!=='object')throw Error('嵌入的 DivKit 子树超出限制')
  const text=div.text??''
  if(div.type==='container'){
    if(!Array.isArray(div.items))throw Error('DivKit container 需要 items')
    return {id,type:div.orientation==='horizontal'?'row':'stack',children:div.items.map((ch,i)=>divNode(ch,id+'.'+(ch.id??i),depth+1,budget))}
  }
  if(div.type==='text'&&div.actions?.length){
    if(div.actions.length!==1)throw Error('每个 DivKit 按钮需要一个动作')
    const u=new URL(div.actions[0].url)
    if(u.protocol!=='linxiq:'||u.hostname!=='card-action')throw Error('嵌入按钮需要 linxiq://card-action')
    const {name,...params}=Object.fromEntries(u.searchParams)
    return {type:'button',id,props:{label:text,action:name,params}}
  }
  if(div.type==='text')return {type:'text',id,props:{text}}
  if(div.type==='image')return {type:'image',id,props:{src:div.image_url,alt:div.accessibility?.description??'图片'}}
  if(div.type==='separator')return {type:'divider',id}
  if(div.type==='input'&&div.keyboard_type!=='password')return {type:'input',id,props:{label:div.hint_text??'输入',value:div.text??''}}
  throw Error('未注册的内嵌 DivKit 类型 '+div.type+'，可使用独立 card 或 fallback')
}
function instantiate(def,n){
  const defaults=def.defaults??{},args={...defaults,...n.props}
  if(Object.keys(args).some(k=>!Object.hasOwn(defaults,k)))throw Error('业务组件参数未注册')
  function bind(v){
    if(Array.isArray(v))return v.map(bind)
    if(v&&typeof v==='object'){
      if(only(v,['param'])&&Object.hasOwn(v,'param')){
        if(!Object.hasOwn(args,v.param))throw Error('业务组件缺少参数 '+v.param)
        return args[v.param]
      }
      return Object.fromEntries(Object.entries(v).map(([k,val])=>[k,bind(val)]))
    }
    return v
  }
  function copy(ch,root=false){return {...ch,id:root?n.id:n.id+'.'+ch.id,props:bind(ch.props??{}),...(ch.children?{children:ch.children.map(v=>copy(v))}:{})}}
  return copy(def.root,true)
}
export function validateTree(raw){
  const tree=decode(raw)
  if(!only(tree,['version','slot','title','root','definitions'])||tree.version!==1||!tree.root)throw Error('tree 需要 version:1、title 和 root')
  check(label,tree.title,'tree.title')
  if(!tree.title.trim()||!taskTreeCatalog.slots.includes(tree.slot??'panel'))throw Error('缺少标题或 slot 无效')
  if(Buffer.byteLength(JSON.stringify(tree))>taskTreeCatalog.limits.bytes)throw Error('组件树过大')
  const definitions=tree.definitions??{}
  if(!definitions||typeof definitions!=='object'||Array.isArray(definitions)||Object.keys(definitions).length>16)throw Error('definitions 需要业务组件目录')
  for(const [name,def] of Object.entries(definitions)){
    if(!/^business\.[a-zA-Z0-9_.-]{1,48}$/.test(name)||!only(def,['root','defaults'])||!def.root)throw Error('无效的业务组件定义')
    check(params,def.defaults??{},name+'.defaults')
  }
  const ids=new Set()
  function node(n,depth){
    if(depth>taskTreeCatalog.limits.depth||ids.size>=taskTreeCatalog.limits.nodes)throw Error('组件树超出深度或节点数量限制')
    if(!only(n,['id','type','version','props','children','fallback']))throw Error('节点需要 id、type 和已注册属性')
    check(key,n.id,'node.id');check(key,n.type,'node.type')
    if(Object.hasOwn(definitions,n.type)&&(n.version??1)===1)return node(instantiate(definitions[n.type],n),depth+1)
    if(n.type==='divkit'&&(n.version??1)===1){
      let translated
      try{translated=divNode(n.props?.div,n.id)}catch(error){if(!n.fallback)throw error;translated={...n.fallback,id:n.id}}
      return node(translated,depth+1)
    }
    const desc=Object.hasOwn(treeRegistry,n.type)?treeRegistry[n.type]:null
    if(!desc||(n.version??1)!==desc.version){
      if(n.fallback)return node({...n.fallback,id:n.id},depth+1)
      throw Error('设备不支持组件 '+n.type+'，请用 catalog 查询或提供 fallback')
    }
    if(ids.has(n.id))throw Error('重复的节点 id '+n.id);ids.add(n.id)
    const props=n.props??{}
    check(desc.props,props,n.id)
    for(const url of [props.src,props.poster])if(typeof url==='string'&&url.startsWith('https:')){
      const parsed=new URL(url);if(parsed.username||parsed.password)throw Error('媒体地址不能包含凭据')
    }
    if(n.type==='JGaugeChart'&&(props.min??0)>=(props.max??100))throw Error(n.id+' 的 max 需要大于 min')
    if(n.type==='JTable'&&(!props.columns.length||new Set(props.columns.map(c=>c.key)).size!==props.columns.length))throw Error(n.id+' 需要唯一的列名')
    if(n.type==='JActivityFeed'&&new Set(props.items.map(item=>item.id)).size!==props.items.length)throw Error(n.id+' 需要唯一的条目 id')
    if(n.type==='JHeatmap'&&(!props.data[0]?.length||props.data.some(row=>row.length!==props.data[0].length)))throw Error(n.id+' 需要等长且非空的行')
    if(n.type==='select'&&(!props.options.length||new Set(props.options).size!==props.options.length||('value'in props&&!props.options.includes(props.value))))throw Error(n.id+' 的选项无效')
    if(n.type==='timeline'&&props.segments.some(s=>s.end<s.start))throw Error(n.id+' 的时间区间无效')
    if(n.children!==undefined&&(!desc.children||!Array.isArray(n.children)))throw Error(n.id+' 不接受这些 children')
    return {id:n.id,type:n.type,version:1,props:structuredClone(props),...(desc.children?{children:(n.children??[]).map(v=>node(v,depth+1))}:{})}
  }
  const result={version:1,title:tree.title,slot:tree.slot??'panel',root:node(tree.root,1),...(Object.keys(definitions).length?{definitions:structuredClone(definitions)}:{})}
  if(Buffer.byteLength(JSON.stringify(result))>taskTreeCatalog.limits.bytes)throw Error('展开后的组件树过大')
  return result
}
export function indexTree(tree){
  const index=new Map()
  function visit(n){index.set(n.id,n);for(const ch of n.children??[])visit(ch)}
  visit(tree.root);return index
}
export function patchTree(tree,raw,revision){
  const patch=decode(raw)
  if(!only(patch,['revision','changes'])||patch.revision!==revision)throw Error('任务卡版本已更新，请 inspect 后按最新 revision 修改')
  if(!Array.isArray(patch.changes)||!patch.changes.length||patch.changes.length>96)throw Error('treePatch 需要 changes')
  const next=structuredClone(tree)
  for(const change of patch.changes){
    if(!only(change,['id','props','replace'])||Object.hasOwn(change,'props')===Object.hasOwn(change,'replace'))throw Error('每个修改需要 id 和 props 或 replace')
    const n=indexTree(next).get(change.id);if(!n)throw Error('找不到节点 '+change.id)
    if(Object.hasOwn(change,'replace')){if(!only(change.replace,['id','type','version','props','children','fallback'])||change.replace.id!==n.id)throw Error('替换节点应保留 id');for(const k of Object.keys(n))delete n[k];Object.assign(n,structuredClone(change.replace))}
    else{if(!change.props||typeof change.props!=='object'||Array.isArray(change.props))throw Error('props 需要对象');n.props={...n.props,...change.props}}
  }
  return validateTree(next)
}
export function fieldValue(node,value){
  const kind=treeRegistry[node.type].field
  if(kind==='boolean'&&typeof value==='boolean'||kind==='text'&&typeof value==='string'&&value.length<=1000||kind==='option'&&node.props.options.includes(value))return value
  throw Error('字段值已过期或无效')
}
export function defaults(tree,prior={}){
  const fields=Object.create(null)
  for(const n of indexTree(tree).values())if(treeRegistry[n.type].field){
    try{fields[n.id]=fieldValue(n,prior[n.id])}catch{fields[n.id]=n.props.value??(n.type==='checkbox'?false:n.type==='select'?n.props.options[0]:'')}
  }
  return fields
}
