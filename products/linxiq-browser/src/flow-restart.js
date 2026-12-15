// A short reservation after the extension confirms it can be closed. A failed restart expires in place.
let reservedUntil = 0

export function reserveFlowRestart() {
  if (Date.now() < reservedUntil) return { ready: false }
  reservedUntil = Date.now() + 15_000
  return { ready: true }
}

export function checkFlowRestart() {
  if (Date.now() < reservedUntil) throw new Error('Agent 浏览器正在重启，请稍后再试')
}
