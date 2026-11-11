/**
 * The 0.9.0 additions to interactive demos, pure: a person's clicks as hotspots and steps, demo insights from events,
 * which events are kept, and translated words (what a viewer gets, what a stale or hidden translation does).
 */
import { describe, expect, it } from 'vitest'
import { clickMoments, hotspotFromBox, planWithClicks, CLICK_GAP_MS } from '../src/features/interactive/build.js'
import { demoEventOk, demoInsights } from '../src/features/interactive/insights.js'
import { sourceKey, type Demo, type Step } from '../src/features/interactive/model.js'
import { publishable, renderPage, stepKey, viewDemo } from '../src/features/interactive/public.js'
import { EventInputSchema, type ShareEvent } from '../src/features/share/model.js'
import type { Chapter } from '../src/model/recording.js'
import { writeClicks } from '../src/features/autozoom/clicks.js'
import { Library } from '../src/store/library.js'
import { tempDir } from './helpers.js'

const chapter = (over: Partial<Chapter> & { stepId: string }): Chapter => ({ title: over.stepId, say: `say ${over.stepId}`, startMs: 0, endMs: 1000, code: [], ...over })
const step = (id: string, n: number, over: Partial<Step> = {}): Step => ({
  id, title: id, text: `text ${id}`, image: `interactive-${n}.webp`, atMs: n * 100, hidden: false, textEdited: false, hotspotEdited: false, ...over,
})
const demo = (steps: Step[], over: Partial<Demo> = {}): Demo => ({
  interactive: 1, recordingId: 'rec-1', title: 'Tour', builtAt: '2026-11-10T10:00:00.000Z', picture: { width: 800, height: 450, format: 'webp' }, steps, ...over,
})
const box = (x: number, y: number) => ({ x: x - 0.05, y: y - 0.05, w: 0.1, h: 0.1 })

describe('planWithClicks', () => {
  it('gives a chapter the click made inside it, and takes its picture at the click when the runner kept no action time', () => {
    const rec = { durationMs: 20_000, chapters: [chapter({ stepId: 'a', startMs: 0, endMs: 6000 }), chapter({ stepId: 'b', startMs: 6000, endMs: 13_000 }), chapter({ stepId: 'c', startMs: 13_000, endMs: 20_000 })] }
    const plan = planWithClicks(rec, [{ tMs: 2000, box: box(0.5, 0.5) }, { tMs: 8000, box: box(0.1, 0.1) }])
    expect(plan.map((p) => [p.id, p.atMs, p.from, Boolean(p.spot), p.action])).toEqual([['a', 2000, 'chapter', true, 'click'], ['b', 8000, 'chapter', true, 'click'], ['c', 16_500, 'chapter', false, undefined]])
  })

  it('keeps a recorded box and the runner\'s action time over a click', () => {
    const rec = { durationMs: 10_000, chapters: [chapter({ stepId: 'a', startMs: 0, endMs: 5000, action: 'fill', actionMs: 1200, box: { x: 1, y: 2, width: 3, height: 4 } }), chapter({ stepId: 'b', startMs: 5000, endMs: 9000, action: 'press', actionMs: 6000 })] }
    const plan = planWithClicks(rec, [{ tMs: 2000, box: box(0.5, 0.5) }, { tMs: 7000, box: box(0.2, 0.2) }])
    expect(plan[0]).toMatchObject({ id: 'a', atMs: 1200, action: 'fill', box: { x: 1, y: 2, width: 3, height: 4 } })
    expect(plan[0]!.spot).toBeUndefined()
    expect(plan[1]).toMatchObject({ id: 'b', atMs: 6000, action: 'press', spot: box(0.2, 0.2) })
  })

  it('makes a step of each click when there are no chapters, and none when there is nothing', () => {
    const plan = planWithClicks({ durationMs: 9000, chapters: [] }, [{ tMs: 1000, box: box(0.3, 0.3) }, { tMs: 4000, box: box(0.6, 0.7) }, { tMs: 99_000, box: box(0.1, 0.1) }])
    expect(plan.map((p) => [p.id, p.title, p.text, p.atMs, p.from])).toEqual([['click-1', 'Click 1', '', 1000, 'click'], ['click-2', 'Click 2', '', 4000, 'click']])
    expect(planWithClicks({ durationMs: 9000, chapters: [] }, [])).toEqual([])
    // A recording whose every chapter failed is also a recording of clicks.
    expect(planWithClicks({ durationMs: 9000, chapters: [chapter({ stepId: 'x', error: 'no such button' })] }, [{ tMs: 100, box: box(0.5, 0.5) }]).map((p) => p.id)).toEqual(['click-1'])
  })

  it('stays inside 99 steps and the recording', () => {
    const many = Array.from({ length: 150 }, (_, i) => ({ tMs: i * 1000, box: box(0.5, 0.5) }))
    expect(planWithClicks({ durationMs: 1e6, chapters: [] }, many)).toHaveLength(99)
    const last = planWithClicks({ durationMs: 5000, chapters: [] }, [{ tMs: 5000, box: box(0.5, 0.5) }])
    expect(last[0]!.atMs).toBe(4900)
  })
})

describe('hotspotFromBox', () => {
  it('scales a normalised box to the picture and clips it', () => {
    expect(hotspotFromBox({ x: 0.45, y: 0.45, w: 0.1, h: 0.1 }, { width: 800, height: 450 })).toEqual({ x: 360, y: 202.5, width: 80, height: 45 })
    expect(hotspotFromBox({ x: 0.95, y: -0.02, w: 0.1, h: 0.1 }, { width: 1000, height: 500 })).toEqual({ x: 950, y: 0, width: 50, height: 40 })
    expect(hotspotFromBox({ x: 1.2, y: 0, w: 0.1, h: 0.1 }, { width: 1000, height: 500 })).toBeUndefined()
  })
})

describe('clickMoments', () => {
  it('reads clicks.jsonl through the autozoom reader, normalised to the picture, and joins presses closer than the gap', async () => {
    const dir = await tempDir('formrec-demoplus-')
    const library = new Library(dir)
    await library.prepare('person-1')
    await library.save({ formrec: 1, id: 'person-1', title: 'By hand', summary: '', source: 'person', createdAt: '2026-11-01T10:00:00.000Z', mode: 'screen', video: 'video.webm', durationMs: 20_000, chapters: [] })
    await writeClicks(library, 'person-1', [
      { t: 2000, x: 640, y: 400, w: 1280, h: 800, button: 'left', source: 'extension' },
      { t: 2000 + CLICK_GAP_MS - 1, x: 650, y: 400, w: 1280, h: 800 },
      { t: 5000, x: 128, y: 80, w: 1280, h: 800, button: 'right' },
      { t: 6000, x: 5000, y: 80, w: 1280, h: 800 },
    ])
    const rec = (await library.get('person-1'))!
    const moments = await clickMoments(library, rec)
    expect(moments.map((m) => m.tMs)).toEqual([2000, 5000])
    expect(moments[0]!.box.x).toBeCloseTo(0.45, 5)
    expect(moments[0]!.box.y).toBeCloseTo(0.45, 5)
    expect(moments[0]!.box.w).toBeCloseTo(0.1, 5)
    expect(moments[1]!.box.x).toBeCloseTo(0.05, 5)
    expect(moments[1]!.box.y).toBeCloseTo(0.05, 5)
  })
})

describe('demo events', () => {
  const d = demo([step('a', 1), step('b', 2), step('c', 3, { hidden: true })], { end: { title: 'End', text: 'Bye', cta: { label: 'Go', url: 'https://example.com' }, edited: false } })
  it('keeps events that name a shown step, refuses hidden and unknown ones, and passes the video events through', () => {
    expect(demoEventOk(d, { type: 'demo-view', step: 'a' })).toBe(true)
    expect(demoEventOk(d, { type: 'demo-step', step: 'b', via: 'hotspot' })).toBe(true)
    expect(demoEventOk(d, { type: 'demo-step', step: 'c', via: 'next' })).toBe(false)
    expect(demoEventOk(d, { type: 'demo-step', step: 'nope' })).toBe(false)
    expect(demoEventOk(d, { type: 'demo-view' })).toBe(false)
    expect(demoEventOk(d, { type: 'demo-cta' })).toBe(true)
    expect(demoEventOk(demo([step('a', 1)]), { type: 'demo-cta' })).toBe(false)
    expect(demoEventOk(d, { type: 'demo-done' })).toBe(true)
    expect(demoEventOk(d, { type: 'play' })).toBe(true)
  })
  it('is read by the share events schema, with the same limits', () => {
    expect(EventInputSchema.parse({ type: 'demo-step', visit: 'abcdefgh', step: 'a', via: 'key', atMs: 5 })).toMatchObject({ step: 'a', via: 'key' })
    expect(() => EventInputSchema.parse({ type: 'demo-step', visit: 'abcdefgh', via: 'teleport' })).toThrow()
    expect(() => EventInputSchema.parse({ type: 'demo-step', visit: 'abcdefgh', step: 'x'.repeat(81) })).toThrow()
  })
})

describe('demoInsights', () => {
  const d = demo([step('a', 1), step('b', 2), step('c', 3), step('h', 4, { hidden: true })], { end: { title: 'End', text: 'Bye', cta: { label: 'Go', url: 'https://example.com' }, edited: false } })
  let n = 0
  const ev = (visit: string, type: ShareEvent['type'], atMs: number, over: Partial<ShareEvent> = {}): ShareEvent => ({ type, visit, atMs, ts: `2026-11-10T10:00:${String(n++ % 60).padStart(2, '0')}.000Z`, shareId: 'S'.repeat(22), ...over })

  it('counts views, where visits stop, hotspot against Next and keys, completion and the button', () => {
    const events: ShareEvent[] = [
      // v1: a, hotspot to b, next to c, key to the end card, done, button.
      ev('v1', 'demo-view', 0, { step: 'a' }), ev('v1', 'demo-step', 100, { step: 'b', via: 'hotspot' }), ev('v1', 'demo-step', 200, { step: 'c', via: 'next' }),
      ev('v1', 'demo-done', 300, { via: 'key' }), ev('v1', 'demo-cta', 400),
      // v2: stops on b after a key move.
      ev('v2', 'demo-view', 0, { step: 'a' }), ev('v2', 'demo-step', 50, { step: 'b', via: 'key' }),
      // v3: looks at a only.
      ev('v3', 'demo-view', 0, { step: 'a' }),
      // v4: arrives out of order in the file (atMs orders it), goes back.
      ev('v4', 'demo-step', 90, { step: 'b', via: 'hotspot' }), ev('v4', 'demo-view', 0, { step: 'a' }), ev('v4', 'demo-step', 120, { step: 'a', via: 'back' }),
      // Video events and a hidden step are not demo numbers.
      ev('v5', 'view', 0), ev('v6', 'demo-view', 0, { step: 'h' }),
    ]
    const ins = demoInsights(d, events)
    expect(ins).toMatchObject({ views: 4, completions: 1, completionRate: 0.25, ctaClicks: 1, ctaClickRate: 0.25, hotspotMoves: 2, nextMoves: 1, keyMoves: 2, hotspotShare: 0.4 })
    const by = Object.fromEntries(ins.steps.map((s) => [s.id, s]))
    expect(Object.keys(by)).toEqual(['a', 'b', 'c'])
    expect(by['a']).toMatchObject({ reached: 4, stoppedHere: 2, leftBy: { hotspot: 2, next: 0, key: 1 } })
    expect(by['b']).toMatchObject({ reached: 3, stoppedHere: 1, leftBy: { hotspot: 0, next: 1, key: 0 } })
    expect(by['c']).toMatchObject({ reached: 1, stoppedHere: 0, leftBy: { hotspot: 0, next: 0, key: 1 } })
    expect(JSON.stringify(ins)).not.toContain('"h"')
  })

  it('says nothing about viewers by name and is empty without events', () => {
    const none = demoInsights(d, [])
    expect(none).toMatchObject({ views: 0, completionRate: 0, hotspotShare: 0 })
    expect(none.steps.map((s) => s.reached)).toEqual([0, 0, 0])
    const withEmail = demoInsights(d, [ev('v1', 'demo-view', 0, { step: 'a', email: 'ana@example.com' })])
    expect(JSON.stringify(withEmail)).not.toContain('ana@')
  })
})

describe('the player file', () => {
  it('stays one file with no import, so it runs from the zip, and reports only to an address the page was given', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile('web/src/interactive-view.ts', 'utf8')
    expect(source).not.toMatch(/^\s*import\s/m)
    expect(source).not.toMatch(/\bimport\(/)
    // The only network call is the reporter, and it exists only when boot.events does.
    expect(source.match(/\bfetch\(/g)).toHaveLength(1)
    expect(source).toContain('if (!events) return undefined')
  })
})

describe('translated words', () => {
  const a = step('a', 1)
  const b = step('b', 2)
  const hidden = step('c', 3, { hidden: true })
  const end = { title: 'End', text: 'Bye', cta: { label: 'Go', url: 'https://example.com' }, edited: false }
  const key = (s: { title: string; text: string }): string => sourceKey(s.title, s.text)
  const es = {
    title: 'Recorrido', at: '2026-11-10T10:00:00.000Z',
    steps: { a: { title: 'A es', text: 'texto a', src: key(a) }, b: { title: 'B es', text: 'texto b', src: key(b) }, c: { title: 'C es', text: 'texto c', src: key(hidden) } },
    end: { title: 'Fin', text: 'Adios', cta: 'Ir', src: key(end) },
  }
  const d = demo([a, b, hidden], { end, language: 'en', translations: { es } })

  it('gives a viewer the shown steps\' words only, and leaves out a line whose original changed', () => {
    const view = viewDemo(d)
    expect(view.langs).toEqual(['es'])
    expect(Object.keys(view.translations!['es']!.steps)).toEqual(['a', 'b'])
    expect(view.translations!['es']!.end).toEqual({ title: 'Fin', text: 'Adios', cta: 'Ir' })
    expect(JSON.stringify(view)).not.toContain('C es')
    const edited = viewDemo({ ...d, steps: [{ ...a, text: 'changed' }, b, hidden] })
    expect(Object.keys(edited.translations!['es']!.steps)).toEqual(['b'])
    const none = viewDemo({ ...d, steps: [{ ...a, text: 'changed' }, { ...b, title: 'also' }, hidden], end: { ...end, text: 'new' } })
    expect(none.langs).toBeUndefined()
    expect(none.translations).toBeUndefined()
    expect(stepKey(a)).toBe(key(a))
  })

  it('leaves a hidden step\'s translation out of what is published', () => {
    const out = publishable(d)
    expect(out.steps.map((s) => s.id)).toEqual(['a', 'b'])
    expect(Object.keys(out.translations!['es']!.steps)).toEqual(['a', 'b'])
    expect(JSON.stringify(out)).not.toContain('C es')
    expect(JSON.stringify(d)).toContain('C es')
  })

  it('opens the page in the language asked for, titled in it from the first byte, and in the original for any other', () => {
    const open = renderPage(d, { images: 'img/', lang: 'es' })
    expect(open).toContain('<title>Recorrido</title>')
    expect(open).toContain('data-iv-page-title>Recorrido</h1>')
    expect(open).toContain('<html lang="es">')
    expect(open).toContain('"lang":"es"')
    for (const lang of ['fr', '__proto__', 'constructor', '', null, undefined]) {
      const page = renderPage(d, { images: 'img/', lang })
      expect(page, String(lang)).toContain('<title>Tour</title>')
      expect(page).not.toContain('"lang":')
    }
    expect(renderPage(d, { images: 'img/' })).not.toContain('"events"')
    expect(renderPage(d, { images: '/s-api/x/interactive/', events: '/s-api/x/events' })).toContain('"events":"/s-api/x/events"')
    expect(renderPage(d, { images: 'img/', lang: 'es' })).not.toContain('C es')
  })
})
