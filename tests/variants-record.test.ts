/**
 * Variants recorded for real: a local page in Chromium, one walkthrough with variables recorded for three value sets.
 * The typed value reaching the page and the caption and chapter title differ per variant, each variant has its own
 * substituted walkthrough.json and `variantOf` (without the private variable), the source recording is byte for byte
 * untouched, the recording with variables keeps its template and records its defaults, and cancelling mid-run stops
 * the recording in progress, saves nothing of it and skips the rest.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { chromium, type Browser } from 'playwright'
import { recordTool } from '../src/mcp/tools.js'
import { variantsTool } from '../src/variants/tools.js'
import { Library } from '../src/store/library.js'
import type { VariantProgress } from '../src/variants/run.js'
import { tempDir } from './helpers.js'
import { startSite, type Site } from './fixtures/runner-site.js'

let site: Site
let browser: Browser

beforeAll(async () => {
  site = await startSite()
  browser = await chromium.launch()
})
afterAll(async () => {
  await browser.close()
  await site.close()
})

const fast = { minHoldMs: 0, cursorMs: 30, settleMs: 60, typingDelayMs: 2 }

const walkthrough = () => ({
  formrec: 1,
  title: 'Order for {{name}}',
  summary: 'A tour of the order form for {{name}}.',
  baseUrl: site.url,
  viewport: { width: 900, height: 700 },
  pace: fast,
  capture: { quality: 'standard' },
  variables: [
    { name: 'name', default: 'Ada', description: 'who orders' },
    { name: 'size', default: 'Small' },
    { name: 'code', default: 'c-0', private: true },
  ],
  steps: [
    { id: 'open', title: 'The form for {{name}}', say: 'The order form, for {{name}}.', action: { kind: 'goto', url: '/' } },
    { id: 'name', title: 'Name', say: 'Typing {{name}}.', action: { kind: 'fill', target: { label: 'Name' }, value: '{{name}}' } },
    { id: 'code', title: 'Code', action: { kind: 'fill', target: { label: 'Access code' }, value: '{{code}}' } },
    { id: 'size', title: 'Size {{size}}', action: { kind: 'select', target: { label: 'Size' }, label: '{{size}}' } },
    { id: 'submit', title: 'Submit', action: { kind: 'click', target: { role: 'button', name: 'Submit' } } },
    { id: 'sent', title: 'Sent', say: 'Sent for {{name}}.', action: { kind: 'waitFor', text: 'sent {{name}}' } },
  ],
})

const sizeValue: Record<string, string> = { Small: 's', Medium: 'm', Large: 'l' }

describe('variants recorded in Chromium', () => {
  it('records the defaults, then one recording per value set, linked to the source and leaving it untouched', async () => {
    const library = new Library(await tempDir('formrec-variants-'))
    const deps = { library, allowedRoots: [await tempDir('formrec-roots-')], browser }
    site.submitted.length = 0

    // The plain recording types the defaults and keeps the walkthrough with its variables beside it.
    const source = await recordTool({ library, allowedRoots: deps.allowedRoots }, { walkthrough: walkthrough() })
    expect(site.submitted).toEqual([{ name: 'Ada', code: 'c-0', size: 's', news: false }])
    const saved = JSON.parse(await readFile(library.file(source.id, 'walkthrough.json'), 'utf8'))
    expect(saved.title).toBe('Order for Ada')
    expect(JSON.stringify(saved)).not.toContain('{{')
    const kept = JSON.parse(await readFile(library.file(source.id, 'variants.json'), 'utf8'))
    expect(kept.walkthrough.title).toBe('Order for {{name}}')

    const files = ['recording.json', 'walkthrough.json', 'variants.json', 'captions.vtt', 'chapters.vtt']
    const snapshot = async () => Promise.all(files.map((f) => readFile(library.file(source.id, f), 'utf8')))
    const before = await snapshot()

    site.submitted.length = 0
    const sets = [
      { name: 'Grace', size: 'Large', code: 'k-111' },
      { name: 'Lin O\'Neil', size: 'Medium', code: 'k-222' },
      { name: 'Åsa "Q" Berg', code: 'k-333' },
    ]
    const events: VariantProgress[] = []
    const done = await variantsTool({ ...deps, record: undefined }, { recording: source.id, values: sets }, { onProgress: (p) => events.push(p) })

    expect(done.cancelled).toBe(false)
    expect(done.results.map((r) => r.ok)).toEqual([true, true, true])
    expect(done.results.every((r) => (r.failedSteps ?? []).length === 0)).toBe(true)

    // The typed value reached the page, a different one each time, in order.
    expect(site.submitted).toEqual([
      { name: 'Grace', code: 'k-111', size: sizeValue['Large'], news: false },
      { name: 'Lin O\'Neil', code: 'k-222', size: sizeValue['Medium'], news: false },
      { name: 'Åsa "Q" Berg', code: 'k-333', size: sizeValue['Small'], news: false },
    ])

    // Each variant is its own recording: its caption, chapter titles and walkthrough.json carry its own values.
    const ids = done.results.map((r) => r.id!)
    expect(new Set(ids).size).toBe(3)
    expect(ids).not.toContain(source.id)
    const names = ['Grace', 'Lin O\'Neil', 'Åsa "Q" Berg']
    for (const [i, id] of ids.entries()) {
      const rec = await library.get(id)
      expect(rec!.title).toBe(`Order for ${names[i]}`)
      expect(rec!.chapters[0]!.title).toBe(`The form for ${names[i]}`)
      expect(rec!.chapters[1]!.say).toBe(`Typing ${names[i]}.`)
      expect(rec!.chapters.at(-1)!.say).toBe(`Sent for ${names[i]}.`)
      expect(rec!.chapters.find((c) => c.stepId === 'size')!.title).toBe(`Size ${i === 0 ? 'Large' : i === 1 ? 'Medium' : 'Small'}`)
      expect(rec!.variantOf).toEqual({ id: source.id, values: { name: names[i], size: i === 0 ? 'Large' : i === 1 ? 'Medium' : 'Small' } })
      expect(JSON.stringify(rec!.variantOf)).not.toMatch(/k-\d\d\d/)
      expect(await readFile(library.file(id, 'captions.vtt'), 'utf8')).toContain(`Typing ${names[i]}.`)
      const own = JSON.parse(await readFile(library.file(id, 'walkthrough.json'), 'utf8'))
      expect(own.title).toBe(`Order for ${names[i]}`)
      expect(own.variables).toBeUndefined()
      expect(JSON.stringify(own)).not.toContain('{{')
      expect(own.steps[1].action.value).toBe(names[i])
    }
    // The captions differ between the variants.
    const captions = await Promise.all(ids.map((id) => readFile(library.file(id, 'captions.vtt'), 'utf8')))
    expect(new Set(captions).size).toBe(3)

    // Private values are in no result and no event.
    expect(JSON.stringify(done.results)).not.toMatch(/k-\d\d\d/)
    expect(JSON.stringify(events)).not.toMatch(/k-\d\d\d/)

    // Progress: one start per variant, steps counted, then done.
    expect(events[0]).toEqual({ state: 'checked', total: 3 })
    expect(events.filter((e) => e.state === 'start').map((e) => (e as { index: number }).index)).toEqual([0, 1, 2])
    expect(events.filter((e) => e.state === 'step').length).toBe(18)
    expect(events.filter((e) => e.state === 'done').length).toBe(3)

    // The source is untouched, and the library holds it and the three variants.
    expect(await snapshot()).toEqual(before)
    expect((await library.list()).map((r) => r.id).sort()).toEqual([source.id, ...ids].sort())
    expect((await library.get(source.id))!.variantOf).toBeUndefined()
  }, 240_000)

  it('records from a walkthrough file and a CSV values file (an empty cell takes the default)', async () => {
    const { writeFile } = await import('node:fs/promises')
    const dir = await tempDir('formrec-files-')
    const library = new Library(await tempDir('formrec-variants-'))
    await writeFile(`${dir}/tour.json`, JSON.stringify({ ...walkthrough(), steps: walkthrough().steps.map((s) => (s.id === 'sent' ? { ...s, action: { kind: 'waitFor', text: 'sent {{name}}', timeoutMs: 1500 } } : s)) }))
    await writeFile(`${dir}/values.csv`, 'name,size\nBea,Large\nCy,\n')
    site.submitted.length = 0
    const done = await variantsTool({ library, allowedRoots: [dir], browser }, { file: `${dir}/tour.json`, valuesFile: `${dir}/values.csv` })
    expect(done.results.map((r) => r.ok)).toEqual([true, true])
    expect(site.submitted.map((s) => (s as { name: string; size: string }).size)).toEqual(['l', 's'])
    const rec = await library.get(done.results[0]!.id!)
    expect(rec!.variantOf).toEqual({ values: { name: 'Bea', size: 'Large' } })

    // A values file outside the allowed folders is refused.
    await expect(variantsTool({ library, allowedRoots: [await tempDir('formrec-other-')], browser }, { file: `${dir}/tour.json`, valuesFile: `${dir}/values.csv` })).rejects.toThrow()
  }, 240_000)

  it('stops on cancel: the recording in progress is not saved and the rest are skipped', async () => {
    const library = new Library(await tempDir('formrec-variants-'))
    const abort = new AbortController()
    site.submitted.length = 0
    const done = await variantsTool(
      { library, allowedRoots: [await tempDir('formrec-roots-')], browser },
      { walkthrough: walkthrough(), values: [{ name: 'One' }, { name: 'Two' }, { name: 'Three' }] },
      { signal: abort.signal, onProgress: (p) => { if (p.state === 'step' && p.index === 1 && p.step === 2) abort.abort() } },
    )
    expect(done.cancelled).toBe(true)
    expect(done.results.map((r) => r.ok)).toEqual([true])
    const all = await library.list()
    expect(all.map((r) => r.title)).toEqual(['Order for One'])
    expect(site.submitted.map((s) => (s as { name: string }).name)).toEqual(['One'])
  }, 240_000)
})
