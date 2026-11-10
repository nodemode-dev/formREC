/**
 * Auto-import: only recordings made after the switch came on are imported, each once, on the timer's schedule; a check
 * that fails says why in Settings and is tried again, and a recording Zoom was still processing comes in later.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Library } from '../src/store/library.js'
import { checkNow, tick } from '../src/features/zoom/auto.js'
import { connectS2S, makeMedia, startFakeZoom, startTestApp, stopTestApp, type FakeMeeting, type FakeZoom, type TestApp } from './zoom-kit.js'

const min = 60_000
const at = (msAgo: number): string => new Date(Date.now() - msAgo).toISOString()

let z: FakeZoom
let t: TestApp
const old: FakeMeeting = { uuid: 'old-1', id: 1, topic: 'Last week', start: at(3 * 86_400_000), minutes: 30, withVtt: true }

beforeAll(async () => {
  z = await startFakeZoom(await makeMedia(), [old])
  t = await startTestApp()
  expect((await connectS2S(t, z)).status).toBe(200)
}, 60_000)

afterAll(async () => {
  await stopTestApp(t)
  await z.close()
})

const titles = async (): Promise<string[]> => (await new Library(t.dataDir).list()).map((r) => r.title).sort()

describe('auto-import', () => {
  it('imports nothing while it is off, and sets the last check when it is turned on', async () => {
    const off = await t.owner('/api/zoom')
    expect(off.body.autoImport).toBe(false)
    expect(await tick(t.app.features)).toBeUndefined()
    const on = await t.owner('/api/zoom/settings', 'PUT', { autoImport: true, pollMinutes: 15 })
    expect(on.body.autoImport).toBe(true)
    expect(Date.parse(on.body.lastCheck)).toBeGreaterThan(Date.now() - 5000)
    expect(await titles()).toEqual([])
  })

  it('imports a new recording and leaves the old one alone', async () => {
    z.meetings.push({ uuid: 'earlier-today', id: 9, topic: 'Before the switch', start: at(4 * 3_600_000), minutes: 20 })
    z.meetings.push({ uuid: 'new-1', id: 2, topic: 'Standup', start: at(12 * min), minutes: 10, withVtt: true })
    const r = await checkNow(t.app.features)
    expect(r.errors).toEqual([])
    expect(r.found).toBeGreaterThanOrEqual(1)
    expect(r.imported.map((o) => o.status)).toEqual(['imported'])
    expect(await titles()).toEqual(['Standup'])
    const tr = (await t.owner(`/api/transcripts/${(r.imported[0] as { recordingId: string }).recordingId}`)).body.transcript
    expect(tr.engine).toBe('imported VTT')
  })

  it('imports it only once: the next check finds nothing new', async () => {
    const r = await checkNow(t.app.features)
    expect(r.imported).toEqual([])
    expect(await titles()).toEqual(['Standup'])
    const state = (await t.owner('/api/zoom')).body
    expect(Date.parse(state.lastCheck)).toBeGreaterThan(Date.now() - 5000)
    expect(state.lastError).toBeUndefined()
  })

  it('the timer waits for the poll interval, then checks', async () => {
    z.meetings.push({ uuid: 'new-2', id: 3, topic: 'Retro', start: at(5 * min), minutes: 3 })
    const last = Date.parse((await t.owner('/api/zoom')).body.lastCheck)
    expect(await tick(t.app.features, new Date(last + 5 * min))).toBeUndefined()
    expect(await titles()).toEqual(['Standup'])
    const ran = await tick(t.app.features, new Date(last + 16 * min))
    expect(ran?.imported).toHaveLength(1)
    expect(await titles()).toEqual(['Retro', 'Standup'])
  })

  it('a failed check says why and keeps the last check, then recovers', async () => {
    const before = (await t.owner('/api/zoom')).body.lastCheck
    await t.owner('/api/zoom/settings', 'PUT', { clientSecret: 'wrong' })
    z.valid.clear()
    const r = await checkNow(t.app.features)
    expect(r.errors[0]).toMatch(/Zoom refused the sign-in/)
    const failed = (await t.owner('/api/zoom')).body
    expect(failed.lastError.message).toMatch(/Zoom refused the sign-in/)
    expect(failed.lastCheck).toBe(before)
    await connectS2S(t, z)
    await t.owner('/api/zoom/settings', 'PUT', { autoImport: true })
    const ok = await checkNow(t.app.features)
    expect(ok.errors).toEqual([])
    expect((await t.owner('/api/zoom')).body.lastError).toBeUndefined()
  })

  it('a recording Zoom is still processing is tried again and comes in once it has its video', async () => {
    const pending: FakeMeeting = { uuid: 'late-1', id: 4, topic: 'Late one', start: at(8 * min), minutes: 5, noVideo: true }
    z.meetings.push(pending)
    const first = await checkNow(t.app.features)
    expect(first.errors[0]).toMatch(/no finished MP4/)
    expect(await titles()).not.toContain('Late one')
    pending.noVideo = false
    const second = await checkNow(t.app.features)
    expect(second.errors).toEqual([])
    expect(second.imported).toHaveLength(1)
    expect((await titles()).filter((x) => x === 'Late one')).toHaveLength(1)
    expect((await checkNow(t.app.features)).imported).toEqual([])
  })

  it('the Check now route does what the timer does', async () => {
    z.meetings.push({ uuid: 'new-3', id: 5, topic: 'Demo prep', start: at(2 * min), minutes: 1 })
    const r = await t.owner('/api/zoom/check', 'POST')
    expect(r.status).toBe(200)
    expect(r.body.imported).toHaveLength(1)
    expect(await titles()).toContain('Demo prep')
  })
})
