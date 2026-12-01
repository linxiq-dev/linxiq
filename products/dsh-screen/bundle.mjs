#!/usr/bin/env node
/**
 * Bundle dsh-screen with the part of GStreamer it needs, so devices need no GStreamer install,
 * administrator rights, Homebrew or apt:
 *
 *   node products/dsh-screen/bundle.mjs --out <dir> [--binary <dsh-screen>] [--gst-root <dir>]
 *                                    [--allow-missing <element,...>]   (CI hosts without a GPU/display)
 *                                    [--viewer-binary <linxiq-view>]   (macOS app)
 *
 * Layout (linxiq launches it with bundleEnvironment from products/linxiq-computer/computer/screen-engine.js):
 *   dsh-screen[.exe]   helper
 *   lib/               shared libraries (Windows: DLLs sit next to the exe instead)
 *   plugins/           the GStreamer plugins listed below
 *   libexec/           gst-plugin-scanner (Windows: next to the exe)
 *   bundle.json, NOTICE.txt
 *
 * Dependencies are collected from the binary, the plugins and the scanner: otool on macOS (paths
 * rewritten to @loader_path and re-signed ad hoc), ldd on Linux (LD_LIBRARY_PATH at launch), the
 * PE import tables on Windows. System libraries stay outside. The bundle is then verified by
 * running `dsh-screen --probe` inside it: every element must load from the bundle.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundleEnvironment } from '../linxiq-computer/computer/screen-engine.js'

const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const option = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined }
const platform = process.platform
const exe = platform === 'win32' ? '.exe' : ''
const out = resolve(option('--out') || join(here, 'dist', `dsh-screen-${platform}-${process.arch}`))
const binary = resolve(option('--binary') || join(here, 'target', 'release', `dsh-screen${exe}`))
const viewer = option('--viewer-binary')
const viewerOut = resolve(option('--viewer-out') || join(out, 'linxiq-view'))
const version = /^version = "([^"]+)"/m.exec(readFileSync(join(here, 'Cargo.toml'), 'utf8'))[1]

// Plugins: required ones fail the bundle when missing; optional ones are added when present.
const capture = { darwin: 'applemedia', win32: 'd3d11', linux: 'ximagesrc' }[platform]
// sctp carries the viewer's input data channel (0.3.0).
const REQUIRED = ['coreelements', 'videotestsrc', 'rawparse', 'videoconvertscale', 'videoparsersbad', 'rtp', 'rtpmanager', 'webrtc', 'dtls', 'srtp', 'nice', 'sctp', capture]
// app + jpeg + videocrop: the "frames" source (browser tabs, 0.6.0); without them browser video falls back to screenshots.
// Hardware encoders (preferred by dsh-screen, see src/encoders.rs): NVIDIA NVENC (nvcodec), Intel
// Quick Sync (qsv), AMD AMF (amfcodec) and VA-API (va). They load the GPU driver's runtime at run
// time and register their encoders only where that driver and device exist; macOS VideoToolbox
// is in applemedia.
const HARDWARE = { win32: ['nvcodec', 'qsv', 'amfcodec'], linux: ['nvcodec', 'va', 'qsv'], darwin: [] }[platform]
// The computer's sound (dsh-screen 0.10.0, Windows): WASAPI loopback, Opus; autodetect and the WASAPI sink also let
// linxiq's remote desktop window (which runs on this GStreamer) play the other computer's sound.
const AUDIO = { win32: ['wasapi', 'wasapi2', 'opus', 'audioconvert', 'audioresample', 'volume', 'autodetect'], linux: [], darwin: ['opus', 'audioconvert', 'audioresample', 'volume', 'autodetect', 'osxaudio'] }[platform]
const OPTIONAL = ['x264', 'openh264', 'rsrtp', 'app', 'jpeg', 'videocrop', ...HARDWARE, ...AUDIO]

const sh = (command, argv) => execFileSync(command, argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const regular = file => { try { return statSync(file).isFile() } catch { return false } }

// ---- platform discovery -------------------------------------------------------------------
function locations() {
  if (platform === 'darwin') {
    const brew = sh('brew', ['--prefix']).trim()
    const gst = option('--gst-root') || sh('brew', ['--prefix', 'gstreamer']).trim()
    return { pluginDirs: [join(brew, 'lib', 'gstreamer-1.0'), join(gst, 'lib', 'gstreamer-1.0')], scanner: join(gst, 'libexec', 'gstreamer-1.0', 'gst-plugin-scanner'), file: name => `libgst${name}.dylib` }
  }
  if (platform === 'linux') {
    const pluginsdir = sh('pkg-config', ['--variable=pluginsdir', 'gstreamer-1.0']).trim()
    let scannerDir = ''
    try { scannerDir = sh('pkg-config', ['--variable=pluginscannerdir', 'gstreamer-1.0']).trim() } catch { /* older pkg-config files */ }
    const scanner = [join(scannerDir, 'gst-plugin-scanner'), join(dirname(pluginsdir), 'gstreamer1.0', 'gstreamer-1.0', 'gst-plugin-scanner')].find(regular)
    return { pluginDirs: [pluginsdir], scanner, file: name => `libgst${name}.so` }
  }
  if (platform === 'win32') {
    const root = option('--gst-root') || process.env.GSTREAMER_1_0_ROOT_MSVC_X86_64
    if (!root) throw new Error('Pass --gst-root <GStreamer MSVC x86_64 root> or set GSTREAMER_1_0_ROOT_MSVC_X86_64')
    return { pluginDirs: [join(root, 'lib', 'gstreamer-1.0')], scanner: join(root, 'libexec', 'gstreamer-1.0', 'gst-plugin-scanner.exe'), file: name => `gst${name}.dll`, bin: join(root, 'bin') }
  }
  throw new Error(`Unsupported platform ${platform}`)
}

// ---- dependency readers -------------------------------------------------------------------
/** macOS: [{ ref, path }] for each non-system dependency (absolute, @rpath, @loader_path). */
function machoDeps(file) {
  const lines = sh('otool', ['-L', file]).split('\n').slice(1).map(l => l.trim().split(' (')[0]).filter(Boolean)
  let rpaths = null
  const rpathList = () => rpaths ??= sh('otool', ['-l', file]).split('cmd LC_RPATH').slice(1).map(block => /path (\S+)/.exec(block)?.[1]).filter(Boolean)
    .map(p => p.replace('@loader_path', dirname(realpathSync(file))).replace('@executable_path', dirname(realpathSync(file))))
  const deps = []
  for (const ref of lines) {
    if (ref.startsWith('/usr/lib/') || ref.startsWith('/System/')) continue
    let path = ref
    if (ref.startsWith('@loader_path/')) path = join(dirname(realpathSync(file)), ref.slice('@loader_path/'.length))
    else if (ref.startsWith('@rpath/')) path = rpathList().map(dir => join(dir, ref.slice('@rpath/'.length))).find(regular)
    else if (ref.startsWith('@')) continue
    if (!path || !regular(path)) throw new Error(`${basename(file)}: cannot resolve ${ref}`)
    if (basename(path) === basename(file) && realpathSync(path) === realpathSync(file)) continue // its own id
    deps.push({ ref, path: realpathSync(path) })
  }
  return deps
}

const LINUX_SYSTEM = /^(linux-vdso|ld-linux|libc\.|libm\.|libpthread|libdl\.|librt\.|libresolv|libgcc_s|libstdc\+\+|libX|libxcb|libXau|libXdmcp|libGL|libEGL|libGLX|libGLdispatch|libdrm|libbsd|libmd\.)/
/** Linux: [{ name, path }] from ldd, excluding the C runtime and the X11/GL stack. */
function elfDeps(file) {
  const deps = []
  for (const line of sh('ldd', [file]).split('\n')) {
    const match = /^\s*(\S+)\s+=>\s+(\S+)/.exec(line)
    if (!match) continue
    const [, name, path] = match
    if (LINUX_SYSTEM.test(name)) continue
    if (path === 'not' ) throw new Error(`${basename(file)}: ${name} not found`)
    deps.push({ name, path })
  }
  return deps
}

/** Windows: DLL names from the PE import and delay-import tables. */
function peImports(file) {
  const b = readFileSync(file)
  const pe = b.readUInt32LE(0x3c)
  if (b.toString('latin1', pe, pe + 4) !== 'PE\0\0') throw new Error(`${file} is not a PE file`)
  const sections = b.readUInt16LE(pe + 6), optionalSize = b.readUInt16LE(pe + 20), opt = pe + 24
  const dirs = opt + (b.readUInt16LE(opt) === 0x20b ? 112 : 96)
  const table = []
  for (let i = 0, s = opt + optionalSize; i < sections; i++, s += 40) table.push({ va: b.readUInt32LE(s + 12), size: Math.max(b.readUInt32LE(s + 8), b.readUInt32LE(s + 16)), raw: b.readUInt32LE(s + 20) })
  const offset = rva => { const s = table.find(t => rva >= t.va && rva < t.va + t.size); return s ? rva - s.va + s.raw : -1 }
  const name = rva => { const o = offset(rva); return o < 0 ? '' : b.toString('latin1', o, b.indexOf(0, o)) }
  const names = new Set()
  const imports = b.readUInt32LE(dirs + 8)
  for (let o = offset(imports); imports && o >= 0 && b.readUInt32LE(o + 12); o += 20) names.add(name(b.readUInt32LE(o + 12)))
  const delay = b.readUInt32LE(dirs + 13 * 8)
  for (let o = offset(delay); delay && o >= 0 && b.readUInt32LE(o + 4); o += 32) names.add(name(b.readUInt32LE(o + 4)))
  return [...names].filter(Boolean)
}

// ---- bundle ---------------------------------------------------------------------------------
const where = locations()
if (!regular(binary)) throw new Error(`${binary} not found; build it with cargo build --release`)
if (!where.scanner || !regular(where.scanner)) throw new Error('gst-plugin-scanner not found')
if (viewer && (platform !== 'darwin' || !regular(viewer))) throw new Error('--viewer-binary needs a built macOS linxiq-view')
if (option('--viewer-out') && !viewer) throw new Error('--viewer-out requires --viewer-binary')
rmSync(out, { recursive: true, force: true })
const libDir = platform === 'win32' ? out : join(out, 'lib')
const pluginOut = join(out, 'plugins'), scannerOut = platform === 'win32' ? out : join(out, 'libexec')
for (const dir of [out, libDir, pluginOut, scannerOut]) mkdirSync(dir, { recursive: true })

const plugins = [], missingOptional = []
for (const name of [...REQUIRED, ...OPTIONAL]) {
  const source = where.pluginDirs.map(dir => join(dir, where.file(name))).find(regular)
  if (source) plugins.push({ name, source: realpathSync(source) })
  else if (REQUIRED.includes(name)) throw new Error(`Required GStreamer plugin ${name} is not installed (${where.file(name)})`)
  else missingOptional.push(name)
}
if (!plugins.some(p => p.name === 'x264' || p.name === 'openh264') && platform !== 'darwin') throw new Error('No H.264 encoder plugin (x264 or openh264)')

const roots = [
  { source: realpathSync(binary), target: join(out, `dsh-screen${exe}`) },
  ...(viewer ? [{ source: realpathSync(viewer), target: viewerOut }] : []),
  { source: realpathSync(where.scanner), target: join(scannerOut, basename(where.scanner)) },
  ...plugins.map(p => ({ source: p.source, target: join(pluginOut, basename(p.source)) })),
]
const copy = (source, target) => { copyFileSync(source, target); chmodSync(target, 0o755) }
const libraries = new Map() // bundled name -> source
const queue = [...roots]
for (const item of roots) {
  mkdirSync(dirname(item.target), { recursive: true })
  copy(item.source, item.target)
}

if (platform === 'darwin') {
  const rewrites = new Map() // target -> [{ ref, name }]
  while (queue.length) {
    const item = queue.shift()
    const deps = machoDeps(item.source)
    rewrites.set(item.target, deps.map(d => ({ ref: d.ref, name: basename(d.path) })))
    for (const dep of deps) {
      const name = basename(dep.path)
      if (libraries.has(name)) { if (libraries.get(name) !== dep.path) throw new Error(`Two different libraries named ${name}`); continue }
      libraries.set(name, dep.path)
      const target = join(libDir, name); copy(dep.path, target); queue.push({ source: dep.path, target })
    }
  }
  for (const [target, deps] of rewrites) {
    const libraryPath = relative(dirname(target), libDir)
    const prefix = libraryPath ? `@loader_path/${libraryPath}/` : '@loader_path/'
    const argv = deps.flatMap(d => ['-change', d.ref, prefix + d.name])
    if (target.startsWith(libDir + '/') || target.startsWith(pluginOut + '/')) argv.push('-id', `@rpath/${basename(target)}`)
    if (argv.length) sh('install_name_tool', [...argv, target])
  }
  for (const target of rewrites.keys()) sh('codesign', ['--force', '--sign', '-', target])
} else if (platform === 'linux') {
  while (queue.length) {
    const item = queue.shift()
    for (const dep of elfDeps(item.source)) {
      if (libraries.has(dep.name)) continue
      libraries.set(dep.name, realpathSync(dep.path))
      const target = join(libDir, dep.name); copy(realpathSync(dep.path), target); queue.push({ source: dep.path, target })
    }
  }
} else {
  const available = new Map(readdirSync(where.bin).filter(f => f.toLowerCase().endsWith('.dll')).map(f => [f.toLowerCase(), join(where.bin, f)]))
  while (queue.length) {
    const item = queue.shift()
    for (const dll of peImports(item.source)) {
      const source = available.get(dll.toLowerCase())
      if (!source || libraries.has(dll.toLowerCase())) continue // system DLLs are not in GStreamer's bin
      libraries.set(dll.toLowerCase(), source)
      const target = join(libDir, basename(source)); copy(source, target); queue.push({ source, target })
    }
  }
}

// ---- verify: every element loads from the bundle --------------------------------------------
const probeEnv = platform === 'darwin' ? { ...process.env, LINXIQ_HOME: out } : process.env
const probe = spawnSync(join(out, `dsh-screen${exe}`), ['--probe'], { encoding: 'utf8', env: { ...probeEnv, ...bundleEnvironment(out, platform, probeEnv) }, timeout: 120_000 })
let report
try { report = JSON.parse(probe.stdout.trim().split('\n').pop()) } catch { throw new Error(`Probe failed: ${probe.stderr || probe.stdout || probe.error}`) }
const outside = Object.entries(report.elements || {}).filter(([, path]) => path && !resolve(path).startsWith(out))
const allowMissing = (option('--allow-missing') || '').split(',').filter(Boolean)
const missing = (report.missing || []).filter(name => !allowMissing.includes(name))
if (missing.length || !report.encoder || outside.length) throw new Error(`Bundle probe failed: missing ${missing.join(', ') || (report.encoder ? 'none' : 'an H.264 encoder')}; loaded outside the bundle: ${outside.map(([n, p]) => `${n} (${p})`).join(', ') || 'none'}`)
if (platform === 'darwin') {
  const binaries = new Set([...rewritesTargets(out), ...(viewer ? [viewerOut] : [])])
  const brew = sh('brew', ['--prefix']).trim()
  const leaks = [...binaries].filter(f => sh('otool', ['-L', f]).includes(brew))
  if (leaks.length) throw new Error(`Still linked to Homebrew: ${leaks.map(f => basename(f)).join(', ')}`)
}
function* rewritesTargets(dir) { for (const entry of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, entry.name); if (entry.isDirectory()) yield* rewritesTargets(p); else if (/\.dylib$|dsh-screen$|linxiq-view$|gst-plugin-scanner$/.test(entry.name)) yield p } }

// The probe's plugin registry belongs to the device that runs the bundle, not to the package.
for (const entry of readdirSync(out)) if (entry.startsWith('registry-')) rmSync(join(out, entry))
const gstVersion = String(report.gstreamer).replace(/^GStreamer\s+/, '')

// ---- metadata -------------------------------------------------------------------------------
const size = dir => readdirSync(dir, { withFileTypes: true }).reduce((sum, e) => sum + (e.isDirectory() ? size(join(dir, e.name)) : statSync(join(dir, e.name)).size), 0)
const files = { libraries: [...libraries.keys()].sort(), plugins: plugins.map(p => basename(p.source)).sort() }
writeFileSync(join(out, 'bundle.json'), JSON.stringify({ name: 'dsh-screen', version, platform: `${platform}-${process.arch}`, gstreamer: gstVersion, encoder: report.encoder, hardwarePlugins: plugins.filter(p => HARDWARE.includes(p.name)).map(p => p.name), congestionControl: report.congestionControl, missingOptional, ...files }, null, 2) + '\n')
writeFileSync(join(out, 'NOTICE.txt'), `dsh-screen ${version} with GStreamer ${gstVersion} components.

dsh-screen (products/dsh-screen in this repository) loads the bundled libraries and plugins at run time.
Bundled third-party components keep their own licenses:
- GStreamer core and plugins, GLib, libnice, ORC: LGPL-2.1-or-later (https://gstreamer.freedesktop.org/src/)
- x264 (libx264, GStreamer x264 plugin): GPL-2.0-or-later. Source: https://code.videolan.org/videolan/x264
- OpenSSL: Apache-2.0; libsrtp: BSD-3-Clause; usrsctp: BSD-3-Clause; libffi, PCRE2, zlib and others: their own permissive licenses
- gst-plugins-rs (rtpgccbwe), when present: MPL-2.0 / MIT / Apache-2.0
- Hardware encoder plugins (nvcodec, qsv, amfcodec, va), when present: LGPL-2.1-or-later; they use the GPU vendor's driver installed on the device, which is not bundled
- enigo (input injection, linked into dsh-screen): MIT
The exact binaries come from the GStreamer build of the packaging host (${platform === 'darwin' ? 'Homebrew' : platform === 'linux' ? 'the Linux distribution' : 'the official MSVC installer'}); their sources are available from the projects above.

Bundled libraries:
${files.libraries.map(f => '  ' + f).join('\n')}
Bundled plugins:
${files.plugins.map(f => '  ' + f).join('\n')}
`)
if (report.missing?.length) console.log(`Note: not available on this host (allowed): ${report.missing.join(', ')}`)
console.log(`Bundled dsh-screen ${version} with GStreamer ${gstVersion}: ${files.plugins.length} plugins, ${files.libraries.length} libraries, ${(size(out) / 1024 / 1024).toFixed(1)} MB, encoder ${report.encoder}, congestion control ${report.congestionControl ? 'on' : 'off'}${missingOptional.length ? `, without ${missingOptional.join(', ')}` : ''} -> ${out}`)
