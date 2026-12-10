/**
 * The live workspace switch (R4-22) at the host: `formrec serve`'s host (src/serve.ts) runs in this process with two
 * real profiles in real temp folders. A switch through the real route closes the running app completely (a guest
 * listener, a share listener, the tunnel's origin and its child process, every interval a feature made) and opens the
 * other profile on the same port with its own token; the old token is refused; the server file moves; switching back
 * works; switching to the profile already open changes nothing; a take in progress blocks the switch.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { rm, stat, writeFile } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { addProfile, readProfiles } from '../src/features/workspace/profiles.js'
import { runtimeFor } from '../src/features/share/runtime.js'
import { tunnelFor } from '../src/features/tunnel/runtime.js'
import { readState } from '../src/features/tunnel/store.js'
import { Library } from '../src/store/library.js'
import { startServe, type Serving } from '../src/serve.js'
import { alive, writeFakeCloudflared } from './tunnel-fake.js'
import { tempDir } from './helpers.js'

function rec(id: string) {
  return { formrec: 1 as const, id, title: `Title of ${id}`, summary: '', source: 'person' as const, createdAt: '2026-01-01T00:00:00.000Z', durationMs: 60_000, chapters: [] }
}

const up = (port: number): Promise<boolean> => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1')
  s.once('connect', () => { s.destroy(); resolve(true) })
  s.once('error', () => resolve(false))
})

let serving: Serving
let dirA: string
let dirB: string
const created = new Set<unknown>()
const cleared = new Set<unknown>()
const realSet = globalThis.setInterval
const realClear = globalThis.clearInterval

const get = (token: string, p: string) => fetch(`http://127.0.0.1:${serving.port}${p}`, { headers: { Authorization: `Bearer ${token}` } })
const titles = async (token: string): Promise<string[]> => ((await (await get(token, '/api/recordings')).json()) as { id: string }[]).map((r) => r.id).sort()
const post = (token: string, p: string) => fetch(`http://127.0.0.1:${serving.port}${p}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })
async function settled(dir: string): Promise<void> {
  for (let n = 0; n < 400 && path.resolve(serving.dataDir) !== path.resolve(dir); n++) await new Promise((r) => setTimeout(r, 25))
  await serving.idle()
  expect(path.resolve(serving.dataDir)).toBe(path.resolve(dir))
}

beforeAll(async () => {
  delete process.env.FORMREC_TOKEN
  dirA = await tempDir('formrec-live-a-')
  dirB = await tempDir('formrec-live-b-')
  await writeFakeCloudflared(path.join(dirA, 'bin'))
  process.env.FAKE_CF_DIR = await tempDir('formrec-live-fake-')
  await new Library(dirA).save(rec('rec-a'))
  await new Library(dirB).save(rec('rec-b'))
  await addProfile(dirA, { name: 'Second', dir: dirB })
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((...args: Parameters<typeof setInterval>) => {
    const t = realSet(...args)
    created.add(t)
    return t
  }) as typeof setInterval)
  vi.spyOn(globalThis, 'clearInterval').mockImplementation(((t?: Parameters<typeof clearInterval>[0]) => {
    cleared.add(t)
    return realClear(t)
  }) as typeof clearInterval)
  serving = await startServe({ dataDir: dirA, host: '127.0.0.1', port: 0, app: { guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] } })
})
afterAll(async () => {
  vi.restoreAllMocks()
  await serving?.close()
})
afterEach(() => undefined)

describe('serve host: the live workspace switch', () => {
  let port: number
  let tokenA: string
  let tokenB: string
  const first = (): string => `${path.resolve(dirA)}`

  it('serves the first profile with its server file', async () => {
    port = serving.port
    tokenA = serving.app.features.token
    expect(await titles(tokenA)).toEqual(['rec-a'])
    expect(JSON.parse(await (await import('node:fs/promises')).readFile(path.join(dirA, 'servers', `${process.pid}.json`), 'utf8')).port).toBe(port)
    expect(first()).toBe(path.resolve(serving.dataDir))
  })

  it('switches through the route: same port, the second library, its own token, nothing of the first left running', async () => {
    const appA = serving.app
    const guest = await appA.guests.start()
    const share = await runtimeFor(appA.features).listener.start(0)
    await tunnelFor(appA.features).start()
    await tunnelFor(appA.features).wait((s) => s.url !== undefined, 10_000)
    const child = (await readState(dirA))!.pid
    expect(alive(child)).toBe(true)
    const tunnelPort = (await tunnelFor(appA.features).status()).port!
    for (const p of [guest.port!, share.port!, tunnelPort]) expect(await up(p)).toBe(true)
    const running = [...created].filter((t) => !cleared.has(t))
    expect(running.length).toBeGreaterThan(5)

    const res = await post(tokenA, '/api/workspace/profiles/second/switch')
    const answer = (await res.json()) as { profile: { id: string }; restart: boolean; live: boolean; url: string }
    expect(res.status).toBe(200)
    expect(answer).toMatchObject({ restart: false, live: true, profile: { id: 'second' } })
    await settled(dirB)

    tokenB = serving.app.features.token
    expect(tokenB).not.toBe(tokenA)
    expect(serving.port).toBe(port)
    expect(answer.url).toBe(`http://127.0.0.1:${port}/?token=${tokenB}`)
    // The printed address adds a one-use claim code for the window key (src/serve.ts); the switch answer does not.
    expect(serving.url.startsWith(`${answer.url}#claim=`)).toBe(true)
    expect(serving.app).not.toBe(appA)
    expect(await titles(tokenB)).toEqual(['rec-b'])
    expect((await get(tokenA, '/api/recordings')).status).toBe(401)
    expect(((await (await get(tokenB, '/api/info')).json()) as { dataDir: string }).dataDir).toBe(path.resolve(dirB))

    // The first app is closed completely.
    expect(appA.server.listening).toBe(false)
    expect(appA.guests.status().enabled).toBe(false)
    expect(await up(guest.port!)).toBe(false)
    expect(await up(share.port!)).toBe(false)
    expect(await up(tunnelPort)).toBe(false)
    expect(alive(child)).toBe(false)
    expect(runtimeFor(appA.features).listener.status().enabled).toBe(false)
    expect(running.filter((t) => !cleared.has(t))).toEqual([])

    // The server file moved to the new folder.
    await expect(stat(path.join(dirA, 'servers', `${process.pid}.json`))).rejects.toThrow()
    expect(JSON.parse(await (await import('node:fs/promises')).readFile(path.join(dirB, 'servers', `${process.pid}.json`), 'utf8')).port).toBe(port)
  }, 60_000)

  it('switching to the profile already open is a no-op', async () => {
    const before = serving.app
    const res = await post(tokenB, '/api/workspace/profiles/second/switch')
    expect(await res.json()).toMatchObject({ restart: false, live: false })
    await new Promise((r) => setTimeout(r, 100))
    await serving.idle()
    expect(serving.app).toBe(before)
    expect(await serving.switchTo(dirB)).toEqual({ url: serving.url.split('#')[0] })
    expect(serving.app).toBe(before)
    expect(await titles(tokenB)).toEqual(['rec-b'])
  })

  it('refuses a switch while a take is recording, and the app stays', async () => {
    const before = serving.app
    const take = await before.sessions.create('live take', 'screen')
    await before.sessions.control(take.id, 'start')
    const res = await post(tokenB, '/api/workspace/profiles/personal/switch')
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toMatch(/recording is in progress/)
    await new Promise((r) => setTimeout(r, 100))
    expect(serving.app).toBe(before)
    await before.sessions.control(take.id, 'stop')
    await before.sessions.markSaved(take.id)
  })

  it('switches back, with the first profile open again under a fresh token', async () => {
    const mid = serving.app
    const intervals = [...created].filter((t) => !cleared.has(t))
    const res = await post(tokenB, '/api/workspace/profiles/personal/switch')
    expect(((await res.json()) as { live: boolean }).live).toBe(true)
    await settled(dirA)
    expect(serving.port).toBe(port)
    expect(mid.server.listening).toBe(false)
    const back = serving.app.features.token
    expect(await titles(back)).toEqual(['rec-a'])
    expect((await get(tokenB, '/api/recordings')).status).toBe(401)
    expect(intervals.filter((t) => !cleared.has(t)).length).toBeLessThan(intervals.length)
    await expect(stat(path.join(dirB, 'servers', `${process.pid}.json`))).rejects.toThrow()
    await stat(path.join(dirA, 'servers', `${process.pid}.json`))
  }, 30_000)

  it('refuses a profile whose folder cannot be read before remembering it, and the open one stays', async () => {
    const token = serving.app.features.token
    const broken = path.join(await tempDir('formrec-live-broken-'), 'gone')
    const added = await addProfile(dirA, { name: 'Broken', dir: broken })
    // After it was added, something else replaced the folder with a file.
    await rm(broken, { recursive: true, force: true })
    await writeFile(broken, 'a file where the profile folder should be')
    const before = (await readProfiles(dirA)).list.active
    const res = await post(token, `/api/workspace/profiles/${added.id}/switch`)
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect((await readProfiles(dirA)).list.active).toBe(before)
    expect(path.resolve(serving.dataDir)).toBe(path.resolve(dirA))
    expect(await titles(token)).toEqual(['rec-a'])
  }, 30_000)
})
