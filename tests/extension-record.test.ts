/**
 * The extension recorder's upload (extension/lib/record.js TrackUpload.drain and finish) against a fake fetch: the first
 * chunk is merged up to four bytes (Chromium cut one at a single byte of the WebM header and the studio answered 415
 * "a track must be WebM"), a first chunk the studio refuses is a lost track the take reports, and later chunks go in order.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

const { TrackUpload, Take } = (await import('../extension/lib/record.js' as string)) as {
  TrackUpload: new (p: unknown, session: string, kind: string, stream: unknown, offset: number, onChange?: () => void) => any
  Take: new (p: unknown, title: string, mode: string, streams: unknown) => any
}

const pairing = { port: 1, token: 't' }
const stream = { getTracks: () => [{ stop: () => undefined }], getVideoTracks: () => [] }
const bytes = (...n: number[]): Blob => new Blob([new Uint8Array(n)])

interface Call { url: string; size: number; head: number[] }
let calls: Call[] = []

/** A studio that refuses a first chunk that does not start with the EBML magic, like src/store/sessions.ts. */
function studio(refuse = false): void {
  calls = []
  vi.stubGlobal('fetch', async (url: string, init: { body?: Blob | string }) => {
    const body = init.body
    if (url.includes('/chunks')) {
      const data = new Uint8Array(await (body as Blob).arrayBuffer())
      calls.push({ url, size: data.length, head: [...data.subarray(0, 4)] })
      const seq = Number(new URL(url).searchParams.get('seq'))
      const webm = data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3
      if (refuse || (seq === 0 && !webm)) return new Response(JSON.stringify({ error: 'a track must be WebM' }), { status: 415 })
      return new Response(JSON.stringify({ next: seq + 1 }), { status: 200 })
    }
    return new Response(JSON.stringify({ id: 'rec', title: 'T' }), { status: 200 })
  })
}
afterEach(() => vi.unstubAllGlobals())

function upload(state: string): any {
  const u = new TrackUpload(pairing, 's', 'screen', stream, 0)
  u.track = { id: 'a' }
  u.startedLocal = Date.now()
  u.recorder = { state }
  return u
}

describe('the extension recorder\'s first chunk', () => {
  it('merges a one-byte first chunk with the next so the studio sees the WebM magic', async () => {
    studio()
    const u = upload('recording')
    u.queue.push(bytes(0x1a), bytes(0x45, 0xdf, 0xa3, 1, 2, 3), bytes(9, 9))
    await u.drain()
    expect(calls.map((c) => c.size)).toEqual([7, 2])
    expect(calls[0]!.head).toEqual([0x1a, 0x45, 0xdf, 0xa3])
    expect(u.seq).toBe(2)
    expect(u.error).toBeNull()
  })

  it('waits for the next chunk while the recorder is still running, and sends a lone short chunk once it stopped', async () => {
    studio()
    const u = upload('recording')
    u.queue.push(bytes(0x1a))
    await u.drain()
    expect(calls).toEqual([])
    expect(u.queue).toHaveLength(1)
    u.recorder.state = 'inactive'
    await expect(u.drain()).rejects.toThrow('a track must be WebM')
    expect(calls).toHaveLength(1)
  })

  it('leaves a first chunk of four bytes or more alone', async () => {
    studio()
    const u = upload('recording')
    u.queue.push(bytes(0x1a, 0x45, 0xdf, 0xa3), bytes(1))
    await u.drain()
    expect(calls.map((c) => c.size)).toEqual([4, 1])
  })

  it('says so when the studio refuses the first chunk: the track is lost, the take reports it and still saves the rest', async () => {
    studio(true)
    const u = upload('inactive')
    u.queue.push(bytes(0x1a, 0x45, 0xdf, 0xa3, 5))
    await u.finish()
    expect(u.lost).toContain('a track must be WebM')
    const take = new Take(pairing, 'T', 'screen', {})
    take.tracks = [u]
    const recording = await take.stop()
    expect(recording.warning).toMatch(/screen track did not upload: a track must be WebM/)
  })
})
