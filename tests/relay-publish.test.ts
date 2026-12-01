import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { RelayClient } from '../src/features/relay/client.js'
import { generateKeys, sha256Hex } from '../src/relay/sign.js'
import { connect, makeRecording, request, startTestApp, startTestRelay, stopTestApp, type TestApp, type TestRelay } from './relay-kit.js'

let r: TestRelay
let t: TestApp
const REC = 'relay-alpha-2026-11-10-a1b2c3'
let shareId: string
let link: string

beforeAll(async () => {
  r = await startTestRelay()
  t = await startTestApp()
  await makeRecording(t, REC, 'Alpha tour')
  expect((await connect(t, r)).status).toBe(200)
})
afterAll(async () => {
  await stopTestApp(t)
  await r.relay.close()
})

const publish = (id = REC) => t.owner(`/api/relay/recordings/${id}`, 'PUT')
const sha = async (file: string): Promise<string> => createHash('sha256').update(await readFile(file)).digest('hex')

describe('publishing to the relay', () => {
  it('refuses to publish a recording that is not shared', async () => {
    const res = await publish()
    expect(res.status).toBe(409)
    expect(res.body.error).toContain('not shared')
  })

  it('serves the page and ranged media from the relay once published', async () => {
    const made = await t.owner(`/api/share/recordings/${REC}`, 'PUT', { privacy: 'link', download: true, showViews: true })
    shareId = made.body.share.shareId
    const out = await publish()
    expect(out.status).toBe(200)
    expect(out.body.link).toBe(`${r.base}/v/${shareId}`)
    expect(out.body.sent).toEqual(expect.arrayContaining(['recording.json', 'share.json', 'video.webm', 'edit-thumb.png']))
    link = out.body.link

    const page = await request(link)
    expect(page.status).toBe(200)
    expect(page.text).toContain('<meta property="og:title" content="Alpha tour">')
    expect(page.text).toContain(`${r.base}/v/${shareId}`)
    const local = path.join(t.app.features.library.folder(REC), 'video.webm')
    const whole = await readFile(local)
    const ranged = await request(`${r.base}/s-api/${shareId}/media/video`, 'GET', undefined, { Range: 'bytes=1000-1999' })
    expect(ranged.status).toBe(206)
    expect(ranged.headers['content-range']).toBe(`bytes 1000-1999/${whole.length}`)
    expect(ranged.raw.equals(whole.subarray(1000, 2000))).toBe(true)
    const full = await request(`${r.base}/s-api/${shareId}/media/video`)
    expect(full.raw.equals(whole)).toBe(true)
    const poster = await request(`${r.base}/s-api/${shareId}/media/poster`)
    expect(poster.status).toBe(200)
    expect(poster.headers['content-type']).toBe('image/png')
  })

  it('keeps the relay folder to what the page needs and records which key published it', async () => {
    const dir = path.join(r.dataDir, 'recordings', REC)
    const names = (await readdir(dir)).sort()
    expect(names).toEqual(['captions.vtt', 'chapters.vtt', 'edit-thumb.png', 'recording.json', 'relay-manifest.json', 'share.json', 'video.webm', 'workspace.json'])
    const manifest = JSON.parse(await readFile(path.join(dir, 'relay-manifest.json'), 'utf8'))
    const key = (await t.owner('/api/relay/keys')).body.keys[0]
    expect(manifest.publishedBy).toBe(key.keyId)
    expect(manifest.files['video.webm'].sha256).toBe(await sha(path.join(t.app.features.library.folder(REC), 'video.webm')))
    expect(((await stat(path.join(dir, 'video.webm'))).mode & 0o777).toString(8)).toBe('600')
    // staging is gone after the commit
    expect(await readdir(path.join(r.dataDir, 'relay', 'staging')).catch(() => [])).toEqual([])
  })

  it('sends only what changed on a second publish', async () => {
    const same = await publish()
    expect(same.body.sent).toEqual([])
    expect(same.body.skipped).toContain('video.webm')
    await t.owner(`/api/share/recordings/${REC}`, 'PUT', { message: 'Read this first' })
    const changed = await publish()
    expect(changed.body.sent).toEqual(['share.json'])
    expect((await request(link)).text).toContain('Read this first')
  })

  it('sends the workspace policy and branding, which the relay enforces on its pages', async () => {
    const res = await t.owner('/api/workspace/policy', 'PATCH', { previews: 'off' })
    expect(res.status).toBe(200)
    await t.owner('/api/relay/sync', 'POST')
    const page = await request(link)
    expect(page.text).toContain('content="A FormREC recording"')
    expect(page.text).not.toContain('content="Alpha tour"')
    await t.owner('/api/workspace/policy', 'PATCH', { previews: 'public' })
    await t.owner('/api/relay/sync', 'POST')
    expect((await request(link)).text).toContain('content="Alpha tour"')
  })

  it('stops publishing and 404s when the share stops', async () => {
    const stopped = await t.owner(`/api/share/recordings/${REC}`, 'DELETE')
    expect(stopped.status).toBe(200)
    const sync = await t.owner('/api/relay/sync', 'POST')
    expect(sync.body.unpublished).toContain(REC)
    expect((await request(link)).status).toBe(404)
    expect((await request(`${r.base}/s-api/${shareId}/media/video`)).status).toBe(404)
    expect(await readdir(path.join(r.dataDir, 'recordings'))).not.toContain(REC)
    const status = await t.owner('/api/relay')
    expect(status.body.published).toEqual([])
  })
})

describe('what the relay refuses', () => {
  let client: RelayClient
  beforeAll(async () => {
    const keys = JSON.parse(await readFile(path.join(t.dataDir, 'relay', 'key.json'), 'utf8'))
    client = new RelayClient(r.base, keys)
  })

  it('takes only allowlisted names', async () => {
    for (const name of ['walkthrough.json', 'track-mic.json', '..%2Fx.json', 'share-events.jsonl', 'index.html', 'ai.json']) {
      await expect(client.putFile('relay-bad-2026-11-10-000000', name, { data: Buffer.from('x') })).rejects.toMatchObject({ status: expect.any(Number) })
    }
    await expect(client.putFile('relay-bad-2026-11-10-000000', 'walkthrough.json', { data: Buffer.from('{}') })).rejects.toThrow(/not a file a relay takes/)
  })

  it('checks X-FormRec-Sha256 against the body and enforces caps and chunk order', async () => {
    const body = Buffer.from('{"formrec":1}')
    const id = 'relay-bad-2026-11-10-000001'
    const path1 = `/relay-api/recordings/${id}/files/recording.json`
    const { signedHeaders } = await import('../src/relay/sign.js')
    const keys = JSON.parse(await readFile(path.join(t.dataDir, 'relay', 'key.json'), 'utf8'))
    const claimed = sha256Hex(Buffer.from('something else'))
    const bad = await request(`${r.base}${path1}`, 'PUT', body, signedHeaders(keys, 'PUT', path1, claimed, new Date()))
    expect(bad.status).toBe(400)
    expect(bad.body.error).toContain('does not match')
    // a chunk that does not continue the staged file
    const next = `${path1}?offset=5`
    const gap = await request(`${r.base}${next}`, 'PUT', body, signedHeaders(keys, 'PUT', next, sha256Hex(body), new Date()))
    expect(gap.status).toBe(409)
    // a cap: recording.json may not be bigger than 4 MB
    const big = Buffer.alloc(4 * 1024 * 1024 + 10, 32)
    const over = await request(`${r.base}${path1}`, 'PUT', big, signedHeaders(keys, 'PUT', path1, sha256Hex(big), new Date()))
    expect(over.status).toBe(413)
  })

  it('refuses a publish with a missing or mismatched file, and a file that is not the recording\'s picture', async () => {
    const id = 'relay-bad-2026-11-10-000002'
    const rec = JSON.parse(await readFile(path.join(t.app.features.library.folder(REC), 'recording.json'), 'utf8'))
    const recBytes = Buffer.from(JSON.stringify({ ...rec, id }))
    await client.putFile(id, 'recording.json', { data: recBytes })
    const lie = await client.json('POST', `/relay-api/recordings/${id}/publish`, { files: [{ name: 'recording.json', sha256: sha256Hex(Buffer.from('x')) }, { name: 'share.json', sha256: sha256Hex(Buffer.from('y')) }] }).catch((e: Error) => e)
    expect((lie as Error).message).toContain('missing or do not match')
    const shareBytes = Buffer.from(JSON.stringify({ shareId: 'A'.repeat(22), createdAt: rec.createdAt, updatedAt: rec.createdAt, privacy: 'link' }))
    await client.putFile(id, 'share.json', { data: shareBytes })
    await client.putFile(id, 'other.mp4', { data: Buffer.from('not the picture') })
    const wrong = await client.json('POST', `/relay-api/recordings/${id}/publish`, {
      files: [{ name: 'recording.json', sha256: sha256Hex(recBytes) }, { name: 'share.json', sha256: sha256Hex(shareBytes) }, { name: 'other.mp4', sha256: sha256Hex(Buffer.from('not the picture')) }],
    }).catch((e: Error) => e)
    expect((wrong as Error).message).toContain("not this recording's picture")
    expect((await request(`${r.base}/v/${'A'.repeat(22)}`)).status).toBe(404)
  })

  it('lets a second key publish its own recordings but not touch another key\'s', async () => {
    const made = await t.owner(`/api/share/recordings/${REC}`, 'PUT', { privacy: 'link' })
    expect(made.status).toBe(200)
    expect((await publish()).status).toBe(200)
    const { RelayAuth } = await import('../src/relay/auth.js')
    const other = generateKeys()
    const { code } = await new RelayAuth(r.dataDir).newEnrollment()
    await new RelayClient(r.base).json('POST', '/relay-api/enroll', { code, publicKey: other.publicKey, name: 'Desktop' })
    const helper = new RelayClient(r.base, other)
    await expect(helper.json('DELETE', `/relay-api/recordings/${REC}`)).rejects.toMatchObject({ status: 403 })
    await expect(helper.putFile(REC, 'share.json', { data: Buffer.from('{}') })).rejects.toMatchObject({ status: 403 })
    expect((await helper.json<{ recordings: unknown[] }>('GET', '/relay-api/recordings')).recordings).toEqual([])
  })
})
