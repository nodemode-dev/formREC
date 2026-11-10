/**
 * Settings, Transcripts: the whisper.cpp engine and what the installed build can do (Metal, CUDA, Vulkan, Core ML,
 * OpenVINO), every model with its size and speed note and a Download, Resume or Delete button and progress, how
 * transcription runs (Auto, CPU or GPU; threads; language; translate to English; speakers in one mixed track), live
 * captions and automatic transcription. Rows have fixed heights and values are set in place, so nothing moves when the
 * status arrives.
 */
import { h } from '../dom.js'
import { toggle } from '../view-kit.js'
import { call, megabytes, type ModelInfo, type Status } from './transcripts-api.js'

const DEVICES: [string, string][] = [['auto', 'Auto (GPU when this build has one)'], ['cpu', 'CPU only'], ['gpu', 'GPU']]
const MIXED: [string, string][] = [['off', 'Off'], ['tinydiarize', 'Speaker 1, Speaker 2 (tinydiarize, English)']]

function select(attrs: Record<string, string>, options: [string, string][]): HTMLSelectElement {
  return h('select', attrs, ...options.map(([v, label]) => h('option', { value: v }, label))) as HTMLSelectElement
}

const isBusy = (m: ModelInfo | undefined): boolean => Boolean(m?.job && (m.job.state === 'queued' || m.job.state === 'running'))

function modelState(m: ModelInfo): string {
  if (isBusy(m)) return `Downloading ${Math.round(m.job!.progress * 100)}%`
  if (m.present) return 'Downloaded'
  if (m.job?.state === 'error') return m.job.message
  if (m.partialBytes > 0) return `Paused at ${Math.round((m.partialBytes / m.bytes) * 100)}%`
  return 'Not downloaded'
}

export function settingsPage(): HTMLElement {
  const v = (key: string, text: string): HTMLElement => h('span', { class: 'settings-value', 'data-transcripts-setting': key, 'data-titled': '' }, text)
  const row = (title: string, hint: string, control: HTMLElement): HTMLElement =>
    h('div', { class: 'settings-row' }, h('div', { class: 'settings-label' }, h('strong', {}, title), h('span', {}, hint)), control)

  const model = select({ 'data-transcripts-model': '', 'aria-label': 'Model' }, [['base', 'Base']])
  const language = select({ 'data-transcripts-default-language': '', 'aria-label': 'Language' }, [['auto', 'Detect from the first 30 seconds']])
  const auto = select({ 'data-transcripts-auto': '', 'aria-label': 'Transcribe automatically' }, [['off', 'Off'], ['on', 'After each recording is saved']])
  const device = select({ 'data-transcripts-device': '', 'aria-label': 'Run on' }, DEVICES)
  const threads = h('input', { type: 'number', min: '0', max: '64', step: '1', value: '0', 'data-transcripts-threads': '', 'aria-label': 'Threads (0 picks for you)' }) as HTMLInputElement
  const translateInput = h('input', { 'data-transcripts-translate': '', 'aria-label': 'Translate to English' }) as HTMLInputElement
  const mixed = select({ 'data-transcripts-mixed': '', 'aria-label': 'Speakers in one mixed track' }, MIXED)
  const liveModel = select({ 'data-transcripts-live-model': '', 'aria-label': 'Model for live captions' }, [['auto', 'The smallest downloaded']])

  // One row per model, drawn once with its buttons; text, progress and the buttons' state are set in place.
  const rows = new Map<string, { li: HTMLElement; state: HTMLElement; bar: HTMLProgressElement; get: HTMLButtonElement; del: HTMLButtonElement }>()
  const list = h('ul', { class: 'tx-models', 'data-transcripts-models': '' })
  const ensureRows = (models: ModelInfo[]): void => {
    for (const m of models) {
      if (rows.has(m.name)) continue
      const state = h('span', { class: 'tx-model-state', 'data-transcripts-model-state': m.name }, 'Not downloaded')
      const bar = h('progress', { class: 'tx-model-bar', max: '1', value: '0', 'aria-label': `${m.label} download` }) as HTMLProgressElement
      const get = h('button', { type: 'button', class: 'btn', 'data-transcripts-model-download': m.name }, 'Download') as HTMLButtonElement
      const del = h('button', { type: 'button', class: 'btn', 'data-transcripts-model-delete': m.name }, 'Delete') as HTMLButtonElement
      const li = h('li', { class: 'tx-model', 'data-transcripts-model-row': m.name },
        h('div', { class: 'tx-model-text' }, h('strong', {}, `${m.label} (${megabytes(m.bytes)})`), h('span', {}, m.speed)),
        h('div', { class: 'tx-model-side' }, state, bar), get, del)
      rows.set(m.name, { li, state, bar, get, del })
      list.append(li)
      get.addEventListener('click', () => {
        const where = new URL(m.url)
        if (!confirm(`Download the ${m.label} model (${megabytes(m.bytes)}) from ${where.host}${where.pathname.split('/resolve/')[0]} into the data folder? A cut download resumes where it stopped.`)) return
        get.disabled = true
        void call(`/api/transcripts/models/${encodeURIComponent(m.name)}`, 'POST').then(refresh, (e: Error) => { state.textContent = e.message })
      })
      del.addEventListener('click', () => {
        if (!confirm(`Delete the ${m.label} model from this computer? You can download it again.`)) return
        void call(`/api/transcripts/models/${encodeURIComponent(m.name)}`, 'DELETE').then(refresh, (e: Error) => { state.textContent = e.message })
      })
    }
  }

  const page = h('div', { 'data-transcripts-settings': '' },
    h('div', { class: 'settings-group' },
      row('Engine', 'whisper.cpp on this computer: FORMREC_WHISPER, or whisper-cli on PATH (for example brew install whisper-cpp). Nothing leaves this computer.', v('engine', 'Checking')),
      row('This build', 'What the installed whisper.cpp can use, read from its own output. Metal, CUDA and Vulkan run on the graphics chip; Core ML and OpenVINO speed up the encoder.', v('build', 'Checking')),
      row('FFmpeg', 'Reads the recording\'s sound for whisper.cpp.', v('ffmpeg', 'Checking')),
    ),
    h('div', { class: 'settings-group' },
      row('Model', 'Downloaded only when you click Download below, into the data folder, and checked against the checksums in whisper.cpp\'s models README. Models ending in .en know English only.', model),
      row('Model file', 'The chosen model on this computer.', v('model-state', 'Checking')),
    ),
    h('div', { class: 'settings-group tx-models-group' }, list),
    h('div', { class: 'settings-group' },
      row('Run on', 'Auto leaves it to whisper.cpp, which uses a graphics chip when its build has one. CPU forces it off (-ng).', device),
      row('Threads', 'CPU threads for whisper.cpp (-t). 0 picks one fewer than this computer has.', threads),
      row('Language', 'Detected, or the one most recordings are in. Each recording can be transcribed again in another.', language),
      row('Translate to English', 'Write the transcript in English whatever language was spoken (-tr). Needs a model without .en.', toggle(translateInput)),
      row('Speakers in one mixed track', 'Recordings keep each microphone and guest on their own track, and each is labelled with its person. For a single mixed track, tinydiarize marks who is talking; it needs the Small (English, speaker turns) model.', mixed),
      row('Transcribe automatically', 'Starts a background transcription when a recording is saved. Walkthroughs always get theirs from their captions.', auto),
    ),
    h('div', { class: 'settings-group' },
      row('Live captions', 'Switch them on in the studio. They are shown while you record and are never part of the recording.', v('live', 'Checking')),
      row('Model for live captions', 'A small model keeps up with speech; larger ones fall behind on a CPU.', liveModel),
    ),
    h('p', { class: 'settings-note' }, 'Without whisper.cpp, import a VTT, SRT or TXT file, or paste a transcript, in the player\'s Transcript tab. Caption translation uses the AI provider in Settings, AI, when one is set up.'))

  const set = (key: string, text: string): void => {
    const el = page.querySelector<HTMLElement>(`[data-transcripts-setting="${key}"]`)
    if (el && el.textContent !== text) { el.textContent = text; el.title = text }
  }
  const fill = (target: HTMLSelectElement, options: [string, string][]): void => {
    if (target.options.length === options.length && options.every(([val, label], i) => target.options[i]?.value === val && target.options[i]?.textContent === label)) return
    target.replaceChildren(...options.map(([val, label]) => h('option', { value: val }, label)))
  }
  /** A control the person is using keeps what they typed. */
  const setValue = (el: HTMLInputElement | HTMLSelectElement, value: string): void => {
    if (document.activeElement !== el && el.value !== value) el.value = value
  }

  let polling = false
  async function refresh(): Promise<void> {
    let st: Status
    try {
      st = await call<Status>('/api/transcripts/status')
    } catch {
      set('engine', 'Not available')
      return
    }
    set('engine', st.engine.available ? `Found: ${st.engine.path ?? st.engine.name}` : 'Not installed')
    const caps = st.capabilities
    set('build', !st.engine.available ? 'Not installed' : !caps?.probed ? 'Read after the first model is downloaded' : caps.backends.length ? `${caps.backends.join(', ')}${caps.gpu ? '' : ', CPU'}` : 'CPU only')
    set('ffmpeg', st.ffmpeg.available ? 'Found' : 'Not installed')
    set('live', st.live.mode === 'none' ? st.live.message : st.live.mode === 'stream' ? 'whisper-stream (the computer\'s microphone)' : `Every few seconds, with the ${st.live.model ?? 'smallest'} model`)
    if (language.options.length === 1) language.append(...st.languages.map(([c, n]) => h('option', { value: c }, n)))
    ensureRows(st.models)
    fill(model, st.models.map((m) => [m.name, `${m.label}, ${megabytes(m.bytes)}${m.present ? ', downloaded' : ''}`]))
    fill(liveModel, [['auto', 'The smallest downloaded'], ...st.models.filter((m) => !m.tdrz).map((m): [string, string] => [m.name, m.label])])
    setValue(model, st.settings.model)
    setValue(language, st.settings.language)
    setValue(auto, st.settings.auto ? 'on' : 'off')
    setValue(device, st.settings.device)
    setValue(threads, String(st.settings.threads))
    setValue(mixed, st.settings.mixedSpeakers)
    setValue(liveModel, st.settings.liveModel)
    translateInput.checked = st.settings.translate
    const chosen = st.models.find((x) => x.name === model.value)
    set('model-state', chosen ? modelState(chosen) : 'Checking')
    let anyBusy = false
    for (const m of st.models) {
      const r = rows.get(m.name)
      if (!r) continue
      const busy = isBusy(m)
      anyBusy ||= busy
      const text = modelState(m)
      if (r.state.textContent !== text) { r.state.textContent = text; r.state.title = text }
      r.bar.value = m.present ? 1 : busy ? m.job!.progress : m.partialBytes / m.bytes
      r.get.textContent = m.partialBytes > 0 && !m.present ? 'Resume' : 'Download'
      r.get.disabled = busy || m.present
      r.del.disabled = busy || (!m.present && m.partialBytes === 0)
      r.li.dataset['present'] = String(m.present)
    }
    if (anyBusy && !polling) {
      polling = true
      setTimeout(() => { polling = false; void refresh() }, 800)
    }
  }
  const put = (patch: Record<string, unknown>): void => { void call('/api/transcripts/settings', 'PUT', patch).then(refresh, () => undefined) }
  model.addEventListener('change', () => put({ model: model.value }))
  language.addEventListener('change', () => put({ language: language.value }))
  auto.addEventListener('change', () => put({ auto: auto.value === 'on' }))
  device.addEventListener('change', () => put({ device: device.value }))
  mixed.addEventListener('change', () => put({ mixedSpeakers: mixed.value }))
  liveModel.addEventListener('change', () => put({ liveModel: liveModel.value }))
  translateInput.addEventListener('change', () => put({ translate: translateInput.checked }))
  threads.addEventListener('change', () => put({ threads: Math.max(0, Math.min(64, Math.floor(Number(threads.value) || 0))) }))
  // Filled before anyone opens Settings, and again each time the Transcripts tab is chosen.
  void refresh()
  document.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('[data-settings-tab="transcripts"], [data-settings-open="transcripts"]')) void refresh()
  })
  return page
}
