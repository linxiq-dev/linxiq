import React from 'react'
import { JBadge, JHudFrameCard } from '@masterdeepak15/jarvis-ui'
import './conversation-panel.css'

const keyboard = row => row.activities?.some(item => item.mode === 'keyboard')

function visibleDevices(rows, watchers, controller, height) {
  const devices = new Map()
  const keyOf = entry => entry.deviceId || 'name:' + (entry.name || entry.master)
  let remaining = Math.max(29, height - 57)
  let visible = 0
  const entries = [
    ...(controller ? [{ entry: controller, type: 'control' }] : []),
    ...rows.filter(keyboard).map(entry => ({ entry, type: 'agent' })),
    ...watchers.map(entry => ({ entry, type: 'view' })),
    ...rows.filter(row => !keyboard(row)).map(entry => ({ entry, type: 'agent' })),
  ]
  for (const { entry, type } of entries) {
    const key = keyOf(entry)
    let device = devices.get(key)
    const cost = (device ? 0 : 29) +
      (type === 'agent' ? 44 + (device?.agents.has(entry.agent) ? 0 : 17) : 0)
    if (cost > remaining) continue
    remaining -= cost
    visible++
    if (!device) {
      device = { name: entry.name || entry.master || '主控端', control: false, watchers: 0, agents: new Map() }
      devices.set(key, device)
    }
    if (type === 'control') device.control = true
    else if (type === 'view') device.watchers++
    else {
      if (!device.agents.has(entry.agent)) device.agents.set(entry.agent, [])
      device.agents.get(entry.agent).push(entry)
    }
  }
  return { devices, hidden: entries.length - visible, total: entries.length }
}

function OperationBadges({ row }) {
  const live = [...(row.activities ?? [])].sort((a, b) => Number(b.mode === 'keyboard') - Number(a.mode === 'keyboard'))
  const actualApps = new Set(live.map(item => item.app))
  const planned = (row.plannedApps ?? []).filter(app => !actualApps.has(app)).map(app => ({ mode: 'planned', app }))
  const badges = [...live, ...planned]
  return <div className="conversation-badges">
    {badges.slice(0, 2).map(({ mode, app }) => {
      const label = mode === 'keyboard' ? '键鼠操作' : mode === 'background' ? '后台操作' : '计划用'
      return <span key={JSON.stringify([mode, app])} className={'conversation-badge ' + mode}>
        <JBadge shape="pill" size="xs" color={mode === 'keyboard' ? 'cyan' : mode === 'background' ? 'green' : 'ghost'}>
          {mode === 'keyboard' && <i className="keyboard-indicator" aria-hidden="true" />}
          <span>{label}</span>{app && <span className="conversation-app"> · {app}</span>}
        </JBadge>
      </span>
    })}
    {badges.length > 2 && <span className="conversation-extra">+{badges.length - 2}</span>}
  </div>
}

function ConversationRow({ row }) {
  const title = row.title && row.goal && row.title !== row.goal ? row.title : '对话'
  return <li className={'conversation-row' + (row.activities?.some(item => item.mode === 'keyboard') ? ' keyboard' : '')}>
    <div className="conversation-row-heading"><span className="conversation-title">{title}</span><OperationBadges row={row} /></div>
    <strong className="conversation-goal">{row.goal || row.title || '未提供任务目标'}</strong>
  </li>
}

export function ConversationPanel({ rows, watchers, controller, area }) {
  const { devices, hidden, total } = visibleDevices(rows, watchers, controller, area.h)
  return <aside aria-label="远程会话" className="conversation-panel"
    style={{ left: area.x, top: area.y, width: area.w, maxHeight: area.h }}>
    <JHudFrameCard color="cyan" frameStyle="Alpha" height="auto">
      <div className="conversation-panel-heading"><strong>远程会话</strong><span>{total} 个会话</span></div>
      {[...devices].map(([id, device]) => <section className="conversation-device" key={id}>
        <h3>
          <span className="conversation-device-name">{device.name}</span>
          <span className="conversation-badges">
            {device.control && <span className="conversation-badge keyboard"><JBadge shape="pill" size="xs" color="cyan">人工远控</JBadge></span>}
            {device.watchers > 0 && <span className="conversation-badge readonly"><JBadge shape="pill" size="xs" color="ghost">
              {device.watchers > 1 ? `仅查看 ×${device.watchers}` : '仅查看'}
            </JBadge></span>}
          </span>
        </h3>
        {[...device.agents].map(([agent, conversations]) => <div className="conversation-agent" key={agent}>
          <h4>{agent}</h4>
          <ul>{conversations.map(row => <ConversationRow key={row.id} row={row} />)}</ul>
        </div>)}
      </section>)}
      {hidden > 0 && <div className="conversation-hidden">另有 {hidden} 个会话</div>}
    </JHudFrameCard>
  </aside>
}
