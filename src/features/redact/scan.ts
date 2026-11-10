/**
 * The frame scan: FFmpeg samples the recording's main picture, Tesseract reads each sample, the finder looks at what
 * was read, and where it finds an email, a card number, a phone number, a key or a token the scan suggests a blur: a
 * kind, a time span and a box on the picture (0 to 1). Consecutive samples with the same kind in the same place become
 * one suggestion. Applying a suggestion adds a blur item to the annotate track, which the player and every export draw.
 *
 * What was read is never stored: the samples live in a private temporary folder removed when the scan ends, the words
 * are used and dropped, and only kinds, times and boxes are returned or written. Without Tesseract (or FFmpeg) the scan
 * does nothing and says so.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, open, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Recording } from '../../model/recording.js'
import type { Library } from '../../store/library.js'
import { addItems } from '../annotate/track.js'
import { findFfmpeg } from '../transcripts/engine.js'
import { findSecrets, type FindingKind } from './finder.js'
import { findTesseract, linesOf, ocrWords, TESSERACT_MISSING, type OcrWord } from './ocr.js'
import { readRedact, writeRedact } from './transcript.js'
import type { Applied, Box, Scan, Suggestion } from './schema.js'

export const MAX_FRAMES = 90
export const MIN_INTERVAL_MS = 1000
const FFMPEG_MISSING = 'FFmpeg was not found, so frames cannot be sampled. Set FORMREC_FFMPEG or put ffmpeg on the PATH.'

export interface ScanOptions {
  env?: NodeJS.ProcessEnv
  intervalMs?: number
  maxFrames?: number
  signal?: AbortSignal
  now?: () => Date
  /** Told how many frames are read so far. */
  onProgress?: (done: number, total: number) => void
}

/** The file of the picture to scan: the main picture, else the first screen track. */
export function pictureOf(rec: Recording): string | undefined {
  const file = rec.video ?? rec.tracks.find((t) => t.kind === 'screen')?.file
  return file && path.basename(file) === file ? file : undefined
}

function runFfmpeg(ffmpeg: string, args: string[], signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'ignore'] })
    const onAbort = (): void => void child.kill('SIGKILL')
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', (e) => reject(new Error(`FFmpeg could not start: ${e.message}`)))
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort)
      if (signal?.aborted) reject(new Error('the scan was cancelled'))
      else if (code === 0) resolve()
      else reject(new Error(`FFmpeg could not read the picture (exit ${code})`))
    })
  })
}

async function pngSize(file: string): Promise<{ width: number; height: number }> {
  const handle = await open(file, 'r')
  try {
    const head = Buffer.alloc(24)
    await handle.read(head, 0, 24, 0)
    return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) }
  } finally {
    await handle.close()
  }
}

interface Hit {
  kind: FindingKind
  /** Frame index. */
  frame: number
  box: Box
}

/** The boxes of the words a match covers, joined. Coordinates are 0 to 1 of the frame. */
export function hitsIn(words: readonly OcrWord[], size: { width: number; height: number }, frame: number): Hit[] {
  const hits: Hit[] = []
  for (const line of linesOf(words)) {
    for (const m of findSecrets(line.text, { phones: true })) {
      const covered = line.words.filter((w, n) => line.starts[n]! < m.end && line.starts[n]! + w.text.length > m.start)
      if (covered.length === 0) continue
      const left = Math.min(...covered.map((w) => w.left))
      const top = Math.min(...covered.map((w) => w.top))
      const right = Math.max(...covered.map((w) => w.left + w.width))
      const bottom = Math.max(...covered.map((w) => w.top + w.height))
      const padX = (bottom - top) * 0.25
      const padY = (bottom - top) * 0.2
      const x = Math.max(0, (left - padX) / size.width)
      const y = Math.max(0, (top - padY) / size.height)
      const w = Math.min(1 - x, (right - left + padX * 2) / size.width)
      const h = Math.min(1 - y, (bottom - top + padY * 2) / size.height)
      if (w > 0 && h > 0) hits.push({ kind: m.kind, frame, box: { x, y, w, h } })
    }
  }
  return hits
}

const overlaps = (a: Box, b: Box): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/**
 * Joins hits of the same kind that overlap in consecutive samples (one sample may be missed) into spans. A span ends
 * one interval after its last sample.
 */
export function mergeHits(hits: readonly Hit[], intervalMs: number): Suggestion[] {
  const open: { kind: FindingKind; first: number; last: number; box: Box }[] = []
  const done: typeof open = []
  for (const hit of [...hits].sort((a, b) => a.frame - b.frame)) {
    const span = open.find((s) => s.kind === hit.kind && hit.frame - s.last <= 2 && overlaps(s.box, hit.box))
    if (span) {
      const x = Math.min(span.box.x, hit.box.x)
      const y = Math.min(span.box.y, hit.box.y)
      span.box = { x, y, w: Math.max(span.box.x + span.box.w, hit.box.x + hit.box.w) - x, h: Math.max(span.box.y + span.box.h, hit.box.y + hit.box.h) - y }
      span.last = hit.frame
    } else {
      open.push({ kind: hit.kind, first: hit.frame, last: hit.frame, box: hit.box })
    }
    for (let i = open.length - 1; i >= 0; i--) {
      if (hit.frame - open[i]!.last > 2) done.push(...open.splice(i, 1))
    }
  }
  done.push(...open)
  return done
    .sort((a, b) => a.first - b.first)
    .map((s) => {
      const startMs = s.first * intervalMs
      const box = { x: round(s.box.x), y: round(s.box.y), w: round(s.box.w), h: round(s.box.h) }
      return {
        id: createHash('sha1').update(`${s.kind}|${startMs}|${box.x}|${box.y}|${box.w}|${box.h}`).digest('hex').slice(0, 10),
        kind: s.kind,
        startMs,
        endMs: (s.last + 1) * intervalMs,
        box,
      }
    })
}

const round = (n: number): number => Math.round(n * 10000) / 10000

/** Sample, read and look. Saves the result in redact.json and returns it. */
export async function scanFrames(library: Library, id: string, opts: ScanOptions = {}): Promise<Scan> {
  const now = (opts.now ?? (() => new Date()))
  const rec = await library.get(id)
  if (!rec) throw new Error(`no recording ${id}`)
  const unavailable = async (reason: string): Promise<Scan> => {
    const scan: Scan = { at: now().toISOString(), available: false, reason, frames: 0, intervalMs: 0, suggestions: [] }
    const file = await readRedact(library, id)
    await writeRedact(library, id, { ...file, scan })
    return scan
  }
  const tesseract = await findTesseract(opts.env)
  if (!tesseract) return unavailable(TESSERACT_MISSING)
  const ffmpeg = await findFfmpeg(opts.env)
  if (!ffmpeg) return unavailable(FFMPEG_MISSING)
  const picture = pictureOf(rec)
  if (!picture) return unavailable('This recording has no picture to scan (it is audio only).')
  const maxFrames = Math.min(opts.maxFrames ?? MAX_FRAMES, 300)
  const intervalMs = Math.max(opts.intervalMs ?? MIN_INTERVAL_MS, MIN_INTERVAL_MS, Math.ceil(Math.max(rec.durationMs, 1) / maxFrames))
  const dir = await mkdtemp(path.join(os.tmpdir(), 'formrec-scan-'))
  try {
    await runFfmpeg(ffmpeg, [
      '-v', 'error', '-nostdin', '-i', path.join(library.folder(id), picture), '-an',
      '-vf', `fps=1000/${intervalMs},scale=w=min(1600\\,iw):h=-2`,
      '-frames:v', String(maxFrames), '-start_number', '0', path.join(dir, 'f%04d.png'),
    ], opts.signal)
    const files = (await readdir(dir)).filter((f) => /^f\d{4}\.png$/.test(f)).sort()
    const hits: Hit[] = []
    for (const [n, name] of files.entries()) {
      if (opts.signal?.aborted) throw new Error('the scan was cancelled')
      const file = path.join(dir, name)
      const [words, size] = await Promise.all([ocrWords(tesseract, file, { signal: opts.signal }), pngSize(file)])
      hits.push(...hitsIn(words, size, n))
      opts.onProgress?.(n + 1, files.length)
    }
    const scan: Scan = { at: now().toISOString(), available: true, frames: files.length, intervalMs, suggestions: mergeHits(hits, intervalMs) }
    const saved = await readRedact(library, id)
    await writeRedact(library, id, { ...saved, scan })
    return scan
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Add a blur to the annotate track for each suggestion (all when ids is absent). The same id replaces its blur. */
export async function applyBlurs(library: Library, id: string, ids: readonly string[] | undefined, now: Date): Promise<{ blurred: number; byKind: Record<string, number> }> {
  const file = await readRedact(library, id)
  const chosen = (file.scan?.suggestions ?? []).filter((s) => !ids || ids.includes(s.id))
  if (chosen.length === 0) return { blurred: 0, byKind: {} }
  const items = chosen.map((s) => ({
    id: `redact-${s.id}`,
    kind: 'blur',
    startMs: s.startMs,
    endMs: Math.max(s.endMs, s.startMs + 500),
    x: s.box.x,
    y: s.box.y,
    w: s.box.w,
    h: s.box.h,
    strength: 1,
  }))
  await addItems(library, id, items, now)
  const at = now.toISOString()
  const applied: Applied[] = chosen.map((s) => ({ at, kind: s.kind, where: 'frames', unit: 'blur', from: 0, to: 0, startMs: s.startMs, endMs: s.endMs }))
  const fresh = await readRedact(library, id)
  const kept = fresh.applied.filter((a) => !(a.where === 'frames' && chosen.some((s) => a.startMs === s.startMs && a.endMs === s.endMs && a.kind === s.kind)))
  await writeRedact(library, id, { ...fresh, applied: [...kept, ...applied] })
  const byKind: Record<string, number> = {}
  for (const s of chosen) byKind[s.kind] = (byKind[s.kind] ?? 0) + 1
  return { blurred: chosen.length, byKind }
}
