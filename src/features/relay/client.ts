/**
 * Talking to a relay: signed requests (src/relay/sign.ts) with the install's key, JSON in and out, and files sent in
 * chunks (the relay takes ?offset=N so a host with a request size limit, Cloud Run's 32 MiB over HTTP/1, still works).
 */
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { EMPTY_SHA, sha256Hex, signedHeaders, type KeyPair } from '../../relay/sign.js'

export const CHUNK_BYTES = 16 * 1024 * 1024

export class RelayHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

/** The relay's address as an origin: https, or http only for this computer or a private network address. */
export function normalizeRelayUrl(input: string): string {
  let url: URL
  try {
    url = new URL(input.trim())
  } catch {
    throw new Error('the relay address is not a web address')
  }
  const local = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new Error('the relay address must start with https:// (http:// only for this computer)')
  return url.origin
}

export class RelayClient {
  constructor(
    readonly base: string,
    private readonly keys: KeyPair | undefined,
    private readonly now: () => Date = () => new Date(),
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private async send(method: string, pathWithQuery: string, body: Buffer | undefined, sha: string, abort?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (this.keys) Object.assign(headers, signedHeaders(this.keys, method, pathWithQuery, sha, this.now()))
    if (body) headers['Content-Type'] = 'application/octet-stream'
    const timeout = AbortSignal.timeout(10 * 60_000)
    return this.fetchFn(`${this.base}${pathWithQuery}`, { method, headers, body: body ? new Uint8Array(body) : undefined, signal: abort ? AbortSignal.any([timeout, abort]) : timeout })
  }

  private async readJson<T>(res: Response): Promise<T> {
    const text = await res.text()
    let value: unknown
    try {
      value = text ? JSON.parse(text) : {}
    } catch {
      value = {}
    }
    if (!res.ok) throw new RelayHttpError(res.status, (value as { error?: string }).error ?? `the relay answered ${res.status}`)
    return value as T
  }

  /** A signed JSON call; `abort` ends a call that is waiting (the bridge's long poll). */
  async json<T>(method: string, pathWithQuery: string, body?: unknown, abort?: AbortSignal): Promise<T> {
    const raw = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    return this.readJson<T>(await this.send(method, pathWithQuery, raw, raw ? sha256Hex(raw) : EMPTY_SHA, abort))
  }

  async download(pathWithQuery: string): Promise<Buffer> {
    const res = await this.send('GET', pathWithQuery, undefined, EMPTY_SHA)
    if (!res.ok) throw new RelayHttpError(res.status, `the relay answered ${res.status}`)
    return Buffer.from(await res.arrayBuffer())
  }

  /** A signed GET streamed into a file (a recording's video can be gigabytes); returns the SHA-256 of what arrived. */
  async downloadTo(pathWithQuery: string, dest: string): Promise<string> {
    const res = await this.send('GET', pathWithQuery, undefined, EMPTY_SHA)
    if (!res.ok || !res.body) throw new RelayHttpError(res.status, `the relay answered ${res.status}`)
    const hash = createHash('sha256')
    const meter = new Transform({ transform(part: Buffer, _enc, done) { hash.update(part); done(null, part) } })
    await pipeline(Readable.fromWeb(res.body as never), meter, createWriteStream(dest, { mode: 0o600 }))
    return hash.digest('hex')
  }

  /** Send a file from disk (or memory) as chunks; the relay checks each against X-FormRec-Sha256. */
  async putFile(recordingId: string, name: string, source: { file: string } | { data: Buffer }): Promise<void> {
    const base = `/relay-api/recordings/${encodeURIComponent(recordingId)}/files/${encodeURIComponent(name)}`
    const handle = 'file' in source ? await open(source.file, 'r') : undefined
    try {
      const total = handle ? (await handle.stat()).size : (source as { data: Buffer }).data.length
      let offset = 0
      do {
        const length = Math.min(CHUNK_BYTES, total - offset)
        let chunk: Buffer
        if (handle) {
          chunk = Buffer.alloc(length)
          if (length > 0) await handle.read(chunk, 0, length, offset)
        } else {
          chunk = (source as { data: Buffer }).data.subarray(offset, offset + length)
        }
        const path = offset === 0 ? base : `${base}?offset=${offset}`
        await this.readJson(await this.send('PUT', path, chunk, createHash('sha256').update(chunk).digest('hex')))
        offset += length
      } while (offset < total)
    } finally {
      await handle?.close()
    }
  }
}
