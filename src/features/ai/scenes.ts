/**
 * Scene chapters (the ai feature, route GET /api/ai/:id/scenes, MCP tool formrec_scene_chapters): chapter suggestions for
 * recordings with little or no speech, from the picture itself. FFmpeg scores how much the screen changed from one
 * sampled frame to the next (`select='gt(scene,T)'`); a page change scores far above a cursor move or typing, which are
 * thinned away. The cuts are merged with the chapters the recording already has (a transcript chapter, or a walkthrough
 * step with its action time): a cut near a chapter's start moves it to the cut, and a cut in a long silent stretch (or any
 * cut, when nothing else gives chapters) becomes a chapter of its own. A chapter is named from the walkthrough step it
 * belongs to, else from the largest text in the top of the frame read by Tesseract when it is installed (text that looks
 * like a secret is never used), else "Scene N". Nothing is saved here: the person accepts the suggestions in the AI
 * panel's chapters editor, which saves them as an edit like any other.
 *
 * The OCR text and the cuts are kept in <recording>/ai-scenes.json (0600), keyed by the picture's size and time, so a
 * second look does not run FFmpeg or Tesseract again.
 */
import { mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import type { Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { readSidecar, writeSidecar } from '../store.js'
import { has, run, ToolMissing } from './media.js'
import { clock, type Material } from './material.js'
import { steps } from './heuristic.js'

const CACHE_ID = 'ai-scenes'

/**
 * How much the picture must change (FFmpeg scene score on 320 px wide frames, 5 per second). Measured on real screen
 * recordings: a cursor moving or one typed character scores 0.005 at most, a whole line of text appearing at once 0.012,
 * and page changes 0.027 and up (the lowest was dark blue to dark red; most are 0.1 to 0.6).
 */
export const SCENE_THRESHOLD = 0.02
/** Cuts closer than this to the one before are one change (a page that loads in steps). */
export const MIN_GAP_MS = 4000
/** A cut this close to the start is the page loading, a cut this close to the end is the recording stopping. */
export const EDGE_MS = 1500
export const TAIL_MS = 2000
/** A chapter starting within this of a cut moves to the cut (a step with an action may be followed by its page up to ACTION_LAG_MS later). */
export const SNAP_MS = 2000
export const ACTION_LAG_MS = 4000
/** A cut becomes a chapter beside spoken chapters only in a stretch with nothing said for this long. */
export const SILENCE_MS = 8000
export const MAX_SCENES = 200
const OCR_LIMIT = 40
const CACHE_VERSION = 1

export interface Cut { atMs: number; score: number }
export type TitleFrom = 'walkthrough' | 'transcript' | 'ocr' | 'number'
export interface Suggestion {
  atMs: number
  endMs: number
  title: string
  /** Where the start came from: the picture alone, speech or a step alone, or both (the chapter moved to the cut). */
  source: 'scene' | 'transcript' | 'walkthrough' | 'both'
  titleFrom: TitleFrom
  /** The cut's score, when a cut gave the start. */
  score?: number
}

/** A chapter the recording already has: where it starts, when its action began (a walkthrough step), what it is called. */
export interface BaseChapter { atMs: number; actionMs?: number; title: string; kind: 'walkthrough' | 'transcript' }
export interface Span { startMs: number; endMs: number }

/** The cuts to keep: not at the edges, not within MIN_GAP_MS of the cut before. */
export function thinCuts(cuts: readonly Cut[], durationMs: number): Cut[] {
  const out: Cut[] = []
  for (const cut of [...cuts].sort((a, b) => a.atMs - b.atMs)) {
    if (cut.atMs < EDGE_MS || (durationMs > 0 && durationMs - cut.atMs < TAIL_MS)) continue
    const last = out.at(-1)
    if (last && cut.atMs - last.atMs < MIN_GAP_MS) continue
    out.push(cut)
  }
  return out.slice(0, MAX_SCENES)
}

function inSilence(atMs: number, segments: readonly Span[], durationMs: number): boolean {
  const sorted = [...segments].sort((a, b) => a.startMs - b.startMs)
  let from = 0
  for (const s of sorted) {
    if (atMs >= from && atMs < s.startMs) return s.startMs - from >= SILENCE_MS
    from = Math.max(from, s.endMs)
  }
  return atMs >= from && durationMs - from >= SILENCE_MS
}

interface Placed { atMs: number; title?: string; from?: TitleFrom; source: Suggestion['source']; score?: number }

/** Move each base chapter to the cut that belongs to it: the nearest unused cut in its window, once each. */
function snapBase(base: readonly BaseChapter[], cuts: readonly Cut[]): { placed: Placed[]; used: Set<number> } {
  const pairs: { b: number; c: number; d: number }[] = []
  base.forEach((b, bi) => {
    const key = b.actionMs ?? b.atMs
    const lo = Math.max(key - SNAP_MS, (base[bi - 1]?.atMs ?? -Infinity) + 1000)
    const hi = Math.min(key + (b.actionMs === undefined ? SNAP_MS : ACTION_LAG_MS), (base[bi + 1]?.atMs ?? Infinity) - 1000)
    cuts.forEach((cut, ci) => { if (cut.atMs >= lo && cut.atMs <= hi) pairs.push({ b: bi, c: ci, d: Math.abs(cut.atMs - key) }) })
  })
  pairs.sort((x, y) => x.d - y.d)
  const moved = new Map<number, number>()
  const used = new Set<number>()
  for (const p of pairs) {
    if (moved.has(p.b) || used.has(p.c)) continue
    moved.set(p.b, p.c)
    used.add(p.c)
  }
  const placed = base.map((b, bi): Placed => {
    const ci = moved.get(bi)
    const from: TitleFrom = b.kind === 'walkthrough' ? 'walkthrough' : 'transcript'
    return ci === undefined
      ? { atMs: b.atMs, title: b.title, from, source: b.kind }
      : { atMs: cuts[ci]!.atMs, title: b.title, from, source: 'both', score: cuts[ci]!.score }
  })
  return { placed, used }
}

/**
 * The suggestions: base chapters moved to their cuts, plus the cuts that stand alone (every cut with no base; with a base
 * only those in a long silent stretch and at least MIN_GAP_MS from every chapter). The first chapter starts at 0.
 * `titleOf` names a cut that no chapter claimed (OCR); without it the name is "Scene N".
 */
export function mergeScenes(input: { durationMs: number; cuts: readonly Cut[]; base: readonly BaseChapter[]; segments: readonly Span[]; titles?: ReadonlyMap<number, string> }): Suggestion[] {
  const cuts = thinCuts(input.cuts, input.durationMs)
  const base = [...input.base].sort((a, b) => a.atMs - b.atMs)
  const { placed, used } = snapBase(base, cuts)
  for (const [ci, cut] of cuts.entries()) {
    if (used.has(ci)) continue
    const near = placed.some((p) => Math.abs(p.atMs - cut.atMs) < MIN_GAP_MS)
    if (near) continue
    if (base.length > 0 && !inSilence(cut.atMs, input.segments, input.durationMs)) continue
    placed.push({ atMs: cut.atMs, source: 'scene', score: cut.score })
  }
  placed.sort((a, b) => a.atMs - b.atMs)
  // The first chapter starts at 0: a start within MIN_GAP_MS moves there, a later one leaves the opening as a scene of its own.
  const first = placed[0]
  if (first && first.atMs >= MIN_GAP_MS) placed.unshift({ atMs: 0, source: 'scene' })
  else if (first && first.atMs > 0) placed[0] = { ...first, atMs: 0 }
  return placed.map((p, i): Suggestion => {
    const endMs = placed[i + 1]?.atMs ?? input.durationMs
    const ocr = p.title === undefined ? input.titles?.get(p.atMs) : undefined
    const title = p.title ?? ocr ?? `Scene ${i + 1}`
    const titleFrom: TitleFrom = p.title !== undefined ? p.from ?? 'number' : ocr ? 'ocr' : 'number'
    return { atMs: p.atMs, endMs: Math.max(p.atMs, endMs), title, source: p.source, titleFrom, ...(p.score !== undefined ? { score: p.score } : {}) }
  })
}

const SCORE = /pts_time:([\d.]+)[^\n]*\n\s*lavfi\.scene_score=([\d.]+)/g

/** Cuts in a picture file (ms from its start), with FFmpeg's score; frames are sampled 5 a second at 320 px wide. */
export async function detectCuts(video: string, threshold = SCENE_THRESHOLD): Promise<Cut[]> {
  if (!(await has('ffmpeg'))) throw new ToolMissing('Scene chapters need ffmpeg, which is not installed on this computer.')
  const vf = `fps=5,scale=320:-2,select='gt(scene,${threshold})',metadata=print:key=lavfi.scene_score:file=-`
  const { stdout } = await run('ffmpeg', ['-hide_banner', '-v', 'error', '-i', video, '-vf', vf, '-an', '-f', 'null', '-'], 600_000)
  return [...stdout.matchAll(SCORE)].map((m) => ({ atMs: Math.round(Number(m[1]) * 1000), score: Number(m[2]) })).filter((c) => Number.isFinite(c.atMs) && Number.isFinite(c.score))
}

/** Text that must never become a title: an address, a long token, a run of digits (a card or account number). */
export function looksPrivate(text: string): boolean {
  return /@[\w-]+\.\w/.test(text) || /\d[\d -]{10,}\d/.test(text) || /\S{25,}/.test(text) || /\b(password|passwd|secret|token|api[ _-]?key)\b/i.test(text)
}

/** The headline in Tesseract's TSV: the tallest line of confident words, at least three letters or digits, kept to 60 characters. */
export function headlineOf(tsv: string): string | undefined {
  const lines = new Map<string, { words: string[]; height: number }>()
  for (const row of tsv.split('\n').slice(1)) {
    const f = row.split('\t')
    if (f.length < 12 || f[0] !== '5') continue
    const text = f.slice(11).join('\t').trim()
    if (text === '' || Number(f[10]) < 55) continue
    const key = `${f[2]}.${f[3]}.${f[4]}`
    const line = lines.get(key) ?? { words: [], height: 0 }
    line.words.push(text)
    line.height = Math.max(line.height, Number(f[9]))
    lines.set(key, line)
  }
  const best = [...lines.values()]
    .map((l) => ({ text: l.words.join(' ').replace(/[^\p{L}\p{N} .,:'&()/-]/gu, '').replace(/\s+/g, ' ').trim(), height: l.height }))
    .filter((l) => (l.text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 3 && !looksPrivate(l.text))
    .sort((a, b) => b.height - a.height)[0]
  if (!best) return undefined
  return best.text.length > 60 ? `${best.text.slice(0, 59).trimEnd()}...` : best.text
}

/** A title read from the top of the frame at `atMs` (a little after the cut, when the page has drawn); undefined when Tesseract is missing or reads nothing usable. */
export async function ocrTitle(video: string, atMs: number): Promise<string | undefined> {
  if (!(await has('ffmpeg')) || !(await has('tesseract'))) return undefined
  const dir = await mkdtemp(path.join(os.tmpdir(), 'formrec-ocr-'))
  try {
    const png = path.join(dir, 'top.png')
    const at = (Math.max(0, atMs + 400) / 1000).toFixed(2)
    await run('ffmpeg', ['-v', 'error', '-y', '-ss', at, '-i', video, '-frames:v', '1', '-vf', 'crop=iw:ih*0.22:0:0,scale=iw*2:-2,format=gray', png], 30_000)
    const { stdout } = await run('tesseract', [png, 'stdout', '--psm', '6', 'tsv'], 30_000)
    return headlineOf(stdout)
  } catch {
    return undefined
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export const ScenesCacheSchema = z.object({
  scenes: z.literal(CACHE_VERSION),
  /** The picture the cuts are of: its size and modification time. */
  key: z.string().max(80),
  threshold: z.number(),
  cuts: z.array(z.object({ atMs: z.number().min(0), score: z.number() })).max(5000),
  /** Titles read from the picture by cut time; null where nothing usable was read. */
  titles: z.record(z.string().regex(/^\d{1,9}$/), z.string().max(80).nullable()).default({}),
})
export type ScenesCache = z.infer<typeof ScenesCacheSchema>

export async function pictureKey(video: string): Promise<string> {
  const s = await stat(video)
  return `${s.size}:${Math.round(s.mtimeMs)}`
}

export function emptyCache(key: string): ScenesCache {
  return { scenes: CACHE_VERSION, key, threshold: SCENE_THRESHOLD, cuts: [], titles: {} }
}

export interface SceneChapters {
  id: string
  durationMs: number
  suggestions: Suggestion[]
  /** The suggestions as the chapters output's items and lines ("m:ss title"), ready for the chapters editor or formrec_ai_set. */
  items: { atMs: number; text: string }[]
  text: string
  tools: { ffmpeg: boolean; tesseract: boolean }
  settings: { threshold: number; minGapMs: number }
  note?: string
}

export interface SceneInput { library: Library; rec: Recording; material: Material; video: string | undefined }

async function readCache(library: Library, id: string, key: string): Promise<ScenesCache | undefined> {
  try {
    const cache = await readSidecar(library, id, CACHE_ID, ScenesCacheSchema)
    return cache && cache.key === key && cache.threshold === SCENE_THRESHOLD ? cache : undefined
  } catch {
    return undefined
  }
}

function baseOf(m: Material): BaseChapter[] {
  if (m.rec.chapters.length > 0) return m.rec.chapters.map((c) => ({ atMs: c.startMs, actionMs: c.actionMs, title: c.title, kind: 'walkthrough' as const }))
  return steps(m).map((s) => ({ atMs: s.atMs, title: s.title, kind: 'transcript' as const }))
}

/** The scene chapter suggestions of one recording (see the header). Throws ToolMissing when the recording has a picture and ffmpeg is missing. */
export async function sceneChapters(input: SceneInput): Promise<SceneChapters> {
  const { library, rec, material: m } = input
  const ffmpeg = await has('ffmpeg')
  const tesseract = ffmpeg && (await has('tesseract'))
  let video = input.video
  if (video) video = await stat(video).then(() => video, () => undefined)
  let note: string | undefined
  let cuts: Cut[] = []
  const titles = new Map<number, string>()
  if (!video) {
    note = 'This recording has no picture to look at, so the chapters come from what was said.'
  } else {
    const key = await pictureKey(video)
    let cache = await readCache(library, rec.id, key)
    if (!cache) {
      cache = { ...emptyCache(key), cuts: await detectCuts(video) }
      await writeSidecar(library, rec.id, CACHE_ID, ScenesCacheSchema, cache)
    }
    const offset = rec.tracks.find((t) => t.file === rec.video)?.offsetMs ?? 0
    cuts = cache.cuts.map((c) => ({ atMs: Math.max(0, c.atMs + offset), score: c.score }))
    const args = { durationMs: rec.durationMs, cuts, base: baseOf(m), segments: m.segments }
    const first = mergeScenes(args)
    if (tesseract) {
      const titled = { ...cache.titles }
      let changed = false
      for (const s of first.filter((x) => x.titleFrom === 'number').slice(0, OCR_LIMIT)) {
        const at = String(s.atMs)
        if (!(at in titled)) {
          titled[at] = (await ocrTitle(video, s.atMs - offset)) ?? null
          changed = true
        }
      }
      if (changed) await writeSidecar(library, rec.id, CACHE_ID, ScenesCacheSchema, { ...cache, titles: titled })
      for (const [at, title] of Object.entries(titled)) if (title) titles.set(Number(at), title)
    } else {
      note = 'Scenes without a name are called "Scene N". Install Tesseract to have them named from the text at the top of the screen.'
    }
    return finish(rec, mergeScenes({ ...args, titles }), { ffmpeg, tesseract }, note)
  }
  return finish(rec, mergeScenes({ durationMs: rec.durationMs, cuts, base: baseOf(m), segments: m.segments }), { ffmpeg, tesseract }, note)
}

function finish(rec: Recording, suggestions: Suggestion[], tools: SceneChapters['tools'], note: string | undefined): SceneChapters {
  const items = suggestions.map((s) => ({ atMs: s.atMs, text: s.title }))
  return {
    id: rec.id, durationMs: rec.durationMs, suggestions, items, text: items.map((i) => `${clock(i.atMs)} ${i.text}`).join('\n'),
    tools, settings: { threshold: SCENE_THRESHOLD, minGapMs: MIN_GAP_MS }, ...(note ? { note } : {}),
  }
}
