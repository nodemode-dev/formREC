/**
 * "Video in the page" against a fake form.md that answers the way a broken or hostile one would (the real one is
 * tests/apps-formmd-real.test.ts): a file id with characters that mean something in a URL or in Markdown never reaches
 * either, an upload cut off half way or refused falls back to the card with the reason and still writes the page, and
 * the token never shows in what the person reads.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { Library } from '../src/store/library.js'
import { ConnectionsSchema } from '../src/features/integrations/connections.js'
import { publishToFormmd } from '../src/features/integrations/formmd.js'
import type { Subject } from '../src/features/integrations/subject.js'
import { MP4 } from '../src/features/share/content.js'
import { tempDir } from './helpers.js'

const WS = 'hxpuuk54at2w6wju3udefbf2g4'
const SECRET = 'fmd_secret_personal_token_0123456789'
const REC = 'vid-fake'
let library: Library
let fake: http.Server
let base: string
let upload: (req: http.IncomingMessage, res: http.ServerResponse) => void = (_req, res) => { res.statusCode = 500; res.end() }
let seen: { method: string; url: string; auth: string | undefined }[] = []
let markdown = ''
let cutOff = false

const subject = (): Subject => ({
  id: REC, title: 'Tour', summary: '', link: 'https://videos.example.com/v/AAAAAAAAAAAAAAAAAAAAAA', local: false, durationMs: 42_000, createdAt: '2026-11-10T10:00:00.000Z',
  chapters: [], ai: { issues: {} },
})

const connections = () => ConnectionsSchema.parse({ services: { formmd: { address: base, token: SECRET, workspaceId: WS, video: 'video' } } })

beforeAll(async () => {
  library = new Library(await tempDir('formrec-formmd-video-'))
  await library.prepare(REC)
  await writeFile(path.join(library.folder(REC), 'video.webm'), 'webm')
  await library.save({ formrec: 1, id: REC, title: 'Tour', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', video: 'video.webm', durationMs: 42_000, chapters: [] })
  await writeFile(path.join(library.folder(REC), MP4), Buffer.alloc(300_000, 7))
  fake = http.createServer((req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization })
    if (req.method === 'POST' && req.url === '/api/files') {
      if (cutOff) { req.once('data', () => req.socket.destroy()); return }
      req.resume()
      req.on('end', () => upload(req, res))
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/api/pages') { res.setHeader('Content-Type', 'application/json'); res.statusCode = 201; res.end(JSON.stringify({ page: { id: 'q7mdjbn3x2k5w6y4z8a9c1e0fg' } })); return }
      if (req.method === 'PUT' && req.url?.endsWith('/markdown')) { markdown = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { markdown: string }).markdown; res.statusCode = 204; res.end(); return }
      res.statusCode = 404
      res.end()
    })
  })
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`
})

afterAll(async () => {
  fake.closeAllConnections()
  await new Promise<void>((r) => fake.close(() => r()))
})

async function publishFresh(): Promise<Awaited<ReturnType<typeof publishToFormmd>>> {
  await rm(path.join(library.folder(REC), 'formmd.json'), { force: true })
  seen = []
  markdown = ''
  return publishToFormmd(library, connections(), subject())
}

describe('a file id from form.md', () => {
  it.each(['../api/me', 'x?y=1', 'a b', 'x)\n\n# injected', 'x/../../y', 'a#b'])('%j is not put in a URL or in the page', async (id) => {
    upload = (_req, res) => { res.setHeader('Content-Type', 'application/json'); res.statusCode = 201; res.end(JSON.stringify({ file: { id } })) }
    const r = await publishFresh()
    expect(r.video).toBe('card')
    expect(r.videoNote).toMatch(/file/)
    expect(markdown).toContain('<https://videos.example.com/v/AAAAAAAAAAAAAAAAAAAAAA>')
    expect(markdown).not.toContain('injected')
    expect(markdown).not.toContain('f:')
    expect(seen.filter((s) => s.method === 'GET')).toEqual([])
  })

  it('an ordinary id is written as the page\'s video', async () => {
    upload = (_req, res) => { res.setHeader('Content-Type', 'application/json'); res.statusCode = 201; res.end(JSON.stringify({ file: { id: 'f9k2m3n4p5q6r7s8t9u0v1w2x3' } })) }
    const r = await publishFresh()
    expect(r.video).toBe('uploaded')
    expect(markdown).toContain('![Tour](f:f9k2m3n4p5q6r7s8t9u0v1w2x3)')
  })
})

describe('form.md breaking during the upload', () => {
  it('a connection cut off half way: the card is written, with the reason, and the token is not in it', async () => {
    cutOff = true
    const r = await publishFresh().finally(() => { cutOff = false })
    expect(r.video).toBe('card')
    expect(r.videoNote).toMatch(/video/i)
    expect(JSON.stringify(r)).not.toContain(SECRET)
    expect(markdown).toContain('<https://videos.example.com/v/AAAAAAAAAAAAAAAAAAAAAA>')
  })

  it('a 500 from the upload: the card is written, with the reason', async () => {
    upload = (_req, res) => { res.statusCode = 500; res.end('boom') }
    const r = await publishFresh()
    expect(r.video).toBe('card')
    expect(r.videoNote).toMatch(/500|video/)
    expect(markdown).toContain('<https://videos.example.com/')
  })

  it('a 413: the card, in form.md\'s words', async () => {
    upload = (_req, res) => { res.setHeader('Content-Type', 'application/json'); res.statusCode = 413; res.end(JSON.stringify({ error: { message: 'file too large (limit 50 MB)' } })) }
    const r = await publishFresh()
    expect(r.video).toBe('card')
    expect(r.videoNote).toContain('file too large (limit 50 MB)')
  })
})
