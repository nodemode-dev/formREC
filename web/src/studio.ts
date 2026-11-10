/**
 * The studio: pick what to record, get ready, record. Every source is its own
 * track, uploaded in chunks while it records. Guests on this network join the
 * call and record themselves the same way. Editing happens in FormCut.
 */
import { api, authHeaders, type Kind, type Session } from './api.js'
import { clockOffset, listDevices, openSources, stopSources, TrackRecorder, type Sources } from './capture.js'
import { clock, h } from './dom.js'
import { HostCall } from './rtc.js'
import { marksPanel } from './marks.js'
import { guestsPanel } from './studio-guests.js'

const LEAVE = 'formrec:leave'
const POLL_MS = 1000
export type Mode = Session['mode']

const MODES: { mode: Mode; label: string; want: Kind[] }[] = [
  { mode: 'screen', label: 'Screen, camera and microphone', want: ['screen', 'camera', 'mic'] },
  { mode: 'camera', label: 'Camera and microphone', want: ['camera', 'mic'] },
  { mode: 'audio', label: 'Audio only (podcast)', want: ['mic'] },
]

export function studioView(preset?: Mode): HTMLElement {
  const life = new AbortController()
  let sources: Sources = {}
  let session: Session | undefined
  let offset = 0
  let recorders: TrackRecorder[] = []
  let call: HostCall | undefined
  let poll: ReturnType<typeof setInterval> | undefined
  /** True while this page's own last chunks are still on their way. */
  let sending = false

  const title = h('input', { placeholder: 'What this recording is', value: '' }) as HTMLInputElement
  const mode = h('select', {}, ...MODES.map((m) => h('option', { value: m.mode }, m.label))) as HTMLSelectElement
  if (preset) mode.value = preset
  const camera = h('select', {}) as HTMLSelectElement
  const mic = h('select', {}) as HTMLSelectElement
  const stage = h('div', { class: 'stage' }, h('p', { class: 'muted' }, 'Choose what to record, then Get ready.'))
  const tiles = h('div', { class: 'tiles' })
  const timer = h('span', { class: 'timer' }, '0:00')
  const status = h('span', { class: 'muted' }, '')
  const uploads = h('ul', { class: 'uploads muted small' })
  const ready = h('button', { class: 'primary' }, 'Get ready') as HTMLButtonElement
  const record = h('button', { class: 'primary', disabled: true }, 'Record') as HTMLButtonElement
  const pause = h('button', { disabled: true }, 'Pause') as HTMLButtonElement
  const stop = h('button', { disabled: true }, 'Stop') as HTMLButtonElement
  const save = h('button', { disabled: true }, 'Save') as HTMLButtonElement
  const guests = guestsPanel()
  const takeMs = (): number | undefined => {
    const take = session?.take
    if (!take) return undefined
    const now = Date.now() + offset
    const end = take.stoppedAt ?? now
    const paused = take.pausedMs + (take.pausedAt ? now - take.pausedAt : 0)
    return Math.max(0, end - take.startedAt - paused)
  }
  const marks = marksPanel(() => (session?.state === 'recording' || session?.state === 'paused' ? takeMs() : undefined), life.signal)
  const say = (text: string): void => { status.textContent = text }

  const buttons = (): void => {
    const state = session?.state
    ready.disabled = Boolean(session)
    mode.disabled = camera.disabled = mic.disabled = Boolean(session)
    record.disabled = state !== 'ready'
    pause.disabled = state !== 'recording' && state !== 'paused'
    pause.textContent = state === 'paused' ? 'Resume' : 'Pause'
    stop.disabled = state !== 'recording' && state !== 'paused'
    save.disabled = state !== 'stopped' || sending
  }

  const fillDevices = async (): Promise<void> => {
    const { cameras, mics } = await listDevices()
    camera.replaceChildren(...cameras.map((d, i) => h('option', { value: d.deviceId }, d.label || `Camera ${i + 1}`)))
    mic.replaceChildren(...mics.map((d, i) => h('option', { value: d.deviceId }, d.label || `Microphone ${i + 1}`)))
  }

  const refresh = async (): Promise<void> => {
    if (!session) return
    const sent = Date.now()
    const reply = await api.session(session.id)
    offset = clockOffset(reply.now, sent, Date.now())
    session = reply.session
    guests.update(reply.guests)
    const remote = session.tracks.filter((t) => !t.host)
    const pending = remote.filter((t) => !t.ended).length
    save.textContent = session.state === 'stopped' && pending > 0 ? `Save (${pending} guest uploads still arriving)` : 'Save'
    buttons()
  }

  const getReady = async (): Promise<void> => {
    const chosen = MODES.find((m) => m.mode === mode.value)!
    say('Opening your devices...')
    try {
      sources = await openSources({
        screen: chosen.want.includes('screen'),
        camera: chosen.want.includes('camera'),
        mic: chosen.want.includes('mic'),
        cameraId: camera.value || undefined,
        micId: mic.value || undefined,
      })
      await fillDevices().catch(() => undefined)
      session = await api.createSession(title.value.trim() || 'Recording', chosen.mode)
      if (life.signal.aborted) return release()
      stage.replaceChildren(preview(sources))
      call = new HostCall(
        {
          fetch: async (after) => (await api.json<{ signals: { n: number; from: string; data: unknown }[] }>(`/api/rtc?after=${after}`, 'GET')).signals,
          send: async (to, data) => { await api.json('/api/rtc', 'POST', { to, data }) },
        },
        { mic: sources.mic, camera: sources.camera },
        (list) => tiles.replaceChildren(...list.map((g) => tile(g.stream))),
      )
      poll = setInterval(() => void refresh().catch(() => undefined), POLL_MS)
      await refresh()
      say('Ready. Guests can join now.')
    } catch (error) {
      release()
      sources = {}
      session = undefined
      say(`Could not get ready: ${(error as Error).message}`)
    }
    buttons()
  }

  const start = async (): Promise<void> => {
    if (!session) return
    await call?.resume()
    session = await api.control(session.id, 'start')
    const id = session.id
    recorders = (Object.entries(sources) as [Kind, MediaStream][]).map(([kind, stream]) => {
      const line = h('li', {}, `${kind}: starting`)
      uploads.append(line)
      return new TrackRecorder(
        kind,
        stream,
        async (startedLocal, mime, nonce) => {
          const track = await api.addTrack(id, kind, mime, startedLocal + offset, nonce)
          const base = `/api/sessions/${encodeURIComponent(id)}/tracks/${encodeURIComponent(track.id)}`
          return { chunkUrl: (seq) => `${base}/chunks?seq=${seq}`, endUrl: `${base}/end`, headers: authHeaders() }
        },
        (s) => { line.textContent = `${kind}: ${s.sent} chunks, ${(s.bytes / 1e6).toFixed(1)} MB${s.pending ? `, ${s.pending} waiting` : ''}${s.error ? ` (retrying: ${s.error})` : ''}` },
      )
    })
    recorders.forEach((r) => r.start())
    say('Recording')
    buttons()
  }

  const togglePause = async (): Promise<void> => {
    if (!session) return
    const resume = session.state === 'paused'
    session = await api.control(session.id, resume ? 'resume' : 'pause')
    recorders.forEach((r) => (resume ? r.resume() : r.pause()))
    buttons()
  }

  const finish = async (): Promise<void> => {
    if (!session) return
    sending = true
    let results: PromiseSettledResult<number>[]
    try {
      session = await api.control(session.id, 'stop')
      buttons()
      say('Sending the last of your tracks...')
      results = await Promise.allSettled(recorders.map((r) => r.stop()))
    } finally {
      sending = false
    }
    const failed = results.filter((r) => r.status === 'rejected').length
    say(failed ? `${failed} of your tracks did not finish sending; save keeps what arrived.` : 'Stopped. Save when the guests\' uploads are in.')
    await refresh().catch(() => undefined)
  }

  const store = async (): Promise<void> => {
    if (!session) return
    save.disabled = true
    try {
      const saved = await api.save(session.id, { title: title.value.trim() || session.title, summary: '', durationMs: takeMs() ?? 0, marks: marks.marks() })
      release()
      location.hash = `#/f/${saved.id}`
    } catch (error) {
      say(`Saving failed: ${(error as Error).message}`)
      save.disabled = false
    }
  }

  const release = (): void => {
    clearInterval(poll)
    poll = undefined
    call?.close()
    call = undefined
    stopSources(Object.values(sources))
  }

  const guard = (work: () => Promise<void>) => () => void work().catch((error: Error) => say(error.message))
  ready.addEventListener('click', guard(getReady))
  record.addEventListener('click', guard(start))
  pause.addEventListener('click', guard(togglePause))
  stop.addEventListener('click', guard(finish))
  save.addEventListener('click', guard(store))
  window.addEventListener(LEAVE, () => {
    life.abort()
    if (session?.state === 'recording' || session?.state === 'paused') void finish()
    release()
  }, { signal: life.signal })
  window.addEventListener('beforeunload', (e) => {
    if (session && session.state !== 'saved' && session.state !== 'ready') e.preventDefault()
  }, { signal: life.signal })
  const tick = setInterval(() => { timer.textContent = clock(takeMs() ?? 0) }, 250)
  life.signal.addEventListener('abort', () => clearInterval(tick))
  void fillDevices().catch(() => undefined)

  return h('section', { class: 'studio' },
    h('h1', {}, 'Studio'),
    h('div', { class: 'studio-grid' },
      h('div', {},
        h('div', { class: 'panel' },
          h('label', {}, 'Title'), title,
          h('label', {}, 'Record'), mode,
          h('div', { class: 'row gap-top' }, h('label', {}, 'Camera'), camera, h('label', {}, 'Microphone'), mic),
          h('div', { class: 'row gap-top' }, ready, record, pause, stop, save, timer),
          h('div', { class: 'gap-top' }, status),
          uploads,
        ),
        h('div', { class: 'gap-top' }, stage),
        tiles,
        marks.el,
      ),
      guests.el,
    ),
  )
}

/** Screen with the camera as a bubble, or the camera, or a microphone level. */
function preview(sources: Sources): HTMLElement {
  const video = (stream: MediaStream, cls: string): HTMLVideoElement => {
    const el = h('video', { class: cls, autoplay: true, playsinline: true }) as HTMLVideoElement
    el.muted = true
    el.srcObject = stream
    return el
  }
  if (sources.screen) {
    return h('div', { class: 'composed' }, video(sources.screen, 'main'), sources.camera ? video(sources.camera, 'bubble') : null)
  }
  if (sources.camera) return h('div', { class: 'composed' }, video(sources.camera, 'main'))
  return h('div', { class: 'audio-only panel' }, h('strong', {}, 'Audio only'), h('p', { class: 'muted' }, 'Your microphone is recording to its own track.'))
}

function tile(stream: MediaStream): HTMLElement {
  const el = h('video', { class: 'tile', autoplay: true, playsinline: true }) as HTMLVideoElement
  el.muted = true
  el.srcObject = stream
  return el
}
