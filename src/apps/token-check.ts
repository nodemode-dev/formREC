/**
 * Small helpers the Figma app (and any app that checks a bearer secret) shares for checking secrets that arrive from the internet: a timing-safe
 * comparison (both sides hashed to the same length first, so neither the value nor its length leaks through timing),
 * a bearer-token reader, and a capped body reader.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'

export function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

/** Equal strings, in constant time for any lengths. An empty expected value never matches. */
export function safeEqual(given: string, expected: string): boolean {
  if (expected.length === 0) return false
  return timingSafeEqual(sha256(given), sha256(expected))
}

/** True when `given` equals any of `expected`; every candidate is compared, so the position of a match does not show. */
export function safeEqualAny(given: string, expected: readonly string[]): boolean {
  let ok = false
  for (const e of expected) ok = safeEqual(given, e) || ok
  return ok
}

/** The token in "Authorization: Bearer <token>" (the scheme is case-insensitive), else ''. */
export function bearer(req: IncomingMessage): string {
  const m = /^Bearer\s+(\S{1,512})$/i.exec(String(req.headers.authorization ?? '').trim())
  return m?.[1] ?? ''
}

export async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > limit) throw new Error('request body too large')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}
