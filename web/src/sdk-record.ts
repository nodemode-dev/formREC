/**
 * The hosted recorder page's script (served at /sdk/record.js, run by /sdk/record?app=<appId>): the Standard recorder
 * that formrec-record-sdk.js opens in an iframe or a popup. It waits for the embedding page's init message, takes the
 * embedder's origin from the browser (the message event, never from the message), opens a session for it and records
 * with the SDK's engine. Everything it tells the embedding page goes in messages { source: 'formrec-record', type }:
 * ready, lifecycle, start, complete, insert, cancel, done, error. A classic script; elements are found by data attribute.
 */
;(() => {
  type Kind = 'screen-camera' | 'screen' | 'camera'
  interface Video { id: string; shareId: string; title: string; durationMs: number; shareUrl: string; embedUrl: string; html: string }
  interface Engine {
    start(): Promise<void>
    pause(): void
    resume(): void
    stop(): Promise<Video>
    restart(): Promise<void>
    cancel(): Promise<void>
    on(name: string, fn: (arg?: unknown) => void): void
    readonly state: string
  }
  interface Keeper { first(): Promise<{ limits: { guestCount: number; guestSeconds: number; remaining: number | null } | null }>; token(): Promise<string> }
  interface Internal {
    engine(o: { kind: Kind; microphone: boolean; tabAudio: boolean; title?: string; getSession: () => Promise<string>; base: string }): Engine
    sessionKeeper(base: string, body: () => Promise<Record<string, unknown>>): Keeper
  }
  const internal = (window as unknown as { FormRec: { internal: Internal } }).FormRec.internal
  const q = <T extends Element>(selector: string): T => document.querySelector<T>(selector)!
  const appId = new URLSearchParams(location.search).get('app') ?? ''
  const base = location.origin
  const parent: Window | null = window.opener ?? (window.parent !== window ? window.parent : null)

  let hostOrigin: string | undefined
  let keeper: Keeper | undefined
  let eng: Engine | undefined
  let kind: Kind = 'screen-camera'
  let title: string | undefined
  let last: Video | undefined
  let started = false

  const say = (message: Record<string, unknown>): void => {
    if (parent && hostOrigin) parent.postMessage({ source: 'formrec-record', ...message }, hostOrigin)
  }
  const life = (state: string): void => say({ type: 'lifecycle', state })
  const screen = (name: string): void => { document.body.dataset['screen'] = name }
  const setText = (el: Element, text: string): void => { if (el.textContent !== text) el.textContent = text }
  const error = (message: string): void => setText(q('[data-error]'), message)
  const clock = (ms: number): string => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`
  const start = q<HTMLButtonElement>('[data-act="start"]')

  function setKind(next: Kind): void {
    kind = next
    for (const b of document.querySelectorAll<HTMLElement>('[data-kind]')) b.setAttribute('aria-pressed', String(b.dataset['kind'] === next))
    const tab = q<HTMLInputElement>('[data-opt="tabAudio"]')
    tab.disabled = next === 'camera'
  }
  for (const b of document.querySelectorAll<HTMLElement>('[data-kind]')) b.addEventListener('click', () => setKind(b.dataset['kind'] as Kind))

  function reset(): void {
    started = false
    eng = undefined
    q<HTMLVideoElement>('[data-preview]').srcObject = null
    screen('setup')
  }

  async function begin(): Promise<void> {
    if (!keeper || started) return
    error('')
    started = true
    life('permission')
    const microphone = q<HTMLInputElement>('[data-opt="microphone"]').checked
    const tabAudio = q<HTMLInputElement>('[data-opt="tabAudio"]').checked && kind !== 'camera'
    const e = internal.engine({ kind, microphone, tabAudio, title, getSession: () => keeper!.token(), base })
    eng = e
    e.on('preview', (stream) => { q<HTMLVideoElement>('[data-preview]').srcObject = stream as MediaStream; void q<HTMLVideoElement>('[data-preview]').play().catch(() => undefined) })
    e.on('tick', (ms) => setText(q('[data-timer]'), clock(ms as number)))
    e.on('recording-start', () => { screen('recording'); say({ type: 'start' }); life('recording') })
    e.on('pause', () => { setText(q('[data-state]'), 'Paused'); setText(q('[data-act="pause"]'), 'Resume'); life('paused') })
    e.on('resume', () => { setText(q('[data-state]'), 'Recording'); setText(q('[data-act="pause"]'), 'Pause'); life('recording') })
    e.on('restart', () => { setText(q('[data-timer]'), '0:00'); setText(q('[data-state]'), 'Recording'); setText(q('[data-act="pause"]'), 'Pause') })
    try {
      await e.start()
    } catch (err) {
      error((err as Error).message)
      life('error')
      say({ type: 'error', message: (err as Error).message })
      reset()
    }
  }

  async function finish(): Promise<void> {
    if (!eng) return
    screen('uploading')
    life('uploading')
    try {
      const video = await eng.stop()
      last = video
      const link = q<HTMLInputElement>('[data-link]')
      link.value = video.shareUrl
      screen('done')
      life('complete')
      say({ type: 'complete', video })
    } catch (err) {
      error((err as Error).message)
      life('error')
      say({ type: 'error', message: (err as Error).message })
      screen('recording')
    }
  }

  async function leave(): Promise<void> {
    if (document.body.dataset['screen'] === 'done') return void say({ type: 'done' })
    if (eng) await eng.cancel().catch(() => undefined)
    reset()
    say({ type: 'cancel' })
  }

  q('[data-act="start"]').addEventListener('click', () => void begin())
  q('[data-act="pause"]').addEventListener('click', () => { if (eng?.state === 'paused') eng.resume(); else eng?.pause() })
  q('[data-act="restart"]').addEventListener('click', () => void eng?.restart().catch((err: Error) => error(err.message)))
  q('[data-act="stop"]').addEventListener('click', () => void finish())
  q('[data-act="close"]').addEventListener('click', () => void leave())
  q('[data-act="done"]').addEventListener('click', () => say({ type: 'done' }))
  q('[data-act="insert"]').addEventListener('click', () => say({ type: 'insert' }))
  q('[data-act="copy"]').addEventListener('click', () => {
    const link = q<HTMLInputElement>('[data-link]')
    void navigator.clipboard.writeText(link.value).catch(() => { link.select() })
  })

  async function init(data: { jwt?: string; guest?: string; insert?: boolean; kind?: Kind; title?: string }, origin: string): Promise<void> {
    hostOrigin = origin
    title = data.title
    if (data.kind) setKind(data.kind)
    if (data.insert) q<HTMLElement>('[data-act="insert"]').hidden = false
    keeper = internal.sessionKeeper(base, async () => ({ appId, jwt: data.jwt, guest: data.guest, hostOrigin: origin }))
    try {
      const info = await keeper.first()
      const l = info.limits
      setText(q('[data-limits]'), l && (l.guestSeconds > 0 || l.remaining !== null)
        ? [l.guestSeconds > 0 ? `Recordings can be up to ${Math.round(l.guestSeconds / 60 * 10) / 10} minutes.` : '', l.remaining !== null ? `${l.remaining} left.` : ''].filter(Boolean).join(' ')
        : '')
      start.disabled = false
    } catch (err) {
      error((err as Error).message)
      say({ type: 'error', message: (err as Error).message })
    }
  }

  window.addEventListener('message', (ev: MessageEvent) => {
    const d = ev.data as { source?: string; type?: string } | null
    if (!parent || ev.source !== parent || !d || d.source !== 'formrec-host') return
    if (d.type === 'init' && !hostOrigin) void init(d as Parameters<typeof init>[0], ev.origin)
    else if (d.type === 'cancel' && ev.origin === hostOrigin) void leave()
  })
  parent?.postMessage({ source: 'formrec-record', type: 'ready' }, '*')
})()
