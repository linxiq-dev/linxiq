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
