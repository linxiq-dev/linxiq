const MAGIC = Buffer.from('LINXIQ-LXP1\n', 'ascii')
const PREAMBLE = MAGIC.length + 4
export const SIGNATURE_FILE = 'plugin.signature.json'
export const PACKAGE_BYTES = 128 * 1024 * 1024
export const METADATA_BYTES = 256 * 1024
export const MAX_PACKAGE_ENTRIES = 1024
export const RETIRED_PLUGIN_IDS = Object.freeze(new Set(['company', 'linxiq-company']))
export const isRetiredPluginId = id => typeof id === 'string' && RETIRED_PLUGIN_IDS.has(id.toLowerCase())

export function packagePath(path) {
  return typeof path === 'string' && path.length <= 240 && path.split('/').every(part =>
    /^[A-Za-z0-9_.-]{1,128}$/.test(part) && !part.endsWith('.') &&
    !/^(?:aux|con|com[0-9]|lpt[0-9]|nul|prn)(?:\.|$)/i.test(part))
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const json = buffer => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer))

/** Validate the tree without interpreting archive paths as filesystem paths. */
function validateInventory(files) {
  if (!Array.isArray(files) || !files.length || files.length > MAX_PACKAGE_ENTRIES) {
    throw new Error('Invalid or excessive LXP file inventory')
  }
  const tree = new Map()
  let total = 0, previous = ''
  for (const item of files) {
    if (!object(item) || !Object.hasOwn(item, 'path') || !Object.hasOwn(item, 'size') || Object.keys(item).length !== 2 ||
        !packagePath(item.path) || previous >= item.path || !Number.isSafeInteger(item.size) || item.size < 0) {
      throw new Error('Invalid, conflicting or unsorted LXP file inventory')
    }
    const { path, size } = item
    if ((path === SIGNATURE_FILE || path === 'plugin.json') && size > METADATA_BYTES) throw new Error('LXP metadata exceeds its size limit')
    if (path !== SIGNATURE_FILE) total += size
    if (total > PACKAGE_BYTES) throw new Error('LXP package exceeds its size limit')
    let prefix = ''
    const parts = path.split('/')
    for (const [index, part] of parts.entries()) {
      prefix += prefix ? `/${part}` : part
      const canonical = prefix.toLowerCase()
      const previousPath = tree.get(canonical)
      const file = index === parts.length - 1
      if (previousPath && (previousPath.path !== prefix || previousPath.file || file)) {
        throw new Error('LXP contains conflicting paths')
      }
      tree.set(canonical, { path: prefix, file })
      if (tree.size > MAX_PACKAGE_ENTRIES) throw new Error('LXP contains too many paths')
    }
    previous = path
  }
}

export const LXP_MAX_BYTES = PREAMBLE + METADATA_BYTES + PACKAGE_BYTES + METADATA_BYTES

/** LXP is a bounded inventory followed by exact file bytes, with no compression or filesystem metadata. */
export function decodeLxp(buffer) {
  if (buffer.length < PREAMBLE || buffer.length > LXP_MAX_BYTES || !buffer.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('Invalid LXP format or size')
  }
  const length = buffer.readUInt32BE(MAGIC.length)
  let offset = PREAMBLE + length
  if (!length || length > METADATA_BYTES || offset > buffer.length) throw new Error('Invalid LXP header size')
  const header = json(buffer.subarray(PREAMBLE, offset))
  if (!object(header) || header.formatVersion !== 1 || Object.keys(header).length !== 2) throw new Error('Invalid LXP header')
  validateInventory(header.files)
  const entries = new Map()
  for (const { path, size } of header.files) {
    if (size > buffer.length - offset) throw new Error('Truncated LXP package')
    entries.set(path, buffer.subarray(offset, offset + size))
    offset += size
  }
  if (offset !== buffer.length) throw new Error('Unexpected data after LXP package')
  return entries
}

export function lxpBlocks(entries) {
  const files = [...entries.keys()].sort().map(path => ({ path, size: entries.get(path).length }))
  validateInventory(files)
  const header = Buffer.from(JSON.stringify({ formatVersion: 1, files }), 'utf8')
  if (header.length > METADATA_BYTES) throw new Error('LXP header exceeds its size limit')
  const preamble = Buffer.alloc(PREAMBLE)
  MAGIC.copy(preamble)
  preamble.writeUInt32BE(header.length, MAGIC.length)
  return [preamble, header, ...files.map(({ path }) => entries.get(path))]
}
