/**
 * The annotate feature in Chromium with fake screen, camera and microphone: draw while recording (pen, box, blur,
 * text, confetti), save, see the drawings in the player in step with the picture, edit them afterwards in
 * #/annotate/<id>, and measure layout shift on each view at 4x CPU throttling. Needs `npm run build`.
 * Screenshots go to FORMREC_SHOTS when it is set.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'n'.repeat(40)
const SHOTS = process.env['FORMREC_SHOTS']
let app: App
let browser: Browser
let base: string

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'annotate-studio.js'))) throw new Error('run npm run build first')
  if (SHOTS) mkdirSync(SHOTS, { recursive: true })
  app = createApp({ dataDir: await tempDir(), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--auto-select-desktop-capture-source=Entire screen', '--autoplay-policy=no-user-gesture-required'],
  })
})
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

async function newPage(): Promise<Page> {
  const context = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  page.on('pageerror', (e) => { throw e })
  return page
}

/** Open a route at 4x CPU throttling and add up the layout shifts until the view has settled. */
async function shiftOf(page: Page, hash: string, settle: (p: Page) => Promise<void>): Promise<number> {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  await page.addInitScript(() => {
    const w = window as unknown as { __shift: number; __moved: string[] }
    w.__shift = 0
    w.__moved = []
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as { value: number; hadRecentInput: boolean; sources?: { node?: Node; previousRect: DOMRectReadOnly; currentRect: DOMRectReadOnly }[] }[]) {
        if (e.hadRecentInput) continue
        w.__shift += e.value
        for (const s of e.sources ?? []) {
          const el = s.node instanceof Element ? s.node : s.node?.parentElement
          w.__moved.push(`${el?.tagName ?? '?'}.${el?.className ?? ''} ${JSON.stringify(s.previousRect)} -> ${JSON.stringify(s.currentRect)}`)
        }
      }
    }).observe({ type: 'layout-shift', buffered: true })
  })
  await page.goto(`${base}/?token=${TOKEN}#${hash}`)
  await settle(page)
  await page.waitForTimeout(1500)
  const { shift, moved } = await page.evaluate(() => {
    const w = window as unknown as { __shift: number; __moved: string[] }
    return { shift: w.__shift, moved: w.__moved }
  })
  if (moved.length > 0) process.stdout.write(`layout shift on ${hash}: ${moved.join('\n')}\n`)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })
  return shift
}

async function api(p: string): Promise<any> {
  return (await fetch(`${base}${p}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()
}

/**
 * Drag on an element, in fractions of its box, as pointer events in the page. (The shared test machine is loaded; real
 * mouse input waits for the compositor and times out, while the handlers under test are the same.)
 */
async function drag(page: Page, selector: string, from: [number, number], to: [number, number], steps = 8): Promise<void> {
  await page.evaluate(async ({ selector, from, to, steps }) => {
    const el = document.querySelector<HTMLElement>(selector)!
    const box = el.getBoundingClientRect()
    const at = (k: number): PointerEventInit => ({
      bubbles: true, cancelable: true, pointerId: 7, isPrimary: true, button: 0, buttons: k < steps ? 1 : 0,
      clientX: box.left + box.width * (from[0] + ((to[0] - from[0]) * k) / steps),
      clientY: box.top + box.height * (from[1] + ((to[1] - from[1]) * k) / steps + (k > 0 && k < steps ? Math.sin(k) * 0.02 : 0)),
    })
    el.dispatchEvent(new PointerEvent('pointerdown', at(0)))
    for (let k = 1; k <= steps; k++) {
      await new Promise((r) => setTimeout(r, 25))
      el.dispatchEvent(new PointerEvent('pointermove', at(k)))
    }
    el.dispatchEvent(new PointerEvent('pointerup', at(steps)))
  }, { selector, from, to, steps })
}

/** Press a control without waiting on the compositor (see drag). */
const press = (page: Page, selector: string): Promise<void> => page.locator(selector).dispatchEvent('click')

let savedId = ''
const shifts: Record<string, number> = {}

describe('annotate in a browser', () => {
  it('draws over the studio stage while recording and saves the drawings with the recording', async () => {
    const page = await newPage()
    // Camera mode: the overlay is the same for every picture, and a fake "Entire screen" capture of the page itself
    // (a picture of a picture) ran the shared test machine's renderer out of memory.
    shifts['studio'] = await shiftOf(page, '/record?mode=camera', async (p) => { await p.locator('[data-annotate-bar]').waitFor({ timeout: 60_000 }) })
    // The toolbar is there in the studio's first frame, idle until a take records.
    await expect.poll(() => page.locator('[data-annotate-studio]').getAttribute('data-take')).toBe('idle')
    await page.locator('[data-studio-title]').fill('Annotated take')
    await press(page, '[data-studio-action="ready"]')
    await page.locator('[data-studio-action="record"]:not([disabled])').waitFor({ timeout: 60_000 })
    await press(page, '[data-studio-action="record"]')
    await expect.poll(() => page.locator('[data-annotate-studio]').getAttribute('data-take'), { timeout: 60_000 }).toBe('recording')
    await press(page, '[data-annotate-fade]') // keep drawings until the take ends
    await press(page, '[data-annotate-tool="pen"]')
    await drag(page, '[data-annotate-canvas="studio"]', [0.15, 0.3], [0.45, 0.35])
    await press(page, '[data-annotate-color="#4aa8ff"]')
    await press(page, '[data-annotate-tool="box"]')
    await drag(page, '[data-annotate-canvas="studio"]', [0.55, 0.2], [0.85, 0.45])
    await press(page, '[data-annotate-tool="blur"]')
    await drag(page, '[data-annotate-canvas="studio"]', [0.1, 0.6], [0.4, 0.8])
    await press(page, '[data-annotate-tool="arrow"]')
    await drag(page, '[data-annotate-canvas="studio"]', [0.75, 0.75], [0.62, 0.5])
    await page.locator('[data-annotate-text]').fill('Look here')
    await press(page, '[data-annotate-tool="text"]')
    await drag(page, '[data-annotate-canvas="studio"]', [0.55, 0.52], [0.55, 0.52], 1)
    // Confetti by its command, the way the desktop app's menu runs it (mod+shift+E is the same command's shortcut).
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('formrec:command', { detail: 'annotate.confetti' })))
    await expect.poll(() => page.locator('[data-annotate-count]').textContent(), { timeout: 30_000 }).toBe('6')
    expect(await page.locator('[data-annotate-blur]:not([hidden])').count()).toBe(1)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'annotate-studio-drawing.png'), timeout: 60_000 })
    await page.keyboard.press('Escape')
    expect(await page.locator('[data-annotate-studio]').getAttribute('data-tool')).toBe('none')
    await page.waitForTimeout(800)
    await press(page, '[data-studio-action="stop"]')
    const save = page.locator('[data-studio-action="save"]')
    await expect.poll(async () => (await save.isDisabled()) ? 'off' : 'on', { timeout: 90_000 }).toBe('on')
    await press(page, '[data-studio-action="save"]')
    await page.waitForURL(/#\/f\//, { timeout: 90_000 })
    savedId = decodeURIComponent(page.url().split('#/f/')[1]!)
    await expect.poll(async () => (await api(`/api/annotate/${savedId}`)).items?.length ?? 0, { timeout: 10_000 }).toBe(6)
    const track = await api(`/api/annotate/${savedId}`)
    const rec = await api(`/api/recordings/${savedId}`)
    const kinds = track.items.map((i: { kind: string }) => i.kind).sort()
    expect(kinds).toEqual(['arrow', 'blur', 'box', 'confetti', 'stroke', 'text'])
    for (const i of track.items) {
      expect(i.startMs).toBeGreaterThanOrEqual(0)
      expect(i.endMs).toBeLessThanOrEqual(rec.durationMs + 50)
    }
    const stroke = track.items.find((i: { kind: string }) => i.kind === 'stroke')
    expect(stroke.points.length).toBeGreaterThan(4)
    expect(stroke.points[stroke.points.length - 1][2]).toBeGreaterThan(0) // each point keeps when it was drawn
    await page.context().close()
  }, 300_000)

  it('draws the track over the player\'s picture in step, with the blur and a zoom', async () => {
    expect(savedId).not.toBe('')
    const track = await api(`/api/annotate/${savedId}`)
    // Add a zoom on the box and a click ripple, as an agent or the editor would.
    const box = track.items.find((i: { kind: string }) => i.kind === 'box')
    // The picture's ms 0 is its track's offset on the recording's timeline. On a loaded machine the camera starts
    // seconds into the take, after the box was drawn: the zoom then goes where the picture is, not where the box began.
    const rec = await api(`/api/recordings/${savedId}`)
    const offset = rec.tracks.find((t: { file: string; offsetMs: number }) => t.file === rec.video)?.offsetMs ?? 0
    const zoomAt = Math.max(box.startMs, offset + 300)
    await fetch(`${base}/api/annotate/${savedId}/items`, {
      method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ id: 'zoom-box', kind: 'zoom', x: box.x + box.w / 2, y: box.y + box.h / 2, scale: 1.6, startMs: zoomAt, endMs: zoomAt + 600, easeMs: 200 }] }),
    })
    const page = await newPage()
    shifts['player'] = await shiftOf(page, `/f/${savedId}`, async (p) => {
      await expect.poll(() => p.locator('[data-annotate-layer]').getAttribute('data-items'), { timeout: 60_000 }).toBe('7')
    })
    // Seek the video to timeline ms minus the track's offset, and wait until the browser has finished that seek: until
    // then the layer still shows the frame for the old time (the first picture, at the track's start), which paints
    // pixels but not the blur, and a loaded machine takes seconds over a seek.
    const seekTo = async (ms: number): Promise<void> => {
      await page.evaluate((to) => new Promise<void>((resolve) => {
        const v = document.querySelector<HTMLVideoElement>('[data-player-stage] video.main, [data-player-stage] video')!
        v.pause()
        const done = (): void => { if (!v.seeking && Math.abs(v.currentTime - Math.min(to / 1000, v.duration)) < 0.05) resolve(); else v.addEventListener('seeked', done, { once: true }) }
        v.currentTime = to / 1000
        done()
      }), ms)
    }
    const at = Math.max(...track.items.filter((i: { kind: string }) => i.kind !== 'confetti').map((i: { startMs: number }) => i.startMs)) + 50 - offset
    await seekTo(Math.max(0, at))
    const paintedPixels = () => page.evaluate(() => {
      const c = document.querySelector<HTMLCanvasElement>('[data-annotate-canvas="player"]')!
      const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data
      let n = 0
      for (let i = 3; i < d.length; i += 4) if (d[i]! > 0) n++
      return n
    })
    await expect.poll(paintedPixels, { timeout: 30_000, interval: 100 }).toBeGreaterThan(500)
    await expect.poll(() => page.locator('[data-annotate-blur]:not([hidden])').count(), { timeout: 30_000, interval: 100 }).toBe(1)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'annotate-player-layer.png') })
    // During the zoom the picture is shown through the zoomed view.
    await seekTo(zoomAt + 300 - offset)
    await expect.poll(() => page.evaluate(() => {
      const v = document.querySelector<HTMLVideoElement>('[data-player-stage] video.main, [data-player-stage] video')!
      return v.style.getPropertyValue('object-view-box') || v.style.transform
    }), { timeout: 30_000, interval: 100 }).toMatch(/inset|scale/)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'annotate-player-zoom.png') })
    // The Annotate action opens the editor.
    expect(await page.locator('[data-player-annotate]').getAttribute('href')).toBe(`#/annotate/${savedId}`)
    await page.context().close()
  }, 300_000)

  it('edits afterwards: adds a text overlay and a blur box, moves and deletes, and saves', async () => {
    const page = await newPage()
    shifts['editor'] = await shiftOf(page, `/annotate/${savedId}`, async (p) => { await p.locator('[data-annotate-span]').first().waitFor({ timeout: 60_000 }) })
    const before = (await api(`/api/annotate/${savedId}`)).items.length
    await page.evaluate(() => { document.querySelector<HTMLVideoElement>('[data-annotate-video]')!.currentTime = 0.5 })
    await page.waitForTimeout(500)
    await page.locator('[data-annotate-textval]').fill('Step one: open Settings')
    await press(page, '[data-annotate-tool="text"]')
    await drag(page, '[data-annotate-canvas="editor"]', [0.08, 0.08], [0.08, 0.08], 1)
    await press(page, '[data-annotate-tool="blur"]')
    await drag(page, '[data-annotate-canvas="editor"]', [0.6, 0.7], [0.9, 0.9])
    await press(page, '[data-annotate-tool="box"]')
    await drag(page, '[data-annotate-canvas="editor"]', [0.3, 0.3], [0.5, 0.5])
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await page.keyboard.press('Delete') // the box just drawn is selected
    expect(await page.locator('[data-annotate-span]').count()).toBe(before + 2)
    // Move the text in time on the timeline: drag its bar by a tenth of the timeline.
    await page.evaluate(async () => {
      const bars = document.querySelectorAll<HTMLElement>('[data-annotate-span][data-kind="text"]')
      const bar = bars[bars.length - 1]!
      const lane = document.querySelector<HTMLElement>('[data-annotate-timeline]')!
      const b = bar.getBoundingClientRect()
      const init = (x: number): PointerEventInit => ({ bubbles: true, pointerId: 9, isPrimary: true, button: 0, clientX: x, clientY: b.top + b.height / 2 })
      const x0 = b.left + Math.min(b.width / 2, 20)
      bar.querySelector('.annotate-span-label')!.dispatchEvent(new PointerEvent('pointerdown', init(x0)))
      lane.dispatchEvent(new PointerEvent('pointermove', init(x0 + lane.clientWidth / 10)))
      lane.dispatchEvent(new PointerEvent('pointerup', init(x0 + lane.clientWidth / 10)))
    })
    expect(await page.locator('[data-annotate-status]').textContent()).toMatch(/^Not saved/)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'annotate-editor.png'), timeout: 60_000 })
    await press(page, '[data-annotate-save]')
    await expect.poll(() => page.locator('[data-annotate-status]').textContent(), { timeout: 30_000 }).toMatch(/^Saved/)
    const after = await api(`/api/annotate/${savedId}`)
    expect(after.items).toHaveLength(before + 2)
    const text = after.items.find((i: { kind: string; text?: string }) => i.text === 'Step one: open Settings')
    expect(text.startMs).toBeGreaterThan(500)
    expect(after.items.filter((i: { kind: string }) => i.kind === 'blur')).toHaveLength(2)
    await page.context().close()
  }, 300_000)

  it('shifts nothing on the views it draws on', () => {
    process.stdout.write(`annotate layout shift: ${JSON.stringify(shifts)}\n`)
    expect(shifts['studio']).toBe(0)
    expect(shifts['editor']).toBe(0)
    // The player's own figure is Chromium's video controls settling inside the fixed box (see web/HASHOUT_LOG.md #views).
    expect(shifts['player']).toBeLessThan(0.01)
  })
})
