/**
 * The native display feed on Linux X11 (R1-10), against a real server, a real X server (Xvfb), real RandR and real
 * FFmpeg x11grab. Two monitors of different sizes and content: the recorded screen track has the second monitor's
 * frame size and its colour; pause leaves no hole and no bytes; the take finishes into a recording that decodes and
 * plays. Also what the panel is told when the feed is not offered (Wayland, no display, no xrandr). Skips with its
 * reason when Xvfb, xrandr, a C compiler, ffprobe or FFmpeg's x11grab is missing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chmod, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { chooseMonitor, parseMonitors, splitDisplay } from '../src/features/desktop/x11.js'
import { tempDir } from './helpers.js'
import { decodeErrors, durationS, expectPixel, longestGapS, paint, pictureSize, startXvfb, x11Missing, type Xvfb } from './x11-helpers.js'

const TOKEN = 'x'.repeat(40)
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const saved = { DISPLAY: process.env['DISPLAY'], WAYLAND_DISPLAY: process.env['WAYLAND_DISPLAY'], FORMREC_XRANDR: process.env['FORMREC_XRANDR'] }

function setEnv(env: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
}
afterAll(() => setEnv(saved))

describe('RandR monitor lists', () => {
  const listing = [
    'Monitors: 3',
    ' 0: +*DP-1 2560/597x1440/336+1920+0  DP-1',
    ' 1: +HDMI-1 1920/527x1080/296+0+360  HDMI-1',
    ' 2: Side 1080/0x1920/0-1080+0  none',
  ].join('\n')

  it('reads names, sizes and signed positions, and the primary one', () => {
    const list = parseMonitors(listing)
    expect(list.map((m) => [m.name, m.x, m.y, m.width, m.height, m.primary])).toEqual([
      ['DP-1', 1920, 0, 2560, 1440, true],
      ['HDMI-1', 0, 360, 1920, 1080, false],
      ['Side', -1080, 0, 1080, 1920, false],
    ])
    expect(list[0]!.id).toBe('1920,0,2560x1440')
    expect(parseMonitors(listing, 1)[0]!.id).toBe('1:1920,0,2560x1440')
  })

  it('chooses the picked monitor, else the primary, else the first', () => {
    const list = parseMonitors(listing)
    expect(chooseMonitor(list, '0,360,1920x1080')?.name).toBe('HDMI-1')
    expect(chooseMonitor(list, 'gone')?.name).toBe('DP-1')
    expect(chooseMonitor(list.map((m) => ({ ...m, primary: false })))?.name).toBe('DP-1')
  })

  it('splits a display from its screen number', () => {
    expect(splitDisplay(':0')).toEqual({ base: ':0', screen: undefined })
    expect(splitDisplay(':12.1')).toEqual({ base: ':12', screen: 1 })
    expect(splitDisplay('localhost:10.0')).toEqual({ base: 'localhost:10', screen: 0 })
  })
})

describe('when the feed is not offered', () => {
  let app: App
  let base: string
  beforeAll(async () => {
    app = createApp({ dataDir: await tempDir('formrec-x11-off-'), token: TOKEN, webDir: path.resolve(import.meta.dirname, '..', 'dist', 'web'), guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  })
  afterAll(async () => {
    await app?.close()
  })
  const call = async (p: string, method = 'GET', body?: unknown): Promise<{ status: number; json: any }> => {
    const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: res.status, json: await res.json() }
  }

  it('needs the token', async () => {
    expect((await fetch(`${base}/api/desktop/native-feed`)).status).toBe(401)
  })

  it('says the system picker applies on Wayland, and refuses to switch on or start', async () => {
    setEnv({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' })
    const { json } = await call('/api/desktop/native-feed')
    expect(json).toMatchObject({ available: false, enabled: false, monitors: [], active: null })
    expect(json.reason).toMatch(/Wayland.*system picker/)
    expect((await call('/api/desktop/native-feed', 'PUT', { enabled: true })).status).toBe(409)
    expect((await call('/api/desktop/native-feed/start', 'POST', { sessionId: 'a-take' })).status).toBe(409)
  })

  it('says so when there is no X display', async () => {
    setEnv({ DISPLAY: undefined, WAYLAND_DISPLAY: undefined })
    const { json } = await call('/api/desktop/native-feed')
    expect(json.available).toBe(false)
    expect(json.reason).toMatch(/X display.*system picker/)
  })
})

const reason = await x11Missing()
if (reason) console.warn(`desktop-x11-feed: the Xvfb parts are skipped, ${reason}`)

interface Rig { app: App; base: string; call(p: string, method?: string, body?: unknown): Promise<any> }

async function rig(): Promise<Rig> {
  const app = createApp({ dataDir: await tempDir('formrec-x11-feed-'), token: TOKEN, webDir: path.resolve(import.meta.dirname, '..', 'dist', 'web'), guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const call = async (p: string, method = 'GET', body?: unknown): Promise<any> => {
    const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const json = await res.json()
    if (!res.ok) throw new Error(`${method} ${p}: ${res.status} ${JSON.stringify(json)}`)
    return json
  }
  return { app, base, call }
}

/** A take through the studio's own routes with the native feed as its screen track: 2.5 s, paused 1.5 s, 2 s. */
async function takeWithFeed(r: Rig, monitor: string): Promise<{ recording: any; folder: string; pausedBytes: [number, number] }> {
  await r.call('/api/desktop/native-feed', 'PUT', { enabled: true, monitor })
  const session = await r.call('/api/sessions', 'POST', { title: 'Native feed', mode: 'screen' })
  const id = session.id as string
  await r.call(`/api/sessions/${id}/control`, 'POST', { action: 'start' })
  const started = await r.call('/api/desktop/native-feed/start', 'POST', { sessionId: id })
  expect(started.monitor.id).toBe(monitor)
  await sleep(2500)
  await r.call(`/api/sessions/${id}/control`, 'POST', { action: 'pause' })
  await r.call('/api/desktop/native-feed/pause', 'POST', { sessionId: id })
  await sleep(1300)
  const before = (await r.call(`/api/sessions/${id}`)).session.tracks[0].bytes as number
  await sleep(1200)
  const after = (await r.call(`/api/sessions/${id}`)).session.tracks[0].bytes as number
  await r.call(`/api/sessions/${id}/control`, 'POST', { action: 'resume' })
  await r.call('/api/desktop/native-feed/resume', 'POST', { sessionId: id })
  await sleep(2000)
  const ended = await r.call('/api/desktop/native-feed/stop', 'POST', { sessionId: id })
  expect(ended.error).toBeUndefined()
  await r.call(`/api/sessions/${id}/control`, 'POST', { action: 'stop' })
  const recording = await r.call(`/api/sessions/${id}/save`, 'POST', { title: 'Native feed', durationMs: 0 })
  return { recording, folder: r.app.features.library.folder(id), pausedBytes: [before, after] }
}

function expectGoodTrack(recording: any, size: { width: number; height: number }): void {
  const screen = recording.tracks.find((t: any) => t.kind === 'screen')
  expect(screen).toMatchObject({ host: true, complete: true, id: 'host-screen' })
  expect(recording.video).toBe(screen.file)
  // 2.5 s + 2 s recorded, 1.5 s paused: the track is the recorded time, the pause is in the take.
  expect(screen.durationMs).toBeGreaterThan(3600)
  expect(screen.durationMs).toBeLessThan(5600)
  expect(screen.offsetMs).toBeLessThan(2500)
  expect(recording.pauses).toHaveLength(1)
  expect(recording.pauses[0].lengthMs).toBeGreaterThan(2000)
  expect(size.width).toBeGreaterThan(0)
}

describe.skipIf(Boolean(reason))('two X screens of different sizes (Xvfb, real RandR)', () => {
  let x: Xvfb
  let stopPaint: () => void
  let r: Rig
  beforeAll(async () => {
    x = await startXvfb(['800x600x24', '1024x768x24'])
    stopPaint = await paint(`${x.display}.0`, [{ x: 0, y: 0, width: 800, height: 600, color: 'ff0000' }])
    const second = await paint(`${x.display}.1`, [{ x: 0, y: 0, width: 1024, height: 768, color: '00c800' }, { x: 0, y: 0, width: 100, height: 100, color: '0000ff' }])
    const first = stopPaint
    stopPaint = () => { first(); second() }
    setEnv({ DISPLAY: x.display, WAYLAND_DISPLAY: undefined, FORMREC_XRANDR: undefined })
    r = await rig()
  }, 60_000)
  afterAll(async () => {
    await r?.app.close()
    stopPaint?.()
    x?.stop()
  })

  it('lists both monitors from RandR and offers the feed', async () => {
    const view = await r.call('/api/desktop/native-feed')
    expect(view.available).toBe(true)
    expect(view.monitors.map((m: any) => [m.id, m.width, m.height])).toEqual([['0,0,800x600', 800, 600], ['1:0,0,1024x768', 1024, 768]])
  })

  it('records the second monitor: its size and its colour, nothing of the first', async () => {
    const { recording, folder, pausedBytes } = await takeWithFeed(r, '1:0,0,1024x768')
    const screen = recording.tracks.find((t: any) => t.kind === 'screen')
    const file = path.join(folder, screen.file)
    expectGoodTrack(recording, await pictureSize(file))
    expect(await pictureSize(file)).toEqual({ width: 1024, height: 768 })
    await expectPixel(file, 1, 700, 500, '00c800')
    await expectPixel(file, 1, 50, 50, '0000ff')
    await expectPixel(file, 1, 1020, 764, '00c800')
    // The seek index was written on finishing: the file has a length. The take ran 7 s, 2.5 s of it paused; the track is
    // recorded time only: not longer than 4.5 s and its frames are never 2.2 s apart (the pause was 2.5 s). How many
    // frames a loaded computer gets in 4.5 s varies, so the lower bound is loose.
    const length = await durationS(file)
    expect(length).toBeGreaterThan(1.5)
    expect(length).toBeLessThan(5.2)
    expect(await longestGapS(file)).toBeLessThan(2.2)
    expect(await decodeErrors(file)).toBe('')
    // Paused, FFmpeg is frozen: nothing more is written.
    expect(pausedBytes[1]).toBe(pausedBytes[0])
  }, 90_000)

  it('records the first monitor when that is picked', async () => {
    const { recording, folder } = await takeWithFeed(r, '0,0,800x600')
    const file = path.join(folder, recording.tracks.find((t: any) => t.kind === 'screen').file)
    expect(await pictureSize(file)).toEqual({ width: 800, height: 600 })
    // (Not the middle: the pointer is drawn there, as it is in a person's recording.)
    await expectPixel(file, 1, 600, 450, 'ff0000')
    await expectPixel(file, 1, 799, 599, 'ff0000')
  }, 90_000)
})

describe.skipIf(Boolean(reason))('two RandR monitors of one X screen (an offset rectangle)', () => {
  let x: Xvfb
  let stopPaint: () => void
  let r: Rig
  beforeAll(async () => {
    x = await startXvfb(['1600x900x24'])
    // This Xvfb ignores `xrandr --setmonitor`, so the monitor list comes from a stand-in xrandr that prints what a real
    // two-monitor screen prints; the grab itself is real and must cut the second monitor's rectangle out of the screen.
    const dir = await tempDir('formrec-x11-xrandr-')
    const fake = path.join(dir, 'xrandr')
    await writeFile(fake, '#!/bin/sh\nfor a in "$@"; do case "$a" in :*.[1-9]*) echo "Can\'t open display $a" >&2; exit 1;; esac; done\nfor a in "$@"; do if [ "$a" = "--listmonitors" ]; then\necho "Monitors: 2"\necho " 0: +*DP-1 800/211x600/158+0+0  DP-1"\necho " 1: +DP-2 640/169x480/127+800+0  DP-2"\nfi; done\nexit 0\n')
    await chmod(fake, 0o755)
    stopPaint = await paint(x.display, [{ x: 0, y: 0, width: 800, height: 600, color: 'ff0000' }, { x: 800, y: 0, width: 640, height: 480, color: '0000ff' }, { x: 1440, y: 0, width: 160, height: 480, color: '00ff00' }])
    setEnv({ DISPLAY: x.display, WAYLAND_DISPLAY: undefined, FORMREC_XRANDR: fake })
    r = await rig()
  }, 60_000)
  afterAll(async () => {
    await r?.app.close()
    stopPaint?.()
    x?.stop()
  })

  it('records exactly the second monitor rectangle', async () => {
    const view = await r.call('/api/desktop/native-feed')
    expect(view.monitors.map((m: any) => m.id)).toEqual(['0,0,800x600', '800,0,640x480'])
    const { recording, folder } = await takeWithFeed(r, '800,0,640x480')
    const file = path.join(folder, recording.tracks.find((t: any) => t.kind === 'screen').file)
    expect(await pictureSize(file)).toEqual({ width: 640, height: 480 })
    for (const [px, py] of [[0, 0], [639, 0], [0, 479], [639, 479], [320, 240]] as const) {
      await expectPixel(file, 1, px, py, '0000ff')
    }
  }, 90_000)
})
