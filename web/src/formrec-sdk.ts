/**
 * The FormRec recorder SDK (R1-55, R4-81): a web page includes this script and records itself (its tab, a window or
 * the screen, with the microphone if asked) into the FormRec on the same computer, through the recorder SDK listener
 * (Settings, Integrations, Recorder SDK; http://127.0.0.1:8774 by default). The first time, the page pairs: it shows
 * a six-digit code, the person approves the same code in FormRec, and the page keeps the key it gets (localStorage,
 * per FormRec address). Documented in docs/integrations.md.
 *
 *   <script src="http://127.0.0.1:8774/formrec-sdk.js"></script>
 *   const rec = FormRec.recorder({ name: 'My app', onCode: (code) => show(code) })
 *   await rec.pair(); await rec.start({ audio: true }); ... const { id, player } = await rec.stop({ title: 'Bug' })
 *
 * A classic script (no modules), so it works from any page; everything is inside one function.
 */
;(() => {
  type State = 'idle' | 'pairing' | 'ready' | 'recording' | 'paused' | 'uploading'
  interface Options {
    server?: string
    name?: string
    onCode?: (code: string) => void
    onState?: (state: State) => void
  }
  interface StartOptions {
    audio?: boolean
    /** Prefer this tab (Chrome and Edge offer it first). */
    preferCurrentTab?: boolean
  }
  const KEY_PREFIX = 'formrec.sdk.key.'

  function isSupported(): boolean {
    return typeof MediaRecorder !== 'undefined' && !!navigator.mediaDevices?.getDisplayMedia && typeof fetch === 'function'
  }

  function recorder(opts: Options = {}) {
    const server = (opts.server ?? 'http://127.0.0.1:8774').replace(/\/+$/, '')
    let state: State = 'idle'
    let key: string | null = null
    try { key = localStorage.getItem(KEY_PREFIX + server) } catch { key = null }
    let media: MediaRecorder | null = null
    let streams: MediaStream[] = []
    let chunks: Blob[] = []
    let startedAt = 0
    let pausedAt = 0
    let pausedMs = 0
    const set = (next: State) => { state = next; opts.onState?.(next) }
    const auth = (): Record<string, string> => (key ? { Authorization: `Bearer ${key}` } : {})

    async function paired(): Promise<boolean> {
      if (!key) return false
      const res = await fetch(`${server}/status`, { headers: auth() })
      const body = (await res.json()) as { paired?: boolean }
      return body.paired === true
    }

    /** Pair this page with FormRec (resolves once the person approves the code there; rejects if denied or expired). */
    async function pair(timeoutMs = 5 * 60_000): Promise<void> {
      if (await paired().catch(() => false)) { set('ready'); return }
      set('pairing')
      const res = await fetch(`${server}/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: opts.name ?? document.title }) })
      if (!res.ok) { set('idle'); throw new Error(`FormRec refused to pair (${res.status})`) }
      const { pairing, code } = (await res.json()) as { pairing: string; code: string }
      opts.onCode?.(code)
      const until = Date.now() + timeoutMs
      while (Date.now() < until) {
        await new Promise((r) => setTimeout(r, 1500))
        const poll = (await (await fetch(`${server}/pair/${pairing}`)).json()) as { status: string; key?: string }
        if (poll.status === 'approved' && poll.key) {
          key = poll.key
          try { localStorage.setItem(KEY_PREFIX + server, key) } catch { /* the key lasts for this page only */ }
          set('ready')
          return
        }
        if (poll.status === 'denied' || poll.status === 'expired') break
      }
      set('idle')
      throw new Error('pairing was not approved in FormRec')
    }

    async function start(o: StartOptions = {}): Promise<void> {
      if (!isSupported()) throw new Error('this browser cannot record a page (needs getDisplayMedia and MediaRecorder)')
      if (state === 'recording' || state === 'paused') return
      const display = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: true, preferCurrentTab: o.preferCurrentTab ?? true } as DisplayMediaStreamOptions)
      streams = [display]
      const tracks = [...display.getTracks()]
      if (o.audio) {
        const mic = await navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => null)
        if (mic) { streams.push(mic); tracks.push(...mic.getAudioTracks()) }
      }
      const type = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t))
      media = new MediaRecorder(new MediaStream(tracks), type ? { mimeType: type } : undefined)
      chunks = []
      media.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data) }
      display.getVideoTracks()[0]?.addEventListener('ended', () => { if (media?.state !== 'inactive') media?.stop() })
      media.start(1000)
      startedAt = performance.now()
      pausedMs = 0
      set('recording')
    }

    function pause(): void {
      if (media?.state === 'recording') { media.pause(); pausedAt = performance.now(); set('paused') }
    }
    function resume(): void {
      if (media?.state === 'paused') { media.resume(); pausedMs += performance.now() - pausedAt; set('recording') }
    }
    /** Throw the take away and start again with the same sources. */
    function cancel(): void {
      if (media && media.state !== 'inactive') { media.ondataavailable = null; media.stop() }
      for (const s of streams) for (const t of s.getTracks()) t.stop()
      media = null; chunks = []; set(key ? 'ready' : 'idle')
    }

    /** Stop and upload into FormRec's library; resolves with the new recording's id and its player link. */
    async function stop(o: { title?: string } = {}): Promise<{ id: string; player?: string }> {
      if (!media) throw new Error('not recording')
      const rec = media
      if (rec.state === 'paused') resume()
      const durationMs = Math.round(performance.now() - startedAt - pausedMs)
      await new Promise<void>((resolve) => { rec.onstop = () => resolve(); if (rec.state !== 'inactive') rec.stop(); else resolve() })
      for (const s of streams) for (const t of s.getTracks()) t.stop()
      set('uploading')
      const blob = new Blob(chunks, { type: 'video/webm' })
      media = null; chunks = []
      const q = new URLSearchParams({ title: o.title ?? document.title ?? 'Page recording', durationMs: String(durationMs) })
      const res = await fetch(`${server}/recordings?${q.toString()}`, { method: 'POST', headers: { ...auth(), 'Content-Type': 'video/webm' }, body: blob })
      set('ready')
      if (!res.ok) throw new Error(`FormRec did not save the recording (${res.status})`)
      return (await res.json()) as { id: string; player?: string }
    }

    return { pair, paired, start, pause, resume, cancel, stop, get state() { return state } }
  }

  const w = window as unknown as { FormRec?: Record<string, unknown> }
  w.FormRec = { ...(w.FormRec ?? {}), isSupported, recorder, sdkVersion: 1 }
})()
