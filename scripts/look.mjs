/** Writes what products/linxiq-computer/look.js says into the programs that draw: the canvas's pages and the tray. */
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { WRITTEN } from '../products/linxiq-computer/look.js'
for (const [file, text] of Object.entries(WRITTEN)) writeFileSync(fileURLToPath(new URL(`../products/linxiq-computer/${file}`, import.meta.url)), text())

import { freehand } from '../products/linxiq-computer/canvas/libs.mjs'
writeFileSync(fileURLToPath(new URL('../products/linxiq-computer/pages/src/freehand.js', import.meta.url)), await freehand())
