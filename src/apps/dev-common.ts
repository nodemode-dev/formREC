/**
 * What the developer-tool apps (GitHub, GitLab, Jira, Linear) share: finding FormRec share links in text another
 * product sent, the Markdown preview those products render, reading a webhook's raw body, and comparing secrets in
 * constant time. Nothing here talks to a network or the library; apps reach recordings only through AppContext.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { timeParam } from '../features/share/model.js'
import type { AppShareInfo } from './types.js'

/** An AppShareInfo that may carry the recording's chapters (the context fills them in when the share allows). */
export type DevShareInfo = AppShareInfo & { chapters?: { title: string; atMs: number }[] }

/** The most links one event may turn into previews, and the most bytes a webhook body may have. */
export const MAX_LINKS = 3
export const BODY_LIMIT = 1024 * 1024
/** Outgoing calls give up after this long: a webhook must be answered within seconds. */
export const CALL_TIMEOUT_MS = 8000

const LINK = /https?:\/\/[^\s<>()[\]"'`]+?\/[ve]\/[A-Za-z0-9_-]{22}(?:[?#][^\s<>()[\]"'`]*)?/g

/** FormRec share links in text whose origin is this server's public origin, first seen first, without repeats. */
export function findLinks(text: string, publicBase: string): string[] {
  const origin = new URL(publicBase).origin
  const out: string[] = []
  for (const m of text.matchAll(LINK)) {
    const link = m[0].replace(/[.,;:!?]+$/, '')
    let origin2: string
    try {
      origin2 = new URL(link).origin
    } catch {
      continue
    }
    if (origin2 === origin && !out.includes(link)) out.push(link)
    if (out.length >= MAX_LINKS) break
  }
  return out
}

/** The share id a FormRec link names. */
export function shareIdOf(link: string): string | undefined {
  return /\/[ve]\/([A-Za-z0-9_-]{22})(?:[/?#]|$)/.exec(link)?.[1]
}

/** The link without a moment or other query, so one share is one entry however it was pasted. */
export function canonical(link: string, publicBase: string): string {
  return `${new URL(publicBase).origin}/v/${shareIdOf(link) ?? ''}`
}

/** 125000 -> "2:05", 3725000 -> "1:02:05" (whole seconds, rounded down as the t= parameter is). */
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const two = (n: number): string => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`
}

/** Text safe inside Markdown line text: no links, HTML, mentions or emphasis from a recording's own words. */
export function mdText(text: string, max = 300): string {
  const flat = text.replace(/\s+/g, ' ').trim().slice(0, max)
  return flat.replace(/[\\`*_{}[\]()#+!|~]/g, (c) => `\\${c}`).replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/@/g, '@​')
}

/** A share link opened at a moment, in the form the share page reads (?t=1m20s). */
export function atTime(info: { url: string }, atMs: number): string {
  const u = new URL(info.url)
  u.searchParams.set('t', timeParam(atMs))
  return u.toString()
}

export type PreviewPicture = 'gif' | 'video'

/**
 * The Markdown for one share. A share that hides previews (preview false) is only its link: no title, no picture, no
 * chapters, no summary. Otherwise the picture (the GIF linked to the page, or the MP4 on its own line for GitLab),
 * the title and duration, the summary and the chapters as links that open the page at that moment.
 */
export function previewMarkdown(info: DevShareInfo, picture: PreviewPicture): string {
  if (!info.preview) return info.url
  const title = mdText(info.title, 120) || 'FormRec recording'
  const lines: string[] = []
  if (picture === 'video' && info.videoUrl) lines.push(`![${title}](${info.videoUrl})`)
  else if (info.gifUrl) lines.push(`[![${title}](${info.gifUrl})](${info.url})`)
  else if (info.posterUrl) lines.push(`[![${title}](${info.posterUrl})](${info.url})`)
  lines.push(`**[${title}](${info.url})** (${clock(info.durationMs)})`)
  if (info.summary) lines.push('', mdText(info.summary, 500))
  const chapters = (info.chapters ?? []).slice(0, 12)
  if (chapters.length > 0) {
    lines.push('', 'Chapters')
    for (const c of chapters) lines.push(`- [${clock(c.atMs)} ${mdText(c.title, 80)}](${atTime(info, c.atMs)})`)
  }
  return lines.join('\n')
}

/** Look up each link, dropping those that are not shares this server may describe. */
export async function lookupAll(links: string[], lookup: (link: string) => Promise<AppShareInfo | undefined>): Promise<DevShareInfo[]> {
  const out: DevShareInfo[] = []
  for (const link of links) {
    const info = (await lookup(link).catch(() => undefined)) as DevShareInfo | undefined
    if (info && !out.some((o) => o.shareId === info.shareId)) out.push(info)
  }
  return out
}

/** The request body, or undefined when it is larger than the limit. */
export async function readRaw(req: IncomingMessage, limit = BODY_LIMIT): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    size += buf.length
    if (size > limit) return undefined
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store' })
  res.end(text)
}

/** Constant-time string comparison; false for different lengths. */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** HMAC-SHA256 of the raw body, hex. */
export function hmacHex(secret: string, body: Buffer): string {
  return createHmac('sha256', secret).update(body).digest('hex')
}

/** One header value, however many times the sender repeated it. */
export function header(req: IncomingMessage, name: string): string {
  const v = req.headers[name.toLowerCase()]
  return (Array.isArray(v) ? v[0] : v) ?? ''
}

/** The API base a config field overrides, without a trailing slash. */
export function apiBase(configured: string | undefined, fallback: string): string {
  const v = (configured ?? '').trim().replace(/\/+$/, '')
  return v === '' ? fallback : v
}
