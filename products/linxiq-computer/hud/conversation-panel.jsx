import React from 'react'
import { JBadge, JHudFrameCard } from '@masterdeepak15/jarvis-ui'
import './conversation-panel.css'

function selectRows(rows, height) {
  const selected = new Set(), devices = new Set(), agents = new Set()
  let remaining = height - 66
  // Fit the conversation using the keyboard first, without reordering the visible rows.
  const keyboard = row => row.activities?.some(item => item.mode === 'keyboard')
  const candidates = [...rows.filter(keyboard), ...rows.filter(row => !keyboard(row))]
  for (const row of candidates) {
    if (selected.size >= 6) break
    const agent = JSON.stringify([row.deviceId, row.agent])
    const cost = 46 + (devices.has(row.deviceId) ? 0 : 26) + (agents.has(agent) ? 0 : 19)
    if (cost > remaining) continue
    remaining -= cost
    selected.add(row.id)
    devices.add(row.deviceId)
    agents.add(agent)
  }
  return rows.filter(row => selected.has(row.id))
}

function groupRows(rows) {
  const devices = new Map()
  for (const row of rows) {
    if (!devices.has(row.deviceId)) devices.set(row.deviceId, { name: row.master, agents: new Map() })
    const agents = devices.get(row.deviceId).agents
    if (!agents.has(row.agent)) agents.set(row.agent, [])
    agents.get(row.agent).push(row)
  }
  return devices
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

function groupWatchers(watchers) {
  const devices = new Map()
  for (const watcher of watchers) {
    const key = watcher.deviceId || watcher.name
    if (!devices.has(key)) devices.set(key, { name: watcher.name || '主控', count: 0 })
    devices.get(key).count++
  }
  return [...devices.entries()]
}

export function ConversationPanel({ rows, watchers, area }) {
  const watching = groupWatchers(watchers)
  const maxWatchers = rows.length ? (area.h >= 220 ? 2 : 1) : 6
  let shownWatchers = watching.slice(0, Math.max(0, Math.min(maxWatchers, Math.floor((area.h - 56) / 24))))
  const viewerSpace = shownWatchers.length ? 28 + shownWatchers.length * 24 : 0
  let visible = selectRows(rows, area.h - viewerSpace)
  if (rows.length && !visible.length) {
    visible = selectRows(rows, area.h)
    if (visible.length) shownWatchers = []
  }
  const devices = groupRows(visible)
  const totals = new Map()
  for (const row of rows) totals.set(row.deviceId, (totals.get(row.deviceId) ?? 0) + 1)
  const hidden = rows.length - visible.length
  const label = rows.length ? '远控任务' : '远程查看'
  const heading = <div className="conversation-panel-heading">
    <strong>{label}</strong>
    <span>{rows.length > 0 && `${rows.length} 个对话${shownWatchers.length || !watchers.length ? ` · ${totals.size} 台主控` : ' · '}`}
      {(!rows.length || !shownWatchers.length) && watchers.length > 0 && `${watchers.length} 个仅查看`}</span>
  </div>
  return <aside aria-label={label} className="conversation-panel"
    style={{ left: area.x, top: area.y, width: area.w, maxHeight: area.h }}>
    <JHudFrameCard color="cyan" frameStyle="Alpha" height="auto">
      {heading}
      {[...devices].map(([id, device]) => <section className="conversation-device" key={id}>
        <h3>{device.name}<span>{totals.get(id)} 个对话</span></h3>
        {[...device.agents].map(([agent, conversations]) => <div className="conversation-agent" key={agent}>
          <h4>{agent}</h4>
          <ul>{conversations.map(row => <ConversationRow key={row.id} row={row} />)}</ul>
        </div>)}
      </section>)}
      {visible.length > 0 && hidden > 0 && <div className="conversation-hidden">另有 {hidden} 个对话</div>}
      {shownWatchers.length > 0 && <section className={'conversation-watchers' + (rows.length ? ' alongside' : '')} aria-label="查看画面">
        {rows.length > 0 && <h3>查看画面</h3>}
        <ul>{shownWatchers.map(([id, watcher]) => <li className="conversation-viewer" key={id}>
          <span className="conversation-viewer-name">{watcher.name}{watcher.count > 1 && <small> · {watcher.count} 个会话</small>}</span>
          <span className="conversation-badge readonly"><JBadge shape="pill" size="xs" color="ghost">仅查看</JBadge></span>
        </li>)}</ul>
        {watching.length > shownWatchers.length && <div className="conversation-hidden">另有 {watching.length - shownWatchers.length} 台主控在查看</div>}
      </section>}
    </JHudFrameCard>
  </aside>
}
