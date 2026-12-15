import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Playwright is used as a CDP client. Keep its startup metadata in the one-file runtime. */
export const playwrightMetadata = {
  name: 'playwright-metadata',
  setup(builder) {
    builder.onLoad({ filter: /playwright-core[\\/]lib[\\/]coreBundle\.js$/ }, ({ path }) => {
      const directory = dirname(path)
      let contents = readFileSync(path, 'utf8')
      const files = ['package.json', 'browsers.json']
      for (const file of files) {
        const asset = JSON.stringify(JSON.parse(readFileSync(join(directory, '..', file), 'utf8')))
        const call = new RegExp(`require\\(import_path\\d+\\.default\\.join\\(packageRoot, "${file.replace('.', '\\.')}"\\)\\)`)
        if (!call.test(contents)) throw new Error('Playwright metadata layout changed')
        contents = contents.replace(call, () => asset)
      }
      return { contents, resolveDir: directory, loader: 'js' }
    })
  },
}
