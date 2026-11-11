/**
 * Live captions in the studio, registered through ./registry.ts when this module loads: a switch in a side panel, and
 * a strip over the bottom of the preview that shows what is being said while a take records. The strip is part of the
 * page, not of the recorded picture (the compositor and the tracks never see it), and it exists in the first frame at
 * a fixed size, so showing text moves nothing.
 *
 * How the words are made (the server decides, src/features/transcripts/live.ts):
 *   chunked: about every 3 s the last ~8 s of the studio's microphone, as 16 kHz mono PCM, goes to
 *            POST /api/transcripts/live/chunk, where whisper-cli reads it;
 *   stream:  whisper.cpp's streaming binary listens to the computer's microphone and its lines are polled;
 *   none:    no binary or no model: the strip and the panel say so.
 * The words are kept as a draft; after the take is saved they go to PUT /api/transcripts/<id>/draft, and the full
 * transcription replaces them when it is done.
 */
import { authHeaders } from '../api.js'
import { h } from '../dom.js'
import { panel, toggle } from '../view-kit.js'
import { studioPlugins, type StudioContext } from './registry.js'
import {
  EVERY_MS, mergeWindow, pcmBytes, resample, SoundWindow, stripText, toInt16, wordsFromLine, type LiveWord,
} from './transcripts-live-logic.js'

const KEY = 'formrec.transcripts.live'

interface LiveStatus { mode: 'stream' | 'chunked' | 'none'; model?: string; message: string }

function loadOn(): boolean {
  try { return localStorage.getItem(KEY) === 'on' } catch { return false }
}

function saveOn(on: boolean): void {
  try { localStorage.setItem(KEY, on ? 'on' : 'off') } catch { /* private mode: the switch lasts for this view */ }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<{ ok: boolean; status: number; json: T }> {
  const res = await fetch(path, { ...init, headers: { ...authHeaders(), ...(init.headers as Record<string, string> | undefined) } })
  return { ok: res.ok, status: res.status, json: (await res.json().catch(() => ({}))) as T }
}

/** One studio view's live captions: the switch, the strip, and the capture while a take runs. */
class Live {
  readonly input = h('input', { 'aria-label': 'Live captions', 'data-transcripts-live-toggle': '' }) as HTMLInputElement
  readonly note = h('p', { class: 'tx-live-note', 'data-transcripts-live-note': '', role: 'status' }, 'Off')
  readonly text = h('span', { class: 'tx-live-text', 'data-transcripts-live-text': '' })
  readonly strip = h('div', { class: 'tx-live', 'data-transcripts-live-strip': '', 'data-shown': 'false', 'data-state': 'off', 'aria-live': 'off' }, this.text)
  private status: LiveStatus | undefined
  private mic: MediaStream | undefined
  private kept: LiveWord[] = []
  private language = 'en'
  private recording = false
  private sound = new SoundWindow()
  private audio: AudioContext | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  private inFlight = false
  private streamId: string | undefined
  private lastLineAt = 0
  private clockMs = 0
  private clockSince = 0
  private lines = 0

  constructor(private readonly ctx: StudioContext) {
    this.input.checked = loadOn()
    this.input.addEventListener('change', () => {
      saveOn(this.input.checked)
      void this.apply()
    })
    ctx.signal.addEventListener('abort', () => void this.stop())
    void this.apply()
  }

  setMic(stream: MediaStream): void {
    this.mic = stream
  }

  private show(state: 'off' | 'ready' | 'live' | 'unavailable', note: string, text = ''): void {
    if (this.strip.dataset['state'] !== state) this.strip.dataset['state'] = state
    const shown = String(state !== 'off' && text !== '')
    if (this.strip.dataset['shown'] !== shown) this.strip.dataset['shown'] = shown
    if (this.text.textContent !== text) this.text.textContent = text
    if (this.note.textContent !== note) this.note.textContent = note
  }

  /** The switch changed (or the view was drawn): read what this computer can do and say it. */
  private async apply(): Promise<void> {
    if (!this.input.checked) {
      void this.stop()
      this.show('off', 'Off')
      return
    }
    const got = await call<LiveStatus>('/api/transcripts/live/status').catch(() => undefined)
    if (this.ctx.signal.aborted) return
    this.status = got?.ok ? got.json : { mode: 'none', message: 'Live captions could not reach the app.' }
    if (this.status.mode === 'none') this.show('unavailable', this.status.message, this.status.message)
    else this.show(this.recording ? 'live' : 'ready', this.recording ? 'Listening' : `${this.status.message} Shown while you record, never in the recording.`)
    if (this.recording && this.status.mode !== 'none') void this.begin()
  }

  /** The studio's state changed: recording starts or resumes the capture, paused and stopped end it. */
  onState(state: 'recording' | 'paused' | 'stopped' | 'saved', savedId?: string): void {
    if (state === 'recording') {
      this.recording = true
      if (this.input.checked && this.status && this.status.mode !== 'none') void this.begin()
      return
    }
    this.recording = false
    if (state === 'saved') { void this.keep(savedId); return }
    void this.pause(state === 'stopped')
    if (this.input.checked && this.status?.mode !== 'none') this.show('ready', state === 'paused' ? 'Paused' : 'Stopped. The words are kept as a draft until you save.')
  }

  private async begin(): Promise<void> {
    if (this.timer || this.streamId) return
    if (this.status?.mode === 'stream') { await this.beginStream(); return }
    await this.beginChunks()
  }

  private async beginChunks(): Promise<void> {
    if (!this.mic || this.mic.getAudioTracks().length === 0) { this.show('unavailable', 'There is no microphone to caption.', 'There is no microphone to caption.'); return }
    try {
      if (!this.audio) {
        const audio = new AudioContext({ sampleRate: 16_000 })
        await audio.audioWorklet.addModule('/transcripts-live-worklet.js')
        const tap = new AudioWorkletNode(audio, 'formrec-live-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] })
        const mute = audio.createGain()
        mute.gain.value = 0
        audio.createMediaStreamSource(this.mic).connect(tap)
        tap.connect(mute).connect(audio.destination)
        tap.port.onmessage = (e: MessageEvent<Float32Array>) => {
          if (this.recording) this.sound.push(toInt16(resample(e.data, audio.sampleRate)))
        }
        this.audio = audio
      }
      await this.audio.resume()
    } catch (error) {
      this.show('unavailable', `Live captions could not hear the microphone (${(error as Error).message}).`, 'Live captions could not hear the microphone.')
      return
    }
    this.show('live', 'Listening')
    this.timer = setInterval(() => void this.chunk(), EVERY_MS)
  }

  private async chunk(): Promise<void> {
    if (this.inFlight || !this.recording) return
    const { pcm, startMs } = this.sound.last()
    if (pcm.length < 16_000) return
    this.inFlight = true
    try {
      const got = await call<{ words?: LiveWord[]; language?: string; error?: string; busy?: boolean }>('/api/transcripts/live/chunk?language=auto', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: pcmBytes(pcm) as BodyInit,
      })
      if (this.ctx.signal.aborted) return
      if (got.status === 429) return
      if (!got.ok) { this.show('unavailable', got.json.error ?? 'Live captions stopped.', got.json.error ?? 'Live captions stopped.'); return }
      const words = got.json.words ?? []
      this.language = got.json.language ?? this.language
      this.kept = mergeWindow(this.kept, words, startMs)
      this.show('live', 'Listening', stripText(words))
    } catch {
      /* one missed window: the next one covers the same sound */
    } finally {
      this.inFlight = false
    }
  }

  private now(): number {
    return this.clockMs + (this.clockSince ? Date.now() - this.clockSince : 0)
  }

  private async beginStream(): Promise<void> {
    const got = await call<{ id?: string; error?: string }>('/api/transcripts/live/stream?language=auto', { method: 'POST' })
    if (!got.ok || !got.json.id) { this.show('unavailable', got.json.error ?? 'Live captions could not start.', got.json.error ?? 'Live captions could not start.'); return }
    this.streamId = got.json.id
    this.clockSince = Date.now()
    this.show('live', 'Listening')
    this.timer = setInterval(() => void this.poll(), 1000)
  }

  private async poll(): Promise<void> {
    if (!this.streamId || this.inFlight) return
    this.inFlight = true
    try {
      const got = await call<{ lines?: string[]; current?: string; stopped?: string | null }>(`/api/transcripts/live/stream/${this.streamId}`)
      if (!got.ok || this.ctx.signal.aborted) return
      const lines = got.json.lines ?? []
      for (const line of lines.slice(this.lines)) {
        const at = this.now()
        this.kept = [...this.kept, ...wordsFromLine(line, this.lastLineAt, at)]
        this.lastLineAt = at
      }
      this.lines = lines.length
      this.show('live', got.json.stopped ?? 'Listening', stripText((got.json.current || lines[lines.length - 1] || '').split(/\s+/).map((text) => ({ text }))))
    } finally {
      this.inFlight = false
    }
  }

  /** Paused or stopped: the sound stops being collected (the timeline skips the pause); stopped also ends a stream. */
  private async pause(final: boolean): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    if (this.clockSince) { this.clockMs += Date.now() - this.clockSince; this.clockSince = 0 }
    if (this.streamId) {
      const id = this.streamId
      this.streamId = undefined
      await call(`/api/transcripts/live/stream/${id}`, { method: 'DELETE' }).catch(() => undefined)
      this.lines = 0
    }
    if (final && this.audio) {
      const audio = this.audio
      this.audio = undefined
      await audio.close().catch(() => undefined)
    }
  }

  private async stop(): Promise<void> {
    this.recording = false
    await this.pause(true)
  }

  /** The take was saved: its live words become the draft transcript, until the full pass replaces them. */
  private async keep(id: string | undefined): Promise<void> {
    await this.stop()
    if (!id || this.kept.length === 0 || !this.input.checked) return
    const words = this.kept
    this.kept = []
    const got = await call<{ error?: string }>(`/api/transcripts/${encodeURIComponent(id)}/draft`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ words, language: /^[a-z]{2,3}$/.test(this.language) ? this.language : 'en' }),
    }).catch(() => undefined)
    this.show('ready', got?.ok ? 'The live words are kept as a draft transcript; the full transcript replaces them when it is ready.' : (got?.json.error ?? 'The live words could not be kept.'))
  }
}

let current: Live | undefined

studioPlugins.add({
  id: 'transcripts-live',
  order: 40,
  panel(ctx) {
    current = new Live(ctx)
    const live = current
    return panel('Live captions', 'wave', [
      h('label', { class: 'tx-skip', title: 'Show what you say over the preview while recording; it is not recorded into the picture' }, toggle(live.input), h('span', {}, 'Show live captions')),
      live.note,
    ], { 'data-transcripts-live-panel': '' })
  },
  stage() {
    return current?.strip ?? null
  },
  mic(stream) {
    current?.setMic(stream)
    return stream
  },
  onState(state, _ctx, savedId) {
    current?.onState(state, savedId)
  },
})
