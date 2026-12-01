/**
 * Build the browser extension into an unpacked directory (and a zip for the stores):
 *
 *   node products/linxiq-browser/build.mjs [--out <dir>]     default .artifacts/linxiq-browser/extension
 *
 * The service worker bundles the screen arbitration (core/device-tools/control.js) from source; its one Node import
 * (node:crypto randomUUID) maps to the browser's crypto. linxiq installs the build into each browser profile and
 * writes link.json beside it (products/linxiq-computer/browsers.js). A development build carries a fixed public
 * key (.local/linxiq-browser/dev-key.pem, created once) so the unpacked extension keeps one ID; store
 * builds (--store) leave it out, since each store assigns its own.
 */
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  const installedKey = process.env.LINXIQ_BROWSER_PUBLIC_KEY?.trim()
  if (installedKey) {
    const publicKey = createPublicKey({ key: Buffer.from(installedKey, 'base64'), type: 'spki', format: 'der' })
    manifest.key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  } else {
    const keyFile = join(root, '.local/linxiq-browser/dev-key.pem')
    if (!existsSync(keyFile)) {
      mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 })
      writeFileSync(keyFile, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
    }
    manifest.key = createPublicKey(createPrivateKey(readFileSync(keyFile))).export({ type: 'spki', format: 'der' }).toString('base64')
  }
}
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
for (const file of ['popup.html', 'popup.js']) copyFileSync(join(here, file), join(out, file))
// The content script runs in pages as it is (no imports).
copyFileSync(join(here, 'src/content.js'), join(out, 'content.js'))
if (store) execFileSync('zip', ['-qr', `${out}.zip`, '.'], { cwd: out })
console.log(out)
