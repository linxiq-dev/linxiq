/**
 * Speech from the home on this computer (owner, 2026-11-21: the Agent's `say` can name a linxiq computer). The home
 * synthesizes the words and sends a WAV recording (`link.say`); it is played here with the system's own player, one
 * recording after another, in the person's session (a service install plays it through the session host), so it is
 * heard there.
 */
import { desktopSpawn } from '../../core/shared/desktop-spawn.js'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MAX_BYTES = 8 * 1024 * 1024
const PLAY_MS = 120_000
/**
 * Every recording is heard from its first word, without waiting (owner, 2026-11-21: example-pc lost its first few words;
 * two seconds of silence before them felt slow). Outputs that sleep when nothing plays — a monitor's HDMI/DisplayPort
 * speakers, example-pc's default — stay muted for about WAKE_MS after a sound starts. On Windows, from the first
 * recording on, a keeper plays an inaudible sound in a loop so the output stays awake (keepOutputAwake); while it is
 * awake a recording starts AWAKE_OPENING_MS before its first sound, while it is waking the opening covers the rest of
 * WAKE_MS. Elsewhere recordings play as they are.
 */
const WAKE_MS = 2000
const AWAKE_OPENING_MS = 150
const QUIET_LEVEL = 300 // about -40 dBFS
let queue = Promise.resolve()
let keeper = null // { child, since }

/**
 * The player: [command, args], and whether the recording goes in on its stdin. Windows plays it from stdin, in the
 * person's session (a service install's runtime is SYSTEM, whose temporary folder they cannot read).
 */
export function playerFor(file, platform = process.platform) {
  if (platform === 'win32') return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$m = New-Object IO.MemoryStream; [Console]::OpenStandardInput().CopyTo($m); $m.Position = 0; (New-Object System.Media.SoundPlayer $m).PlaySync()'], true]
  if (platform === 'darwin') return ['afplay', [file], false]
  return ['paplay', [file], false]
}

/** Whether [wav] is a RIFF/WAVE recording this computer will play. */
export function isWav(wav) {
  return Buffer.isBuffer(wav) && wav.length > 44 && wav.length <= MAX_BYTES && wav.toString('latin1', 0, 4) === 'RIFF' && wav.toString('latin1', 8, 12) === 'WAVE'
}

/**
 * [wav] with [ms] of silence before its first sound: its quiet opening is cut or lengthened to that. A PCM16 recording
 * only; any other is returned as it is.
 */
export function withOpening(wav, ms) {
  let fmt = null
  for (let offset = 12; offset + 8 <= wav.length;) {
    const id = wav.toString('latin1', offset, offset + 4), size = wav.readUInt32LE(offset + 4), body = offset + 8
    if (id === 'fmt ' && size >= 16 && body + 16 <= wav.length) fmt = { format: wav.readUInt16LE(body), rate: wav.readUInt32LE(body + 4), align: wav.readUInt16LE(body + 12), bits: wav.readUInt16LE(body + 14) }
    if (id === 'data') {
      if (fmt?.format !== 1 || fmt.bits !== 16 || !fmt.align || !fmt.rate) return wav
      const end = Math.min(body + size, wav.length)
      let quiet = body
      while (quiet + 1 < end && Math.abs(wav.readInt16LE(quiet)) < QUIET_LEVEL) quiet += 2
      const change = (Math.round(fmt.rate * ms / 1000) - Math.floor((quiet - body) / fmt.align)) * fmt.align
      if (!change) return wav
      const out = change > 0
        ? Buffer.concat([wav.subarray(0, body), Buffer.alloc(change), wav.subarray(body)])
        : Buffer.concat([wav.subarray(0, body), wav.subarray(body - change)])
      out.writeUInt32LE(end - body + change, offset + 4)
      out.writeUInt32LE(out.length - 8, 4)
      return out
    }
    offset = body + size + (size & 1)
  }
  return wav
}

/** A second of an inaudible sound (8 kHz, the smallest PCM16 step up and down): what the keeper loops. */
function inaudible() {
  const pcm = Buffer.alloc(16000)
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(i % 4 ? -1 : 1, i)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'latin1'); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVEfmt ', 8, 'latin1')
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(8000, 24)
  header.writeUInt32LE(16000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36, 'latin1'); header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

/**
 * Keep this computer's sound output awake (Windows): a player in the person's session loops an inaudible sound until
 * this runtime ends (its stdin closes) or the session host goes; the next recording starts it again.
 */
export function keepOutputAwake({ platform = process.platform, log = () => {} } = {}) {
  if (platform !== 'win32' || keeper) return
  const sound = inaudible()
  const script = `$in = [Console]::OpenStandardInput(); $b = New-Object byte[] ${sound.length}; $o = 0; while ($o -lt $b.Length) { $r = $in.Read($b, $o, $b.Length - $o); if ($r -le 0) { exit }; $o += $r }; $p = New-Object System.Media.SoundPlayer (New-Object IO.MemoryStream (,$b)); $p.PlayLooping(); $one = New-Object byte[] 1; while ($in.Read($one, 0, 1) -gt 0) {}`
  let child
  try { child = desktopSpawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true }) } catch (error) { log(`speech: cannot keep the sound output awake: ${error?.message ?? error}`); return }
  const mine = { child, since: Date.now() }
  keeper = mine
  const gone = reason => { if (keeper === mine) { keeper = null; log(`speech: the sound output keeper ended (${reason})`) } }
  child.on('error', error => gone(error?.message ?? error))
  child.on('exit', (code, signal) => gone(signal ?? code))
  child.stdin.on('error', () => {})
  child.stdin.write(sound)
}

/** The silence a recording starts with now, in ms, or null to play it as it is. */
function openingNow(platform, now = Date.now()) {
  if (platform !== 'win32') return null
  if (!keeper) return WAKE_MS
  return Math.max(AWAKE_OPENING_MS, WAKE_MS - (now - keeper.since))
}

/**
 * Queue [audioBase64] (a WAV recording) for playing, heard from its first word (keepOutputAwake). Resolves once it is
 * queued; [log] hears what failed later (no player, a player error).
 */
export function playSpeech(audioBase64, { platform = process.platform, log = () => {} } = {}) {
  const wav = Buffer.from(typeof audioBase64 === 'string' ? audioBase64 : '', 'base64')
  if (!isWav(wav)) throw Object.assign(new Error('Not a WAV recording this computer can play'), { code: 'INVALID_ARGUMENT' })
  keepOutputAwake({ platform, log })
  queue = queue.then(() => { const ms = openingNow(platform); return play(ms === null ? wav : withOpening(wav, ms), platform) }).catch(error => log(`speech: ${error?.message ?? error}`))
  return { queued: true }
}

async function play(wav, platform) {
  const viaStdin = playerFor('', platform)[2]
  const dir = viaStdin ? null : mkdtempSync(join(tmpdir(), 'linxiq-say-'))
  const file = dir ? join(dir, 'say.wav') : ''
  if (file) writeFileSync(file, wav)
  try {
    await new Promise((resolve, reject) => {
      const [command, args] = playerFor(file, platform)
      const child = desktopSpawn(command, args, { stdio: [viaStdin ? 'pipe' : 'ignore', 'ignore', 'ignore'], windowsHide: true })
      const timer = setTimeout(() => child.kill(), PLAY_MS)
      child.on('error', error => { clearTimeout(timer); reject(error) })
      child.on('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}`)) })
      if (viaStdin) { child.stdin.on('error', () => {}); child.stdin.end(wav) }
    })
  } finally { if (dir) rmSync(dir, { recursive: true, force: true }) }
}
