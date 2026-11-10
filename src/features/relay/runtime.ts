/**
 * The relay feature's live part while the app runs: the sync loop (every 30 seconds, backing off on errors up to ten
 * minutes), a debounced republish when a published recording is saved or its share changes, and taking a recording
 * down when its share stops or it leaves the library. One sync at a time; "Sync now" joins one that is running.
 */
import type { FeatureContext } from '../types.js'
import { engageStore } from '../engage/index.js'
import { shareNews } from '../share/store.js'
import { publishRecording, unpublishRecording, type RelayEnv } from './publish.js'
import { readConnection, readPublished, writeConnection } from './state.js'
import { syncOnce, type SyncResult } from './sync.js'

export const SYNC_MS = 30_000
const MAX_BACKOFF_MS = 10 * 60_000
const REPUBLISH_DELAY_MS = 2_000

export class RelayRuntime {
  private timer: NodeJS.Timeout | undefined
  private failures = 0
  private running: Promise<SyncResult> | undefined
  private queue: Promise<unknown> = Promise.resolve()
  private pending = new Map<string, NodeJS.Timeout>()
  private off: (() => void)[] = []
  private stopped = true

  constructor(readonly env: RelayEnv) {}

  get syncing(): boolean {
    return this.running !== undefined
  }

  /** The next wait: 30 seconds, doubled for each failure in a row, at most ten minutes. */
  nextDelay(): number {
    return Math.min(MAX_BACKOFF_MS, SYNC_MS * 2 ** Math.min(this.failures, 6))
  }

  syncNow(): Promise<SyncResult> {
    if (this.running) return this.running
    const run = syncOnce(this.env).then(
      (result) => {
        this.failures = 0
        return result
      },
      async (error: unknown) => {
        this.failures += 1
        const conn = await readConnection(this.env.dataDir)
        if (conn) await writeConnection(this.env.dataDir, { ...conn, lastError: { at: this.env.now().toISOString(), message: (error as Error).message.slice(0, 400) } }).catch(() => undefined)
        throw error
      },
    )
    this.running = run
    const clear = (): void => {
      if (this.running === run) this.running = undefined
    }
    run.then(clear, clear)
    return run
  }

  private schedule(): void {
    if (this.stopped) return
    this.timer = setTimeout(() => {
      void this.syncNow().catch(() => undefined).finally(() => this.schedule())
    }, this.nextDelay())
    this.timer.unref()
  }

  /** Publish again soon (saves arrive in bursts), one at a time. */
  private republishSoon(id: string): void {
    clearTimeout(this.pending.get(id))
    const t = setTimeout(() => {
      this.pending.delete(id)
      this.queue = this.queue.then(() => publishRecording(this.env, id)).then(() => undefined, () => undefined)
    }, REPUBLISH_DELAY_MS)
    t.unref()
    this.pending.set(id, t)
  }

  private unpublishNow(id: string): void {
    clearTimeout(this.pending.get(id))
    this.pending.delete(id)
    this.queue = this.queue.then(() => unpublishRecording(this.env, id)).then(() => undefined, () => undefined)
  }

  private published = async (id: string): Promise<boolean> => id in (await readPublished(this.env.dataDir)).items

  start(ctx: FeatureContext): void {
    this.stopped = false
    const onSaved = (rec: { id: string }): void => void this.published(rec.id).then((yes) => yes && this.republishSoon(rec.id))
    const onRemoved = (id: string): void => void this.published(id).then((yes) => yes && this.unpublishNow(id))
    const onShared = (dataDir: string, id: string): void => {
      if (dataDir === ctx.dataDir) void this.published(id).then((yes) => yes && this.republishSoon(id))
    }
    const onStopped = (dataDir: string, id: string): void => {
      if (dataDir === ctx.dataDir) void this.published(id).then((yes) => yes && this.unpublishNow(id))
    }
    ctx.events.on('saved', onSaved)
    ctx.events.on('removed', onRemoved)
    shareNews.on('shared', onShared)
    shareNews.on('stopped', onStopped)
    this.off = [
      () => ctx.events.off('saved', onSaved),
      () => ctx.events.off('removed', onRemoved),
      () => shareNews.off('shared', onShared),
      () => shareNews.off('stopped', onStopped),
    ]
    this.schedule()
  }

  /** Wait for queued publishes and the sync that is running (tests; shutdown, so a closing app leaves nothing writing to its folder). */
  async idle(): Promise<void> {
    await this.queue
    await this.running?.catch(() => undefined)
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.timer)
    for (const t of this.pending.values()) clearTimeout(t)
    this.pending.clear()
    for (const f of this.off) f()
    this.off = []
  }
}

const runtimes = new WeakMap<FeatureContext, RelayRuntime>()

export function runtimeFor(ctx: FeatureContext): RelayRuntime {
  let rt = runtimes.get(ctx)
  if (!rt) {
    rt = new RelayRuntime({ library: ctx.library, dataDir: ctx.dataDir, now: () => ctx.now(), engage: engageStore(ctx) })
    runtimes.set(ctx, rt)
  }
  return rt
}
