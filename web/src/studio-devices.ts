/**
 * The studio's microphone and camera lists, kept true to the hardware. Before the person grants permission, WebKit
 * and Chromium list devices with empty labels (or only a default entry), and nothing tells the page when a device
 * is plugged in while it is open. DeviceWatcher refills both lists on `devicechange` (debounced), when the window is
 * shown or focused again, and when a permission changes; refresh() rebuilds them on demand and, when the names are
 * hidden, briefly asks for permission, stops those tracks at once and lists again so the real names appear.
 *
 * No DOM here: the studio applies the lists (studio-devices-ui.ts), so this module runs in tests without a browser.
 */

export interface DeviceEntry { deviceId: string; kind: string; label: string }
export interface DeviceLists { mics: DeviceEntry[]; cameras: DeviceEntry[] }
export interface ListPlan { options: { value: string; label: string }[]; value: string }
export type Permission = 'granted' | 'needed' | 'refused' | 'unavailable'
export interface RefreshResult { lists: DeviceLists; permission: Permission; asked: boolean; text: string }

export const DEBOUNCE_MS = 400
/** The id Chromium gives the system default device in each list. */
const SYSTEM_DEFAULT = 'default'

export function splitDevices(all: readonly DeviceEntry[]): DeviceLists {
  return { mics: all.filter((d) => d.kind === 'audioinput'), cameras: all.filter((d) => d.kind === 'videoinput') }
}

/** Which device a refilled list selects: the current choice while it is there, else the saved one, else the system default, else the first. */
export function pickDevice(list: readonly DeviceEntry[], current: string, saved: string): string {
  const has = (id: string): boolean => id !== '' && list.some((d) => d.deviceId === id)
  if (has(current)) return current
  if (has(saved)) return saved
  if (has(SYSTEM_DEFAULT)) return SYSTEM_DEFAULT
  return list[0]?.deviceId ?? ''
}

/** A list's options and its selected value; a device with no name yet is shown by its place in the list. */
export function planList(list: readonly DeviceEntry[], noun: 'Microphone' | 'Camera', current: string, saved: string): ListPlan {
  return { options: list.map((d, i) => ({ value: d.deviceId, label: d.label || `${noun} ${i + 1}` })), value: pickDevice(list, current, saved) }
}

/** True when the browser is hiding names (or every device) until the person grants permission. */
export function needsPermission(lists: DeviceLists, cameraInUse: boolean): boolean {
  const hidden = (list: DeviceEntry[]): boolean => list.length === 0 || list.some((d) => d.label === '')
  return hidden(lists.mics) || (cameraInUse && hidden(lists.cameras))
}

const count = (n: number, one: string, many: string): string => (n === 0 ? `no ${many}` : `${n} ${n === 1 ? one : many}`)

/** The status line after a refresh: "Found 3 microphones and 1 camera", or a plain sentence about permission. */
export function resultText(lists: DeviceLists, permission: Permission, cameraInUse: boolean): string {
  if (permission === 'refused') return 'Permission was refused, so device names stay hidden. Allow the microphone and camera in the browser or system settings, then refresh.'
  if (permission === 'unavailable') return 'This browser cannot list devices here.'
  const found = `Found ${count(lists.mics.length, 'microphone', 'microphones')}${cameraInUse ? ` and ${count(lists.cameras.length, 'camera', 'cameras')}` : ''}`
  return permission === 'needed' ? `${found}. Names appear once you allow access.` : `${found}.`
}

export interface Timers { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void }
const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (t) => clearTimeout(t as ReturnType<typeof setTimeout>) }

/** One call after the calls stop for `ms`; cancel() drops a waiting one. */
export function debounce(fn: () => void, ms: number, timers: Timers = realTimers): { (): void; cancel(): void } {
  let handle: unknown
  const run = (): void => {
    if (handle !== undefined) timers.clear(handle)
    handle = timers.set(() => { handle = undefined; fn() }, ms)
  }
  run.cancel = (): void => { if (handle !== undefined) timers.clear(handle); handle = undefined }
  return run
}

export interface WatchDeps {
  /** navigator.mediaDevices, or undefined where the page has none (an insecure origin). */
  media?: Pick<MediaDevices, 'enumerateDevices' | 'getUserMedia'> & EventTarget
  apply(lists: DeviceLists): void
  cameraInUse(): boolean
  signal: AbortSignal
  /** Fires `visibilitychange` (with visibilityState) and `focus`: the document and the window. */
  page?: { doc: EventTarget & { visibilityState: string }; win: EventTarget }
  permissions?: { query(d: { name: string }): Promise<EventTarget & { state: string }> }
  timers?: Timers
  debounceMs?: number
}

const isError = (e: unknown, ...names: string[]): boolean => names.includes((e as { name?: string })?.name ?? '')

export class DeviceWatcher {
  private running: Promise<DeviceLists> | undefined
  private again = false
  readonly schedule: { (): void; cancel(): void }

  constructor(private readonly deps: WatchDeps) {
    this.schedule = debounce(() => void this.fill().catch(() => undefined), deps.debounceMs ?? DEBOUNCE_MS, deps.timers)
    const { signal } = deps
    signal.addEventListener('abort', () => this.schedule.cancel())
    deps.media?.addEventListener('devicechange', this.schedule, { signal })
    if (deps.page) {
      const { doc, win } = deps.page
      doc.addEventListener('visibilitychange', () => { if (doc.visibilityState === 'visible') this.schedule() }, { signal })
      win.addEventListener('focus', this.schedule, { signal })
    }
    for (const name of ['microphone', 'camera']) {
      // Safari and Firefox refuse some names; a permission that cannot be watched is simply not watched.
      void deps.permissions?.query({ name }).then((status) => {
        if (!signal.aborted) status.addEventListener('change', () => { if (status.state === 'granted') this.schedule() }, { signal })
      }).catch(() => undefined)
    }
  }

  private async list(): Promise<DeviceLists> {
    if (!this.deps.media) return { mics: [], cameras: [] }
    return splitDevices(await this.deps.media.enumerateDevices())
  }

  /** List and apply; calls that arrive during a fill run once more after it, so the last change always lands. */
  fill(): Promise<DeviceLists> {
    if (this.running) { this.again = true; return this.running }
    this.running = (async () => {
      try {
        let lists = await this.list()
        while (this.again && !this.deps.signal.aborted) { this.again = false; lists = await this.list() }
        if (!this.deps.signal.aborted) this.deps.apply(lists)
        return lists
      } finally {
        this.running = undefined
      }
    })()
    return this.running
  }

  /** The permission prompt: audio, and video only when the camera picker is in use; the tracks stop at once. */
  private async ask(video: boolean): Promise<void> {
    const media = this.deps.media!
    let stream: MediaStream
    try {
      stream = await media.getUserMedia({ audio: true, video })
    } catch (error) {
      // No camera plugged in: the microphone alone still gives the microphone names.
      if (!video || !isError(error, 'NotFoundError', 'OverconstrainedError', 'NotReadableError')) throw error
      stream = await media.getUserMedia({ audio: true, video: false })
    }
    for (const t of stream.getTracks()) t.stop()
  }

  /** Rebuild both lists now; with `ask`, a list whose names are hidden asks for permission first. */
  async refresh(opts: { ask: boolean }): Promise<RefreshResult> {
    const cameraInUse = this.deps.cameraInUse()
    if (!this.deps.media) {
      const lists = { mics: [], cameras: [] }
      return { lists, permission: 'unavailable', asked: false, text: resultText(lists, 'unavailable', cameraInUse) }
    }
    this.schedule.cancel()
    let lists = await this.fill()
    let permission: Permission = needsPermission(lists, cameraInUse) ? 'needed' : 'granted'
    let asked = false
    if (permission === 'needed' && opts.ask) {
      asked = true
      try {
        await this.ask(cameraInUse)
        lists = await this.fill()
        permission = needsPermission(lists, cameraInUse) ? 'needed' : 'granted'
      } catch (error) {
        permission = isError(error, 'NotAllowedError', 'SecurityError') ? 'refused' : 'needed'
      }
    }
    return { lists, permission, asked, text: resultText(lists, permission, cameraInUse) }
  }
}
