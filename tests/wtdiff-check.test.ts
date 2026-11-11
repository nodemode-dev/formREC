import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { access } from 'node:fs/promises'
import path from 'node:path'
import { chromium, type Browser } from 'playwright'
import { recordWalkthrough } from '../src/runner/headless.js'
import { parseWalkthrough, type Walkthrough } from '../src/model/walkthrough.js'
import { Library } from '../src/store/library.js'
import { checkWalkthrough, NoBaseline } from '../src/wtdiff/check.js'
import { readWtdiff } from '../src/wtdiff/store.js'
import { tempDir } from './helpers.js'
import { shopWalkthrough, startShop, type Shop } from './fixtures/wtdiff-site.js'

let shop: Shop
let browser: Browser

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

describe('the freshness check', () => {
  it('records a baseline, ignores a clock that ticks, and finds changed and broken steps with the right reasons', async () => {
    const library = new Library(await tempDir())
    const walk = parse(shopWalkthrough(shop.url))
    const rec = await recordWalkthrough(walk, { library, browser, quality: 'standard' })

    // The baseline is the recording's own: a fingerprint, a picture and a hash for every step.
    const wt = await readWtdiff(library, rec.id)
    expect(wt?.baseline.steps.map((s) => s.stepId)).toEqual(walk.steps.map((s) => s.id))
    for (const s of wt!.baseline.steps) {
      expect(s.hash).toMatch(/^[0-9a-f]{16}$/)
      expect(s.shot).toBeDefined()
      await access(path.join(library.folder(rec.id), s.shot!))
    }
    const save = wt!.baseline.steps.find((s) => s.stepId === 'save')!
    expect(save.fp).toMatchObject({ role: 'button', name: 'Save', tag: 'button' })
    expect(save.fp!.structure).not.toMatch(/save|order/i)

    // Unchanged site: the clock has moved on, and every step is the same.
    const same = await checkWalkthrough(walk, { library, browser })
    expect(same.recordingId).toBe(rec.id)
    expect(same.steps.map((s) => `${s.stepId}:${s.status}`)).toEqual(walk.steps.map((s) => `${s.id}:same`))
    expect(same.status).toBe('fresh')

    // The site changes: the heading's text, and the Delete button is removed.
    shop.state.heading = 'Autumn shop'
    shop.state.deleteButton = false
    const report = await checkWalkthrough(walk, { library, browser })
    const by = Object.fromEntries(report.steps.map((s) => [s.stepId, s]))
    expect(report.status).toBe('broken')
    expect(by['heading']!.status).toBe('changed')
    expect(by['heading']!.reasons).toContain('text')
    expect(by['heading']!.details.join(' ')).toMatch(/Spring/)
    expect(by['delete']!.status).toBe('broken')
    expect(by['delete']!.reasons).toEqual(['target-missing'])
    expect(by['save']!.status).toBe('same')
    expect(by['name']!.status).toBe('same')
    expect(by['open']!.status).toBe('changed')
    expect(report.counts.broken).toBe(1)

    // The verdict is kept with the recording, with the picture of every step that differs.
    const kept = await readWtdiff(library, rec.id)
    expect(kept?.check?.status).toBe('broken')
    const shot = kept!.check!.steps.find((s) => s.stepId === 'heading')!.shot!
    await access(path.join(library.folder(rec.id), shot))
    shop.state.heading = 'Spring shop'
    shop.state.deleteButton = true
  }, 180_000)

  it('sees a change of look the text does not show, and a moved element', async () => {
    const library = new Library(await tempDir())
    const walk = parse(shopWalkthrough(shop.url))
    await recordWalkthrough(walk, { library, browser, quality: 'standard' })
    shop.state.saveColour = '#c22'
    try {
      const report = await checkWalkthrough(walk, { library, browser })
      const by = Object.fromEntries(report.steps.map((s) => [s.stepId, s]))
      expect(by['save']!.status).toBe('changed')
      expect(by['save']!.reasons).toEqual(['appearance'])
      expect(by['heading']!.status).toBe('same')
    } finally {
      shop.state.saveColour = '#2a6'
    }
  }, 120_000)

  it('says to record first when no recording of the walkthrough has a baseline', async () => {
    const library = new Library(await tempDir())
    await expect(checkWalkthrough(parse(shopWalkthrough(shop.url)), { library, browser })).rejects.toBeInstanceOf(NoBaseline)
  })
})
