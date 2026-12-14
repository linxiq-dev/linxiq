#!/usr/bin/env node
// Does a browser that linxiq operates still pass the public bot-detection pages? Run it before each release.
//
//   node products/linxiq-browser/tools/detection-check.mjs <device> [--as <agent>] [--pace human|fast] [--out result.json] [--dump <dir>] [--only <page>]
//
// <device> is a browser of your linxiq account (for example MacBook/Edge, or <device id>/Edge when two computers share a name). The two sign-in pages (deviceandbrowserinfo's
// interactions test and fingerprint-scan's behaviour playground) get a made-up address and password: nothing real is
// submitted. Each page's verdict is read from its text; a page whose text changed shows as "unread" with its start.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
const option = name => { const at = args.indexOf(name); return at >= 0 ? args.splice(at, 2)[1] : undefined }
const as = option('--as'), pace = option('--pace') ?? 'human', out = option('--out'), dump = option('--dump'), only = option('--only')
const [device] = args
if (!device) { console.error('usage: detection-check.mjs <device> [--as <agent>] [--pace human|fast] [--out result.json]'); process.exit(2) }
const cli = process.env.LINXIQ_CLI ?? (existsSync(join(homedir(), '.local/bin/linxiq')) ? join(homedir(), '.local/bin/linxiq') : 'linxiq')
const FAKE = { email: 'nobody.test@example.com', password: 'Fake-pass-123!' }
const session = `detection-check-${process.pid}`

function call(request) {
  const argv = ['call', device, 'browser', 'browser', JSON.stringify({ session, task: 'Bot-detection regression check', pace, observe: false, ...request })]
  if (as) argv.push('--as', as)
  let stdout, stderr = ''
  // The command exits non-zero when the page reported problems of its own; its answer is still on stdout.
  try { stdout = execFileSync(cli, argv, { encoding: 'utf8', timeout: 170_000, maxBuffer: 16 << 20, stdio: ['ignore', 'pipe', 'pipe'] }) }
  catch (error) { stdout = String(error.stdout ?? ''); stderr = String(error.stderr ?? '') }
  // Notes for the operator (another operator on the same computer) follow the answer on lines of their own.
  const answer = stdout.split('\n').filter(line => !line.startsWith('[linxiq]')).join('\n')
  try { return JSON.parse(answer) } catch { return { success: false, error: `${stderr}${stdout}`.trim().slice(0, 300) } }
}
let current = ''
/** The page text a step read; with --dump it is also saved, one file per page, to see why a verdict came out as it did. */
const text = (reply, step) => {
  const page = reply.reads?.filter(read => read.action === 'text').at(step ?? -1)?.text ?? ''
  if (dump && page) { mkdirSync(dump, { recursive: true }); writeFileSync(join(dump, `${current.replace(/[^a-z0-9]+/gi, '-')}.txt`), page) }
  return page
}
const opened = (url, waitMs, until) => {
  const reply = call({ action: 'steps', steps: [{ action: 'open', url }, ...(until ? [{ action: 'wait', waitFor: { text: until }, timeoutMs: 30000 }] : []), { action: 'wait', waitMs }, { action: 'text', maxChars: 100000 }] })
  if (reply.success === false) throw new Error(reply.error)
  return text(reply)
}
const refOf = query => call({ action: 'find', query }).found?.find(found => found.role === 'textbox' || found.role === 'button')?.ref
function signIn(url, fields, submit, waitMs) {
  opened(url, 1500, submit)
  const refs = [...fields.map(refOf), refOf(submit)]
  if (refs.some(ref => !ref)) throw new Error(`the form was not found (${[...fields, submit].join(', ')})`)
  const reply = call({ action: 'steps', steps: [
    { action: 'fill', ref: refs[0], text: FAKE.email }, { action: 'fill', ref: refs[1], text: FAKE.password },
    { action: 'click', ref: refs[2] }, { action: 'wait', waitMs }, { action: 'text', maxChars: 100000 }] })
  if (reply.success === false) throw new Error(reply.error)
  return text(reply)
}
/** deviceandbrowserinfo's verdict and the details it set to true. */
function castle(page) {
  const verdict = /You are (human|a bot)/.exec(page)?.[1]
  const json = /Raw detection details\s*(?:Copy\s*)?(\{[\s\S]*?\n\})/.exec(page)?.[1]
  let flags = []
  try { flags = Object.entries(JSON.parse(json).details).filter(([, value]) => value === true).map(([name]) => name) } catch {}
  return verdict && { pass: verdict === 'human', verdict: `You are ${verdict}`, flagged: flags }
}

const CHECKS = [
  ['rebrowser-bot-detector', () => {
    const page = opened('https://bot-detector.rebrowser.net/', 6000)
    const tests = [...page.matchAll(/^(🟢|🔴|🟡|⚪️?)\s+(\w+)/gmu)].map(([, mark, name]) => ({ mark, name }))
    if (!tests.length) return
    // On Edge "useragent" is red by design: it looks for the Google Chrome brand.
    const red = tests.filter(test => test.mark === '🔴' || test.mark === '🟡').map(test => test.name)
    const edge = /Edg\//.test(page)
    const real = red.filter(name => !(edge && name === 'useragent'))
    return { pass: !real.length, verdict: `${tests.filter(test => test.mark === '🟢').length} green, ${red.length} red/yellow`, flagged: red, ...(edge && red.includes('useragent') ? { note: 'useragent is red on Edge by design' } : {}) }
  }],
  ['bot.sannysoft.com', () => {
    const page = opened('https://bot.sannysoft.com/', 4000)
    if (!/Intoli\.com tests/.test(page)) return
    const failed = [...page.matchAll(/^([^\t\n]+)(?:\n\([^)]*\))?\n?\t[^\n]*\bfailed\b/gm)].map(match => match[1].trim())
    const warned = [...page.matchAll(/^([A-Z][A-Z_]+)\t(WARN|FAIL|fail|warn)\b/gm)].map(match => `${match[1]} ${match[2]}`)
    return { pass: !failed.length && !warned.length, verdict: failed.length || warned.length ? 'some failed' : 'all passed', flagged: [...failed, ...warned] }
  }],
  ['BrowserScan bot detection', () => {
    const page = opened('https://www.browserscan.net/bot-detection', 8000)
    const verdict = /Test Results:\s*(\w+)/.exec(page)?.[1]
    if (!verdict) return
    const abnormal = [...page.matchAll(/^([^\n]{2,40})\n(Abnormal|Robot|Bot|Detected|Suspicious)$/gm)].map(match => `${match[1]}: ${match[2]}`)
    return { pass: verdict === 'Normal' && !abnormal.length, verdict, flagged: abnormal }
  }],
  ['deviceandbrowserinfo: Are you a bot', () => castle(opened('https://deviceandbrowserinfo.com/are_you_a_bot', 5000))],
  ['deviceandbrowserinfo: sign-in interactions', () => castle(signIn('https://deviceandbrowserinfo.com/are_you_a_bot_interactions', ['Email address', 'Password'], 'Login', 4000))],
  ['fingerprint-scan behaviour', () => {
    const page = signIn('https://fingerprint-scan.com/behavior', ['Email address', 'Password'], 'Sign in and analyze', 14000)
    const score = /Bot score\s*\n(\d+)\s*\n\/100\s*\n([^\n]+)/.exec(page)
    if (!score) return
    const parts = Object.fromEntries([...page.matchAll(/^(Hardware \/ OS|Browser|Network \/ proxy|Behaviour)\n(?:\+(\d+)\n)?(Low|Medium|High)$/gm)].map(([, name, points, level]) => [name, `${level}${points ? ` +${points}` : ''}`]))
    // The network part scores the address the browser goes out from (a proxy or a data centre counts against it), not
    // how it is operated: it is shown, not judged.
    // A behaviour of Medium +5 comes in about one run of three at human pace (12-13, cause not found: the page gives
    // only the category); it is noted, not failed. Anything more is a failure.
    const judged = Object.entries(parts).filter(([name]) => name !== 'Network / proxy')
    const slight = level => level === 'Medium +5'
    const notes = [
      ...(parts['Network / proxy'] && !parts['Network / proxy'].startsWith('Low') ? [`network ${parts['Network / proxy']}: the address it goes out from, not judged`] : []),
      ...(slight(parts.Behaviour ?? '') ? ['behaviour Medium +5: seen in about a third of runs'] : []),
    ]
    return { pass: judged.length === 3 && judged.every(([name, level]) => level.startsWith('Low') || name === 'Behaviour' && slight(level)), verdict: `${score[1]}/100 ${score[2]}`,
      flagged: judged.filter(([, level]) => !level.startsWith('Low')).map(([name, level]) => `${name} ${level}`),
      ...(notes.length ? { note: notes.join('; ') } : {}), parts }
  }],
]

// Stop at once when the browser itself cannot be reached (a name that two computers share, a browser not running).
const reach = call({ action: 'tabs' })
if (reach.success === false) { console.error(`${device}: ${reach.error}`); process.exit(2) }

const results = []
for (const [name, check] of CHECKS.filter(([name]) => !only || name.toLowerCase().includes(only.toLowerCase()))) {
  const started = Date.now()
  current = name
  let result
  try { result = check() ?? { pass: false, verdict: 'unread', note: 'the page text did not have the expected shape' } }
  catch (error) { result = { pass: false, verdict: 'error', note: String(error.message ?? error).slice(0, 300) } }
  results.push({ name, ...result, seconds: Math.round((Date.now() - started) / 1000) })
  const last = results.at(-1)
  console.log(`${last.pass ? 'pass' : 'FAIL'}  ${name}: ${last.verdict}${last.flagged?.length ? ` (${last.flagged.join(', ')})` : ''}${last.note ? ` [${last.note}]` : ''}  ${last.seconds} s`)
}
call({ action: 'close' })
if (out) writeFileSync(out, JSON.stringify({ device, pace, at: new Date().toISOString(), results }, null, 1) + '\n')
process.exit(results.every(result => result.pass) ? 0 : 1)
