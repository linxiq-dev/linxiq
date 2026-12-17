/**
 * A program of someone else's that is fetched from its own site when first needed (mihomo-gateway.js,
 * fingerprint-kernel.js): the archive is used only when it is byte for byte the one its version was chosen with. A
 * release whose files were replaced, or a download that broke off, is deleted and never unpacked.
 */
import { existsSync, rmSync } from 'node:fs'
import { sha256Of } from './computer/file-parts.js'

/** asset: { url, sha256 }; download(url, path) writes the file. */
export async function fetchPinned(asset, path, download) {
  if (!/^[0-9a-f]{64}$/.test(asset.sha256 ?? '')) throw new Error(`No SHA-256 is pinned for ${asset.url}`)
  rmSync(path, { force: true })
  await download(asset.url, path)
  if (existsSync(path) && await sha256Of(path) === asset.sha256) return path
  rmSync(path, { force: true })
  throw Object.assign(new Error('下载的文件不完整，或者和发布时的校验值对不上，没有使用。可以再试一次'), { code: 'DOWNLOAD_MISMATCH' })
}
