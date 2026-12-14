import assert from 'node:assert/strict'
import test from 'node:test'
import { linuxModel, macModel, windowsModel } from '../products/linxiq-computer/system-info.js'
import { devicesOf, systemLine } from '../products/linxiq-computer/account-manage.js'

test('机型：Mac、Windows、Linux 各自的写法，主板没填的占位名不算', () => {
  assert.equal(macModel(JSON.stringify({ SPHardwareDataType: [{ machine_name: 'MacBook Pro', machine_model: 'MacBookPro18,3' }] })), 'MacBook Pro (MacBookPro18,3)')
  assert.equal(macModel(JSON.stringify({ SPHardwareDataType: [{}] })), undefined)
  assert.equal(windowsModel(JSON.stringify({ Manufacturer: 'ASUSTeK COMPUTER INC.', Model: 'ROG Zephyrus G14 GA503QM' })), 'ASUSTeK COMPUTER INC. ROG Zephyrus G14 GA503QM')
  assert.equal(windowsModel(JSON.stringify({ Manufacturer: 'Microsoft Corporation', Model: 'Microsoft Corporation Surface Pro 9' })), 'Microsoft Corporation Surface Pro 9')
  assert.equal(windowsModel(JSON.stringify({ Manufacturer: 'System manufacturer', Model: 'System Product Name' })), undefined)
  assert.equal(linuxModel('Google\n', 'Google Compute Engine\n'), 'Google Google Compute Engine')
  assert.equal(linuxModel('', 'To be filled by O.E.M.'), undefined)
})

test('托盘「设备与客户端」：每台电脑下面一行它报告的系统、机型、处理器和内存', () => {
  const system = { os: 'macOS 26.5.2', model: 'MacBook Pro (MacBookPro18,3)', cpu: 'Apple M1 Pro', memoryGB: 16, arch: 'arm64', at: 1 }
  assert.equal(systemLine(system), 'macOS 26.5.2 · MacBook Pro (MacBookPro18,3) · Apple M1 Pro · 16 GB')
  assert.equal(systemLine({ os: 'Windows 11 Pro' }), 'Windows 11 Pro')
  assert.equal(systemLine(undefined), '')
  const [mac, pc] = devicesOf([
    { deviceId: 'h1', identityId: 'i1', name: 'MacBook', role: 'host', platform: 'darwin', connectionSource: 'linxiq', online: true, system },
    { deviceId: 'h2', identityId: 'i2', name: 'TOWER-PC', role: 'host', platform: 'win32', connectionSource: 'linxiq', online: false },
  ])
  assert.equal(mac.system, 'macOS 26.5.2 · MacBook Pro (MacBookPro18,3) · Apple M1 Pro · 16 GB')
  assert.equal(pc.system, undefined)
})
