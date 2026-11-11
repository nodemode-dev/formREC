/**
 * The effects feature in Chromium with a fake camera and microphone: the camera pipeline's output and its frame time
 * at 720p, the panel and the #/effects check view, and the player applying a stored bubble layout, each with the
 * layout shift measured at 4x CPU throttling. Needs `npm run build` (the test serves dist/web).
 * Set FX_SHOTS=<folder> to also write screenshots there.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { bubbleRect } from '../src/features/effects/schema.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const DEMO = path.join(ROOT, 'demos', 'studio-guest')
const TOKEN = 'c'.repeat(40)
const SHOTS = process.env['FX_SHOTS']
let app: App
let browser: Browser
let base: string

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'effects-pipeline.js'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir(), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--enable-unsafe-swiftshader'] })
  if (SHOTS) await mkdir(SHOTS, { recursive: true })
})
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

/** A page that sums layout shifts from its first frame, with the CPU slowed four times. */
async function measuredPage(throttle = 4): Promise<Page> {
  const context = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  await context.addInitScript(() => {
    const w = window as unknown as { __cls: number; __clsInput: number }
    w.__cls = 0
    w.__clsInput = 0
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as { value: number; hadRecentInput: boolean }[]) {
        if (e.hadRecentInput) w.__clsInput += e.value
        else w.__cls += e.value
      }
    }).observe({ type: 'layout-shift', buffered: true })
  })
  const page = await context.newPage()
  const errors: Error[] = []
  page.on('pageerror', (e) => errors.push(e))
  ;(page as unknown as { errors: Error[] }).errors = errors
  const cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle })
  return page
}

const cls = (page: Page) => page.evaluate(() => {
  const w = window as unknown as { __cls: number; __clsInput: number }
  return { shift: w.__cls, afterInput: w.__clsInput }
})

describe('the camera pipeline in a browser', () => {
  // Frame time is measured without throttling: it is the work per frame on this machine's (software or real) GPU.
  it('processes a 720p camera with every effect, and reports its frame time', async () => {
    const page = await measuredPage(1)
    await page.goto(`${base}/?token=${TOKEN}#/effects`)
    await page.locator('[data-view="effects"]').waitFor()
    // A string, so the test runner leaves this import alone; it loads the same module the app uses.
    await page.evaluate("Promise.all([import('/effects-pipeline.js'), import('/effects-audio.js')]).then(([m, a]) => { window.__fx = m; window.__fxa = a })")
    const all = await page.evaluate(async () => {
      const mod = (window as unknown as { __fx: any }).__fx
      const base = { mirror: false, filter: 'none', touchUp: 0, autoLight: false, background: 'none', backgroundColor: '#1f2937', preset: 0 }
      const runs: Record<string, unknown> = {}
      const all = { background: 'preset', touchUp: 0.6, autoLight: true, filter: 'warm', mirror: true }
      const configs: [string, Record<string, unknown>, string][] = [
        ['plain', {}, 'auto'],
        ['mono-mirror', { filter: 'mono', mirror: true }, 'auto'],
        ['touchup-autolight-vivid', { touchUp: 0.6, autoLight: true, filter: 'vivid' }, 'auto'],
        ['blur', { background: 'blur' }, 'auto'],
        ['everything-preset', all, 'auto'],
        ['everything-preset-on-page', all, 'insertable'],
        ['everything-preset-element-path', all, 'element'],
      ]
      for (const [name, change, path] of configs) {
        const cam = await navigator.mediaDevices.getUserMedia({ video: { width: { exact: 1280 }, height: { exact: 720 }, frameRate: 30 } })
        const pipe = new mod.Pipeline(cam, { ...base, ...change }, { path })
        const video = document.createElement('video')
        video.muted = true
        video.srcObject = pipe.stream
        await video.play()
        await new Promise((r) => setTimeout(r, 2500))
        const c = document.createElement('canvas')
        c.width = video.videoWidth
        c.height = video.videoHeight
        const g = c.getContext('2d')!
        g.drawImage(video, 0, 0)
        const px = (x: number, y: number) => Array.from(g.getImageData(Math.floor(x * c.width), Math.floor(y * c.height), 1, 1).data.slice(0, 3))
        runs[name] = {
          path: pipe.path, segmentation: pipe.segmentation, width: video.videoWidth, height: video.videoHeight,
          timer: pipe.stats(), samples: [px(0.1, 0.1), px(0.5, 0.5), px(0.9, 0.8)],
        }
        pipe.stop()
        video.srcObject = null
      }
      // The avatar in place of the camera: a still picture stream of the chosen colour.
      const avatar = mod.avatarStream({ name: 'Ada Lovelace', color: '#ff0000' }, 'AL', 64)
      const av = document.createElement('video')
      av.muted = true
      av.srcObject = avatar.stream
      await av.play()
      await new Promise((r) => setTimeout(r, 600))
      const ac = document.createElement('canvas')
      ac.width = 64
      ac.height = 64
      ac.getContext('2d')!.drawImage(av, 0, 0, 64, 64)
      runs['avatar'] = Array.from(ac.getContext('2d')!.getImageData(2, 2, 1, 1).data.slice(0, 3))
      avatar.stop()
      // The microphone: the browser's own processing asked for, and the stronger filter's worklet loaded under the CSP.
      const audio = (window as unknown as { __fxa: any }).__fxa
      const mic = await navigator.mediaDevices.getUserMedia({ audio: true })
      const processed = await audio.processMic(mic, { noiseSuppression: true, echoCancellation: true, autoGainControl: false, strongNoiseFilter: true })
      runs['mic'] = { applied: processed.applied, tracks: processed.stream.getAudioTracks().length, live: processed.stream.getAudioTracks()[0]?.readyState }
      processed.stop()
      return runs
    }) as Record<string, any>
    const { avatar, mic, ...results } = all as Record<string, { path: string; segmentation: string; width: number; height: number; timer: { frames: number; meanMs: number; p95Ms: number }; samples: number[][] }>
    console.log(`effects frame time at 1280x720, no throttling:\n${Object.entries(results).map(([k, v]) => `  ${k}: ${v.path}, ${v.segmentation}, ${v.timer.frames} frames, mean ${v.timer.meanMs} ms, p95 ${v.timer.p95Ms} ms`).join('\n')}`)
    expect(avatar).toEqual([255, 0, 0].map((v) => expect.closeTo(v, -1.5)))
    expect(mic).toEqual({ applied: expect.objectContaining({ strongNoiseFilter: true, noiseSuppression: true }), tracks: 1, live: 'live' })
    for (const v of Object.values(results)) {
      expect(v.width).toBe(1280)
      expect(v.height).toBe(720)
      expect(v.timer.frames).toBeGreaterThan(0)
    }
    expect(results['plain']!.path).toBe('worker')
    expect(results['everything-preset-on-page']!.path).toBe('insertable')
    expect(results['everything-preset-element-path']!.path).toBe('element')
    expect(results['blur']!.segmentation).toBe('builtin')
    expect(results['everything-preset-on-page']!.segmentation).toBe('builtin')
    expect(results['everything-preset-element-path']!.segmentation).toBe('builtin')
    // Mono: every sampled pixel is grey.
    for (const [r, g, b] of results['mono-mirror']!.samples) {
      expect(Math.abs(r! - g!)).toBeLessThan(6)
      expect(Math.abs(g! - b!)).toBeLessThan(6)
    }
    expect((page as unknown as { errors: Error[] }).errors).toEqual([])
    await page.context().close()
  }, 240_000)

  it('draws the panel and the check view in their first frame, previews the camera, and remembers choices', async () => {
    const page = await measuredPage()
    await page.goto(`${base}/?token=${TOKEN}#/effects`)
    await page.locator('[data-effects-panel]').waitFor()
    await page.locator('[data-effects-shape] [data-value="rounded"]').click()
    await page.locator('[data-effects-background]').selectOption('blur')
    await page.locator('[data-effects-filter]').selectOption('vivid')
    await page.locator('[data-effects-corner] [data-value="top-left"]').click()
    await page.locator('[data-effects-size]').fill('4')
    await page.locator('[data-effects-try]').click()
    await expect.poll(() => page.locator('[data-effects-preview-video]').evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 60_000 }).toBeGreaterThan(0)
    await expect.poll(() => page.locator('[data-effects-status]').textContent(), { timeout: 60_000 }).toMatch(/ms a frame/)
    // The fake microphone beeps: the meter leaves 'quiet' (its 'loud' state is the too-loud warning).
    await expect.poll(() => page.locator('[data-effects-meter]').getAttribute('data-level'), { timeout: 60_000 }).not.toBe('quiet')
    // A software GPU on a busy machine keeps the page's frames slow; act through the mouse rather than waiting for stability.
    await page.locator('[data-effects-check-stage]').evaluate((el) => el.scrollIntoView({ block: 'start' }))
    const stage = page.locator('[data-effects-check-stage]')
    expect(await stage.getAttribute('data-effects-bubble')).toBe('rounded')
    // The bubble in the check view sits where the geometry says.
    const geo = await page.evaluate(() => {
      const box = document.querySelector('[data-effects-check-stage] .rv-stage-screen')!.getBoundingClientRect()
      const b = document.querySelector('[data-effects-check-bubble]')!.getBoundingClientRect()
      return { box: { x: box.x, y: box.y, w: box.width, h: box.height }, b: { x: b.x - box.x, y: b.y - box.y, w: b.width, h: b.height } }
    })
    const want = bubbleRect({ shape: 'rounded', size: 4, position: { corner: 'top-left' }, frame: { style: 'ring', color: '#ffffff' } }, geo.box.w, geo.box.h)
    expect(Math.abs(geo.b.x - want.x)).toBeLessThan(2)
    expect(Math.abs(geo.b.y - want.y)).toBeLessThan(2)
    expect(Math.abs(geo.b.w - want.width)).toBeLessThan(2)
    // Dragging the bubble to the middle keeps a spot; double-click fills.
    const handle = page.locator('[data-effects-handle]')
    const hb = (await handle.boundingBox())!
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2)
    await page.mouse.down()
    await page.mouse.move(geo.box.x + geo.box.w / 2, geo.box.y + geo.box.h / 2, { steps: 5 })
    await page.mouse.up()
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('formrec.effects') ?? '{}'))
    expect(stored.bubble.position.x).toBeCloseTo(0.5, 1)
    expect(stored.filter).toBe('vivid')
    expect(stored.background).toBe('blur')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'effects-check.png') })
    const moved = (await handle.boundingBox())!
    await page.mouse.dblclick(moved.x + moved.width / 2, moved.y + moved.height / 2)
    expect(await stage.getAttribute('data-effects-span')).toBe('fill')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'effects-check-fill.png') })
    const shift = await cls(page)
    console.log(`effects check view layout shift at 4x CPU throttling: ${shift.shift.toFixed(4)} (after input: ${shift.afterInput.toFixed(4)})`)
    expect(shift.shift).toBe(0)
    // Remembered: a new view starts from the stored choices.
    await page.reload()
    await page.locator('[data-effects-panel]').waitFor()
    expect(await page.locator('[data-effects-filter]').inputValue()).toBe('vivid')
    expect(await page.locator('[data-effects-shape] [data-value="rounded"]').getAttribute('aria-pressed')).toBe('true')
    expect((page as unknown as { errors: Error[] }).errors).toEqual([])
    await page.context().close()
  }, 240_000)
})

describe('the player applies a stored bubble layout', () => {
  it('shapes, sizes and places the camera bubble, fills the picture in a fill span, without layout shift', async () => {
    const library = app.features.library
    const id = 'bubble-take'
    const folder = await library.prepare(id)
    // The demo's own track files, read from its recording.json (the demo is remade by scripts/make-demos.mjs, so file
    // names change): its host camera stands in for the screen, the guest's camera for the bubble.
    const demo = JSON.parse(await readFile(path.join(DEMO, 'recording.json'), 'utf8')) as { tracks: { kind: string; host: boolean; file: string }[] }
    const hostCamera = demo.tracks.find((t) => t.kind === 'camera' && t.host)!.file
    const guestCamera = demo.tracks.find((t) => t.kind === 'camera' && !t.host)!.file
    await copyFile(path.join(DEMO, hostCamera), path.join(folder, 'track-host-screen.webm'))
    await copyFile(path.join(DEMO, guestCamera), path.join(folder, 'track-host-camera.webm'))
    await library.save({
      formrec: 1, id, title: 'Bubble take', summary: '', source: 'person', createdAt: new Date().toISOString(), mode: 'screen',
      video: 'track-host-screen.webm', durationMs: 20000, chapters: [],
      tracks: [
        { id: 'host-screen', kind: 'screen', person: 'Host', host: true, file: 'track-host-screen.webm', offsetMs: 0, durationMs: 20000, bytes: 50507, complete: true },
        { id: 'host-camera', kind: 'camera', person: 'Host', host: true, file: 'track-host-camera.webm', offsetMs: 0, durationMs: 20000, bytes: 58136, complete: true },
      ],
    })
    const put = await fetch(`${base}/api/effects/${id}`, {
      method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bubble: { shape: 'portrait', size: 4, position: { corner: 'top-left' }, frame: { style: 'thick', color: '#22c55e' } }, spans: [{ startMs: 4000, endMs: 9000, mode: 'fill' }, { startMs: 12000, endMs: 15000, mode: 'hidden' }] }),
    })
    expect(put.status).toBe(200)
    const page = await measuredPage()
    await page.goto(`${base}/?token=${TOKEN}#/f/${id}`)
    await page.locator('[data-effects-bubble="portrait"]').waitFor({ timeout: 15_000 })
    const geo = () => page.evaluate(() => {
      const box = document.querySelector('[data-player-stage] .rv-stage-screen')!.getBoundingClientRect()
      const b = document.querySelector('[data-player-stage] video.bubble')!
      const r = b.getBoundingClientRect()
      const style = getComputedStyle(b)
      return { box: { w: box.width, h: box.height }, b: { x: r.x - box.x, y: r.y - box.y, w: r.width, h: r.height }, opacity: style.opacity, shadow: style.boxShadow, radius: style.borderTopLeftRadius }
    })
    const g = await geo()
    const want = bubbleRect({ shape: 'portrait', size: 4, position: { corner: 'top-left' }, frame: { style: 'thick', color: '#22c55e' } }, g.box.w, g.box.h)
    expect(Math.abs(g.b.x - want.x)).toBeLessThan(2)
    expect(Math.abs(g.b.y - want.y)).toBeLessThan(2)
    expect(Math.abs(g.b.w - want.width)).toBeLessThan(2)
    expect(Math.abs(g.b.h - want.height)).toBeLessThan(2)
    expect(g.shadow).toContain('rgb(34, 197, 94)')
    expect(g.opacity).toBe('1')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'effects-player.png') })
    const seekTo = async (s: number) => {
      await page.locator('[data-player-stage] video.main').evaluate((v: HTMLVideoElement, t) => { v.currentTime = t }, s)
    }
    await seekTo(6)
    await expect.poll(() => page.locator('[data-player-stage] .rv-stage-screen').getAttribute('data-effects-span'), { timeout: 10_000 }).toBe('fill')
    const filled = await geo()
    expect(Math.abs(filled.b.w - filled.box.w)).toBeLessThan(2)
    expect(Math.abs(filled.b.h - filled.box.h)).toBeLessThan(2)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'effects-player-fill.png') })
    await seekTo(13)
    await expect.poll(() => page.locator('[data-player-stage] .rv-stage-screen').getAttribute('data-effects-span'), { timeout: 10_000 }).toBe('hidden')
    expect((await geo()).opacity).toBe('0')
    const shift = await cls(page)
    console.log(`player with a stored bubble layout, layout shift at 4x CPU throttling: ${shift.shift.toFixed(4)} (after input: ${shift.afterInput.toFixed(4)})`)
    expect(shift.shift).toBe(0)
    expect((page as unknown as { errors: Error[] }).errors).toEqual([])
    await page.context().close()
  }, 240_000)
})
