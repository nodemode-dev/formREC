/**
 * The edges of the live workspace switch (R4-22): two workspaces that share a token (FORMREC_TOKEN, or a folder copied
 * with its token file) must not make the page move to the app that is still closing; requests made all through a switch
 * are answered from one workspace or refused, never from the wrong one; and a second switch asked at once is queued
 * behind the first, ending on the last one asked with nothing left running from the ones in between.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { loadToken } from '../src/server/token.js'
import { addProfile } from '../src/features/workspace/profiles.js'
import { Library } from '../src/store/library.js'
import { startServe, type Serving } from '../src/serve.js'
import { answers } from '../web/src/workspace-live.js'
import { tempDir } from './helpers.js'

const rec = (id: string) => ({ formrec: 1 as const, id, title: `Title of ${id}`, summary: '', source: 'person' as const, createdAt: '2026-01-01T00:00:00.000Z', durationMs: 60_000, chapters: [] })
const SHARED = 'shared-token-for-two-workspaces-0123456789'

let serving: Serving
let dirA = ''
let dirB = ''
let dirC = ''

const call = (token: string, p: string, method = 'GET'): Promise<Response> => fetch(`http://127.0.0.1:${serving.port}${p}`, { method, headers: { Authorization: `Bearer ${token}` } })
const ids = async (token: string): Promise<string[] | number> => {
  const res = await call(token, '/api/recordings')
  return res.ok ? ((await res.json()) as { id: string }[]).map((r) => r.id).sort() : res.status
}

beforeAll(async () => {
  delete process.env.FORMREC_TOKEN
  dirA = await tempDir('formrec-edge-a-')
  dirB = await tempDir('formrec-edge-b-')
  dirC = await tempDir('formrec-edge-c-')
  for (const [dir, id] of [[dirA, 'rec-a'], [dirB, 'rec-b'], [dirC, 'rec-c']] as const) await new Library(dir).save(rec(id))
  // A and B were made from one folder: they carry the same token. C has its own.
  await writeFile(path.join(dirA, 'token'), `${SHARED}\n`, { mode: 0o600 })
  await writeFile(path.join(dirB, 'token'), `${SHARED}\n`, { mode: 0o600 })
  await addProfile(dirA, { name: 'Second', dir: dirB })
  await addProfile(dirA, { name: 'Third', dir: dirC })
  vi.stubGlobal('location', { href: 'http://127.0.0.1/' })
  serving = await startServe({ dataDir: dirA, host: '127.0.0.1', port: 0, app: { guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] } })
  const real = globalThis.fetch
  vi.stubGlobal('fetch', ((input: RequestInfo | URL, init?: RequestInit) => real(typeof input === 'string' && input.startsWith('/') ? `http://127.0.0.1:${serving.port}${input}` : input, init)) as typeof fetch)
})
afterAll(async () => {
  vi.unstubAllGlobals()
  await serving?.close()
})

describe('the page waits for the right app', () => {
  it('does not take the app being closed for the one that is opening, when both carry one token', async () => {
    const url = `http://127.0.0.1:${serving.port}/?token=${SHARED}`
    // the token alone cannot tell the two apart: the running app of folder A answers it
    expect(await answers(url)).toBe(true)
    expect(await answers(url, dirB)).toBe(false)
    expect(await answers(url, dirA)).toBe(true)

    const switched = await call(SHARED, '/api/workspace/profiles/second/switch', 'POST')
    expect(((await switched.json()) as { profile: { dir: string } }).profile.dir).toBe(path.resolve(dirB))
    for (let n = 0; n < 400 && path.resolve(serving.dataDir) !== path.resolve(dirB); n += 1) await new Promise((r) => setTimeout(r, 25))
    await serving.idle()
    expect(await answers(url, dirB)).toBe(true)
    expect(await answers(url, dirA)).toBe(false)
  }, 60_000)
})

describe('requests made all through a switch', () => {
  it('are answered from one workspace or refused, and two switches asked at once end on the last', async () => {
    const tokenB = serving.app.features.token
    // A now has a token of its own (read when it is opened again); C has one from the start
    const tokenA = 'token-of-workspace-a-after-the-switch-0123456789'
    await writeFile(path.join(dirA, 'token'), `${tokenA}\n`, { mode: 0o600 })
    const tokenC = await loadToken(dirC)
    const seen: string[] = []
    let running = true
    const hammer = (async () => {
      while (running) {
        for (const [name, token] of [['A', tokenA], ['B', tokenB], ['C', tokenC]] as const) {
          const got = await ids(token).catch(() => 'down')
          if (Array.isArray(got)) seen.push(`${name}:${got.join(',')}`)
        }
        await new Promise((r) => setTimeout(r, 5))
      }
    })()
    // the first asks for A, the second for C, at once: both pass the route's checks on the app of B
    const asked = await Promise.allSettled([call(tokenB, '/api/workspace/profiles/personal/switch', 'POST'), call(tokenB, '/api/workspace/profiles/third/switch', 'POST')])
    expect(asked.some((r) => r.status === 'fulfilled' && r.value.status === 200)).toBe(true)
    // both answers are out; wait until the queue of switches is empty and stays empty
    for (let n = 0; n < 3; n += 1) {
      await new Promise((r) => setTimeout(r, 300))
      await serving.idle()
    }
    running = false
    await hammer
    // everything a token was ever answered with came from its own workspace
    expect([...new Set(seen)].filter((s) => !['A:rec-a', 'B:rec-b', 'C:rec-c'].includes(s))).toEqual([])
    expect(seen).toContain('B:rec-b')
    // one app is left, on the same port, and it serves exactly the folder it says it does
    const open = path.resolve(serving.dataDir)
    expect([path.resolve(dirA), path.resolve(dirC)]).toContain(open)
    expect(await ids(serving.app.features.token)).toEqual(open === path.resolve(dirC) ? ['rec-c'] : ['rec-a'])
    const info = (await (await call(serving.app.features.token, '/api/info')).json()) as { dataDir: string }
    expect(path.resolve(info.dataDir)).toBe(open)
  }, 60_000)
})
