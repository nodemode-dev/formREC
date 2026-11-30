/**
 * The studio's device row: the microphone and camera lists kept filled by DeviceWatcher (studio-devices.ts), the
 * Refresh devices button with its status line, the report agents read (formrec_studio_state's `devices`) and the
 * refresh an agent asks for (formrec_studio_refresh_devices, polled at /api/studio/devices/request while the studio
 * is open and shown). The row exists from the first frame with its status line's height reserved, so nothing moves.
 */
import { h } from './dom.js'
import { icon } from './view-kit.js'
import { studioApi } from './studio-panels.js'
import { DeviceWatcher, needsPermission, planList, type DeviceLists, type Permission, type RefreshResult } from './studio-devices.js'

const AGENT_POLL_MS = 2000

export interface StudioDevices {
  /** The button and status line, for beside the pickers. */
  el: HTMLElement
  /** List again (no permission prompt): at load, and after the studio opens its devices. */
  fill(): Promise<void>
}

export interface StudioDevicesOptions {
  camera: HTMLSelectElement
  mic: HTMLSelectElement
  /** True when the chosen layout records the camera. */
  cameraInUse(): boolean
  saved(): { cameraId: string; micId: string }
  signal: AbortSignal
}

function applyPlan(select: HTMLSelectElement, plan: ReturnType<typeof planList>): void {
  const same = select.options.length === plan.options.length
    && plan.options.every((o, i) => select.options[i]!.value === o.value && select.options[i]!.textContent === o.label)
  if (!same) select.replaceChildren(...plan.options.map((o) => h('option', { value: o.value }, o.label)))
  if (select.value !== plan.value) select.value = plan.value
}

export function studioDevices(o: StudioDevicesOptions): StudioDevices {
  let permission: Permission = 'needed'
  const line = h('p', { class: 'rv-hint studio-devices-line', 'data-studio-devices-status': '', 'aria-live': 'polite' }, '')
  const button = h('button', {
    type: 'button', class: 'rv-btn rv-ghost studio-devices-refresh', 'data-studio-devices-refresh': '',
    title: 'List the microphones and cameras again. When their names are hidden, the browser asks for permission first.',
  }, icon('refresh', 14), h('span', { class: 'rv-label' }, 'Refresh devices')) as HTMLButtonElement
  // Reports go one after another, so the last one written is the last one made (an agent waits for its request id).
  let sent: Promise<unknown> = Promise.resolve()
  // The last agent request answered rides on every later report, so a refill right after it never hides the answer.
  let answered = ''
  const report = (lists: DeviceLists, text: string, answering?: string): void => {
    if (answering) answered = answering
    const requestId = answered
    const named = (list: DeviceLists['mics'], chosen: string) => list.map((d, i) => ({ label: d.label || `Device ${i + 1}`, chosen: d.deviceId === chosen }))
    const body = {
      ...(requestId ? { requestId } : {}), mics: named(lists.mics, o.mic.value), cameras: named(lists.cameras, o.camera.value),
      cameraInUse: o.cameraInUse(), permission, text,
    }
    sent = sent.then(() => studioApi('/api/studio/devices', 'PUT', body)).catch(() => undefined)
  }
  const watcher = new DeviceWatcher({
    media: navigator.mediaDevices,
    cameraInUse: o.cameraInUse,
    signal: o.signal,
    page: { doc: document, win: window },
    permissions: navigator.permissions,
    apply: (lists) => {
      const saved = o.saved()
      applyPlan(o.camera, planList(lists.cameras, 'Camera', o.camera.value, saved.cameraId))
      applyPlan(o.mic, planList(lists.mics, 'Microphone', o.mic.value, saved.micId))
      // Names showing means access was given; hidden names keep a refusal until the person changes it.
      if (!needsPermission(lists, o.cameraInUse())) permission = 'granted'
      else if (permission !== 'refused') permission = 'needed'
      report(lists, line.textContent ?? '')
    },
  })

  const run = async (ask: boolean, requestId?: string): Promise<RefreshResult> => {
    button.disabled = true
    button.setAttribute('aria-busy', 'true')
    line.textContent = ask ? 'Looking for devices...' : line.textContent
    try {
      const result = await watcher.refresh({ ask })
      permission = result.permission
      line.textContent = result.text
      line.dataset['permission'] = result.permission
      report(result.lists, result.text, requestId)
      return result
    } finally {
      button.disabled = false
      button.removeAttribute('aria-busy')
    }
  }
  button.addEventListener('click', () => void run(true).catch((error: Error) => { line.textContent = `The devices could not be listed: ${error.message}` }))

  // An agent's refresh: one at a time, only while the studio is shown, each request once.
  let handled = ''
  let polling = false
  const poll = async (): Promise<void> => {
    if (polling || document.visibilityState !== 'visible' || o.signal.aborted) return
    polling = true
    try {
      const request = await studioApi<{ id?: string; askPermission?: boolean }>('/api/studio/devices/request')
      if (request.id && request.id !== handled) {
        handled = request.id
        await run(request.askPermission === true, request.id)
      }
    } catch { /* the next poll tries again */ } finally {
      polling = false
    }
  }
  const timer = setInterval(() => void poll(), AGENT_POLL_MS)
  o.signal.addEventListener('abort', () => clearInterval(timer))

  return {
    el: h('div', { class: 'studio-devices', 'data-studio-devices': '' }, button, line),
    fill: async () => { await watcher.fill() },
  }
}
