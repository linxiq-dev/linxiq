/**
 * How linxiq looks on the screen (栖): the one place its colours and sizes are written down. The dot is an Agent, the
 * thick round line with a corner is the branch it sits on; white cards (dark ones where the system is dark); nothing moves
 * once it is there. The person's own pen is orange, and nothing else is.
 *
 *   node scripts/look.mjs   writes pages/src/look.css (the canvas's pages) and tray/src/look.rs (what the tray draws);
 *                           tests/canvas-look.test.mjs fails when they are not what this file says
 */

export const LIGHT = { card: '#ffffff', ink: '#18181b', quiet: '#6b6b74', line: '#ececf0', soft: '#f4f4f6', over: '#e8e8ec', button: '#2563eb', bad: '#dc2626' }
export const DARK = { card: '#12151c', ink: '#f4f4f5', quiet: '#a1a1aa', line: '#272c37', soft: '#1d222c', over: '#2a303c', button: '#2f6bf0', bad: '#f87171' }
/** linxiq's own two colours, one into the other: the dot and the branch. */
export const BRAND = ['#3d6bff', '#15b8d4']
export const PERSON = '#ff8a3d'
export const SIZE = { round: 18, press: 11, chip: 12, title: 20, text: 15, small: 13, pen: 6, rim: 11, enter: 400 }

/** Each kind of Agent has one colour wherever it shows: [light surroundings, dark ones]. */
const AGENTS = [
  [/claude/i, '#8b5cf6'], [/antigravity|\bagy\b/i, '#16a34a'], [/gemini/i, '#0891b2'], [/cursor/i, '#475569', '#94a3b8'], [/codebuddy/i, '#db2777'],
  [/opencode/i, '#65a30d'], [/grok/i, '#18181b', '#ffffff'],
]
const OTHER = '#64748b'
/** The colours of the Agent that calls itself `name` (and is the program `assistant`): { dot: [from, to], dark: [from, to] }. */
export function agentLook(name, assistant = '') {
  const said = `${assistant} ${name ?? ''}`
  if (/codex|chatgpt|openai|^\s*(?:灵栖|linxiq)|AI 公司/i.test(said)) return { dot: BRAND, dark: BRAND }
  const [, light = OTHER, dark = light] = AGENTS.find(([pattern]) => pattern.test(said)) ?? []
  return { dot: [light, light], dark: [dark, dark] }
}

const variables = colors => Object.entries(colors).map(([name, value]) => `--${name}: ${value}`).join('; ')
export function css() {
  return `/* Written by look.js: change it there. */
:root { ${variables(LIGHT)}; --from: ${BRAND[0]}; --to: ${BRAND[1]}; --person: ${PERSON}; --round: ${SIZE.round}px; --press: ${SIZE.press}px; --chip: ${SIZE.chip}px; --title: ${SIZE.title}px; --text: ${SIZE.text}px; --small: ${SIZE.small}px; --enter: ${SIZE.enter}ms; color-scheme: light dark; }
@media (prefers-color-scheme: dark) { :root { ${variables(DARK)} } }
@media (prefers-contrast: more) { :root { --quiet: var(--ink) } }
* { box-sizing: border-box }
html, body { margin: 0; background: transparent; overflow: hidden }
body { font: ${SIZE.text}px/1.6 -apple-system, "PingFang SC", "Microsoft YaHei UI", "Segoe UI", sans-serif; color: var(--ink); -webkit-font-smoothing: antialiased; cursor: default; user-select: none; -webkit-user-select: none }
button { font: inherit; color: inherit; border: 0; background: none; padding: 0 }
[hidden] { display: none !important }
.dot { flex: none; width: 12px; height: 12px; border-radius: 50%; background: linear-gradient(135deg, var(--from), var(--to)) }
.chip { background: var(--card); color: var(--ink); border-radius: var(--chip); padding: 5px 13px; font-weight: 500; box-shadow: 0 4px 14px rgba(27, 42, 74, .2), 0 0 0 .5px rgba(27, 42, 74, .12) }
:focus-visible { outline: 2px solid var(--button); outline-offset: 2px }
`
}
const rgb = hex => `[${[1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16)).join(', ')}]`
export function rust() {
  const colors = (name, from) => Object.entries(from).map(([key, value]) => `pub const ${name}_${key.toUpperCase()}: [u8; 3] = ${rgb(value)};`).join('\n')
  return `//! Written by look.js: change it there.
#![allow(dead_code)]
${colors('LIGHT', LIGHT)}
${colors('DARK', DARK)}
pub const BRAND: [[u8; 3]; 2] = [${BRAND.map(rgb).join(', ')}];
pub const PERSON: [u8; 3] = ${rgb(PERSON)};
pub const ROUND: f32 = ${SIZE.round}.0;
pub const PRESS: f32 = ${SIZE.press}.0;
pub const PEN: f32 = ${SIZE.pen}.0;
pub const RIM: f32 = ${SIZE.rim}.0;
`
}
export const WRITTEN = { 'pages/src/look.css': css, 'tray/src/look.rs': rust }
