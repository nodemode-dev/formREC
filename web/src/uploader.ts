/**
 * Sends a track's chunks to the server in order while it records. A chunk
 * that fails is retried with growing waits; the server accepts a repeat of a
 * chunk it already has, so a retry after a lost reply is harmless.
 */
export interface UploadTarget {
  chunkUrl(seq: number): string
  endUrl: string
  headers: Record<string, string>
}

export interface UploadState {
  sent: number
  bytes: number
  pending: number
  error?: string
  /** The upload gave up (the host refused a chunk, or the retries ran out): the error is final, not a retry in progress. */
  failed?: boolean
}

const RETRIES = 8
/** The first chunk holds at least this much, so it carries the whole WebM header. */
export const HEAD_BYTES = 1024
/** The longest length the server takes for a take or a track (src/model/session.ts MAX_TAKE_MS). */
export const MAX_TAKE_MS = 24 * 3_600_000
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export class ChunkUploader {
  private queue: Blob[] = []
  private seq = 0
  private bytes = 0
  private running: Promise<void> | undefined
  private error: string | undefined
  private failed = false
  private head: Blob[] = []
  private headSent = false

  private flushHead(): void {
    if (this.headSent) return
    this.headSent = true
    if (this.head.length) this.queue = [new Blob(this.head, { type: this.head[0]!.type }), ...this.queue]
    this.head = []
    this.report()
    this.kick()
  }

  constructor(private readonly target: Promise<UploadTarget>, private readonly onChange: (s: UploadState) => void = () => undefined) {}

  push(blob: Blob): void {
    if (blob.size === 0) return
    // Chrome can hand over the first moment of a recording as a blob of a byte or two; the server checks that a
    // track starts with WebM's header, so the first chunk waits until it holds at least HEAD_BYTES.
    if (!this.headSent) {
      this.head = [...this.head, blob]
      if (this.head.reduce((n, b) => n + b.size, 0) < HEAD_BYTES) return
      this.flushHead()
      return
    }
    this.queue = [...this.queue, blob]
    this.report()
    this.kick()
  }

  private kick(): void {
    if (this.running || this.queue.length === 0) return
    this.running = this.drain()
      .catch((error: unknown) => {
        this.error = (error as Error).message
        this.failed = true
        this.report()
      })
      .finally(() => {
        this.running = undefined
        if (!this.error) this.kick()
      })
  }

  state(): UploadState {
    return { sent: this.seq, bytes: this.bytes, pending: this.queue.length, ...(this.error ? { error: this.error } : {}), ...(this.failed ? { failed: true } : {}) }
  }

  /** Wait for every chunk, then tell the server the track has ended. */
  async finish(durationMs: number): Promise<void> {
    this.flushHead()
    this.kick()
    while (this.running) await this.running
    if (this.queue.length > 0) throw new Error(this.error ?? `${this.queue.length} chunks were not sent`)
    const target = await this.target
    await this.post(target.endUrl, JSON.stringify({ durationMs: Math.min(MAX_TAKE_MS, Math.round(durationMs)) }), { ...target.headers, 'Content-Type': 'application/json' })
  }

  private async drain(): Promise<void> {
    const target = await this.target
    while (this.queue.length > 0) {
      const [next, ...rest] = this.queue
      const reply = (await this.post(target.chunkUrl(this.seq), next!, target.headers)) as { next?: number; bytes?: number; skip?: boolean }
      // skip: the server already had this chunk (its reply to us was lost)
      this.seq = typeof reply.next === 'number' ? Math.max(reply.next, this.seq + (reply.skip ? 1 : 0)) : this.seq + 1
      this.bytes = typeof reply.bytes === 'number' ? reply.bytes : this.bytes + next!.size
      this.queue = rest
      this.error = undefined
      this.report()
    }
  }

  private async post(url: string, body: BodyInit, headers: Record<string, string>): Promise<unknown> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const res = await fetch(url, { method: 'POST', body, headers, credentials: 'same-origin' })
        const json = (await res.json().catch(() => ({}))) as { error?: string; next?: number; final?: boolean }
        if (res.ok) return json
        // A gap: the server has fewer chunks than we sent. They are gone from
        // here, so retrying cannot help; the track keeps what arrived.
        if (res.status === 409 && typeof json.next === 'number') {
          const expected = Number(new URL(url, location.href).searchParams.get('seq'))
          if (json.next > expected) return { next: json.next, skip: true }
          throw new Fatal(json.error ?? 'chunks are missing on the host')
        }
        if (json.final) throw new Fatal(json.error ?? res.statusText)
        if (res.status < 500 && res.status !== 409 && res.status !== 429) throw new Fatal(json.error ?? res.statusText)
        throw new Error(json.error ?? res.statusText)
      } catch (error) {
        this.error = (error as Error).message
        this.report()
        if (error instanceof Fatal || attempt >= RETRIES) throw error
        await sleep(Math.min(8000, 400 * 2 ** attempt))
      }
    }
  }

  private report(): void {
    this.onChange(this.state())
  }
}

class Fatal extends Error {}
