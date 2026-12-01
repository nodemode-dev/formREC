/**
 * The FormRec recorder SDK, hosted on a relay (R1-55, R4-81): a site includes this script from the relay and gets a
 * record button, or draws its own controls, with the screen, the camera, both, and tab audio recorded in the visitor's
 * browser and uploaded in chunks to the relay. The recording lands in the owner's FormRec library on the next relay
 * sync. Documented in docs/recorder-sdk.md; the types are in formrec-record-sdk.d.ts next to this file.
 *
 *   <script src="https://relay.example.com/sdk/formrec-record-sdk.js"></script>
 *   const sdk = await FormRec.setup({ appId: 'frapp_...' })
 *   if (sdk.isSupported()) sdk.configureButton({ element: button, hooks: { onComplete: (video) => use(video.shareUrl) } })
 *
 * Standard apps record in the hosted page (an iframe over the site, or a popup); Custom UI apps record in the site's own
 * page through createRecorder. A classic script (no modules), everything inside one function; window.FormRec is the API.
 * This is not formrec-sdk.js (the pairing SDK that records into a FormRec on the same computer, port 8774).
 */
;(() => {
  type Kind = 'screen-camera' | 'screen' | 'camera'
  type Lifecycle = 'opened' | 'permission' | 'recording' | 'paused' | 'uploading' | 'complete' | 'closed' | 'error'
  type EventName = 'recording-start' | 'pause' | 'resume' | 'cancel' | 'complete' | 'insert-click' | 'lifecycle-update' | 'error' | 'tick'
  interface Video { id: string; shareId: string; title: string; durationMs: number; shareUrl: string; embedUrl: string; html: string }
  type Token = string | (() => string | Promise<string>)
  interface SetupOptions { appId: string; publicBase?: string; jwt?: Token; guest?: string }
  interface Hooks {
    onStart?: () => void
    onCancel?: () => void
    onComplete?: (video: Video) => void
    onInsertClicked?: (video: Video) => void
    onLifecycleUpdate?: (state: Lifecycle) => void
    onError?: (error: Error) => void
  }
  interface SessionReply {
    session: string
    expiresAt: string
    guest: string
    authed: boolean
    app: { id: string; name: string; mode: 'standard' | 'custom' }
    limits: { guestCount: number; guestSeconds: number; remaining: number | null } | null
    publicBase: string
  }
  interface EngineOptions {
    kind: Kind
    microphone: boolean
    tabAudio: boolean
    title?: string
    getSession: () => Promise<string>
    base: string
  }

  const GUEST_KEY = 'formrec.record.guest'
  const scriptBase = ((): string | undefined => {
    try {
      return new URL((document.currentScript as HTMLScriptElement | null)?.src ?? '').origin
    } catch {
      return undefined
    }
  })()

  class SdkError extends Error {
    constructor(message: string, readonly code: string, readonly status = 0) {
      super(message)
      this.name = 'FormRecError'
    }
  }

  function isSupported(): boolean {
    return typeof window !== 'undefined' && typeof MediaRecorder !== 'undefined' && typeof fetch === 'function'
      && !!navigator.mediaDevices?.getDisplayMedia && !!navigator.mediaDevices?.getUserMedia && window.isSecureContext
  }

  function emitter() {
    const map = new Map<string, Set<(arg?: unknown) => void>>()
    return {
      on(name: string, fn: (arg?: unknown) => void) { (map.get(name) ?? map.set(name, new Set()).get(name)!).add(fn) },
      off(name: string, fn: (arg?: unknown) => void) { map.get(name)?.delete(fn) },
      has(name: string): boolean { return (map.get(name)?.size ?? 0) > 0 },
      emit(name: string, arg?: unknown) {
        for (const fn of [...(map.get(name) ?? [])]) {
          try { fn(arg) } catch { /* a listener's error never stops the recorder */ }
        }
      },
    }
  }

  async function call<T>(base: string, path: string, init: { method?: string; token?: string; json?: unknown; body?: Blob; headers?: Record<string, string> }): Promise<T> {
    const headers: Record<string, string> = { ...(init.headers ?? {}) }
    if (init.token) headers['Authorization'] = `Bearer ${init.token}`
    if (init.json !== undefined) headers['Content-Type'] = 'application/json'
    let res: Response
    try {
      res = await fetch(`${base}${path}`, { method: init.method ?? 'GET', headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body })
    } catch {
      throw new SdkError('the relay could not be reached', 'network')
    }
    const text = await res.text()
    let value: { error?: string; code?: string } = {}
    try { value = text ? JSON.parse(text) : {} } catch { /* not JSON */ }
    if (!res.ok) throw new SdkError(value.error ?? `the relay answered ${res.status}`, value.code ?? 'error', res.status)
    return value as T
  }

  async function tokenOf(jwt: Token | undefined): Promise<string | undefined> {
    if (jwt === undefined) return undefined
    return typeof jwt === 'function' ? await jwt() : jwt
  }

  function guestId(preferred?: string): string {
    if (preferred) return preferred
    try {
      const have = localStorage.getItem(GUEST_KEY)
      if (have) return have
      const made = `g-${Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('')}`
      localStorage.setItem(GUEST_KEY, made)
      return made
    } catch {
      return `g-${Math.random().toString(36).slice(2, 14)}${Math.random().toString(36).slice(2, 10)}`
    }
  }

  /** A session that renews itself shortly before it expires. */
  function sessionKeeper(base: string, body: () => Promise<Record<string, unknown>>) {
    let current: SessionReply | undefined
    const fresh = async (): Promise<SessionReply> => {
      current = await call<SessionReply>(base, '/sdk/v1/session', { method: 'POST', json: await body() })
      return current
    }
    return {
      first: fresh,
      async token(): Promise<string> {
        if (!current || Date.parse(current.expiresAt) - Date.now() < 60_000) await fresh()
        return current!.session
      },
      get info(): SessionReply | undefined { return current },
    }
  }

  // ---- the engine: capture, mix, record, upload in chunks ----

  function pickMime(): string {
    const want = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4']
    return want.find((m) => MediaRecorder.isTypeSupported(m)) ?? ''
  }

  function tickWorker(ms: number, fn: () => void): () => void {
    try {
      const url = URL.createObjectURL(new Blob([`setInterval(()=>postMessage(0),${ms})`], { type: 'text/javascript' }))
      const worker = new Worker(url)
      worker.onmessage = fn
      return () => { worker.terminate(); URL.revokeObjectURL(url) }
    } catch {
      const t = setInterval(fn, ms)
      return () => clearInterval(t)
    }
  }

  function videoOf(stream: MediaStream): HTMLVideoElement {
    const v = document.createElement('video')
    v.muted = true
    v.playsInline = true
    v.srcObject = stream
    void v.play().catch(() => undefined)
    return v
  }

  function engine(o: EngineOptions) {
    const bus = emitter()
    let state: 'idle' | 'starting' | 'recording' | 'paused' | 'uploading' | 'complete' = 'idle'
    let sources: MediaStream[] = []
    let out: MediaStream | undefined
    let stopDraw: (() => void) | undefined
    let audioCtx: AudioContext | undefined
    let recorder: MediaRecorder | undefined
    let recordingId = ''
    let maxMs: number | null = null
    let queue: Promise<unknown> = Promise.resolve()
    let nextChunk = 0
    let uploadError: Error | undefined
    let activeMs = 0
    let since = 0
    let ticker: ReturnType<typeof setInterval> | undefined
    let discarding = false
    let finishing: Promise<Video> | undefined

    const set = (next: typeof state): void => { state = next; bus.emit('state', next) }
    const elapsed = (): number => activeMs + (state === 'recording' ? performance.now() - since : 0)

    async function put(id: string, n: number, blob: Blob): Promise<void> {
      for (let attempt = 0; ; attempt += 1) {
        try {
          await call(o.base, `/sdk/v1/recordings/${id}/chunks/${n}`, { method: 'PUT', token: await o.getSession(), body: blob, headers: { 'Content-Type': 'application/octet-stream' } })
          return
        } catch (error) {
          const status = (error as SdkError).status
          if (attempt >= 4 || (status >= 400 && status < 500 && status !== 401 && status !== 429)) throw error
          await new Promise((r) => setTimeout(r, 400 * 2 ** attempt))
        }
      }
    }

    function release(): void {
      stopDraw?.()
      stopDraw = undefined
      if (ticker) clearInterval(ticker)
      ticker = undefined
      for (const s of sources) for (const t of s.getTracks()) t.stop()
      sources = []
      void audioCtx?.close().catch(() => undefined)
      audioCtx = undefined
      out = undefined
    }

    async function capture(): Promise<MediaStream> {
      const wantScreen = o.kind !== 'camera'
      const wantCamera = o.kind !== 'screen'
      let display: MediaStream | undefined
      let camera: MediaStream | undefined
      let mic: MediaStream | undefined
      try {
        if (wantScreen) display = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: o.tabAudio })
        if (wantCamera) camera = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false })
        if (o.microphone) mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: false })
      } catch (error) {
        for (const s of [display, camera, mic]) s?.getTracks().forEach((t) => t.stop())
        const name = (error as DOMException).name
        throw new SdkError(name === 'NotAllowedError' ? 'permission to record was denied' : `the browser could not start capture: ${(error as Error).message}`, name === 'NotAllowedError' ? 'permission' : 'capture')
      }
      sources = [display, camera, mic].filter((s): s is MediaStream => Boolean(s))
      let picture: MediaStreamTrack
      if (display && camera) picture = compose(display, camera)
      else picture = (display ?? camera)!.getVideoTracks()[0]!
      const audio = [display, mic].flatMap((s) => (s ? s.getAudioTracks() : []))
      const tracks: MediaStreamTrack[] = [picture]
      if (audio.length === 1) tracks.push(audio[0]!)
      else if (audio.length > 1) tracks.push(mix(audio))
      // The person stops sharing from the browser's own bar: that ends the recording.
      display?.getVideoTracks()[0]?.addEventListener('ended', () => { if (state === 'recording' || state === 'paused') void stop().catch(() => undefined) })
      return new MediaStream(tracks)
    }

    function compose(display: MediaStream, camera: MediaStream): MediaStreamTrack {
      const screen = videoOf(display)
      const cam = videoOf(camera)
      const canvas = document.createElement('canvas')
      const settings = display.getVideoTracks()[0]!.getSettings()
      const scale = Math.min(1, 1280 / (settings.width ?? 1280), 720 / (settings.height ?? 720))
      canvas.width = Math.max(2, Math.round((settings.width ?? 1280) * scale / 2) * 2)
      canvas.height = Math.max(2, Math.round((settings.height ?? 720) * scale / 2) * 2)
      const ctx = canvas.getContext('2d')!
      const diameter = Math.round(canvas.height * 0.24)
      const draw = (): void => {
        ctx.fillStyle = '#000'
        ctx.fillRect(0, 0, canvas.width, canvas.height)
        if (screen.videoWidth) ctx.drawImage(screen, 0, 0, canvas.width, canvas.height)
        if (!cam.videoWidth) return
        const x = Math.round(canvas.height * 0.04)
        const y = canvas.height - diameter - x
        const side = Math.min(cam.videoWidth, cam.videoHeight)
        ctx.save()
        ctx.beginPath()
        ctx.arc(x + diameter / 2, y + diameter / 2, diameter / 2, 0, Math.PI * 2)
        ctx.clip()
        ctx.drawImage(cam, (cam.videoWidth - side) / 2, (cam.videoHeight - side) / 2, side, side, x, y, diameter, diameter)
        ctx.restore()
        ctx.lineWidth = 3
        ctx.strokeStyle = '#fff'
        ctx.beginPath()
        ctx.arc(x + diameter / 2, y + diameter / 2, diameter / 2, 0, Math.PI * 2)
        ctx.stroke()
      }
      // A timer in a worker keeps drawing when the page is in a background tab (the person is sharing another window).
      stopDraw = tickWorker(33, draw)
      draw()
      return canvas.captureStream(30).getVideoTracks()[0]!
    }

    function mix(tracks: MediaStreamTrack[]): MediaStreamTrack {
      audioCtx = new AudioContext()
      void audioCtx.resume().catch(() => undefined)
      const dest = audioCtx.createMediaStreamDestination()
      for (const t of tracks) audioCtx.createMediaStreamSource(new MediaStream([t])).connect(dest)
      return dest.stream.getAudioTracks()[0]!
    }

    async function begin(): Promise<void> {
      const made = await call<{ id: string; maxMs: number | null }>(o.base, '/sdk/v1/recordings', { method: 'POST', token: await o.getSession(), json: { title: o.title, kind: o.kind, mimeType: pickMime() } })
      recordingId = made.id
      maxMs = made.maxMs
      nextChunk = 0
      uploadError = undefined
      activeMs = 0
      discarding = false
      queue = Promise.resolve()
      const id = made.id
      const rec = new MediaRecorder(out!, { mimeType: pickMime() || undefined, videoBitsPerSecond: 2_500_000 })
      rec.ondataavailable = (e) => {
        if (!e.data.size || discarding) return
        const n = nextChunk
        nextChunk += 1
        queue = queue.then(() => (uploadError ? undefined : put(id, n, e.data))).catch((error: Error) => { uploadError = error })
      }
      recorder = rec
      rec.start(1000)
      since = performance.now()
      set('recording')
    }

    async function start(): Promise<void> {
      if (state !== 'idle') return
      set('starting')
      try {
        out = await capture()
        bus.emit('preview', out)
        await begin()
      } catch (error) {
        release()
        set('idle')
        throw error
      }
      bus.emit('recording-start')
      ticker = setInterval(() => {
        const ms = elapsed()
        bus.emit('tick', ms)
        if (maxMs !== null && ms >= maxMs && state === 'recording') void stop().catch(() => undefined)
      }, 250)
    }

    function pause(): void {
      if (state !== 'recording' || !recorder) return
      recorder.pause()
      activeMs += performance.now() - since
      set('paused')
      bus.emit('pause')
    }

    function resume(): void {
      if (state !== 'paused' || !recorder) return
      recorder.resume()
      since = performance.now()
      set('recording')
      bus.emit('resume')
    }

    function halt(): Promise<void> {
      const rec = recorder
      if (!rec || rec.state === 'inactive') return Promise.resolve()
      return new Promise((resolve) => {
        rec.addEventListener('stop', () => resolve(), { once: true })
        rec.stop()
      })
    }

    function stop(): Promise<Video> {
      if (finishing) return finishing
      if (state !== 'recording' && state !== 'paused') return Promise.reject(new SdkError('nothing is being recorded', 'state'))
      finishing = (async () => {
        const duration = Math.round(elapsed())
        set('uploading')
        await halt()
        release()
        await queue
        if (uploadError) throw uploadError
        const video = await call<Video>(o.base, `/sdk/v1/recordings/${recordingId}/complete`, { method: 'POST', token: await o.getSession(), json: { durationMs: duration, title: o.title } })
        set('complete')
        bus.emit('complete', video)
        return video
      })()
      finishing.catch(() => { finishing = undefined })
      return finishing
    }

    async function discard(): Promise<void> {
      discarding = true
      await halt()
      await queue.catch(() => undefined)
      const id = recordingId
      recordingId = ''
      if (id) await call(o.base, `/sdk/v1/recordings/${id}`, { method: 'DELETE', token: await o.getSession() }).catch(() => undefined)
    }

    async function restart(): Promise<void> {
      if (state !== 'recording' && state !== 'paused') throw new SdkError('nothing is being recorded', 'state')
      await discard()
      await begin()
      bus.emit('restart')
    }

    async function cancel(): Promise<void> {
      const live = state === 'recording' || state === 'paused' || state === 'uploading'
      await discard()
      release()
      finishing = undefined
      set('idle')
      if (live) bus.emit('cancel')
    }

    return { start, pause, resume, stop, restart, cancel, on: bus.on, off: bus.off, elapsed, get state() { return state }, get preview() { return out } }
  }

  // ---- the public API ----

  function unsupported(): never {
    throw new SdkError('this browser cannot record (it needs MediaRecorder, screen capture and a secure page)', 'unsupported')
  }

  /** A Custom UI recorder: the site draws the controls and calls these. */
  function createRecorder(session: ReturnType<typeof sessionKeeper>, base: string, opts: { kind?: Kind; microphone?: boolean; tabAudio?: boolean; title?: string } = {}) {
    if (!isSupported()) unsupported()
    const bus = emitter()
    const eng = engine({ kind: opts.kind ?? 'screen-camera', microphone: opts.microphone ?? true, tabAudio: opts.tabAudio ?? true, title: opts.title, getSession: () => session.token(), base })
    let life: Lifecycle = 'opened'
    const lifecycle = (next: Lifecycle): void => {
      if (next === life) return
      life = next
      bus.emit('lifecycle-update', next)
    }
    eng.on('recording-start', () => { bus.emit('recording-start'); lifecycle('recording') })
    for (const name of ['pause', 'resume', 'restart', 'cancel', 'tick'] as const) eng.on(name, (arg) => bus.emit(name, arg))
    eng.on('complete', (video) => { lifecycle('complete'); bus.emit('complete', video) })
    eng.on('state', (s) => {
      if (s === 'paused') lifecycle('paused')
      else if (s === 'recording' && life === 'paused') lifecycle('recording')
      else if (s === 'uploading') lifecycle('uploading')
      else if (s === 'idle' && life !== 'opened') lifecycle('closed')
    })
    return {
      on: bus.on, off: bus.off,
      async start() { lifecycle('permission'); try { await eng.start() } catch (error) { lifecycle('error'); bus.emit('error', error); throw error } },
      pause: eng.pause, resume: eng.resume, stop: eng.stop, restart: eng.restart, cancel: eng.cancel,
      get state() { return eng.state },
      elapsedMs: eng.elapsed,
    }
  }

  const FRAME_ALLOW = 'display-capture; camera; microphone; autoplay; clipboard-write'

  /** The Standard record button: opens the hosted recorder over the page (or in a popup) and relays its events. */
  function configureButton(base: string, appId: string, jwt: Token | undefined, guest: string | undefined, options: { element: HTMLElement; hooks?: Hooks; display?: 'modal' | 'popup'; kind?: Kind; title?: string }) {
    if (!options.element) throw new SdkError('configureButton needs an element', 'bad-request')
    const bus = emitter()
    const hooks = options.hooks ?? {}
    const map: Record<string, (arg?: unknown) => void> = {
      'recording-start': () => hooks.onStart?.(),
      cancel: () => hooks.onCancel?.(),
      complete: (v) => hooks.onComplete?.(v as Video),
      'insert-click': (v) => hooks.onInsertClicked?.(v as Video),
      'lifecycle-update': (s) => hooks.onLifecycleUpdate?.(s as Lifecycle),
      error: (e) => hooks.onError?.(e as Error),
    }
    const fire = (name: EventName, arg?: unknown): void => {
      try { map[name]?.(arg) } catch { /* the site's hook failed; the recorder goes on */ }
      bus.emit(name, arg)
    }
    let overlay: HTMLElement | undefined
    let target: Window | null = null
    let popup: Window | null = null
    let watch: ReturnType<typeof setInterval> | undefined
    let finished = false
    let last: Video | undefined

    const close = (cancelled = false): void => {
      window.removeEventListener('message', onMessage)
      if (watch) clearInterval(watch)
      watch = undefined
      overlay?.remove()
      overlay = undefined
      if (popup && !popup.closed) popup.close()
      popup = null
      target = null
      options.element.removeAttribute('aria-expanded')
      if (cancelled) fire('cancel')
      fire('lifecycle-update', 'closed')
    }
    const closeAsCancel = (): void => close(!finished)

    function onMessage(ev: MessageEvent): void {
      if (ev.origin !== base || ev.source !== target) return
      const d = ev.data as { source?: string; type?: string; state?: Lifecycle; video?: Video; message?: string } | null
      if (!d || d.source !== 'formrec-record') return
      if (d.type === 'ready') {
        void (async () => {
          const token = await tokenOf(jwt).catch(() => undefined)
          target?.postMessage({ source: 'formrec-host', type: 'init', appId, jwt: token, guest, insert: Boolean(hooks.onInsertClicked || bus.has('insert-click')), kind: options.kind, title: options.title }, base)
        })()
      } else if (d.type === 'lifecycle' && d.state) fire('lifecycle-update', d.state)
      else if (d.type === 'start') fire('recording-start')
      else if (d.type === 'complete' && d.video) { finished = true; last = d.video; fire('complete', d.video) }
      else if (d.type === 'insert' && last) { fire('insert-click', last); close() }
      else if (d.type === 'cancel') closeAsCancel()
      else if (d.type === 'done') close()
      else if (d.type === 'error') fire('error', new SdkError(d.message ?? 'the recorder failed', 'error'))
    }

    function open(): void {
      if (overlay || popup) return
      if (!isSupported()) { fire('error', new SdkError('this browser cannot record', 'unsupported')); return }
      finished = false
      last = undefined
      const url = `${base}/sdk/record?app=${encodeURIComponent(appId)}`
      window.addEventListener('message', onMessage)
      options.element.setAttribute('aria-expanded', 'true')
      if (options.display === 'popup') {
        popup = window.open(url, 'formrec-record', 'popup,width=520,height=680')
        target = popup
        if (!popup) { window.removeEventListener('message', onMessage); fire('error', new SdkError('the popup was blocked', 'popup')); return }
        watch = setInterval(() => { if (popup?.closed) closeAsCancel() }, 500)
      } else {
        const frame = document.createElement('iframe')
        frame.src = url
        frame.title = 'FormREC recorder'
        frame.setAttribute('allow', FRAME_ALLOW)
        frame.setAttribute('data-formrec-recorder', '')
        Object.assign(frame.style, { width: '100%', height: '100%', border: '0', background: 'transparent', colorScheme: 'normal' })
        const box = document.createElement('div')
        Object.assign(box.style, { width: 'min(520px, 100%)', height: 'min(640px, 100%)', borderRadius: '14px', overflow: 'hidden', boxShadow: '0 20px 60px rgba(0,0,0,.4)', background: '#fff' })
        box.appendChild(frame)
        const back = document.createElement('div')
        back.setAttribute('data-formrec-overlay', '')
        back.setAttribute('role', 'dialog')
        back.setAttribute('aria-modal', 'true')
        Object.assign(back.style, { position: 'fixed', inset: '0', zIndex: '2147483000', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '16px', background: 'rgba(0,0,0,.55)' })
        back.appendChild(box)
        back.addEventListener('mousedown', (e) => {
          if (e.target === back) target?.postMessage({ source: 'formrec-host', type: 'cancel' }, base)
        })
        document.body.appendChild(back)
        overlay = back
        target = frame.contentWindow
      }
      fire('lifecycle-update', 'opened')
    }

    const onClick = (e: Event): void => { e.preventDefault(); open() }
    options.element.addEventListener('click', onClick)
    return {
      on: (name: EventName, fn: (arg?: unknown) => void) => { bus.on(name, fn) },
      off: (name: EventName, fn: (arg?: unknown) => void) => { bus.off(name, fn) },
      open,
      close: () => { if (overlay || popup) closeAsCancel() },
      remove: () => { options.element.removeEventListener('click', onClick); if (overlay || popup) closeAsCancel() },
    }
  }

  async function setup(opts: SetupOptions) {
    if (!opts || !opts.appId) throw new SdkError('setup needs an appId', 'bad-request')
    const base = (opts.publicBase ?? scriptBase ?? '').replace(/\/+$/, '')
    if (!base) throw new SdkError('setup needs publicBase (the address of your relay) when the script is not loaded from it', 'bad-request')
    const guest = guestId(opts.guest)
    const keeper = sessionKeeper(base, async () => ({ appId: opts.appId, guest, jwt: await tokenOf(opts.jwt) }))
    const info = await keeper.first()
    const bus = emitter()
    const buttons = new Set<{ remove(): void }>()
    return {
      app: info.app,
      limits: info.limits,
      authed: info.authed,
      isSupported,
      configureButton(options: { element: HTMLElement; hooks?: Hooks; display?: 'modal' | 'popup'; kind?: Kind; title?: string }) {
        if (info.app.mode !== 'standard') throw new SdkError('this app uses the Custom UI; draw your own controls with createRecorder', 'wrong-mode')
        const b = configureButton(base, opts.appId, opts.jwt, guest, options)
        buttons.add(b)
        for (const name of ['recording-start', 'cancel', 'complete', 'insert-click', 'lifecycle-update', 'error'] as const) b.on(name, (arg) => bus.emit(name, arg))
        return b
      },
      createRecorder(options?: { kind?: Kind; microphone?: boolean; tabAudio?: boolean; title?: string }) {
        if (info.app.mode !== 'custom') throw new SdkError('this app uses the Standard recorder; use configureButton', 'wrong-mode')
        return createRecorder(keeper, base, options)
      },
      on: (name: EventName, fn: (arg?: unknown) => void) => { bus.on(name, fn) },
      off: (name: EventName, fn: (arg?: unknown) => void) => { bus.off(name, fn) },
      destroy() { for (const b of buttons) b.remove(); buttons.clear() },
    }
  }

  const internal = { engine, sessionKeeper, call, tokenOf, guestId, SdkError, pickMime }
  ;(window as unknown as { FormRec: unknown }).FormRec = { version: 1, setup, isSupported, internal }
})()
