// The Rust crates compiled into the desktop shell, for setup/notices.mjs: the packages Cargo.lock reaches from the
// shell's own crate, and each one's licence, repository and licence files from the local cargo registry cache
// ($CARGO_HOME/registry/src, read only; nothing is downloaded and cargo is not run). Cargo.lock lists the crates of
// every target, so the list covers the macOS, Windows and Linux builds together.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const ROOT_CRATE = 'formrec-desktop'
const LICENCE_PREFIXES = ['LICENSE', 'LICENCE', 'COPYING', 'NOTICE', 'COPYRIGHT', 'UNLICENSE', 'AUTHORS']

/** The [[package]] tables of a Cargo.lock: name, version, source and dependencies (the only keys read). */
export function lockPackages(text) {
  const packages = []
  let current
  let inDeps = false
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '[[package]]') {
      current = { dependencies: [] }
      packages.push(current)
      inDeps = false
      continue
    }
    if (!current) continue
    if (inDeps) {
      if (line.startsWith(']')) inDeps = false
      else {
        const dep = /^"([^"]+)"/.exec(line)
        if (dep) current.dependencies.push(dep[1])
      }
      continue
    }
    const field = /^(name|version|source) = "([^"]*)"$/.exec(line)
    if (field) current[field[1]] = field[2]
    else if (/^dependencies = \[/.test(line)) {
      const inline = /^dependencies = \[(.*)\]$/.exec(line)
      if (inline) current.dependencies.push(...[...inline[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]))
      else inDeps = true
    }
  }
  return packages
}

/** The registry crates the root crate reaches, as [name, version] pairs sorted by name then version. */
export function lockedCrates(tauriDir) {
  const packages = lockPackages(readFileSync(path.join(tauriDir, 'Cargo.lock'), 'utf8'))
  const byKey = new Map(packages.map((p) => [`${p.name} ${p.version}`, p]))
  const versions = new Map()
  for (const p of packages) versions.set(p.name, [...(versions.get(p.name) ?? []), p.version])
  const root = packages.find((p) => p.name === ROOT_CRATE)
  if (!root) throw new Error(`Cargo.lock has no ${ROOT_CRATE} package`)
  const seen = new Set()
  const queue = [`${root.name} ${root.version}`]
  while (queue.length) {
    const key = queue.pop()
    for (const spec of byKey.get(key)?.dependencies ?? []) {
      const parts = spec.split(' ')
      const dep = parts.length >= 2 ? `${parts[0]} ${parts[1]}` : `${parts[0]} ${versions.get(parts[0])?.[0]}`
      if (!seen.has(dep)) {
        seen.add(dep)
        queue.push(dep)
      }
    }
  }
  return [...seen]
    .filter((key) => byKey.get(key)?.source)
    .map((key) => key.split(' '))
    .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0] < b[0] ? -1 : 1))
}

function registryFolder([name, version]) {
  const home = process.env.CARGO_HOME || path.join(os.homedir(), '.cargo')
  const src = path.join(home, 'registry', 'src')
  if (!existsSync(src)) return undefined
  for (const index of readdirSync(src).sort()) {
    const folder = path.join(src, index, `${name}-${version}`)
    if (existsSync(path.join(folder, 'Cargo.toml'))) return folder
  }
  return undefined
}

/** license, license-file and repository from a published Cargo.toml's [package] table. */
export function manifestFields(text) {
  const fields = {}
  let inPackage = false
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('[')) {
      inPackage = line === '[package]'
      continue
    }
    if (!inPackage) continue
    const field = /^(license|license-file|repository) = "((?:[^"\\]|\\.)*)"$/.exec(line)
    if (field) fields[field[1]] = field[2]
  }
  return fields
}

function licenceFiles(folder, named) {
  const names = readdirSync(folder)
    .filter((name) => LICENCE_PREFIXES.some((prefix) => name.toUpperCase().startsWith(prefix)) && statSync(path.join(folder, name)).isFile())
    .sort()
  if (named && !names.includes(named) && existsSync(path.join(folder, named)) && statSync(path.join(folder, named)).isFile()) names.push(named)
  return names.map((name) => [name, readFileSync(path.join(folder, name), 'utf8')])
}

/** A crate's licence, source and files; state is files, no-files (the published crate has none) or missing (not cached here). */
export function describeCrate(crate) {
  const folder = registryFolder(crate)
  if (!folder) return { licence: 'unknown here', source: `https://crates.io/crates/${crate[0]}/${crate[1]}`, files: [], state: 'missing' }
  const meta = manifestFields(readFileSync(path.join(folder, 'Cargo.toml'), 'utf8'))
  const files = licenceFiles(folder, meta['license-file'])
  return {
    licence: meta.license || (meta['license-file'] ? 'see the licence file' : 'unknown here'),
    source: meta.repository || `https://crates.io/crates/${crate[0]}/${crate[1]}`,
    files,
    state: files.length ? 'files' : 'no-files',
  }
}
