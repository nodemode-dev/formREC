/**
 * The interactive demo's pure parts: which moments are pictured, the hotspot scaled and clipped to the picture, the
 * picture size read from the file, a rebuild that keeps the owner's edits, edits applied, the end card from the
 * recording's call to action, what a viewer is given (hidden steps never), and what a relay may take.
 */
import { describe, expect, it } from 'vitest'
import { applyEdits, endCardFor, hotspotFor, imageSize, mergeRebuild, planSteps } from '../src/features/interactive/build.js'
import { DemoSchema, EditsSchema, IMAGE_NAME, type Demo, type Step } from '../src/features/interactive/model.js'
import { pictureFor, publicName, renderPage, viewDemo } from '../src/features/interactive/public.js'
import { allowed } from '../src/relay/allow.js'
import type { Chapter } from '../src/model/recording.js'

const chapter = (over: Partial<Chapter> & { stepId: string }): Chapter => ({ title: over.stepId, say: `say ${over.stepId}`, startMs: 0, endMs: 1000, code: [], ...over })

const step = (id: string, n: number, over: Partial<Step> = {}): Step => ({
  id, title: id, text: `text ${id}`, image: `interactive-${n}.webp`, atMs: n * 100, hidden: false, textEdited: false, hotspotEdited: false, ...over,
})

const demo = (steps: Step[], over: Partial<Demo> = {}): Demo => ({
  interactive: 1, recordingId: 'rec-1', title: 'Tour', builtAt: '2026-11-10T10:00:00.000Z', picture: { width: 800, height: 450, format: 'webp' }, steps, ...over,
})

describe('planSteps', () => {
  it('pictures the action when the runner kept its time, else the middle of the chapter', () => {
    const plan = planSteps({ durationMs: 10_000, chapters: [chapter({ stepId: 'a', startMs: 1000, endMs: 3000, actionMs: 2500, action: 'click' }), chapter({ stepId: 'b', startMs: 4000, endMs: 6000 })] })
    expect(plan.map((p) => [p.id, p.atMs, p.action])).toEqual([['a', 2500, 'click'], ['b', 5000, undefined]])
  })

  it('pictures a goto in the middle of its chapter, where the page it opened is on screen', () => {
    const plan = planSteps({ durationMs: 10_000, chapters: [chapter({ stepId: 'g', startMs: 0, endMs: 4000, actionMs: 100, action: 'goto' })] })
    expect(plan[0]!.atMs).toBe(2000)
  })

  it('leaves out a failed step, keeps ids unique, stays inside the recording and takes at most 99', () => {
    const chapters = [chapter({ stepId: 'x', error: 'no such button' }), chapter({ stepId: 'y', actionMs: 50_000 }), chapter({ stepId: 'y' })]
    const plan = planSteps({ durationMs: 8000, chapters })
    expect(plan.map((p) => p.id)).toEqual(['y', 'y-2'])
    expect(plan[0]!.atMs).toBe(7900)
    const many = planSteps({ durationMs: 1e6, chapters: Array.from({ length: 150 }, (_, i) => chapter({ stepId: `s${i}` })) })
    expect(many).toHaveLength(99)
  })
})

describe('hotspotFor', () => {
  const viewport = { width: 1000, height: 500 }
  it('scales the box from the viewport to the picture', () => {
    expect(hotspotFor({ x: 100, y: 50, width: 200, height: 100 }, viewport, { width: 500, height: 250 })).toEqual({ x: 50, y: 25, width: 100, height: 50 })
  })
  it('clips to the picture and drops a box that is outside it or has no viewport', () => {
    expect(hotspotFor({ x: 950, y: -20, width: 100, height: 60 }, viewport, { width: 1000, height: 500 })).toEqual({ x: 950, y: 0, width: 50, height: 40 })
    expect(hotspotFor({ x: 1200, y: 10, width: 50, height: 50 }, viewport, { width: 1000, height: 500 })).toBeUndefined()
    expect(hotspotFor({ x: 1, y: 1, width: 5, height: 5 }, undefined, { width: 10, height: 10 })).toBeUndefined()
    expect(hotspotFor(undefined, viewport, { width: 10, height: 10 })).toBeUndefined()
  })
})

describe('imageSize', () => {
  it('reads PNG and the three WebP kinds from their headers', () => {
    const png = Buffer.alloc(33)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png)
    png.writeUInt32BE(640, 16)
    png.writeUInt32BE(360, 20)
    expect(imageSize(png)).toEqual({ width: 640, height: 360 })
    const riff = (kind: string): Buffer => {
      const b = Buffer.alloc(40)
      b.write('RIFF', 0, 'ascii')
      b.write('WEBP', 8, 'ascii')
      b.write(kind, 12, 'ascii')
      return b
    }
    const lossy = riff('VP8 ')
    lossy.writeUInt16LE(1280, 26)
    lossy.writeUInt16LE(720, 28)
    expect(imageSize(lossy)).toEqual({ width: 1280, height: 720 })
    const lossless = riff('VP8L')
    lossless.writeUInt32LE((1279 | (719 << 14)) >>> 0, 21)
    expect(imageSize(lossless)).toEqual({ width: 1280, height: 720 })
    const extended = riff('VP8X')
    extended.writeUIntLE(1279, 24, 3)
    extended.writeUIntLE(719, 27, 3)
    expect(imageSize(extended)).toEqual({ width: 1280, height: 720 })
    expect(imageSize(Buffer.from('not a picture at all, just text'))).toBeUndefined()
  })
})

describe('a rebuild keeps what the owner changed', () => {
  it('keeps hidden steps, edited words, an edited hotspot (scaled to a new picture) and the end card words', () => {
    const old = demo([
      step('a', 1, { hidden: true }),
      step('b', 2, { title: 'My title', text: 'My words', textEdited: true, hotspot: { x: 100, y: 50, width: 200, height: 100 }, hotspotEdited: true }),
      step('c', 3, { hotspot: { x: 1, y: 1, width: 5, height: 5 } }),
    ], { end: { title: 'Mine', text: 'My end', cta: { label: 'Go', url: 'https://example.com/' }, edited: true }, title: 'Renamed' })
    const fresh = demo([
      step('a', 1), step('b', 2, { hotspot: { x: 9, y: 9, width: 9, height: 9 } }), step('c', 3, { hotspot: { x: 20, y: 20, width: 20, height: 20 } }), step('d', 4),
    ], { picture: { width: 400, height: 225, format: 'webp' }, end: { title: 'Ready to try it?', text: 'Summary', cta: { label: 'Go', url: 'https://example.com/' }, edited: false } })
    const merged = mergeRebuild(fresh, old)
    expect(merged.steps.map((s) => [s.id, s.hidden])).toEqual([['a', true], ['b', false], ['c', false], ['d', false]])
    expect(merged.steps[1]).toMatchObject({ title: 'My title', text: 'My words', textEdited: true, hotspot: { x: 50, y: 25, width: 100, height: 50 }, hotspotEdited: true })
    expect(merged.steps[2]!.hotspot).toEqual({ x: 20, y: 20, width: 20, height: 20 })
    expect(merged.end).toMatchObject({ title: 'Mine', text: 'My end', edited: true })
    expect(merged.title).toBe('Renamed')
    expect(mergeRebuild(fresh, undefined)).toBe(fresh)
  })
})

describe('applyEdits', () => {
  const base = demo([step('a', 1, { hotspot: { x: 10, y: 10, width: 50, height: 50 } }), step('b', 2)], { end: { title: 'End', text: 'Words', edited: false } })

  it('changes words, hides, moves a hotspot inside the picture and removes one; never touches the input', () => {
    const next = applyEdits(base, { title: 'New', steps: [{ id: 'a', title: 'T', text: 'W', hotspot: { x: 790, y: 440, width: 100, height: 100 } }, { id: 'b', hidden: true }], end: { text: 'Bye' } })
    expect(next.title).toBe('New')
    expect(next.steps[0]).toMatchObject({ title: 'T', text: 'W', textEdited: true, hotspotEdited: true, hotspot: { x: 790, y: 440, width: 10, height: 10 } })
    expect(next.steps[1]!.hidden).toBe(true)
    expect(next.end).toMatchObject({ title: 'End', text: 'Bye', edited: true })
    expect(base.steps[0]!.title).toBe('a')
    const removed = applyEdits(base, { steps: [{ id: 'a', hotspot: null }] })
    expect(removed.steps[0]!.hotspot).toBeUndefined()
    expect(removed.steps[0]!.hotspotEdited).toBe(true)
  })

  it('refuses a step that is not there and a demo with every step hidden', () => {
    expect(() => applyEdits(base, { steps: [{ id: 'zzz', hidden: true }] })).toThrow(/no step zzz/)
    expect(() => applyEdits(base, { steps: [{ id: 'a', hidden: true }, { id: 'b', hidden: true }] })).toThrow(/at least one step/)
  })

  it('reads edits strictly', () => {
    expect(EditsSchema.safeParse({ steps: [{ id: 'a', evil: 1 }] }).success).toBe(false)
    expect(EditsSchema.safeParse({ steps: [{ id: 'a', hotspot: { x: 1, y: 1, width: 0, height: 5 } }] }).success).toBe(false)
    expect(DemoSchema.safeParse({ ...base, steps: [] }).success).toBe(false)
  })
})

describe('the end card', () => {
  it('carries the recording\'s call to action, and exists only when it has one', () => {
    const rec = { title: 'T', summary: 'What it shows' }
    const end = endCardFor(rec, { ctas: [{ label: 'Book a call', url: 'https://example.com/book', show: 'end', enabled: true }, { label: 'Hidden', url: 'javascript:alert(1)' }] })
    expect(end).toMatchObject({ text: 'What it shows', cta: { label: 'Book a call', url: 'https://example.com/book' }, edited: false })
    expect(endCardFor(rec, { ctas: [{ label: 'Suggested', url: 'https://example.com/', source: 'suggested' }] })).toBeUndefined()
    expect(endCardFor(rec, undefined)).toBeUndefined()
  })
})

describe('what a viewer gets', () => {
  const d = demo([step('a', 1), step('b', 2, { hidden: true, title: 'SECRET TITLE', text: 'SECRET WORDS' }), step('c', 3)], { end: { title: 'End', text: 'Bye', edited: false } })

  it('leaves a hidden step\'s words, picture and name out everywhere', () => {
    const view = viewDemo(d)
    expect(view.steps.map((s) => s.id)).toEqual(['a', 'c'])
    expect(view.steps.map((s) => s.image)).toEqual(['1.webp', '3.webp'])
    expect(pictureFor(d, '2.webp')).toBeUndefined()
    expect(pictureFor(d, '3.webp')).toEqual({ file: 'interactive-3.webp', mime: 'image/webp' })
    for (const bad of ['3.gif', '03.webp', '../recording.json', '3.webp/x', 'interactive-3.webp', '100.webp']) expect(pictureFor(d, bad), bad).toBeUndefined()
    const html = renderPage(d, { images: '/s-api/x/interactive/' })
    expect(html).not.toContain('SECRET')
    expect(html).toContain('viewBox="0 0 800 450"')
    expect(html).toContain('<script type="module" src="/s/interactive-view.js">')
  })

  it('escapes the title and the data, and refuses inline text that could close its element', () => {
    const hostile = demo([step('a', 1, { title: '</script><script>alert(1)</script>', text: '<img src=x onerror=alert(1)>' })], { title: '<b>"x"</b>' })
    const html = renderPage(hostile, { images: 'img/' })
    expect(html).not.toContain('<script>alert')
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&lt;b&gt;&quot;x&quot;&lt;/b&gt;')
    expect(() => renderPage(d, { images: 'img/', inline: { css: 'a{}', js: 'var s = "</script>"' } })).toThrow(/closing tag/)
    expect(renderPage(d, { images: 'img/', inline: { css: 'a{}', js: 'export const x = 1' } })).toContain('<style>')
  })

  it('names pictures the way the routes and the allowlist expect', () => {
    expect(publicName('interactive-12.png')).toBe('12.png')
    expect(IMAGE_NAME.test('interactive-99.webp')).toBe(true)
    expect(IMAGE_NAME.test('interactive-100.webp')).toBe(false)
    expect(allowed('interactive.json')).toMatchObject({ main: false })
    expect(allowed('interactive-7.webp')).toMatchObject({ main: false })
    expect(allowed('interactive-100.webp')).toBeUndefined()
    expect(allowed('interactive-tmp-1.webp')).toBeUndefined()
  })
})
