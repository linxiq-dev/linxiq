import React, { useEffect,useRef,useState } from 'react'
import { liveCards, stillAt, takeSpinner } from './live-cards.js'
export { liveCards }

/** Renders again when the first of these live cards stands still (live-cards.js), so its spinners stop then. */
export function useStillCards(cards, changes) {
  const [, render] = useState(0)
  const at = stillAt(cards, changes)
  useEffect(() => {
    if (at === undefined) return
    const timer = setTimeout(() => render(n => n + 1), Math.max(0, at - Date.now()) + 20)
    return () => clearTimeout(timer)
  }, [at])
}
import { JHudFrame,JHudFrameCard,JCard,JFormField,JSpinner,JBadge,JHudLabel,JStatCard,JArcMeter,JWaveform,JOrb,JBarChart,JLineChart,JDonutChart,JRadarChart,JTable,JAlert,JButton,JDataRow,JDivider,JGaugeChart,JProgress,JSparkline,JStatusPill,JActivityFeed,JHeatmap } from '@masterdeepak15/jarvis-ui'

const jarvisViews = {JHudFrame,JHudFrameCard,JCard,JFormField,JSpinner,JBadge,JHudLabel,JStatCard,JArcMeter,JWaveform,JOrb,JProgress,JSparkline,JBarChart,JLineChart,JDonutChart,JGaugeChart,JRadarChart,JTable,JDataRow}

function Spinner({card,...props}) {
  const live = takeSpinner(card)
  return <span className={'tree-spinner'+(live?' live':'')}><JSpinner {...props}/></span>
}

function ActivityFeed({hud,items,maxRows=5,...props}) {
  return <JActivityFeed {...props} maxRows={maxRows} items={hud?items.slice(-maxRows):items} autoScroll={!hud}/>
}

function Heatmap({data,...props}) {
  const cells = data[0].length
  return <figure className="tree-heatmap">
    <JHeatmap {...props} data={data} cellSize={cells>8?14:22} gap={3}/>
  </figure>
}
function Editor({node,value,send}){
  const [draft,setDraft]=useState(value),[dirty,setDirty]=useState(false)
  const edits = useRef(0), [saving,setSaving] = useState(false)
  useEffect(()=>{if(!dirty)setDraft(value)},[value,dirty])
  async function apply(){
    const edit = edits.current
    setSaving(true)
    try { if(await send(draft) && edits.current === edit)setDirty(false) }
    finally { setSaving(false) }
  }
  return <label className="tree-field">{node.props.label}
    <input data-field={node.id} value={draft} maxLength={1000} placeholder={node.props.placeholder} disabled={node.props.disabled}
      onChange={e=>{edits.current++;setDraft(e.target.value);setDirty(true)}} />
    <button disabled={!dirty||saving||node.props.disabled} onClick={apply}>应用</button>
  </label>
}
export function TreeNode({node,card,invoke,hud=false}){
  const p=node.props, value=card.fields[node.id]
  const send=v=>invoke?.(card,node.id,v)
  const children=node.children?.map(child=><TreeNode key={child.id} node={child} card={card} invoke={invoke} hud={hud}/>)
  const target={'data-task-node':node.id}
  const View = Object.hasOwn(jarvisViews,node.type) && jarvisViews[node.type]
  if(View){
    if(node.type==='JBadge'){const {text,...badge}=p;return <View {...badge}>{text}</View>}
    if(node.type==='JSpinner')return <Spinner {...p} card={card}/>
    if(node.type==='JHudFrameCard')return <View {...p} height="auto">{children}</View>
    return <View {...p}>{children}</View>
  }
  switch(node.type){
    case 'stack':case 'list':case 'row':case 'grid':case 'section':
      return <div className={'tree-'+node.type} style={node.type==='grid'?{'--tree-columns':p.columns??2}:undefined}>{p.title&&<h3>{p.title}</h3>}{children}</div>
    case 'heading':return <h3>{p.text}</h3>
    case 'text':return <p>{p.text}</p>
    case 'item':return <JDataRow label={p.label} value={p.value}/>
    case 'notice':return <JAlert title={p.title} state={p.state??'active'}>{p.detail}</JAlert>
    case 'status':return <JStatusPill state={p.state??'active'}>{p.label}</JStatusPill>
    case 'progress':return <JProgress label={p.label} value={p.value} variant={p.variant??'bar'}/>
    case 'divider':return <JDivider/>
    case 'image':return <figure><img referrerPolicy="no-referrer" src={p.src} alt={p.alt}/><figcaption>{p.alt}</figcaption></figure>
    case 'clip':return hud?<button className="tree-choice" {...target}>预览　{p.label}　↗</button>:<figure><video controls preload="metadata" src={p.src} poster={p.poster}/><figcaption>{p.label}</figcaption></figure>
    case 'diff':return <div className="tree-diff"><del>{p.before}</del><ins>{p.after}</ins></div>
    case 'waveform':return <figure aria-label={p.label||'波形'}><svg viewBox="0 0 256 50" preserveAspectRatio="none"><path fill="none" stroke="currentColor" d={p.samples.map((v,i)=>(i?'L':'M')+(i*256/Math.max(1,p.samples.length-1))+' '+(25-v*23)).join(' ')}/></svg><figcaption>{p.label}</figcaption></figure>
    case 'sparkline':return <figure><JSparkline data={p.values} height="42px"/><figcaption>{p.label}</figcaption></figure>
    case 'gauge':return <JGaugeChart label={p.label} value={p.value} size="88px"/>
    case 'JActivityFeed':return <ActivityFeed {...p} hud={hud}/>
    case 'JHeatmap':return <Heatmap {...p}/>
    case 'timeline':return <ol className="tree-list">{p.segments.map((v,i)=><li key={i}>{v.start}–{v.end} s　{v.label}</li>)}</ol>
    case 'button':{
      const used=!p.repeatable&&card.used.includes(p.group||node.id),disabled=p.disabled||used||card.detached
      return <span className="tree-control" {...(!disabled&&target)}><JButton size="sm" color={p.primary?'amber':'cyan'} disabled={disabled} onClick={()=>send()}>{p.label}</JButton></span>
    }
    case 'checkbox':return <button className="tree-choice" role="checkbox" aria-checked={!!value} disabled={p.disabled||card.detached} {...(!p.disabled&&target)} onClick={()=>send(!value)}>{value?'☑':'☐'}　{p.label}</button>
    case 'input':case 'select':
      if(hud)return <button className="tree-choice" disabled={p.disabled||card.detached} {...(!p.disabled&&target)}>{p.label}　{value||'编辑'}　↗</button>
      if(node.type==='input')return <Editor node={node} value={value??''} send={send}/>
      return <label className="tree-field">{p.label}<select data-field={node.id} disabled={p.disabled||card.detached} value={value} onChange={e=>send(e.target.value)}>{p.options.map(v=><option key={v}>{v}</option>)}</select></label>
    default:throw Error('没有对应的组件视图 '+node.type)
  }
}
