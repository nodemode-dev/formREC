/**
 * THIRD-PARTY-NOTICES.txt: setup/notices.mjs writes the licence texts of what ships and its --check refuses a file that
 * misses or keeps a component; /api/notices serves it to Settings, About; the desktop app and the relay image carry it.
 */
import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createServer } from '../src/server/http.js'
import { NOTICES_NAME, readNotices } from '../src/notices.js'
import { Library } from '../src/store/library.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const SCRIPT = path.join(ROOT, 'setup', 'notices.mjs')
const MIT_A = 'MIT License\n\nCopyright (c) 2020 A Author\n\nPermission is hereby granted...\n'
const SHARED = 'Shared crate licence text\n'

function run(args: string[], cargoHome: string): { status: number | null; out: string } {
  const done = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, CARGO_HOME: cargoHome } })
  return { status: done.status, out: `${done.stdout}${done.stderr}` }
}

interface Lock { packages: Record<string, Record<string, unknown>> }

/** A small checkout with what the generator reads, and a cargo registry beside it. */
async function fixture(): Promise<{ root: string; cargo: string; lock: Lock }> {
  const root = await tempDir('formrec-notices-')
  const cargo = await tempDir('formrec-cargo-')
  const lock: Lock = {
    packages: {
      '': { name: 'formrec' },
      'node_modules/a': { version: '1.0.0', license: 'MIT', resolved: 'https://registry.example/a-1.0.0.tgz' },
      'node_modules/a/node_modules/b': { version: '2.0.0', license: 'ISC' },
      'node_modules/devtool': { version: '9.9.9', license: 'MIT', dev: true },
    },
  }
  await mkdir(path.join(root, 'setup'), { recursive: true })
  await writeFile(path.join(root, 'setup', 'stage_desktop'), '#!/bin/bash\nNODE_VERSION=22.1.2\n')
  await writeFile(path.join(root, 'package-lock.json'), JSON.stringify(lock))
  await mkdir(path.join(root, 'node_modules', 'a', 'node_modules', 'b'), { recursive: true })
  await writeFile(path.join(root, 'node_modules', 'a', 'LICENSE'), MIT_A)
  await writeFile(path.join(root, 'node_modules', 'a', 'README.md'), 'not a licence')
  await mkdir(path.join(root, 'node_modules', 'playwright-core'), { recursive: true })
  await writeFile(path.join(root, 'node_modules', 'playwright-core', 'browsers.json'), JSON.stringify({ browsers: [{ name: 'chromium', browserVersion: '150.0.1' }] }))
  await mkdir(path.join(root, 'web', 'vendor', 'rnnoise'), { recursive: true })
  await writeFile(path.join(root, 'web', 'vendor', 'rnnoise', 'COPYING-rnnoise.txt'), 'RNNoise BSD-3-Clause text\n')
  await writeFile(path.join(root, 'web', 'vendor', 'rnnoise', 'LICENSE-rnnoise-wasm.txt'), 'rnnoise-wasm Apache text\n')
  await mkdir(path.join(root, 'src-tauri'), { recursive: true })
  await writeFile(path.join(root, 'src-tauri', 'Cargo.lock'), [
    'version = 4', '',
    '[[package]]', 'name = "formrec-desktop"', 'version = "0.1.0"', 'dependencies = [', ' "one",', ' "two 0.2.0",', ' "gone",', ']', '',
    '[[package]]', 'name = "one"', 'version = "1.0.0"', 'source = "registry+https://github.com/rust-lang/crates.io-index"', 'dependencies = ["bare"]', '',
    '[[package]]', 'name = "two"', 'version = "0.2.0"', 'source = "registry+https://github.com/rust-lang/crates.io-index"', '',
    '[[package]]', 'name = "two"', 'version = "0.3.0"', 'source = "registry+https://github.com/rust-lang/crates.io-index"', '',
    '[[package]]', 'name = "bare"', 'version = "0.0.1"', 'source = "registry+https://github.com/rust-lang/crates.io-index"', '',
    '[[package]]', 'name = "gone"', 'version = "5.0.0"', 'source = "registry+https://github.com/rust-lang/crates.io-index"', '',
    '[[package]]', 'name = "unreached"', 'version = "1.0.0"', 'source = "registry+https://github.com/rust-lang/crates.io-index"', '',
  ].join('\n'))
  const registry = path.join(cargo, 'registry', 'src', 'index.example')
  const crate = async (dir: string, toml: string, files: Record<string, string>): Promise<void> => {
    await mkdir(path.join(registry, dir), { recursive: true })
    await writeFile(path.join(registry, dir, 'Cargo.toml'), toml)
    for (const [name, body] of Object.entries(files)) await writeFile(path.join(registry, dir, name), body)
  }
  await crate('one-1.0.0', '[package]\nname = "one"\nlicense = "MIT OR Apache-2.0"\nrepository = "https://example.org/one"\n\n[dependencies.x]\nlicense = "no"\n', { 'LICENSE-MIT': SHARED, 'LICENSE-APACHE': 'Apache text for one\n' })
  await crate('two-0.2.0', '[package]\nname = "two"\nlicense = "MIT"\n', { LICENSE: SHARED })
  await crate('bare-0.0.1', '[package]\nname = "bare"\nlicense = "Zlib"\nrepository = "https://example.org/bare"\n', {})
  return { root, cargo, lock }
}

describe('third-party notices generator', () => {
  it('writes the licence texts of what ships, once each, and its check passes', async () => {
    const { root, cargo } = await fixture()
    expect(run(['--root', root, '--check'], cargo).out).toContain('THIRD-PARTY-NOTICES.txt is missing')
    expect(run(['--root', root], cargo).status).toBe(0)
    const text = await readFile(path.join(root, NOTICES_NAME), 'utf8')
    expect(text).toContain('runtime: node 22.1.2')
    expect(text).toContain('npm: a 1.0.0\nLicence: MIT\nSource: https://registry.example/a-1.0.0.tgz\n[[ begin file LICENSE ]]\n')
    expect(text).toContain('Copyright (c) 2020 A Author')
    expect(text).not.toContain('not a licence')
    expect(text).toMatch(/npm: b 2\.0\.0\n.*\nSource: https:\/\/www\.npmjs\.com\/package\/b\nNote: Its licence file was not available/)
    expect(text).not.toContain('devtool')
    expect(text).toContain('vendored: rnnoise-wasm 0.2.1')
    expect(text).toContain('RNNoise BSD-3-Clause text')
    // The shell's own crate and crates it does not reach are left out; the version a dependency names is the one kept.
    expect(text).not.toContain('crate: formrec-desktop')
    expect(text).not.toContain('crate: unreached')
    expect(text).not.toContain('crate: two 0.3.0')
    expect(text).toContain('crate: one 1.0.0\nLicence: MIT OR Apache-2.0\nSource: https://example.org/one\n')
    expect(text).toMatch(/crate: bare 0\.0\.1\nLicence: Zlib\nSource: https:\/\/example\.org\/bare\nNote: The published crate carries no licence file/)
    expect(text).toMatch(/crate: gone 5\.0\.0\nLicence: unknown here\nSource: https:\/\/crates\.io\/crates\/gone\/5\.0\.0\nNote: Its source was not in the local cargo registry/)
    // A text two crates share is printed once, at the end.
    expect(text.split(SHARED.trim()).length - 1).toBe(1)
    expect(text).toContain('[[ file LICENSE-MIT: shared text T1 ]]')
    expect(text).toContain('[[ file LICENSE: shared text T1 ]]')
    expect(text).toContain('binary: chromium 150.0.1')
    expect(text).toContain('binary: cloudflared latest')
    expect(run(['--root', root, '--check'], cargo)).toEqual({ status: 0, out: 'third-party notices cover everything that ships\n' })
    // The same inputs give the same file.
    expect(run(['--root', root], cargo).status).toBe(0)
    expect(await readFile(path.join(root, NOTICES_NAME), 'utf8')).toBe(text)
  })

  it('the check names a component that ships without a notice, and one that no longer ships', async () => {
    const { root, cargo, lock } = await fixture()
    run(['--root', root], cargo)
    const next: Lock = { packages: { ...lock.packages, 'node_modules/c': { version: '3.0.0', license: 'MIT' } } }
    delete next.packages['node_modules/a/node_modules/b']
    await writeFile(path.join(root, 'package-lock.json'), JSON.stringify(next))
    await writeFile(path.join(root, 'setup', 'stage_desktop'), 'NODE_VERSION=22.9.9\n')
    const done = run(['--root', root, '--check'], cargo)
    expect(done.status).toBe(1)
    expect(done.out).toContain('npm c 3.0.0 ships but has no notice')
    expect(done.out).toContain('npm b 2.0.0 has a notice but no longer ships')
    expect(done.out).toContain('runtime node 22.9.9 ships but has no notice')
  })

  it('the check needs the installed playwright-core to know the recorder browser', async () => {
    const { root, cargo } = await fixture()
    run(['--root', root], cargo)
    await writeFile(path.join(root, 'node_modules', 'playwright-core', 'browsers.json'), JSON.stringify({ browsers: [{ name: 'chromium', browserVersion: '151.0.0' }] }))
    expect(run(['--root', root, '--check'], cargo).out).toContain('binary chromium 151.0.0 ships but has no notice')
  })

  it('a crate published without licence files takes the texts vendored in setup/licence-texts, with their source', async () => {
    const { root, cargo } = await fixture()
    const folder = path.join(root, 'setup', 'licence-texts', 'crate', 'bare-0.0.1')
    await mkdir(folder, { recursive: true })
    await writeFile(path.join(folder, 'LICENSE'), 'Zlib text for bare\n')
    await writeFile(path.join(folder, 'SOURCE.txt'), 'Upstream licence files for this package.\nRepository: https://example.org/bare\nRef: abc123\nFiles:\n  LICENSE: https://example.org/bare/blob/abc123/LICENSE\n')
    expect(run(['--root', root], cargo).status).toBe(0)
    const text = await readFile(path.join(root, NOTICES_NAME), 'utf8')
    expect(text).toContain('crate: bare 0.0.1\nLicence: Zlib\nSource: https://example.org/bare\nNote: The published crate carries no licence file; the texts below are upstream licence files from https://example.org/bare at abc123, kept in setup/licence-texts/crate/bare-0.0.1 with the SOURCE.txt that names each file\'s origin.\n[[ begin file LICENSE ]]\nZlib text for bare\n[[ end file LICENSE ]]\n[[ begin file SOURCE.txt ]]\n')
    expect(text).not.toContain('its SPDX licence and repository are given above')
    expect(run(['--root', root, '--check'], cargo).status).toBe(0)
    // A reconstructed text is named as such.
    await writeFile(path.join(folder, 'SOURCE.txt'), 'reconstructed from SPDX Zlib, holders from authors in the crate\'s Cargo.toml\n\nNo licence file exists upstream.\n')
    run(['--root', root], cargo)
    expect(await readFile(path.join(root, NOTICES_NAME), 'utf8')).toContain('the texts below are reconstructed from SPDX Zlib, holders from authors in the crate\'s Cargo.toml, kept in setup/licence-texts/crate/bare-0.0.1')
  })

  it('the repository file covers what this checkout ships', () => {
    const done = spawnSync(process.execPath, [SCRIPT, '--check'], { encoding: 'utf8' })
    expect(done.stdout + done.stderr).toBe('third-party notices cover everything that ships\n')
    expect(done.status).toBe(0)
  })
})

describe('the notices in the app', () => {
  it('readNotices finds the file beside package.json, and refuses a missing one', async () => {
    expect((await readNotices())?.startsWith('FormRec third-party notices\n')).toBe(true)
    expect(await readNotices(path.join(await tempDir(), NOTICES_NAME))).toBeUndefined()
  })

  it('/api/notices serves the text behind the token, and 404 when the build has none', async () => {
    const dir = await tempDir()
    const file = path.join(dir, NOTICES_NAME)
    await writeFile(file, 'FormRec third-party notices\n\nnpm: a 1.0.0\n')
    const token = 'n'.repeat(40)
    for (const [noticesFile, want] of [[file, 200], [path.join(dir, 'none.txt'), 404]] as const) {
      const server = createServer({ library: new Library(await tempDir()), token, webDir: dir, noticesFile })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      try {
        expect((await fetch(`${base}/api/notices`)).status).toBe(401)
        const res = await fetch(`${base}/api/notices`, { headers: { Authorization: `Bearer ${token}` } })
        expect(res.status).toBe(want)
        if (want === 200) {
          expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
          expect(res.headers.get('cache-control')).toBe('no-store')
          expect(await res.text()).toContain('npm: a 1.0.0')
        }
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    }
  })

  it('the desktop app, the relay image, CI and Settings carry it', () => {
    const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf8')
    expect(read('setup/stage_desktop')).toMatch(/node setup\/notices\.mjs --check\ncp package\.json package-lock\.json LICENSE NOTICE\.md THIRD-PARTY-NOTICES\.txt "\$APP\/"/)
    expect((JSON.parse(read('src-tauri/tauri.conf.json')) as { bundle: { resources: Record<string, string> } }).bundle.resources['app/']).toBe('app/')
    expect(read('relay/Dockerfile')).toContain('COPY package.json package-lock.json LICENSE NOTICE.md THIRD-PARTY-NOTICES.txt ./')
    expect(read('.github/workflows/ci.yml')).toContain('run: npm run notices:check')
    const html = read('web/index.html')
    expect(html).toMatch(/data-settings-page="about"[\s\S]*data-notices[\s\S]*data-notices-text/)
    expect(read('web/src/settings.ts')).toContain("api.notices()")
  })
})
