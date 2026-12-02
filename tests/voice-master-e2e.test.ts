/**
 * The Voice master preset in a real browser. Chromium's fake microphone plays a WAV made here: quiet speech-like tone
 * at about -30 dBFS with one full-scale burst every four seconds. The take runs with every browser DSP off and
 * leaves a 48 kHz 24-bit mono WAV beside the Opus track; the meter's clip light latches, the too-quiet hint shows, the
 * save screen lists the clips with their times, the level check says turn it up, and Space in script mode drops a
 * chapter per paragraph. Needs `npm run build` (the test serves dist/web); the ffprobe check skips without FFmpeg.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { wavHeader } from '../shared/wav.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'v'.repeat(40)
const RATE = 48_000
let app: App
let browser: Browser
let base: string
let dataDir: string

/** Four seconds: a 220 Hz tone at -30 dBFS, and at 2 s a 40 ms full-scale square (a clap). */
async function fakeVoice(dir: string): Promise<string> {
  const n = RATE * 4
  const samples = new Float32Array(n)
  const quiet = 10 ** (-30 / 20)
  for (let i = 0; i < n; i += 1) samples[i] = Math.sin((2 * Math.PI * 220 * i) / RATE) * quiet
  // A slow square (25 Hz), so a resampler on the way in cannot smooth it away.
  for (let i = RATE * 2; i < RATE * 2 + RATE * 0.04; i += 1) samples[i] = i < RATE * 2 + RATE * 0.02 ? 1 : -1
  const file = path.join(dir, 'voice.wav')
  // Chromium reads 16-bit WAV for its fake microphone: write it as 16-bit.
  const pcm16 = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i += 1) pcm16.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i]! * 32767))), i * 2)
  await writeFile(file, Buffer.concat([wavHeader({ sampleRate: RATE, channels: 1, bitsPerSample: 16 }, pcm16.length), pcm16]))
  return file
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'capture-tap-worklet.js'))) throw new Error('run npm run build first')
  dataDir = await tempDir()
  app = createApp({ dataDir, token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const wav = await fakeVoice(await tempDir())
  browser = await chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`, '--autoplay-policy=no-user-gesture-required'],
  })
})
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

async function studio(): Promise<Page> {
  const context = await browser.newContext({ permissions: ['camera', 'microphone'] })
  const page = await context.newPage()
  page.on('pageerror', (e) => { throw e })
  await page.goto(`${base}/?token=${TOKEN}#/record`)
  await page.getByRole('heading', { name: 'Studio' }).waitFor()
  return page
}

function ffprobe(file: string): Record<string, string> | undefined {
  try {
    const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,sample_rate,channels', '-of', 'default=nw=1', file], { encoding: 'utf8' })
    return Object.fromEntries(out.trim().split('\n').map((l) => l.split('=') as [string, string]))
  } catch {
    return undefined
  }
}

describe('Voice master in a browser', () => {
  it('shows the meter before the take, from the first frame', async () => {
    const page = await studio()
    await page.locator('[data-levels="large"]').waitFor()
    await page.locator('[data-recbar] [data-levels="compact"]').waitFor()
    expect(await page.locator('[data-sound-preset] option[value="voice-master"]').count()).toBe(1)
    await page.context().close()
  })

  it('records a lossless master with no processing, counts the clips and drops script chapters', async () => {
    const page = await studio()
    await page.locator('[data-mode="audio"]').click()
    await page.locator('[data-inspector-tab="sound"]').click()
    await page.locator('[data-sound-preset]').selectOption('voice-master')
    await page.locator('[data-sound-roomtone-field]').click()
    expect(await page.locator('[data-sound-roomtone]').isChecked()).toBe(false)
    await page.locator('[data-inspector-tab="prompter"]').click()
    await page.locator('[data-script-text]').fill('First paragraph to read.\n\nSecond paragraph to read.')
    await page.getByRole('button', { name: 'Get ready' }).click()
    await page.getByText(/^Ready\. Guests can join now\./).waitFor({ timeout: 15_000 })
    await page.locator('[data-inspector-tab="sound"]').click()

    // The pre-roll check hears -30 dBFS peaks (and a clap), so it asks for a change.
    await page.locator('[data-sound-check]').click()
    await expect.poll(async () => page.locator('[data-sound-check-result]').getAttribute('data-advice'), { timeout: 15_000 }).toMatch(/^(up|down)$/)
    // The clap latches the clip light; a click clears it.
    await expect.poll(async () => page.locator('[data-levels="large"]').getAttribute('data-lit'), { timeout: 10_000 }).toBe('true')
    await page.locator('[data-levels="large"] [data-levels-clip]').click()
    await expect.poll(async () => page.locator('[data-levels="large"]').getAttribute('data-lit'), { timeout: 1500, interval: 50 }).toBe('false')
    // Quiet speech for a few seconds brings up the hint.
    await expect.poll(async () => page.locator('[data-levels="large"]').getAttribute('data-hint'), { timeout: 10_000 }).toBe('quiet')
    expect(await page.locator('[data-levels-hint]').textContent()).toMatch(/you are quiet: move closer or turn the input up/i)

    await page.locator('[data-inspector-tab="source"]').click()
    await page.getByPlaceholder('What this recording is').fill('Voice master')
    await page.getByRole('button', { name: 'Record', exact: true }).click()
    await page.locator('[data-view="studio"][data-state="recording"]').waitFor({ timeout: 15_000 })
    await page.waitForTimeout(2500)
    await page.keyboard.press('Space')
    await page.waitForTimeout(4500)
    await page.getByRole('button', { name: 'Stop' }).click()
    await page.getByText(/^Stopped\. Clipped/).waitFor({ timeout: 20_000 })
    expect(await page.locator('[data-levels="large"]').getAttribute('data-hint')).toBe('report')
    expect(await page.locator('[data-levels-hint]').textContent()).toMatch(/^Clipped (once|\d+ times), at \d:\d\d/)
    const save = page.getByRole('button', { name: /^Save/ })
    await expect.poll(async () => (await save.textContent()) ?? '', { timeout: 20_000 }).toBe('Save')
    await save.click()
    await page.waitForURL(/#\/f\//, { timeout: 30_000 })
    const id = decodeURIComponent(page.url().split('#/f/')[1]!)
    const rec = JSON.parse(await readFile(path.join(dataDir, 'recordings', id, 'recording.json'), 'utf8'))

    expect(rec.capture.preset).toBe('voice-master')
    expect(rec.capture.micEffects).toBe(false)
    const mic = rec.capture.tracks.find((t: any) => t.kind === 'mic')
    expect(mic.settings).toMatchObject({ echoCancellation: false, noiseSuppression: false, autoGainControl: false })
    expect(rec.capture.levels.clips.length).toBeGreaterThanOrEqual(1)
    expect(rec.capture.levels.check.advice).toMatch(/^(up|down)$/)
    expect(rec.capture.master).toMatchObject({ file: 'master-host-mic.wav', sampleRate: 48_000, bitsPerSample: 24, channels: 1, complete: true })
    const opus = rec.tracks.find((t: any) => t.id === 'host-mic')
    expect(rec.capture.master.durationMs).toBeGreaterThan(5000)
    expect(Math.abs(rec.capture.master.durationMs - opus.durationMs)).toBeLessThan(600)
    expect(rec.tracks.map((t: any) => t.id)).toEqual(['host-mic'])
    expect(rec.chapters.map((c: any) => c.title)).toEqual(['1. First paragraph to read.', '2. Second paragraph to read.'])
    expect(rec.chapters[1].say).toBe('Second paragraph to read.')

    const wav = path.join(dataDir, 'recordings', id, 'master-host-mic.wav')
    const head = await readFile(wav)
    expect(head.toString('ascii', 0, 4)).toBe('RIFF')
    expect(head.readUInt16LE(34)).toBe(24)
    expect(head.readUInt32LE(40)).toBe(head.length - 44)
    const probe = ffprobe(wav)
    if (probe) expect(probe).toEqual({ codec_name: 'pcm_s24le', sample_rate: '48000', channels: '1' })

    // The player labels the files and offers the master.
    await page.locator('[data-view="player"] [data-tab="capture"], [data-view="player"] [data-side-tab="capture"]').first().click().catch(() => undefined)
    await page.locator('[data-capture-file="master-host-mic.wav"]').waitFor({ state: 'attached' })
    await page.context().close()
  }, 120_000)

  it('opens Standard with echo cancellation off when Effects says so, notes the delivered size, and exports the camera with sound', async () => {
    const context = await browser.newContext({ permissions: ['camera', 'microphone'], acceptDownloads: true })
    const page = await context.newPage()
    page.on('pageerror', (e) => { throw e })
    await page.addInitScript(() => {
      localStorage.setItem('formrec.studio', JSON.stringify({ countdownS: 0, quality: '1080p' }))
      localStorage.setItem('formrec.sound', JSON.stringify({ preset: 'standard', roomTone: true }))
      localStorage.setItem('formrec.effects', JSON.stringify({ echoCancellation: false }))
    })
    await page.goto(`${base}/?token=${TOKEN}#/record`)
    await page.locator('[data-view="studio"]').waitFor()
    await page.evaluate(() => {
      ;(window as any).__cls = 0
      ;(window as any).__shifts = []
      new PerformanceObserver((list) => {
        for (const e of list.getEntries() as any[]) {
          if (e.hadRecentInput) continue
          ;(window as any).__cls += e.value
          ;(window as any).__shifts.push(e.sources.map((s: any) => `${s.node?.nodeName}.${s.node?.className} ${JSON.stringify(s.previousRect)} -> ${JSON.stringify(s.currentRect)}`))
        }
      }).observe({ type: 'layout-shift', buffered: true })
    })
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
    await page.locator('[data-mode="camera"]').click()
    await page.getByRole('button', { name: 'Get ready' }).click()
    const status = page.locator('[data-studio-status]')
    await expect.poll(async () => (await status.textContent()) ?? '', { timeout: 20_000 }).toMatch(/^Ready\. Guests can join now\./)
    const ready = (await status.textContent()) ?? ''
    await page.getByRole('button', { name: 'Record', exact: true }).click()
    await page.locator('[data-view="studio"][data-state="recording"]').waitFor({ timeout: 15_000 })
    await page.waitForTimeout(3000)
    await page.getByRole('button', { name: 'Stop' }).click()
    await page.getByText(/^Stopped\./).waitFor({ timeout: 20_000 })
    const shifts = await page.evaluate(() => ({ cls: (window as any).__cls as number, shifts: (window as any).__shifts }))
    expect(shifts.cls, JSON.stringify(shifts.shifts)).toBe(0)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })
    const save = page.getByRole('button', { name: /^Save/ })
    await expect.poll(async () => (await save.textContent()) ?? '', { timeout: 20_000 }).toBe('Save')
    await save.click()
    await page.waitForURL(/#\/f\//, { timeout: 30_000 })
    const id = decodeURIComponent(page.url().split('#/f/')[1]!)
    const rec = JSON.parse(await readFile(path.join(dataDir, 'recordings', id, 'recording.json'), 'utf8'))
    expect(rec.capture.preset).toBe('standard')
    expect(rec.capture.master).toBeUndefined()
    expect(rec.capture.roomToneMs).toBeUndefined()
    expect(rec.capture.tracks.find((t: any) => t.kind === 'mic').settings.echoCancellation).toBe(false)
    const cam = rec.capture.tracks.find((t: any) => t.kind === 'camera').settings
    expect(rec.capture.requested).toEqual({ quality: '1080p', width: 1920, height: 1080 })
    expect(cam.width).toBeGreaterThan(0)
    // Chromium's fake camera gives less than 1080p: the studio said so when it got ready.
    if (Math.min(cam.width, cam.height) < 1080) expect(ready).toContain(`The camera delivers ${cam.width} x ${cam.height}, less than 1080p asks for (1920 x 1080).`)
    else expect(ready).toBe('Ready. Guests can join now.')

    const button = page.locator('[data-player-actions] [data-export-with-sound="camera"], [data-export-with-sound="camera"]').first()
    await button.waitFor()
    if (!ffprobe(path.join(dataDir, 'recordings', id, 'track-host-mic.webm'))) return
    const download = page.waitForEvent('download', { timeout: 120_000 })
    await button.click()
    const file = path.join(await tempDir(), 'with-sound.mp4')
    await (await download).saveAs(file)
    const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,pix_fmt', '-of', 'csv=p=0', file], { encoding: 'utf8' })
    expect(out).toMatch(/^h264,video,yuvj?420p$/m)
    expect(out).toMatch(/aac,audio/)
    await context.close()
  }, 180_000)
})
