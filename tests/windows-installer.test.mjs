import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../products/linxiq-computer/windows/installer.nsi', import.meta.url), 'utf8')
const init = source.match(/Function \.onInit\r?\n([\s\S]*?)\r?\nFunctionEnd/)?.[1]

test('Windows upgrade preserves registered data and drive directories before applying overrides', () => {
  assert.ok(init, 'installer .onInit must exist')
  const positions = {
    registeredData: init.indexOf('ReadRegStr $DATA_DIR HKLM "${POINTER_KEY}" "DataDir"'),
    registeredDrive: init.indexOf('ReadRegStr $DRIVE_DIR HKLM "${POINTER_KEY}" "DriveDir"'),
    defaultData: init.indexOf('StrCpy $DATA_DIR "$R9\\linxiq"'),
    defaultDrive: init.indexOf('StrCpy $DRIVE_DIR "$PROFILE\\LinxiqDrive"'),
    dataOverride: init.indexOf('${GetOptions} $0 "/DATA_DIR=" $1'),
    driveOverride: init.indexOf('${GetOptions} $0 "/DRIVE_DIR=" $2'),
  }
  for (const [name, position] of Object.entries(positions)) assert.notEqual(position, -1, `${name} is missing`)
  assert.ok(positions.registeredData < positions.defaultData, 'registered DataDir must be read before the default')
  assert.ok(positions.registeredDrive < positions.defaultDrive, 'registered DriveDir must be read before the default')
  assert.ok(positions.defaultData < positions.dataOverride, 'explicit DataDir must still win')
  assert.ok(positions.defaultDrive < positions.driveOverride, 'explicit DriveDir must still win')
  assert.match(init, /StrCmp \$DATA_DIR "" 0 \+2\r?\n\s+StrCpy \$DATA_DIR "\$R9\\linxiq"/)
  assert.match(init, /StrCmp \$DRIVE_DIR "" 0 \+2\r?\n\s+StrCpy \$DRIVE_DIR "\$PROFILE\\LinxiqDrive"/)
})

test('Windows installer exposes interactive DataDir/DriveDir/Autostart page while bypassing silent installs', () => {
  assert.match(source, /!include "nsDialogs\.nsh"/)
  assert.match(source, /!include "LogicLib\.nsh"/)
  const dirPageIdx = source.indexOf('!insertmacro MUI_PAGE_DIRECTORY')
  const customPageIdx = source.indexOf('Page custom dataDirsPage dataDirsPageLeave')
  const instFilesIdx = source.indexOf('!insertmacro MUI_PAGE_INSTFILES')
  assert.ok(dirPageIdx > 0 && customPageIdx > dirPageIdx && instFilesIdx > customPageIdx, 'custom page must sit between directory and install pages')
  const customPageFn = source.match(/Function dataDirsPage\r?\n([\s\S]*?)\r?\nFunctionEnd/)?.[1] ?? ''
  assert.match(customPageFn, /\$\{If\} \$\{Silent\}\r?\n\s+Abort/, 'silent installs must skip custom GUI page')
  assert.match(customPageFn, /NSD_CreateBrowseButton/, 'browse buttons for directories must exist')
  assert.match(customPageFn, /NSD_CreateCheckbox/, 'autostart toggle checkbox must exist')
  const leaveFn = source.match(/Function dataDirsPageLeave\r?\n([\s\S]*?)\r?\nFunctionEnd/)?.[1] ?? ''
  assert.match(leaveFn, /StrCpy \$DATA_DIR/)
  assert.match(leaveFn, /StrCpy \$DRIVE_DIR/)
  assert.match(leaveFn, /StrCpy \$AUTOSTART_OPT "auto"/)
  assert.match(leaveFn, /StrCpy \$AUTOSTART_OPT "demand"/)
})
