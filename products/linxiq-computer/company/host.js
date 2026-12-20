/**
 * What a company does outside of itself (docs/ai-team/design.md 4), on a person's computer: Agents that linxiq starts on
 * computers (employees.js), Agents that wait online (online.js), the person told (reminders.js), signatures checked
 * (sign.js). A member is reached one way or the other, by its `reach`.
 *
 * and the enrollment tokens of a hiring the owner signed (tokens: mint, revoke; core/sdk/company/hiring.js).
 *
 * @param {{ employees: object, online?: object, notify: Function, unnotify: Function, verify: Function, verifyReceipt?: Function, say?: Function, tokens?: { mint: Function, revoke: Function } }} parts
 */
import { companyError } from './service.js'

export function createHost({ employees, online, notify, unnotify, verify, verifyReceipt, say, tokens }) {
  const missing = { async runStart() { throw companyError('AWAY', '这台电脑上的灵栖还不会叫这种 Agent，请更新灵栖') }, async runStop() {}, async memberTry() { return { ok: false, why: '这台电脑上的灵栖还不会叫这种 Agent，请更新灵栖' } } }
  const by = reach => (reach?.by === 'computer' ? employees : reach?.by === 'online' ? online : undefined) ?? missing
  return {
    runStart: order => by(order.reach).runStart(order),
    // It is not said which way the run went out; whoever does not know it has nothing to stop.
    async runStop(order) { await Promise.all([employees, online].map(part => part?.runStop(order))) },
    // Only a program linxiq started asks by itself.
    runAnswer: answer => employees.runAnswer(answer),
    runTell: given => employees.runTell(given),
    memberTry: ({ member, reach }) => by(reach).memberTry({ member, reach }),
    notify, unnotify, verify, ...(verifyReceipt ? { verifyReceipt } : {}), ...(say ? { say } : {}),
    ...(tokens ? { tokensMint: given => tokens.mint(given), tokensRevoke: given => tokens.revoke(given) } : {}),
  }
}
