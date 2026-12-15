#!/usr/bin/env node
/**
 * The list of plugins a server offers (products/linxiq-computer/plugins/catalog.js reads it): published apart from the
 * client, so a plugin's new version needs no new client.
 *
 *   node scripts/plugin-catalog.mjs add <catalog.json> <package.lxp> <publisher-public.pem> --description <text> [--title <text>]
 *       checks the package's signature and adds it for each system it runs on, in place of that plugin's entry for the
 *       same system; makes the file when there is none
 *   node scripts/plugin-catalog.mjs remove <catalog.json> <plugin id> [<platform>]
 *   node scripts/plugin-catalog.mjs check <catalog.json>…      the list, its signature, and the packages beside it
 *
 * Every change drops the signature: sign it last (scripts/sign-release.mjs json <release key> <id> <catalog.json>).
 * Published as the server's resource linxiq-plugins, all in current/: the packages first, catalog.json last.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { readOnlineCatalog, validateCatalog } from '../products/linxiq-computer/plugins/catalog.js'
import { readPluginPackage } from '../products/linxiq-computer/plugins/runner.js'

const fail = message => { console.error(message); process.exit(1) }
const { positionals: [mode, file, ...rest], values } = parseArgs({ allowPositionals: true, options: { description: { type: 'string' }, title: { type: 'string' } } })
const read = () => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { plugins: [] }
function write(plugins) {
  validateCatalog(plugins)
  writeFileSync(file, JSON.stringify({ kind: 'linxiq-plugins', issuedAt: new Date().toISOString(), plugins }, null, 2) + '\n')
  console.log(`${file}: ${plugins.map(item => `${item.id} ${item.version} (${item.platform})`).join(', ') || 'no plugins'} — not signed yet`)
}

if (mode === 'add' && file && rest.length === 2) {
  const [source, keyFile] = rest.map(path => resolve(path)), publicKey = readFileSync(keyFile, 'utf8')
  const { manifest, keyId } = readPluginPackage(source, publicKey)
  const { plugins } = read(), known = plugins.find(item => item.id === manifest.id)
  const title = values.title ?? manifest.title ?? known?.title, description = values.description ?? known?.description
  if (!title || !description) fail('A plugin offered for the first time needs --description (and --title when its manifest has none)')
  const entries = manifest.platforms.map(platform => ({ id: manifest.id, title, description, version: manifest.version, platform, file: basename(source),
    sha256: createHash('sha256').update(readFileSync(source)).digest('hex'), keyId, publicKey }))
  write([...plugins.filter(item => item.id !== manifest.id || !manifest.platforms.includes(item.platform)), ...entries]
    .sort((a, b) => a.id.localeCompare(b.id) || a.platform.localeCompare(b.platform)))
} else if (mode === 'remove' && file && rest.length >= 1 && rest.length <= 2) {
  const { plugins } = read(), [id, platform] = rest
  const left = plugins.filter(item => item.id !== id || platform && item.platform !== platform)
  if (left.length === plugins.length) fail(`${file} has no such plugin`)
  write(left)
} else if (mode === 'check' && file) {
  let bad = 0
  for (const path of [file, ...rest]) {
    try {
      const { plugins } = readOnlineCatalog(readFileSync(path, 'utf8'))
      for (const item of plugins) {
        const pack = join(dirname(resolve(path)), item.file)
        if (createHash('sha256').update(readFileSync(pack)).digest('hex') !== item.sha256) throw new Error(`${item.file} is not the listed package`)
        const { manifest } = readPluginPackage(pack, item.publicKey)
        if (manifest.id !== item.id || manifest.version !== item.version || !manifest.platforms.includes(item.platform)) throw new Error(`${item.file} is another plugin or version`)
      }
      console.log(`ok  ${path}: ${plugins.length} entries`)
    } catch (error) { console.log(`BAD ${path}: ${error.message}`); bad++ }
  }
  process.exit(bad ? 1 : 0)
} else fail('Usage: plugin-catalog.mjs add | remove | check (see the comment at the top)')
