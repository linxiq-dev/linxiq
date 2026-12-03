import React, { useLayoutEffect, useRef, useState } from 'react'
import { JButton, JDataRow, JHudFrameCard } from '@masterdeepak15/jarvis-ui'
import { TreeNode } from './task-tree.jsx'
import './dashboard.css'

const tabs = [
  ['overview', '概览'], ['conversations', '对话'], ['cards', '任务卡'], ['watchers', '查看者'],
]
const position = p => ({ left: p.x, top: p.y, width: p.w, height: p.h })
const initialInput = { available: false, active: false, exclusive: false }
const activityLabel = activity => activity.mode === 'keyboard' ? '键鼠操作' : '后台操作'

function NavButton({ action, selected, disabled, onAction, children }) {
  return <span className={'dashboard-nav' + (selected ? ' selected' : '')} data-dashboard-action={action}>
    <JButton shape="BracketFrame" size="sm" color={selected ? 'cyan' : 'ghost'} disabled={disabled}
      onClick={() => onAction(action)}>{children}</JButton>
  </span>
}

function Overview({ scene }) {
  const session = scene.session ?? {}
  const help = session.help
  return <>
    <JDataRow label="本机" value={session.device || '本机'} />
    <JDataRow label="当前状态" value={scene.owner.badge || '远控中'} />
    {session.remoteHuman && <JDataRow label="当前操作人" value={session.remoteHuman} />}
    {session.local && <JDataRow label="当前操作人" value="本机用户" />}
    {help && <div className="dashboard-detail-block"><h4>人工协助</h4><p>{help.reason}</p></div>}
    {scene.card && <div className="dashboard-detail-block"><h4>{scene.card.title}</h4>{scene.card.detail && <p>{scene.card.detail}</p>}</div>}
  </>
}

function Conversations({ rows }) {
  if (!rows.length) return <p className="dashboard-empty">当前没有 Agent 对话</p>
  return rows.map(row => <section className="dashboard-detail-block" key={row.id}>
    <div className="dashboard-source">{row.master} · {row.agent}{row.title && ' · ' + row.title}</div>
    <h4>{row.goal || row.title || '未提供任务目标'}</h4>
    {row.activities?.map(({ app, mode }) => <JDataRow key={JSON.stringify([mode, app])}
      label={activityLabel({ mode })} value={app || '当前应用'} />)}
    {!!row.plannedApps?.length && <JDataRow label="计划用" value={row.plannedApps.join('、')} />}
  </section>)
}

function Watchers({ watchers }) {
  if (!watchers.length) return <p className="dashboard-empty">当前没有仅查看会话</p>
  const devices = new Map()
  for (const viewer of watchers) {
    const key = viewer.deviceId || viewer.name
    const previous = devices.get(key) ?? { name: viewer.name || '主控', count: 0 }
    devices.set(key, { ...previous, count: previous.count + 1 })
  }
  return [...devices].map(([key, viewer]) => <JDataRow key={key} label={viewer.name} value={viewer.count + ' 个仅查看会话'} />)
}

function Cards({ cards, selected, onAction }) {
  if (!cards.length) return <p className="dashboard-empty">当前没有任务卡</p>
  return cards.map(card => <section key={card.instance} className="dashboard-detail-block">
    <div className="dashboard-card-title">
      <div><div className="dashboard-source">{card.origin}</div><h4>{card.tree.title}</h4></div>
      <NavButton action={'card:' + card.instance} onAction={onAction}>{selected === card.instance ? '收起' : '查看'}</NavButton>
    </div>
    {selected === card.instance && <fieldset className="dashboard-card-preview" disabled>
      {card.task && card.task !== card.tree.title && <p>{card.task}</p>}
      <TreeNode node={card.tree.root} card={card} hud />
    </fieldset>}
  </section>)
}

export function Dashboard({ scene, bridge, send, open, setOpen }) {
  const [tab, setTab] = useState('overview')
  const [selected, setSelected] = useState(null)
  const [input, setInput] = useState(initialInput)
  const inspector = useRef(null), scroll = useRef(null), pointer = useRef(null)
  const published = useRef({ revision: 0, signature: '' })
  const layout = scene.dashboard
  const session = scene.session ?? {}
  const rows = session.conversations ?? [], watchers = session.watchers ?? [], cards = session.taskCards ?? []
  const act = action => {
    if (action === 'inspect:toggle') {
      setOpen(current => !current)
    } else if (action.startsWith('tab:')) {
      if (scroll.current) scroll.current.scrollTop = 0
      setTab(action.slice(4))
    } else if (action.startsWith('card:')) {
      const id = action.slice(5)
      setSelected(current => current === id ? null : id)
    } else if (action.startsWith('page:') && scroll.current) {
      const direction = action === 'page:up' ? -1 : 1
      scroll.current.scrollTop += direction * Math.max(60, scroll.current.clientHeight - 32)
    } else if (action.startsWith('mode:')) {
      // Windows changes input mode before publishing it. A browser-only preview can provide the same message.
      send({ event: 'dashboard-mode-request', action })
    }
  }

  useLayoutEffect(() => {
    const receive = ({ data }) => {
      const nav = data?.hudNavigation
      if (nav && nav.epoch === layout.epoch && nav.revision === published.current.revision) act(nav.action)
      if (data?.hudInput) {
        const { available, active, exclusive, pointer: point } = data.hudInput
        setInput(prior => prior.available === available && prior.active === active && prior.exclusive === exclusive
          ? prior : { available, active, exclusive })
        if (pointer.current) {
          pointer.current.hidden = !active || !point
          if (point) pointer.current.style.transform = 'translate(' + point[0] + 'px,' + point[1] + 'px)'
        }
        if (data.wheel && point) {
          const regions = [scroll.current, ...document.querySelectorAll('.dock-workbench .tree-content')]
          const region = regions.find(element => {
            const rect = element?.getBoundingClientRect()
            return rect && point[0] >= rect.left && point[0] < rect.right && point[1] >= rect.top && point[1] < rect.bottom
          })
          if (region) region.scrollTop -= data.wheel * 0.85
        }
      }
    }
    bridge.addEventListener('message', receive)
    return () => bridge.removeEventListener('message', receive)
  }, [bridge, layout.epoch, send, setOpen])

  useLayoutEffect(() => {
    const frame = inspector.current, content = scroll.current
    if (!frame) return
    let paint
    const measure = () => {
      const viewport = content?.getBoundingClientRect()
      const buttons = Array.from(frame.querySelectorAll('[data-dashboard-action]')).flatMap(element => {
        const button = element.querySelector('button')
        if (!button || button.disabled) return []
        const rect = button.getBoundingClientRect()
        const inside = content?.contains(button)
        const x = inside ? Math.max(rect.left, viewport.left) : rect.left
        const y = inside ? Math.max(rect.top, viewport.top) : rect.top
        const right = inside ? Math.min(rect.right, viewport.right) : rect.right
        const bottom = inside ? Math.min(rect.bottom, viewport.bottom) : rect.bottom
        return right > x && bottom > y ? [{ action: element.dataset.dashboardAction, rect: { x, y, w: right - x, h: bottom - y } }] : []
      })
      const signature = JSON.stringify([layout.epoch, open, tab, selected, buttons])
      if (signature === published.current.signature) return
      const revision = published.current.revision + 1
      published.current = { revision, signature }
      send({ event: 'dashboard-layout', epoch: layout.epoch, revision, buttons })
    }
    const schedule = () => {
      cancelAnimationFrame(paint)
      paint = requestAnimationFrame(measure)
    }
    const observer = new ResizeObserver(schedule)
    for (const element of [frame, ...frame.querySelectorAll('[data-dashboard-action]')]) observer.observe(element)
    if (content) observer.observe(content)
    content?.addEventListener('scroll', schedule, { passive: true })
    schedule()
    return () => {
      cancelAnimationFrame(paint)
      content?.removeEventListener('scroll', schedule)
      observer.disconnect()
    }
  }, [layout.epoch, open, tab, selected, input, rows, cards, watchers, send])

  return <>
    <section className="dashboard-box dashboard-inspector" style={position(layout.inspector)} ref={inspector} aria-label="远控会话详情">
      <div className="dashboard-top">
        <NavButton action="inspect:toggle" selected={open} onAction={act}>{open ? '收起详情' : '查看详情'}</NavButton>
        {input.exclusive && <h3>{input.active ? '操作 HUD' : '远控持有键鼠'}</h3>}
        {!input.exclusive && input.available && <NavButton action={input.active ? 'mode:desktop' : 'mode:hud'} onAction={act}>{input.active ? '切到电脑' : '切到 HUD'}</NavButton>}
      </div>
      {open && <JHudFrameCard frameStyle="Alpha" color="cyan" height="auto">
        <nav className="dashboard-tabs" aria-label="信息分类">
          {tabs.map(([id, label]) => <NavButton key={id} action={'tab:' + id} selected={tab === id} onAction={act}>{label}</NavButton>)}
        </nav>
        <div className="dashboard-content" ref={scroll}>
          {tab === 'overview' && <Overview scene={scene} />}
          {tab === 'conversations' && <Conversations rows={rows} />}
          {tab === 'cards' && <Cards cards={cards} selected={selected} onAction={act} />}
          {tab === 'watchers' && <Watchers watchers={watchers} />}
        </div>
        <div className="dashboard-pages">
          <NavButton action="page:up" onAction={act}>上翻</NavButton>
          <NavButton action="page:down" onAction={act}>下翻</NavButton>
        </div>
      </JHudFrameCard>}
    </section>
    <div className="dashboard-pointer" ref={pointer} aria-hidden="true" hidden />
  </>
}
