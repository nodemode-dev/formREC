import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser } from 'playwright'
import { recordWalkthrough } from '../src/runner/headless.js'
import { parseWalkthrough, type Walkthrough } from '../src/model/walkthrough.js'
import { locate, readingMs, resolveUrl, MIN_HOLD_MS } from '../src/runner/locate.js'
import { Library } from '../src/store/library.js'
import { fixtureRepo, tempDir } from './helpers.js'

const FIXTURES = path.join(import.meta.dirname, 'fixtures')
let site: http.Server
let baseUrl: string
let browser: Browser

beforeAll(async () => {
  site = http.createServer(async (req, res) => {
    const name = req.url === '/' ? 'app.html' : (req.url ?? '').slice(1)
    try {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(await readFile(path.join(FIXTURES, path.basename(name))))
    } catch {
      res.writeHead(404).end()
    }
  })
  await new Promise<void>((r) => site.listen(0, '127.0.0.1', r))
  baseUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`
  browser = await chromium.launch()
})
afterAll(async () => {
  await browser.close()
  await new Promise<void>((r) => site.close(() => r()))
})

function parse(input: unknown): Walkthrough {
  const result = parseWalkthrough(input)
  if (!result.ok) throw new Error(result.errors.join('\n'))
  return result.walkthrough
}

describe('recordWalkthrough', () => {
  it('drives the page, records a video and links chapters to code', async () => {
    const repo = await fixtureRepo()
    const library = new Library(await tempDir())
    const walk = parse({
      formrec: 1,
      title: 'Save a project',
      baseUrl,
      viewport: { width: 800, height: 600 },
      codebase: { root: repo.root, repoUrl: 'https://github.com/o/r' },
      steps: [
        { id: 'home', title: 'Projects', say: 'This is the projects page.', action: { kind: 'goto', url: '/' }, code: [{ path: 'src/app.ts', symbol: 'handleSave' }], holdMs: 200 },
        { id: 'name', title: 'Name it', say: '', action: { kind: 'fill', target: { selector: '#name' }, value: 'Ada' } },
        { id: 'save', title: 'Save', say: 'Save keeps it.', action: { kind: 'click', target: { role: 'button', name: 'Save' } } },
        { id: 'look', title: 'Saved', highlight: { text: 'Saved Ada' }, holdMs: 100 },
        { id: 'missing', title: 'Missing', action: { kind: 'click', target: { selector: '#nope' } } },
        { id: 'settings', title: 'Settings', action: { kind: 'goto', url: '/settings.html' } },
      ],
    })
    const rec = await recordWalkthrough(walk, { library, browser, allowedRoots: [repo.root] })
    expect(rec.source).toBe('agent')
    expect(rec.codebase).toMatchObject({ commit: repo.commit, root: await realpath(repo.root) })
    expect(rec.chapters.map((c) => c.stepId)).toEqual(['home', 'name', 'save', 'look', 'missing', 'settings'])
    expect(rec.chapters[0]?.code[0]).toMatchObject({ status: 'ok', line: 4 })
    expect(rec.chapters[0]!.startMs).toBe(0)
    expect(rec.chapters[0]!.endMs - rec.chapters[0]!.startMs).toBeGreaterThanOrEqual(MIN_HOLD_MS)
    expect(rec.chapters[3]?.error).toBeUndefined()
    expect(rec.chapters[4]?.error).toMatch(/Timeout|waiting/i)
    expect(rec.chapters[5]?.pageUrl).toBe(`${baseUrl}/settings.html`)
    const save = rec.chapters[2]!
    expect(save.action).toBe('click')
    expect(save.actionMs).toBeGreaterThanOrEqual(save.startMs)
    expect(save.actionMs).toBeLessThanOrEqual(save.endMs)
    expect(save.box!.width).toBeGreaterThan(10)
    expect(save.box!.x + save.box!.width).toBeLessThanOrEqual(800)
    expect(save.box!.y + save.box!.height).toBeLessThanOrEqual(600)
    expect(rec.chapters[0]).toMatchObject({ action: 'goto' })
    expect(rec.chapters[0]!.box).toBeUndefined()
    expect(rec.chapters[3]!.action).toBeUndefined()
    expect(rec.chapters[3]!.box!.height).toBeGreaterThan(0)
    expect(rec.chapters[4]).toMatchObject({ action: 'click' })
    expect(rec.chapters[4]!.actionMs).toBeUndefined()
    for (let i = 1; i < rec.chapters.length; i += 1) {
      expect(rec.chapters[i]!.startMs).toBeGreaterThanOrEqual(rec.chapters[i - 1]!.endMs)
    }
    const dir = library.folder(rec.id)
    expect((await stat(path.join(dir, 'video.webm'))).size).toBeGreaterThan(1000)
    expect(await readdir(dir)).toEqual(expect.arrayContaining(['captions.vtt', 'chapters.vtt', 'recording.json', 'walkthrough.json', 'video.webm']))
    expect(await readdir(dir)).not.toContain('raw')
    expect(await readFile(path.join(dir, 'captions.vtt'), 'utf8')).toContain('Save keeps it.')
  }, 120_000)

  it('opens baseUrl when the first step is not a goto, and records an unreachable page as a failed step', async () => {
    const library = new Library(await tempDir())
    const ok = await recordWalkthrough(parse({ formrec: 1, title: 'Base', baseUrl, steps: [{ id: 'a', title: 'A', holdMs: 50 }] }), { library, browser })
    expect(ok.chapters[0]?.pageUrl).toBe(`${baseUrl}/`)
    const bad = parse({ formrec: 1, title: 'Bad', steps: [{ id: 'a', title: 'A', action: { kind: 'goto', url: 'http://127.0.0.1:1/' } }] })
    const failed = await recordWalkthrough(bad, { library, browser })
    expect(failed.chapters[0]?.error).toMatch(/^page.goto: net::ERR_/)
    expect((await library.list()).map((f) => f.title).sort()).toEqual(['Bad', 'Base'])
    expect((await readdir(library.root)).length).toBe(2)
  }, 60_000)
})

describe('runner helpers', () => {
  it('opens http and https only', () => {
    expect(resolveUrl('/x', 'http://a.test/b/')).toBe('http://a.test/x')
    expect(() => resolveUrl('file:///etc/passwd')).toThrow('only opens http and https')
    expect(() => resolveUrl('javascript:alert(1)', 'http://a.test')).toThrow()
  })

  it('holds long enough to read', () => {
    expect(readingMs('')).toBe(0)
    expect(readingMs('', 300)).toBe(300)
    expect(readingMs('one two')).toBe(MIN_HOLD_MS)
    expect(readingMs(Array(150).fill('w').join(' '))).toBe(60_000)
  })

  it('locates by selector, role and text', async () => {
    const page = await browser.newPage()
    await page.goto(baseUrl)
    expect(await locate(page, { selector: '#save' }).textContent()).toBe('Save')
    expect(await locate(page, { role: 'heading' }).textContent()).toBe('Projects')
    expect(await locate(page, { text: 'Settings' }).getAttribute('href')).toBe('/settings.html')
    await page.close()
  })
})
