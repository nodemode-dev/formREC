import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { access, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { chromium, type Browser } from 'playwright'
import { recordWalkthrough } from '../src/runner/headless.js'
import { ffmpegAvailable } from '../src/runner/capture.js'
import { parseWalkthrough, type Walkthrough } from '../src/model/walkthrough.js'
import { Library } from '../src/store/library.js'
import { checkWalkthrough } from '../src/wtdiff/check.js'
import { NothingToRerecord, rerecord } from '../src/wtdiff/rerecord.js'
import { freshnessMap, readWtdiff } from '../src/wtdiff/store.js'
import { LibraryStore } from '../src/features/library/store.js'
import { overview } from '../src/features/library/routes.js'
import { fixtureRepo, tempDir } from './helpers.js'
import { shopWalkthrough, startShop, type Shop } from './fixtures/wtdiff-site.js'

let shop: Shop
let browser: Browser
const hasFfmpeg = ffmpegAvailable()

beforeAll(async () => {
  shop = await startShop()
  browser = await chromium.launch()
}, 60_000)
afterAll(async () => {
  await browser.close()
  await shop.close()
})

function parse(input: unknown): Walkthrough {
  const result = parseWalkthrough(input)
  if (!result.ok) throw new Error(result.errors.join('\n'))
  return result.walkthrough
}

function seconds(file: string): number {
  return Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim())
}

describe.skipIf(!hasFfmpeg)('re-recording what the check found', () => {
  it('records the changed and broken steps alone, splices them into a new version, keeps the old one and updates chapters and anchors', async () => {
    const repo = await fixtureRepo()
    const library = new Library(await tempDir())
    const steps = (shopWalkthrough(shop.url).steps as Record<string, unknown>[]).map((s) => (s.id === 'save' ? { ...s, code: [{ path: 'src/app.ts', symbol: 'handleSave' }] } : s))
    const walk = parse({ ...shopWalkthrough(shop.url), codebase: { root: repo.root }, steps })
    const first = await recordWalkthrough(walk, { library, browser, allowedRoots: [repo.root] })
    expect(first.version).toBeUndefined()
    const saveBefore = first.chapters.find((c) => c.stepId === 'save')!
    expect(saveBefore.code[0]).toMatchObject({ status: 'ok', line: 4 })
    const oldVideo = await readFile(library.file(first.id, 'video.webm'))

    // The site changes: a new heading, and the Delete button is now called Remove.
    shop.state.heading = 'Autumn shop'
    shop.state.deleteLabel = 'Remove'
    // The code changes too: three lines above handleSave.
    const file = path.join(repo.root, 'src', 'app.ts')
    await writeFile(file, `// one\n// two\n// three\n${await readFile(file, 'utf8')}`)
    execFileSync('git', ['-C', repo.root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qam', 'move'])
    const head = execFileSync('git', ['-C', repo.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    try {
      const report = await checkWalkthrough(walk, { library, browser, allowedRoots: [repo.root] })
      const bad = report.steps.filter((s) => s.status !== 'same').map((s) => s.stepId)
      expect(bad).toEqual(expect.arrayContaining(['heading', 'delete']))
      expect(report.head).toBe(head)
      expect((await freshnessMap(library))[first.id]).toBe('broken')
      expect((await overview(new LibraryStore(library, library.dataDir))).stale).toEqual({ [first.id]: 'broken' })

      // The walkthrough follows the site: the delete step now presses Remove. Same steps, same ids.
      const updated = parse({
        ...shopWalkthrough(shop.url),
        codebase: { root: repo.root },
        steps: steps.map((s) => (s.id === 'delete' ? { ...s, action: { kind: 'click', target: { role: 'button', name: 'Remove' } } } : s)),
      })
      const done = await rerecord(first.id, { library, browser, allowedRoots: [repo.root], walkthrough: updated })
      expect(done.steps).toEqual(expect.arrayContaining(['heading', 'delete']))
      expect(done.steps).not.toContain('save')
      expect(done.version).toBe(2)

      // A new version of the same recording: same id, the old files kept.
      const now = (await library.get(first.id))!
      expect(now.id).toBe(first.id)
      expect(now.version).toBe(2)
      expect(now.updatedAt).toBeDefined()
      expect(now.createdAt).toBe(first.createdAt)
      expect(await readFile(path.join(library.folder(first.id), 'versions', 'v1', 'video.webm'))).toEqual(oldVideo)
      const oldRec = JSON.parse(await readFile(path.join(library.folder(first.id), 'versions', 'v1', 'recording.json'), 'utf8')) as { chapters: unknown[] }
      expect(oldRec.chapters).toHaveLength(6)
      const wt = await readWtdiff(library, first.id)
      expect(wt?.versions.map((v) => v.n)).toEqual([1])
      expect(wt?.versions[0]?.steps).toEqual(done.steps)

      // Chapters: still one per step, re-timed one after the other, the new video as long as they say.
      expect(now.chapters.map((c) => c.stepId)).toEqual(first.chapters.map((c) => c.stepId))
      expect(now.chapters[0]!.startMs).toBe(0)
      for (let i = 1; i < now.chapters.length; i += 1) expect(now.chapters[i]!.startMs).toBeGreaterThanOrEqual(now.chapters[i - 1]!.endMs - 1)
      expect(Math.abs(seconds(library.file(first.id, 'video.webm')) * 1000 - now.durationMs)).toBeLessThan(1500)
      const chapter = (id: string) => now.chapters.find((c) => c.stepId === id)!
      expect(chapter('heading').error).toBeUndefined()
      expect(chapter('delete').error).toBeUndefined()
      expect(chapter('save').say).toBe(saveBefore.say)

      // Anchors: resolved again at the code as it is now.
      expect(chapter('save').code[0]).toMatchObject({ status: 'ok', line: 7, commit: head })
      expect(now.codebase?.commit).toBe(head)
      expect(await readFile(library.file(first.id, 'chapters.vtt'), 'utf8')).toContain('The heading')

      // The check follows: what was recorded again is the same now, and the library stops marking it.
      expect(wt?.check?.steps.find((s) => s.stepId === 'heading')?.status).toBe('same')
      const again = await checkWalkthrough(updated, { library, browser, allowedRoots: [repo.root] })
      expect(again.steps.filter((s) => s.status === 'broken')).toEqual([])
      expect(again.steps.find((s) => s.stepId === 'heading')?.status).toBe('same')
      expect(again.steps.find((s) => s.stepId === 'delete')?.status).toBe('same')
      await access(path.join(library.folder(first.id), 'wtdiff-b-heading.png'))
    } finally {
      shop.state.heading = 'Spring shop'
      shop.state.deleteLabel = 'Delete'
    }
  }, 300_000)

  it('records the whole walkthrough again as a new version, and says when there is nothing to do', async () => {
    const library = new Library(await tempDir())
    const walk = parse(shopWalkthrough(shop.url))
    const first = await recordWalkthrough(walk, { library, browser })
    await checkWalkthrough(walk, { library, browser })
    await expect(rerecord(first.id, { library, browser })).rejects.toBeInstanceOf(NothingToRerecord)

    const done = await rerecord(first.id, { library, browser, steps: 'all' })
    expect(done.steps).toBe('all')
    const now = (await library.get(first.id))!
    expect(now.version).toBe(2)
    expect(now.chapters).toHaveLength(6)
    expect((await stat(path.join(library.folder(first.id), 'versions', 'v1', 'video.webm'))).size).toBeGreaterThan(0)
    expect((await readWtdiff(library, first.id))?.baseline.steps).toHaveLength(6)
  }, 300_000)
})
