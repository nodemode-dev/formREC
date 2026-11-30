/**
 * The AI avatar on share pages and embeds, in Chromium (crosses ai and share). A recording with a voice-over and its
 * avatar turned on is shared on the HTTPS share listener: the page's first frame already holds the avatar's box and its
 * "AI avatar" label, the face is drawn from the lip sync, the mouth opens where the voice is loud, the voice plays in step
 * with the video, the embed has it too, a password-protected share does not give the avatar's files away, reduced motion
 * stops the idle movement, and the layout shift is 0 throughout. The photo look is checked on a canvas.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { queueFor } from '../src/features/share/renditions.js'
import { AiEngine } from '../src/features/ai/engine.js'
import { writeSidecar } from '../src/features/store.js'
import { AiFileSchema } from '../src/features/ai/schema.js'
import { speech, wavOf } from './avatar-helpers.js'
import { FFMPEG } from './edit-helpers.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const DEMO = path.join(ROOT, 'demos', 'self-tour')
const TOKEN = 'v'.repeat(40)
const SHOTS = process.env['SHARE_SHOTS'] ?? path.join(os.tmpdir(), 'formrec-share-shots')
let app: App
let browser: Browser
let base: string
let shareBase: string
let dataDir: string

const CLS = `window.__cls = 0; window.__clsDom = 0; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (e.hadRecentInput) continue; window.__cls += e.value; if (e.sources.some((s) => s.node && s.node.nodeType === 1)) window.__clsDom += e.value } }).observe({ type: 'layout-shift', buffered: true })`

async function context(extra: Record<string, unknown> = {}): Promise<BrowserContext> {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, ...extra })
  await ctx.addInitScript(CLS)
  return ctx
}

async function clsDom(page: Page): Promise<{ all: number; dom: number }> {
  await page.waitForTimeout(600)
  return page.evaluate(() => { const w = window as unknown as { __cls: number; __clsDom: number }; return { all: w.__cls, dom: w.__clsDom } })
}

const owner = async (p: string, method = 'GET', body?: unknown): Promise<any> => {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return res.json()
}

const mouthLevel = (page: Page): Promise<string | null> => page.locator('[data-avatar]').first().getAttribute('data-avatar-mouth')
const headShape = (page: Page): Promise<string | null> => page.locator('[data-avatar] .avatar-svg path').nth(0).getAttribute('d')

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'share-view.js'))) throw new Error('run npm run build first')
  await mkdir(SHOTS, { recursive: true })
  // No automatic poster after each save: with the avatar on, edit's thumbnail decodes the recording up to the
  // middle through the avatar's per-pixel mask filter, seconds of every core while the first page loads.
  process.env['FORMREC_EDIT_POSTERS'] = '0'
  dataDir = await tempDir('formrec-avatar-share-')
  app = createApp({ dataDir, token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  // No background share renditions either: each share below would start FFmpeg encodes of the whole ladder, which this file
  // never looks at, and on a 2-vCPU runner they starve the share listener and Chromium (a page.goto timed out).
  queueFor(app.features.library).stop()
  // No automatic AI outputs after a save: they would write ai.json while the test writes its own.
  await owner('/api/ai/settings', 'PUT', { auto: [] })
  const rec = JSON.parse(await readFile(path.join(DEMO, 'recording.json'), 'utf8'))
  const lib = app.features.library
  for (const id of ['talk', 'plain', 'secret']) {
    await lib.prepare(id)
    await copyFile(path.join(DEMO, 'video.webm'), path.join(lib.folder(id), 'video.webm'))
    await lib.save({ ...rec, id, video: 'video.webm' })
  }
  // A voice-over: half a second of quiet, a second of "ah", a second of "oo", half a second of quiet. Avatar on for two of the three.
  for (const id of ['talk', 'secret']) {
    await writeFile(path.join(lib.folder(id), 'ai-voice.wav'), wavOf(speech(24000), 24000), { mode: 0o600 })
    await writeSidecar(lib, id, 'ai', AiFileSchema, { ai: 1, outputs: {}, frames: [], voice: { file: 'ai-voice.wav', engine: 'test', script: 'Ah oo.', at: '2026-11-10T12:00:00.000Z' } })
    await new AiEngine({ library: lib, dataDir }).avatar(id, true)
  }
  const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 }, branding: { name: 'Demo team' } })
  shareBase = `https://127.0.0.1:${on.listener.port}`
  browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
}, 180_000)

afterAll(async () => {
  delete process.env['FORMREC_EDIT_POSTERS']
  await browser?.close()
  if (app) await runtimeFor(app.features).stop()
  await app?.close()
})

describe('the avatar on a share page', () => {
  it('has its labelled box in the first frame, draws the face, follows the voice, and shifts nothing', async () => {
    const made = await owner('/api/share/recordings/talk', 'PUT', { privacy: 'link' })
    const id = made.share.shareId
    const page = await (await context()).newPage()
    page.on('pageerror', (e) => { throw e })
    await page.goto(`${shareBase}/v/${id}`, { waitUntil: 'commit' })
    // The first frame the server sent already holds the box and its label, inside the picture's stage.
    await page.locator('[data-sv-stage] [data-avatar] [data-avatar-label]').waitFor({ state: 'attached' })
    expect(await page.locator('[data-avatar-label]').textContent()).toBe('AI avatar')
    await page.locator('[data-avatar] .avatar-svg path').first().waitFor({ state: 'attached' })
    const box = await page.locator('[data-avatar]').boundingBox()
    const stage = await page.locator('[data-sv-stage]').boundingBox()
    expect(box && stage && box.x >= stage.x && box.y >= stage.y && box.x + box.width <= stage.x + stage.width + 1 && box.y + box.height <= stage.y + stage.height + 1).toBe(true)
    // It sits where the camera bubble would: bottom right, a fifth of the picture's width.
    expect(box!.x + box!.width / 2).toBeGreaterThan(stage!.x + stage!.width * 0.7)
    expect(box!.y + box!.height / 2).toBeGreaterThan(stage!.y + stage!.height * 0.55)
    expect(box!.width / stage!.width).toBeGreaterThan(0.17)
    expect(box!.width / stage!.width).toBeLessThan(0.23)
    expect(await page.locator('[data-avatar]').getAttribute('data-avatar-look')).toBe('classic')
    expect(await page.locator('[data-avatar] .avatar-svg path').count()).toBeGreaterThan(10)

    // Paused and at rest the mouth is closed; playing through the loud vowel opens it.
    await expect.poll(() => mouthLevel(page)).toBe('0')
    // The voice is three seconds long, so from 0.9 s it plays for about two: the mouth and the voice are recorded as
    // they change, so a check that runs late on a slow machine still sees what happened.
    await page.evaluate(() => {
      const a = document.querySelector('[data-avatar-voice]') as HTMLAudioElement
      const w = window as unknown as { __voiceFurthest: number }
      const m = window as unknown as { __mouthOpened: boolean }
      m.__mouthOpened = false
      const face = document.querySelector('[data-avatar]') as HTMLElement
      new MutationObserver(() => { if (face.getAttribute('data-avatar-mouth') !== '0') m.__mouthOpened = true }).observe(face, { attributes: true, attributeFilter: ['data-avatar-mouth'] })
      w.__voiceFurthest = 0
      a.addEventListener('timeupdate', () => { if (!a.paused) w.__voiceFurthest = Math.max(w.__voiceFurthest, a.currentTime) })
      const v = document.querySelector('[data-sv-video]') as HTMLVideoElement
      v.currentTime = 0.9
      void v.play()
    })
    await expect.poll(() => page.evaluate(() => (window as unknown as { __mouthOpened: boolean }).__mouthOpened), { timeout: 15_000 }).toBe(true)
    // The voice plays with the video.
    await expect.poll(() => page.evaluate(() => (window as unknown as { __voiceFurthest: number }).__voiceFurthest), { timeout: 15_000 }).toBeGreaterThan(1.2)
    await page.screenshot({ path: path.join(SHOTS, 'avatar-share-page.png') })
    // Pausing the video pauses the voice and closes the mouth.
    await page.evaluate(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).pause())
    await expect.poll(() => mouthLevel(page)).toBe('0')
    expect(await page.evaluate(() => (document.querySelector('[data-avatar-voice]') as HTMLAudioElement).paused)).toBe(true)

    const shift = await clsDom(page)
    process.stdout.write(`layout shift: share page with the avatar ${shift.dom} (all sources ${shift.all})\n`)
    expect(shift.dom).toBe(0)
    expect(shift.all).toBeLessThan(0.001)
  }, 90_000)

  it('is on the embed too, labelled, with no layout shift', async () => {
    const made = await owner('/api/share/recordings/talk', 'PUT', { privacy: 'link' })
    const page = await (await context({ viewport: { width: 640, height: 360 } })).newPage()
    await page.goto(`${shareBase}/e/${made.share.shareId}?hide_title=1`, { waitUntil: 'commit' })
    await page.locator('[data-avatar] .avatar-svg path').first().waitFor({ state: 'attached', timeout: 15_000 })
    expect(await page.locator('[data-avatar-label]').textContent()).toBe('AI avatar')
    expect(await page.locator('[data-avatar]').isVisible()).toBe(true)
    const shift = await clsDom(page)
    process.stdout.write(`layout shift: embed with the avatar ${shift.dom} (all sources ${shift.all})\n`)
    expect(shift.dom).toBe(0)
    expect(shift.all).toBeLessThan(0.001)
  }, 60_000)

  it('has no avatar on a share of a recording that has none, and keeps the files of a protected share private', async () => {
    const plain = await owner('/api/share/recordings/plain', 'PUT', { privacy: 'link' })
    const page = await (await context()).newPage()
    await page.goto(`${shareBase}/v/${plain.share.shareId}`)
    await page.locator('[data-sv-video]').waitFor({ state: 'attached' })
    expect(await page.locator('[data-avatar]').count()).toBe(0)
    expect((await page.request.get(`${shareBase}/s-api/${plain.share.shareId}/media/avatar.json`)).status()).toBe(404)

    const secret = await owner('/api/share/recordings/secret', 'PUT', { privacy: 'password', password: 'correct horse' })
    const sid = secret.share.shareId
    const anon = await context()
    expect((await anon.request.get(`${shareBase}/s-api/${sid}/media/avatar.json`)).status()).toBe(403)
    expect((await anon.request.get(`${shareBase}/s-api/${sid}/media/avatar-voice`)).status()).toBe(403)
    const open = await owner('/api/share/recordings/talk', 'PUT', { privacy: 'link' })
    const json = await (await anon.request.get(`${shareBase}/s-api/${open.share.shareId}/media/avatar.json`)).json()
    expect(json).toMatchObject({ look: 'classic', ownVoice: true, shape: 'circle' })
    expect(json.visemes.length).toBeGreaterThan(290)
    expect(json.visemes).toMatch(/^[0-9:;<=>?@A-L]+$/)
    expect((await anon.request.get(`${shareBase}/s-api/${open.share.shareId}/media/avatar-voice`)).headers()['content-type']).toBe('audio/wav')
  }, 60_000)

  it('stops the idle movement for a viewer who asked for reduced motion', async () => {
    const made = await owner('/api/share/recordings/talk', 'PUT', { privacy: 'link' })
    const sample = async (ctx: BrowserContext): Promise<string[]> => {
      const page = await ctx.newPage()
      await page.goto(`${shareBase}/v/${made.share.shareId}`)
      await page.locator('[data-avatar] .avatar-svg path').first().waitFor({ state: 'attached' })
      const shapes: string[] = []
      for (let i = 0; i < 6; i++) { shapes.push((await headShape(page)) ?? ''); await page.waitForTimeout(700) }
      return shapes
    }
    const moving = await sample(await context())
    const still = await sample(await context({ reducedMotion: 'reduce' }))
    expect(new Set(moving).size).toBeGreaterThan(2)
    expect(new Set(still).size).toBe(1)
  }, 60_000)

  it('draws the photo puppet on a canvas, labelled', async () => {
    const photo = path.join(dataDir, 'face.png')
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0xe8b88f:s=600x480', '-vf', 'drawbox=x=170:y=170:w=60:h=30:color=0x222222:t=fill,drawbox=x=370:y=170:w=60:h=30:color=0x222222:t=fill,drawbox=x=240:y=330:w=120:h=14:color=0x6b1a1a:t=fill', '-frames:v', '1', photo])
    const up = await fetch(`${base}/api/ai/avatar/photo`, { method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'image/png' }, body: await readFile(photo) })
    expect(up.status).toBe(200)
    await owner('/api/ai/recordings/talk/avatar', 'POST', { on: true })
    const made = await owner('/api/share/recordings/talk', 'PUT', { privacy: 'link' })
    const page = await (await context()).newPage()
    await page.goto(`${shareBase}/v/${made.share.shareId}`)
    await page.locator('[data-avatar] canvas').waitFor({ state: 'attached', timeout: 15_000 })
    expect(await page.locator('[data-avatar]').getAttribute('data-avatar-look')).toBe('photo')
    expect(await page.locator('[data-avatar-label]').textContent()).toBe('AI avatar')
    // The photo arrives and the canvas holds its skin colour at the centre.
    await expect.poll(() => page.evaluate(() => {
      const c = document.querySelector('[data-avatar] canvas') as HTMLCanvasElement
      const [r, g, b, a] = c.getContext('2d')!.getImageData(c.width / 2, c.height * 0.3, 1, 1).data
      return a === 255 && r! > 180 && g! > 130 && b! > 80
    }), { timeout: 15_000 }).toBe(true)
    const shift = await clsDom(page)
    expect(shift.dom).toBe(0)
  }, 60_000)
})
