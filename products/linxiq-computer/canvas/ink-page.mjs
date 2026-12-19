/**
 * canvas/ink.js for the page that shows the boards (pages/src/ink.html): one plain script that sets `Ink`, put into the
 * page by linxiq-pages (app.rs, like look.css). It is kept in pages/src/ink.js, since linxiq-pages takes its pages in
 * when it is compiled; tests/ink.test.mjs says when it is not what this makes any more.
 *
 *   node canvas/ink-page.mjs       writes pages/src/ink.js
 */
import { build } from 'esbuild'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const PAGE_SCRIPT = join(here, '..', 'pages', 'src', 'ink.js')
const BANNER = `// Made by canvas/ink-page.mjs from canvas/ink.js: do not change it here.
// perfect-freehand 1.2.3 (MIT, Copyright (c) 2021 Stephen Ruiz Ltd) and points-on-path 0.2.1 (MIT, Copyright (c) 2020
// Preet) are in it; the pen's settings and the outline as a path are Excalidraw's (MIT, Copyright (c) 2020 Excalidraw).`

export async function inkPage() {
  const made = await build({
    entryPoints: [join(here, 'ink.js')], bundle: true, write: false, format: 'iife', globalName: 'Ink', platform: 'browser',
    target: ['safari16', 'chrome110'], minify: true, legalComments: 'none', logLevel: 'error', banner: { js: BANNER },
  })
  return made.outputFiles[0].text
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(PAGE_SCRIPT, await inkPage())
  console.log(PAGE_SCRIPT)
}
