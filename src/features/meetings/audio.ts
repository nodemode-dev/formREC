/**
 * The sound of a meeting page for the notetaker. The runner's screencast (src/runner/capture.ts) is picture only, so the
 * page gets a small script (added to every frame before the page's own) that mixes whatever the page plays into one
 * MediaRecorder: every <audio> and <video> element that carries sound (captureStream) and every remote WebRTC audio track
 * (a wrapped RTCPeerConnection). Chunks come back through a binding, are written to files here, and `mux` joins them with
 * the picture into the recording's video.webm (VP9 copied, Opus audio, started where the picture started).
 * The notetaker never opens a microphone or camera: the page cannot hear or see anything from this computer.
 */
import { appendFile, mkdir, rm, stat } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { ffmpegPath } from '../../studio/remux.js'

export const AUDIO_BINDING = 'formrecAudio'

/** Runs in the meeting page. Plain function source, no module syntax. */
export const AUDIO_SCRIPT = `(() => {
  if (window.__formrecAudio || typeof window.${AUDIO_BINDING} !== 'function') return
  window.__formrecAudio = true
  const send = window.${AUDIO_BINDING}
  const id = Math.random().toString(36).slice(2, 10)
  let ctx, dest, rec
  const seen = new WeakSet()
  const toBase64 = (blob) => new Promise((resolve) => {
    const r = new FileReader()
    r.onloadend = () => resolve(String(r.result).split(',')[1] || '')
    r.readAsDataURL(blob)
  })
  const ensure = () => {
    if (ctx) return
    ctx = new AudioContext()
    dest = ctx.createMediaStreamDestination()
    rec = new MediaRecorder(dest.stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 96000 })
    rec.ondataavailable = async (e) => { if (e.data && e.data.size) send({ id, data: await toBase64(e.data) }) }
    rec.start(1000)
    send({ id, start: Date.now() })
    window.__formrecAudioStop = () => new Promise((resolve) => {
      if (rec.state === 'inactive') return resolve()
      rec.onstop = () => setTimeout(resolve, 80)
      rec.stop()
    })
  }
  const add = (stream) => {
    if (!stream || seen.has(stream) || stream.getAudioTracks().length === 0) return
    seen.add(stream)
    try { ensure(); ctx.resume().catch(() => {}); ctx.createMediaStreamSource(stream).connect(dest) } catch (e) {}
  }
  const hookElements = () => {
    for (const el of document.querySelectorAll('audio, video')) {
      if (seen.has(el)) continue
      let stream
      try { stream = el.srcObject instanceof MediaStream ? el.srcObject : (el.captureStream ? el.captureStream() : undefined) } catch (e) {}
      if (stream && stream.getAudioTracks().length > 0) { seen.add(el); add(stream) }
    }
  }
  setInterval(hookElements, 700)
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
    const Orig = window[name]
    if (!Orig) continue
    const Wrapped = function (...args) {
      const pc = new Orig(...args)
      pc.addEventListener('track', (e) => { if (e.track.kind === 'audio') add(e.streams[0] || new MediaStream([e.track])) })
      return pc
    }
    Wrapped.prototype = Orig.prototype
    Object.setPrototypeOf(Wrapped, Orig)
    window[name] = Wrapped
  }
})()`

export interface AudioPart { id: string; file: string; startedAt: number }

/** Receives the chunks the page sends and writes each source to its own file, in order. */
export class AudioSink {
  readonly parts = new Map<string, AudioPart>()
  private chain: Promise<unknown> = Promise.resolve()

  constructor(private readonly dir: string) {}

  /** The binding handler: { id, start } opens a source, { id, data } appends a base64 chunk. */
  accept(msg: unknown): void {
    const m = msg as { id?: unknown; start?: unknown; data?: unknown }
    if (typeof m?.id !== 'string' || !/^[a-z0-9]{1,16}$/.test(m.id)) return
    const id = m.id
    if (typeof m.start === 'number' && !this.parts.has(id)) {
      this.parts.set(id, { id, file: path.join(this.dir, `audio-${id}.webm`), startedAt: m.start })
    }
    const part = this.parts.get(id)
    if (part && typeof m.data === 'string' && m.data.length > 0 && m.data.length < 8_000_000) {
      const bytes = Buffer.from(m.data, 'base64')
      this.chain = this.chain.then(async () => {
        await mkdir(this.dir, { recursive: true, mode: 0o700 })
        await appendFile(part.file, bytes, { mode: 0o600 })
      }).catch(() => undefined)
    }
  }

  async flush(): Promise<void> {
    await this.chain
  }

  /** Parts that got sound. */
  async usable(): Promise<AudioPart[]> {
    await this.flush()
    const out: AudioPart[] = []
    for (const p of this.parts.values()) if ((await stat(p.file).catch(() => undefined))?.size) out.push(p)
    return out
  }

  async remove(): Promise<void> {
    await this.flush()
    await rm(this.dir, { recursive: true, force: true })
  }
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath(), args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    p.stderr.on('data', (d: Buffer) => { if (err.length < 3000) err += d.toString() })
    p.on('error', reject)
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`FFmpeg could not join the sound to the picture: ${err.trim().split('\n').pop() ?? code}`))))
  })
}

/** Picture + every sound source -> out (VP9 copied, Opus). `pictureStartedAt` is the screencast's clock origin. */
export async function mux(picture: string, parts: readonly AudioPart[], out: string, pictureStartedAt: number): Promise<void> {
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', picture]
  for (const p of parts) args.push('-itsoffset', String(Math.max(0, (p.startedAt - pictureStartedAt) / 1000)), '-i', p.file)
  if (parts.length === 1) args.push('-map', '0:v', '-map', '1:a')
  else args.push('-filter_complex', `${parts.map((_, i) => `[${i + 1}:a]`).join('')}amix=inputs=${parts.length}:normalize=0[a]`, '-map', '0:v', '-map', '[a]')
  args.push('-c:v', 'copy', '-c:a', 'libopus', '-b:a', '96k', out)
  await runFfmpeg(args)
}
