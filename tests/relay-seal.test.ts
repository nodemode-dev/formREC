/** At-rest sealing: the chunk format, ranged reads at chunk edges, and a sealed relay serving the share page's media. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { readText } from '../src/store/sealed.js'
import { CHUNK, isSealed, openSealed, parseSealKey, sealFile } from '../src/relay/seal.js'
import { connect, makeRecording, request, startTestApp, startTestRelay, stopTestApp, type TestApp, type TestRelay } from './relay-kit.js'
import { tempDir } from './helpers.js'

const KEY = randomBytes(32)

async function collect(stream: AsyncIterable<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = []
  for await (const p of stream) parts.push(p)
  return Buffer.concat(parts)
}

describe('sealed file format', () => {
  it('round trips whole files and ranges at every chunk edge, for sizes around the chunk size', async () => {
    const dir = await tempDir('formrec-seal-')
    for (const size of [0, 1, CHUNK - 1, CHUNK, CHUNK + 1, 3 * CHUNK, 3 * CHUNK + 17]) {
      const plain = randomBytes(size)
      const src = path.join(dir, `p${size}`)
      const sealed = path.join(dir, `s${size}`)
      await writeFile(src, plain)
      await sealFile(src, sealed, KEY)
      expect(await isSealed(sealed)).toBe(true)
      expect(await isSealed(src)).toBe(false)
      const file = await openSealed(sealed, KEY)
      expect(file!.size).toBe(size)
      expect((await stat(sealed)).size).toBe(32 + size + Math.ceil(size / CHUNK) * 16)
      expect((await collect(file!.read())).equals(plain)).toBe(true)
      if (size === 0) continue
      const edges = [0, 1, CHUNK - 1, CHUNK, CHUNK + 1, 2 * CHUNK - 1, 2 * CHUNK, size - 1].filter((n) => n >= 0 && n < size)
      for (const start of edges) {
        for (const end of edges.filter((e) => e >= start)) {
          expect((await collect(file!.read({ start, end }))).equals(plain.subarray(start, end + 1)), `${size}: ${start}-${end}`).toBe(true)
        }
      }
    }
  })

  it('does not hold the plain bytes, differs per file, and refuses a wrong key, a flipped bit, and a cut file', async () => {
    const dir = await tempDir('formrec-seal-')
    const plain = Buffer.from('FormRec media that must not sit on the relay in the clear. '.repeat(3000))
    await writeFile(path.join(dir, 'a'), plain)
    await sealFile(path.join(dir, 'a'), path.join(dir, 'b'), KEY)
    await sealFile(path.join(dir, 'a'), path.join(dir, 'c'), KEY)
    const b = await readFile(path.join(dir, 'b'))
    expect(b.includes(Buffer.from('FormRec media'))).toBe(false)
    expect(b.subarray(8, 24).equals((await readFile(path.join(dir, 'c'))).subarray(8, 24))).toBe(false)
    const wrong = await openSealed(path.join(dir, 'b'), randomBytes(32))
    await expect(collect(wrong!.read())).rejects.toThrow()
    const flipped = Buffer.from(b)
    flipped[40 + CHUNK + 20] = flipped[40 + CHUNK + 20]! ^ 1
    await writeFile(path.join(dir, 'd'), flipped)
    const bad = await openSealed(path.join(dir, 'd'), KEY)
    await expect(collect(bad!.read({ start: CHUNK, end: CHUNK + 5 }))).rejects.toThrow()
    // an untouched chunk still reads: a ranged read opens only the chunks it needs
    expect((await collect(bad!.read({ start: 0, end: 99 }))).equals(plain.subarray(0, 100))).toBe(true)
    await writeFile(path.join(dir, 'e'), b.subarray(0, b.length - 5))
    await expect(openSealed(path.join(dir, 'e'), KEY)).rejects.toThrow(/cut short/)
    await expect(openSealed(path.join(dir, 'b'), undefined)).rejects.toThrow(/no seal key/)
    expect(() => parseSealKey('AAAA')).toThrow(/32 bytes/)
  })
})

describe('a sealed relay', () => {
  let r: TestRelay
  let t: TestApp
  const REC = 'seal-alpha-2026-11-10-5ea1ed'

  beforeAll(async () => {
    r = await startTestRelay({ sealKey: KEY.toString('base64') })
    t = await startTestApp()
    await makeRecording(t, REC, 'Sealed tour')
    await connect(t, r)
  })
  afterAll(async () => {
    await stopTestApp(t)
    await r.relay.close()
  })

  it('keeps media sealed on disk and still streams it with Range through the share page routes', async () => {
    const made = await t.owner(`/api/share/recordings/${REC}`, 'PUT', { privacy: 'link', download: true })
    const shareId = made.body.share.shareId
    const out = await t.owner(`/api/relay/recordings/${REC}`, 'PUT')
    expect(out.status).toBe(200)
    expect((await request(`${r.base}/relay-api/health`)).status).toBe(200)
    const local = await readFile(path.join(t.app.features.library.folder(REC), 'video.webm'))
    const onDisk = path.join(r.dataDir, 'recordings', REC, 'video.webm')
    expect(await isSealed(onDisk)).toBe(true)
    expect((await readFile(onDisk)).includes(local.subarray(1000, 1064))).toBe(false)
    expect(await isSealed(path.join(r.dataDir, 'recordings', REC, 'edit-thumb.png'))).toBe(true)
    // records are sealed in the small-file format (store/sealed.ts), not the media chunk format
    expect(await isSealed(path.join(r.dataDir, 'recordings', REC, 'recording.json'))).toBe(false)
    expect((await readFile(path.join(r.dataDir, 'recordings', REC, 'recording.json'))).subarray(0, 8).toString()).toBe('FRSEALJ1')

    const whole = await request(`${r.base}/s-api/${shareId}/media/video`)
    expect(whole.status).toBe(200)
    expect(whole.headers['content-length']).toBe(String(local.length))
    expect(whole.raw.equals(local)).toBe(true)
    for (const [a, b] of [[0, 0], [CHUNK - 1, CHUNK], [CHUNK, 2 * CHUNK - 1], [2 * CHUNK - 5, 2 * CHUNK + 5], [local.length - 10, local.length - 1]] as const) {
      const res = await request(`${r.base}/s-api/${shareId}/media/video`, 'GET', undefined, { Range: `bytes=${a}-${b}` })
      expect(res.status).toBe(206)
      expect(res.headers['content-range']).toBe(`bytes ${a}-${b}/${local.length}`)
      expect(res.raw.equals(local.subarray(a, b + 1)), `${a}-${b}`).toBe(true)
    }
    const suffix = await request(`${r.base}/s-api/${shareId}/media/video`, 'GET', undefined, { Range: 'bytes=-100' })
    expect(suffix.raw.equals(local.subarray(local.length - 100))).toBe(true)
    expect((await request(`${r.base}/s-api/${shareId}/media/video`, 'GET', undefined, { Range: `bytes=${local.length + 5}-` })).status).toBe(416)
    const poster = await request(`${r.base}/s-api/${shareId}/media/poster`)
    expect(poster.raw.subarray(1, 4).toString()).toBe('PNG')
    const dl = await request(`${r.base}/s-api/${shareId}/media/download`)
    expect(dl.status).toBe(200)
    expect(dl.headers['content-disposition']).toContain('sealed-tour.webm')
    expect(dl.raw.equals(local)).toBe(true)
  })

  it('reports the plain hashes, so the next publish skips what the relay already holds', async () => {
    const again = await t.owner(`/api/relay/recordings/${REC}`, 'PUT')
    expect(again.body.sent).toEqual([])
    const manifest = JSON.parse(await readText(path.join(r.dataDir, 'recordings', REC, 'relay-manifest.json')))
    expect(manifest.files['video.webm'].bytes).toBe((await stat(path.join(t.app.features.library.folder(REC), 'video.webm'))).size)
  })
})
