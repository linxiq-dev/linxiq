import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareTestRuntime, verifiedTestRuntime } from '../scripts/test-runtime-proof.mjs'

test('prepared runtime proof shares verified bytes, rejects changed source, SDK, target, or artifact, and is optional', t => {
  const dir = mkdtempSync(join(tmpdir(), 'lx-proof-')), checkout = join(dir,'source')
  t.after(() => rmSync(dir,{recursive:true,force:true}))
  for (const folder of ['products/linxiq-computer','core/sdk']) mkdirSync(join(checkout,folder),{recursive:true})
  const put = (path, body) => writeFileSync(join(checkout,path),body)
  put('sdk-files.json',JSON.stringify({files:['core/sdk/example.js']}))
  put('sdk-lock.json','{"commit":"fixture"}\n'); put('pnpm-lock.yaml','fixture lock\n')
  put('core/sdk/example.js','fixture SDK\n')
  put('.gitignore','core/sdk/example.js\n.artifacts/\n')
  const build = `import {mkdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
const r='.artifacts/linxiq';mkdirSync(r,{recursive:true})
for (const f of ['linxiq.mjs','linxiq-agent-keeper.mjs','linxiq-vault-guard.mjs','linxiq-storage-user.mjs']) writeFileSync(join(r,f),'fixture '+f)
for (const f of ['preview','skills','canvas','terminal','adapters']) {mkdirSync(join(r,f),{recursive:true});writeFileSync(join(r,f,'example'),'fixture '+f)}
`
  put('products/linxiq-computer/build.mjs',build)
  const git = (...args) => execFileSync('git',args,{cwd:checkout,stdio:'pipe'})
  git('init','-q'); git('add','.'); git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture')
  const proof = prepareTestRuntime(checkout,join(dir,'proof'))
  const runtime = verifiedTestRuntime(checkout,proof)
  assert.equal(readFileSync(runtime,'utf8'),'fixture linxiq.mjs')
  assert.equal(verifiedTestRuntime(checkout,''),null)
  put('sdk-lock.json','{"commit":"changed"}\n')
  assert.throws(()=>verifiedTestRuntime(checkout,proof))
  git('checkout','--','sdk-lock.json')
  put('core/sdk/example.js','mutated SDK\n')
  assert.throws(()=>verifiedTestRuntime(checkout,proof),/source\/SDK\/target mismatch/)
  put('core/sdk/example.js','fixture SDK\n')
  assert.equal(verifiedTestRuntime(checkout,proof),runtime)
  const prior = process.env.LINXIQ_DEFAULT_SERVER
  try {
    process.env.LINXIQ_DEFAULT_SERVER='https://example.invalid'
    assert.throws(()=>verifiedTestRuntime(checkout,proof),/source\/SDK\/target mismatch/)
  } finally {
    if (prior === undefined) delete process.env.LINXIQ_DEFAULT_SERVER
    else process.env.LINXIQ_DEFAULT_SERVER=prior
  }
  writeFileSync(runtime,'mutated runtime')
  assert.throws(()=>verifiedTestRuntime(checkout,proof),/artifact mismatch/)
  writeFileSync(runtime,'fixture linxiq.mjs')
  put('tracked-change','new source commit')
  git('add','tracked-change');git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','source changed')
  assert.throws(()=>verifiedTestRuntime(checkout,proof),/source\/SDK\/target mismatch/)
})
