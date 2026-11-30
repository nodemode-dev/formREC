/**
 * The high-quality capture path. Playwright's recordVideo writes a low-bitrate VP8 file at the viewport's CSS size.
 * This path asks Chromium for the page's own frames over CDP (Page.startScreencast, JPEG at quality 92, at device
 * pixels, so a deviceScaleFactor of 2 gives a 2x video), repeats the latest frame on a fixed clock so time in the
 * video is wall time, and pipes the frames into FFmpeg, which writes VP9 WebM at a constant quality. It follows the
 * current tab: when the runner switches tabs the frames come from the new one.
 *
 * FFmpeg is found at run time (FORMREC_FFMPEG or the PATH); without it the runner uses the standard path.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import type { CDPSession, Page } from 'playwright'
import { ffmpegPath } from '../studio/remux.js'

export const DEFAULT_FPS = 25
export const JPEG_QUALITY = 92
/**
 * VP9 constant quality; lower is better and larger. Measured on a text-heavy page (docs/parity/runner.md): 24 matches
 * Playwright's video at 1x in SSIM with a smaller file, and at deviceScaleFactor 2 is the only path with 2x detail.
 */
export const VP9_CRF = 24

let ffmpegChecked: { path: string; ok: boolean } | undefined

/** Whether FFmpeg with libvpx-vp9 can be run. Checked once per path. */
export function ffmpegAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  const bin = ffmpegPath(env)
  if (ffmpegChecked?.path === bin) return ffmpegChecked.ok
  const probe = spawnSync(bin, ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 30_000 })
  const ok = probe.status === 0 && /libvpx-vp9/.test(probe.stdout)
  ffmpegChecked = { path: bin, ok }
  return ok
}

/**
 * What Chromium says about a screencast frame (Page.ScreencastFrameMetadata): the size it was drawn at, in CSS pixels,
 * and when it was drawn, in seconds since the epoch.
 */
export interface FrameMeta {
  deviceWidth?: number
  deviceHeight?: number
  timestamp?: number
}

/** How far around a held span a frame's own time may be and still count as drawn in it (the two clocks differ a little). */
export const HOLD_SLACK_MS = 100

/**
 * Whether a frame was drawn while the capture was held (Screencast.during): its own timestamp inside a held span, with
 * HOLD_SLACK_MS on either side. A frame can arrive well after it was drawn under load, so its arrival time is not enough.
 */
export function drawnWhileHeld(meta: FrameMeta, held: readonly { from: number; until: number }[]): boolean {
  if (meta.timestamp === undefined) return false
  const at = meta.timestamp * 1000
  return held.some((h) => at >= h.from - HOLD_SLACK_MS && at <= h.until + HOLD_SLACK_MS)
}

/**
 * Whether a screencast frame shows the page as the viewer sees it. A clipped screenshot (the walkthrough baseline's
 * page.screenshot({ clip })) makes Chromium draw just the clip for a moment, and the screencast sends that frame too, at
 * the clip's size; written into the video it is a zoomed flash that reads as a page change. Such a frame is left out.
 * Without a fixed viewport (or a size in the metadata) every frame is kept.
 */
export function isPageFrame(meta: FrameMeta, viewport: { width: number; height: number } | null): boolean {
  if (!viewport || meta.deviceWidth === undefined || meta.deviceHeight === undefined) return true
  return Math.abs(meta.deviceWidth - viewport.width) < 1 && Math.abs(meta.deviceHeight - viewport.height) < 1
}

export interface ScreencastOptions {
  file: string
  /** Output size in device pixels; made even. */
  width: number
  height: number
  fps?: number
  ffmpeg?: string
}

export class Screencast {
  private ffmpeg: ChildProcess
  private exit: Promise<number | null>
  private latest: Buffer | undefined
  private written = 0
  private t0 = Date.now()
  private timer: NodeJS.Timeout
  private session: CDPSession | undefined
  private stderr = ''
  /** Spans (Date.now()) in which the page was drawn for something other than the viewer, and how many are open. */
  private held: { from: number; until: number }[] = []
  private holding = 0
  readonly fps: number
  readonly width: number
  readonly height: number

  constructor(opts: ScreencastOptions) {
    this.fps = opts.fps ?? DEFAULT_FPS
    this.width = opts.width + (opts.width % 2)
    this.height = opts.height + (opts.height % 2)
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'image2pipe', '-framerate', String(this.fps), '-c:v', 'mjpeg', '-i', 'pipe:0',
      '-vf', `scale=${this.width}:${this.height}:flags=lanczos,format=yuv420p`,
      '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', String(VP9_CRF),
      '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1',
      '-g', String(this.fps * 4),
      '-an', opts.file,
    ]
    // Only a local output file and frames on stdin: nothing the toured page controls reaches FFmpeg's arguments.
    this.ffmpeg = spawn(opts.ffmpeg ?? ffmpegPath(), args, { stdio: ['pipe', 'ignore', 'pipe'] })
    this.ffmpeg.stderr?.on('data', (d: Buffer) => {
      if (this.stderr.length < 4000) this.stderr += d.toString()
    })
    this.ffmpeg.stdin?.on('error', () => undefined)
    this.exit = new Promise((resolve) => {
      this.ffmpeg.on('close', (code) => resolve(code))
      this.ffmpeg.on('error', () => resolve(-1))
    })
    this.timer = setInterval(() => this.pump(), Math.round(1000 / this.fps / 2))
  }

  /** Start (or move) the capture to this page. */
  async follow(page: Page): Promise<void> {
    const previous = this.session
    this.session = undefined
    if (previous) await previous.send('Page.stopScreencast').catch(() => undefined)
    if (previous) await previous.detach().catch(() => undefined)
    const session = await page.context().newCDPSession(page)
    session.on('Page.screencastFrame', (frame) => {
      const shown = this.holding === 0 && isPageFrame(frame.metadata, page.viewportSize()) && !drawnWhileHeld(frame.metadata, this.held)
      if (this.session === session && shown) this.latest = Buffer.from(frame.data, 'base64')
      session.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => undefined)
    })
    this.session = session
    await session.send('Page.startScreencast', {
      format: 'jpeg',
      quality: JPEG_QUALITY,
      maxWidth: this.width,
      maxHeight: this.height,
      everyNthFrame: 1,
    })
  }

  /**
   * Run work that makes Chromium draw the page for something other than the viewer (a clipped screenshot), keeping
   * the frames drawn meanwhile out of the video: the last frame before it is repeated instead. Not every such frame
   * says so by its size (isPageFrame), so the span is held by time as well.
   */
  async during<T>(work: () => Promise<T>): Promise<T> {
    const span = { from: Date.now(), until: Infinity }
    this.held = [...this.held.filter((h) => h.until > span.from - 10_000), span]
    this.holding += 1
    try {
      return await work()
    } finally {
      this.holding -= 1
      this.held = this.held.map((h) => (h === span ? { ...h, until: Date.now() } : h))
    }
  }

  /** Write as many frames as the clock says are due, repeating the latest. */
  private pump(): void {
    if (!this.latest) return
    const due = Math.floor(((Date.now() - this.t0) * this.fps) / 1000)
    const stdin = this.ffmpeg.stdin
    if (!stdin || stdin.destroyed) return
    while (this.written < due) {
      stdin.write(this.latest)
      this.written += 1
    }
  }

  /** The time origin of the video: frames before the first one arrives repeat it. */
  get startedAt(): number {
    return this.t0
  }

  /** Stop and wait for FFmpeg; throws when it failed or never got a frame. */
  async stop(): Promise<{ frames: number }> {
    this.pump()
    clearInterval(this.timer)
    if (this.session) {
      await this.session.send('Page.stopScreencast').catch(() => undefined)
      await this.session.detach().catch(() => undefined)
    }
    this.session = undefined
    const frames = this.written
    this.ffmpeg.stdin?.end()
    const code = await this.exit
    if (frames === 0) throw new Error('the high-quality capture got no frames from the page')
    if (code !== 0) throw new Error(`FFmpeg could not encode the video: ${this.stderr.trim().split('\n')[0] ?? code}`)
    return { frames }
  }

  /** Stop without a result (on failure). */
  async abort(): Promise<void> {
    clearInterval(this.timer)
    await this.session?.detach().catch(() => undefined)
    this.ffmpeg.kill('SIGKILL')
    await this.exit
  }
}
