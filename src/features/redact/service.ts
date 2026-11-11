/**
 * The redact feature's work: what a recording's Privacy panel and the MCP tools show and do. Findings in the transcript,
 * its captions and the AI outputs (transcript.ts), blur suggestions from a frame scan (scan.ts), and the record of what
 * was replaced. Everything returned is a kind, a place and a time; never a value, never text read from a picture.
 */
import type { Library } from '../../store/library.js'
import { readTrack } from '../annotate/track.js'
import { findTesseract, TESSERACT_MISSING } from './ocr.js'
import { applyBlurs, scanFrames, type ScanOptions } from './scan.js'
import { applyTranscript, findTranscript, readRedact, type ApplyResult, type Finding } from './transcript.js'
import type { Suggestion } from './schema.js'

export interface FrameView {
  /** Whether Tesseract is installed here (a frame scan can run). */
  tesseract: boolean
  /** Why a scan cannot run or did not, in words for a person. */
  note?: string
  scannedAt?: string
  frames: number
  suggestions: (Suggestion & { applied: boolean })[]
}

export interface Overview {
  transcript: Finding[]
  frames: FrameView
  scanning: { done: number; total: number } | null
  applied: number
}

const jobs = new Map<string, { done: number; total: number; promise: Promise<unknown> }>()

export function scanning(library: Library, id: string): { done: number; total: number } | null {
  const job = jobs.get(library.folder(id))
  return job ? { done: job.done, total: job.total } : null
}

/** Start a frame scan, or join the one running; resolves when it ends. */
export function startScan(library: Library, id: string, opts: ScanOptions = {}): Promise<void> {
  const key = library.folder(id)
  const running = jobs.get(key)
  if (running) return running.promise.then(() => undefined)
  const job = { done: 0, total: 0, promise: Promise.resolve() as Promise<unknown> }
  job.promise = scanFrames(library, id, { ...opts, onProgress: (done, total) => { job.done = done; job.total = total; opts.onProgress?.(done, total) } })
    .finally(() => jobs.delete(key))
  jobs.set(key, job)
  return job.promise.then(() => undefined)
}

export async function overview(library: Library, id: string, env: NodeJS.ProcessEnv = process.env): Promise<Overview> {
  const [transcript, file, track, tesseract] = await Promise.all([
    findTranscript(library, id),
    readRedact(library, id),
    readTrack(library, id).catch(() => undefined),
    findTesseract(env).then(Boolean),
  ])
  const blurred = new Set((track?.items ?? []).filter((i) => i.kind === 'blur').map((i) => i.id))
  const scan = file.scan
  return {
    transcript,
    frames: {
      tesseract,
      ...(!tesseract ? { note: TESSERACT_MISSING } : scan?.available === false && scan.reason ? { note: scan.reason } : {}),
      ...(scan ? { scannedAt: scan.at } : {}),
      frames: scan?.frames ?? 0,
      suggestions: (scan?.suggestions ?? []).map((s) => ({ ...s, applied: blurred.has(`redact-${s.id}`) })),
    },
    scanning: scanning(library, id),
    applied: file.applied.length,
  }
}

export interface ApplyAll {
  transcript: ApplyResult | null
  frames: { blurred: number; byKind: Record<string, number> } | null
}

/** Apply findings and suggestions by id (all of them when ids is absent), within `what`. */
export async function applyAll(library: Library, id: string, input: { ids?: readonly string[]; what?: 'all' | 'transcript' | 'frames' }, now: Date): Promise<ApplyAll> {
  const what = input.what ?? 'all'
  const transcript = what !== 'frames' ? await applyTranscript(library, id, input.ids, now) : null
  const frames = what !== 'transcript' ? await applyBlurs(library, id, input.ids, now) : null
  return { transcript, frames }
}
