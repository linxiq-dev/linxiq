/**
 * Jev on the controller: an Agent's `linxiq mcp` lets Jev decide its intent and goal calls (agent-decision.js), and
 * the person turns that on or off on this computer (the Agent 接入 page, `linxiq jev`), apart from DSH.
 *
 *   <home>/jev.json        { enabled?, endpoint?, model?, minConfidence?, proxy? }: enabled is the person's choice
 *   <home>/jev.key         the API key alone, readable by this user only
 *   <home>/jev-check.json  the last check of a key with the decision service (a digest of the key, never the key)
 *
 * The key, the first found: the environment variable JEV_API_KEY (or LINXIQ_JEV_API_KEY); the file that
 * JEV_API_KEY_FILE names; jev.key; the key in DSH's decision settings (DSH_JEV_CONFIG, else ~/.dsh). A key from the
 * environment stays in memory. Endpoint and model: jev.json, else DSH's settings, else Jev's defaults.
 *
 * On or off: the person's choice once they made one. Until then Jev is on when there is a key that the decision
 * service accepts: it is checked when linxiq or an Agent's MCP server starts, again after 10 minutes at the most.
 */
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { JevSettingsStore, decisionDefaults, proxyDefaults } from '../../core/sdk/device/jev-settings.js'
import { testJevConnection } from '../../core/sdk/jev/client.js'

export const JEV_KEY_VARIABLES = ['JEV_API_KEY', 'LINXIQ_JEV_API_KEY']
export const JEV_KEY_FILE_VARIABLE = 'JEV_API_KEY_FILE'
const CHECK_TTL_MS = 10 * 60_000

export const jevFiles = home => ({ settings: join(home, 'jev.json'), key: join(home, 'jev.key'), check: join(home, 'jev-check.json') })

const cleanKey = text => {
  const key = String(text ?? '').trim()
  return key && key.length <= 8192 && !/\s/.test(key) ? key : undefined
}
const readKeyFile = file => { try { return cleanKey(readFileSync(file, 'utf8')) } catch { return undefined } }
const keyDigest = key => createHash('sha256').update(key).digest('hex').slice(0, 16)
const readJson = file => { try { const value = JSON.parse(readFileSync(file, 'utf8')); return value && typeof value === 'object' && !Array.isArray(value) ? value : {} } catch { return {} } }

function writePrivate(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, text, { mode: 0o600 })
  // %LOCALAPPDATA% is the user's own on Windows; elsewhere the mode keeps it to this user.
  if (process.platform !== 'win32') chmodSync(temporary, 0o600)
  renameSync(temporary, file)
}

/** The key and where it came from (source env | env-file | file | dsh, detail: the variable or the file); undefined without one. */
export function findJevKey({ home, env = process.env, dshFile }) {
  for (const name of JEV_KEY_VARIABLES) {
    const key = cleanKey(env[name])
    if (key) return { key, source: 'env', detail: name }
  }
  if (env[JEV_KEY_FILE_VARIABLE]) {
    const key = readKeyFile(env[JEV_KEY_FILE_VARIABLE])
    if (key) return { key, source: 'env-file', detail: env[JEV_KEY_FILE_VARIABLE] }
  }
  const file = jevFiles(home).key, own = readKeyFile(file)
  if (own) return { key: own, source: 'file', detail: file }
  if (dshFile && existsSync(dshFile)) {
    try {
      const key = cleanKey(new JevSettingsStore(dshFile).provider('jev').apiKey)
      if (key) return { key, source: 'dsh', detail: dshFile }
    } catch {}
  }
  return undefined
}

/**
 * The Jev of this computer's person, for one process: { status, check, setEnabled, resetChoice, saveKey, clearKey,
 * store }. `test` checks a key with the decision service (testJevConnection).
 */
export function createJevControl({ home, env = process.env, dshFile, test = testJevConnection, now = Date.now, ttlMs = CHECK_TTL_MS }) {
  const files = jevFiles(home)
  let checking = null

  function settingsFor(found) {
    let base = { ...decisionDefaults.jev, proxy: { ...proxyDefaults } }
    if (dshFile && existsSync(dshFile)) {
      try {
        const dsh = new JevSettingsStore(dshFile).provider('jev')
        base = { ...base, endpoint: dsh.endpoint, model: dsh.model, minConfidence: dsh.minConfidence, proxy: dsh.proxy ?? base.proxy }
      } catch {}
    }
    const own = readJson(files.settings)
    if (typeof own.endpoint === 'string' && own.endpoint) base.endpoint = own.endpoint
    if (typeof own.model === 'string' && own.model) base.model = own.model
    if (typeof own.minConfidence === 'number' && own.minConfidence >= 0 && own.minConfidence <= 1) base.minConfidence = own.minConfidence
    if (own.proxy && typeof own.proxy.enabled === 'boolean' && typeof own.proxy.url === 'string') base.proxy = { enabled: own.proxy.enabled, url: own.proxy.url }
    return { ...base, provider: 'jev', apiKey: found?.key ?? '' }
  }

  /** The last check of this key at this endpoint, when it is recent enough. */
  function lastCheck(found, settings) {
    const saved = readJson(files.check)
    if (!found || saved.key !== keyDigest(found.key) || saved.endpoint !== settings.endpoint) return undefined
    return saved
  }

  function status() {
    const found = findJevKey({ home, env, dshFile })
    const settings = settingsFor(found)
    const own = readJson(files.settings)
    const choice = typeof own.enabled === 'boolean' ? own.enabled : null
    const checked = lastCheck(found, settings)
    const available = checked?.ok === true
    const enabled = Boolean(found) && (choice === true || (choice === null && available))
    const reason = !found ? 'no-key' : choice === false ? 'off' : checked && !checked.ok ? 'check-failed' : !checked && choice === null ? 'not-checked' : null
    return {
      enabled, choice, available, reason,
      key: found ? { source: found.source, detail: found.detail } : null,
      check: checked ? { ok: checked.ok, at: checked.at, ...(checked.error ? { error: checked.error } : {}), ...(checked.latencyMs ? { latencyMs: checked.latencyMs } : {}) } : null,
      endpoint: settings.endpoint, model: settings.model,
      files: { key: files.key, settings: files.settings },
    }
  }

  /** Check the key with the decision service (once per 10 minutes unless forced); the new status. */
  async function check({ force = false } = {}) {
    const found = findJevKey({ home, env, dshFile })
    if (!found) return status()
    const settings = settingsFor(found)
    const previous = lastCheck(found, settings)
    if (!force && previous && now() - Date.parse(previous.at) < ttlMs) return status()
    checking ??= (async () => {
      let result
      try {
        const answer = await test(settings, { timeoutMs: 10_000 })
        result = { ok: true, ...(answer?.latencyMs ? { latencyMs: answer.latencyMs } : {}) }
      } catch (error) {
        result = { ok: false, error: String(error?.message ?? error).slice(0, 200) }
      }
      try { writePrivate(files.check, JSON.stringify({ key: keyDigest(found.key), endpoint: settings.endpoint, at: new Date(now()).toISOString(), ...result }, null, 2) + '\n') } catch {}
    })().finally(() => { checking = null })
    await checking
    return status()
  }

  function writeSettings(change) {
    const own = readJson(files.settings)
    change(own)
    writePrivate(files.settings, JSON.stringify(own, null, 2) + '\n')
  }

  return {
    status, check,
    /** The person's choice: on or off from now on. */
    setEnabled: enabled => { writeSettings(own => { own.enabled = Boolean(enabled) }); return status() },
    /** Back to the default: on with a key that works. */
    resetChoice: () => { writeSettings(own => { delete own.enabled }); return status() },
    saveKey: key => {
      const clean = cleanKey(key)
      if (!clean) throw new Error('Jev API key 不能为空，也不能带空格或换行')
      writePrivate(files.key, clean + '\n')
      rmSync(files.check, { force: true })
      return status()
    },
    clearKey: () => { rmSync(files.key, { force: true }); rmSync(files.check, { force: true }); return status() },
    /** A settings store for the decision code (read/get/provider), with this computer's choice and key. */
    store: () => {
      const read = () => {
        const found = findJevKey({ home, env, dshFile })
        return { ...settingsFor(found), enabled: status().enabled }
      }
      return {
        read,
        provider: name => name === 'jev' ? read() : { ...decisionDefaults[name], provider: name, proxy: { ...proxyDefaults } },
        get: () => {
          const value = read()
          return { enabled: value.enabled, provider: 'jev', model: value.model, minConfidence: value.minConfidence,
            revision: createHash('sha256').update(JSON.stringify([value.enabled, value.endpoint, value.model, value.minConfidence, value.apiKey ? keyDigest(value.apiKey) : ''])).digest('hex') }
        },
      }
    },
  }
}

/** How the person adds a key, for the page and the CLI. */
export function jevKeyHelp({ platform = process.platform, keyFile } = {}) {
  return {
    env: platform === 'win32'
      ? 'setx JEV_API_KEY "<你的 Jev API key>"   （设置后重启 Agent 和灵栖才能读到）'
      : 'echo \'export JEV_API_KEY="<你的 Jev API key>"\' >> ~/.zshrc   （或 ~/.bashrc；重开终端并重启 Agent 后生效）',
    file: `linxiq jev key   （在提示处粘贴 key，保存到 ${keyFile ?? '<灵栖目录>/jev.key'}，只有本人可读）`,
    fileVariable: `${JEV_KEY_FILE_VARIABLE}=<密钥文件的路径>   （key 放在自己的文件里时，让灵栖从这个文件读）`,
  }
}
