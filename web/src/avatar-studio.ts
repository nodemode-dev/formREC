/**
 * The AI avatar in the studio, in place of the camera (Loom R1-05: "when the camera is off, an avatar can be shown in
 * place of the camera bubble"). A studio plugin, registered by web/src/features/ai.ts:
 *
 * - The panel in the studio's side column turns it on and picks the look (the three drawn looks, or your photo when one is
 *   set in Settings, AI).
 * - With it on, the studio's camera stream is replaced before it is previewed or recorded by a canvas stream: the avatar
 *   drawn at 30 frames a second, its lips following the microphone live (the same estimator as the voice-over's, 10 ms
 *   frames, avatar-visemes.ts LiveVisemes), blinking, breathing and moving its head (avatar-motion.ts LiveMotion), with
 *   "AI avatar" burnt into every frame. The recording stores it as the camera track, so every player, share page and
 *   export shows the bubble as the avatar, labelled, with no further work; ai.json notes it (avatarTrack).
 * - Reduced motion is respected (the head and eyes hold still; the lips still follow the voice).
 * Nothing leaves this computer: the microphone is analysed in the page and the avatar is drawn in the page.
 */
import { api, token } from './api.js'
import { h } from './dom.js'
import type { StudioContext, StudioPlugin } from './features/registry.js'
import { LOOKS, LOOK_LABEL, type Landmarks, type Look } from './avatar-draw.js'
import { LiveMotion, seedOf } from './avatar-motion.js'
import { CanvasLook, CanvasPhoto, reducedMotion, type Face } from './avatar-render.js'
import { encodeFrame, LiveVisemes } from './avatar-visemes.js'

const KEY = 'formrec.ai.avatar.studio'
type Choice = Look | 'photo'
interface Pref { on: boolean; look: Choice }

export function readPref(storage: Pick<Storage, 'getItem'> = localStorage): Pref {
  try {
    const raw = JSON.parse(storage.getItem(KEY) ?? '{}') as Partial<Pref>
    const look = raw.look === 'photo' || (LOOKS as readonly string[]).includes(raw.look ?? '') ? (raw.look as Choice) : 'classic'
    return { on: raw.on === true, look }
  } catch {
    return { on: false, look: 'classic' }
  }
}

function writePref(p: Pref): void {
  try { localStorage.setItem(KEY, JSON.stringify(p)) } catch { /* private mode: the choice lasts until the page closes */ }
}

interface Live { stream: MediaStream; stop(): void }
let live: Live | undefined
let analyser: AnalyserNode | undefined
let audioCtx: AudioContext | undefined
let usedInTake = false

async function faceFor(look: Choice): Promise<Face> {
  if (look === 'photo') {
    const settings = await api.json<{ avatar: { photo?: { landmarks: Landmarks } } }>('/api/ai/settings', 'GET').catch(() => undefined)
    if (settings?.avatar.photo) return new CanvasPhoto({ src: `/api/ai/avatar/photo?token=${encodeURIComponent(token())}`, landmarks: settings.avatar.photo.landmarks })
  }
  return new CanvasLook(look === 'photo' ? 'classic' : look, 480, true)
}

/** The camera replaced by the avatar, drawn from the microphone's level. */
async function startAvatar(raw: MediaStream, look: Choice, signal: AbortSignal): Promise<MediaStream> {
  raw.getVideoTracks().forEach((t) => t.stop())
  const face = await faceFor(look)
  const motion = new LiveMotion(seedOf(`studio-${Date.now()}`), reducedMotion())
  const estimator = new LiveVisemes(48000)
  const started = performance.now()
  const buffer = new Float32Array(2048)
  const tick = (): void => {
    if (analyser && audioCtx) {
      analyser.getFloatTimeDomainData(buffer)
      // The newest 25 ms of the microphone, a frame for each 10 ms that passed (three at 30 frames a second).
      const n = Math.round(audioCtx.sampleRate * 0.025)
      const code = encodeFrame(estimator.push(buffer.subarray(buffer.length - n)))
      for (let i = 0; i < 3; i++) motion.push(code)
    }
    face.draw(motion.poseAt(performance.now() - started))
  }
  tick()
  const timer = setInterval(tick, 1000 / 30)
  const canvas = face.el as HTMLCanvasElement
  const stream = canvas.captureStream(30)
  const stop = (): void => {
    clearInterval(timer)
    stream.getTracks().forEach((t) => t.stop())
    face.destroy()
  }
  signal.addEventListener('abort', stop, { once: true })
  live = { stream, stop }
  usedInTake = true
  return stream
}

/** Listen to the microphone for the lips: an analyser beside the recording's own use of the stream (it changes nothing). */
function listen(mic: MediaStream): void {
  void audioCtx?.close().catch(() => undefined)
  audioCtx = new AudioContext()
  const source = audioCtx.createMediaStreamSource(mic)
  analyser = audioCtx.createAnalyser()
  analyser.fftSize = 2048
  source.connect(analyser)
}

function panel(): HTMLElement {
  const pref = readPref()
  const on = h('input', { type: 'checkbox', 'data-avatar-studio': 'on' }) as HTMLInputElement
  on.checked = pref.on
  const looks = h('div', { class: 'rv-seg', role: 'group', 'aria-label': 'Avatar look', 'data-avatar-studio-looks': '' },
    ...[...LOOKS, 'photo' as const].map((l) => h('button', { type: 'button', class: 'rv-seg-item', 'data-value': l, 'aria-pressed': String(pref.look === l) }, l === 'photo' ? 'My photo' : LOOK_LABEL[l])))
  const note = h('p', { class: 'rv-hint', 'data-avatar-studio-note': '' }, 'Shown in place of the camera, labelled "AI avatar", its lips following your voice. Applies when the next take starts.')
  on.addEventListener('change', () => writePref({ ...readPref(), on: on.checked }))
  looks.addEventListener('click', (e) => {
    const value = (e.target as HTMLElement).closest<HTMLButtonElement>('button')?.dataset['value'] as Choice | undefined
    if (!value) return
    writePref({ ...readPref(), look: value })
    for (const b of looks.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset['value'] === value))
  })
  return h('section', { class: 'rv-panel av-studio', 'data-avatar-studio-panel': '' },
    h('h3', { class: 'rv-panel-title' }, 'AI avatar'),
    h('label', { class: 'rv-field av-studio-on' }, on, h('span', {}, 'Use the avatar instead of the camera')),
    looks, note)
}

export const avatarStudioPlugin: StudioPlugin = {
  id: 'ai-avatar',
  order: 25,
  panel: () => panel(),
  camera: (stream: MediaStream, ctx: StudioContext) => {
    const pref = readPref()
    if (!pref.on) return stream
    return startAvatar(stream, pref.look, ctx.signal)
  },
  mic: (stream: MediaStream) => {
    if (readPref().on) listen(stream)
    return stream
  },
  onState: (state, _ctx, savedId) => {
    if (state === 'recording') usedInTake = Boolean(live)
    if (state === 'saved' && savedId && usedInTake) {
      void api.json(`/api/ai/recordings/${encodeURIComponent(savedId)}/avatar-track`, 'POST', { on: true }).catch(() => undefined)
      usedInTake = false
    }
  },
}
