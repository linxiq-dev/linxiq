/**
 * Build the linxiq runtime into one file that runs with plain Node (no DSH, no install step):
 *
 *   node products/linxiq-computer/build.mjs [--out <file>]     default .artifacts/linxiq/linxiq.mjs
 *
 * It bundles the Remote runtime (core/runtime sources), the Remote SDKs and the device-tools
 * connector implementations. Drivers (Cua, dsh-screen) stay separate installs.
 */
import { build } from 'esbuild'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateCatalog } from './plugins/catalog.js'
import { playwrightMetadata } from './build-playwright.mjs'
import { buildLibraries } from './canvas/libs.mjs'
import { buildTerminal } from './terminal/build.mjs'

const here = dirname(fileURLToPath(import.meta.url)), root = resolve(here, '../..')
const args = process.argv.slice(2)
if (args.length && (args.length !== 2 || args[0] !== '--out')) throw new Error('Usage: node products/linxiq-computer/build.mjs [--out <file>]')
const outfile = resolve(args[1] ?? join(root, '.artifacts/linxiq/linxiq.mjs'))
mkdirSync(dirname(outfile), { recursive: true })
const version = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8')).version
// Only public pins are compiled into the runtime. The optional private binary stays
// a separately signed package beside the runtime or on the publisher's HTTPS host.
const catalogPath = process.env.LINXIQ_PLUGIN_CATALOG
const pluginCatalog = catalogPath
  ? validateCatalog(JSON.parse(readFileSync(resolve(catalogPath),'utf8').replace(/^\uFEFF/, '')))
  : []
const server = new URL(process.env.LINXIQ_DEFAULT_SERVER || 'http://127.0.0.1:8080')
if (server.username || server.password || server.search || server.hash || server.pathname !== '/'
    || (server.protocol !== 'https:' && !(server.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(server.hostname)))) {
  throw new Error('LINXIQ_DEFAULT_SERVER must be an HTTPS origin or a loopback HTTP origin')
}

const remote = `
  export {
    ClientModeRuntime, ClientServerApi, detectHostIpv4Candidates, detectRouteHostIpv4Candidates, DEVICE_HOST_CONNECTIONS_PER_PEER, DeviceHostRouter,
    HostPluginRuntime, HostServerApi, IdentityStore, LEGACY_CLIENT_VERSION, loadNodeRtcFactory,
    RpcError, SafeLogger, ServerCredentialStore, serverStorageDirectory, setRefreshProver, decideTransport, installWebSocketFallback,
    TunnelWebSocket, enableDpop, withDpop,
  } from '@local/linxiq-runtime'
`
// Workspace packages from source, so a fresh checkout needs no build of their dist first.
const workspace = {
  '@local/linxiq-runtime': 'core/runtime/src/index.ts',
  '@local/remote-crypto': 'core/sdk/remote-crypto/src/index.ts',
  '@local/remote-protocol': 'core/sdk/remote-protocol/src/index.ts',
  '@local/remote-webrtc': 'core/sdk/remote-webrtc/src/index.ts',
  '@local/remote-client-core': 'core/sdk/remote-client-core/src/index.ts',
}

const result = await build({
  absWorkingDir: root,
  entryPoints: [join(here, 'main.mjs')],
  outfile, bundle: true, format: 'esm', platform: 'node', target: 'node22', legalComments: 'eof',
  write: false, metafile: true,
  // Smaller to download and to start; names stay, so an error's stack and a function sent to a page read as written.
  minifyWhitespace: true, minifySyntax: true,
  define: { __LINXIQ_VERSION__: JSON.stringify(version), __LINXIQ_DEFAULT_SERVER__: JSON.stringify(server.origin),
    __LINXIQ_PLUGIN_CATALOG__: JSON.stringify(pluginCatalog) },
  // Native WebRTC is optional (werift is bundled). ssh2 (ssh-deploy.js) runs in JavaScript: its optional native
  // speed-ups (cpu-features, sshcrypto.node) are not built, and it does without them when they are not there.
  external: ['@roamhq/wrtc', 'cpu-features', '*.node'],
  // CommonJS dependencies bundled here see require, __dirname and __filename as in Node's CommonJS (ssh2 reads
  // __dirname when it loads).
  banner: { js: "// linxiq runtime (linxiq). Built file; source: products/linxiq-computer/main.mjs.\nimport{createRequire as __createRequire}from'node:module';const require=__createRequire(import.meta.url);const __dirname=import.meta.dirname,__filename=import.meta.filename;" },
  plugins: [playwrightMetadata, { name: 'linxiq-sources', setup(builder) {
    builder.onResolve({ filter: /^linxiq-remote$/ }, () => ({ path: 'linxiq-remote', namespace: 'linxiq' }))
    // Only a computer with an AI company opens a database: every other command, and an older Node, does without.
    builder.onResolve({ filter: /^node:sqlite$/ }, () => ({ path: 'sqlite', namespace: 'linxiq-lazy' }))
    builder.onLoad({ filter: /.*/, namespace: 'linxiq-lazy' }, () => ({ loader: 'js',
      contents: `export const DatabaseSync = new Proxy(class {}, { construct: (_, args) => new (process.getBuiltinModule('node:sqlite').DatabaseSync)(...args) })` }))
    builder.onLoad({ filter: /.*/, namespace: 'linxiq' }, () => ({ contents: remote, loader: 'ts', resolveDir: join(root, 'core/runtime') }))
    builder.onResolve({ filter: /^@local\/(?:remote-(?:crypto|protocol|webrtc|client-core)|linxiq-runtime)$/ }, args => ({ path: join(root, workspace[args.path]) }))
    // Text files a module reads next to itself at load time (the Cua worker source) are inlined.
    builder.onLoad({ filter: /sdk[\\/]desktop[\\/]index\.js$/ }, args => {
      const text = readFileSync(args.path, 'utf8')
      const inlined = text.replace(/readFileSync\(new URL\('\.\/([\w.-]+)', import\.meta\.url\), 'utf8'\)/g, (_, file) => JSON.stringify(readFileSync(join(dirname(args.path), file), 'utf8')))
      if (inlined === text) throw new Error('core/sdk/desktop/index.js no longer reads its worker the expected way; update products/linxiq-computer/build.mjs')
      return { contents: inlined, loader: 'js', resolveDir: dirname(args.path) }
    })
  } }],
})

// Check resolved inputs as well as emitted imports. A DSH-only import is a boundary violation
// even if tree shaking would remove all of its code from this particular output.
const modules = new Set()
for (const [path, input] of Object.entries(result.metafile.inputs)) {
  modules.add(path)
  for (const dependency of input.imports) {
    modules.add(dependency.path)
    if (dependency.original) modules.add(dependency.original)
  }
}
for (const output of Object.values(result.metafile.outputs)) {
  for (const path of Object.keys(output.inputs)) modules.add(path)
  for (const dependency of output.imports) modules.add(dependency.path)
}
const dshSources = /(?:^|[/:])core\/(?:remote\/|sdk\/remote-resources\/dsh-access\.js$)/
const dshPackages = /(?:^|[/:])(?:@deepseek-ai[/+]|@local[/+]dsh-)/
const legacyClients = /(?:^|\/)remote-client-core\/(?:src|dist)\/(?:remote-gateway|harness-alpha-client|harness-questions)\.[cm]?[jt]s$/
const forbidden = [...modules].map(path => path.replaceAll('\\', '/')).filter(path =>
  dshSources.test(path) || dshPackages.test(path) || legacyClients.test(path))
if (Object.values(result.metafile.outputs).some(output => output.imports.some(({ path }) => path === 'node:sqlite'))) throw new Error('node:sqlite would be loaded by every command; see linxiq-lazy above')
if (forbidden.length) throw new Error(`DSH dependencies in the linxiq computer build:\n${forbidden.join('\n')}`)

for (const file of result.outputFiles) writeFileSync(file.path, file.contents)
// Next to the runtime, for whatever ships it (installers, the app, the Agent CLI package): the live preview page an
// Agent's `linxiq mcp` serves (agent-preview.js) and the linxiq skill `linxiq agent setup` installs (agent-setup.js).
const beside = dirname(outfile)
rmSync(join(beside, 'preview'), { recursive: true, force: true })
cpSync(join(here, 'agent-cli/preview'), join(beside, 'preview'), { recursive: true })
cpSync(join(root, 'core/sdk/device/live-video.js'), join(beside, 'preview/live-video.js'))
rmSync(join(beside, 'skills/linxiq'), { recursive: true, force: true })
cpSync(join(here, 'agent-skill/linxiq'), join(beside, 'skills/linxiq'), { recursive: true })
// The drawing libraries of the canvas (canvas/libs.mjs), for the computers with a screen.
rmSync(join(beside, 'canvas'), { recursive: true, force: true })
await buildLibraries(join(beside, 'canvas'))
// The terminals of this computer, and the window for those of another (terminal/).
await buildTerminal(join(beside, 'terminal'))
// The Mac's vault guard (vault-guard-main.mjs), a file of its own: it runs as root from its own folder, apart from
// the runtime (vault-guard-install.js copies it there from linxiq.app once the app's signature checks).
await build({
  absWorkingDir: root, entryPoints: [join(here, 'vault-guard-main.mjs')], outfile: join(beside, 'linxiq-vault-guard.mjs'),
  bundle: true, format: 'esm', platform: 'node', target: 'node22', legalComments: 'eof', logLevel: 'warning',
  banner: { js: "// linxiq vault guard (linxiq). Built file; source: products/linxiq-computer/vault-guard-main.mjs.\nimport{createRequire as __createRequire}from'node:module';const require=__createRequire(import.meta.url);const __dirname=import.meta.dirname,__filename=import.meta.filename;" },
})
// The Agents linxiq runs (agent-runtime/): their keeper, a process of its own that outlives a restart of linxiq, and
// next to it what Codex needs to speak ACP (codex-acp, Apache-2.0; it drives the Codex installed on the computer).
await build({
  absWorkingDir: root, entryPoints: [join(here, 'agent-runtime/keeper-main.mjs')], outfile: join(beside, 'linxiq-agent-keeper.mjs'),
  bundle: true, format: 'esm', platform: 'node', target: 'node22', legalComments: 'eof', logLevel: 'warning',
  define: { __LINXIQ_VERSION__: JSON.stringify(version), __LINXIQ_PLUGIN_CATALOG__: JSON.stringify(pluginCatalog) },
  banner: { js: `// linxiq agent keeper (linxiq). Built file; source: products/linxiq-computer/agent-runtime/keeper-main.mjs.` },
})
// Windows service keeps file access in the signed-in person's session.
await build({absWorkingDir:root,entryPoints:[join(here,'storage/desktop.mjs')],outfile:join(beside,'linxiq-storage-user.mjs'),
  bundle:true,format:'esm',platform:'node',target:'node22',legalComments:'eof',logLevel:'warning'})
// AI companies on this computer (company/): the program one company runs in, and the pages of their window.
await build({
  absWorkingDir: root, entryPoints: [join(here, 'company/program.mjs')], outfile: join(beside, 'company/program.mjs'),
  bundle: true, format: 'esm', platform: 'node', target: 'node22', legalComments: 'eof', logLevel: 'warning',
  banner: { js: `// linxiq company (linxiq). Built file; source: products/linxiq-computer/company/program.mjs.` },
})
cpSync(join(here, 'company/history.html'), join(beside, 'company/index.html'))
const codexAcp = dirname(dirname(fileURLToPath(import.meta.resolve('@agentclientprotocol/codex-acp'))))
rmSync(join(beside, 'adapters'), { recursive: true, force: true })
mkdirSync(join(beside, 'adapters'), { recursive: true })
cpSync(join(codexAcp, 'dist/index.js'), join(beside, 'adapters/codex-acp.mjs')) // published as one file
cpSync(join(codexAcp, 'LICENSE'), join(beside, 'adapters/codex-acp.LICENSE'))
if (process.env.LINXIQ_BUILD_METAFILE) {
  writeFileSync(resolve(process.env.LINXIQ_BUILD_METAFILE), JSON.stringify(result.metafile, null, 2) + '\n')
}
console.log(outfile)
