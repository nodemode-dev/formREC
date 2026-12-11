/** Every place a release sets FormRec's version holds the same X.YY.Z (one digit, 0 to 99, one digit). */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8')
const SITES: [string, RegExp][] = [
  ['package.json', /^ {2}"version": "([^"]+)"/m],
  ['package-lock.json', /^\{\s*"name": "formrec",\s*"version": "([^"]+)"/],
  ['package-lock.json', /"packages": \{\s*"": \{\s*"name": "formrec",\s*"version": "([^"]+)"/],
  ['README.md', /alt="version v(\d+\.\d+\.\d+)"/],
  ['README.md', /badge\/version-v(\d+\.\d+\.\d+)-/],
  ['README.md', /alt="Status: Live - v(\d+\.\d+\.\d+)"/],
  ['README.md', /badge\/status-Live%20--%20v(\d+\.\d+\.\d+)-2ea043/],
  ['CHANGELOG.md', /^## v(\d+\.\d+\.\d+)/m],
  // The desktop app: FormCompiler reads tauri.conf.json's version; Cargo.toml's is the binary's.
  ['src-tauri/tauri.conf.json', /^ {2}"version": "([^"]+)"/m],
  ['src-tauri/Cargo.toml', /^\[package\][^[]*?^version = "([^"]+)"/m],
  ['src-tauri/Cargo.lock', /^name = "formrec-desktop"\nversion = "([^"]+)"/m],
  // The browser extension ships beside the app and says which FormRec it talks to.
  ['extension/manifest.json', /^ {2}"version": "([^"]+)"/m],
]

describe('version sites', () => {
  const found = SITES.map(([file, pattern]) => [file, pattern.exec(read(file))?.[1]] as const)

  it('finds every site', () => {
    for (const [file, value] of found) expect(value, file).toBeTruthy()
  })

  it('agree, in the family form X.YY.Z', () => {
    const versions = new Set(found.map(([, v]) => v))
    expect(versions.size, JSON.stringify(found)).toBe(1)
    expect([...versions][0]).toMatch(/^\d\.(?:[1-9]?\d)\.\d$/)
  })
})
