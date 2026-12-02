import { h } from './dom.js'
import type { StudioContext } from './features/registry.js'
import { loadSettings } from './studio-settings.js'
import { button, icon, toggle } from './view-kit.js'
import { fillVoices, MAX_SPEED, MIN_SPEED, voCall, voPreview, voVoices, type VoEngine, type VoSettings } from './voiceover-panel.js'

export const VOICE_SETTINGS = {
  voice: 'af_heart',
  speed: 1,
  duck: true,
  duckLevel: 0.25,
  loudness: true,
} as const satisfies VoSettings

export function voiceStudioPanel(ctx: StudioContext): HTMLElement {
  const state = h('p', { class: 'vo-studio-state', 'data-vo-studio-state': '' }, 'Looking...')
  const voice = h('select', { class: 'vo-select', 'data-vo-studio-voice': '', 'aria-label': 'Voice', disabled: true }) as HTMLSelectElement
  voice.append(h('option', { value: VOICE_SETTINGS.voice }, VOICE_SETTINGS.voice))
  const speed = h('input', { type: 'number', class: 'vo-speed', min: String(MIN_SPEED), max: String(MAX_SPEED), step: '0.05', 'data-vo-studio-speed': '', 'aria-label': 'Speed' }) as HTMLInputElement
  const line = h('input', { type: 'text', class: 'vo-text', maxlength: '400', 'data-vo-studio-text': '', placeholder: 'A line to hear, or the prompter', 'aria-label': 'Words to preview' }) as HTMLInputElement
  const preview = button('Preview', 'play', { 'data-vo-studio-preview': '', disabled: true })
  const status = h('p', { class: 'vo-status', 'data-vo-studio-status': '', role: 'status' }, '')
  const said = h('audio', { preload: 'none', 'data-vo-studio-audio': '' }) as HTMLAudioElement
  let url = ''
  const show = (out: VoEngine): void => {
    const e = out.engine
    const job = e.job?.state === 'running'
    state.textContent = !e.platform.supported ? e.platform.note
      : job ? 'The built-in voice is being set up (Settings, Voice).'
        : e.ready ? `Built-in voice ready: ${out.settings.voice} at ${out.settings.speed}x.` : 'The built-in voice is not set up: set it up once in Settings, Voice.'
    if (document.activeElement !== voice) voice.value = out.settings.voice
    if (document.activeElement !== speed) speed.value = String(out.settings.speed)
    voice.disabled = !e.ready
    preview.disabled = !e.ready
    if (e.ready) void voVoices().then((v) => fillVoices(voice, v, null), () => undefined)
  }
  const save = (patch: Partial<VoSettings>): void => {
    status.textContent = 'Saving...'
    void voCall<VoEngine>('/api/voiceover/-/settings', 'PUT', patch).then((out) => { show(out); status.textContent = 'Saved in Settings, Voice.' }, (e: Error) => { status.textContent = e.message })
  }
  voice.addEventListener('change', () => save({ voice: voice.value }))
  speed.addEventListener('change', () => {
    const n = Number(speed.value)
    if (Number.isFinite(n)) save({ speed: Math.min(MAX_SPEED, Math.max(MIN_SPEED, n)) })
  })
  preview.addEventListener('click', () => {
    const prompter = document.querySelector<HTMLTextAreaElement>('[data-studio-notes]')?.value ?? loadSettings().notes
    const text = (line.value.trim() || prompter.trim()).slice(0, 400)
    if (!text) { status.textContent = 'Type a line, or write the prompter first.'; return }
    status.textContent = 'Speaking...'
    void voPreview(text, voice.value, Number(speed.value) || undefined).then(async (blob) => {
      if (url) URL.revokeObjectURL(url)
      url = URL.createObjectURL(blob)
      said.src = url
      await said.play()
      status.textContent = line.value.trim() ? 'Preview, not saved.' : 'The prompter\'s first words, not saved.'
    }).catch((e: Error) => { status.textContent = e.message })
  })
  ctx.signal.addEventListener('abort', () => { said.pause(); if (url) URL.revokeObjectURL(url) })
  void voCall<VoEngine>('/api/voiceover/-/status').then(show, (e: Error) => { state.textContent = e.message })
  return h('section', { class: 'rv-panel vo-studio', 'data-vo-studio': '', 'data-studio-tab': 'voice' },
    h('header', { class: 'rv-panel-head' }, icon('mic', 14), h('span', { class: 'rv-panel-title' }, 'Voice-over')),
    h('div', { class: 'rv-panel-body' },
      state,
      h('div', { class: 'vo-studio-row' }, voice, speed),
      h('div', { class: 'vo-studio-row' }, line, preview),
      status,
      h('p', { class: 'rv-hint vo-studio-hint' }, 'After Save, the take\'s chapters (script paragraphs or marks with text) become voice-over lines in the player\'s Voice-over tab, spoken with this voice.'),
      said))
}

function row(label: string, hint: string, control: HTMLElement, attrs: Record<string, string> = {}): HTMLElement {
  return h('div', { class: 'settings-row', ...attrs }, h('div', { class: 'settings-label' }, h('strong', {}, label), h('span', {}, hint)), control)
}

const mb = (bytes: number): string => `${(bytes / 1_000_000).toFixed(bytes >= 10_000_000 ? 0 : 1)} MB`
const db = (level: number): string => (level <= 0 ? 'silent' : `${(20 * Math.log10(level)).toFixed(0)} dB`)

export function voiceSettings(): HTMLElement {
  const state = h('span', { class: 'settings-value vo-set-state', 'data-vo-engine-state': '' }, 'Looking...')
  const bar = h('progress', { class: 'vo-progress', max: '1', value: '0', 'data-vo-progress': '', 'data-running': 'false', 'aria-label': 'Setup progress', 'aria-hidden': 'true' }) as HTMLProgressElement
  const setup = h('button', { type: 'button', class: 'btn btn-primary', 'data-vo-setup': '', disabled: true }, 'Set up') as HTMLButtonElement
  const cancel = h('button', { type: 'button', class: 'btn', 'data-vo-cancel': '', disabled: true }, 'Cancel') as HTMLButtonElement
  const remove = h('button', { type: 'button', class: 'btn', 'data-vo-remove-engine': '', disabled: true }, 'Remove') as HTMLButtonElement
  const platform = h('p', { class: 'vo-set-note', 'data-vo-platform': '' }, '')
  const voice = h('select', { class: 'vo-select vo-set-voice', 'data-vo-set': 'voice', 'aria-label': 'Voice' }) as HTMLSelectElement
  voice.append(h('option', { value: VOICE_SETTINGS.voice }, VOICE_SETTINGS.voice))
  const speed = h('input', { type: 'range', min: String(MIN_SPEED), max: String(MAX_SPEED), step: '0.05', class: 'vo-range', 'data-vo-set': 'speed', 'aria-label': 'Speed' }) as HTMLInputElement
  const speedOut = h('output', { class: 'vo-range-out', 'data-vo-speed-out': '' }, '1.00x')
  const duck = h('input', { 'data-vo-set': 'duck', 'aria-label': 'Duck the recording under the voice' }) as HTMLInputElement
  const level = h('input', { type: 'range', min: '0', max: '1', step: '0.05', class: 'vo-range', 'data-vo-set': 'duck-level', 'aria-label': 'Ducked level' }) as HTMLInputElement
  const levelOut = h('output', { class: 'vo-range-out', 'data-vo-level-out': '' }, '')
  const loud = h('input', { 'data-vo-set': 'loudness', 'aria-label': 'Even loudness' }) as HTMLInputElement
  const sample = h('input', { type: 'text', class: 'vo-text', maxlength: '400', 'data-vo-sample': '', value: 'This is how the voice-over sounds in FormREC.', 'aria-label': 'Words to preview' }) as HTMLInputElement
  const preview = h('button', { type: 'button', class: 'btn', 'data-vo-preview': '', disabled: true }, 'Preview') as HTMLButtonElement
  const said = h('audio', { preload: 'none', 'data-vo-preview-audio': '' }) as HTMLAudioElement
  const note = h('span', { class: 'settings-value vo-set-state', 'data-vo-set-state': '', role: 'status' }, '')
  let poll: ReturnType<typeof setTimeout> | undefined
  let url = ''

  const showSettings = (s: VoSettings): void => {
    if (document.activeElement !== voice) voice.value = s.voice
    if (document.activeElement !== speed) speed.value = String(s.speed)
    speedOut.textContent = `${s.speed.toFixed(2)}x`
    duck.checked = s.duck
    if (document.activeElement !== level) level.value = String(s.duckLevel)
    levelOut.textContent = db(s.duckLevel)
    level.disabled = !s.duck
    loud.checked = s.loudness
  }
  const showEngine = (e: VoEngine['engine']): void => {
    const job = e.job?.state === 'running' ? e.job : null
    state.textContent = !e.platform.supported ? 'Not available on this computer'
      : job ? `Setting up: ${job.step === 'model' ? `the voice model, ${mb(job.done)} of ${mb(job.total)}` : job.step === 'runtime' ? 'the speech runtime' : 'Python'}`
        : e.ready ? (e.bytes >= 1_000_000 ? `Ready, ${mb(e.bytes)} in the data folder` : 'Ready')
          : e.job?.state === 'failed' ? `Setup failed: ${e.job.error}` : 'Not set up'
    bar.max = job?.total || 1
    bar.value = job ? job.done : e.ready ? 1 : 0
    bar.dataset['running'] = String(Boolean(job))
    bar.setAttribute('aria-hidden', String(!job))
    setup.disabled = !e.platform.supported || Boolean(job) || e.ready
    cancel.disabled = !job
    remove.disabled = Boolean(job) || (!e.ready && !e.runtime && !e.model)
    preview.disabled = !e.ready
    voice.disabled = !e.ready
    platform.textContent = e.platform.supported ? `Kokoro-82M (${e.source.licence}), made offline on this computer with ${e.source.package}. Downloaded once from ${e.source.release}` : e.platform.note
    clearTimeout(poll)
    if (job) poll = setTimeout(load, 1000)
    if (e.ready) void voVoices().then((v) => fillVoices(voice, v, null), () => undefined)
  }
  const show = (out: VoEngine): void => { showEngine(out.engine); showSettings(out.settings) }
  const load = (): void => { void voCall<VoEngine>('/api/voiceover/-/status').then(show, (e: Error) => { state.textContent = e.message }) }
  const save = (patch: Partial<VoSettings>): void => {
    note.textContent = 'Saving...'
    void voCall<VoEngine>('/api/voiceover/-/settings', 'PUT', patch).then((out) => { show(out); note.textContent = 'Saved.' }, (e: Error) => { note.textContent = e.message })
  }

  setup.addEventListener('click', () => void voCall<VoEngine>('/api/voiceover/-/setup', 'POST').then(show, (e: Error) => { note.textContent = e.message }))
  cancel.addEventListener('click', () => void voCall<VoEngine>('/api/voiceover/-/cancel', 'POST').then(show, (e: Error) => { note.textContent = e.message }))
  remove.addEventListener('click', () => {
    if (!confirm('Remove the built-in voice (the speech runtime and the voice model) from the data folder? Voice-overs already made stay.')) return
    void voCall<VoEngine>('/api/voiceover/-/setup', 'DELETE').then(show, (e: Error) => { note.textContent = e.message })
  })
  voice.addEventListener('change', () => save({ voice: voice.value }))
  speed.addEventListener('input', () => { speedOut.textContent = `${Number(speed.value).toFixed(2)}x` })
  speed.addEventListener('change', () => save({ speed: Number(speed.value) }))
  duck.addEventListener('change', () => save({ duck: duck.checked }))
  level.addEventListener('input', () => { levelOut.textContent = db(Number(level.value)) })
  level.addEventListener('change', () => save({ duckLevel: Number(level.value) }))
  loud.addEventListener('change', () => save({ loudness: loud.checked }))
  preview.addEventListener('click', () => {
    const text = sample.value.trim()
    if (!text) return
    note.textContent = 'Speaking...'
    void voPreview(text, voice.value, Number(speed.value)).then(async (blob) => {
      if (url) URL.revokeObjectURL(url)
      url = URL.createObjectURL(blob)
      said.src = url
      await said.play()
      note.textContent = ''
    }).catch((e: Error) => { note.textContent = e.message })
  })

  load()
  return h('div', { class: 'vo-settings', 'data-vo-settings': '' },
    h('div', { class: 'settings-group' },
      row('Built-in voice', 'Kokoro speaks voice-overs and Replace with speech on this computer, offline. Set it up once: about 510 MB into the data folder (the voice model, 340 MB, and its speech runtime).', h('div', { class: 'vo-set-engine' }, state, bar)),
      row('Setup', 'Cancel stops a setup in progress; Remove deletes the runtime and the model.', h('div', { class: 'vo-set-buttons' }, setup, cancel, remove)),
      h('div', { class: 'settings-row vo-set-note-row' }, platform)),
    h('div', { class: 'settings-group' },
      row('Voice', 'The default voice of every voice-over. A recording, or one line, can have its own in the player\'s Voice-over panel.', voice),
      row('Speed', 'From 0.5x to 2x.', h('div', { class: 'vo-range-row' }, speed, speedOut)),
      row('Duck the recording', 'Lower the recording\'s own sound while a line speaks, and bring it back after.', toggle(duck)),
      row('Ducked level', 'How far down the recording goes under the voice.', h('div', { class: 'vo-range-row' }, level, levelOut)),
      row('Even loudness', 'Bring every line to the same loudness (-16 LUFS) in exports and share pages.', toggle(loud))),
    h('div', { class: 'settings-group' },
      row('Preview', 'Hear the voice and speed above. Nothing is saved.', h('div', { class: 'vo-set-preview' }, sample, preview)),
      row('State', 'What the last change did.', note)),
    said)
}
