/**
 * The live link's player engine: HLS with fragmented MP4 segments, played through Media Source with no library. The
 * playlist is read every half second; the init segment is appended once and the segments in order into one source
 * buffer in "sequence" mode (so the pauses and restarts of the feed, which jump the segments' own clock, play on without a
 * gap or a stall); the viewer joins two segments from the live edge and is moved back to it if the buffer grows past a
 * few seconds. Where Media Source is not offered (iPhone) or cannot play the codecs, the browser's own HLS is used.
 * The parsing is pure (exported, tested in Node); the loader is the only part that touches the page.
 */

export interface Segment {
  uri: string
  seq: number
  durationS: number
}

export interface Playlist {
  /** The init segment (EXT-X-MAP). */
  map?: string
  targetS: number
  firstSeq: number
  segments: Segment[]
  ended: boolean
}

/** Read an HLS media playlist: the init segment, the segments with their sequence numbers, the end tag. */
export function parsePlaylist(text: string): Playlist {
  const out: Playlist = { targetS: 2, firstSeq: 0, segments: [], ended: false }
  let seq = 0
  let duration = 0
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '') continue
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) { seq = Number(line.slice(22)) || 0; out.firstSeq = seq }
    else if (line.startsWith('#EXT-X-TARGETDURATION:')) out.targetS = Number(line.slice(22)) || 2
    else if (line.startsWith('#EXT-X-MAP:')) out.map = /URI="([^"]+)"/.exec(line)?.[1]
    else if (line.startsWith('#EXTINF:')) duration = Number.parseFloat(line.slice(8)) || 0
    else if (line.startsWith('#EXT-X-ENDLIST')) out.ended = true
    else if (!line.startsWith('#')) {
      out.segments.push({ uri: line, seq, durationS: duration })
      seq += 1
      duration = 0
    }
  }
  return out
}

/** The segments to fetch next: after `last`, or (first time, or after falling off the window) the last `join` of them. */
export function pickSegments(playlist: Playlist, last: number | undefined, join = 2): Segment[] {
  const all = playlist.segments
  if (all.length === 0) return []
  if (last === undefined || last + 1 < all[0]!.seq) return all.slice(-join)
  return all.filter((s) => s.seq > last)
}

const find = (bytes: Uint8Array, tag: string): number => {
  const t = [...tag].map((c) => c.charCodeAt(0))
  for (let i = 0; i + 4 <= bytes.length; i += 1) if (bytes[i] === t[0] && bytes[i + 1] === t[1] && bytes[i + 2] === t[2] && bytes[i + 3] === t[3]) return i
  return -1
}

/** The codecs string of an init segment: avc1 from the avcC box's profile, compatibility and level, mp4a.40.2 when it has audio. */
export function codecsOf(init: Uint8Array): string {
  const codecs: string[] = []
  const avc = find(init, 'avcC')
  if (avc >= 0 && avc + 8 <= init.length) {
    const hex = (n: number): string => n.toString(16).padStart(2, '0')
    codecs.push(`avc1.${hex(init[avc + 5]!)}${hex(init[avc + 6]!)}${hex(init[avc + 7]!)}`)
  }
  if (find(init, 'mp4a') >= 0) codecs.push('mp4a.40.2')
  return codecs.join(',')
}

export type LoaderState = 'connecting' | 'playing' | 'failed' | 'unsupported'

export interface LoaderHooks {
  state(s: LoaderState): void
  /** The viewer is behind the live edge by more than a moment. */
  behind(behind: boolean): void
}

/** A viewer further than this behind the newest picture is moved back to it. */
const MAX_LAG_S = 6
/** And placed this far behind it. */
const EDGE_S = 1.5
const BEHIND_S = 4
const POLL_MS = 500

const sleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms)
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
})

export class LiveLoader {
  private sb: SourceBuffer | undefined
  private last: number | undefined

  constructor(private readonly video: HTMLVideoElement, private readonly base: string, private readonly hooks: LoaderHooks, private readonly signal: AbortSignal) {}

  /** Jump to the newest picture. */
  goLive(): void {
    const end = this.bufferedEnd()
    if (end > 0) this.video.currentTime = Math.max(0, end - EDGE_S)
    void this.video.play().catch(() => undefined)
  }

  private bufferedEnd(): number {
    const b = this.video.buffered
    return b.length > 0 ? b.end(b.length - 1) : 0
  }

  async start(): Promise<void> {
    this.hooks.state('connecting')
    // Neither H.264 in Media Source nor the browser's own HLS: nothing to wait for.
    if (!this.h264InMediaSource() && !this.nativeHls()) { this.hooks.state('unsupported'); return }
    if ('MediaSource' in window) {
      try {
        await this.viaMediaSource()
        return
      } catch (error) {
        if (this.signal.aborted) return
        if (!(error instanceof Unsupported)) { this.hooks.state('failed'); return }
      }
    }
    this.native()
  }

  /** The browser plays the playlist itself (Safari). */
  private native(): void {
    if (!this.nativeHls()) { this.hooks.state('unsupported'); return }
    this.video.src = `${this.base}index.m3u8`
    void this.video.play().catch(() => undefined)
    this.video.addEventListener('playing', () => this.hooks.state('playing'), { once: true })
  }

  private h264InMediaSource(): boolean {
    return 'MediaSource' in window && MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E"')
  }

  private nativeHls(): boolean {
    return this.video.canPlayType('application/vnd.apple.mpegurl') !== ''
  }

  private async get(name: string): Promise<Response | undefined> {
    try {
      const res = await fetch(`${this.base}${name}`, { cache: 'no-store', signal: this.signal })
      return res.ok ? res : undefined
    } catch {
      return undefined
    }
  }

  private append(data: Uint8Array): Promise<void> {
    const sb = this.sb!
    return new Promise<void>((resolve, reject) => {
      const done = (): void => { sb.removeEventListener('updateend', done); sb.removeEventListener('error', failed); resolve() }
      const failed = (): void => { sb.removeEventListener('updateend', done); sb.removeEventListener('error', failed); reject(new Error('append failed')) }
      sb.addEventListener('updateend', done)
      sb.addEventListener('error', failed)
      try {
        sb.appendBuffer(data as BufferSource)
      } catch (error) {
        sb.removeEventListener('updateend', done)
        sb.removeEventListener('error', failed)
        reject(error)
      }
    })
  }

  private async trim(): Promise<void> {
    const sb = this.sb
    if (!sb || sb.updating || sb.buffered.length === 0) return
    const upto = this.video.currentTime - 10
    if (upto > sb.buffered.start(0) + 1) {
      await new Promise<void>((resolve) => { sb.addEventListener('updateend', () => resolve(), { once: true }); try { sb.remove(0, upto) } catch { resolve() } })
    }
  }

  private async viaMediaSource(): Promise<void> {
    const ms = new MediaSource()
    this.video.src = URL.createObjectURL(ms)
    await new Promise<void>((resolve) => ms.addEventListener('sourceopen', () => resolve(), { once: true }))
    let started = false
    while (!this.signal.aborted) {
      const list = await this.get('index.m3u8')
      const playlist = list ? parsePlaylist(await list.text()) : undefined
      if (!playlist || playlist.segments.length === 0) { await sleep(POLL_MS * 2, this.signal); continue }
      if (!this.sb) {
        const init = playlist.map ? await this.get(playlist.map) : undefined
        if (!init) { await sleep(POLL_MS, this.signal); continue }
        const bytes = new Uint8Array(await init.arrayBuffer())
        const mime = `video/mp4; codecs="${codecsOf(bytes)}"`
        if (!MediaSource.isTypeSupported(mime)) throw new Unsupported(mime)
        this.sb = ms.addSourceBuffer(mime)
        this.sb.mode = 'sequence'
        await this.append(bytes)
      }
      for (const segment of pickSegments(playlist, this.last)) {
        const res = await this.get(segment.uri)
        if (!res) break
        const data = new Uint8Array(await res.arrayBuffer())
        try {
          await this.append(data)
        } catch (error) {
          if ((error as DOMException).name !== 'QuotaExceededError') throw error
          await this.trim()
          await this.append(data)
        }
        this.last = segment.seq
        if (!started) {
          started = true
          void this.video.play().catch(() => undefined)
          this.hooks.state('playing')
        }
      }
      this.keepNearEdge()
      await this.trim()
      await sleep(POLL_MS, this.signal)
    }
  }

  private keepNearEdge(): void {
    const end = this.bufferedEnd()
    if (end === 0) return
    const lag = end - this.video.currentTime
    if (lag > MAX_LAG_S && !this.video.paused) this.video.currentTime = Math.max(0, end - EDGE_S - 1)
    this.hooks.behind(lag > BEHIND_S)
  }
}

class Unsupported extends Error {}
