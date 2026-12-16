/** Choosing where an Agent works: the folders of a computer, as its person sees them (company/folders.js). */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createFolders } from '../products/linxiq-computer/company/folders.js'
import { USER, cloud } from './company-cloud.mjs'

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
  const home = folder(t), folders = createFolders({ home: () => home }), at = join(home, 'ai-team', 'codex')
  assert.deepEqual(await folders({ make: at }), { path: at, made: true }); assert.deepEqual(await folders({ make: at }), { path: at, made: false })
  writeFileSync(join(home, 'taken'), 'x'); await assert.rejects(folders({ make: join(home, 'taken') }), { code: 'INVALID' })
})

test('Windows：有各个盘；别的机器上的共享文件夹和没写盘的不去碰', async () => {
  const asked = [], looked = [], began = performance.now(), folders = createFolders({ platform: 'win32', home: () => 'C:\\Users\\me', exists: async path => { looked.push(path); if (path === 'Z:\\') await new Promise(() => {}); return ['C:\\Users\\me', 'C:\\', 'D:\\'].includes(path) }, read: async path => { asked.push(path); return ['$RECYCLE.BIN', 'System Volume Information', '项目'].map(name => ({ name, isDirectory: () => true })) } })
  const all = await folders({ path: 'd:/' }); assert.deepEqual(all.folders, ['项目']); assert.equal(all.parent, undefined); assert.equal(all.sep, '\\'); assert.deepEqual(all.places.map(one => one.name), ['主目录', 'C 盘', 'D 盘'])
  for (const path of ['\\\\server\\share', '//server/share', '\\work', 'work', '\\\\?\\C:\\']) await assert.rejects(folders({ path }), { code: 'INVALID' }, path)
  assert.equal(asked.length, 1); assert.ok(performance.now() - began < 2_000, 'a drive whose computer is off holds up nothing'); const before = looked.length; await folders({ path: 'D:\\' }); assert.equal(looked.length, before, 'and is not asked again at every step')
})

test('从公司窗口看另一台电脑的文件夹；Agent 和外人看不了；旧版的说先更新', async t => {
  const c = cloud(t), seen = [], desk = c.computer('desk'), lap = c.computer('lap', { folders: async request => { seen.push(JSON.parse(JSON.stringify(request))); return { path: '/home/me', folders: ['work'] } } }); await desk.start(); await lap.start()
  assert.deepEqual((await desk.call('home.folders', { device: 'lap' })).folders, ['work']); assert.deepEqual((await desk.call('home.folders', { device: 'lap', path: '/home/me/work' })).path, '/home/me')
  await desk.call('home.folders', { device: 'lap', make: '/home/me/ai-team' }); assert.deepEqual(seen, [{}, { path: '/home/me/work' }, { make: '/home/me/ai-team' }])
  // That computer has just started again: the old link ends under the question, a new one has the answer. Still none: in words.
  lap.cut = 1; assert.deepEqual((await desk.call('home.folders', { device: 'lap' })).folders, ['work']); seen.pop()
  lap.cut = 2; await assert.rejects(desk.call('home.folders', { device: 'lap' }), error => error.code === 'OFFLINE' && !/RPC/.test(error.message)); lap.cut = 0
  const who = { user: USER, identity: 'a-1', endpoint: 'a-1', name: 'Codex' }
  for (const caller of [{ ...who, agent: true, person: true }, { ...who, user: 'u-other', agent: false, person: true }, { ...who, agent: false, person: false }]) await assert.rejects(lap.linxiq.device({ op: 'folders' }, caller), { code: 'NOT_ALLOWED' })
  const old = c.computer('old'); await old.start(); old.linxiq.device = async () => { throw Object.assign(new Error('不认识 folders'), { code: 'INVALID' }) }
  await assert.rejects(desk.call('home.folders', { device: 'old' }), { code: 'ELSEWHERE' })
  assert.equal(seen.length, 3); await lap.stop(); await assert.rejects(desk.call('home.folders', { device: 'lap' }), { code: 'OFFLINE' })
})
