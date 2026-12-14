import React,{useLayoutEffect,useRef} from 'react'
import { TreeNode, liveCards, useStillCards } from './task-tree.jsx'
import './task-tree.css'

const rect=p=>({left:p.x,top:p.y,width:p.w,height:p.h})
function clipped(r,a){
 const x=Math.max(r.left,a.left),y=Math.max(r.top,a.top),right=Math.min(r.right,a.right),bottom=Math.min(r.bottom,a.bottom)
 return right>x && bottom>y?{x,y,w:right-x,h:bottom-y}:null
}
function box(r){return {left:r.x,top:r.y,right:r.x+r.w,bottom:r.y+r.h}}
export function TaskDock({scene,bridge,send}){
 const host=useRef(null),changes=useRef(new Map()),cards=liveCards(scene.session?.taskCards??[],changes.current),epoch=scene.taskEpoch
 useStillCards(cards,changes.current)
 useLayoutEffect(()=>{
   if(!host.current||!epoch)return
   let frame,second
   const measure=()=>{
     const views=[]
     for(const card of host.current.querySelectorAll('[data-task-instance]')){
       const dock=card.closest('.task-dock').getBoundingClientRect()
       const visible=clipped(card.getBoundingClientRect(),dock)
       if(!visible)continue
       const items=[]
       for(const action of card.querySelectorAll('[data-task-node],[data-task-expand]')){
         const content=action.closest('.tree-content')
         const clip=content?clipped(content.getBoundingClientRect(),box(visible)):visible
         const control=action.matches('button')?action:action.querySelector('button')
         if(!control||control.disabled||!clip)continue
         const area=clipped(control.getBoundingClientRect(),box(clip))
         if(area)items.push({node:action.dataset.taskNode??'',rect:area})
       }
       views.push({instance:card.dataset.taskInstance,token:card.dataset.taskToken,items})
     }
     send({event:'tree-layout',epoch,views})
   }
   const queue=()=>{cancelAnimationFrame(frame);cancelAnimationFrame(second);frame=requestAnimationFrame(()=>{second=requestAnimationFrame(measure)})}
   const observer=new ResizeObserver(queue)
   for(const el of host.current.querySelectorAll('.task-dock,.tree-content,[data-task-instance],[data-task-node],button,img'))observer.observe(el)
   const contents=host.current.querySelectorAll('.tree-content')
   for(const content of contents)content.addEventListener('scroll',queue,{passive:true})
   const scrollWorkbench=({data})=>{
     const scroll=data?.hudScroll
     if(!scroll)return
     const {x,y,delta}=scroll
     for(const content of host.current?.querySelectorAll('.dock-workbench .tree-content')??[]){
       const r=content.getBoundingClientRect()
       if(x>=r.left&&x<r.right&&y>=r.top&&y<r.bottom){
         content.scrollTop-=delta*0.85
         break
       }
     }
   }
   bridge.addEventListener('message',scrollWorkbench)
   queue();return()=>{
     bridge.removeEventListener('message',scrollWorkbench)
     for(const content of contents)content.removeEventListener('scroll',queue)
     observer.disconnect();cancelAnimationFrame(frame);cancelAnimationFrame(second)
   }
 },[bridge,epoch,send])
 if(!cards.length||scene.session?.local||!scene.perimeter)return null
 return <div ref={host}>{['panel','progress','workbench'].map(slot=>{
   const area=scene.taskSlots?.[slot],items=cards.filter(c=>c.tree.slot===slot)
   if(!area||!items.length||area.h<35)return null
   return <aside key={slot} className={'task-dock dock-'+slot} style={rect(area)}>{items.map(c=>
     <section className="tree-card" key={c.instance} data-task-instance={c.instance} data-task-token={c.token}>
       <header><strong>{c.tree.title}</strong><button data-task-expand="">展开</button></header>
       <div className="tree-content"><TreeNode node={c.tree.root} card={c} hud/></div>
     </section>)}</aside>
 })}</div>
}
