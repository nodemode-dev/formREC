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

/**
 * The guest listener serves only a fixed list of files (src/guests/server.ts GUEST_FILES), so the guest page
 * draws its few icons here rather than importing view-kit.js.
 */
const SVG = 'http://www.w3.org/2000/svg'
const GLYPHS: Record<string, string> = {
  mark: 'M12 5.5a4 4 0 1 1 0 8 4 4 0 0 1 0-8zM5 17h5.5M12 17h7',
  camera: 'M3 8a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM16 10l5-3v10l-5-3z',
  mic: 'M9 6a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0M12 18v3',
  person: 'M12 4.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7zM5 20a7 7 0 0 1 14 0',
  shield: 'M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z',
}
function glyph(name: string, size = 16): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg')
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: String(size), height: String(size), fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'rv-icon' })) svg.setAttribute(k, v)
  const path = document.createElementNS(SVG, 'path')
  path.setAttribute('d', GLYPHS[name] ?? '')
  svg.append(path)
  return svg
}

/** The page's frame: the brand over one card, the same on a phone and a laptop. */
function frame(card: HTMLElement): HTMLElement {
  return h('div', { class: 'rv rv-guest', 'data-view': 'guest' },
    h('header', { class: 'rv-guest-brand' }, h('span', { class: 'rv-guest-mark' }, glyph('mark', 20)), h('strong', {}, 'FormREC'), h('span', { class: 'rv-guest-role' }, 'Guest')),
    card,
    h('p', { class: 'rv-guest-foot' }, glyph('shield', 12), ' Only on this network: your recording goes straight to the host\'s computer.'),
  )
}

function fieldOf(label: string, control: HTMLElement): HTMLElement {
  return h('div', { class: 'rv-field' }, h('label', {}, label), control)
}

function pairView(): HTMLElement {
  const code = h('input', { inputmode: 'numeric', autocomplete: 'one-time-code', placeholder: '123 456', class: 'rv-code-input', 'data-guest-code': '' }) as HTMLInputElement
  const name = h('input', { placeholder: 'Your name', autocomplete: 'name', 'data-guest-name': '' }) as HTMLInputElement
  const note = h('p', { class: 'rv-note', 'data-guest-note': '', 'aria-live': 'polite' })
  const go = h('button', { type: 'button', class: 'primary rv-cta rv-wide', 'data-guest-pair': '' }, 'Join') as HTMLButtonElement
  go.addEventListener('click', async () => {
    go.disabled = true
    const res = await json<{ error?: string }>('/api/pair', 'POST', { code: code.value.replace(/\D/g, ''), name: name.value.trim() || 'Guest' })
    if (res.status === 201) return void start()
    note.textContent = res.body.error ?? 'That did not work; ask the host for a new code.'
    go.disabled = false
  })
  return frame(h('section', { class: 'rv-panel guest-card', 'data-guest-step': 'pair' },
    h('div', { class: 'rv-panel-body' },
      h('h1', {}, 'Join the recording'),
      h('p', { class: 'rv-sub' }, 'Enter the six-digit code the host sees in the Studio, and your name.'),
      fieldOf('Code from the host', code),
      fieldOf('Your name', name),
      go, note,
    ),
  ))
}

async function start(): Promise<void> {
  const first = await json<RoomState>('/api/room?status=waiting')
  if (first.status === 401) return void view().replaceChildren(pairView())
  view().replaceChildren(joinView(first.body))
}

function joinView(room: RoomState): HTMLElement {
  const camera = h('select', {}) as HTMLSelectElement
  const mic = h('select', {}) as HTMLSelectElement
  const useCamera = h('input', { type: 'checkbox', class: 'check rv-switch-input', checked: room.session?.mode !== 'audio', 'data-guest-use-camera': '' }) as HTMLInputElement
  const state = h('div', { class: 'state rv-guest-state', 'data-guest-state': 'idle', 'aria-live': 'polite' }, 'Not joined')
  const note = h('p', { class: 'rv-note', 'data-guest-note': '' }, 'When the host records, this device records your camera and microphone at full quality and sends them as it goes. Keep this page open.')
  const me = h('video', { class: 'tile', autoplay: true, playsinline: true }) as HTMLVideoElement
  const host = h('video', { class: 'main', autoplay: true, playsinline: true }) as HTMLVideoElement
  host.muted = true // the host's voice plays through its own audio element
  const join = h('button', { type: 'button', class: 'primary rv-cta rv-wide', 'data-guest-join': '' }, 'Join with my camera and microphone') as HTMLButtonElement
  me.muted = true
  /** The state line, written only when it changes (the poll repeats it twice a second). */
  const say = (text: string): void => {
    if (state.textContent === text) return
    state.textContent = text
    state.dataset['guestState'] = text.startsWith('Sending') ? 'sending' : text.startsWith('Sent') ? 'sent' : text === 'Recording' ? 'recording'
      : text === 'Paused' ? 'paused' : text.startsWith('Some') ? 'warn' : 'waiting'
  }
  join.addEventListener('click', async () => {
    join.disabled = true
    try {
      const sources = await openSources({ camera: useCamera.checked, mic: true, cameraId: camera.value || undefined, micId: mic.value || undefined })
      if (sources.camera) me.srcObject = sources.camera
      selfTile.classList.toggle('has-picture', Boolean(sources.camera))
      void fill(camera, mic)
      // The button stays where it is, as a joined state, so nothing below it moves.
      join.textContent = sources.camera ? 'Joined with your camera and microphone' : 'Joined with your microphone'
      join.dataset['joined'] = ''
      camera.disabled = mic.disabled = useCamera.disabled = true
      follow(sources, say, host, note)
    } catch (error) {
      void json('/api/room?status=no-devices')
      note.textContent = `Your camera or microphone could not be opened: ${(error as Error).message}`
      join.disabled = false
    }
  })
  void fill(camera, mic)
  const selfTile = h('div', { class: 'rv-tile rv-guest-self', 'data-guest-self': '' },
    h('span', { class: 'rv-tile-avatar', 'aria-hidden': 'true' }, glyph('person', 20)), me, h('span', { class: 'rv-tile-name' }, 'You'))
  return frame(h('section', { class: 'rv-panel guest-card', 'data-guest-step': 'join' },
    h('div', { class: 'rv-panel-body' },
      h('div', { class: 'rv-guest-title' },
        h('div', {}, h('h1', {}, room.session?.title ?? 'Waiting for the host'), h('p', { class: 'rv-sub' }, `Joined as ${room.me.name}`)),
        state),
      h('div', { class: 'rv-stage rv-guest-stage', 'data-guest-stage': '' },
        h('div', { class: 'rv-stage-screen' },
          h('div', { class: 'rv-stage-empty' }, glyph('person', 36), h('span', {}, 'The host appears here once you join')),
          host),
        selfTile),
      h('label', { class: 'row toggle rv-toggle-row' }, h('span', {}, 'Use my camera'),
        h('span', { class: 'rv-switch' }, useCamera, h('span', { class: 'rv-switch-track', 'aria-hidden': 'true' }, h('span', { class: 'rv-switch-knob' })))),
      h('div', { class: 'rv-field-pair' }, fieldOf('Camera', camera), fieldOf('Microphone', mic)),
      join,
      note,
    ),
  ))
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
  const canRecord = (): boolean => Object.values(sources).some((s) => s?.active)
  for (const [kind, stream] of Object.entries(sources)) {
    for (const t of stream?.getTracks() ?? []) {
      t.addEventListener('ended', () => {
        note.textContent = `Your ${kind === 'mic' ? 'microphone' : 'camera'} is no longer connected. ${canRecord()
          ? 'The rest is still recorded; to use it again, reload this page after the take.'
          : 'This device records nothing now: connect it, reload this page and join again.'}`
      }, { once: true })
    }
  }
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
    recorders = (Object.entries(sources) as [Kind, MediaStream][]).filter(([, stream]) => stream.active).map(([kind, stream]) =>
      new TrackRecorder(
        kind,
        stream,
        async (startedLocal, mime, nonce) => {
          const made = await json<{ id: string; error?: string }>(`/api/tracks?session=${sessionId}`, 'POST', { kind, mime, startedAt: startedLocal + offset, nonce })
          if (made.status !== 201) throw new Error(made.body.error ?? 'the host refused this track')
          const base = `/api/tracks/${encodeURIComponent(made.body.id)}`
          return { chunkUrl: (seq) => `${base}/chunks?session=${sessionId}&seq=${seq}`, endUrl: `${base}/end?session=${sessionId}`, headers: {} }
        },
        (s) => { if (s.error) note.textContent = s.failed ? `The host refused your recording: ${s.error}` : `Sending again: ${s.error}` },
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
      const reply = await json<RoomState>(`/api/room?status=${status === 'waiting' && !canRecord() ? 'no-devices' : status}`)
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
      if (live && recorders.length === 0 && status === 'waiting' && !ending && canRecord()) begin(session.id)
      if (live && session.id === take && session.state === 'paused') recorders.forEach((r) => r.pause())
      if (live && session.id === take && session.state === 'recording') recorders.forEach((r) => r.resume())
      // Uploading the rest runs beside the poll, so the host keeps seeing this guest.
      if (recorders.length > 0 && !ending && (!live || session.id !== take || !canRecord())) {
        ending = end().finally(() => { ending = undefined })
      }
      if (status === 'waiting') say(!canRecord() ? 'No camera or microphone' : session ? 'Waiting for the host to record' : 'Waiting for the host')
      if (status === 'recording') say(session?.state === 'paused' ? 'Paused' : 'Recording')
    } catch (error) {
      note.textContent = `The host is not answering: ${(error as Error).message}`
    }
    setTimeout(() => void loop(), POLL_MS)
  }
  void loop()
}

void start()
