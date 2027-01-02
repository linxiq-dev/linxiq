/** Mandatory Windows-only release gate. The installer tests exercise the real macros
 * only in unique temporary app/home roots with a fresh nonexistent service name.
 */
import assert from 'node:assert/strict'
import { requireExactTapPass } from './test-gate-summary.mjs'
import { spawnSync, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

assert.equal(process.platform, 'win32', 'Windows gate must run on Windows; never convert to a skip')
assert.ok(['x64','ia32'].includes(process.arch), 'native executable test requires supported Windows architecture')
const root = fileURLToPath(new URL('..',import.meta.url))
const mcp = join(root,'products/linxiq-computer/mcp/target/release/linxiq-mcp.exe')
assert.ok(existsSync(mcp), 'build the candidate linxiq-mcp.exe before Windows tests')
const csc = join(process.env.SystemRoot ?? 'C:/Windows','Microsoft.NET','Framework64','v4.0.30319','csc.exe')
assert.ok(existsSync(csc), 'Windows native test requires C# compiler')
const makensis = process.env.MAKENSIS || execFileSync('where.exe',['makensis'],{encoding:'utf8',windowsHide:true}).split(/\r?\n/)[0]
assert.ok(existsSync(makensis), 'NSIS prerequisite missing')
const fixture = mkdtempSync(join(tmpdir(),'lx-win-platform-'))
try {
  const home = join(fixture,'home'), temporary = join(fixture,'temp'), appdata = join(home,'AppData','Roaming'), local = join(home,'AppData','Local')
  for (const d of [home,temporary,appdata,local]) mkdirSync(d,{recursive:true})
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => ['PATH','SystemRoot','SystemDrive','WINDIR','ComSpec','PATHEXT','PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS','OS'].includes(k) || ['PATH','SYSTEMROOT','SYSTEMDRIVE','WINDIR','COMSPEC','PATHEXT'].includes(k.toUpperCase())))
  Object.assign(env,{HOME:home,USERPROFILE:home,APPDATA:appdata,LOCALAPPDATA:local,TEMP:temporary,TMP:temporary,LINXIQ_HOME:join(home,'linxiq'),LINXIQ_AUTO_UPDATE:'0',MAKENSIS:makensis,CI:'true'})
  // No LINXIQ_TEST_MCP override: gate must run all three exact candidate installer tests.
  const names = 'Windows launches the exact signed native executable|Windows：更新时 Agent|Windows：正在更新时新开的 Agent|Windows：卸载会结束 Agent'
  const result = spawnSync(process.execPath,['--test','--test-reporter=tap','--test-name-pattern='+names,'tests/plugin-native-runner.test.mjs','tests/windows-replace.test.mjs'],{cwd:root,env,encoding:'utf8',timeout:600_000,maxBuffer:16*1024*1024,windowsHide:true})
  process.stdout.write(result.stdout ?? ''); process.stderr.write(result.stderr ?? '')
  const stdout = result.stdout ?? ''
  assert.equal(result.status,0,'Windows platform gate process failed')
  requireExactTapPass(stdout, 4)
} finally {
  // Own fixture path only, and test fixture itself verifies nested app/home roots.
  rmSync(fixture,{recursive:true,force:true,maxRetries:4,retryDelay:200})
}
