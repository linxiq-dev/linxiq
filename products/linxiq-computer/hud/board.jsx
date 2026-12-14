import React,{useEffect,useRef,useState} from 'react'
import {createRoot} from 'react-dom/client'
import {TreeNode} from './task-tree.jsx'
import '@masterdeepak15/jarvis-ui/styles'
import './task-tree.css'
import './motion.css'
import { liveCards, useStillCards } from './task-tree.jsx'
import { watchVisibility, whenSeen } from './visibility.js'
async function request(path,body){
 const r=await fetch(path,body?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{cache:'no-store'})
 const value=await r.json();if(!r.ok)throw Error(value.error||'工作区不可用');return value
}
function Board(){
 const [state,setState]=useState(null),[error,setError]=useState(''),[count,setCount]=useState(0)
 useEffect(()=>{let live=true,timer
   // Not read while nobody sees the page (minimised, another tab): it waits to be seen again.
   async function poll(){try{await whenSeen();if(!live)return;const next=await request('state');if(live){setState(next);document.getElementById('hud').classList.toggle('motion',next?.motion===true)}}catch(e){if(live){setState(null);setError(e.message)}}finally{if(live)timer=setTimeout(poll,1500)}}
   poll();return()=>{live=false;clearTimeout(timer)}
 },[count])
 const painted=useRef(new Map()),focus=useRef(null);
 useEffect(()=>{
   if(!state?.interactive)return
   let second
   const frame=requestAnimationFrame(()=>{second=requestAnimationFrame(()=>{
     for(const c of state.local){
       if(painted.current.get(c.instance)!==c.token){painted.current.set(c.instance,c.token);request('paint',{instance:c.instance,token:c.token}).catch(()=>painted.current.delete(c.instance))}
     }
     if(location.hash&&focus.current!==location.hash){
       const [instance,node]=location.hash.slice(1).split('~').map(decodeURIComponent)
       const article=document.getElementById(instance)
       if(article){article.scrollIntoView({block:'nearest'});if(node)article.querySelector('[data-field="'+CSS.escape(node)+'"]')?.focus();focus.current=location.hash}
     }
   })})
   return()=>{cancelAnimationFrame(frame);cancelAnimationFrame(second)}
 },[state])
 async function change(card,node,value){try{const result=await request('action',{instance:card.instance,event:{token:card.token,node,value}})
   const update=c=>c.instance===card.instance && c.seq<=result.seq?{...c,seq:result.seq,fields:result.fields,token:result.token,used:result.used}:c
   setState(s=>s&&({...s,local:s.local.map(update),devices:s.devices.map(d=>({...d,cards:d.cards.map(update)}))}))
   setError('');setCount(v=>v+1);return true}catch(e){setError(e.message);setCount(v=>v+1);return false}}
 const changes=useRef(new Map())
 const devices=state?[...(state.local.length?[{device:state.local[0].device,cards:liveCards(state.local,changes.current)}]:[]),...state.devices.map(d=>({...d,cards:liveCards(d.cards,changes.current)}))]:[]
 useStillCards(devices.flatMap(d=>d.cards),changes.current)
 return <main className="task-board"><h1>任务工作区</h1>{error&&<p role="alert">{error}</p>}
 {!devices.some(d=>d.cards.length||d.offline)&&<p>{state?'当前没有任务卡':'正在同步…'}</p>}
 {devices.map(d=><section key={d.device}><h2>{d.cards[0]?.device||d.device}{d.offline?' · 等待设备重连':''}</h2>
 {d.help&&<p>AI 请求协助　{d.help.reason} {state.interactive&&d.cards.length>0&&<button onClick={()=>request('view',{instance:d.cards[0].instance}).catch(e=>setError(e.message))}>打开查看器</button>}</p>}
 {d.cards.map(c=><article id={c.instance} className="tree-card" key={c.instance}><header><strong>{c.tree.title}</strong><span>{c.origin} · {c.task}{c.detached?' · 等待重连':''}</span></header>
 <fieldset disabled={!state.interactive||c.detached} style={{border:0,padding:0,margin:0}}><TreeNode node={c.tree.root} card={c} invoke={(card,node,value)=>change(card,node,value)}/></fieldset>
 {c.events?.length>0&&<div className="events">最近操作　{c.events.at(-1).action.name} · {c.events.at(-1).side==='controller'?'主控端':'被控端'}</div>}</article>)}</section>)}
 </main>
}
watchVisibility(document.getElementById('hud'))
createRoot(document.getElementById('hud')).render(<Board/>)
