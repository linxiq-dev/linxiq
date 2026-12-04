/** Measure cold links and reused links on a signed-in lab controller. Each opens a new native window. */
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

const { values: args } = parseArgs({ options: {
  home: { type: 'string' }, device: { type: 'string' }, pairs: { type: 'string', default: '5' },
  control: { type: 'boolean', default: false }, exercise: { type: 'boolean', default: false },
  source: { type: 'string', default: 'linxiq' }, seconds: { type: 'string', default: '4' },
  // The device list read this many ms before the cold open, as a person picks a computer from it (links ahead, viewer.js).
  ahead: { type: 'string' },
  // Seconds the standby window waits before the warm open (a window started ahead long before).
  idle: { type: 'string' },
} })
const pairs = Number(args.pairs), seconds = Number(args.seconds)
if (!args.home || !['codex', 'linxiq'].includes(args.source) || (args.exercise && !args.control) || !args.device || !Number.isInteger(pairs) || pairs < 1 || pairs > 100 || !Number.isFinite(seconds) || seconds < 0 || seconds > 300) {
  throw new Error('Usage: node scripts/desktop-samples.mjs --home <controller home> --device <id or name> [--pairs 5] [--control] [--seconds 4]')
}
const root = fileURLToPath(new URL('../', import.meta.url))
const stage = await mkdtemp(join(tmpdir(), 'linxiq-samples-'))
const bundle = join(stage, 'client.mjs')
const { controller } = JSON.parse(await readFile(join(args.home, 'settings.json'), 'utf8'))
const quiet = { info() {}, debug() {}, warn() {}, error() {} }
try {
  process.env.LINXIQ_VIEW_CONFIG_DIR = stage
  await writeFile(join(stage, 'view.json'), JSON.stringify({ window: { clipboard: false, systemKeys: false, muted: true } }))
  await build({ stdin: { resolveDir: root, contents:
    "export { LinkController } from './core/sdk/remote-controller/index.js'; export { createDesktopViewer } from './products/linxiq-computer/viewer.js'; export { createIceAddresses } from './products/linxiq-computer/ice-addresses.js'; export { detectHostIpv4Candidates, detectRouteHostIpv4Candidates } from '@local/linxiq-runtime'" },
    absWorkingDir: root, outfile: bundle, platform: 'node', format: 'esm', bundle: true,
    external: ['@roamhq/wrtc'], banner: { js: "import { createRequire } from 'node:module';const require=createRequire(import.meta.url);" },
    alias: Object.fromEntries(['linxiq-runtime', 'remote-crypto', 'remote-protocol', 'remote-webrtc', 'remote-client-core'].map(name =>
      ['@local/' + name, join(root, name === 'linxiq-runtime' ? 'core/runtime' : 'core/sdk/' + name, 'src/index.ts')])),
  })
  const { LinkController, createDesktopViewer, createIceAddresses, detectHostIpv4Candidates, detectRouteHostIpv4Candidates } = await import(pathToFileURL(bundle))
  // As the app does (main.mjs, ice-addresses.js); LINXIQ_VIEW_ALL_INTERFACES=1 measures the window gathering on every one.
  const iceAddresses = createIceAddresses({ detectHostIpv4Candidates, detectRouteHostIpv4Candidates })
  const localAddresses = servers => process.env.LINXIQ_VIEW_ALL_INTERFACES === '1' ? [] : iceAddresses(servers)
  for (let pair = 1; pair <= pairs; pair++) {
    const link = new LinkController({ home: args.home, server: controller.server, name: controller.name, logger: quiet, connectionSource: args.source })
    const viewer = createDesktopViewer({ controller: async () => link, name: controller.name, log: line => console.error(line), localAddresses })
    try {
      await link.start()
      for (const cohort of ['cold', 'warm']) {
        let session
        const events = {}
        const record = { pair, cohort, control: args.control, stages: events }
        try {
          if (cohort === 'cold' && args.ahead !== undefined) { await viewer.peers(); await delay(Number(args.ahead)) }
          if (cohort === 'warm' && args.idle !== undefined) await delay(Number(args.idle) * 1000)
          const opened = await viewer.open(args.device, { control: args.control })
          session = opened.session
          const deadline = performance.now() + 45000
          while (!session.closed && performance.now() < deadline && (session.stages.presented === undefined || (args.control && session.stages.inputReady === undefined))) await delay(25)
          if (session.stages.presented === undefined || (args.control && session.stages.inputReady === undefined)) throw new Error('Timed out before the requested milestones')
          await delay(seconds * 1000)
          if (!args.control) {
            assert.equal(session.control, false)
            assert.equal(session.inputPeer == null, true)
          }
          record.mode = session.remote.client.getStats().mode
          record.stats = session.stats ?? null
          Object.assign(events, session.stages)
          if (args.exercise) {
            const channel = session.channel
            const change = async (choice, control) => {
              const generation = session.generation
              await session.message({ type: 'video', ...choice })
              const limit = performance.now() + 20000
              while (!session.closed && performance.now() < limit && (session.generation === generation || session.stages.presented === undefined || session.restarting)) await delay(25)
              assert.equal(session.generation, generation + 1)
              assert.ok(session.stages.presented !== undefined)
              assert.equal(session.control, control)
              assert.equal(session.channel, channel)
              assert.equal(channel.readyState, 'open')
              assert.ok(session.stages.inputRetained !== undefined)
              return { choice, generation: session.generation, retained: true, control, stages: { ...session.stages } }
            }
            await session.take(false)
            record.switches = [await change({ quality: 'smooth' }, false)]
            await session.take(true)
            const other = session.displays.find(d => d.id && d.id !== record.stats?.display)
            record.switches.push(await change(other ? { display: other.id } : { quality: 'sharp' }, true))
            record.displayCount = session.displays.length
            if (cohort === 'warm') {
              const previous = session.remote
              await previous.client.close()
              assert.equal(session.closed, true)
              const { session: fresh } = await viewer.open(args.device, { control: false })
              try {
                const limit = performance.now() + 20000
                while (!fresh.closed && performance.now() < limit && fresh.stages.presented === undefined) await delay(25)
                assert.ok(fresh.stages.presented !== undefined)
                assert.notEqual(fresh.remote.client, previous.client)
                assert.equal(fresh.control, false)
                assert.equal(fresh.inputPeer == null, true)
                record.freshViewAfterLinkClose = { control: fresh.control, stages: { ...fresh.stages } }
              } finally { fresh.close('link replacement sample complete') }
            }
          }
        } catch (error) {
          record.error = String(error.message)
          process.exitCode = 1
        } finally {
          if (!Object.keys(events).length) Object.assign(events, session?.stages)
          console.log(JSON.stringify(record))
          session?.close('sample complete')
          // Give the host time to finish closing the previous capture before opening a new window.
          await delay(1200)
        }
      }
    } finally { viewer.closeAll(); await link.close() }
  }
} finally { await rm(stage, { recursive: true, force: true }) }
