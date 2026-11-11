/**
 * Plays several tracks as one timeline. The first element leads; each other
 * follows at its own offset, corrected when it drifts, and waits silent
 * before its start. A track recorded by a guest who joined late starts late.
 */
import { startPlay } from './play.js'

export interface Lane {
  el: HTMLMediaElement
  offsetMs: number
}

export const DRIFT_S = 0.15

export class Timeline {
  private readonly lead: Lane
  private readonly rest: Lane[]
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(lanes: Lane[]) {
    if (lanes.length === 0) throw new Error('a timeline needs a track')
    this.lead = lanes[0]!
    this.rest = lanes.slice(1)
    const el = this.lead.el
    el.addEventListener('play', () => { this.follow(); this.timer = setInterval(() => this.follow(), 250) })
    // When the lead track ends, the others play on to their own ends.
    el.addEventListener('pause', () => {
      clearInterval(this.timer)
      if (!el.ended) this.rest.forEach((l) => l.el.pause())
    })
    el.addEventListener('seeked', () => this.follow())
    el.addEventListener('ratechange', () => this.rest.forEach((l) => { l.el.playbackRate = el.playbackRate }))
    // A follower the browser will not play (startPlay paused it) stops the timeline the same way, so the bar says why.
    for (const lane of this.rest) {
      lane.el.addEventListener('playrefused', (e) => {
        const reason = String((e as CustomEvent<string>).detail)
        if (reason === 'AbortError' || el.paused) return
        el.pause()
        el.dispatchEvent(new CustomEvent('playrefused', { detail: reason }))
      })
    }
  }

  /** Every media element on the timeline, the lead first (some, such as a microphone track, are not in the page). */
  get elements(): HTMLMediaElement[] {
    return [this.lead.el, ...this.rest.map((l) => l.el)]
  }

  /** Where the timeline is, in ms. */
  get ms(): number {
    return this.lead.el.currentTime * 1000 + this.lead.offsetMs
  }

  /** Go to `ms` and play (a chapter, a word in the transcript). */
  seek(ms: number): void {
    this.place(ms)
    void startPlay(this.lead.el)
  }

  /** Go to `ms` and keep playing or paused as before (the control bar's scrubber and keys). */
  place(ms: number): void {
    this.lead.el.currentTime = Math.max(0, (ms - this.lead.offsetMs) / 1000)
    this.follow()
  }

  onTime(listener: (ms: number) => void): void {
    this.lead.el.addEventListener('timeupdate', () => listener(this.ms))
  }

  private follow(): void {
    const playing = !this.lead.el.paused
    for (const lane of this.rest) {
      const at = (this.ms - lane.offsetMs) / 1000
      if (at < 0 || (Number.isFinite(lane.el.duration) && at > lane.el.duration)) {
        lane.el.pause()
        continue
      }
      if (Math.abs(lane.el.currentTime - at) > DRIFT_S) lane.el.currentTime = at
      if (playing && lane.el.paused) void startPlay(lane.el)
    }
  }
}

/** Browser-recorded WebM may have no duration index: scan once so seeking works. */
export function scanDuration(el: HTMLMediaElement): void {
  el.addEventListener('loadedmetadata', () => {
    if (Number.isFinite(el.duration)) return
    const back = (): void => {
      el.removeEventListener('durationchange', back)
      el.currentTime = 0
    }
    el.addEventListener('durationchange', back)
    el.currentTime = 1e9
  }, { once: true })
}
