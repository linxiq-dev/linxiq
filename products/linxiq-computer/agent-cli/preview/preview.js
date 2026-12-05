import { attachLiveVideo } from './live-video.js'

const video = document.querySelector('video')
const device = document.getElementById('device')
const message = document.getElementById('message')
const connection = document.getElementById('connection')
const operation = document.getElementById('operation')
const operationStatus = document.getElementById('operation-status')
const statuses = { running: '正在操作', returned: '已返回', failed: '失败', cancelled: '已取消' }
let playback, poll, closed = false

async function json(path, options) {
  const response = await fetch(path, options)
  const body = await response.json()
  if (!response.ok) throw new Error(body.error || '预览连接失败')
  return body
}

function rpc(method, args) {
  return json('./rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method, args }),
    keepalive: method === 'previewClose' || method === 'previewRtcClose',
  })
}

function onState(state) {
  message.hidden = state === 'playing'
  connection.textContent = state === 'playing' ? '实时画面' : '连接中'
  if (state !== 'playing') {
    message.textContent = state === 'connecting' ? '正在连接远程桌面…' :
      state === 'unavailable' ? '目标电脑暂未提供实时画面' : state
  }
}

function play() {
  if (closed) return
  playback?.()
  playback = attachLiveVideo({ rpc, video, onState, retryView: play, receiveAudio: false })
}

async function readState() {
  if (closed) return
  try {
    const value = await json('./state')
    if (closed) return
    device.textContent = value.device
    document.title = value.device + ' · linxiq 实时预览'
    const current = value.operation
    if (current) {
      operation.textContent = current.text
      operationStatus.textContent = statuses[current.status] || statuses.running
      operationStatus.dataset.status = current.status
    }
  } catch {
    stop()
    connection.textContent = '已关闭'
    message.hidden = false
    message.textContent = '预览已关闭，请在当前 Codex 对话中重新发起桌面操作。'
    return
  }
  poll = setTimeout(readState, 400)
}

function stop() {
  closed = true
  clearTimeout(poll)
  playback?.()
  playback = undefined
}

function start() {
  closed = false
  play()
  void readState()
}

window.addEventListener('pagehide', stop)
window.addEventListener('pageshow', event => { if (event.persisted) start() })
start()
