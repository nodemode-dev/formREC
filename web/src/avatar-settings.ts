/**
 * Settings, AI avatar and voice (Loom R2-45): how the avatar looks and who speaks the voice-over.
 *
 * - Look: three drawn looks (friendly, minimal, robot) or your own photo. A photo is one still picture; FormRec animates
 *   it as a 2D puppet on this computer (the mouth and eyelids warp with the lip sync), with no model and no network. You
 *   place three markers on it (the eyes and the mouth), saved with the photo. A live preview moves with a sample speech.
 * - Voice: the built-in voice (Kokoro, set up in Settings, Voice), or your own text-to-speech service: an OpenAI-compatible
 *   /v1/audio/speech endpoint (OpenAI or a server you run) or ElevenLabs, with the key kept on this computer (ai/tts-key.json,
 *   0600, never shown again). The browser's own voices can be tried here; a browser cannot hand its speech to FormRec, so a
 *   saved voice-over always comes from one of the first two.
 * Rows have fixed heights and the preview's box is reserved; values are filled in place once the server answers.
 */
import { api, token } from './api.js'
import { h } from './dom.js'
import { AvatarMotion } from './avatar-motion.js'
import { DEFAULT_LANDMARKS, LOOKS, LOOK_LABEL, type Landmarks } from './avatar-draw.js'
import { encode, type VisemeFrame } from './avatar-visemes.js'
import { PhotoFace, SvgFace, type Face } from './avatar-render.js'

type LookChoice = (typeof LOOKS)[number] | 'photo'
interface Tts { engine: 'local' | 'openai' | 'elevenlabs'; url?: string; model?: string; voice?: string; speed?: number }
interface Settings { tts: Tts; hasTtsKey: boolean; ttsKeyEnd?: string; avatar: { look: LookChoice; photo?: { file: string; landmarks: Landmarks } } }

const engines = { local: 'Built-in voice (Kokoro, this computer)', openai: 'OpenAI-compatible service', elevenlabs: 'ElevenLabs' } as const
const hints: Record<Tts['engine'], string> = {
  local: 'No network after its one-time setup. Its voice and speed are chosen in Settings, Voice.',
  openai: 'POST <url>/v1/audio/speech. Voice is a name such as alloy; model such as gpt-4o-mini-tts.',
  elevenlabs: 'POST <url>/v1/text-to-speech/<voice id>. Voice is the voice id; model such as eleven_multilingual_v2.',
}

/** A short sample of speech for the preview: an open sound, a round one, a spread one, rest. */
const SAMPLE = ((): string => {
  const run = (viseme: VisemeFrame['viseme'], level: number, n: number): VisemeFrame[] => Array.from({ length: n }, () => ({ viseme, level }))
  return encode([...run('rest', 0, 40), ...run('ah', 3, 35), ...run('mbp', 0, 6), ...run('oo', 3, 30), ...run('eh', 2, 25), ...run('ee', 2, 25), ...run('ss', 1, 15), ...run('ah', 2, 30), ...run('rest', 0, 60)])
})()

function row(label: string, hint: string, control: HTMLElement, attrs: Record<string, string> = {}): HTMLElement {
  return h('div', { class: 'settings-row', ...attrs }, h('div', { class: 'settings-label' }, h('strong', {}, label), h('span', {}, hint)), control)
}

const put = (patch: Record<string, unknown>): Promise<Settings> => api.json<Settings>('/api/ai/settings', 'PUT', patch)

export function avatarSettings(): HTMLElement {
  let settings: Settings | undefined
  let landmarks: Landmarks = DEFAULT_LANDMARKS
  const state = h('span', { class: 'settings-value ai-set-state', 'data-avatar-set-state': '' }, '')

  // ---- the preview, a box of fixed size, redrawn from a looping sample of speech
  const stage = h('div', { class: 'av-preview', 'data-avatar-look': 'classic', 'data-avatar-preview': '' })
  const markers = h('div', { class: 'av-markers', 'data-avatar-markers': '', hidden: true },
    ...(['eyeL', 'eyeR', 'mouth'] as const).map((k) => h('button', { type: 'button', class: 'av-marker', 'data-avatar-marker': k, 'aria-label': k === 'mouth' ? 'Mouth position' : k === 'eyeL' ? 'Left eye position' : 'Right eye position' })))
  const frame = h('div', { class: 'av-frame' }, stage, markers)
  const motion = new AvatarMotion(SAMPLE, { seed: 7, durationMs: SAMPLE.length * 10 })
  let face: Face | undefined
  let faceKey = ''
  let raf = 0
  const draw = (now: number): void => {
    if (!frame.isConnected) { cancelAnimationFrame(raf); return }
    face?.draw(motion.poseAt(now % (SAMPLE.length * 10)))
    raf = requestAnimationFrame(draw)
  }
  const photoUrl = (): string => `/api/ai/avatar/photo?token=${encodeURIComponent(token())}&v=${Date.now()}`
  const place = (): void => {
    for (const m of markers.querySelectorAll<HTMLElement>('[data-avatar-marker]')) {
      const k = m.dataset['avatarMarker'] as 'eyeL' | 'eyeR' | 'mouth'
      m.style.setProperty('--av-x', `${landmarks[k].x * 100}%`)
      m.style.setProperty('--av-y', `${landmarks[k].y * 100}%`)
    }
  }
  const mount = (): void => {
    const s = settings
    if (!s) return
    const look = s.avatar.look
    const key = `${look}:${s.avatar.photo?.file ?? ''}`
    markers.hidden = look !== 'photo'
    stage.dataset['avatarLook'] = look === 'photo' ? 'photo' : look
    landmarks = s.avatar.photo?.landmarks ?? DEFAULT_LANDMARKS
    place()
    if (key === faceKey) return
    faceKey = key
    face?.destroy()
    face = look === 'photo' && s.avatar.photo ? new PhotoFace({ src: photoUrl(), landmarks }) : new SvgFace(look === 'photo' ? 'classic' : look)
    stage.replaceChildren(face.el)
    cancelAnimationFrame(raf)
    raf = requestAnimationFrame(draw)
  }

  // ---- the look
  const looks = h('div', { class: 'rv-seg', role: 'group', 'aria-label': 'Avatar look', 'data-avatar-looks': '' },
    ...[...LOOKS, 'photo' as const].map((l) => h('button', { type: 'button', class: 'rv-seg-item', 'data-value': l, 'aria-pressed': 'false' }, l === 'photo' ? 'My photo' : LOOK_LABEL[l])))
  const file = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', 'data-avatar-photo': '', 'aria-label': 'Your photo' }) as HTMLInputElement
  const showLook = (): void => {
    for (const b of looks.querySelectorAll<HTMLButtonElement>('button')) b.setAttribute('aria-pressed', String(b.dataset['value'] === settings?.avatar.look))
  }
  const apply = (s: Settings): void => { settings = s; showLook(); mount(); showVoice() }
  looks.addEventListener('click', (e) => {
    const value = (e.target as HTMLElement).closest<HTMLButtonElement>('button')?.dataset['value'] as LookChoice | undefined
    if (!value) return
    if (value === 'photo' && !settings?.avatar.photo) { file.click(); return }
    state.textContent = 'Saving...'
    void put({ avatar: { look: value } }).then((s) => { apply(s); state.textContent = 'Saved. Turn the avatar on in a recording to use it.' }, (err: Error) => { state.textContent = err.message })
  })
  file.addEventListener('change', () => {
    const f = file.files?.[0]
    if (!f) return
    state.textContent = 'Uploading the photo...'
    void f.arrayBuffer().then((bytes) => fetch('/api/ai/avatar/photo', { method: 'PUT', headers: { Authorization: `Bearer ${token()}`, 'Content-Type': f.type || 'application/octet-stream' }, body: bytes }))
      .then(async (res) => {
        const out = (await res.json().catch(() => ({}))) as Settings & { error?: string }
        if (!res.ok) throw new Error(out.error ?? res.statusText)
        faceKey = ''
        apply(out)
        state.textContent = 'Photo saved. Drag the markers to the eyes and the mouth.'
      })
      .catch((err: Error) => { state.textContent = err.message })
    file.value = ''
  })
  // Drag the markers; the position is saved when the pointer lets go.
  markers.addEventListener('pointerdown', (e) => {
    const m = (e.target as HTMLElement).closest<HTMLElement>('[data-avatar-marker]')
    if (!m) return
    const k = m.dataset['avatarMarker'] as 'eyeL' | 'eyeR' | 'mouth'
    m.setPointerCapture(e.pointerId)
    const move = (ev: PointerEvent): void => {
      const r = markers.getBoundingClientRect()
      const x = Math.max(0.02, Math.min(0.98, (ev.clientX - r.left) / r.width))
      const y = Math.max(0.02, Math.min(0.98, (ev.clientY - r.top) / r.height))
      landmarks = { ...landmarks, [k]: { ...landmarks[k], x, y } }
      place()
    }
    const up = (): void => {
      m.removeEventListener('pointermove', move)
      m.removeEventListener('pointerup', up)
      state.textContent = 'Saving...'
      void api.json<Settings>('/api/ai/avatar/landmarks', 'PUT', landmarks).then((s) => { faceKey = ''; apply(s); state.textContent = 'Saved.' }, (err: Error) => { state.textContent = err.message })
    }
    m.addEventListener('pointermove', move)
    m.addEventListener('pointerup', up)
  })

  // ---- the voice
  const engine = h('select', { 'data-avatar-tts': 'engine', 'aria-label': 'Voice engine' }, ...(Object.keys(engines) as (keyof typeof engines)[]).map((k) => h('option', { value: k }, engines[k]))) as HTMLSelectElement
  const input = (name: string, label: string, placeholder = ''): HTMLInputElement => h('input', { type: 'text', class: 'ai-input', 'data-avatar-tts': name, 'aria-label': label, placeholder, spellcheck: 'false', autocomplete: 'off' }) as HTMLInputElement
  const url = input('url', 'Service URL', 'https://api.openai.com')
  const model = input('model', 'Model', 'gpt-4o-mini-tts')
  const voice = input('voice', 'Voice', 'alloy')
  const key = h('input', { type: 'password', class: 'ai-input', 'data-avatar-tts': 'key', autocomplete: 'off', placeholder: 'API key', 'aria-label': 'Voice service API key' }) as HTMLInputElement
  const keyState = h('span', { class: 'settings-value', 'data-avatar-key-state': '' }, 'No key')
  const saveKey = h('button', { type: 'button', class: 'btn', 'data-avatar-tts': 'save-key' }, 'Save key')
  const forgetKey = h('button', { type: 'button', class: 'btn', 'data-avatar-tts': 'forget-key' }, 'Forget')
  const hint = h('span', { class: 'settings-value', 'data-avatar-tts-hint': '' }, hints.local)
  const showVoice = (): void => {
    const t = settings?.tts
    if (!t) return
    engine.value = t.engine
    for (const [el, v] of [[url, t.url], [model, t.model], [voice, t.voice]] as const) if (document.activeElement !== el) el.value = v ?? ''
    for (const el of [url, model, voice, key, saveKey, forgetKey]) el.toggleAttribute('disabled', t.engine === 'local')
    url.placeholder = t.engine === 'elevenlabs' ? 'https://api.elevenlabs.io' : 'https://api.openai.com'
    model.placeholder = t.engine === 'elevenlabs' ? 'eleven_multilingual_v2' : 'gpt-4o-mini-tts'
    voice.placeholder = t.engine === 'elevenlabs' ? 'voice id' : 'alloy'
    hint.textContent = hints[t.engine]
    keyState.textContent = settings!.hasTtsKey ? (settings!.ttsKeyEnd ? `A key is saved, ends ${settings!.ttsKeyEnd}` : 'A key is saved') : 'No key'
  }
  const saveTts = (): void => {
    const t: Tts = { engine: engine.value as Tts['engine'], ...(url.value.trim() ? { url: url.value.trim() } : {}), ...(model.value.trim() ? { model: model.value.trim() } : {}), ...(voice.value.trim() ? { voice: voice.value.trim() } : {}) }
    state.textContent = 'Saving...'
    void put({ tts: t }).then((s) => { apply(s); state.textContent = 'Saved.' }, (err: Error) => { state.textContent = err.message })
  }
  for (const el of [engine, url, model, voice]) el.addEventListener('change', saveTts)
  saveKey.addEventListener('click', () => {
    const v = key.value.trim()
    if (!v) return
    key.value = ''
    state.textContent = 'Saving...'
    void put({ ttsKey: v }).then((s) => { apply(s); state.textContent = 'The key is saved on this computer.' }, (err: Error) => { state.textContent = err.message })
  })
  forgetKey.addEventListener('click', () => void put({ ttsKey: null }).then((s) => { apply(s); state.textContent = 'The key is forgotten.' }, (err: Error) => { state.textContent = err.message }))

  // ---- the browser's own voices, to listen to (a browser cannot give its speech to FormRec to save)
  const browser = h('select', { 'data-avatar-browser-voice': '', 'aria-label': 'Browser voice' }) as HTMLSelectElement
  const listen = h('button', { type: 'button', class: 'btn', 'data-avatar-listen': '' }, 'Listen')
  const synth = typeof speechSynthesis === 'undefined' ? undefined : speechSynthesis
  const fillVoices = (): void => {
    const list = synth?.getVoices().filter((v) => v.localService) ?? []
    browser.replaceChildren(...(list.length ? list : [{ name: 'No local voices found', voiceURI: '' }]).map((v) => h('option', { value: v.voiceURI }, v.name)))
    listen.toggleAttribute('disabled', list.length === 0)
  }
  fillVoices()
  synth?.addEventListener?.('voiceschanged', fillVoices)
  listen.addEventListener('click', () => {
    if (!synth) return
    const u = new SpeechSynthesisUtterance('This is how a local browser voice sounds. A saved voice-over comes from your own engine or service.')
    const v = synth.getVoices().find((x) => x.voiceURI === browser.value)
    if (v) u.voice = v
    synth.cancel()
    synth.speak(u)
  })

  void api.json<Settings>('/api/ai/settings', 'GET').then(apply, () => { state.textContent = 'Not available' })
  return h('div', { class: 'ai-settings av-settings', 'data-avatar-settings': '' },
    h('div', { class: 'settings-group' },
      row('Look', 'The avatar is drawn by FormREC, labelled "AI avatar" wherever it shows, and never a real person unless you give it your own photo.', looks),
      h('div', { class: 'settings-row av-row' }, h('div', { class: 'settings-label' }, h('strong', {}, 'Preview'), h('span', {}, 'A photo is animated on this computer; nothing is uploaded.')), h('div', { class: 'av-side' }, frame, file)),
      row('State', 'What the last change did.', state),
    ),
    h('div', { class: 'settings-group' },
      row('Voice engine', 'Who speaks a voice-over.', engine),
      row('Service URL', 'Your own server, or the vendor\'s.', url),
      row('Model and voice', 'As the service names them.', h('div', { class: 'ai-keyrow' }, model, voice)),
      row('Service key', 'Saved in ai/tts-key.json, yours only; never shown again.', h('div', { class: 'ai-keyrow' }, key, saveKey, forgetKey, keyState)),
      row('How it is called', 'The request FormREC makes.', hint),
      row('Browser voices', 'Listen to a local voice from your browser.', h('div', { class: 'ai-keyrow' }, browser, listen)),
    ),
  )
}
