import { createReadStream, createWriteStream } from 'node:fs'
import { stat, rm, rename } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'

export const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.webm': 'video/webm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.mp4': 'video/mp4',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
}

/** Send a file, honouring a single byte Range so the player can seek. */
export async function sendFile(req: IncomingMessage, res: ServerResponse, file: string, type: string): Promise<void> {
  const info = await stat(file).catch(() => undefined)
  if (!info?.isFile()) {
    res.writeHead(404).end()
    return
  }
  const range = parseRange(req.headers.range, info.size)
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' }
  if (range === 'invalid') {
    res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }).end()
    return
  }
  if (range) {
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${range.start}-${range.end}/${info.size}`, 'Content-Length': range.end - range.start + 1 })
    await pipeline(createReadStream(file, range), res)
    return
  }
  res.writeHead(200, { ...headers, 'Content-Length': info.size })
  await pipeline(createReadStream(file), res)
}

export function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'invalid' | undefined {
  if (!header) return undefined
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match || (match[1] === '' && match[2] === '')) return 'invalid'
  const [, from, to] = match
  const start = from === '' ? Math.max(0, size - Number(to)) : Number(from)
  const end = from === '' || to === '' ? size - 1 : Math.min(Number(to), size - 1)
  return start > end || start >= size ? 'invalid' : { start, end }
}

/** Stream the request body to file, refusing anything over limit bytes. */
export class UploadTooLarge extends Error {}

export async function receiveFile(req: IncomingMessage, file: string, limit: number): Promise<number> {
  let received = 0
  const counter = new Transform({
    transform(chunk: Buffer, _enc, done) {
      received += chunk.length
      done(received > limit ? new UploadTooLarge(`upload is larger than ${limit} bytes`) : null, chunk)
    },
  })
  const tmp = `${file}.part`
  try {
    await pipeline(req, counter, createWriteStream(tmp, { mode: 0o600 }))
    await rename(tmp, file)
    return received
  } catch (error) {
    await rm(tmp, { force: true })
    throw error
  }
}

/** Read a small JSON body. */
export async function readJsonBody(req: IncomingMessage, limit = 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > limit) throw new Error('request body too large')
    chunks.push(chunk as Buffer)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}
