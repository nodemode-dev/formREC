/**
 * The first chunk of a track, for the uploaders that share the web studio's rule (src/store/sessions.ts refuses a first
 * chunk that does not start with WebM's EBML magic, 415): the studio and guest uploader (web/src/uploader.ts) and the
 * phone page's resumable upload (web/src/phone-upload.ts) hold a short first chunk until it is merged with the next
 * one, and a first chunk the host still refuses is a failure the person is shown, not a track that vanishes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChunkUploader, type UploadState } from '../web/src/uploader.js'
import { ResumableUpload, type ChunkTransport } from '../web/src/phone-upload.js'

const MAGIC = [0x1a, 0x45, 0xdf, 0xa3]
const blob = (n: number, head: number[] = []): Blob => new Blob([new Uint8Array(n).map((_, i) => head[i] ?? 7)])
const startsWebm = async (b: Blob): Promise<boolean> => {
  const d = new Uint8Array(await b.slice(0, 4).arrayBuffer())
  return MAGIC.every((m, i) => d[i] === m)
}

afterEach(() => vi.unstubAllGlobals())

describe('the web studio and guest uploader', () => {
  const target = Promise.resolve({ chunkUrl: (seq: number) => `/c?seq=${seq}`, endUrl: '/end', headers: {} })

  it('holds a one-byte first chunk until the next arrives and sends them as one', async () => {
    const sent: { seq: number; size: number; webm: boolean }[] = []
    vi.stubGlobal('location', { href: 'http://x/' })
    vi.stubGlobal('fetch', async (url: string, init: { body: Blob | string }) => {
      if (url === '/end') return new Response('{}', { status: 200 })
      const seq = Number(new URL(url, 'http://x').searchParams.get('seq'))
      const body = init.body as Blob
      sent.push({ seq, size: body.size, webm: await startsWebm(body) })
      return new Response(JSON.stringify({ next: seq + 1 }), { status: 200 })
    })
    const up = new ChunkUploader(target)
    up.push(blob(1, [0x1a]))
    up.push(blob(2000, [0x45, 0xdf, 0xa3]))
    up.push(blob(30))
    await up.finish(1000)
    expect(sent).toEqual([{ seq: 0, size: 2001, webm: true }, { seq: 1, size: 30, webm: false }])
  })

  it('shows a refused first chunk as a failed upload with the host\'s reason, and finish rejects', async () => {
    vi.stubGlobal('location', { href: 'http://x/' })
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: 'a track must be WebM' }), { status: 415 }))
    const states: UploadState[] = []
    const up = new ChunkUploader(target, (s) => states.push(s))
    up.push(blob(1500, [9, 9, 9, 9]))
    await expect(up.finish(1000)).rejects.toThrow('a track must be WebM')
    expect(up.state()).toMatchObject({ failed: true, error: 'a track must be WebM', pending: 1 })
    expect(states.some((s) => s.failed === undefined && s.error)).toBe(true) // while it retried, it was not yet failed
  })
})

describe('the phone page\'s resumable upload', () => {
  function transport(): ChunkTransport & { sent: { seq: number; size: number; webm: boolean }[] } {
    const sent: { seq: number; size: number; webm: boolean }[] = []
    return {
      sent,
      async send(seq, b) {
        const webm = await startsWebm(b)
        sent.push({ seq, size: b.size, webm })
        if (seq === 0 && !webm) return { failed: 'a track must be WebM', retry: false }
        return { next: seq + 1 }
      },
      stored: async () => sent.length,
      end: async () => ({ next: sent.length }),
    }
  }

  it('merges a short first chunk with the next before anything is confirmed or kept for a replay', async () => {
    const t = transport()
    const kept: number[] = []
    const up = new ResumableUpload(t, undefined, async () => undefined, { put: (_s, b) => kept.push(b.size), confirmed: () => undefined, ending: () => undefined, done: () => undefined })
    up.push(blob(1, [0x1a]))
    up.push(blob(2000, [0x45, 0xdf, 0xa3]))
    up.push(blob(30))
    await up.finish(1000)
    expect(t.sent).toEqual([{ seq: 0, size: 2001, webm: true }, { seq: 1, size: 30, webm: false }])
    expect(kept).toEqual([2001, 30])
  })

  it('sends a take that never grew past the header size when it ends, and shows a refusal as the upload error', async () => {
    const t = transport()
    const up = new ResumableUpload(t, undefined, async () => undefined)
    up.push(blob(1, [0x1a]))
    expect(t.sent).toEqual([])
    await expect(up.finish(100)).rejects.toThrow('a track must be WebM')
    expect(t.sent).toHaveLength(1)
    expect(up.progress().error).toBe('a track must be WebM')
  })
})
