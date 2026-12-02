import { token } from './api.js'
import { clock, h } from './dom.js'
import type { PlayerContext } from './features/registry.js'
import { loadSettings } from './studio-settings.js'
import { button, icon, toggle } from './view-kit.js'

export interface VoCue { start: number; end: number; text: string }
export interface VoLine {
  stepId: string
  title: string
  text: string
  atMs: number
  endMs: number
  custom: boolean
  file: string | null
  durationMs: number | null
  voice: string | null
  speed: number | null
  lineVoice: string | null
  lineSpeed: number | null
  stale: boolean
  overrunMs: number
  cues: VoCue[]
}
export interface VoState {
  id: string
  on: boolean
  voice: string
  speed: number
  duck: boolean
  duckLevel: number
  loudness: boolean
  recordingVoice: string | null
  recordingSpeed: number | null
  lines: VoLine[]
  made: number
}
export interface VoSettings { voice: string; speed: number; duck: boolean; duckLevel: number; loudness: boolean }
export interface VoJob { state: 'running' | 'done' | 'failed' | 'cancelled'; step: 'python' | 'runtime' | 'model'; done: number; total: number; error: string }
export interface VoEngine {
  engine: { ready: boolean; runtime: boolean; model: boolean; bytes: number; platform: { supported: boolean; note: string }; job: VoJob | null; source: { package: string; release: string; licence: string } }
  settings: VoSettings
}
export interface VoVoice { id: string; name: string; language: string; group: string }

export const VO_EVENT = 'formrec:voiceover'
export const MIN_SPEED = 0.5
export const MAX_SPEED = 2

export async function voCall<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { Authorization: `Bearer ${token()}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new Error(json.error ?? res.statusText)
  return json
}

export async function voPreview(text: string, voice?: string, speed?: number): Promise<Blob> {
  const res = await fetch('/api/voiceover/-/preview', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: text.slice(0, 400), ...(voice ? { voice } : {}), ...(speed ? { speed } : {}) }),
  })
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.statusText)
  return res.blob()
}

let voiceList: Promise<VoVoice[]> | undefined
export function voVoices(): Promise<VoVoice[]> {
  voiceList ??= voCall<{ voices: VoVoice[] }>('/api/voiceover/-/voices').then((r) => r.voices, (e: unknown) => { voiceList = undefined; throw e })
  return voiceList
}

export function fillVoices(select: HTMLSelectElement, voices: readonly VoVoice[], first: HTMLOptionElement | null): void {
  const keep = select.value
  const groups = new Map<string, HTMLElement>()
  for (const v of voices) {
    let g = groups.get(v.group)
    if (!g) { g = h('optgroup', { label: v.group }); groups.set(v.group, g) }
    g.append(h('option', { value: v.id }, `${v.name} (${v.id})`))
  }
  select.replaceChildren(...(first ? [first] : []), ...groups.values())
  select.value = keep
  if (select.value !== keep && !first) select.value = voices[0]?.id ?? ''
}

const announce = (state: VoState): void => { window.dispatchEvent(new CustomEvent<VoState>(VO_EVENT, { detail: state })) }

const setText = (el: Element | null, text: string): void => {
  if (el && el.textContent !== text) el.textContent = text
}

function stateOfLine(l: VoLine): { key: string; text: string } {
  if (!l.text.trim()) return { key: 'empty', text: 'No text' }
  if (!l.file) return { key: 'missing', text: 'Not made' }
  if (l.stale) return { key: 'stale', text: 'Changed' }
  if (l.overrunMs >= 100) return { key: 'overrun', text: `Runs ${(l.overrunMs / 1000).toFixed(1)} s over` }
  return { key: 'made', text: `${((l.durationMs ?? 0) / 1000).toFixed(1)} s` }
}

const speedValue = (input: HTMLInputElement): number | null => {
  const n = Number(input.value)
  return input.value.trim() === '' || !Number.isFinite(n) ? null : Math.min(MAX_SPEED, Math.max(MIN_SPEED, n))
}

const iconBtn = (label: string, name: Parameters<typeof icon>[0], attrs: Record<string, string>): HTMLButtonElement =>
  h('button', { type: 'button', class: 'vo-icon-btn', 'aria-label': label, title: label, ...attrs }, icon(name, 14)) as HTMLButtonElement

export function voiceoverPanel(ctx: PlayerContext): HTMLElement {
  const base = `/api/voiceover/${encodeURIComponent(ctx.rec.id)}`
  let state: VoState | null = null
  let busy = false
  let voices: VoVoice[] = []

  const line = h('p', { class: 'vo-line', 'data-vo-line': '' }, 'Looking...')
  const status = h('p', { class: 'vo-status', 'data-vo-status': '', role: 'status' }, '')
  const say = (text: string): void => setText(status, text)

  const onInput = h('input', { type: 'checkbox', class: 'rv-switch-input', 'data-vo-on': '', 'aria-label': 'Voice-over on' }) as HTMLInputElement
  const recVoice = h('select', { class: 'vo-select', 'data-vo-rec-voice': '', 'aria-label': 'This recording\'s voice' }) as HTMLSelectElement
  const recVoiceFirst = h('option', { value: '' }, 'Settings voice') as HTMLOptionElement
  recVoice.append(recVoiceFirst)
  const recSpeed = h('input', { type: 'number', class: 'vo-speed', min: String(MIN_SPEED), max: String(MAX_SPEED), step: '0.05', 'data-vo-rec-speed': '', 'aria-label': 'This recording\'s speed' }) as HTMLInputElement

  const make = button('Make', 'wave', { 'data-vo-make': '', class: 'vo-primary', title: 'Speak every line that is not made or has changed' })
  const remake = button('All again', 'refresh', { 'data-vo-remake': '', title: 'Speak every line again' })
  const fromNotes = button('From notes', 'chapters', { 'data-vo-from-notes': '', title: 'Make lines from speaker notes or a script' })
  const captions = button('Captions', 'download', { 'data-vo-captions': '', title: 'Download the spoken lines as WebVTT captions' })
  const clear = button('Clear', 'trash', { 'data-vo-clear': '', title: 'Remove every spoken sound (the text stays)' })
  const actions = [make, remake, fromNotes, captions, clear]

  const list = h('ul', { class: 'vo-list', 'data-vo-list': '', 'aria-label': 'Voice-over lines' })
  const empty = h('li', { class: 'vo-empty', 'data-vo-empty': '' }, '')
  list.append(empty)
  const rows = new Map<string, HTMLElement>()

  const addText = h('input', { type: 'text', class: 'vo-text', 'data-vo-add-text': '', maxlength: '2000', placeholder: 'A new line, spoken at the playhead', 'aria-label': 'New line' }) as HTMLInputElement
  const add = button('Add', 'flag', { 'data-vo-add': '', title: 'Add this line at the playhead' })

  const listen = h('audio', { preload: 'none', 'data-vo-listen': '' }) as HTMLAudioElement
  let listenUrl = ''
  let listening = ''
  const stopListen = (): void => {
    listen.pause()
    listening = ''
    if (listenUrl) { URL.revokeObjectURL(listenUrl); listenUrl = '' }
    for (const el of rows.values()) el.dataset['listening'] = 'false'
  }
  listen.addEventListener('ended', stopListen)
  ctx.signal.addEventListener('abort', stopListen)

  const run = async (what: string, work: () => Promise<void>): Promise<void> => {
    if (busy) return
    busy = true
    root.dataset['busy'] = 'true'
    for (const b of actions) b.disabled = true
    say(what)
    try { await work() } catch (error) { say((error as Error).message) } finally {
      busy = false
      root.dataset['busy'] = 'false'
      draw()
    }
  }

  const put = async (body: unknown): Promise<void> => { show(await voCall<VoState>(base, 'PUT', body)) }

  const rowFor = (l: VoLine): HTMLElement => {
    const when = h('button', { type: 'button', class: 'vo-when', 'data-vo-seek': '', 'aria-label': 'Play from this line' }, '')
    when.addEventListener('click', () => { const ms = Number(el.dataset['atMs']); if (Number.isFinite(ms)) ctx.seek(ms) })
    const title = h('span', { class: 'vo-title', 'data-vo-title': '' }, '')
    const chip = h('span', { class: 'vo-chip', 'data-vo-state': '' }, '')
    const voice = h('select', { class: 'vo-select vo-line-voice', 'data-vo-voice': '', 'aria-label': 'This line\'s voice' }) as HTMLSelectElement
    const voiceFirst = h('option', { value: '' }, 'Recording voice') as HTMLOptionElement
    voice.append(voiceFirst)
    if (voices.length > 0) fillVoices(voice, voices, voiceFirst)
    const speed = h('input', { type: 'number', class: 'vo-speed', min: String(MIN_SPEED), max: String(MAX_SPEED), step: '0.05', 'data-vo-speed': '', 'aria-label': 'This line\'s speed' }) as HTMLInputElement
    const text = h('input', { type: 'text', class: 'vo-text', maxlength: '2000', 'data-vo-text': '', 'aria-label': 'What this line says' }) as HTMLInputElement
    const hear = iconBtn('Listen', 'play', { 'data-vo-hear': '' })
    const again = iconBtn('Make this line', 'refresh', { 'data-vo-regenerate': '' })
    const drop = iconBtn('Clear this line', 'trash', { 'data-vo-remove': '' })
    const el = h('li', { class: 'vo-row', 'data-vo-row': l.stepId, 'data-listening': 'false' },
      h('div', { class: 'vo-row-top' }, when, title, chip),
      h('div', { class: 'vo-row-mid' }, text),
      h('div', { class: 'vo-row-bottom' }, voice, speed, h('span', { class: 'vo-gap' }), hear, again, drop))
    const id = (): string => el.dataset['voRow']!
    text.addEventListener('change', () => void run('Saving...', async () => { await put({ lines: [{ stepId: id(), text: text.value }] }); say('Saved. Make the line to hear the new words.') }))
    voice.addEventListener('change', () => void run('Saving...', async () => { await put({ lines: [{ stepId: id(), voice: voice.value || null }] }); say('Saved.') }))
    speed.addEventListener('change', () => void run('Saving...', async () => { await put({ lines: [{ stepId: id(), speed: speedValue(speed) }] }); say('Saved.') }))
    again.addEventListener('click', () => void run('Speaking this line...', async () => {
      show(await voCall<VoState>(`${base}/generate`, 'POST', { stepId: id() }))
      say('Made.')
    }))
    drop.addEventListener('click', () => void run('Clearing...', async () => { await put({ remove: id() }); say('Cleared.') }))
    hear.addEventListener('click', () => void (async () => {
      const was = listening
      stopListen()
      if (was === id()) return
      const now = state?.lines.find((x) => x.stepId === id())
      if (!now || !now.text.trim()) return
      listening = id()
      el.dataset['listening'] = 'true'
      try {
        if (now.file && !now.stale) listen.src = ctx.src(now.file)
        else {
          say('Speaking a preview...')
          listenUrl = URL.createObjectURL(await voPreview(now.text, now.lineVoice ?? state?.voice, now.lineSpeed ?? state?.speed))
          if (listening !== now.stepId) { stopListen(); return }
          listen.src = listenUrl
          say(now.text.length > 400 ? 'Preview of the first 400 characters.' : 'Preview, not saved.')
        }
        await listen.play()
      } catch (error) { stopListen(); say((error as Error).message) }
    })())
    return el
  }

  const draw = (): void => {
    const s = state
    for (const b of actions) b.disabled = busy || !s
    add.disabled = busy || !s
    if (!s) return
    const pending = s.lines.filter((l) => l.text.trim() && (!l.file || l.stale)).length
    setText(line, s.lines.length === 0
      ? 'No lines yet. Chapters with words to say become lines; add one at the playhead or make lines from notes.'
      : `${s.lines.length} ${s.lines.length === 1 ? 'line' : 'lines'}, ${s.made} made${pending > 0 ? `, ${pending} to make` : ''}. Voice ${s.voice} at ${s.speed}x${s.duck ? ', the recording ducked under it' : ''}.`)
    make.disabled = busy || pending === 0
    remake.disabled = busy || s.made === 0
    captions.disabled = busy || s.made === 0
    clear.disabled = busy || s.made === 0
    onInput.checked = s.on
    if (document.activeElement !== recVoice) recVoice.value = s.recordingVoice ?? ''
    if (document.activeElement !== recSpeed) { recSpeed.value = s.recordingSpeed === null ? '' : String(s.recordingSpeed); recSpeed.placeholder = String(s.speed) }
    empty.hidden = s.lines.length > 0
    setText(empty, 'No voice-over lines')
    const keep = new Set(s.lines.map((l) => l.stepId))
    for (const [id, el] of rows) if (!keep.has(id)) { el.remove(); rows.delete(id) }
    let previous: Element = empty
    for (const l of s.lines) {
      let el = rows.get(l.stepId)
      if (!el) { el = rowFor(l); rows.set(l.stepId, el) }
      if (previous.nextElementSibling !== el) previous.after(el)
      previous = el
      el.dataset['atMs'] = String(l.atMs)
      const st = stateOfLine(l)
      el.dataset['state'] = st.key
      el.dataset['custom'] = String(l.custom)
      setText(el.querySelector('[data-vo-seek]'), clock(l.atMs))
      setText(el.querySelector('[data-vo-title]'), l.title)
      setText(el.querySelector('[data-vo-state]'), st.text)
      const text = el.querySelector<HTMLInputElement>('[data-vo-text]')!
      if (document.activeElement !== text && text.value !== l.text) text.value = l.text
      const voice = el.querySelector<HTMLSelectElement>('[data-vo-voice]')!
      if (document.activeElement !== voice) voice.value = l.lineVoice ?? ''
      const speed = el.querySelector<HTMLInputElement>('[data-vo-speed]')!
      if (document.activeElement !== speed) { speed.value = l.lineSpeed === null ? '' : String(l.lineSpeed); speed.placeholder = String(s.speed) }
      for (const b of el.querySelectorAll<HTMLButtonElement>('button')) b.disabled = busy && !b.matches('[data-vo-seek]')
      el.querySelector<HTMLButtonElement>('[data-vo-regenerate]')!.disabled = busy || !l.text.trim()
    }
  }

  const show = (s: VoState): void => {
    state = s
    announce(s)
    draw()
  }

  onInput.addEventListener('change', () => void run('Saving...', async () => { await put({ on: onInput.checked }); say(onInput.checked ? 'The voice-over plays and is exported.' : 'The voice-over is off: not played, not exported.') }))
  recVoice.addEventListener('change', () => void run('Saving...', async () => { await put({ voice: recVoice.value || null }); say('Saved. Lines made with another voice show as changed.') }))
  recSpeed.addEventListener('change', () => void run('Saving...', async () => { await put({ speed: speedValue(recSpeed) }); say('Saved.') }))

  const speakAll = async (all: boolean): Promise<void> => {
    const want = (state?.lines ?? []).filter((l) => l.text.trim() && (all || !l.file || l.stale))
    for (const [i, l] of want.entries()) {
      say(`Speaking line ${i + 1} of ${want.length}...`)
      show(await voCall<VoState>(`${base}/generate`, 'POST', { stepId: l.stepId }))
      if (ctx.signal.aborted) return
    }
    say(want.length === 0 ? 'Every line is made.' : `Made ${want.length} ${want.length === 1 ? 'line' : 'lines'}.`)
  }
  make.addEventListener('click', () => void run('Speaking...', () => speakAll(false)))
  remake.addEventListener('click', () => void run('Speaking...', () => speakAll(true)))
  clear.addEventListener('click', () => {
    if (!confirm('Remove every spoken line of this recording? The text stays.')) return
    void run('Clearing...', async () => { show(await voCall<VoState>(base, 'DELETE')); say('Cleared.') })
  })
  captions.addEventListener('click', () => void run('Making captions...', async () => {
    const res = await fetch(`${base}/captions.vtt`, { headers: { Authorization: `Bearer ${token()}` } })
    if (!res.ok) throw new Error(res.statusText)
    const url = URL.createObjectURL(await res.blob())
    const a = Object.assign(document.createElement('a'), { href: url, download: `${ctx.rec.id}-voiceover.vtt` })
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
    say('Captions downloaded.')
  }))
  add.addEventListener('click', () => {
    const text = addText.value.trim()
    if (!text) return
    void run('Adding...', async () => { await put({ add: { text, atMs: Math.max(0, Math.round(ctx.now())) } }); addText.value = ''; say(`Added at ${clock(ctx.now())}.`) })
  })

  const notesText = h('textarea', { class: 'vo-notes-text', rows: '10', maxlength: '40000', 'data-vo-notes-text': '', 'aria-label': 'Notes or script' }) as HTMLTextAreaElement
  const useTele = button('Teleprompter notes', 'chapters', { 'data-vo-notes-tele': '' })
  const useAi = button('AI speaker notes', 'agent', { 'data-vo-notes-ai': '' })
  const notesApply = button('Make lines', 'check', { 'data-vo-notes-apply': '', class: 'vo-primary' })
  const notesCancel = button('Cancel', undefined, { 'data-vo-notes-cancel': '' })
  const notesNote = h('p', { class: 'vo-status', 'data-vo-notes-note': '' }, '')
  const dialog = h('dialog', { class: 'vo-notes', 'data-vo-notes': '', 'aria-label': 'Lines from notes' },
    h('h3', { class: 'vo-notes-title' }, 'Lines from notes'),
    h('p', { class: 'vo-hint' }, 'A row that starts with a time (1:05 Say this) is spoken at that time, or at the chapter starting there. Other paragraphs go to the chapters in order, the rest spread over the end.'),
    notesText,
    notesNote,
    h('div', { class: 'vo-notes-actions' }, useTele, useAi, h('span', { class: 'vo-gap' }), notesCancel, notesApply)) as HTMLDialogElement
  useTele.addEventListener('click', () => {
    const notes = loadSettings().notes
    notesText.value = notes
    setText(notesNote, notes ? 'The Studio\'s speaker notes (the teleprompter).' : 'The Studio has no speaker notes on this computer.')
  })
  useAi.addEventListener('click', () => void voCall<{ outputs?: Record<string, { text?: string }> }>(`/api/ai/recordings/${encodeURIComponent(ctx.rec.id)}`).then((ai) => {
    const text = ai.outputs?.['speaker-notes']?.text ?? ''
    if (text) notesText.value = text
    setText(notesNote, text ? 'The AI speaker notes of this recording.' : 'No AI speaker notes yet: make them in the AI panel, Extras.')
  }, (e: Error) => setText(notesNote, e.message)))
  notesCancel.addEventListener('click', () => dialog.close())
  notesApply.addEventListener('click', () => {
    const notes = notesText.value.trim()
    if (!notes) return
    dialog.close()
    void run('Making lines from the notes...', async () => { await put({ fromNotes: notes }); say('Lines made from the notes. Make them to hear them.') })
  })
  fromNotes.addEventListener('click', () => {
    if (!notesText.value) notesText.value = loadSettings().notes
    setText(notesNote, '')
    dialog.showModal()
  })
  ctx.signal.addEventListener('abort', () => { if (dialog.open) dialog.close() })

  const root = h('section', { class: 'vo-panel', 'data-vo-panel': '', 'data-busy': 'false' },
    line,
    h('div', { class: 'vo-recording' },
      h('label', { class: 'vo-inline' }, toggle(onInput), h('span', {}, 'On')),
      h('label', { class: 'vo-inline' }, h('span', {}, 'Voice'), recVoice),
      h('label', { class: 'vo-inline' }, h('span', {}, 'Speed'), recSpeed)),
    h('div', { class: 'vo-actions' }, ...actions),
    list,
    h('div', { class: 'vo-add' }, addText, add),
    status,
    listen,
    dialog)

  draw()
  void voCall<VoState>(base).then(show, (e: Error) => { setText(line, e.message) })
  void voVoices().then((v) => {
    voices = v
    fillVoices(recVoice, v, recVoiceFirst)
    for (const el of rows.values()) {
      const sel = el.querySelector<HTMLSelectElement>('[data-vo-voice]')!
      fillVoices(sel, v, sel.querySelector('option[value=""]'))
    }
    draw()
  }, () => say('The built-in voice is not set up yet: set it up once in Settings, Voice.'))
  window.addEventListener(VO_EVENT, (e) => {
    const s = (e as CustomEvent<VoState>).detail
    if (s.id === ctx.rec.id && s !== state) { state = s; draw() }
  }, { signal: ctx.signal })
  return root
}

export const DUCK_ATTACK_MS = 150
export const DUCK_RELEASE_MS = 400
export const DUCK_TICK_MS = 40

export function duckGain(ms: number, spans: readonly { atMs: number; durationMs: number }[], level: number): number {
  let k = 0
  for (const s of spans) {
    if (s.durationMs <= 0) continue
    const up = (ms - s.atMs + DUCK_ATTACK_MS) / DUCK_ATTACK_MS
    const down = (s.atMs + s.durationMs + DUCK_RELEASE_MS - ms) / DUCK_RELEASE_MS
    k += Math.min(1, Math.max(0, Math.min(up, down)))
  }
  return 1 - (1 - Math.min(1, Math.max(0, level))) * Math.min(1, k)
}

export class Ducker {
  private readonly held = new Map<HTMLMediaElement, { base: number; last: number }>()

  apply(els: readonly HTMLMediaElement[], gain: number): void {
    for (const el of els) {
      let d = this.held.get(el)
      if (!d) {
        if (gain >= 1) continue
        d = { base: el.volume, last: el.volume }
        this.held.set(el, d)
      }
      if (Math.abs(el.volume - d.last) > 0.001) d.base = el.volume
      const want = Math.min(1, Math.max(0, d.base * gain))
      if (Math.abs(el.volume - want) > 0.0005) el.volume = want
      d.last = el.volume
      if (gain >= 1) this.held.delete(el)
    }
  }

  release(): void {
    for (const [el, d] of this.held) if (Math.abs(el.volume - d.last) <= 0.001) el.volume = d.base
    this.held.clear()
  }
}

export function voiceoverLayer(ctx: PlayerContext): HTMLElement | null {
  if (ctx.demo) return null
  const layer = h('div', { class: 'vo-layer', 'data-vo-layer': '', hidden: true, 'aria-hidden': 'true' })
  const lines = new Map<string, { el: HTMLAudioElement; atMs: number; durationMs: number }>()
  const ducker = new Ducker()
  let state: VoState | null = null
  let timer: ReturnType<typeof setInterval> | undefined
  const lead = (): HTMLMediaElement | undefined => ctx.video ?? ctx.media()[0]
  const ours = (el: HTMLMediaElement): boolean => [...lines.values()].some((l) => l.el === el)

  const duck = (playing: boolean, ms: number): void => {
    if (!playing || !state?.on || !state.duck) { ducker.release(); return }
    ducker.apply(ctx.media().filter((el) => !ours(el)), duckGain(ms, [...lines.values()], state.duckLevel))
  }

  const follow = (): void => {
    const l = lead()
    const playing = Boolean(l && !l.paused && !l.ended)
    const ms = ctx.now()
    for (const v of lines.values()) {
      const at = (ms - v.atMs) / 1000
      const end = Number.isFinite(v.el.duration) ? v.el.duration : v.durationMs / 1000
      if (!state?.on || at < 0 || at >= end) { if (!v.el.paused) v.el.pause(); continue }
      if (Math.abs(v.el.currentTime - at) > 0.15) v.el.currentTime = at
      if (l && v.el.playbackRate !== l.playbackRate) v.el.playbackRate = l.playbackRate
      if (playing) { if (v.el.paused) void v.el.play().catch(() => undefined) }
      else if (!v.el.paused) v.el.pause()
    }
    duck(playing, ms)
  }

  const sync = (s: VoState): void => {
    state = s
    const want = new Map(s.lines.filter((l) => l.file && l.text.trim()).map((l) => [l.file!, l]))
    for (const [file, v] of lines) if (!want.has(file)) { v.el.pause(); v.el.remove(); lines.delete(file) }
    for (const [file, l] of want) {
      const have = lines.get(file)
      if (have) { have.atMs = l.atMs; have.durationMs = l.durationMs ?? 0; continue }
      const el = h('audio', { preload: 'auto', src: ctx.src(file), 'data-vo-voice-line': l.stepId }) as HTMLAudioElement
      layer.append(el)
      lines.set(file, { el, atMs: l.atMs, durationMs: l.durationMs ?? 0 })
    }
    follow()
  }

  const start = (): void => { clearInterval(timer); timer = setInterval(follow, DUCK_TICK_MS); follow() }
  const stop = (): void => { clearInterval(timer); timer = undefined; follow() }
  const watch = (el: HTMLMediaElement | undefined): void => {
    if (!el) return
    el.addEventListener('play', start, { signal: ctx.signal })
    el.addEventListener('pause', stop, { signal: ctx.signal })
    el.addEventListener('ended', stop, { signal: ctx.signal })
    el.addEventListener('seeked', follow, { signal: ctx.signal })
    el.addEventListener('ratechange', follow, { signal: ctx.signal })
  }
  watch(lead())
  ctx.onTime(() => follow())
  ctx.signal.addEventListener('abort', () => {
    clearInterval(timer)
    for (const v of lines.values()) v.el.pause()
    ducker.release()
  })
  window.addEventListener(VO_EVENT, (e) => {
    const s = (e as CustomEvent<VoState>).detail
    if (s.id === ctx.rec.id) sync(s)
  }, { signal: ctx.signal })
  void voCall<VoState>(`/api/voiceover/${encodeURIComponent(ctx.rec.id)}`).then(sync, () => undefined)
  return layer
}

export async function voiceoverLanes(id: string, src: (file: string) => string, bed: readonly { el: HTMLMediaElement; offsetMs: number }[] = [], signal?: AbortSignal): Promise<{ el: HTMLAudioElement; offsetMs: number }[]> {
  const s = await voCall<VoState>(`/api/voiceover/${encodeURIComponent(id)}`).catch(() => null)
  if (!s?.on) return []
  const made = s.lines.filter((l) => l.file && l.text.trim())
  const lanes = made.map((l) => {
    const el = h('audio', { preload: 'auto', src: src(l.file!), 'data-vo-lane': l.stepId }) as HTMLAudioElement
    el.hidden = true
    return { el, offsetMs: l.atMs }
  })
  const lead = bed[0]
  if (!lead || !s.duck || lanes.length === 0) return lanes
  const spans = made.map((l) => ({ atMs: l.atMs, durationMs: l.durationMs ?? 0 }))
  const els = bed.map((b) => b.el)
  const ducker = new Ducker()
  let timer: ReturnType<typeof setInterval> | undefined
  const tick = (): void => {
    if (lead.el.paused || lead.el.ended) { ducker.release(); return }
    ducker.apply(els, duckGain(lead.el.currentTime * 1000 + lead.offsetMs, spans, s.duckLevel))
  }
  const stop = (): void => { clearInterval(timer); timer = undefined; ducker.release() }
  lead.el.addEventListener('play', () => { clearInterval(timer); timer = setInterval(tick, DUCK_TICK_MS); tick() }, { signal })
  lead.el.addEventListener('pause', stop, { signal })
  lead.el.addEventListener('ended', stop, { signal })
  lead.el.addEventListener('seeked', tick, { signal })
  signal?.addEventListener('abort', stop, { once: true })
  return lanes
}
