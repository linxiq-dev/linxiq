/** Preserve pnpm's selected version without feeding native launchers to Node. */
export function packageManagerInvocation(manager, args, {
  env = process.env, platform = process.platform, node = process.execPath,
} = {}) {
  if (!['npm', 'pnpm'].includes(manager)) throw new Error('Unsupported package manager')
  const entry = env.npm_execpath
  const filename = typeof entry === 'string' ? entry.split(/[\\/]/).at(-1).toLowerCase() : ''
  const stem = filename.replace(/\.(?:cjs|mjs|js|exe|cmd|bat)$/, '')
  const matches = stem === manager || stem === `${manager}-cli`
  if (matches && !/\.(?:cmd|bat)$/.test(filename)) {
    const script = /\.(?:cjs|mjs|js)$/.test(filename)
    return { command: script ? node : entry, args: script ? [entry, ...args] : [...args], shell: false }
  }
  // npm_execpath may belong to npm when the user invokes `npm run ...`.
  // Resolve the requested manager through PATH in that case. Callers supply
  // only fixed arguments (install --ignore-scripts / root -g) to this fallback.
  return { command: manager, args: [...args], shell: platform === 'win32' }
}
