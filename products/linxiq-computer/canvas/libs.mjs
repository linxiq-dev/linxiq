/**
 * The drawing libraries an Agent's drawing can use without a network (linxiq:three, linxiq:d3, …): each one plain script
 * that sets one global, since a sandboxed frame on a Mac takes no modules over linxiq://.
 *
 *   node canvas/libs.mjs [--out <folder>]    default .artifacts/linxiq/canvas; packaged beside the runtime
 */
import { build } from 'esbuild'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url)), root = resolve(here, '../..', '..')
export const LIBRARIES = {
  three: `import * as three from 'three'
    import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
    import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
    import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'
    import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
    window.THREE = { ...three, OrbitControls, GLTFLoader, RoundedBoxGeometry, RoomEnvironment }`,
  d3: "import * as d3 from 'd3'; window.d3 = { ...d3 }",
  echarts: "import * as echarts from 'echarts'; window.echarts = { ...echarts }",
  mermaid: "import mermaid from 'mermaid'; mermaid.initialize({ startOnLoad: true, theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'default' }); window.mermaid = mermaid",
  rough: "import rough from 'roughjs'; window.rough = rough",
  lottie: "import lottie from 'lottie-web/build/player/lottie_light.js'; window.lottie = lottie",
}
/** The person's pen on the board (perfect-freehand, MIT), small enough to be part of the page: pages/src/freehand.js. */
export async function freehand() {
  const made = await build({ stdin: { contents: "import { getStroke } from 'perfect-freehand'; window.getStroke = getStroke", resolveDir: here }, bundle: true, format: 'iife', platform: 'browser', target: 'safari16', minify: true, legalComments: 'none', write: false })
  return `/* perfect-freehand 1.2.3, Copyright (c) 2021 Stephen Ruiz Ltd, MIT License. Written by scripts/look.mjs. */\n${made.outputFiles[0].text.trim()}\n`
}
export async function buildLibraries(folder) {
  mkdirSync(folder, { recursive: true })
  await Promise.all(Object.entries(LIBRARIES).map(([name, contents]) => build({
    stdin: { contents, resolveDir: here, sourcefile: `${name}.js` }, outfile: join(folder, `${name}.js`),
    bundle: true, format: 'iife', platform: 'browser', target: ['safari16', 'chrome110'], minify: true, legalComments: 'none', logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
  })))
  // Whose they are, as their licenses ask.
  const find = createRequire(import.meta.url), whose = ['three', 'd3', 'echarts', 'mermaid', 'roughjs', 'lottie-web', 'perfect-freehand', 'marked'].map(name => {
    let at = dirname(find.resolve(name))
    while (!existsSync(join(at, 'package.json')) || JSON.parse(readFileSync(join(at, 'package.json'), 'utf8')).name !== name) at = dirname(at)
    const { version } = JSON.parse(readFileSync(join(at, 'package.json'), 'utf8')), files = readdirSync(at).filter(file => /^(?:license|notice|copying)/i.test(file)).flatMap(file => statSync(join(at, file)).isDirectory() ? readdirSync(join(at, file)).map(one => join(file, one)) : [file])
    return `${'='.repeat(20)} ${name} ${version} ${'='.repeat(20)}\n\n${files.map(file => readFileSync(join(at, file), 'utf8').trim()).join('\n\n')}\n`
  })
  writeFileSync(join(folder, 'LICENSES.txt'), whose.join('\n'))
  return Object.fromEntries(Object.keys(LIBRARIES).map(name => [name, statSync(join(folder, `${name}.js`)).size]))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = process.argv[2] === '--out' ? resolve(process.argv[3]) : join(root, '.artifacts/linxiq/canvas')
  console.log(await buildLibraries(out))
}
