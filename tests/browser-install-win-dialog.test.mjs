import assert from 'node:assert/strict'
import test from 'node:test'
import { pickWindowsFolder } from '../products/linxiq-computer/browser-install.js'

const noDelay = async () => {}

test('pickWindowsFolder uses direct set_value + click when UIA exposes Edit id=1152 and Button id=1', async () => {
  const calls = []
  const desktop = async (tool, args) => {
    calls.push({ tool, args })
    if (tool === 'get_window_state') {
      return {
        ok: true,
        data: {
          snapshot_id: 's00000001',
          tree_markdown: [
            '- [25] Edit "类型" [value="文件夹" id=System.ItemTypeText actions=[set_value]]',
            '- [83] Edit "文件夹:" [id=1152 actions=[set_value]]',
            '- [84] Button "选择文件夹" [id=1 actions=[invoke]]',
          ].join('\n'),
        },
      }
    }
    return { ok: true }
  }

  await pickWindowsFolder({
    desktop,
    where: { pid: 100, window_id: 200 },
    folder: 'C:\\Temp\\ext-dir',
    delay: noDelay,
  })

  assert.equal(calls.length, 2)
  assert.equal(calls[0].tool, 'get_window_state')
  assert.equal(calls[0].args.max_elements, 1500)
  assert.equal(calls[0].args.include_screenshot, false)
  assert.equal(calls[1].tool, 'run_steps')
  assert.deepEqual(calls[1].args.steps, [
    { tool: 'set_value', args: { element_token: 's00000001:83', value: 'C:\\Temp\\ext-dir' } },
    { tool: 'click', args: { element_token: 's00000001:84' } },
  ])
})

test('pickWindowsFolder falls back to Ctrl+L address navigation when Win11 UIA omits Edit id=1152', async () => {
  const calls = []
  let readCount = 0
  const desktop = async (tool, args) => {
    calls.push({ tool, args })
    if (tool === 'get_window_state') {
      readCount += 1
      const snap = `s0000000${readCount}`
      // First 3 reads mimic Win11 UIA reporting id=1152 as an unnamed Pane (omitted from tree)
      if (readCount <= 3) {
        return {
          ok: true,
          data: {
            snapshot_id: snap,
            tree_markdown: [
              '- [25] Edit "类型" [value="文件夹" id=System.ItemTypeText actions=[set_value]]',
              '- Text "Folder:"',
              '- [83] Button "Select Folder" [id=1 actions=[invoke]]',
              '- [84] Button "Cancel" [id=2 actions=[invoke]]',
            ].join('\n'),
          },
        }
      }
      // After navigating into the target folder, confirm button gets a fresh snapshot/index
      return {
        ok: true,
        data: {
          snapshot_id: snap,
          tree_markdown: '- [24] Button "选择文件夹(&S)" [id=1 actions=[invoke]]',
        },
      }
    }
    return { ok: true }
  }

  await pickWindowsFolder({
    desktop,
    where: { pid: 100, window_id: 200 },
    folder: 'C:\\Temp\\ext-dir',
    delay: noDelay,
  })

  assert.deepEqual(
    calls.map(c => c.tool),
    ['get_window_state', 'get_window_state', 'bring_to_front', 'hotkey', 'get_window_state', 'type_text', 'press_key', 'get_window_state', 'click'],
  )
  assert.deepEqual(calls[3].args.keys, ['ctrl', 'l'])
  assert.equal(calls[5].args.text, 'C:\\Temp\\ext-dir')
  assert.equal(calls[6].args.key, 'return')
  assert.equal(calls[8].args.element_token, 's00000004:24')
})

test('pickWindowsFolder matches id=1 fallback button even when label is localized differently', async () => {
  const calls = []
  const desktop = async (tool, args) => {
    calls.push({ tool, args })
    if (tool === 'get_window_state') {
      return {
        ok: true,
        data: {
          snapshot_id: 's00000010',
          tree_markdown: [
            '- [10] Edit "" [id=1152 actions=[set_value]]',
            '- [11] Button "確定" [id=1 actions=[invoke]]',
          ].join('\n'),
        },
      }
    }
    return { ok: true }
  }

  await pickWindowsFolder({
    desktop,
    where: { pid: 1, window_id: 2 },
    folder: 'C:\\Temp\\ext-dir',
    delay: noDelay,
  })

  assert.equal(calls[1].tool, 'run_steps')
  assert.equal(calls[1].args.steps[0].args.element_token, 's00000010:10')
  assert.equal(calls[1].args.steps[1].args.element_token, 's00000010:11')
})

test('pickWindowsFolder throws clear error when neither folder field nor confirm button exists', async () => {
  const desktop = async () => ({
    ok: true,
    data: { snapshot_id: 's00000099', tree_markdown: '- [1] Button "Cancel" [id=2 actions=[invoke]]' },
  })

  await assert.rejects(
    () => pickWindowsFolder({ desktop, where: { pid: 1, window_id: 2 }, folder: 'C:\\Temp\\ext', delay: noDelay }),
    /The folder dialog has no folder field or button/,
  )
})
