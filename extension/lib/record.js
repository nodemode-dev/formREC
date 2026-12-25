/*
 * One take recorded from the extension into FormRec's studio, through the extension routes:
 * a session is started, each source (tab or screen, camera, microphone) becomes its own track, and its chunks are
 * uploaded in order while it records (the studio's own protocol, src/server/studio-routes.ts), so a closed tab loses
 * at most one chunk. Stop sends the last chunks, ends the tracks and saves the recording.
 */
import { x } from './client.js'

const SLICE_MS = 1000
const RETRIES = 6
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function mimeFor(stream) {
  const video = stream.getVideoTracks().length > 0
  const choices = video
    ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4']
    : ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4']
  return choices.find((m) => MediaRecorder.isTypeSupported(m)) || (video ? 'video/webm' : 'audio/webm')
}

export class TrackUpload {
  constructor(p, session, kind, stream, offset, onChange) {
    this.p = p
    this.session = session
    this.kind = kind
    this.stream = stream
    this.offset = offset
    this.onChange = onChange
    this.queue = []
    this.heads = []
    this.seq = 0
    this.bytes = 0
    this.running = null
    this.error = null
    this.pausedMs = 0
    this.pausedAt = 0
  }

  async start() {
    const mime = mimeFor(this.stream)
    this.recorder = new MediaRecorder(this.stream, { mimeType: mime })
    this.startedLocal = Date.now()
    this.track = await x(this.p, `sessions/${encodeURIComponent(this.session)}/tracks`, {
      method: 'POST',
      body: JSON.stringify({ kind: this.kind, mime: mime.replace(/\s+/g, ''), startedAt: this.startedLocal + this.offset }),
    })
    this.recorder.ondataavailable = (e) => {
      if (this.heads.length < 4) void e.data.slice(0, 8).arrayBuffer().then((b) => this.heads.push(`${e.data.size}:${[...new Uint8Array(b)].map((n) => n.toString(16).padStart(2, '0')).join('')}`))
      if (e.data && e.data.size > 0) {
        this.queue.push(e.data)
        this.kick()
      }
    }
    this.stopped = new Promise((r) => { this.recorder.onstop = r })
    this.recorder.start(SLICE_MS)
  }

  pause() {
    if (this.recorder?.state !== 'recording') return
    this.recorder.pause()
    this.pausedAt = Date.now()
  }

  resume() {
    if (this.recorder?.state !== 'paused') return
    this.recorder.resume()
    this.pausedMs += Date.now() - this.pausedAt
    this.pausedAt = 0
  }

  kick() {
    if (this.running || this.queue.length === 0) return
    this.running = this.drain().catch((e) => { this.error = e.message; console.error('FormRec upload failed:', this.kind, e.status ?? '', e.message) }).finally(() => {
      this.running = null
      if (!this.error) this.kick()
    })
  }

  async drain() {
    while (this.queue.length > 0) {
      // Chromium may cut its first chunk inside the WebM header (a one-byte "1a" under load, the real run saw it), and the
      // studio refuses a first chunk that does not start with the EBML magic: the first chunk is at least four bytes.
      if (this.seq === 0 && this.queue[0].size < 4) {
        if (this.queue.length > 1) {
          this.queue.splice(0, 2, new Blob([this.queue[0], this.queue[1]]))
          continue
        }
        if (this.recorder?.state !== 'inactive') break
      }
      const blob = this.queue[0]
      for (let attempt = 0; ; attempt += 1) {
        try {
          const reply = await x(this.p, `sessions/${encodeURIComponent(this.session)}/tracks/${encodeURIComponent(this.track.id)}/chunks?seq=${this.seq}`, {
            method: 'POST', body: blob, headers: { 'Content-Type': 'application/octet-stream' },
          })
          this.seq = typeof reply.next === 'number' ? reply.next : this.seq + 1
          this.bytes += blob.size
          break
        } catch (error) {
          if ((error.status && error.status < 500 && error.status !== 429) || attempt >= RETRIES) throw error
          await sleep(Math.min(8000, 400 * 2 ** attempt))
        }
      }
      this.queue.shift()
      this.onChange?.()
    }
  }

  async finish() {
    const endedAt = this.pausedAt || Date.now()
    if (this.recorder && this.recorder.state !== 'inactive') {
      this.recorder.stop()
      await this.stopped
    }
    this.kick()
    while (this.running) await this.running
    // A refused or unsent chunk ends the upload for good; the take must say the track is lost, not save it silently.
    if (this.error || this.queue.length > 0) this.lost = this.error || `${this.queue.length} chunks were not sent`
    const durationMs = Math.max(0, endedAt - this.startedLocal - this.pausedMs)
    if (this.track) {
      await x(this.p, `sessions/${encodeURIComponent(this.session)}/tracks/${encodeURIComponent(this.track.id)}/end`, {
        method: 'POST', body: JSON.stringify({ durationMs: Math.round(durationMs) }),
      })
    }
    for (const t of this.stream.getTracks()) t.stop()
    return durationMs
  }
}

export class Take {
  /** streams: { screen?: MediaStream, camera?: MediaStream, mic?: MediaStream }; mode: 'screen' | 'camera' | 'audio'. */
  constructor(p, title, mode, streams, onChange) {
    this.p = p
    this.title = (title || 'Recording').slice(0, 200)
    this.mode = mode
    this.streams = streams
    this.onChange = onChange
    this.tracks = []
    this.paused = false
  }

  async start() {
    const session = await x(this.p, 'sessions', { method: 'POST', body: JSON.stringify({ title: this.title, mode: this.mode }) })
    this.session = session.id
    const before = Date.now()
    const state = await x(this.p, `sessions/${encodeURIComponent(this.session)}`)
    const offset = Math.round(state.now - (before + Date.now()) / 2)
    await x(this.p, `sessions/${encodeURIComponent(this.session)}/control`, { method: 'POST', body: JSON.stringify({ action: 'start' }) })
    this.startedAt = Date.now()
    for (const kind of ['screen', 'camera', 'mic']) {
      const stream = this.streams[kind]
      if (!stream) continue
      const t = new TrackUpload(this.p, this.session, kind, stream, offset, this.onChange)
      this.tracks.push(t)
      await t.start()
    }
    return this.session
  }

  state() {
    return { session: this.session, chunks: this.tracks.reduce((n, t) => n + t.seq, 0), bytes: this.tracks.reduce((n, t) => n + t.bytes, 0), paused: this.paused, error: this.tracks.map((t) => t.error).find(Boolean) || null }
  }

  /** What each recorder is doing (for the offscreen document's state report): its state, queued chunks and its tracks' state. */
  recorders() {
    return this.tracks.map((t) => ({ kind: t.kind, state: t.recorder?.state, queued: t.queue.length, seq: t.seq, heads: t.heads, tracks: t.stream.getTracks().map((s) => ({ kind: s.kind, readyState: s.readyState, muted: s.muted })) }))
  }

  async pause() {
    await x(this.p, `sessions/${encodeURIComponent(this.session)}/control`, { method: 'POST', body: JSON.stringify({ action: this.paused ? 'resume' : 'pause' }) })
    this.paused = !this.paused
    for (const t of this.tracks) (this.paused ? t.pause() : t.resume())
  }

  /** Stop, send the last chunks and save; returns the saved recording. */
  async stop() {
    const durations = await Promise.all(this.tracks.map((t) => t.finish().catch((e) => { console.error('FormRec track end failed:', t.kind, e.status ?? '', e.message); return 0 })))
    await x(this.p, `sessions/${encodeURIComponent(this.session)}/control`, { method: 'POST', body: JSON.stringify({ action: 'stop' }) })
    const durationMs = Math.max(0, ...durations)
    const recording = await x(this.p, `sessions/${encodeURIComponent(this.session)}/save`, {
      method: 'POST', body: JSON.stringify({ title: this.title, summary: 'Recorded with the FormREC browser extension.', durationMs: Math.round(durationMs) }),
    })
    const lost = this.tracks.filter((t) => t.lost).map((t) => `the ${t.kind} track did not upload: ${t.lost}`)
    return lost.length > 0 ? { ...recording, warning: lost.join('; ') } : recording
  }
}
