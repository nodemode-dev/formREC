/**
 * Building a demo from a recording: one picture per step, the hotspot, the callout words and the end card; and the
 * pure steps around that (planning the moments, merging a rebuild with the owner's edits, applying edits).
 *
 * A step's picture is the recording's main picture at the step's actionMs (when the runner kept it; a goto and a step
 * without one use the middle of the chapter), taken with FFmpeg (edit/media.ts runFfmpeg) as WebP, or PNG when this FFmpeg has no WebP
 * encoder. All pictures are one size (at most 1280 wide) and the demo records it, so a page can reserve the space
 * before any picture arrives. The hotspot is the chapter's box (the viewport's CSS pixels) scaled to the picture and
 * clipped to it. Pictures are made under temporary names and renamed together, so a failed build leaves the last
 * good demo as it was.
 */
import { chmod, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Chapter, Recording } from '../../model/recording.js'
import type { Library } from '../../store/library.js'
import { readText } from '../../store/sealed.js'
import { clicksFor } from '../autozoom/sources.js'
import { runFfmpeg } from '../edit/media.js'
import { ctasFrom } from '../share/content.js'
import { readDemo, writeDemo } from './store.js'
import {
  IMAGE_NAME, imageName, InteractiveError, MAX_STEPS,
  type Demo, type Edits, type EndCard, type Hotspot, type Step,
} from './model.js'

const MAX_WIDTH = 1280

/** The picture size from a PNG's or WebP's own header (so the demo records what the file really is). */
export function imageSize(file: Buffer): { width: number; height: number } | undefined {
  if (file.length >= 24 && file.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { width: file.readUInt32BE(16), height: file.readUInt32BE(20) }
  }
  if (file.length >= 30 && file.toString('ascii', 0, 4) === 'RIFF' && file.toString('ascii', 8, 12) === 'WEBP') {
    const kind = file.toString('ascii', 12, 16)
    if (kind === 'VP8 ') return { width: file.readUInt16LE(26) & 0x3fff, height: file.readUInt16LE(28) & 0x3fff }
    if (kind === 'VP8L') {
      const bits = file.readUInt32LE(21)
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
    }
    if (kind === 'VP8X') return { width: (file.readUIntLE(24, 3)) + 1, height: (file.readUIntLE(27, 3)) + 1 }
  }
  return undefined
}

export interface PlannedStep {
  id: string
  title: string
  text: string
  atMs: number
  action?: string
  box?: { x: number; y: number; width: number; height: number }
  /** A person's click, as a box on the picture (0..1 from the left and the top): the hotspot of a recording made by hand. */
  spot?: { x: number; y: number; w: number; h: number }
  from?: 'chapter' | 'click'
}

/** One click of a person's recording, as the moment it happened and a small box around it (0..1 of the picture). */
export interface ClickMoment { tMs: number; box: { x: number; y: number; w: number; h: number } }

/** The size of a click's hotspot, as a share of the picture's width and height. */
export const CLICK_BOX = 0.1
/** Clicks closer in time than this are one moment (a double click, a nervous second press). */
export const CLICK_GAP_MS = 700

/** The moments to take pictures at, one per chapter that ran (a failed step has nothing to show). */
export function planSteps(rec: Pick<Recording, 'chapters' | 'durationMs'>): PlannedStep[] {
  const seen = new Set<string>()
  const out: PlannedStep[] = []
  const last = Math.max(0, rec.durationMs - 100)
  for (const c of rec.chapters as Chapter[]) {
    if (c.error || out.length >= MAX_STEPS) continue
    const mid = (c.startMs + Math.max(c.startMs, c.endMs)) / 2
    // A goto's action moment still shows the page being left; the destination is on screen in the middle of the chapter.
    const at = Math.min(Math.max(0, Math.round(c.action === 'goto' ? mid : (c.actionMs ?? mid))), last)
    let id = c.stepId
    for (let n = 2; seen.has(id); n++) id = `${c.stepId}-${n}`.slice(0, 80)
    seen.add(id)
    out.push({ id, title: c.title.slice(0, 200), text: c.say.slice(0, 2000), atMs: at, ...(c.action ? { action: c.action } : {}), ...(c.box ? { box: c.box } : {}) })
  }
  return out
}

/** A person's clicks (clicks.jsonl through autozoom's reader, else the desktop log, else the click ripples), as moments. */
export async function clickMoments(library: Library, rec: Recording): Promise<ClickMoment[]> {
  const { targets } = await clicksFor(library, rec, { fill: CLICK_BOX, pointScale: 1 })
  const out: ClickMoment[] = []
  for (const t of [...targets].sort((a, b) => a.tMs - b.tMs)) {
    const last = out[out.length - 1]
    if (last && t.tMs - last.tMs < CLICK_GAP_MS) continue
    out.push({ tMs: t.tMs, box: t.box })
  }
  return out
}

/**
 * The plan for a recording that may be a person's: a chapter that holds a click gets that click as its hotspot (and its
 * picture is taken at the click when the runner kept no action time); a chapter with a recorded box keeps the box. With
 * no chapters that ran, each click is a step of its own. Chapters win over clicks: a recording with both is a tour.
 */
export function planWithClicks(rec: Pick<Recording, 'chapters' | 'durationMs'>, moments: readonly ClickMoment[]): PlannedStep[] {
  const base = planSteps(rec)
  const last = Math.max(0, rec.durationMs - 100)
  if (base.length > 0) {
    const ran = (rec.chapters as Chapter[]).filter((c) => !c.error).slice(0, MAX_STEPS)
    return base.map((step, i): PlannedStep => {
      const c = ran[i]
      if (!c || step.box) return { ...step, from: 'chapter' }
      const hit = moments.find((m) => m.tMs >= c.startMs && m.tMs <= Math.max(c.startMs, c.endMs))
      if (!hit) return { ...step, from: 'chapter' }
      const at = c.actionMs === undefined ? Math.min(Math.max(0, Math.round(hit.tMs)), last) : step.atMs
      return { ...step, atMs: at, spot: hit.box, from: 'chapter', ...(step.action ? {} : { action: 'click' }) }
    })
  }
  return moments.filter((m) => m.tMs <= rec.durationMs).slice(0, MAX_STEPS).map((m, i): PlannedStep => ({
    id: `click-${i + 1}`, title: `Click ${i + 1}`, text: '', atMs: Math.min(Math.max(0, Math.round(m.tMs)), last), action: 'click', spot: m.box, from: 'click',
  }))
}

/** The hotspot a click's box makes on the picture, in the picture's pixels. */
export function hotspotFromBox(box: NonNullable<PlannedStep['spot']>, picture: { width: number; height: number }): Hotspot | undefined {
  const r = (n: number): number => Math.round(n * 100) / 100
  const x0 = Math.max(0, box.x * picture.width)
  const y0 = Math.max(0, box.y * picture.height)
  const x1 = Math.min(picture.width, (box.x + box.w) * picture.width)
  const y1 = Math.min(picture.height, (box.y + box.h) * picture.height)
  if (x1 - x0 < 1 || y1 - y0 < 1) return undefined
  return { x: r(x0), y: r(y0), width: r(x1 - x0), height: r(y1 - y0) }
}

/** The chapter's box in the picture's pixels, clipped to it; undefined when nothing of it is inside. */
export function hotspotFor(box: PlannedStep['box'], viewport: { width: number; height: number } | undefined, picture: { width: number; height: number }): Hotspot | undefined {
  if (!box || !viewport || viewport.width <= 0 || viewport.height <= 0) return undefined
  const sx = picture.width / viewport.width
  const sy = picture.height / viewport.height
  const x0 = Math.max(0, box.x * sx)
  const y0 = Math.max(0, box.y * sy)
  const x1 = Math.min(picture.width, (box.x + box.width) * sx)
  const y1 = Math.min(picture.height, (box.y + box.height) * sy)
  if (x1 - x0 < 1 || y1 - y0 < 1) return undefined
  const r = (n: number): number => Math.round(n * 100) / 100
  return { x: r(x0), y: r(y0), width: r(x1 - x0), height: r(y1 - y0) }
}

/** The CTA the end card carries: the first accepted one shown for the whole recording or at its end, else the first. */
export function endCardFor(rec: Pick<Recording, 'title' | 'summary'>, engage: unknown): EndCard | undefined {
  const ctas = ctasFrom(engage)
  const cta = ctas.find((c) => c.show !== 'window') ?? ctas[0]
  if (!cta) return undefined
  return { title: 'Ready to try it?', text: rec.summary.slice(0, 500), cta: { label: cta.label, url: cta.url }, edited: false }
}

function scaleHotspot(h: Hotspot | undefined, from: { width: number }, to: { width: number }): Hotspot | undefined {
  if (!h || from.width === to.width) return h
  const k = to.width / from.width
  const r = (n: number): number => Math.round(n * k * 100) / 100
  return { x: r(h.x), y: r(h.y), width: Math.max(1, r(h.width)), height: Math.max(1, r(h.height)) }
}

/** A rebuilt demo keeps what the owner changed: hidden steps, their words, their hotspots, the end card's words. */
export function mergeRebuild(fresh: Demo, old: Demo | undefined): Demo {
  if (!old) return fresh
  const before = new Map(old.steps.map((s) => [s.id, s]))
  const steps = fresh.steps.map((s): Step => {
    const was = before.get(s.id)
    if (!was) return s
    return {
      ...s,
      hidden: was.hidden,
      ...(was.textEdited ? { title: was.title, text: was.text, textEdited: true } : {}),
      ...(was.hotspotEdited ? { hotspot: scaleHotspot(was.hotspot, old.picture, fresh.picture), hotspotEdited: true } : {}),
    }
  })
  const end = fresh.end && old.end?.edited ? { ...fresh.end, title: old.end.title, text: old.end.text, edited: true } : fresh.end
  const translations = old.translations ?? fresh.translations
  return { ...fresh, title: old.title || fresh.title, steps, ...(end ? { end } : {}), ...(translations ? { translations } : {}), ...(old.language ? { language: old.language } : {}) }
}

/** Edits applied to a demo, as a new demo. Unknown steps are refused; a hotspot is kept inside the picture. */
export function applyEdits(demo: Demo, edits: Edits): Demo {
  const byId = new Map((edits.steps ?? []).map((e) => [e.id, e]))
  for (const id of byId.keys()) if (!demo.steps.some((s) => s.id === id)) throw new InteractiveError(404, `no step ${id} in this demo`)
  const { width, height } = demo.picture
  const clip = (h: Hotspot): Hotspot => {
    const x = Math.min(Math.max(0, h.x), width - 1)
    const y = Math.min(Math.max(0, h.y), height - 1)
    return { x, y, width: Math.max(1, Math.min(h.width, width - x)), height: Math.max(1, Math.min(h.height, height - y)) }
  }
  const steps = demo.steps.map((s): Step => {
    const e = byId.get(s.id)
    if (!e) return s
    const next: Step = { ...s }
    if (e.title !== undefined || e.text !== undefined) {
      next.title = e.title ?? s.title
      next.text = e.text ?? s.text
      next.textEdited = true
    }
    if (e.hidden !== undefined) next.hidden = e.hidden
    if (e.hotspot === null) {
      delete next.hotspot
      next.hotspotEdited = true
    } else if (e.hotspot) {
      next.hotspot = clip(e.hotspot)
      next.hotspotEdited = true
    }
    return next
  })
  if (steps.every((s) => s.hidden)) throw new InteractiveError(400, 'at least one step must stay visible')
  const end = demo.end && edits.end ? { ...demo.end, title: edits.end.title ?? demo.end.title, text: edits.end.text ?? demo.end.text, edited: true } : demo.end
  return { ...demo, ...(edits.title !== undefined ? { title: edits.title } : {}), steps, ...(end ? { end } : {}) }
}

async function takeFrame(video: string, atMs: number, out: string, format: 'webp' | 'png', last: boolean): Promise<boolean> {
  const seek = last ? ['-sseof', '-0.3'] : ['-ss', (atMs / 1000).toFixed(3)]
  const codec = format === 'webp' ? ['-c:v', 'libwebp', '-quality', '82', '-compression_level', '4'] : ['-c:v', 'png']
  const r = await runFfmpeg(['-v', 'error', '-y', ...seek, '-i', video, '-frames:v', '1', '-an', '-vf', `scale='min(${MAX_WIDTH},iw)':-2:flags=lanczos`, ...codec, out], { timeoutMs: 120_000 })
  return r.code === 0 && (await stat(out).then((s) => s.size > 0, () => false))
}

/**
 * A copy of a step's picture with its hotspot drawn in (FFmpeg drawbox: a faint fill and an outline in the accent
 * colour), for pictures that leave the player, like a guide's. `out` is another file; the demo's own pictures are never
 * touched. False when FFmpeg could not write it.
 */
export async function drawHotspot(src: string, out: string, hotspot: Hotspot, format: 'webp' | 'png'): Promise<boolean> {
  const box = `x=${Math.floor(hotspot.x)}:y=${Math.floor(hotspot.y)}:w=${Math.max(1, Math.ceil(hotspot.width))}:h=${Math.max(1, Math.ceil(hotspot.height))}`
  // In RGB, so the faint fill blends the way it looks (blending in a video's YUV planes shifts the colour).
  const filter = `format=rgba,drawbox=${box}:color=0xf97316@0.18:t=fill,drawbox=${box}:color=0xf97316@1:t=max(3\\,round(iw/320)),format=rgb24`
  const codec = format === 'webp' ? ['-c:v', 'libwebp', '-quality', '82', '-compression_level', '4'] : ['-c:v', 'png']
  const r = await runFfmpeg(['-v', 'error', '-y', '-i', src, '-frames:v', '1', '-vf', filter, ...codec, out], { timeoutMs: 120_000 })
  return r.code === 0 && (await stat(out).then((s) => s.size > 0, () => false))
}

const inflight = new Map<string, Promise<Demo>>()

/** Builds (or rebuilds) a recording's demo and stores it. One build per recording at a time. */
export function buildDemo(library: Library, rec: Recording): Promise<Demo> {
  const key = library.folder(rec.id)
  const running = inflight.get(key)
  if (running) return running
  const work = build(library, rec).finally(() => inflight.delete(key))
  inflight.set(key, work)
  return work
}

async function build(library: Library, rec: Recording): Promise<Demo> {
  const dir = library.folder(rec.id)
  const names = await readdir(dir).catch(() => [] as string[])
  const main = rec.video ?? (rec.tracks.find((t) => t.kind === 'screen')?.file)
  if (!main || !names.includes(main)) throw new InteractiveError(409, 'this recording has no picture to make a demo from')
  const video = path.join(dir, main)
  const plan = planWithClicks(rec, await clickMoments(library, rec).catch(() => []))
  if (plan.length === 0) throw new InteractiveError(409, 'this recording has no steps (chapters) or recorded clicks to make a demo from')
  const old = await readDemo(library, rec.id).catch(() => undefined)
  const temps: string[] = []
  const cleanup = (): Promise<unknown> => Promise.all(temps.map((t) => rm(t, { force: true })))
  try {
    let format: 'webp' | 'png' = 'webp'
    let size: { width: number; height: number } | undefined
    for (const [i, step] of plan.entries()) {
      const tryFormat = async (f: 'webp' | 'png'): Promise<string | undefined> => {
        const out = path.join(dir, `interactive-tmp-${i + 1}.${f}`)
        temps.push(out)
        const ok = (await takeFrame(video, step.atMs, out, f, false)) || (await takeFrame(video, step.atMs, out, f, true))
        return ok ? out : undefined
      }
      let out = await tryFormat(format)
      if (!out && i === 0 && format === 'webp') {
        format = 'png'
        out = await tryFormat('png')
      }
      if (!out) throw new InteractiveError(500, `could not take the picture for step ${i + 1} of ${plan.length}; FFmpeg could not read the recording at ${step.atMs} ms`)
      const got = imageSize(await readFile(out))
      if (!got) throw new InteractiveError(500, `the picture for step ${step.id} is not a ${format} FFmpeg wrote correctly`)
      if (!size) size = got
      else if (got.width !== size.width || got.height !== size.height) throw new InteractiveError(500, 'the pictures came out in different sizes')
    }
    const picture = { width: size!.width, height: size!.height, format }
    const engage = await readText(path.join(dir, 'engage.json')).then((t) => JSON.parse(t) as unknown, () => undefined)
    const end = endCardFor(rec, engage)
    const fresh: Demo = {
      interactive: 1,
      recordingId: rec.id,
      title: rec.title.slice(0, 300),
      builtAt: new Date().toISOString(),
      picture,
      steps: plan.map((s, i): Step => {
        const hotspot = s.spot ? hotspotFromBox(s.spot, picture) : hotspotFor(s.box, rec.viewport, picture)
        return {
          id: s.id, title: s.title, text: s.text, image: imageName(i + 1, format), atMs: s.atMs,
          ...(s.action ? { action: s.action } : {}), ...(hotspot ? { hotspot } : {}), ...(s.from ? { from: s.from } : {}),
          hidden: false, textEdited: false, hotspotEdited: false,
        }
      }),
      ...(end ? { end } : {}),
    }
    const demo = mergeRebuild(fresh, old)
    for (const [i] of plan.entries()) {
      const to = path.join(dir, imageName(i + 1, format))
      await rename(path.join(dir, `interactive-tmp-${i + 1}.${format}`), to)
      await chmod(to, 0o600).catch(() => undefined)
    }
    const written = await writeDemo(library, rec.id, demo)
    const keep = new Set(demo.steps.map((s) => s.image))
    for (const n of await readdir(dir).catch(() => [] as string[])) if (IMAGE_NAME.test(n) && !keep.has(n)) await rm(path.join(dir, n), { force: true })
    return written
  } finally {
    await cleanup()
  }
}
