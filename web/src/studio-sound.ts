/**
 * The studio's sound: the capture preset (Standard or Voice master), the always-visible level meters (a large one under
 * the stage, a compact one in the record bar), the pre-roll level check, clip counting during the take, the room tone
 * prompt, the WAV master, and what the take writes about its capture (recording.json `capture`). The studio calls it
 * at a few points (getReady, start, stop, save, release); everything else lives here, so the studio view itself and
 * its source picker barely change.
 */
import { authHeaders } from './api.js'
import { h } from './dom.js'
import { captureTrack, checkForJson, deliveredNote, type Capture, type CaptureKind, type CaptureTrack } from './capture-meta.js'
import { openEngine, type LevelEngine } from './level-engine.js'
import {
  adviceText, CLIP_LEVEL, clipReport, clipStep, dbfs, EMPTY_CLIPS, EMPTY_HINT, hintStep, holdStep, levelCheck,
  type ClipLog, type Hint, type HintState, type Hold, type LevelCheck,
} from './levels.js'
import { dbMeter } from './meter.js'
import { field, icon, panel, toggle } from './view-kit.js'
import { loadSound, MASTER_FILE, MASTER_RATE, micConstraints, PRESET_LABEL, ROOM_TONE_MS, saveSound, type Dsp, type SoundPreset } from './voice-master.js'
import { WavRecorder } from './wav-recorder.js'

const CHECK_MS = 6000

/** Where the take is: not started, recording (clips are counted at their take time), or paused or stopped (nothing is recorded). */
type Phase = { state: 'before' } | { state: 'live'; atMs: number } | { state: 'held' }

export interface Opened {
  /** The streams as the devices gave them, before any plugin changed them. */
  raw: Partial<Record<'screen' | 'camera' | 'mic', MediaStream>>
  /** The microphone stream that is recorded (Effects' output in Standard, the device's own in Voice master). */
  mic?: MediaStream
  system?: MediaStream
  quality: { quality: string; width: number; height: number }
}

export interface TakeHooks {
  sessionId: string
  /** The take's time on the server's clock, undefined before it runs. */
  takeMs(): number | undefined
  /** True while the take records (not paused). */
  live(): boolean
  /** Add a chapter mark at a take time. */
  mark(title: string, atMs: number): void
  onMasterState(text: string, failed: boolean): void
}

export interface StudioSound {
  panel: HTMLElement
  strip: HTMLElement
  mini: HTMLElement
  stage: HTMLElement
  preset(): SoundPreset
  /** The microphone's getUserMedia constraints for the chosen preset. */
  micConstraints(dsp: Dsp, micId?: string): MediaTrackConstraints
  /** Plugins must leave the microphone alone (Voice master: no Effects chain, no noise filter). */
  raw(): boolean
  lock(on: boolean): void
  /** The devices are open: watch the recorded microphone, note what each source delivered. Returns a note for the status line. */
  attach(opened: Opened): Promise<string>
  /** Recording starts: clip counting from zero, room tone, the WAV master. Returns the master's recorder when there is one. */
  startTake(hooks: TakeHooks): WavRecorder | undefined
  /** Where reading starts on the take's timeline (after room tone). */
  readingStartsAt(): number
  /** The take stopped: the clip line for the save screen. */
  stopTake(): string
  capture(): Capture | undefined
  /** The take was thrown away or restarted: clips and room tone start again. */
  resetTake(): void
  detach(): void
}

/** The large meter, the compact one and the loops that feed them. */
function meters(): {
  strip: HTMLElement; mini: HTMLElement; report(text: string | undefined): void
  watch(engine: LevelEngine | undefined, phase: () => Phase): void
  resetClips(): void; clips(): ClipLog['clips']; stop(): void; collect(ms: number): Promise<number[]>
} {
  const large = dbMeter('large', 'Microphone level, dBFS')
  const compact = dbMeter('compact', 'Microphone level, dBFS')
  const strip = h('div', { class: 'rv-lv-strip', 'data-levels-strip': '' }, large.el)
  large.idle('Get ready to see your microphone level.')
  compact.idle('')
  let engine: LevelEngine | undefined
  let unlisten = (): void => undefined
  let frame = 0
  let db = -Infinity
  let hold: Hold | undefined
  let hint: Hint = 'none'
  let hintState: HintState = EMPTY_HINT
  let log: ClipLog = EMPTY_CLIPS
  let preroll = 0
  let lit = false
  let collector: number[] | undefined
  let phase: () => Phase = () => ({ state: 'before' })
  const clear = (): void => { lit = false }
  large.onClipClick(clear)
  compact.onClipClick(clear)
  const draw = (): void => {
    const now = performance.now()
    const holdDb = hold && now - hold.atMs <= 1500 ? hold.db : db
    const reading = { db, holdDb, clips: phase().state === 'before' ? preroll : log.clips.length, lit, hint }
    large.show(reading)
    compact.show(reading)
    frame = requestAnimationFrame(draw)
  }
  return {
    strip, mini: compact.el,
    report: (text) => large.pin(text),
    watch(next, takeOf) {
      unlisten()
      cancelAnimationFrame(frame)
      engine = next
      phase = takeOf
      if (!engine) { large.idle('Get ready to see your microphone level.'); compact.idle(''); return }
      unlisten = engine.listen((_samples, peak) => {
        const now = performance.now()
        db = dbfs(peak)
        hold = holdStep(hold, db, now)
        ;({ state: hintState, hint } = hintStep(hintState, db, now))
        collector?.push(peak)
        if (peak < CLIP_LEVEL) return
        lit = true
        const at = phase()
        if (at.state === 'before') preroll += 1
        else if (at.state === 'live') log = clipStep(log, peak, at.atMs)
      })
      frame = requestAnimationFrame(draw)
    },
    resetClips() { log = EMPTY_CLIPS; lit = false; preroll = 0; large.pin(undefined) },
    clips: () => log.clips,
    stop() {
      unlisten()
      cancelAnimationFrame(frame)
      engine = undefined
      db = -Infinity
      hold = undefined
      hintState = EMPTY_HINT
      hint = 'none'
      large.pin(undefined)
      large.idle('Get ready to see your microphone level.')
      compact.idle('')
    },
    async collect(ms) {
      collector = []
      await new Promise((r) => setTimeout(r, ms))
      const got = collector
      collector = undefined
      return got
    },
  }
}

export function studioSound(): StudioSound {
  let settings = loadSound()
  const m = meters()
  const preset = h('select', { 'data-sound-preset': '' },
    ...(['standard', 'voice-master'] as SoundPreset[]).map((p) => h('option', { value: p }, PRESET_LABEL[p]))) as HTMLSelectElement
  preset.value = settings.preset
  const roomTone = h('input', { 'data-sound-roomtone': '' }) as HTMLInputElement
  const roomField = h('label', { class: 'studio-inline', 'data-sound-roomtone-field': '' }, toggle(roomTone), h('span', {}, 'Start with 8 s of room tone'))
  roomTone.checked = settings.roomTone
  const presetNote = h('p', { class: 'rv-hint rv-sound-note', 'data-sound-preset-note': '' }, '')
  const check = h('button', { type: 'button', class: 'rv-btn rv-ghost rv-sound-check', disabled: true, 'data-sound-check': '' }, icon('wave', 14), h('span', { class: 'rv-label' }, 'Check level')) as HTMLButtonElement
  const checkLine = h('p', { class: 'rv-hint rv-sound-line', 'data-sound-check-result': '' }, 'Get ready, then speak for six seconds as you will in the take.')
  const note = h('p', { class: 'rv-hint rv-sound-line', 'data-sound-note': '' }, '')
  const describe = (): void => {
    presetNote.textContent = preset.value === 'voice-master'
      ? 'Echo cancellation, noise suppression, automatic gain and Effects are off; a 48 kHz 24-bit WAV is written beside the Opus track.'
      : 'The microphone as Effects sets it, recorded as Opus. For voice training or a later mix, choose Voice master.'
    roomField.classList.toggle('is-off', preset.value !== 'voice-master')
  }
  describe()
  preset.addEventListener('change', () => { settings = saveSound({ preset: preset.value as SoundPreset }); describe() })
  roomTone.addEventListener('change', () => { settings = saveSound({ roomTone: roomTone.checked }) })

  const toneCount = h('strong', { class: 'studio-roomtone-count', 'data-sound-roomtone-count': '' }, '8')
  const stage = h('div', { class: 'studio-roomtone', 'data-sound-roomtone-overlay': '', 'data-shown': 'false', 'aria-live': 'polite' },
    h('span', {}, 'Room tone: stay quiet'), toneCount)

  let engine: LevelEngine | undefined
  let opened: Opened | undefined
  let tracks: CaptureTrack[] = []
  let lastCheck: LevelCheck | undefined
  let master: WavRecorder | undefined
  let masterRate = 0
  let toneTimer: ReturnType<typeof setInterval> | undefined
  let toned = false
  let takeHooks: TakeHooks | undefined

  check.addEventListener('click', () => void (async () => {
    if (!engine) return
    check.disabled = true
    checkLine.textContent = 'Listening: speak now, as you will in the take...'
    const peaks = await m.collect(CHECK_MS)
    lastCheck = levelCheck(peaks)
    checkLine.textContent = adviceText(lastCheck)
    checkLine.dataset['advice'] = lastCheck.advice
    check.disabled = !engine
  })())

  const kindOf = (k: 'screen' | 'camera' | 'mic'): CaptureKind => k
  const stopTone = (): void => {
    clearInterval(toneTimer)
    toneTimer = undefined
    stage.dataset['shown'] = 'false'
  }

  const api: StudioSound = {
    panel: panel('Sound', 'wave', [
      field('Microphone preset', preset), presetNote, roomField,
      h('div', { class: 'rv-row studio-row' }, check), checkLine, note,
    ], { 'data-studio-sound': '' }),
    strip: m.strip,
    mini: m.mini,
    stage,
    preset: () => preset.value as SoundPreset,
    micConstraints: (dsp, micId) => micConstraints(preset.value as SoundPreset, dsp, micId),
    raw: () => preset.value === 'voice-master',
    lock(on) { preset.disabled = on; roomTone.disabled = on },
    async attach(o) {
      opened = o
      tracks = []
      for (const [k, stream] of Object.entries(o.raw) as ['screen' | 'camera' | 'mic', MediaStream | undefined][]) {
        const t = (k === 'mic' ? stream?.getAudioTracks() : stream?.getVideoTracks())?.[0]
        if (t) tracks = [...tracks, captureTrack(kindOf(k), t)]
      }
      const sys = o.system?.getAudioTracks()[0]
      if (sys) tracks = [...tracks, captureTrack('system', sys)]
      const notes = tracks.map((t) => deliveredNote(t.kind, o.quality, t.settings)).filter((n): n is string => Boolean(n))
      const mic = tracks.find((t) => t.kind === 'mic')?.settings
      if (preset.value === 'voice-master' && mic && (mic.echoCancellation || mic.noiseSuppression || mic.autoGainControl)) {
        notes.push('The browser kept some processing on the microphone it says it turned off; recording.json records what it applied.')
      }
      note.textContent = notes.join(' ')
      engine?.stop()
      engine = undefined
      if (o.mic && typeof AudioContext !== 'undefined') {
        try {
          engine = await openEngine(o.mic, preset.value === 'voice-master' ? MASTER_RATE : undefined)
        } catch {
          engine = undefined
        }
      }
      m.watch(engine, () => {
        const at = takeHooks?.takeMs()
        if (!takeHooks || at === undefined) return { state: 'before' }
        return takeHooks.live() ? { state: 'live', atMs: at } : { state: 'held' }
      })
      check.disabled = !engine
      if (preset.value === 'voice-master' && engine && !engine.lossless) notes.push('This browser cannot tap the microphone sample by sample, so no WAV master is written.')
      if (preset.value === 'voice-master' && engine && engine.sampleRate !== MASTER_RATE) notes.push(`The master is written at ${engine.sampleRate} Hz, the rate this browser runs at.`)
      note.textContent = notes.join(' ')
      return notes.join(' ')
    },
    startTake(hooks) {
      takeHooks = hooks
      m.resetClips()
      toned = false
      master = undefined
      if (preset.value === 'voice-master' && engine?.lossless) {
        const id = encodeURIComponent(hooks.sessionId)
        masterRate = engine.sampleRate
        master = new WavRecorder(engine, async () => ({
          chunkUrl: (seq) => `/api/studio/takes/${id}/master?seq=${seq}`,
          endUrl: `/api/studio/takes/${id}/master/end`,
          headers: authHeaders(),
        }), (s) => hooks.onMasterState(`${s.sent} chunks, ${(s.bytes / 1e6).toFixed(1)} MB${s.pending ? `, ${s.pending} waiting` : ''}${s.error ? ` (${s.failed ? 'not sent' : 'retrying'}: ${s.error})` : ''}`, Boolean(s.failed)))
      }
      if (preset.value === 'voice-master' && roomTone.checked) {
        toned = true
        hooks.mark('Room tone', 0)
        stage.dataset['shown'] = 'true'
        toneCount.textContent = String(ROOM_TONE_MS / 1000)
        toneTimer = setInterval(() => {
          const at = hooks.takeMs() ?? 0
          const left = Math.max(0, Math.ceil((ROOM_TONE_MS - at) / 1000))
          if (toneCount.textContent !== String(left)) toneCount.textContent = String(left)
          if (at >= ROOM_TONE_MS) stopTone()
        }, 200)
      }
      return master
    },
    readingStartsAt: () => (toned ? ROOM_TONE_MS : 0),
    stopTake() {
      stopTone()
      const text = clipReport(m.clips())
      m.report(text)
      return text
    },
    capture() {
      if (!opened) return undefined
      const clips = [...m.clips()]
      return {
        preset: preset.value as SoundPreset,
        requested: opened.quality,
        tracks,
        micEffects: preset.value !== 'voice-master' && Boolean(opened.mic && opened.raw.mic && opened.mic !== opened.raw.mic),
        ...(toned ? { roomToneMs: ROOM_TONE_MS } : {}),
        ...(master ? { master: { file: MASTER_FILE, sampleRate: masterRate, bitsPerSample: 24, channels: 1, durationMs: 0 } } : {}),
        levels: { clips, ...(lastCheck ? { check: checkForJson(lastCheck) } : {}) },
      }
    },
    resetTake() {
      stopTone()
      m.resetClips()
      toned = false
      master = undefined
    },
    detach() {
      stopTone()
      m.stop()
      engine?.stop()
      engine = undefined
      opened = undefined
      takeHooks = undefined
      check.disabled = true
      note.textContent = ''
    },
  }
  return api
}
