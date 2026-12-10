/**
 * Build the browser extension into an unpacked directory (and a zip for the stores):
 *
 *   node products/linxiq-browser/build.mjs [--out <dir>]     default .artifacts/linxiq-browser/extension
 *
 * The service worker bundles the screen arbitration (core/device-tools/control.js) from source; its one Node import
 * (node:crypto randomUUID) maps to the browser's crypto. linxiq installs the build into each browser profile and
 * writes link.json beside it (products/linxiq-computer/browsers.js). An unpacked build carries the published public
 * key (public-key.txt, or LINXIQ_BROWSER_PUBLIC_KEY), so every build, wherever it is made, keeps the ID linxiq looks
 * for (browser-install.js EXTENSION_ID); store builds (--store) leave it out, since each store assigns its own.
 */
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { createHash, createPublicKey } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url)), root = resolve(here, '../..')
const args = process.argv.slice(2)
const store = args.includes('--store')
const outIndex = args.indexOf('--out')
const out = resolve(outIndex >= 0 ? args[outIndex + 1] : join(root, '.artifacts/linxiq-browser', store ? 'store' : 'extension'))
rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })


await build({
  entryPoints: [join(here, 'src/background.js')],
  outfile: join(out, 'background.js'), bundle: true, format: 'esm', platform: 'browser', target: 'chrome120', legalComments: 'eof',
  banner: { js: '// linxiq browser extension (linxiq). Built file; source: products/linxiq-browser/src.' },
  plugins: [{ name: 'linxiq-browser-sources', setup(builder) {
    builder.onResolve({ filter: /^node:crypto$/ }, () => ({ path: 'node-crypto', namespace: 'browser-shim' }))
    builder.onLoad({ filter: /.*/, namespace: 'browser-shim' }, () => ({ contents: 'export const randomUUID = () => globalThis.crypto.randomUUID()', loader: 'js' }))
  } }],
})

const manifest = JSON.parse(readFileSync(join(here, 'manifest.json'), 'utf8'))
if (!store) {
  const key = process.env.LINXIQ_BROWSER_PUBLIC_KEY?.trim() || readFileSync(join(here, 'public-key.txt'), 'utf8').trim()
  manifest.key = createPublicKey({ key: Buffer.from(key, 'base64'), type: 'spki', format: 'der' }).export({ type: 'spki', format: 'der' }).toString('base64')
}
for (const file of ['popup.html', 'popup.js']) copyFileSync(join(here, file), join(out, file))
// The content script runs in pages as it is (no imports).
copyFileSync(join(here, 'src/content.js'), join(out, 'content.js'))
// What this build is: linxiq replaces and reloads an installed copy whose code differs, even at the same version.
const digest = createHash('sha256')
for (const file of ['background.js', 'content.js', 'popup.html', 'popup.js']) digest.update(readFileSync(join(out, file)))
manifest.version_name = `${manifest.version} ${digest.digest('hex').slice(0, 12)}`
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
if (store) execFileSync('zip', ['-qr', `${out}.zip`, '.'], { cwd: out })
console.log(out)
