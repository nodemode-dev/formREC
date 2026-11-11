/**
 * The live link's page (/l/<liveId>, served by the share servers): wires what the server drew. The picture is played by
 * live-hls.ts, the bar is the app player's (player-controls.ts) in its live form, and the state the server rendered
 * (waiting, connecting, live, paused, ended) is kept in step by one attribute on the page; every note for every state is
 * already in the first frame, so a change of state moves nothing. A browser that cannot play the picture, or gets none within
 * twenty seconds, is told so ("unsupported"). When the live ends the viewer goes to the recording's
 * share page if the server names one, else the page says it ended.
 */
import { controlBar, type ControlsClock } from './player-controls.js'
import { LiveLoader } from './live-hls.js'

interface Boot {
  api: string
  state: string
  next: string | null
}

const POLL_MS = 2000
/** Without a picture this long after the page began to load it, the page says this browser cannot play it. */
const NO_PICTURE_MS = 20_000

function start(root: HTMLElement): void {
  const boot = JSON.parse(root.querySelector('script[data-lv-boot]')?.textContent ?? '{}') as Boot
  const video = root.querySelector<HTMLVideoElement>('[data-lv-video]')!
  const frame = root.querySelector<HTMLElement>('[data-lv-frame]')!
  const stage = root.querySelector<HTMLElement>('[data-lv-stage]')!
  const host = root.querySelector<HTMLElement>('[data-lv-bar]')!
  const abort = new AbortController()
  const lane: ControlsClock = { get ms() { return video.currentTime * 1000 }, place: () => undefined, elements: [video] }
  const controls = controlBar({ lead: video, timeline: lane, durationMs: 0, chapters: [], frame, stage, video, host, extra: [], signal: abort.signal, speed: false, live: true })
  video.after(controls.surface, controls.bigPlay)

  let server = boot.state
  let playing = false
  // The browser can play neither form of the picture, or no picture came in time: the page says so.
  let cannot = false
  const show = (): void => {
    const state = server === 'ended' ? 'ended' : server === 'waiting' ? 'waiting' : playing ? (server === 'paused' ? 'paused' : 'live') : cannot ? 'unsupported' : 'connecting'
    if (root.getAttribute('data-lv') !== state) root.setAttribute('data-lv', state)
  }

  let loader: LiveLoader | undefined
  const begin = (): void => {
    if (loader || server === 'ended' || server === 'waiting') return
    loader = new LiveLoader(video, boot.api, {
      state: (s) => { playing = s === 'playing'; if (s === 'unsupported') cannot = true; show() },
      behind: (b) => frame.toggleAttribute('data-behind', b),
    }, abort.signal)
    void loader.start()
    setTimeout(() => { if (!playing) { cannot = true; show() } }, NO_PICTURE_MS)
  }
  host.querySelector('[data-pc-live]')?.addEventListener('click', () => loader?.goLive())
  video.addEventListener('playing', () => { playing = true; show() })

  const poll = async (): Promise<void> => {
    if (abort.signal.aborted) return
    try {
      const res = await fetch(`${boot.api}state`, { cache: 'no-store', signal: abort.signal })
      if (res.status === 403) { location.reload(); return }
      if (res.ok) {
        const next = (await res.json()) as { state: string; next?: string }
        if (next.state === 'ended') {
          abort.abort()
          server = 'ended'
          show()
          video.pause()
          if (next.next) location.replace(next.next)
          return
        }
        server = next.state
        begin()
        show()
      }
    } catch {
      // The next poll tries again.
    }
    setTimeout(() => void poll(), POLL_MS)
  }
  begin()
  show()
  void poll()
}

const root = document.querySelector<HTMLElement>('[data-live-view]')
if (root) start(root)
