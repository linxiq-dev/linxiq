/** The target runtime chooses the runner, then starts the Agent browser with the appropriate flags. */
export function hostStartsFlowBrowser(browser, name, args) {
  return browser.agent === true && name === 'browser' && args?.action === 'flow' && args.runner !== 'extension'
}

export function withFlowStartupTime(args) {
  const replay = Number.isSafeInteger(args.timeoutMs) ? args.timeoutMs : 0
  return { ...args, timeoutMs: Math.min(3_600_000, Math.max(120_000, replay) + 120_000) }
}

export async function resolveToolTarget(link, device, connector, name, args) {
  if (!String(device).includes('/')) return { target: await link.resolve(device), connector }
  const { computer, browser, closed } = await link.resolveBrowser(device)
  const hostStarts = hostStartsFlowBrowser(browser, name, args)
  if (closed && !hostStarts) {
    const opened = await link.browserOpen(computer.deviceId, browser.id)
    if (opened?.connected === false) throw new Error(`${computer.name}/${browser.name} was started, but its linxiq extension did not connect in time; try again in a moment`)
  }
  return { target: computer, connector: browser.connector, ...(hostStarts ? { hostStarts } : {}) }
}
