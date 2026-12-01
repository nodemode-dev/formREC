/**
 * The family shell: the mark and favicon are served from a fixed list only, Settings reads the data folder and the
 * command line behind the token, the theme is set before the stylesheet, every image carries its size, and colours
 * and z-indexes come from the tokens.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import type http from 'node:http'
import { BRAND_FILES, createServer } from '../src/server/http.js'
import { Library } from '../src/store/library.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const TOKEN = 's'.repeat(40)
let server: http.Server
let base: string
let library: Library

beforeAll(async () => {
  library = new Library(await tempDir())
  const webDir = await tempDir('formrec-web-')
  await mkdir(path.join(webDir, 'brand'), { recursive: true })
  await writeFile(path.join(webDir, 'brand', 'mark-dark-64.png'), 'png')
  await writeFile(path.join(webDir, 'brand', 'other.png'), 'not listed')
  await writeFile(path.join(webDir, 'index.html'), '<!doctype html><title>FormRec</title>')
  server = createServer({ library, token: TOKEN, webDir })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((r) => server.close(() => r())))

describe('brand files', () => {
  it('serves a listed mark as a PNG without the token', async () => {
    const res = await fetch(`${base}/brand/mark-dark-64.png`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
  })

  it('refuses any name not on the list, nested paths and other methods', async () => {
    for (const bad of ['/brand/other.png', '/brand/mark-dark-64.png/x', '/brand', '/brand/%2e%2e%2findex.html', '/brand/mark-dark-64.PNG']) {
      expect((await fetch(`${base}${bad}`)).status, bad).toBe(404)
    }
    expect((await fetch(`${base}/brand/mark-dark-64.png`, { method: 'POST' })).status).toBe(404)
  })

  it('ships every listed file, and the page asks only for listed files', () => {
    for (const file of BRAND_FILES) expect(existsSync(path.join(ROOT, 'web/brand', file)), file).toBe(true)
    const asked = [readFileSync(path.join(ROOT, 'web/index.html'), 'utf8'), readFileSync(path.join(ROOT, 'web/src/home.ts'), 'utf8')]
      .flatMap((text) => [...text.matchAll(/\/brand\/([a-z0-9-]+\.png)/g)].map((m) => m[1]!))
    expect(asked.length).toBeGreaterThan(0)
    for (const file of asked) expect(BRAND_FILES.has(file), file).toBe(true)
  })
})

describe('settings data', () => {
  it('gives the data folder and the command line only behind the token', async () => {
    expect((await fetch(`${base}/api/info`)).status).toBe(401)
    const info = (await (await fetch(`${base}/api/info`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()) as { dataDir: string; cli: string }
    expect(info.dataDir).toBe(library.dataDir)
    expect(info.cli).toMatch(/cli\.js$/)
  })
})

describe('the shell page', () => {
  const page = readFileSync(path.join(ROOT, 'web/index.html'), 'utf8')
  const css = readFileSync(path.join(ROOT, 'web/app.css'), 'utf8')

  it('sets the theme before the stylesheet, and loads views.css after app.css', () => {
    const prepaint = page.indexOf('src="/prepaint.js"')
    expect(prepaint).toBeGreaterThan(0)
    expect(prepaint).toBeLessThan(page.indexOf('href="/app.css"'))
    expect(page.indexOf('href="/app.css"')).toBeLessThan(page.indexOf('href="/views.css"'))
    expect(page).not.toMatch(/<script>(?!<\/script>)/)
  })

  it('gives every image its size', () => {
    for (const img of page.match(/<img [^>]*>/g) ?? []) {
      expect(img).toMatch(/ width="\d+"/)
      expect(img).toMatch(/ height="\d+"/)
    }
  })

  it('has every Settings section, and openers for it from the title bar, the menus and the sidebar', () => {
    for (const section of ['appearance', 'recording', 'guests', 'library', 'agents', 'about']) {
      expect(page).toContain(`data-settings-tab="${section}"`)
      expect(page).toContain(`data-settings-page="${section}"`)
    }
    expect(page).toContain('data-tool="settings"')
    const menus = readFileSync(path.join(ROOT, 'web/src/menus.ts'), 'utf8')
    for (const menu of ['app', 'file', 'help']) {
      const start = menus.indexOf(`{ key: '${menu}'`)
      expect(start, menu).toBeGreaterThan(0)
      const def = menus.slice(start, menus.indexOf('] },', start))
      expect(/settings\('[a-z]+'\)|id: 'app\.preferences'/.test(def), menu).toBe(true)
    }
    for (const mode of ['system', 'dark', 'light']) expect(page).toContain(`data-theme-set="${mode}"`)
  })

  it('keeps colours and layers in the tokens', () => {
    const rules = css.replace(/:root[^{]*\{[^}]*\}/g, '').replace(/@media \(prefers-color-scheme: light\) \{[^}]*\}\s*\}/g, '')
    const layers = [...rules.matchAll(/z-index:\s*([^;}]+)/g)].map((m) => m[1]!.trim())
    expect(layers.length).toBeGreaterThan(0)
    expect(layers.filter((v) => !v.startsWith('var(--z-'))).toEqual([])
    const shell = rules.slice(rules.indexOf('/* The shell'), rules.indexOf('\nh1 {')) + rules.slice(rules.indexOf('/* Home'))
    expect(shell.length).toBeGreaterThan(1000)
    expect(shell.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(|rgb\(/g) ?? []).toEqual([])
  })
})
