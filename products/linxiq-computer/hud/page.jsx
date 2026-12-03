import React, { useLayoutEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { JAlert, JButton, JHudBar, JHudFrame, JHudFrameCard, JProgress } from '@masterdeepak15/jarvis-ui'
import { BorderOutlined, ControlOutlined, RollbackOutlined, WarningOutlined } from '@ant-design/icons'
import '@masterdeepak15/jarvis-ui/styles'
import './page.css'
import { TaskDock } from './task-dock.jsx'
import { ConversationPanel } from './conversation-panel.jsx'
import { Dashboard } from './dashboard.jsx'

const bridge = window.chrome.webview
const send = message => bridge.postMessage(JSON.stringify(message))
const rect = p => ({ position: 'absolute', left: p.x, top: p.y, width: p.w, height: p.h })

function afterPaint(callback) {
  let second
  const first = requestAnimationFrame(() => { second = requestAnimationFrame(callback) })
  return () => { cancelAnimationFrame(first); cancelAnimationFrame(second) }
}

function Card({ card, area, compact, confirmation }) {
  const [x, y, w, h] = [confirmation?.x, confirmation?.y, confirmation?.w, confirmation?.h]
  useLayoutEffect(() => afterPaint(() => {
    if (document.visibilityState === 'visible' && document.querySelector('[data-card]')?.getBoundingClientRect().width > 0)
      send({ event: 'paint', token: card.token, confirmation: x === undefined ? null : { x, y, w, h } })
  }), [card.token, x, y, w, h])
  if (compact && card.type === 'jarvis.progress') {
    return <section data-card="" className="task-progress" style={rect(area)} title={card.detail || card.title}>
      <JProgress label={card.title} value={card.progress} variant={card.variant} />
    </section>
  }
  return <section data-card="" className={confirmation ? 'message-card with-confirmation' : 'message-card'} style={rect(area)}>
    <JHudFrameCard title={card.origin} frameStyle="Beta" color={card.type === 'jarvis.confirm' ? 'amber' : 'cyan'}>
      <main>
        {card.type === 'jarvis.progress' ? <>
          {card.detail && <p>{card.detail}</p>}
          <JProgress label={card.title} value={card.progress} variant={card.variant} />
        </> : <JAlert title={card.title} state={card.type === 'jarvis.confirm' ? 'warning' : card.state}>{card.detail}</JAlert>}
      </main>
    </JHudFrameCard>
    {confirmation && <div className="confirmation-action" style={rect({ ...confirmation, x: confirmation.x - area.x, y: confirmation.y - area.y })}>
      <JButton shape="BracketFrame" color="amber" size="sm" disabled={card.answered}>{card.answered ? '已继续' : '继续'}</JButton>
    </div>}
  </section>
}

function Help({ help, area }) {
  const claimed = help.phase === 'claimed'
  const title = claimed ? (help.side === 'target' ? '你已接管这一步' : '主控端已接管这一步') : 'AI 请求协助'
  return <section className="message-card handoff" style={rect(area)}>
    <JHudFrameCard frameStyle="Beta" color="amber">
      <main>
        <h2><WarningOutlined aria-hidden="true" />{title}</h2>
        <p>{help.reason}</p>
        {!claimed && <p className="takeover-hint">点下方「接管」，完成后交还给 AI。</p>}
      </main>
    </JHudFrameCard>
  </section>
}

function SessionHeader({ session, owner, hasConversations, width }) {
  const compact = Number.isFinite(width) && width < 720
  return <header className="session-header">
    <JHudBar position="top" systemLabel="灵栖 LINXIQ" showDots showTicks={!compact}
      tickCount={12} tickActive={owner.running ? 12 : 7}>
      <div className="session-info">
        <div className="device"><b>被控端</b><span>{session.device || '本机'}</span></div>
        {!hasConversations && session.master && <div className="master"><b>主控端</b><span>{session.master}</span></div>}
        {(!hasConversations || owner.attention || session.remoteHuman) && <div className="activity" title={owner.hint}>{owner.badge}{session.operator && <span> · {session.operator}</span>}</div>}
      </div>
    </JHudBar>
  </header>
}

const icons = { interrupt: ControlOutlined, handback: RollbackOutlined, terminate: BorderOutlined }
function OwnerControls({ owner, perimeter, needsHelp }) {
  useLayoutEffect(() => afterPaint(() => send({ event: 'rail-painted' })), [])
  return <>
    {!perimeter && <aside className="compact-status" style={rect(owner.status)}>
      <JHudBar position="bottom" showDots={false}>{owner.badge}</JHudBar>
    </aside>}
    {owner.buttons.map(({ rect: cell, action, label, enabled, busy, hover }) =>
      <div className={'owner-button' + (needsHelp && action === 'interrupt' ? ' help-takeover' : '') + (hover ? ' is-hovered' : '')} key={action} style={rect(cell)}>
        <JButton shape="BracketFrame" size="sm" disabled={!enabled} icon={icons[action] && React.createElement(icons[action], { 'aria-hidden': true })}>{busy ? '处理中…' : label}</JButton>
      </div>)}
  </>
}

function Scene({ scene }) {
  const [inspectOpen, setInspectOpen] = useState(false)
  const session = scene.session ?? {}
  const conversations = Array.isArray(session.conversations) ? session.conversations : []
  const watchers = Array.isArray(session.watchers) ? session.watchers : []
  const hasConversations = !!scene.conversationPanel && (conversations.length > 0 || watchers.length > 0)
  const help = session.help?.id ? session.help : null
  const progress = scene.card?.type === 'jarvis.progress'
  const cardArea = progress ? scene.progress ?? (!help ? scene.panel : null) : scene.panel
  return <>
    {scene.perimeter && <>
      <div className="edge-frame" aria-hidden="true">
        <JHudFrame showTop={false} contentPadding="0px" />
      </div>
      {scene.dashboard && <Dashboard scene={scene} bridge={bridge} send={send} open={inspectOpen} setOpen={setInspectOpen} />}
      <div className="work-area" style={scene.work && rect(scene.work)}>
        <SessionHeader session={session} owner={scene.owner} hasConversations={hasConversations} width={scene.work?.w} />
      </div>
    </>}
    {hasConversations && <ConversationPanel rows={conversations} watchers={watchers} area={scene.conversationPanel} />}
    <TaskDock scene={scene} send={send} hideMain={!!scene.dashboard && inspectOpen} />
    <OwnerControls owner={scene.owner} perimeter={scene.perimeter} needsHelp={help?.phase === 'pending'} />
    {cardArea && scene.card && (!help || progress) && <Card area={cardArea} card={scene.card} compact={!!scene.progress} confirmation={scene.confirmation} />}
    {help && scene.panel && <Help key={help.id + ':' + help.revision} help={help} area={scene.panel} />}
  </>
}

const root = createRoot(document.getElementById('hud'))
bridge.addEventListener('message', ({ data }) => {
  if (data?.hudNavigation || data?.hudInput) return
  root.render(data?.owner ? <Scene scene={data} /> : null)
})
send({ event: 'ready' })
