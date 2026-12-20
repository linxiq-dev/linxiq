import { createHash } from 'node:crypto'
import { chmodSync, lstatSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

export const digestRun = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

// One private, exclusively opened file per signed-in device. Keep tombstones across restarts;
// an old run is never executed again. No prompt, output, directory, or bearer token is stored.
export function openRunFences(file, identity) {
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const info = lstatSync(file + suffix, { throwIfNoEntry: false })
    if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('公司派活状态文件不安全')
  }
  const db = new DatabaseSync(file)
  try {
    chmodSync(file, 0o600)
    db.exec(`PRAGMA busy_timeout=200; PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL;
      BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS device (slot INTEGER PRIMARY KEY CHECK(slot=1), identity TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, binding TEXT NOT NULL, task TEXT NOT NULL,
        lease INTEGER NOT NULL, round INTEGER NOT NULL, state TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS by_task ON runs(task, lease);
      CREATE TABLE IF NOT EXISTS fences (id TEXT PRIMARY KEY);`)
    const owner = digestRun(identity)
    db.prepare('INSERT OR IGNORE INTO device VALUES(1,?)').run(owner)
    if (db.prepare('SELECT identity FROM device WHERE slot=1').get().identity !== owner) throw new Error('公司派活状态属于另一台设备或机主')
    db.exec('COMMIT')
    const read = db.prepare('SELECT binding, state FROM runs WHERE id=?')
    const add = db.prepare("INSERT INTO runs VALUES(?,?,?,?,?,'starting')")
    const update = db.prepare('UPDATE runs SET state=? WHERE id=? AND binding=?')
    const conflict = db.prepare(`SELECT 1 FROM runs WHERE task=?
      AND (lease>=? OR round>? OR state IN ('starting','running','stopping')) LIMIT 1`)
    const fenced = db.prepare('SELECT 1 FROM fences WHERE id=?')
    const fence = db.prepare('INSERT OR IGNORE INTO fences VALUES(?)')
    return {
      get: id => read.get(id),
      fenced: binding => !!fenced.get(binding),
      fence: binding => fence.run(binding),
      conflicts: (task, lease, round) => !!conflict.get(task, lease, round),
      admit: (id, binding, task, lease, round) => add.run(id, binding, task, lease, round),
      state: (id, binding, state) => update.run(state, id, binding),
      close: () => db.close(),
    }
  } catch (error) { db.close(); throw error }
}
