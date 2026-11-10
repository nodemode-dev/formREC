/**
 * What the Zendesk and Intercom apps share: reading a capped request body as bytes, answering JSON, comparing a
 * secret or a signature without leaking where they differ, escaping text for the HTML Zendesk's ticket editor takes,
 * and the one description of a recording both apps hand out (title and picture only while the share allows previews).
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AppShareInfo } from './types.js'

/** A request from the other product is a small JSON document; anything bigger is refused. */
export const BODY_LIMIT = 256 * 1024

export class BodyTooLarge extends Error {}

export async function readRaw(req: IncomingMessage, limit = BODY_LIMIT): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    size += buf.length
    if (size > limit) throw new BodyTooLarge('request body too large')
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

export function sendJson(res: ServerResponse, status: number, body: unknown): true {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(text) })
  res.end(text)
  return true
}

/** Equal when both strings are equal; the time taken does not depend on where they differ (digests make the lengths match). */
export function sameSecret(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b) && expected.length > 0
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c)
}

export function clock(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const m = Math.floor(total / 60)
  const s = String(total % 60).padStart(2, '0')
  return `${m}:${s}`
}

/** What an app may say about one share. With preview false that is the link and nothing else. */
export interface Described {
  shareId: string
  url: string
  embedUrl: string
  preview: boolean
  title?: string
  summary?: string
  durationMs?: number
  width?: number
  height?: number
  gifUrl?: string
  posterUrl?: string
  createdAt?: string
}

export function describe(info: AppShareInfo): Described {
  if (!info.preview) return { shareId: info.shareId, url: info.url, embedUrl: info.embedUrl, preview: false }
  return {
    shareId: info.shareId,
    url: info.url,
    embedUrl: info.embedUrl,
    preview: true,
    title: info.title,
    summary: info.summary,
    durationMs: info.durationMs,
    width: info.width,
    height: info.height,
    ...(info.gifUrl ? { gifUrl: info.gifUrl } : {}),
    ...(info.posterUrl ? { posterUrl: info.posterUrl } : {}),
    createdAt: info.createdAt,
  }
}

/** The picture a card or a comment shows: the animated preview, else the poster, and only an https address. */
export function pictureOf(info: AppShareInfo): string | undefined {
  if (!info.preview) return undefined
  const pic = info.gifUrl ?? info.posterUrl
  return pic && pic.startsWith('https://') ? pic : undefined
}

/** A picture's size when shown at a given width, keeping the recording's shape. */
export function scaled(info: Pick<AppShareInfo, 'width' | 'height'>, width: number): { width: number; height: number } {
  const ratio = info.width > 0 && info.height > 0 ? info.height / info.width : 9 / 16
  return { width, height: Math.max(1, Math.round(width * ratio)) }
}
