/**
 * Automatic zoom end to end: a real walkthrough of a local page (Chromium, the runner), the suggestions through the
 * app's route (their centres lie in the clicked boxes, the view holds every box), applied through edit's service,
 * then two real MP4 exports (before and after) compared with FFmpeg: at a zoomed moment the zoomed export matches the
 * crop the zoom predicts of the unzoomed export, and not the whole picture; outside a zoom the two agree.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { recordWalkthrough } from '../src/runner/headless.js'
import { ffmpegAvailable } from '../src/runner/capture.js'
import { parseWalkthrough } from '../src/model/walkthrough.js'
import { holds, viewOf } from '../src/features/autozoom/plan.js'
import { tempDir } from './helpers.js'
import { startSite, zoomWalkthrough, type Site } from './fixtures/autozoom-site.js'

const TOKEN = 'z'.repeat(40)
const FFMPEG = process.env.FORMREC_FFMPEG || 'ffmpeg'
let app: App
let base: string
let browser: Browser
let site: Site
let work: string
let id = ''

const api = async (p: string, method = 'GET', body?: unknown): Promise<any> => {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, ...(await res.json()) }
}

beforeAll(async () => {
  site = await startSite()
  work = await tempDir('formrec-autozoom-work-')
  app = createApp({ dataDir: await tempDir('formrec-autozoom-'), token: TOKEN })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch()
}, 120_000)

afterAll(async () => {
  await browser?.close()
  await site?.close()
  await runtimeFor(app.features).stop()
  await app?.close()
})

async function exportMp4(name: string): Promise<string> {
  const started = await api(`/api/edit/${id}/export`, 'POST', { format: 'mp4', height: 720 })
  expect(started.status).toBe(202)
  let job: any
  for (let n = 0; n < 240; n++) {
    job = await api(`/api/edit/-/jobs/${started.id}`)
    if (job.state !== 'running') break
    await new Promise((r) => setTimeout(r, 500))
  }
  expect(job.state, job.error).toBe('done')
  const copy = path.join(work, name)
  await copyFile(path.join(app.features.library.folder(id), job.file), copy)
  return copy
}

const frame = (mp4: string, sec: number, out: string): string => {
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(sec), '-i', mp4, '-frames:v', '1', out])
  return out
}

/** PSNR of b against a (optionally a cropped to the view and scaled up to b's size first). */
function psnr(a: string, b: string, view?: { x: number; y: number; w: number; h: number }): number {
  const crop = view ? `crop=iw*${view.w}:ih*${view.h}:iw*${view.x}:ih*${view.y},scale=1280:720:flags=bicubic` : 'null'
  const run = spawnSync(FFMPEG, ['-hide_banner', '-i', a, '-i', b, '-filter_complex', `[0:v]${crop}[x];[x][1:v]psnr`, '-f', 'null', '-'], { encoding: 'utf8' })
  const got = /average:(inf|[\d.]+)/.exec(run.stderr)?.[1]
  if (!got) throw new Error(`no psnr in FFmpeg's report: ${run.stderr.slice(-400)}`)
  return got === 'inf' ? 99 : Number(got)
}
const psnrOf = psnr

describe.skipIf(!ffmpegAvailable())('automatic zoom on a real walkthrough', () => {
  let suggestions: any[] = []
  let chapters: any[] = []

  it('suggests a zoom for each click and the typing, centred in the clicked box, never leaving the picture', async () => {
    const parsed = parseWalkthrough(zoomWalkthrough(site.url))
    if (!parsed.ok) throw new Error(parsed.errors.join('\n'))
    const rec = await recordWalkthrough(parsed.walkthrough, { library: app.features.library, browser })
    id = rec.id
    chapters = rec.chapters
    const got = await api(`/api/autozoom/${id}`)
    expect(got.status).toBe(200)
    expect(got.from).toBe('chapters')
    suggestions = got.suggestions
    const worthy = chapters.filter((c) => ['click', 'fill'].includes(c.action) && c.box)
    expect(worthy.map((c) => c.stepId)).toEqual(['alpha', 'edge', 'name', 'bravo'])
    for (const c of worthy) {
      const s = suggestions.find((x) => x.steps.includes(c.stepId))
      expect(s, `a suggestion for ${c.stepId}`).toBeDefined()
      expect(s.scale).toBeLessThanOrEqual(2.5)
      expect(s.scale).toBeGreaterThan(1.29)
      // The whole clicked box is in view once the zoom is full; for boxes away from the edge, the centre is inside it.
      expect(holds(s.box, { x: s.x, y: s.y }, s.scale)).toBe(true)
      const px = { x: s.x * 960, y: s.y * 540 }
      if (c.stepId !== 'edge') {
        expect(px.x).toBeGreaterThanOrEqual(c.box.x - 1)
        expect(px.x).toBeLessThanOrEqual(c.box.x + c.box.width + 1)
        expect(px.y).toBeGreaterThanOrEqual(c.box.y - 1)
        expect(px.y).toBeLessThanOrEqual(c.box.y + c.box.height + 1)
      } else {
        expect(s.x - 1 / (2 * s.scale)).toBeGreaterThanOrEqual(-1e-6)
        expect(s.x + 1 / (2 * s.scale)).toBeLessThanOrEqual(1 + 1e-6)
      }
      // It starts before the action, eases to full by it and holds at least a second after.
      expect(s.startMs).toBeLessThan(c.actionMs)
      expect(s.endMs - s.easeMs - c.actionMs).toBeGreaterThanOrEqual(1000)
    }
    for (let i = 1; i < suggestions.length; i++) expect(suggestions[i].startMs).toBeGreaterThanOrEqual(suggestions[i - 1].endMs)
    expect(suggestions.every((s) => s.applied === false)).toBe(true)
  }, 180_000)

  it('applies them through edit, once, and the exported frame at a zoomed moment is the crop the zoom predicts', async () => {
    await mkdir(work, { recursive: true })
    const before = await exportMp4('before.mp4')
    const applied = await api(`/api/autozoom/${id}`, 'POST', {})
    expect(applied.status).toBe(200)
    expect(applied.applied.length).toBe(suggestions.length)
    const track = await api(`/api/annotate/${id}`)
    expect(track.items.filter((i: any) => i.kind === 'zoom').map((i: any) => i.id).sort()).toEqual(suggestions.map((s) => s.id).sort())
    // Applying again changes nothing.
    const again = await api(`/api/autozoom/${id}`, 'POST', {})
    expect(again.applied).toEqual([])
    expect(again.suggestions.every((s: any) => s.applied)).toBe(true)

    const after = await exportMp4('after.mp4')
    const alpha = suggestions.find((s) => s.steps.includes('alpha'))
    const actionMs = chapters.find((c) => c.stepId === 'alpha').actionMs as number
    const atMs = actionMs + 500
    expect(atMs).toBeLessThan(alpha.endMs - alpha.easeMs)
    const view = viewOf(alpha, atMs)
    expect(view.w).toBeCloseTo(1 / alpha.scale, 3)

    const a = frame(before, atMs / 1000, path.join(work, 'a.png'))
    const b = frame(after, atMs / 1000, path.join(work, 'b.png'))
    const predicted = psnrOf(a, b, view)
    const whole = psnrOf(a, b)
    expect(predicted).toBeGreaterThan(20)
    expect(predicted).toBeGreaterThan(whole + 6)

    // Outside any zoom (the page just opened) the two exports agree.
    const firstStart = Math.min(...suggestions.map((s) => s.startMs))
    expect(firstStart).toBeGreaterThan(900)
    const a0 = frame(before, 0.4, path.join(work, 'a0.png'))
    const b0 = frame(after, 0.4, path.join(work, 'b0.png'))
    expect(psnrOf(a0, b0)).toBeGreaterThan(35)
  }, 240_000)

  it('clears its zooms again and leaves the person\'s own', async () => {
    await api(`/api/annotate/${id}/items`, 'POST', { items: [{ kind: 'zoom', id: 'zoom-mine', startMs: 100, endMs: 800, x: 0.5, y: 0.5, scale: 1.5 }] })
    const cleared = await api(`/api/autozoom/${id}`, 'DELETE')
    expect(cleared.removed).toBe(suggestions.length)
    const track = await api(`/api/annotate/${id}`)
    expect(track.items.map((i: any) => i.id)).toEqual(['zoom-mine'])
  })
})
