import assert from 'node:assert/strict'
import test from 'node:test'
import { linuxModel, macModel, windowsModel, linuxGpus, macGpus, windowsGpus, windowsName, startSystemReports } from '../products/linxiq-computer/system-info.js'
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

test('在线心跳：每 60 秒复用缓存上报，定时器不阻止进程退出', () => {
  let callback, intervalMs, reports = 0, unrefs = 0
  const timer = { unref() { unrefs++ } }
  const returned = startSystemReports(() => { reports++ }, {
    schedule(fn, ms) { callback = fn; intervalMs = ms; return timer },
  })
  assert.equal(returned, timer)
  assert.equal(intervalMs, 60_000)
  assert.equal(unrefs, 1)
  for (let i = 0; i < 3; i++) callback()
  assert.equal(reports, 3)
})

test('系统信息：GPU 过滤虚拟显示器，Windows 版本名和一行摘要准确', () => {
  assert.deepEqual(windowsGpus('[{"Name":"NVIDIA GeForce RTX 3060 Laptop GPU"},{"Name":"Intel(R) UHD Graphics"},{"Name":"Microsoft Basic Render Driver"},{"Name":"Parsec Virtual Display Adapter"}]'), ['NVIDIA GeForce RTX 3060 Laptop GPU', 'Intel(R) UHD Graphics'])
  assert.deepEqual(windowsGpus('{"Name":"Microsoft Remote Display Adapter"}'), [])
  assert.deepEqual(macGpus(JSON.stringify({ SPDisplaysDataType: [{ _name: 'Apple M1 Pro', sppci_model: 'Apple M1 Pro' }] })), ['Apple M1 Pro'])
  assert.deepEqual(linuxGpus('00:02.0 VGA compatible controller: Intel Corporation UHD Graphics 620\n01:00.0 3D controller [0302]: NVIDIA Corporation GA102 [GeForce RTX 3090]\n00:1f.3 Audio device: Intel'), ['Intel Corporation UHD Graphics 620', 'NVIDIA Corporation GA102 [GeForce RTX 3090]'])
  assert.equal(windowsName('10.0.26100', 'Windows 10 Pro'), 'Windows 11 Pro')
  assert.equal(windowsName('10.0.19045', 'Windows 10 Home'), 'Windows 10 Home')
  assert.equal(windowsName('10.0.20348', 'Windows Server 2022 Standard'), 'Windows Server 2022 Standard')
})
