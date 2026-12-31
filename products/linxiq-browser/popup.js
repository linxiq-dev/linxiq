const $ = id => document.getElementById(id)
const ask = message => new Promise((resolve, reject) => chrome.runtime.sendMessage(message, reply => {
  if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message))
  else if (!reply?.ok) reject(new Error(reply?.error ?? '没有响应'))
  else resolve(reply.result)
}))

const PROBLEMS = {
  'not-installed': '这个扩展不是 linxiq 安装的。请在灵栖的 设置 → 浏览器管理 里为这个浏览器安装（Linux 上在终端运行 linxiq browsers install）。',
  'no-linxiq': '没有连上这台电脑的 linxiq。请确认 linxiq 正在运行。',
  refused: 'linxiq 拒绝了这个扩展（凭据不对）。请在灵栖的 设置 → 浏览器管理 里重新安装（Linux 上在终端运行 linxiq browsers install）。',
  disconnected: '与 linxiq 的连接断开了，正在重连。',
}

function render(status) {
  $('dot').className = `dot ${status.connected ? 'on' : status.error ? 'err' : ''}`
  $('state').textContent = status.connected ? `已接入${status.computer?.name ? ` ${status.computer.name}` : ''} 的 linxiq` : '未接入'
  $('meta').textContent = status.connected ? `${status.agent ? `Agent 专用浏览器 · ${status.profileName ?? ''}` : `${status.id}${status.profileName ? ` · ${status.profileName}` : ''}`} · 扩展 ${status.version}` : `扩展 ${status.version}`
  // No choice saved: an Agent browser opens each Agent's tabs in a window of their own (tabs.js).
  if (status.agent && !windowChosen) { $('separate').checked = true; note(true) }
  $('hint').textContent = status.connected ? '这台电脑上的助手可以在这个浏览器的「linxiq」标签组中操作网页；正在操作的标签页上，这个图标显示 AI，下面列出谁在操作，可以随时停止。' : (PROBLEMS[status.error] ?? '')
  $('reconnect').hidden = status.connected
}

/** The tabs an assistant operates, each with the person's buttons (接管, 交还给 AI, 结束远控). */
function renderOps(ops) {
  const editing = document.activeElement?.dataset.handoffCode
  if (editing && ops.some(op => op.request?.id === editing)) return
  $('ops').replaceChildren(...ops.map(op => {
    const item = document.createElement('div')
    item.className = `op${op.attention ? ' attention' : ''}`
    if (!op.attention && /^#[0-9a-f]{6}$/i.test(op.color ?? '')) item.style.setProperty('--c', op.color)
    for (const [name, text] of [['title', op.title], ['detail', op.detail], ['page', op.page]]) {
      if (!text) continue
      const line = document.createElement('div'); line.className = name; line.textContent = text; item.append(line)
    }
    const buttons = document.createElement('div'); buttons.className = 'buttons'
    if (op.request) {
      let field
      if (op.request.needsCode) {
        field = document.createElement('input')
        field.type = 'password'; field.autocomplete = 'off'; field.maxLength = 32
        field.placeholder = '验证码'; field.setAttribute('aria-label', '验证码'); field.dataset.handoffCode = op.request.id
        item.append(field)
      }
      const answer = (label, action, fill = false) => {
        const button = document.createElement('button')
        button.textContent = label
        button.addEventListener('click', async () => {
          button.disabled = true
          const value = fill ? field.value : undefined
          if (field) field.value = ''
          try { await ask({ type: 'answer-person', session: op.session, id: op.request.id, action, value }); await refresh() }
          catch (error) { $('error').textContent = error.message; button.disabled = false }
        })
        buttons.append(button)
      }
      if (field) answer('填写并继续', 'done', true)
      answer('做完了', 'done')
      answer('不做了', 'cancel')
    }
    if (op.attachPrompt) {
      const decideBtn = (label, approve, color) => {
        const button = document.createElement('button')
        button.textContent = label
        if (color) button.style.background = color
        button.addEventListener('click', async () => {
          button.disabled = true
          button.textContent = '处理中…'
          try {
            await ask({ type: 'attach-decide', id: op.attachPrompt.id, approve })
            $('error').textContent = ''
          } catch (error) {
            $('error').textContent = error.message
            button.disabled = false
          }
          await refresh()
        })
        buttons.append(button)
      }
      decideBtn('允许复用此标签', true, '#1e8e3e')
      decideBtn('拒绝', false, '#782222')
    }
    for (const action of op.buttons ?? []) {
      const button = document.createElement('button')
      button.textContent = action.label; button.disabled = !action.enabled; button.style.background = action.color
      button.addEventListener('click', async () => {
        button.disabled = true; button.textContent = '处理中…'
        try { await ask({ type: 'press', tabId: op.tabId, action: action.action }); $('error').textContent = '' } catch (error) { $('error').textContent = error.message }
        await refresh()
      })
      buttons.append(button)
    }
    item.append(buttons)
    return item
  }))
}

async function refresh() {
  try {
    const status = await ask({ type: 'status' })
    render(status)
    renderOps(status.connected ? await ask({ type: 'operated' }) : [])
    renderRecording(await ask({ type: 'recording' }))
    $('error').textContent = ''
  } catch (error) { $('error').textContent = error.message }
}
async function refreshTrustedSites() {
  try { $('trusted-sites').value = (await ask({ type: 'trusted-sites-get' })).join('\n') } catch (error) { $('error').textContent = error.message }
}
$('trusted-sites-save').addEventListener('click', async () => {
  const button = $('trusted-sites-save'); button.disabled = true
  try {
    const sites = await ask({ type: 'trusted-sites-set', sites: $('trusted-sites').value.split(/\r?\n|,/).map(value => value.trim()).filter(Boolean) })
    $('trusted-sites').value = sites.join('\n'); $('error').textContent = '白名单已保存'
  } catch (error) { $('error').textContent = error.message } finally { button.disabled = false }
})
let recordingActive = false
function renderRecording(state) {
  recordingActive = state.active
  $('record').textContent = state.active ? '结束录制' : '录制此标签页'
  $('record-state').textContent = state.active ? `已录 ${state.steps} 步` : state.latest ? `草稿已就绪 · ${state.latest.steps} 步` : ''
}
$('record').addEventListener('click', async () => {
  $('record').disabled = true
  try { renderRecording(await ask({ type: 'recording', action: recordingActive ? 'stop' : 'start' })) }
  catch (error) { $('error').textContent = error.message }
  finally { $('record').disabled = false }
})
$('reconnect').addEventListener('click', async () => { try { render(await ask({ type: 'reconnect' })) } catch (error) { $('error').textContent = error.message } })

// Where the group's tabs open (tabs.js reads it when a session opens a tab).
const WINDOW_KEY = 'tabWindow'
const note = separate => { $('separate-note').textContent = separate
  ? '助手的标签页在一个不抢焦点的独立窗口里，不会切换你正在看的标签页。'
  : '助手的标签页在你当前的窗口里；它操作或在预览时，会切到它的标签页。' }
let windowChosen = false
chrome.storage.local.get(WINDOW_KEY).then(value => { if (!value[WINDOW_KEY]) return; windowChosen = true; const separate = value[WINDOW_KEY].separate === true; $('separate').checked = separate; note(separate) })
$('separate').addEventListener('change', async () => {
  const separate = $('separate').checked
  windowChosen = true
  await chrome.storage.local.set({ [WINDOW_KEY]: { separate } }); note(separate)
})

refresh()
refreshTrustedSites()
setInterval(refresh, 2000)
