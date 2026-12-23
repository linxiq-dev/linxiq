/** Choosing where an Agent works: the folders of a computer, as its person sees them (folders.js). */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createFolders, personalWorkspace } from '../products/linxiq-computer/folders.js'

const folder = t => { const at = mkdtempSync(join(tmpdir(), 'lx-folders-')); t.after(() => rmSync(at, { recursive: true, force: true })); return at }

test('列文件夹：只有文件夹的名字，系统的和藏起来的不列；能往上走；看不了的说人话', async t => {
  const home = folder(t), folders = createFolders({ home: () => home })
  for (const name of ['Desktop', 'work 10', 'work 9', '.ssh', 'Library', 'AppData']) mkdirSync(join(home, name)); writeFileSync(join(home, '密码.txt'), 'x')
  const all = await folders()
  assert.deepEqual(all.folders, ['Desktop', 'work 9', 'work 10']); assert.equal(all.path, home); assert.equal(all.home, home); assert.equal(all.more, 0)
  assert.deepEqual(all.places.slice(0, 2).map(one => one.name), ['主目录', '桌面']); assert.ok(!JSON.stringify(all).includes('密码'))
  const inside = await folders({ path: join(home, 'work 9') }); assert.deepEqual(inside.folders, []); assert.equal(inside.parent, home)
  await assert.rejects(folders({ path: join(home, 'nowhere') }), { code: 'NOT_FOUND' }); await assert.rejects(folders({ path: 'work 9' }), { code: 'INVALID' })
  const shut = createFolders({ home: () => home, read: async () => { throw Object.assign(new Error('EPERM: …'), { code: 'EPERM' }) } })
  await assert.rejects(shut(), error => error.code === 'NOT_ALLOWED' && /系统不让/.test(error.message))
})

test('新建文件夹：几层一起建，有了就用它；同名的文件不碰', async t => {
  const home = folder(t), folders = createFolders({ home: () => home }), at = join(home, 'projects', 'codex')
  assert.deepEqual(await folders({ make: at }), { path: at, made: true }); assert.deepEqual(await folders({ make: at }), { path: at, made: false })
  writeFileSync(join(home, 'taken'), 'x'); await assert.rejects(folders({ make: join(home, 'taken') }), { code: 'INVALID' })
})

test('Windows：有各个盘；别的机器上的共享文件夹和没写盘的不去碰', async () => {
  const asked = [], looked = [], began = performance.now(), folders = createFolders({ platform: 'win32', home: () => 'C:\\Users\\me', exists: async path => { looked.push(path); if (path === 'Z:\\') await new Promise(() => {}); return ['C:\\Users\\me', 'C:\\', 'D:\\'].includes(path) }, read: async path => { asked.push(path); return ['$RECYCLE.BIN', 'System Volume Information', '项目'].map(name => ({ name, isDirectory: () => true })) } })
  const all = await folders({ path: 'd:/' }); assert.deepEqual(all.folders, ['项目']); assert.equal(all.parent, undefined); assert.equal(all.sep, '\\'); assert.deepEqual(all.places.map(one => one.name), ['主目录', 'C 盘', 'D 盘'])
  for (const path of ['\\\\server\\share', '//server/share', '\\work', 'work', '\\\\?\\C:\\']) await assert.rejects(folders({ path }), { code: 'INVALID' }, path)
  assert.equal(asked.length, 1); assert.ok(performance.now() - began < 2_000, 'a drive whose computer is off holds up nothing'); const before = looked.length; await folders({ path: 'D:\\' }); assert.equal(looked.length, before, 'and is not asked again at every step')
})

test('个人 Agent 工作区根路径：默认落在本机个人目录，指定目录须存在且非根目录', async t => {
  const base = realpathSync(folder(t))
  const chosen = join(base, 'work')
  mkdirSync(chosen)
  assert.equal(await personalWorkspace(() => base).root(), join(base, '灵栖工作区'))
  assert.equal(await personalWorkspace(() => base, () => chosen).root(), chosen)
  await assert.rejects(personalWorkspace(() => base, () => 'relative/dir').root(), /工作目录已变更/)
  await assert.rejects(personalWorkspace(() => base, () => join(base, 'missing')).root())
})
