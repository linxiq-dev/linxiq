/** Argument parsing for both the desktop and headless company commands. */
import { companyError } from '../company/service.js'
import { setupDisk } from '../company/disk-setup.js'

export function diskArgs([verb, ...args]) {
  const options = {}, values = []
  const bad = () => { throw companyError('INVALID', '用法：linxiq company disk list <目录>、get <路径> [--to 文件]、put <本机文件> <路径>，或 setup --account <编号> --bucket <桶名>') }
  if (!['list', 'get', 'put', 'setup'].includes(verb)) bad()
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith('--')) { values.push(args[i]); continue }
    const key = args[i].slice(2)
    if (!(verb === 'setup' ? ['account', 'bucket'] : ['company', 'task', 'as', 'run', 'from', 'to', 'path', 'continuation']).includes(key)
      || !args[i + 1] || args[i + 1].startsWith('--') || key in options) bad()
    options[key] = args[++i]
  }
  if (verb === 'setup') {
    if (values.length || !options.account || !options.bucket) bad()
    return { setup: options }
  }
  if (verb === 'put') options.from ??= values.shift() ?? bad()
  options.path ??= values.shift() ?? bad()
  if (verb === 'get') options.to ??= values.shift()
  if (values.length) bad()
  // The entry point consumes --as before selecting the Agent's sign-in.
  delete options.as
  return { args: { action: 'disk.' + verb, ...options } }
}

// Reuse the JSON command for authentication, run discovery and shutdown. Setup never opens a company connection.
export async function diskCommand(argv, setup = setupDisk) {
  const { setup: plan, args } = diskArgs(argv)
  if (plan) { await setup(plan); return null }
  return args
}
