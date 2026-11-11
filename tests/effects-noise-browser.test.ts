/**
 * The ML noise suppressor in Chromium: the vendored RNNoise WebAssembly module loads under the page's CSP, and the
 * worklet processes a buffer in an OfflineAudioContext at 48 kHz and at 44.1 kHz (the speech-to-noise ratio improves);
 * the capture chain on the fake microphone runs ML suppression and reports levels; and Settings, Effects (Off, Light
 * gate, ML suppression with a live before and after meter) moves nothing on the page (layout shift 0). Needs
 * `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { noisyVoice, speechToNoise } from './effects-noise-media.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const TOKEN = 'b'.repeat(40)
let app: App
let browser: Browser
let base: string

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'effects-noise.js'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir('formrec-noise-browser-'), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] })
}, 60_000)

afterAll(async () => {
  await browser?.close()
  await app?.close()
})

async function page(throttle = 1): Promise<Page> {
  const context = await browser.newContext({ permissions: ['microphone'], viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  await context.addInitScript(() => {
    const w = window as unknown as { __cls: number }
    w.__cls = 0
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as { value: number; hadRecentInput: boolean }[]) if (!e.hadRecentInput) w.__cls += e.value
    }).observe({ type: 'layout-shift', buffered: true })
  })
  const p = await context.newPage()
  const errors: Error[] = []
  p.on('pageerror', (e) => errors.push(e))
  ;(p as unknown as { errors: Error[] }).errors = errors
  const cdp = await context.newCDPSession(p)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle })
  return p
}

const shift = (p: Page): Promise<number> => p.evaluate(() => (window as unknown as { __cls: number }).__cls)

/** The app's own modules, loaded in the page by a string so the test runner leaves the imports alone. */
const load = (p: Page): Promise<unknown> => p.evaluate("Promise.all([import('/effects-noise-node.js'), import('/effects-audio.js')]).then(([n, a]) => { window.__n = n; window.__a = a })")

/** Render a signal through the worklet in an OfflineAudioContext of the given rate. */
async function render(p: Page, input: Float32Array, rate: number, settings: Record<string, unknown> = {}): Promise<number[]> {
  await load(p)
  return p.evaluate(async ({ samples, rate, settings }) => {
    const { createNoiseNode } = (window as unknown as { __n: { createNoiseNode: (ctx: BaseAudioContext, o: Record<string, unknown>) => Promise<{ node: AudioNode }> } }).__n
    const ctx = new OfflineAudioContext(1, samples.length, rate)
    const buffer = ctx.createBuffer(1, samples.length, rate)
    buffer.copyToChannel(Float32Array.from(samples), 0)
    const source = ctx.createBufferSource()
    source.buffer = buffer
    const handle = await createNoiseNode(ctx, { channels: 1, ...settings })
    source.connect(handle.node)
    handle.node.connect(ctx.destination)
    source.start()
    return Array.from((await ctx.startRendering()).getChannelData(0))
  }, { samples: Array.from(input), rate, settings })
}

describe('the RNNoise module and its worklet', () => {
  for (const rate of [48000, 44100]) {
    it(`loads in Chromium and cleans a buffer in an OfflineAudioContext at ${rate} Hz`, async () => {
      const p = await page()
      await p.goto(`${base}/?token=${TOKEN}#/effects`)
      await p.locator('[data-view="effects"]').waitFor()
      const input = noisyVoice(rate, 5, 0.085)
      const out = await render(p, input, rate)
      const before = speechToNoise(input, rate, 5)
      const after = speechToNoise(out, rate, 5)
      console.log(`${rate} Hz in Chromium: speech-to-noise ${before.snr.toFixed(1)} dB -> ${after.snr.toFixed(1)} dB, speech energy ${(after.speech - before.speech).toFixed(1)} dB`)
      expect(after.snr - before.snr).toBeGreaterThan(15)
      expect(after.speech - before.speech).toBeGreaterThan(-4)
      expect((p as unknown as { errors: Error[] }).errors).toEqual([])
      await p.context().close()
    }, 90_000)
  }

  it('answers the module over HTTP with the right type, and nothing else from the vendor folder', async () => {
    const wasm = await fetch(`${base}/rnnoise.wasm`)
    expect(wasm.status).toBe(200)
    expect(wasm.headers.get('content-type')).toBe('application/wasm')
    expect(new Uint8Array(await wasm.arrayBuffer()).slice(0, 4)).toEqual(new Uint8Array([0, 0x61, 0x73, 0x6d]))
    for (const p of ['/vendor/rnnoise/rnnoise.wasm', '/vendor/rnnoise/SOURCE.txt', '/rnnoise.wasm/x', '/rnnoise.wasm.map']) {
      expect((await fetch(`${base}${p}`)).status, p).toBe(404)
    }
    const page = await fetch(`${base}/`)
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self' 'wasm-unsafe-eval'")
  })

  it('switches to the gate when the CPU guard asks: no delay, the voice straight through', async () => {
    const p = await page()
    await p.goto(`${base}/?token=${TOKEN}#/effects`)
    await p.locator('[data-view="effects"]').waitFor()
    const steady = new Float32Array(9600).fill(0.5)
    const ml = await render(p, steady, 48000)
    const gate = await render(p, steady, 48000, { gate: true })
    // ML suppression delays the voice by about 20 ms (the first samples are silence); the gate does not.
    expect(Math.max(...ml.slice(0, 600).map(Math.abs))).toBeLessThan(0.01)
    expect(gate[300]!).toBeGreaterThan(0.4)
    await p.context().close()
  }, 60_000)

  it('runs ML suppression on the capture chain with the fake microphone, and reports levels', async () => {
    const p = await page()
    await p.goto(`${base}/?token=${TOKEN}#/effects`)
    await p.locator('[data-view="effects"]').waitFor()
    await load(p)
    const result = await p.evaluate(async () => {
      const audio = (window as unknown as { __a: { processMic(s: MediaStream, fx: Record<string, unknown>): Promise<any> } }).__a
      const mic = await navigator.mediaDevices.getUserMedia({ audio: true })
      const processed = await audio.processMic(mic, { noiseSuppression: false, echoCancellation: true, autoGainControl: false, strongNoiseFilter: true, noiseMode: 'ml', noiseStrength: 0.8 })
      let levels = 0
      processed.onLevels(() => { levels += 1 })
      processed.setStrength(0.5)
      await new Promise((r) => setTimeout(r, 1500))
      const out = { applied: processed.applied, tracks: processed.stream.getAudioTracks().length, live: processed.stream.getAudioTracks()[0]?.readyState, levels }
      processed.stop()
      const gateOnly = await audio.processMic(await navigator.mediaDevices.getUserMedia({ audio: true }), { noiseSuppression: false, echoCancellation: true, autoGainControl: false, strongNoiseFilter: true })
      const old = gateOnly.applied
      gateOnly.stop()
      return { ...out, old }
    })
    expect(result.applied).toEqual(expect.objectContaining({ strongNoiseFilter: true, noiseMode: 'ml' }))
    expect(result.tracks).toBe(1)
    expect(result.live).toBe('live')
    expect(result.levels).toBeGreaterThan(5)
    // The 0.4 switch alone still means the light gate.
    expect(result.old).toEqual(expect.objectContaining({ strongNoiseFilter: true, noiseMode: 'gate' }))
    expect((p as unknown as { errors: Error[] }).errors).toEqual([])
    await p.context().close()
  }, 60_000)
})

describe('Settings, Effects', () => {
  it('chooses Off, Light gate or ML suppression, previews the microphone before and after, and moves nothing', async () => {
    const p = await page(4)
    await p.goto(`${base}/?token=${TOKEN}#/`)
    await p.locator('[data-settings-open="appearance"][data-tool="settings"]').click()
    await p.locator('[data-settings-tab="effects"]').click()
    const section = p.locator('[data-effects-settings]')
    await section.waitFor()
    const seg = section.locator('[data-effects-noise-mode]')
    const strength = section.locator('[data-effects-noise-strength]')
    const box = async (): Promise<unknown> => section.evaluate((el) => [...el.querySelectorAll('[data-effects-noise-mode], [data-effects-noise-strength], [data-effects-noise-note], [data-effects-noise-preview], [data-effects-noise-test]')].map((e) => { const r = e.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] }))
    const before = await box()
    expect(await seg.locator('[aria-pressed="true"]').getAttribute('data-value')).toBe('off')
    expect(await strength.isDisabled()).toBe(true)
    for (const mode of ['gate', 'ml', 'off', 'ml']) {
      await seg.locator(`[data-value="${mode}"]`).click()
      expect(await seg.locator('[aria-pressed="true"]').getAttribute('data-value')).toBe(mode)
      expect(await strength.isDisabled()).toBe(mode !== 'ml')
      // Nothing changes size or place when the mode changes.
      expect(await box()).toEqual(before)
    }
    const stored = await p.evaluate(() => JSON.parse(localStorage.getItem('formrec.effects') ?? '{}') as { noiseMode: string; strongNoiseFilter: boolean })
    expect(stored).toEqual(expect.objectContaining({ noiseMode: 'ml', strongNoiseFilter: true }))
    await strength.fill('60')
    expect(await p.evaluate(() => JSON.parse(localStorage.getItem('formrec.effects') ?? '{}').noiseStrength)).toBe(0.6)

    // The live preview: the fake microphone beeps; both bars move and the status says what runs.
    await section.locator('[data-effects-noise-test]').click()
    await expect.poll(() => section.locator('[data-effects-noise-status]').textContent(), { timeout: 15_000 }).toMatch(/ML suppression is running|light gate/)
    await expect.poll(() => section.locator('[data-effects-level-in] .fx-meter-fill').evaluate((el) => (el as HTMLElement).style.transform), { timeout: 15_000 }).not.toMatch(/scaleX\(0(\.0+)?\)/)
    await section.locator('[data-effects-noise-test]').click()
    expect(await box()).toEqual(before)

    // The playback default is stored in the effects feature's own settings.
    await section.locator('[data-effects-noise-default]').evaluate((el) => (el as HTMLInputElement).click())
    await expect.poll(async () => (await (await fetch(`${base}/api/effects/-/noise`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()).settings.playerNoiseFilterDefault).toBe(true)
    expect(await shift(p)).toBe(0)
    expect((p as unknown as { errors: Error[] }).errors).toEqual([])
    await p.context().close()
  }, 120_000)

  it('shows the same choice in the studio panel, which also moves nothing', async () => {
    const p = await page(4)
    await p.goto(`${base}/?token=${TOKEN}#/effects`)
    const panel = p.locator('[data-effects-panel]')
    await panel.waitFor()
    const seg = panel.locator('[data-effects-noise-mode]')
    const sizes = (): Promise<unknown> => panel.evaluate((el) => el.getBoundingClientRect().height)
    const h0 = await sizes()
    await seg.locator('[data-value="ml"]').click()
    expect(await seg.locator('[aria-pressed="true"]').getAttribute('data-value')).toBe('ml')
    await seg.locator('[data-value="gate"]').click()
    expect(await sizes()).toBe(h0)
    expect(await shift(p)).toBe(0)
    await p.context().close()
  }, 60_000)
})
