import { build } from 'esbuild'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
function bundledLicenses(outputs) {
  const paths = new Set()
  for (const output of Object.values(outputs)) for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
    if (!bytesInOutput || !input.includes('node_modules/')) continue
    let dir = dirname(resolve(here, input))
    while (dir.includes('node_modules')) {
      const license = ['LICENSE', 'LICENSE.md', 'LICENSE.txt'].map(name => join(dir, name)).find(existsSync)
      if (license) { paths.add(license); break }
      dir = dirname(dir)
    }
  }
  return [...paths].sort().map(path => readFileSync(path, 'utf8')).join('\n')
}

export async function buildHudPage(board = false) {
  const result = await build({
    absWorkingDir: here, entryPoints: [board ? 'board.jsx' : 'page.jsx'], outfile: 'hud.js', bundle: true, write: false, metafile: true,
    loader: { '.png': 'dataurl' }, platform: 'browser', target: 'chrome100', format: 'iife', minify: true, legalComments: 'inline',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const css = result.outputFiles.find(file => file.path.endsWith('.css')).text
  const js = result.outputFiles.find(file => file.path.endsWith('.js')).text.replace(/<\/script/gi, '<\\/script')
  const licenses = bundledLicenses(result.metafile.outputs)
  // The title names the window: without it WebView2 titles the HUD with the whole data: address, which every
  // Agent listing this computer's windows would read (several kilobytes).
  return '<!doctype html><html lang="zh-CN" data-jarvis-theme="cyan"><head><meta charset="utf-8"><title>' + (board ? '灵栖任务面板' : '灵栖 HUD') + '</title>' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; '+(board ? "connect-src 'self'; " : '')+'img-src data: https:; media-src data: https:">' +
    '<meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1"><style>' + css + '</style></head>' +
    '<body><div id="hud"></div><script>' + js + '</script></body></html>\n<!--' + licenses.replaceAll('-->', '--&gt;') + '-->'
}
