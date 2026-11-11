/**
 * Share's side of the renditions (R3-33): when a share is made or its recording changes, the ladder edit makes
 * (src/features/edit/renditions.ts) is queued here and made in the background, one recording at a time. A job whose
 * inputs have not changed does nothing, so queueing is cheap; one that finds the recording changed removes the stale
 * renditions first (edit does), so a viewer never gets the old picture. Progress is kept for the share dialog
 * ("Preparing qualities: 720p 40%"). Nothing here blocks a request: a failure is a status, never an error to the
 * person who shared.
 */
import { EditError } from '../edit/ops.js'
import { FfmpegMissing } from '../edit/media.js'
import { serviceFor } from '../edit/index.js'
import { dropRenditions } from '../edit/renditions.js'
import type { Library } from '../../store/library.js'
import { getShare } from './store.js'

export interface RenditionStatus {
  state: 'idle' | 'queued' | 'running' | 'failed'
  /** The height being encoded, 0 while the main export is rendered. */
  height?: number
  percent?: number
  /** Heights finished and heights planned, while a run works. */
  done?: number[]
  planned?: number[]
  error?: string
}

export interface QueueOptions {
  /** Wait before a change's job starts, so a burst of edits makes one run (ms). */
  delayMs?: number
  /** The person asked for the best quality: a slower encoder preset. */
  best?: boolean
}

const RETRY_MS = 5000

export class RenditionQueue {
  private readonly status = new Map<string, RenditionStatus>()
  private readonly waiting: string[] = []
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly options = new Map<string, QueueOptions>()
  private current: { id: string; abort: AbortController; again: boolean } | undefined
  private pump: Promise<void> = Promise.resolve()
  private stopped = false

  constructor(private readonly library: Library) {}

  /** What the share dialog shows for a recording. */
  statusOf(id: string): RenditionStatus {
    return this.status.get(id) ?? { state: 'idle' }
  }

  /**
   * Queue the ladder for a recording. `changed` says its picture surely changed: a run in progress is stopped and
   * started again, and the job waits `delayMs` first (default 1.5 s) so a burst of edits makes one run.
   */
  enqueue(id: string, opts: QueueOptions & { changed?: boolean } = {}): void {
    if (this.stopped) return
    this.options.set(id, { delayMs: opts.delayMs, best: opts.best })
    const delay = opts.delayMs ?? (opts.changed ? 1500 : 0)
    if (this.current?.id === id) {
      // Run again when this one ends (cheap when nothing changed); stop it now only when the picture surely changed.
      this.current.again = true
      if (opts.changed) this.current.abort.abort()
      return
    }
    if (this.waiting.includes(id)) return
    const timer = this.timers.get(id)
    if (timer) clearTimeout(timer)
    this.status.set(id, { state: 'queued' })
    if (delay <= 0) return this.admit(id)
    const t = setTimeout(() => { this.timers.delete(id); this.admit(id) }, delay)
    t.unref()
    this.timers.set(id, t)
  }

  private admit(id: string): void {
    if (this.stopped || this.waiting.includes(id)) return
    this.waiting.push(id)
    this.pump = this.pump.then(() => this.drain())
  }

  private async drain(): Promise<void> {
    for (let id = this.waiting.shift(); id !== undefined; id = this.waiting.shift()) {
      if (this.stopped) return
      await this.run(id)
    }
  }

  private async run(id: string): Promise<void> {
    const abort = new AbortController()
    this.current = { id, abort, again: false }
    const opts = this.options.get(id) ?? {}
    try {
      const share = await getShare(this.library, id).catch(() => undefined)
      if (!share) {
        await dropRenditions(this.library.folder(id)).catch(() => undefined)
        this.status.delete(id)
        return
      }
      this.status.set(id, { state: 'running', height: 0, percent: 0 })
      await serviceFor(this.library).renditions(id, {
        best: opts.best,
        signal: abort.signal,
        onProgress: (p) => {
          this.status.set(id, { state: 'running', height: p.stage === 'master' ? 0 : p.height, percent: p.percent, done: p.done, planned: p.planned })
        },
      })
      this.status.delete(id)
    } catch (error) {
      if (this.current?.again) return
      const message = error instanceof FfmpegMissing ? 'FFmpeg was not found, so no smaller qualities were made.' : (error as Error).message
      // Another export of this recording is running: try again shortly (edit allows one at a time).
      if (error instanceof EditError && /already running/.test(message) && !this.stopped) {
        this.status.set(id, { state: 'queued' })
        const t = setTimeout(() => { this.timers.delete(id); this.admit(id) }, RETRY_MS)
        t.unref()
        this.timers.set(id, t)
      } else {
        this.status.set(id, { state: 'failed', error: message.slice(0, 300) })
      }
    } finally {
      const again = this.current?.again === true
      this.current = undefined
      if (again && !this.stopped) {
        this.status.set(id, { state: 'queued' })
        this.waiting.push(id)
      }
    }
  }

  /** Resolves when nothing is queued or running (tests, shutdown). */
  async idle(): Promise<void> {
    for (;;) {
      await this.pump
      if (this.waiting.length === 0 && !this.current && this.timers.size === 0) return
      await new Promise((r) => setTimeout(r, 20))
    }
  }

  /** Accepts jobs again after stop() (the app starting again in the same process). */
  start(): void {
    this.stopped = false
  }

  /** Stops the running job and drops what is waiting. */
  stop(): void {
    this.stopped = true
    for (const t of this.timers.values()) clearTimeout(t)
    this.timers.clear()
    this.waiting.length = 0
    this.current?.abort.abort()
  }
}

const queues = new WeakMap<Library, RenditionQueue>()

export function queueFor(library: Library): RenditionQueue {
  let q = queues.get(library)
  if (!q) { q = new RenditionQueue(library); queues.set(library, q) }
  return q
}
