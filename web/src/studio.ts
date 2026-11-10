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
import { levelMeter, type Meter } from './meter.js'
import { button, field, icon, panel, relabel, type IconName } from './view-kit.js'
import { studioPlugins, type StudioContext } from './features/registry.js'

const LEAVE = 'formrec:leave'
const POLL_MS = 1000
export type Mode = Session['mode']

const MODES: { mode: Mode; label: string; short: string; icon: IconName; want: Kind[] }[] = [
  { mode: 'screen', label: 'Screen, camera and microphone', short: 'Screen', icon: 'screen', want: ['screen', 'camera', 'mic'] },
  { mode: 'camera', label: 'Camera and microphone', short: 'Camera', icon: 'camera', want: ['camera', 'mic'] },
  { mode: 'audio', label: 'Audio only (podcast)', short: 'Audio', icon: 'mic', want: ['mic'] },
]

/** What the studio is doing, for the state chip and the stage overlay. */
const STATE_LABEL: Record<string, string> = { idle: 'Not ready', ready: 'Ready', recording: 'Rec', paused: 'Paused', stopped: 'Take done', saved: 'Saved' }

/** The segmented mode picker: one pressed button per mode, read through `value`. */
function modePicker(preset: Mode | undefined, onChange: () => void): { el: HTMLElement; value: () => Mode; disable: (off: boolean) => void } {
  let value: Mode = preset ?? 'screen'
  const items = MODES.map((m) => {
    const b = h('button', { type: 'button', class: 'rv-seg-item', 'data-mode': m.mode, title: m.label, 'aria-pressed': String(m.mode === value) },
      icon(m.icon, 16), h('span', {}, m.short)) as HTMLButtonElement
    b.addEventListener('click', () => {
      value = m.mode
      items.forEach((x) => x.setAttribute('aria-pressed', String(x.dataset['mode'] === value)))
      onChange()
    })
    return b
  })
  return {
    el: h('div', { class: 'rv-seg', role: 'group', 'aria-label': 'What to record', 'data-studio-mode': '' }, ...items),
    value: () => value,
    disable: (off) => items.forEach((b) => { b.disabled = off }),
  }
}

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

  let meter: Meter | undefined
  const title = h('input', { placeholder: 'What this recording is', value: '', 'data-studio-title': '' }) as HTMLInputElement
  const camera = h('select', { 'data-studio-camera': '' }) as HTMLSelectElement
  const mic = h('select', { 'data-studio-mic': '' }) as HTMLSelectElement
  const cameraField = field('Camera', camera)
  const mode = modePicker(preset, () => { placeholder(); devicesFor() })
  /** The camera picker only matters when the mode records a camera; it keeps its space either way. */
  const devicesFor = (): void => { cameraField.classList.toggle('is-off', mode.value() === 'audio') }
  devicesFor()
  // The stage keeps one 16:9 box from first paint: the placeholder, the preview and the audio view all fill it.
  const screenBox = h('div', { class: 'rv-stage-screen', 'data-stage-screen': '' })
  const stateChip = h('span', { class: 'rv-rec-chip', 'data-rec-chip': '' }, h('span', { class: 'rec-dot', 'aria-hidden': 'true' }), h('span', { 'data-rec-chip-text': '' }, STATE_LABEL['idle']!))
  const meterSlot = h('div', { class: 'rv-stage-meter', 'data-stage-meter': '' })
  const stage = h('div', { class: 'stage rv-stage', 'data-stage': '' }, screenBox, h('div', { class: 'rv-stage-top' }, stateChip), meterSlot)
  // Studio plugins (features/registry.ts) draw over the stage from its first frame and follow the take.
  const pluginCtx: StudioContext = { get mode() { return mode.value() }, signal: life.signal }
  for (const p of studioPlugins.all()) { const el = p.stage?.(pluginCtx, stage); if (el) stage.append(el) }
  const tell = (state: 'recording' | 'paused' | 'stopped' | 'saved', savedId?: string): void => {
    for (const p of studioPlugins.all()) { try { p.onState?.(state, pluginCtx, savedId) } catch { /* a plugin never stops a take */ } }
  }
  const placeholder = (): void => {
    const chosen = MODES.find((m) => m.mode === mode.value())!
    screenBox.replaceChildren(h('div', { class: 'rv-stage-empty' },
      icon(chosen.icon, 40),
      h('strong', {}, chosen.label),
      h('span', {}, 'Choose what to record, then Get ready.'),
    ))
  }
  placeholder()
  // Guests' tiles: a reserved strip, one tile per guest, kept (never rebuilt) while the guest stays.
  const tiles = h('div', { class: 'tiles rv-tiles', 'data-studio-tiles': '' })
  const tileEmpty = h('div', { class: 'rv-tile rv-tile-empty', 'data-tile-empty': '' }, icon('users', 20), h('span', {}, 'Guests who join appear here'))
  tiles.append(tileEmpty)
  const tileById = new Map<string, HTMLElement>()
  let names = new Map<string, string>()
  const timer = h('span', { class: 'timer', 'data-studio-timer': '' }, '0:00')
  const status = h('span', { class: 'rv-status', 'data-studio-status': '' }, '')
  const uploads = h('ul', { class: 'uploads rv-uploads', 'data-studio-uploads': '' })
  const uploadsEmpty = h('li', { class: 'rv-upload-empty' }, 'Each source becomes its own track here once you record.')
  uploads.append(uploadsEmpty)
  const ready = button('Get ready', 'ready', { class: 'primary rv-cta', 'data-studio-action': 'ready' })
  const record = button('Record', 'record', { class: 'rv-record', disabled: true, 'data-studio-action': 'record' })
  const pause = button('Pause', 'pause', { class: 'rv-pause', disabled: true, 'data-studio-action': 'pause' })
  const stop = button('Stop', 'stop', { disabled: true, 'data-studio-action': 'stop' })
  const save = button('Save', 'save', { class: 'rv-save', disabled: true, 'data-studio-action': 'save' })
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
    camera.disabled = mic.disabled = Boolean(session)
    mode.disable(Boolean(session))
    record.disabled = state !== 'ready'
    pause.disabled = state !== 'recording' && state !== 'paused'
    relabel(pause, state === 'paused' ? 'Resume' : 'Pause')
    pause.querySelector('svg')?.replaceWith(icon(state === 'paused' ? 'play' : 'pause'))
    stop.disabled = state !== 'recording' && state !== 'paused'
    save.disabled = state !== 'stopped' || sending
    const shown = state ?? 'idle'
    if (root.dataset['state'] !== shown) {
      root.dataset['state'] = shown
      const chip = stateChip.querySelector('[data-rec-chip-text]')
      if (chip) chip.textContent = STATE_LABEL[shown] ?? shown
    }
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
    names = new Map(reply.guests.map((p) => [p.id, p.name]))
    for (const [id, el] of tileById) {
      const name = el.querySelector('[data-tile-name]')
      const next = names.get(id) ?? 'Guest'
      if (name && name.textContent !== next) name.textContent = next
    }
    const remote = session.tracks.filter((t) => !t.host)
    const pending = remote.filter((t) => !t.ended).length
    relabel(save, session.state === 'stopped' && pending > 0 ? `Save (${pending} guest uploads still arriving)` : 'Save')
    buttons()
  }

  /** Add a tile for a guest who arrived, drop the tile of one who left; tiles that stay are untouched. */
  const showGuests = (list: { id: string; stream: MediaStream }[]): void => {
    const live = new Set(list.map((g) => g.id))
    for (const [id, el] of tileById) {
      if (!live.has(id)) { el.remove(); tileById.delete(id) }
    }
    for (const g of list) {
      const known = tileById.get(g.id)
      const video = known?.querySelector('video')
      if (known && video) {
        if (video.srcObject !== g.stream) video.srcObject = g.stream
        continue
      }
      const el = tile(g.stream, names.get(g.id) ?? 'Guest')
      el.dataset['tileGuest'] = g.id
      tileById.set(g.id, el)
      tiles.append(el)
    }
    tileEmpty.hidden = tileById.size > 0
  }

  const getReady = async (): Promise<void> => {
    const chosen = MODES.find((m) => m.mode === mode.value())!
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
      for (const p of studioPlugins.all()) if (p.screen && sources.screen) sources.screen = await p.screen(sources.screen, pluginCtx)
      session = await api.createSession(title.value.trim() || 'Recording', chosen.mode)
      if (life.signal.aborted) return release()
      screenBox.replaceChildren(preview(sources))
      meter = levelMeter(sources.mic, 'Your microphone level')
      meterSlot.replaceChildren(icon('mic', 14), meter.el)
      call = new HostCall(
        {
          fetch: async (after) => (await api.json<{ signals: { n: number; from: string; data: unknown }[] }>(`/api/rtc?after=${after}`, 'GET')).signals,
          send: async (to, data) => { await api.json('/api/rtc', 'POST', { to, data }) },
        },
        { mic: sources.mic, camera: sources.camera },
        showGuests,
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
      const detail = h('span', { class: 'rv-upload-detail' }, 'starting')
      const line = h('li', { class: 'rv-upload', 'data-upload': kind }, icon(kind, 14), h('span', { class: 'rv-upload-kind' }, KIND_LABEL[kind]), detail)
      uploadsEmpty.hidden = true
      uploads.append(line)
      return new TrackRecorder(
        kind,
        stream,
        async (startedLocal, mime, nonce) => {
          const track = await api.addTrack(id, kind, mime, startedLocal + offset, nonce)
          const base = `/api/sessions/${encodeURIComponent(id)}/tracks/${encodeURIComponent(track.id)}`
          return { chunkUrl: (seq) => `${base}/chunks?seq=${seq}`, endUrl: `${base}/end`, headers: authHeaders() }
        },
        (s) => {
          detail.textContent = `${s.sent} chunks, ${(s.bytes / 1e6).toFixed(1)} MB${s.pending ? `, ${s.pending} waiting` : ''}${s.error ? ` (retrying: ${s.error})` : ''}`
          line.classList.toggle('is-retrying', Boolean(s.error))
        },
      )
    })
    recorders.forEach((r) => r.start())
    tell('recording')
    say('Recording')
    buttons()
  }

  const togglePause = async (): Promise<void> => {
    if (!session) return
    const resume = session.state === 'paused'
    session = await api.control(session.id, resume ? 'resume' : 'pause')
    recorders.forEach((r) => (resume ? r.resume() : r.pause()))
    tell(resume ? 'recording' : 'paused')
    buttons()
  }

  const finish = async (): Promise<void> => {
    if (!session) return
    sending = true
    let results: PromiseSettledResult<number>[]
    try {
      session = await api.control(session.id, 'stop')
      tell('stopped')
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
      tell('saved', saved.id)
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
    meter?.stop()
    meter = undefined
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

  const recbar = h('div', { class: 'rv-recbar', 'data-recbar': '' },
    h('div', { class: 'rv-recbar-row' },
      h('div', { class: 'rv-recbar-group' }, ready, record, pause, stop),
      h('span', { class: 'rv-timer', 'data-studio-clock': '' }, h('span', { class: 'rec-dot', 'aria-hidden': 'true' }), timer),
      h('div', { class: 'rv-recbar-group rv-recbar-end' }, save),
    ),
    h('div', { class: 'rv-recbar-status', 'aria-live': 'polite' }, status),
  )
  const root = h('section', { class: 'studio rv', 'data-view': 'studio' },
    h('header', { class: 'rv-viewhead' },
      h('div', {}, h('h1', {}, 'Studio'), h('p', { class: 'rv-sub' }, 'Every source records to its own track and uploads as it goes.')),
    ),
    h('div', { class: 'studio-grid rv-studio' },
      h('div', { class: 'rv-studio-main' }, stage, recbar, tiles, marks.el),
      h('aside', { class: 'rv-studio-side' },
        panel('Source', 'film', [
          field('Title', title),
          field('Record', mode.el),
          h('div', { class: 'rv-field-pair' }, cameraField, field('Microphone', mic)),
        ], { 'data-studio-source': '' }),
        guests.el,
        panel('Tracks', 'wave', [uploads], { 'data-studio-tracks': '' }),
      ),
    ),
  )
  buttons()
  return root
}

const KIND_LABEL: Record<Kind, string> = { screen: 'Screen', camera: 'Camera', mic: 'Microphone' }

/** Screen with the camera as a bubble, or the camera, or the audio view; each fills the stage box. */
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
  return h('div', { class: 'audio-only rv-stage-empty', 'data-stage-audio': '' },
    icon('mic', 40),
    h('strong', {}, 'Audio only'),
    h('span', {}, 'Your microphone records to its own track; the meter below shows its level.'))
}

/** A guest's tile: their picture over their initial, with their name. Fixed size, so a guest joining moves nothing. */
function tile(stream: MediaStream, name: string): HTMLElement {
  const video = h('video', { class: 'tile', autoplay: true, playsinline: true }) as HTMLVideoElement
  video.muted = true
  video.srcObject = stream
  return h('div', { class: 'rv-tile', 'data-tile': '' },
    h('span', { class: 'rv-tile-avatar', 'aria-hidden': 'true' }, icon('person', 22)),
    video,
    h('span', { class: 'rv-tile-name', 'data-tile-name': '' }, name),
  )
}
