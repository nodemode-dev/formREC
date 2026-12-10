import { existsSync } from 'node:fs'
import path from 'node:path'
import { defineConfig, type Plugin } from 'vitest/config'

/**
 * web/tsconfig.json merges web/src and shared/ with rootDirs, so client code says './avatar-logic.js' for a module that
 * lives in shared/. Vite does not read rootDirs: this resolves such a sibling name to shared/ the same way.
 */
function sharedSiblings(): Plugin {
  const web = path.resolve('web', 'src') + path.sep
  return {
    name: 'formrec-shared-siblings',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer || !source.startsWith('./') || !source.endsWith('.js') || !importer.startsWith(web)) return null
      if (existsSync(path.join(path.dirname(importer), source.replace(/\.js$/, '.ts')))) return null
      const shared = path.resolve('shared', source.slice(2).replace(/\.js$/, '.ts'))
      return existsSync(shared) ? shared : null
    },
  }
}

export default defineConfig({
  plugins: [sharedSiblings()],
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 60_000,
    // Tests act as the person at the window unless they say otherwise (tests/setup-window.ts).
    setupFiles: ['tests/setup-window.ts'],
    coverage: {
      include: ['src/**/*.ts', 'shared/**/*.ts'],
      exclude: ['src/cli.ts'],
      reporter: ['text-summary', 'text'],
    },
  },
})
