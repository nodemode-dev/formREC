/**
 * The guest's page, served by the guest listener over HTTPS on the local
 * network. Pair with the host's code, open a camera and a microphone, and
 * follow the host: when the host records, this device records itself at full
 * quality and sends each chunk as it goes.
 */
import { clockOffset, listDevices, openSources, stopSources, TrackRecorder, type Kind, type Sources } from './capture.js'
import { h } from './dom.js'
import { GuestCall } from './rtc.js'

interface RoomState {
  now: number
  me: { id: string; name: string }
  session: { id: string; title: string; mode: 'screen' | 'camera' | 'audio'; state: string } | null
}

const POLL_MS = 500
const view = (): HTMLElement => document.getElementById('view')!

async function json<T>(path: string, method = 'GET', body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  })
  return { status: res.status, body: (await res.json().catch(() => ({}))) as T }
}

function pairView(): HTMLElement {
  const code = h('input', { inputmode: 'numeric', autocomplete: 'one-time-code', placeholder: '123 456' }) as HTMLInputElement
  const name = h('input', { placeholder: 'Your name' }) as HTMLInputElement
  const note = h('p', { class: 'muted' })
  const go = h('button', { class: 'primary' }, 'Join') as HTMLButtonElement
  go.addEventListener('click', async () => {
    go.disabled = true
    const res = await json<{ error?: string }>('/api/pair', 'POST', { code: code.value.replace(/\D/g, ''), name: name.value.trim() || 'Guest' })
    if (res.status === 201) return void start()
    note.textContent = res.body.error ?? 'That did not work; ask the host for a new code.'
    go.disabled = false
  })
  return h('section', { class: 'panel guest-card' },
    h('h1', {}, 'Join the recording'),
    h('label', {}, 'Code from the host'), code,
    h('label', {}, 'Your name'), name,
    h('div', { class: 'row gap-top' }, go), note,
  )
}

async function start(): Promise<void> {
  const first = await json<RoomState>('/api/room?status=waiting')
  if (first.status === 401) return void view().replaceChildren(pairView())
  view().replaceChildren(joinView(first.body))
}

function joinView(room: RoomState): HTMLElement {
  const camera = h('select', {}) as HTMLSelectElement
  const mic = h('select', {}) as HTMLSelectElement
  const useCamera = h('input', { type: 'checkbox', class: 'check', checked: room.session?.mode !== 'audio' }) as HTMLInputElement
  const state = h('div', { class: 'state' }, 'Not joined')
  const note = h('p', { class: 'muted' }, 'When the host records, this device records your camera and microphone at full quality and sends them as it goes. Keep this page open.')
  const me = h('video', { class: 'tile', autoplay: true, playsinline: true }) as HTMLVideoElement
  const host = h('video', { class: 'main', autoplay: true, playsinline: true }) as HTMLVideoElement
  host.muted = true // the host's voice plays through its own audio element
  const join = h('button', { class: 'primary' }, 'Join with my camera and microphone') as HTMLButtonElement
  me.muted = true
  join.addEventListener('click', async () => {
    join.disabled = true
    try {
      const sources = await openSources({ camera: useCamera.checked, mic: true, cameraId: camera.value || undefined, micId: mic.value || undefined })
      if (sources.camera) me.srcObject = sources.camera
      void fill(camera, mic)
      join.hidden = true
      follow(sources, (text) => { state.textContent = text }, host, note)
    } catch (error) {
      void json('/api/room?status=no-devices')
      note.textContent = `Your camera or microphone could not be opened: ${(error as Error).message}`
      join.disabled = false
    }
  })
  void fill(camera, mic)
  return h('section', { class: 'panel guest-card' },
    h('h1', {}, room.session?.title ?? 'Waiting for the host'),
    h('p', { class: 'muted' }, `Joined as ${room.me.name}`),
    h('label', { class: 'row toggle' }, useCamera, h('span', {}, 'Use my camera')),
    h('label', {}, 'Camera'), camera, h('label', {}, 'Microphone'), mic,
    h('div', { class: 'row gap-top' }, join),
    state, host, me, note,
  )
}

async function fill(camera: HTMLSelectElement, mic: HTMLSelectElement): Promise<void> {
  const { cameras, mics } = await listDevices()
  camera.replaceChildren(...cameras.map((d, i) => h('option', { value: d.deviceId }, d.label || `Camera ${i + 1}`)))
  mic.replaceChildren(...mics.map((d, i) => h('option', { value: d.deviceId }, d.label || `Microphone ${i + 1}`)))
}

/** Keep in step with the host's take, and keep the call up. */
function follow(sources: Sources, say: (text: string) => void, hostVideo: HTMLVideoElement, note: HTMLElement): void {
  let status = 'waiting'
  let offset = 0
  let recorders: TrackRecorder[] = []
  let take: string | undefined
  const hostAudio = new Audio()
  const call = new GuestCall(
    {
      fetch: async (after) => (await json<{ signals: { n: number; from: string; data: unknown }[] }>(`/api/rtc?after=${after}`)).body.signals ?? [],
      send: async (_to, data) => { await json('/api/rtc', 'POST', { data }) },
    },
    Object.values(sources).filter((s): s is MediaStream => Boolean(s)),
    (track) => {
      if (!track) return
      // The host sends its voice mix and its camera as separate streams: route by kind.
      if (track.kind === 'audio') {
        hostAudio.srcObject = new MediaStream([track])
        void hostAudio.play().catch(() => undefined)
      } else {
        hostVideo.srcObject = new MediaStream([track])
      }
    },
  )

  const begin = (sessionId: string): void => {
    take = sessionId
    status = 'recording'
    recorders = (Object.entries(sources) as [Kind, MediaStream][]).map(([kind, stream]) =>
      new TrackRecorder(
        kind,
        stream,
        async (startedLocal, mime, nonce) => {
          const made = await json<{ id: string; error?: string }>(`/api/tracks?session=${sessionId}`, 'POST', { kind, mime, startedAt: startedLocal + offset, nonce })
          if (made.status !== 201) throw new Error(made.body.error ?? 'the host refused this track')
          const base = `/api/tracks/${encodeURIComponent(made.body.id)}`
          return { chunkUrl: (seq) => `${base}/chunks?session=${sessionId}&seq=${seq}`, endUrl: `${base}/end?session=${sessionId}`, headers: {} }
        },
        (s) => { if (s.error) note.textContent = `Sending again: ${s.error}` },
      ),
    )
    recorders.forEach((r) => r.start())
  }

  let ending: Promise<void> | undefined
  const end = async (): Promise<void> => {
    status = 'sending'
    say('Sending the rest of your recording...')
    const results = await Promise.allSettled(recorders.map((r) => r.stop()))
    recorders = []
    status = results.every((r) => r.status === 'fulfilled') ? 'sent' : 'waiting'
    say(status === 'sent' ? 'Sent: the host has your recording' : 'Some of your recording did not arrive; keep this page open')
  }

  const loop = async (): Promise<void> => {
    try {
      const sent = Date.now()
      const reply = await json<RoomState>(`/api/room?status=${status}`)
      if (reply.status === 401) {
        call.close()
        stopSources(Object.values(sources))
        return void view().replaceChildren(pairView())
      }
      offset = clockOffset(reply.body.now, sent, Date.now())
      const session = reply.body.session
      const live = session && (session.state === 'recording' || session.state === 'paused')
      // A new session after one we sent: ready for it whatever state it is in by now.
      if (session && session.id !== take && status === 'sent') status = 'waiting'
      if (live && recorders.length === 0 && status === 'waiting' && !ending) begin(session.id)
      if (live && session.id === take && session.state === 'paused') recorders.forEach((r) => r.pause())
      if (live && session.id === take && session.state === 'recording') recorders.forEach((r) => r.resume())
      // Uploading the rest runs beside the poll, so the host keeps seeing this guest.
      if (recorders.length > 0 && !ending && (!live || session.id !== take)) {
        ending = end().finally(() => { ending = undefined })
      }
      if (status === 'waiting') say(session ? 'Waiting for the host to record' : 'Waiting for the host')
      if (status === 'recording') say(session?.state === 'paused' ? 'Paused' : 'Recording')
    } catch (error) {
      note.textContent = `The host is not answering: ${(error as Error).message}`
    }
    setTimeout(() => void loop(), POLL_MS)
  }
  void loop()
}

void start()
