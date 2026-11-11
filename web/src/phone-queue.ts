/**
 * The phone's offline queue: every recorded chunk is also kept in IndexedDB until the computer confirms it, so a
 * dropped connection, a closed page or a killed web app loses nothing that was recorded. The page (phone.ts) and the
 * service worker (phone-sw.ts, on a background sync) share this module: `replayPending` sends what is left of each
 * track in sequence order, asking the computer how many chunks of the track it holds first, so nothing is sent twice
 * and nothing is skipped, and ends the track once everything is there. No DOM; it takes the IndexedDB factory and a
 * fetch so it runs in a page, a worker and (with a fake factory) a test.
 */
import type { ChunkSink } from './phone-upload.js'

export interface QueuedTrack {
  /** `${take}/${track}` */
  key: string
  take: string
  track: string
  kind: string
  /** Local clock, ms: when the track's recorder started and when its last chunk was recorded. */
  startedAt: number
  lastAt: number
  /** Set once the page has stopped the track: the length to end it with. */
  endMs: number | null
}

export interface QueuedChunk { key: string; seq: number; blob: Blob }

const DB_NAME = 'formrec-phone'
const TRACKS = 'tracks'
const CHUNKS = 'chunks'

function wrap<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB failed'))
  })
}

function finished(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB aborted'))
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB failed'))
  })
}

export class PhoneQueue {
  private constructor(private readonly db: IDBDatabase) {}

  static async open(factory: IDBFactory = indexedDB): Promise<PhoneQueue> {
    const request = factory.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      const db = request.result
      db.createObjectStore(TRACKS, { keyPath: 'key' })
      db.createObjectStore(CHUNKS, { keyPath: ['key', 'seq'] })
    }
    return new PhoneQueue(await wrap(request))
  }

  async register(track: Omit<QueuedTrack, 'key' | 'lastAt' | 'endMs'>): Promise<void> {
    const tx = this.db.transaction(TRACKS, 'readwrite')
    tx.objectStore(TRACKS).put({ ...track, key: `${track.take}/${track.track}`, lastAt: track.startedAt, endMs: null } satisfies QueuedTrack)
    await finished(tx)
  }

  async putChunk(take: string, track: string, seq: number, blob: Blob): Promise<void> {
    const key = `${take}/${track}`
    const tx = this.db.transaction([TRACKS, CHUNKS], 'readwrite')
    tx.objectStore(CHUNKS).put({ key, seq, blob } satisfies QueuedChunk)
    const tracks = tx.objectStore(TRACKS)
    const row = (await wrap(tracks.get(key))) as QueuedTrack | undefined
    if (row) tracks.put({ ...row, lastAt: Date.now() })
    await finished(tx)
  }

  /** The computer holds chunks 0 to count-1: free them here. */
  async dropBelow(take: string, track: string, count: number): Promise<void> {
    if (count <= 0) return
    const key = `${take}/${track}`
    const tx = this.db.transaction(CHUNKS, 'readwrite')
    tx.objectStore(CHUNKS).delete(IDBKeyRange.bound([key, 0], [key, count - 1]))
    await finished(tx)
  }

  async markEnd(take: string, track: string, endMs: number): Promise<void> {
    const key = `${take}/${track}`
    const tx = this.db.transaction(TRACKS, 'readwrite')
    const store = tx.objectStore(TRACKS)
    const row = (await wrap(store.get(key))) as QueuedTrack | undefined
    if (row) store.put({ ...row, endMs })
    await finished(tx)
  }

  async forget(take: string, track: string): Promise<void> {
    const key = `${take}/${track}`
    const tx = this.db.transaction([TRACKS, CHUNKS], 'readwrite')
    tx.objectStore(TRACKS).delete(key)
    tx.objectStore(CHUNKS).delete(IDBKeyRange.bound([key, 0], [key, Number.MAX_SAFE_INTEGER]))
    await finished(tx)
  }

  async tracks(): Promise<QueuedTrack[]> {
    const rows = (await wrap(this.db.transaction(TRACKS).objectStore(TRACKS).getAll())) as QueuedTrack[]
    return rows.sort((a, b) => a.startedAt - b.startedAt)
  }

  /** The chunks still held for a track, in sequence order. */
  async chunks(take: string, track: string): Promise<QueuedChunk[]> {
    const key = `${take}/${track}`
    const rows = (await wrap(this.db.transaction(CHUNKS).objectStore(CHUNKS).getAll(IDBKeyRange.bound([key, 0], [key, Number.MAX_SAFE_INTEGER])))) as QueuedChunk[]
    return rows.sort((a, b) => a.seq - b.seq)
  }

  /** How many chunks wait across all tracks (for the page's status line and the tests). */
  async waiting(): Promise<number> {
    return wrap(this.db.transaction(CHUNKS).objectStore(CHUNKS).count())
  }

  close(): void {
    this.db.close()
  }
}

/** The sink a ResumableUpload writes through: chunks are queued as they are recorded and freed as they are confirmed. */
export function queueSink(queue: PhoneQueue, take: string, track: Promise<string>): ChunkSink {
  let chain: Promise<unknown> = Promise.resolve()
  const later = (work: (id: string) => Promise<void>): void => {
    chain = chain.catch(() => undefined).then(async () => work(await track)).catch(() => undefined)
  }
  return {
    put: (seq, blob) => later((id) => queue.putChunk(take, id, seq, blob)),
    confirmed: (count) => later((id) => queue.dropBelow(take, id, count)),
    ending: (durationMs) => later((id) => queue.markEnd(take, id, durationMs)),
    done: () => later((id) => queue.forget(take, id)),
  }
}

export interface ReplayOptions {
  fetcher?: typeof fetch
  /** Takes this page is recording right now: their own uploader sends them. */
  skipTakes?: readonly string[]
  /** End a track that was never stopped (the page was killed) with the time its last chunk was recorded. */
  endInterrupted?: boolean
  api?: string
}

export interface ReplayReport {
  /** Every chunk sent, in the order it was sent. */
  sent: { take: string; track: string; seq: number }[]
  ended: string[]
  /** Tracks whose take the computer no longer has. */
  gone: string[]
  /** True when everything queued is on the computer; false when the network stopped the replay. */
  complete: boolean
}

/** Send what the queue holds, track by track in the order the tracks started, each in sequence order. */
export async function replayPending(queue: PhoneQueue, options: ReplayOptions = {}): Promise<ReplayReport> {
  const doFetch = options.fetcher ?? fetch.bind(globalThis)
  const api = options.api ?? '/phone/api'
  const report: ReplayReport = { sent: [], ended: [], gone: [], complete: true }
  for (const row of await queue.tracks()) {
    if (options.skipTakes?.includes(row.take)) continue
    const base = `${api}/takes/${encodeURIComponent(row.take)}`
    try {
      const status = await doFetch(base, { credentials: 'same-origin' })
      if (status.status === 404 || status.status === 401) {
        if (status.status === 404) {
          await queue.forget(row.take, row.track)
          report.gone.push(row.key)
        } else report.complete = false
        continue
      }
      if (!status.ok) { report.complete = false; continue }
      const body = (await status.json()) as { tracks: { id: string; chunks: number; ended: boolean }[] }
      const held = body.tracks.find((t) => t.id === row.track)
      let next = held?.chunks ?? 0
      await queue.dropBelow(row.take, row.track, next)
      for (const chunk of await queue.chunks(row.take, row.track)) {
        if (chunk.seq !== next) break
        const reply = await doFetch(`${base}/tracks/${encodeURIComponent(row.track)}/chunks?seq=${chunk.seq}`, { method: 'POST', body: chunk.blob, credentials: 'same-origin' })
        const answer = (await reply.json().catch(() => ({}))) as { next?: number; final?: boolean }
        if (!reply.ok) {
          if (answer.final) await queue.forget(row.take, row.track)
          else report.complete = false
          break
        }
        report.sent.push({ take: row.take, track: row.track, seq: chunk.seq })
        next = typeof answer.next === 'number' && answer.next > 0 ? answer.next : chunk.seq + 1
        await queue.dropBelow(row.take, row.track, next)
      }
      if ((await queue.chunks(row.take, row.track)).length > 0) { report.complete = false; continue }
      const endMs = row.endMs ?? (options.endInterrupted ? Math.max(0, row.lastAt - row.startedAt) : null)
      if (endMs === null) continue
      if (held?.ended) { await queue.forget(row.take, row.track); continue }
      const ended = await doFetch(`${base}/tracks/${encodeURIComponent(row.track)}/end`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ durationMs: Math.round(endMs) }) })
      if (ended.ok || ended.status === 409) {
        report.ended.push(row.key)
        await queue.forget(row.take, row.track)
      } else report.complete = false
    } catch {
      report.complete = false
      break
    }
  }
  return report
}
