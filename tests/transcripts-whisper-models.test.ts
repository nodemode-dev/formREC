/**
 * Model downloads: from a local HTTP server standing in for the model host (it honours Range and can cut a transfer
 * short), kept only when the size, SHA-1 and SHA-256 match, resumed after a cut, deleted on request; and through the
 * routes with the pinned table (a body of the right size that is not the model is refused and removed).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdir, readFile, stat, truncate, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { deleteModel, downloadModel, modelPartial, modelPresent, modelsDir } from '../src/features/transcripts/engine.js'
import { MODELS } from '../src/features/transcripts/models.js'
import { queueFor, useEngine } from '../src/features/transcripts/index.js'
import { tempDir } from './helpers.js'

const body = Buffer.from(Array.from({ length: 40_000 }, (_, i) => (i * 31 + 7) % 251))
const pinned = { bytes: body.length, sha1: createHash('sha1').update(body).digest('hex'), sha256: createHash('sha256').update(body).digest('hex') }

/** A model host: serves `content`, answers Range with 206, and cuts the first full transfer after `cutAt` bytes when asked. */
function host(content: Buffer): { server: Server; requests: { range?: string }[]; cut: { at?: number }; url: () => string } {
  const requests: { range?: string }[] = []
  const cut: { at?: number } = {}
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    requests.push({ range: req.headers.range })
    const m = /^bytes=(\d+)-$/.exec(req.headers.range ?? '')
    const start = m ? Number(m[1]) : 0
    const slice = content.subarray(start)
    res.writeHead(m ? 206 : 200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': slice.length,
      ...(m ? { 'Content-Range': `bytes ${start}-${content.length - 1}/${content.length}` } : {}),
    })
    if (cut.at !== undefined && !m) {
      const at = cut.at
      cut.at = undefined
      res.write(slice.subarray(0, at), () => setTimeout(() => res.destroy(), 30))
      return
    }
    res.end(slice)
  })
  return { server, requests, cut, url: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}/ggml-tiny.bin` }
}

describe('a model download from a host', () => {
  let h: ReturnType<typeof host>
  beforeAll(async () => {
    h = host(body)
    await new Promise<void>((r) => h.server.listen(0, '127.0.0.1', r))
  })
  afterAll(() => new Promise<void>((r) => h.server.close(() => r())))

  it('is kept when the size, SHA-1 and SHA-256 match, private to the owner, with progress up to 1', async () => {
    const dir = await tempDir()
    const seen: number[] = []
    const file = await downloadModel(dir, 'tiny', (p) => seen.push(p), { url: h.url(), expect: pinned })
    expect(await readFile(file)).toEqual(body)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(seen.at(-1)).toBe(1)
    expect(seen.every((p, i) => i === 0 || p >= seen[i - 1]!)).toBe(true)
    expect(await modelPartial(dir, 'tiny')).toBe(0)
  })

  it('resumes after the connection is cut: the next call asks for the rest with a Range header and ends with the same bytes', async () => {
    const dir = await tempDir()
    h.requests.length = 0
    h.cut.at = 15_000
    await expect(downloadModel(dir, 'tiny', () => undefined, { url: h.url(), expect: pinned })).rejects.toThrow()
    const kept = await modelPartial(dir, 'tiny')
    expect(kept).toBeGreaterThan(0)
    expect(kept).toBeLessThan(body.length)
    expect(await modelPresent(dir, 'tiny')).toBe(false)
    const seen: number[] = []
    const file = await downloadModel(dir, 'tiny', (p) => seen.push(p), { url: h.url(), expect: pinned })
    expect(h.requests).toHaveLength(2)
    expect(h.requests[0]!.range).toBeUndefined()
    expect(h.requests[1]!.range).toBe(`bytes=${kept}-`)
    expect(await readFile(file)).toEqual(body)
    // The progress after the resume starts from what was already there, not from zero.
    expect(seen[0]!).toBeGreaterThan(kept / body.length - 0.01)
    expect(await modelPartial(dir, 'tiny')).toBe(0)
  })

  it('starts over when the host ignores Range and sends everything again', async () => {
    const dir = await tempDir()
    await mkdir(modelsDir(dir), { recursive: true })
    await writeFile(`${path.join(modelsDir(dir), MODELS.tiny.file)}.part`, Buffer.from('garbage that is not the start'))
    const everything: typeof fetch = (async (url: string, init?: RequestInit) => {
      const { headers: _ignored, ...rest } = init ?? {}
      return fetch(url, rest)
    }) as unknown as typeof fetch
    const file = await downloadModel(dir, 'tiny', () => undefined, { url: h.url(), expect: pinned, fetchImpl: everything })
    expect(await readFile(file)).toEqual(body)
  })

  it('refuses a body with the wrong checksum and deletes it, then a body too large, and leaves nothing behind', async () => {
    const dir = await tempDir()
    const evil = Buffer.from(body)
    evil[100] = (evil[100]! + 1) % 256
    const bad = host(evil)
    await new Promise<void>((r) => bad.server.listen(0, '127.0.0.1', r))
    try {
      await expect(downloadModel(dir, 'tiny', () => undefined, { url: bad.url(), expect: pinned })).rejects.toThrow(/checksum/)
      await expect(downloadModel(dir, 'tiny', () => undefined, { url: bad.url(), expect: { ...pinned, sha1: undefined } })).rejects.toThrow(/checksum/)
      await expect(downloadModel(dir, 'tiny', () => undefined, { url: h.url(), expect: { bytes: 100 } })).rejects.toThrow(/larger/)
    } finally {
      await new Promise<void>((r) => bad.server.close(() => r()))
    }
    expect(await modelPartial(dir, 'tiny')).toBe(0)
    expect(await modelPresent(dir, 'tiny')).toBe(false)
  })

  it('accepts a file whose SHA-1 is right and refuses one whose SHA-1 alone is wrong', async () => {
    const dir = await tempDir()
    await expect(downloadModel(dir, 'tiny', () => undefined, { url: h.url(), expect: { ...pinned, sha1: '0'.repeat(40) } })).rejects.toThrow(/SHA-1/)
    await expect(downloadModel(dir, 'tiny', () => undefined, { url: h.url(), expect: { ...pinned, sha1: undefined } })).resolves.toBeTruthy()
  })
})

describe('models through the routes', () => {
  const TOKEN = 'm'.repeat(40)
  let app: App
  let base: string
  let dataDir: string

  /** The pinned host is not reachable here: the download goes to a local server that sends bytes of the pinned size. */
  let served: { server: Server; size: number }
  beforeAll(async () => {
    dataDir = await tempDir()
    const size = MODELS.tiny.bytes
    const server = createServer((req, res) => {
      const m = /^bytes=(\d+)-$/.exec(req.headers.range ?? '')
      const start = m ? Number(m[1]) : 0
      res.writeHead(m ? 206 : 200, { 'Content-Length': size - start })
      const block = Buffer.alloc(1 << 20, 0x41)
      let left = size - start
      const pump = (): void => {
        while (left > 0) {
          const part = block.subarray(0, Math.min(block.length, left))
          left -= part.length
          if (!res.write(part)) { res.once('drain', pump); return }
        }
        res.end()
      }
      pump()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    served = { server, size }
    const port = (server.address() as AddressInfo).port
    // The queue downloads with this fetch: the host's name is swapped for the local server, nothing else.
    useEngine(undefined, ((url: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${new URL(url).pathname}`, init)) as unknown as typeof fetch)
    app = createApp({ dataDir, token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  })
  afterAll(async () => {
    await app?.close()
    useEngine(undefined)
    await new Promise<void>((r) => served.server.close(() => r()))
  })
  const call = async (p: string, method = 'GET') => {
    const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}` } })
    return { status: res.status, json: await res.json().catch(() => null) }
  }

  it('refuses bytes of the right size that are not the pinned model, and reports the checksum error as the job', async () => {
    expect((await call('/api/transcripts/models/tiny', 'POST')).status).toBe(202)
    await queueFor(app.features.library, dataDir).idle()
    const status = (await call('/api/transcripts/status')).json
    const tiny = status.models.find((m: any) => m.name === 'tiny')
    expect(tiny).toMatchObject({ present: false, partialBytes: 0, job: { state: 'error' } })
    expect(tiny.job.message).toMatch(/checksum/)
    expect(await modelPartial(dataDir, 'tiny')).toBe(0)
  })

  it('lists, names and deletes models; an unknown name is a 404', async () => {
    expect((await call('/api/transcripts/models/huge', 'POST')).status).toBe(404)
    expect((await call('/api/transcripts/models/huge', 'DELETE')).status).toBe(404)
    const file = path.join(modelsDir(dataDir), MODELS['base.en'].file)
    await writeFile(file, '')
    await truncate(file, MODELS['base.en'].bytes)
    expect((await call('/api/transcripts/status')).json.models.find((m: any) => m.name === 'base.en').present).toBe(true)
    expect((await call('/api/transcripts/models/base.en', 'DELETE')).json).toEqual({ deleted: 'base.en', had: true })
    expect(await modelPresent(dataDir, 'base.en')).toBe(false)
    expect((await call('/api/transcripts/models/base.en', 'DELETE')).json).toEqual({ deleted: 'base.en', had: false })
    // An unfinished download is deletable too.
    await writeFile(`${path.join(modelsDir(dataDir), MODELS.small.file)}.part`, 'half')
    expect((await call('/api/transcripts/status')).json.models.find((m: any) => m.name === 'small').partialBytes).toBe(4)
    expect(await deleteModel(dataDir, 'small')).toBe(true)
  })
})
