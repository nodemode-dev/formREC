// Builds the client once into dist/web: web/tsconfig.json compiled, then scripts/copy-web.mjs places it with the pages,
// styles, brand files and demos. web/boot_frontend runs this under `node --watch-path`, so each change to web/ or
// shared/ builds it again and the running server serves the new files on the next reload.
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc')
const started = Date.now()
try {
  execFileSync(process.execPath, [tsc, '-p', path.join(root, 'web/tsconfig.json')], { cwd: root, stdio: 'inherit' })
} catch {
  console.error('[frontend] the client did not compile; fix the error above and save again')
  process.exit(0)
}
process.chdir(root)
await import('./copy-web.mjs')
console.log(`[frontend] dist/web built in ${((Date.now() - started) / 1000).toFixed(1)} s; reload the page to see it`)
