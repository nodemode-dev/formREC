/**
 * The demos that ship with FormRec: served read only from a fixed list of demo ids and file names, never through the
 * library; every demo the client lists has its files in demos/, and each recording's tracks exist.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import type http from 'node:http'
import { createServer, DEMO_IDS } from '../src/server/http.js'
import { Library } from '../src/store/library.js'
import { version } from '../src/version.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const TOKEN = 'u'.repeat(40)
let server: http.Server
let base: string
let library: Library

beforeAll(async () => {
  library = new Library(await tempDir())
  const webDir = await tempDir('formrec-web-')
  await mkdir(path.join(webDir, 'demos', 'self-tour'), { recursive: true })
  await writeFile(path.join(webDir, 'demos', 'self-tour', 'recording.json'), '{"id":"self-tour"}')
  await writeFile(path.join(webDir, 'demos', 'self-tour', 'walkthrough.json'), '{}')
  await writeFile(path.join(webDir, 'index.html'), '<!doctype html><title>FormRec</title>')
  server = createServer({ library, token: TOKEN, webDir })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((r) => server.close(() => r())))

describe('demo files', () => {
  it('serves a listed demo file without the token', async () => {
    const res = await fetch(`${base}/demos/self-tour/recording.json`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: 'self-tour' })
  })

  it('refuses names outside the fixed lists, and other methods', async () => {
    for (const bad of ['/demos/self-tour/walkthrough.json', '/demos/other/recording.json', '/demos/self-tour', '/demos/self-tour/recording.json/x', '/demos/self-tour/%2e%2e%2findex.html']) {
      expect((await fetch(`${base}${bad}`)).status, bad).toBe(404)
    }
    expect((await fetch(`${base}/demos/self-tour/recording.json`, { method: 'DELETE' })).status).toBe(404)
  })

  it('never adds a demo to the library', async () => {
    await fetch(`${base}/demos/self-tour/recording.json`)
    expect(await library.list()).toEqual([])
  })

  it('reports the version behind the token', async () => {
    expect((await fetch(`${base}/api/info`)).status).toBe(401)
    const res = await fetch(`${base}/api/info`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    expect(await res.json()).toMatchObject({ version: version(), dataDir: library.dataDir })
  })
})

describe('the demos in the repository', () => {
  const client = readFileSync(path.join(ROOT, 'web/src/demos.ts'), 'utf8')
  const listed = [...client.matchAll(/id: '([a-z0-9-]+)'/g)].map((m) => m[1])

  it('lists the same demos in the client, the server and the Help menu', () => {
    const menu = readFileSync(path.join(ROOT, 'web/index.html'), 'utf8')
    expect(listed.sort()).toEqual([...DEMO_IDS].sort())
    for (const id of listed) expect(menu).toContain(`href="#/demo/${id}"`)
  })

  it('keeps one Help menu item per demo, and an About item', () => {
    const source = readFileSync(path.join(ROOT, 'web/src/menus.ts'), 'utf8')
    const help = source.slice(source.indexOf("{ key: 'help'"), source.indexOf(']\n\n', source.indexOf("{ key: 'help'")))
    const demoRows = [...help.matchAll(/\.\.\.DEMOS\.map\(\(d\)[^\n]*/g)].map((m) => m[0])
    expect(demoRows).toHaveLength(1)
    expect(demoRows[0]).toContain('act: go(`#/demo/${d.id}`)')
    expect(demoRows[0]).not.toContain('data:')
    expect(source).toContain("import { DEMOS } from './demos.js'")
    expect(listed.length).toBeGreaterThan(0)
    expect(help).toContain("settings('about')")
  })

  it('ships each demo with its recording, its media, a poster, a README and credits', () => {
    for (const id of listed) {
      const dir = path.join(ROOT, 'demos', id!)
      for (const file of ['recording.json', 'poster.png', 'README.md', 'CREDITS.md']) expect(existsSync(path.join(dir, file)), `${id}/${file}`).toBe(true)
      const rec = JSON.parse(readFileSync(path.join(dir, 'recording.json'), 'utf8')) as { id: string; video?: string; tracks?: { file: string }[]; chapters: { error?: string }[]; codebase?: { root?: string } }
      expect(rec.id).toBe(id)
      expect(rec.chapters.length).toBeGreaterThan(0)
      expect(rec.chapters.filter((c) => c.error)).toEqual([])
      expect(rec.codebase?.root).toBeUndefined()
      for (const file of [rec.video ?? 'video.webm', ...(rec.tracks ?? []).map((t) => t.file)]) expect(existsSync(path.join(dir, file)), `${id}/${file}`).toBe(true)
    }
  })
})
