import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** The version in package.json (two folders up from dist/src or one from src). */
export function version(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  for (const candidate of ['../package.json', '../../package.json']) {
    try {
      const pkg = JSON.parse(readFileSync(path.resolve(here, candidate), 'utf8')) as { name?: string; version?: string }
      if (pkg.name === 'formrec' && pkg.version) return pkg.version
    } catch {
      // try the next one
    }
  }
  return '0.0.0'
}
