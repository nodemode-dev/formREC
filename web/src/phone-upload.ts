/**
 * The phone's chunked upload, made to survive a dropped connection: every chunk stays on the phone until the computer
 * confirms it, sending retries without a limit while the page is open (waits grow to MAX_WAIT_MS, and end early when
 * the network comes back), and after any failure the phone asks the computer how many chunks of this track it already
 * holds and resumes from there, so nothing is sent twice and nothing is skipped. No DOM: the tests drive it in Node.
 */

export type SendResult = { next: number } | { failed: string; retry: boolean; next?: number }

export interface ChunkTransport {
  /** POST chunk seq; resolve with the server's count of stored chunks, or why it failed. Throwing means the network. */
  send(seq: number, blob: Blob): Promise<SendResult>
  /** How many chunks of this track the computer holds now. Throwing means the network. */
  stored(): Promise<number>
  /** Tell the computer the track has ended. Throwing means the network. */
  end(durationMs: number): Promise<SendResult>
}

/** Where recorded chunks are also kept until the computer has them (phone-queue.ts): survives a closed page. */
export interface ChunkSink {
  put(seq: number, blob: Blob): void
  /** The computer holds chunks 0 to count-1. */
  confirmed(count: number): void
  /** The track has been stopped; this is its length. */
  ending(durationMs: number): void
  /** The computer has the whole track and its end. */
  done(): void
}

export interface UploadProgress {
  /** Chunks the computer confirmed. */
  confirmed: number
  /** Chunks recorded but not confirmed yet. */
  waiting: number
  bytes: number
  /** The last send failed for the network; it is being retried. */
  offline: boolean
  error?: string
  ended: boolean
}

export const MAX_WAIT_MS = 5000
/** The first chunk holds at least this much, so it carries the whole WebM header (the web studio's HEAD_BYTES). */
export const FIRST_CHUNK_BYTES = 1024
const realSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })

export class ResumableUpload {
  /** Recorded chunks by seq; a confirmed chunk's slot is emptied so the phone's memory is given back. */
  private chunks: (Blob | undefined)[] = []
  private confirmed = 0
  private bytes = 0
  private offline = false
  private error: string | undefined
  private fatal = false
  private head: Blob[] = []
  private ended = false
  private running: Promise<void> | undefined
  private wakeUp = new AbortController()

  constructor(
    private readonly transport: ChunkTransport,
    private readonly onChange: (p: UploadProgress) => void = () => undefined,
    private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void> = realSleep,
    private readonly sink?: ChunkSink,
    /** How much the first chunk holds before it is sent; the default carries a whole WebM header. */
    private readonly firstChunkBytes: number = FIRST_CHUNK_BYTES,
  ) {}

  progress(): UploadProgress {
    return { confirmed: this.confirmed, waiting: this.chunks.length - this.confirmed, bytes: this.bytes, offline: this.offline, ended: this.ended, ...(this.error ? { error: this.error } : {}) }
  }

  push(blob: Blob): void {
    if (blob.size === 0 || this.fatal) return
    // Chrome can hand over the first moment of a recording as a blob of a byte or two, and the computer refuses a track
    // whose first chunk does not start with WebM's header: the first chunk waits until it holds FIRST_CHUNK_BYTES.
    if (this.chunks.length === 0) {
      this.head.push(blob)
      if (this.head.reduce((n, b) => n + b.size, 0) < this.firstChunkBytes) return
      this.releaseHead()
      return
    }
    this.add(blob)
  }

  private releaseHead(): void {
    const parts = this.head
    this.head = []
    if (parts.length > 0) this.add(parts.length === 1 ? parts[0]! : new Blob(parts, { type: parts[0]!.type }))
  }

  private add(blob: Blob): void {
    this.chunks.push(blob)
    this.sink?.put(this.chunks.length - 1, blob)
    this.report()
    this.kick()
  }

  /** The network is back (the browser's online event): stop waiting and try now. */
  wake(): void {
    this.wakeUp.abort()
    this.wakeUp = new AbortController()
    this.kick()
  }

  /** Wait until every chunk is confirmed, then end the track. Retries as long as it takes. */
  async finish(durationMs: number): Promise<void> {
    this.releaseHead()
    this.sink?.ending(durationMs)
    this.kick()
    while (this.running) await this.running
    if (this.fatal) throw new Error(this.error ?? 'the upload stopped')
    for (let attempt = 0; !this.ended; attempt += 1) {
      try {
        const reply = await this.transport.end(durationMs)
        if ('failed' in reply && !reply.retry) throw new Fatal(reply.failed)
        if ('failed' in reply) throw new Error(reply.failed)
        this.ended = true
        this.offline = false
        this.error = undefined
        this.sink?.done()
      } catch (error) {
        if (error instanceof Fatal) {
          this.error = error.message
          this.report()
          throw error
        }
        await this.wait(attempt, (error as Error).message)
      }
    }
    this.report()
  }

  private kick(): void {
    if (this.running || this.fatal || this.confirmed >= this.chunks.length) return
    this.running = this.drain().finally(() => {
      this.running = undefined
      if (!this.fatal && this.confirmed < this.chunks.length) this.kick()
    })
  }

  private async drain(): Promise<void> {
    let attempt = 0
    let resync = false
    while (this.confirmed < this.chunks.length && !this.fatal) {
      try {
        if (resync) {
          this.accept(await this.transport.stored())
          resync = false
          if (this.confirmed >= this.chunks.length) break
        }
        const seq = this.confirmed
        const blob = this.chunks[seq]
        if (!blob) throw new Fatal(`chunk ${seq} is no longer on this phone`)
        const reply = await this.transport.send(seq, blob)
        if ('failed' in reply) {
          if (typeof reply.next === 'number' && reply.next !== seq) {
            // Out of step (a reply was lost, or the page sent ahead): the computer's count wins when it is ahead.
            if (reply.next > seq) this.accept(reply.next)
            else throw new Fatal(`the computer is missing chunks before ${seq}`)
            continue
          }
          if (!reply.retry) throw new Fatal(reply.failed)
          throw new Error(reply.failed)
        }
        this.accept(reply.next)
        attempt = 0
      } catch (error) {
        if (error instanceof Fatal) {
          this.fatal = true
          this.error = error.message
          this.report()
          return
        }
        resync = true
        await this.wait(attempt, (error as Error).message)
        attempt += 1
      }
    }
  }

  /** The computer holds `next` chunks: free those and move on. */
  private accept(next: number): void {
    const upTo = Math.min(next, this.chunks.length)
    for (let i = this.confirmed; i < upTo; i += 1) {
      this.bytes += this.chunks[i]?.size ?? 0
      this.chunks[i] = undefined
    }
    const before = this.confirmed
    this.confirmed = Math.max(this.confirmed, upTo)
    if (this.confirmed > before) this.sink?.confirmed(this.confirmed)
    this.offline = false
    this.error = undefined
    this.report()
  }

  private async wait(attempt: number, message: string): Promise<void> {
    this.offline = true
    this.error = message
    this.report()
    await this.sleep(Math.min(MAX_WAIT_MS, 300 * 2 ** attempt), this.wakeUp.signal)
  }

  private report(): void {
    this.onChange(this.progress())
  }
}

class Fatal extends Error {}

/** A phone's capabilities, from what its browser offers. Screen recording needs getDisplayMedia (Android Chrome, not iOS). */
export function phoneAbilities(nav: { mediaDevices?: { getDisplayMedia?: unknown; getUserMedia?: unknown } }, recorder: { isTypeSupported?(m: string): boolean } | undefined): { camera: boolean; screen: boolean; webm: boolean } {
  const webm = Boolean(recorder?.isTypeSupported?.('video/webm') || recorder?.isTypeSupported?.('audio/webm'))
  return { camera: typeof nav.mediaDevices?.getUserMedia === 'function', screen: typeof nav.mediaDevices?.getDisplayMedia === 'function', webm }
}

/** The pairing code a QR link carries in its fragment (#pair=123456), never sent to the server by the browser. */
export function codeFromHash(hash: string): string {
  const match = /(?:^#|&)pair=(\d{6})(?:&|$)/.exec(hash)
  return match ? match[1]! : ''
}

/** 1:05, 12:00, 1:02:03 */
export function timer(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const hh = Math.floor(s / 3600)
  const mm = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return hh > 0 ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`
}
