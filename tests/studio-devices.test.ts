/** The studio's device lists without a browser: the choice kept, the fallback order, the permission path, the debounce, the agent request. */
import { describe, expect, it } from 'vitest'
import {
  debounce, DeviceWatcher, needsPermission, pickDevice, planList, resultText, splitDevices,
  type DeviceEntry, type DeviceLists, type Timers, type WatchDeps,
} from '../web/src/studio-devices.js'
import { pendingRequest, readReport, requestRefresh, writeReport, REQUEST_TTL_MS } from '../src/studio/devices.js'
import { tempDir } from './helpers.js'

const mic = (deviceId: string, label = `Mic ${deviceId}`): DeviceEntry => ({ deviceId, kind: 'audioinput', label })
const cam = (deviceId: string, label = `Cam ${deviceId}`): DeviceEntry => ({ deviceId, kind: 'videoinput', label })

/** Timers run by hand. */
function manualTimers(): Timers & { pending: () => number; flush: () => void } {
  let next = 1
  const waiting = new Map<number, () => void>()
  return {
    set: (fn) => { const id = next++; waiting.set(id, fn); return id },
    clear: (id) => { waiting.delete(id as number) },
    pending: () => waiting.size,
    flush: () => { const fns = [...waiting.values()]; waiting.clear(); fns.forEach((f) => f()) },
  }
}

/** A fake mediaDevices: a device list that can change, a permission that gives names, a count of prompts. */
function fakeMedia(start: DeviceEntry[], opts: { refuse?: boolean; noCamera?: boolean; hideUntilAsked?: boolean } = {}) {
  let devices = start
  let granted = !opts.hideUntilAsked
  const asked: MediaStreamConstraints[] = []
  const stopped: string[] = []
  const target = new EventTarget()
  const media = Object.assign(target, {
    enumerateDevices: async () => devices.map((d) => ({ ...d, label: granted ? d.label : '', toJSON: () => d })) as unknown as MediaDeviceInfo[],
    getUserMedia: async (c?: MediaStreamConstraints) => {
      asked.push(c ?? {})
      if (opts.refuse) throw Object.assign(new Error('denied'), { name: 'NotAllowedError' })
      if (c?.video && opts.noCamera) throw Object.assign(new Error('none'), { name: 'NotFoundError' })
      granted = true
      const tracks = [c?.audio ? 'audio' : '', c?.video ? 'video' : ''].filter(Boolean).map((k) => ({ stop: () => stopped.push(k) }))
      return { getTracks: () => tracks } as unknown as MediaStream
    },
  })
  return { media, asked, stopped, set: (d: DeviceEntry[]) => { devices = d }, change: () => target.dispatchEvent(new Event('devicechange')) }
}

function watcher(media: WatchDeps['media'], extra: Partial<WatchDeps> = {}) {
  const applied: DeviceLists[] = []
  const life = new AbortController()
  const timers = manualTimers()
  const w = new DeviceWatcher({ media, apply: (l) => applied.push(l), cameraInUse: () => true, signal: life.signal, timers, ...extra })
  return { w, applied, life, timers }
}

const tick = () => new Promise((r) => setTimeout(r, 0))

describe('picking a device', () => {
  const list = [mic('default', 'Default'), mic('a'), mic('b')]
  it('keeps the current choice while it is connected', () => {
    expect(pickDevice(list, 'b', 'a')).toBe('b')
  })
  it('falls back to the saved device, then the system default, then the first', () => {
    expect(pickDevice(list, 'gone', 'a')).toBe('a')
    expect(pickDevice(list, 'gone', 'also-gone')).toBe('default')
    expect(pickDevice([mic('x'), mic('y')], '', '')).toBe('x')
    expect(pickDevice([], 'a', 'b')).toBe('')
  })
  it('never treats an empty id (WebKit before permission) as a choice', () => {
    expect(pickDevice([mic(''), mic('z')], '', '')).toBe('')
    expect(pickDevice([mic('z')], '', '')).toBe('z')
  })
  it('names unnamed devices by their place in the list', () => {
    expect(planList([mic('a', ''), mic('b', 'Desk mic')], 'Microphone', '', 'b')).toEqual({
      options: [{ value: 'a', label: 'Microphone 1' }, { value: 'b', label: 'Desk mic' }], value: 'b',
    })
  })
})

describe('permission and the status line', () => {
  it('needs permission when names are hidden or nothing is listed', () => {
    expect(needsPermission({ mics: [mic('a', '')], cameras: [cam('c')] }, true)).toBe(true)
    expect(needsPermission({ mics: [], cameras: [] }, false)).toBe(true)
    expect(needsPermission({ mics: [mic('a')], cameras: [cam('c', '')] }, false)).toBe(false)
    expect(needsPermission({ mics: [mic('a')], cameras: [cam('c', '')] }, true)).toBe(true)
    expect(needsPermission({ mics: [mic('a')], cameras: [cam('c')] }, true)).toBe(false)
  })
  it('counts in plain words', () => {
    const lists = splitDevices([mic('a'), mic('b'), mic('c'), cam('d')])
    expect(resultText(lists, 'granted', true)).toBe('Found 3 microphones and 1 camera.')
    expect(resultText(lists, 'granted', false)).toBe('Found 3 microphones.')
    expect(resultText({ mics: [mic('a')], cameras: [] }, 'granted', true)).toBe('Found 1 microphone and no cameras.')
    expect(resultText(lists, 'needed', true)).toMatch(/Names appear once you allow access/)
    expect(resultText(lists, 'refused', true)).toMatch(/^Permission was refused/)
  })
})

describe('debounce', () => {
  it('runs once after the calls stop, and cancel drops it', () => {
    const timers = manualTimers()
    let runs = 0
    const d = debounce(() => { runs++ }, 100, timers)
    d(); d(); d()
    expect(timers.pending()).toBe(1)
    timers.flush()
    expect(runs).toBe(1)
    d()
    d.cancel()
    timers.flush()
    expect(runs).toBe(1)
  })
})

describe('DeviceWatcher', () => {
  it('refills on devicechange, debounced, and stops listening when the studio closes', async () => {
    const fake = fakeMedia([mic('a')])
    const { applied, life, timers } = watcher(fake.media)
    fake.set([mic('a'), mic('usb', 'USB mic')])
    fake.change(); fake.change(); fake.change()
    expect(timers.pending()).toBe(1)
    timers.flush()
    await tick(); await tick()
    expect(applied).toHaveLength(1)
    expect(applied[0]!.mics.map((d) => d.deviceId)).toEqual(['a', 'usb'])
    life.abort()
    fake.change()
    expect(timers.pending()).toBe(0)
  })

  it('refills when the window is shown or focused again', async () => {
    const fake = fakeMedia([mic('a')])
    const doc = Object.assign(new EventTarget(), { visibilityState: 'hidden' })
    const win = new EventTarget()
    const { applied, timers } = watcher(fake.media, { page: { doc, win } })
    doc.dispatchEvent(new Event('visibilitychange'))
    expect(timers.pending()).toBe(0)
    doc.visibilityState = 'visible'
    doc.dispatchEvent(new Event('visibilitychange'))
    win.dispatchEvent(new Event('focus'))
    timers.flush()
    await tick(); await tick()
    expect(applied).toHaveLength(1)
  })

  it('refills when a permission becomes granted', async () => {
    const fake = fakeMedia([mic('a')])
    const status = Object.assign(new EventTarget(), { state: 'prompt' })
    const { timers } = watcher(fake.media, { permissions: { query: async () => status } })
    await tick()
    status.state = 'granted'
    status.dispatchEvent(new Event('change'))
    expect(timers.pending()).toBe(1)
  })

  it('asks for permission when names are hidden, stops the tracks at once and lists the real names', async () => {
    const fake = fakeMedia([mic('a', 'Desk mic'), cam('c', 'FaceTime camera')], { hideUntilAsked: true })
    const { w, applied } = watcher(fake.media)
    const result = await w.refresh({ ask: true })
    expect(fake.asked).toEqual([{ audio: true, video: true }])
    expect(fake.stopped.sort()).toEqual(['audio', 'video'])
    expect(result).toMatchObject({ permission: 'granted', asked: true, text: 'Found 1 microphone and 1 camera.' })
    expect(applied.at(-1)!.mics[0]!.label).toBe('Desk mic')
  })

  it('asks for audio only when the camera picker is not in use, and falls back to audio when no camera is plugged in', async () => {
    const noCam = fakeMedia([mic('a')], { hideUntilAsked: true })
    await watcher(noCam.media, { cameraInUse: () => false }).w.refresh({ ask: true })
    expect(noCam.asked).toEqual([{ audio: true, video: false }])
    const missing = fakeMedia([mic('a')], { hideUntilAsked: true, noCamera: true })
    const r = await watcher(missing.media).w.refresh({ ask: true })
    expect(missing.asked).toEqual([{ audio: true, video: true }, { audio: true, video: false }])
    expect(r.lists.mics[0]!.label).toBe('Mic a')
  })

  it('does not prompt when names already show, or when not asked to', async () => {
    const shown = fakeMedia([mic('a'), cam('c')])
    expect((await watcher(shown.media).w.refresh({ ask: true })).asked).toBe(false)
    expect(shown.asked).toEqual([])
    const hidden = fakeMedia([mic('a')], { hideUntilAsked: true })
    expect((await watcher(hidden.media).w.refresh({ ask: false })).permission).toBe('needed')
    expect(hidden.asked).toEqual([])
  })

  it('reports a refusal in plain words and keeps the generic lists', async () => {
    const fake = fakeMedia([mic('a')], { hideUntilAsked: true, refuse: true })
    const result = await watcher(fake.media).w.refresh({ ask: true })
    expect(result.permission).toBe('refused')
    expect(result.text).toMatch(/^Permission was refused/)
    expect(result.lists.mics).toHaveLength(1)
  })

  it('says so where the page has no device list', async () => {
    const result = await watcher(undefined).w.refresh({ ask: true })
    expect(result.permission).toBe('unavailable')
  })

  it('runs one more fill when a change arrives during one', async () => {
    const fake = fakeMedia([mic('a')])
    const { w, applied } = watcher(fake.media)
    const first = w.fill()
    fake.set([mic('a'), mic('b')])
    void w.fill()
    await first
    expect(applied).toHaveLength(1)
    expect(applied[0]!.mics).toHaveLength(2)
  })
})

describe('the agent request', () => {
  it('waits for the studio to answer the request it wrote', async () => {
    const dir = await tempDir()
    const asking = requestRefresh(dir, { askPermission: true }, { waitMs: 5000, everyMs: 20 })
    let request
    for (let i = 0; i < 50 && !request; i++) { await new Promise((r) => setTimeout(r, 10)); request = await pendingRequest(dir, new Date()) }
    expect(request).toMatchObject({ askPermission: true })
    await writeReport(dir, { requestId: request!.id, mics: [{ label: 'Desk mic', chosen: true }], cameras: [], cameraInUse: false, permission: 'granted', text: 'Found 1 microphone.' }, new Date())
    const outcome = await asking
    expect(outcome.refreshed).toBe(true)
    expect(outcome.devices?.mics).toEqual([{ label: 'Desk mic', chosen: true }])
  })

  it('says the studio did not answer, with the last report, and drops a stale request', async () => {
    const dir = await tempDir()
    await writeReport(dir, { mics: [], cameras: [], cameraInUse: false, permission: 'needed', text: '' }, new Date())
    const outcome = await requestRefresh(dir, {}, { waitMs: 60, everyMs: 20 })
    expect(outcome.refreshed).toBe(false)
    expect(outcome.reason).toMatch(/open the FormREC studio/)
    expect(outcome.devices?.permission).toBe('needed')
    expect(await pendingRequest(dir, new Date(Date.now() + REQUEST_TTL_MS + 1000))).toBeUndefined()
    expect((await readReport(dir))?.reportedAt).toBeTypeOf('string')
  })
})
