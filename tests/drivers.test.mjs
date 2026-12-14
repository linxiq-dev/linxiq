import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEVICE_DRIVER_VERSIONS, bundledDeviceDriver, managedDeviceDrivers } from '../products/linxiq-computer/computer/drivers.js'

/** A driver folder as macos/bundle.sh lays it out in linxiq.app (Contents/Resources/drivers). */
function bundle(t, version = DEVICE_DRIVER_VERSIONS.desktop) {
  const dir = mkdtempSync(join(tmpdir(), 'lx-drivers-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sdk = join(dir, 'node_modules', '@trycua', 'cua-driver')
  mkdirSync(join(sdk, 'dist'), { recursive: true })
  writeFileSync(join(sdk, 'package.json'), JSON.stringify({ name: '@trycua/cua-driver', version }))
  writeFileSync(join(sdk, 'dist', 'index.js'), 'export {}\n')
  return dir
}

test('the desktop driver linxiq.app carries is used, and before one installed under the home', t => {
  const dir = bundle(t), home = mkdtempSync(join(tmpdir(), 'lx-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const found = managedDeviceDrivers({ DSH_HOME: home, LINXIQ_BUNDLED_DRIVERS: dir })
  assert.deepEqual(found, { desktop: join(dir, 'node_modules', '@trycua', 'cua-driver', 'dist', 'index.js'), desktopVersion: DEVICE_DRIVER_VERSIONS.desktop, bundled: true })
  // None carried (Windows, the Agent package): the home's installation only, here none.
  assert.deepEqual(managedDeviceDrivers({ DSH_HOME: home }), {})
})

test('a carried driver of another version, a partial one or a relative folder is not used', t => {
  assert.deepEqual(bundledDeviceDriver({ LINXIQ_BUNDLED_DRIVERS: bundle(t, '0.0.1') }), {})
  const partial = bundle(t)
  rmSync(join(partial, 'node_modules', '@trycua', 'cua-driver', 'dist'), { recursive: true })
  assert.deepEqual(bundledDeviceDriver({ LINXIQ_BUNDLED_DRIVERS: partial }), {})
  assert.deepEqual(bundledDeviceDriver({ LINXIQ_BUNDLED_DRIVERS: 'drivers' }), {})
  assert.deepEqual(bundledDeviceDriver({}), {})
})
