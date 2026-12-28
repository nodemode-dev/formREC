/**
 * Opening sources and recording each one to its own track. The microphone is
 * opened with the constraints the studio's sound preset gives (voice-master.ts
 * micConstraints): Effects' own echo cancellation, noise suppression and gain
 * switches for Standard, every one of them off for Voice master.
 */
import { ChunkUploader, type UploadState, type UploadTarget } from './uploader.js'

export type Kind = 'screen' | 'camera' | 'mic'
export type Sources = Partial<Record<Kind, MediaStream>>

export const CHUNK_MS = 2000
/** WebM first wherever it is supported; WebKit (Safari, the Linux and macOS desktop webviews) records only MP4, which the server takes as it is. */
export const VIDEO_MIME = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4']
export const AUDIO_MIME = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4']

export function pickMime(kind: Kind, supported: (mime: string) => boolean = (m) => MediaRecorder.isTypeSupported(m)): string {
  const list = kind === 'mic' ? AUDIO_MIME : VIDEO_MIME
  return list.find(supported) ?? (kind === 'mic' ? 'audio/webm' : 'video/webm')
}

export async function listDevices(): Promise<{ cameras: MediaDeviceInfo[]; mics: MediaDeviceInfo[] }> {
  const all = await navigator.mediaDevices.enumerateDevices()
  return { cameras: all.filter((d) => d.kind === 'videoinput'), mics: all.filter((d) => d.kind === 'audioinput') }
}

export interface Want {
  screen?: boolean
  camera?: boolean
  mic?: boolean
  cameraId?: string
  micId?: string
  /** The quality preset's camera constraints (studio-logic.ts cameraConstraints), device included. */
  cameraConstraints?: MediaTrackConstraints
  /** The sound preset's microphone constraints (voice-master.ts micConstraints), device included. */
  micConstraints?: MediaTrackConstraints
}

export async function openSources(want: Want): Promise<Sources> {
  const opened: MediaStream[] = []
  try {
    const sources: Sources = {}
    if (want.screen) {
      sources.screen = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false })
      opened.push(sources.screen)
    }
    if (want.camera) {
      sources.camera = await navigator.mediaDevices.getUserMedia({
        video: want.cameraConstraints ?? { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 }, ...(want.cameraId ? { deviceId: { exact: want.cameraId } } : {}) },
      })
      opened.push(sources.camera)
    }
    if (want.mic) {
      sources.mic = await navigator.mediaDevices.getUserMedia({
        audio: want.micConstraints ?? { echoCancellation: true, noiseSuppression: false, autoGainControl: false, channelCount: 1, ...(want.micId ? { deviceId: { exact: want.micId } } : {}) },
      })
      opened.push(sources.mic)
    }
    return sources
  } catch (error) {
    stopSources(opened)
    throw error
  }
}

/**
 * The screen, a window or a tab (getDisplayMedia with the studio's hints, studio-logic.ts displayOptions), split into
 * its picture and, when the person shared it, the computer's sound as a stream of its own (R1-29).
 */
export async function openDisplay(options: Record<string, unknown>): Promise<{ video: MediaStream; audio?: MediaStream }> {
  const shared = await navigator.mediaDevices.getDisplayMedia(options as DisplayMediaStreamOptions)
  const audio = shared.getAudioTracks()
  const video = new MediaStream(shared.getVideoTracks())
  return audio.length ? { video, audio: new MediaStream(audio) } : { video }
}

export function stopSources(streams: Iterable<MediaStream | undefined>): void {
  for (const s of streams) s?.getTracks().forEach((t) => t.stop())
}

/** Records one source and uploads it in chunks as it goes. */
export class TrackRecorder {
  readonly uploader: ChunkUploader
  private readonly recorder: MediaRecorder
  private startedAt = 0
  private pausedAt = 0
  private pausedMs = 0
  private endedAt = 0
  private stopped: Promise<void>

  /** register is called once the first sample is taken, with that moment in local ms. */
  constructor(
    readonly kind: Kind,
    stream: MediaStream,
    register: (startedAtLocal: number, mime: string, nonce: string) => Promise<UploadTarget>,
    onState: (s: UploadState) => void,
    /** The quality preset's video bitrate (R1-39); 6 Mb/s when not given. */
    videoBits = 6_000_000,
  ) {
    const mime = pickMime(kind)
    this.recorder = new MediaRecorder(stream, { mimeType: mime, ...(kind === 'mic' ? { audioBitsPerSecond: 192_000 } : { videoBitsPerSecond: videoBits }) })
    let settle: (t: Promise<UploadTarget>) => void = () => undefined
    const target = new Promise<UploadTarget>((resolve, reject) => { settle = (t) => void t.then(resolve, reject) })
    target.catch(() => undefined) // reported through the uploader's state
    this.uploader = new ChunkUploader(target, onState)
    this.recorder.addEventListener('start', () => {
      this.startedAt = Date.now()
      const nonce = crypto.randomUUID().replace(/-/g, '')
      settle(withRetries(() => register(this.startedAt, mime, nonce)))
    }, { once: true })
    this.recorder.addEventListener('dataavailable', (e) => this.uploader.push(e.data))
    // Also when the source goes away by itself: the track is as long as what it recorded until then.
    this.stopped = new Promise((resolve) => this.recorder.addEventListener('stop', () => { this.endedAt = this.pausedAt || Date.now(); resolve() }, { once: true }))
  }

  start(): void {
    this.recorder.start(CHUNK_MS)
  }

  pause(): void {
    if (this.recorder.state !== 'recording') return
    this.recorder.pause()
    this.pausedAt = Date.now()
  }

  resume(): void {
    if (this.recorder.state !== 'paused') return
    this.recorder.resume()
    this.pausedMs += Date.now() - this.pausedAt
    this.pausedAt = 0
  }

  /** Stop, send what is left and end the track; resolves with the recorded length. */
  async stop(): Promise<number> {
    if (this.recorder.state !== 'inactive') this.recorder.stop()
    await this.stopped
    const durationMs = this.startedAt ? this.endedAt - this.startedAt - this.pausedMs : 0
    await this.uploader.finish(durationMs)
    return durationMs
  }
}

/** Try again a few times with growing waits: one network blip must not lose a track. */
export async function withRetries<T>(work: () => Promise<T>, tries = 5): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work()
    } catch (error) {
      if (attempt >= tries) throw error
      await new Promise((r) => setTimeout(r, 300 * 2 ** attempt))
    }
  }
}

/** Offset between the server's clock and this one, from a reply carrying `now`. */
export function clockOffset(serverNow: number, sentAt: number, receivedAt: number): number {
  return serverNow - (sentAt + receivedAt) / 2
}
