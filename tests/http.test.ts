import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import type http from 'node:http'
import { createServer, hostAllowed } from '../src/server/http.js'
import { parseRange } from '../src/server/files.js'
import { Library } from '../src/store/library.js'
import { fixtureRepo, tempDir, testWindow } from './helpers.js'

const TOKEN = 't'.repeat(40)
let server: http.Server
let base: string
let library: Library
let repo: { root: string; commit: string }

beforeAll(async () => {
  repo = await fixtureRepo()
  library = new Library(await tempDir())
  const webDir = await tempDir('formrec-web-')
  await writeFile(path.join(webDir, 'index.html'), '<!doctype html><title>formrec</title>')
  await writeFile(path.join(webDir, 'app.js'), 'export {}')
  server = createServer({ library, token: TOKEN, webDir, codebase: { root: repo.root, repoUrl: 'https://github.com/o/r' }, window: testWindow() })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((r) => server.close(() => r())))

const auth = { Authorization: `Bearer ${TOKEN}` }

async function record(title = 'My tour'): Promise<string> {
  const up = await fetch(`${base}/api/uploads?title=${encodeURIComponent(title)}`, { method: 'POST', headers: auth, body: Buffer.from('0123456789') })
  expect(up.status).toBe(201)
  const { id } = (await up.json()) as { id: string }
  const done = await fetch(`${base}/api/uploads/${id}`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, durationMs: 9000, marks: [{ title: 'Save', atMs: 2000, code: ['src/app.ts#handleSave'] }, { title: 'Start', atMs: 0 }] }),
  })
  expect(done.status).toBe(200)
  return id
}

describe('server', () => {
  it('serves the client without a token, with a CSP, and nothing else outside /api', async () => {
    const res = await fetch(`${base}/`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'")
    expect((await fetch(`${base}/app.js`)).status).toBe(200)
    expect((await fetch(`${base}/../etc/passwd`)).status).toBe(404)
    expect((await fetch(`${base}/missing.js`)).status).toBe(404)
  })

  it('refuses the API without the token', async () => {
    expect((await fetch(`${base}/api/recordings`)).status).toBe(401)
    expect((await fetch(`${base}/api/recordings`, { headers: { Authorization: 'Bearer nope' } })).status).toBe(401)
    expect((await fetch(`${base}/api/recordings?token=${TOKEN}`)).status).toBe(200)
  })

  it('refuses non-loopback host names', async () => {
    expect(hostAllowed('127.0.0.1:8770')).toBe(true)
    expect(hostAllowed('localhost')).toBe(true)
    expect(hostAllowed('[::1]:80')).toBe(true)
    expect(hostAllowed('evil.example:8770')).toBe(false)
    expect(hostAllowed(undefined)).toBe(false)
  })

  it('turns a person recording into a recording with resolved code', async () => {
    const id = await record()
    const rec = (await (await fetch(`${base}/api/recordings/${id}`, { headers: auth })).json()) as {
      source: string; codebase: { commit: string }; chapters: { title: string; startMs: number; endMs: number; code: { status: string; line: number }[] }[]
    }
    expect(rec.source).toBe('person')
    expect(rec.codebase.commit).toBe(repo.commit)
    expect(rec.chapters.map((c) => [c.title, c.startMs, c.endMs])).toEqual([['Start', 0, 2000], ['Save', 2000, 9000]])
    expect(rec.chapters[1]?.code[0]).toMatchObject({ status: 'ok', line: 4 })
    const list = (await (await fetch(`${base}/api/recordings`, { headers: auth })).json()) as { id: string }[]
    expect(list.map((f) => f.id)).toContain(id)
  })

  it('serves media with ranges and the tracks', async () => {
    const id = await record('Media')
    const whole = await fetch(`${base}/api/recordings/${id}/video.webm?token=${TOKEN}`)
    expect(whole.headers.get('content-type')).toBe('video/webm')
    expect(await whole.text()).toBe('0123456789')
    const part = await fetch(`${base}/api/recordings/${id}/video.webm?token=${TOKEN}`, { headers: { Range: 'bytes=2-4' } })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe('bytes 2-4/10')
    expect(await part.text()).toBe('234')
    expect((await fetch(`${base}/api/recordings/${id}/video.webm?token=${TOKEN}`, { headers: { Range: 'bytes=50-' } })).status).toBe(416)
    expect(await (await fetch(`${base}/api/recordings/${id}/chapters.vtt?token=${TOKEN}`)).text()).toContain('Save')
    expect((await fetch(`${base}/api/recordings/${id}/recording.json?token=${TOKEN}`)).status).toBe(404)
  })

  it('rejects a bad finish body and unknown recordings', async () => {
    const up = await fetch(`${base}/api/uploads`, { method: 'POST', headers: auth, body: 'x' })
    const { id } = (await up.json()) as { id: string }
    const bad = await fetch(`${base}/api/uploads/${id}`, { method: 'PUT', headers: auth, body: JSON.stringify({ title: '' }) })
    expect(bad.status).toBe(400)
    expect((await fetch(`${base}/api/uploads/nope-1`, { method: 'PUT', headers: auth, body: '{}' })).status).toBe(404)
    expect((await fetch(`${base}/api/uploads/..%2Fx`, { method: 'PUT', headers: auth, body: '{}' })).status).toBe(404)
    expect((await fetch(`${base}/api/recordings/nope`, { headers: auth })).status).toBe(404)
    expect((await fetch(`${base}/api/recordings/nope/video.webm`, { headers: auth })).status).toBe(404)
    expect((await fetch(`${base}/api/other`, { headers: auth })).status).toBe(404)
  })

  it('deletes a recording', async () => {
    const id = await record('Gone')
    expect((await fetch(`${base}/api/recordings/${id}`, { method: 'DELETE', headers: auth })).status).toBe(200)
    expect((await fetch(`${base}/api/recordings/${id}`, { headers: auth })).status).toBe(404)
    expect((await fetch(`${base}/api/recordings/${id}`, { method: 'DELETE', headers: auth })).status).toBe(404)
  })

  it('skips an unreadable formrec without crashing', async () => {
    await mkdir(path.join(library.root, 'broken'), { recursive: true })
    await writeFile(path.join(library.root, 'broken', 'recording.json'), '{')
    expect((await fetch(`${base}/api/recordings/broken`, { headers: auth })).status).toBe(404)
  })
})

describe('parseRange', () => {
  it('reads byte ranges', () => {
    expect(parseRange(undefined, 10)).toBeUndefined()
    expect(parseRange('bytes=0-', 10)).toEqual({ start: 0, end: 9 })
    expect(parseRange('bytes=-3', 10)).toEqual({ start: 7, end: 9 })
    expect(parseRange('bytes=5-100', 10)).toEqual({ start: 5, end: 9 })
    expect(parseRange('bytes=-', 10)).toBe('invalid')
    expect(parseRange('bytes=8-2', 10)).toBe('invalid')
    expect(parseRange('items=0-1', 10)).toBe('invalid')
  })
})

describe('server hardening', () => {
  it('sends nosniff and a frame-ancestors CSP', async () => {
    const res = await fetch(`${base}/`)
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
  })

  it('never replaces a saved recording and drops an upload whose details are bad', async () => {
    const id = await record('Once')
    const again = await fetch(`${base}/api/uploads/${id}`, { method: 'PUT', headers: auth, body: JSON.stringify({ title: 'x', durationMs: 1 }) })
    expect(again.status).toBe(409)
    const up = await fetch(`${base}/api/uploads`, { method: 'POST', headers: auth, body: 'x' })
    const { id: orphan } = (await up.json()) as { id: string }
    await fetch(`${base}/api/uploads/${orphan}`, { method: 'PUT', headers: auth, body: '{}' })
    expect(await library.exists(orphan)).toBe(false)
    await expect(stat(library.folder(orphan))).rejects.toThrow()
  })
})
