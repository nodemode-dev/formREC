/**
 * What a share page shows, built from a recording and its share: the text (title, summary, the owner's message),
 * chapters, the transcript (the captions' cues), the calls to action (the engage feature's engage.json, when present),
 * the player's defaults, and which of the recording's files are the picture, the smaller proxy and the poster.
 * Files are chosen here from the recording's own data and fixed patterns, never from a name a request gave.
 */
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Recording } from '../../model/recording.js'
import type { Library } from '../../store/library.js'
import type { Branding, Share } from './model.js'

export interface ViewData {
  shareId: string
  title: string
  summary: string
  message: string
  createdAt: string
  durationMs: number
  audioOnly: boolean
  chapters: { title: string; startMs: number }[]
  transcript: { startMs: number; text: string }[]
  ctas: { label: string; url: string }[]
  speed: number
  download: boolean
  views: number | null
  hasProxy: boolean
  hasPoster: boolean
  hasCaptions: boolean
  brand: { accent: string; name: string; logo: boolean; hideBranding: boolean }
}

/** Edit's proxy and thumbnail (R3-27, R3-33): looked up by fixed patterns in the recording's folder. */
const PROXY = /^edit-proxy(?:-[a-z0-9-]{1,30})?\.(webm|mp4)$/
const THUMB = /^edit-thumbnail(?:-[a-z0-9-]{1,30})?\.(png|jpg|jpeg|webp)$/
export const POSTER = 'share-poster.jpg'
export const GIF = 'share-preview.gif'
export const MP4 = 'share-download.mp4'

export interface MediaFiles {
  video?: string
  mime: string
  proxy?: string
  poster?: string
  gif?: string
}

export async function mediaFiles(library: Library, rec: Recording): Promise<MediaFiles> {
  const dir = library.folder(rec.id)
  const names = await readdir(dir).catch(() => [] as string[])
  const main = rec.video ?? (rec.tracks.length === 0 ? 'video.webm' : rec.tracks.find((t) => t.kind === 'mic')?.file)
  const video = main && names.includes(main) ? main : undefined
  const proxy = names.find((n) => PROXY.test(n))
  const thumb = names.find((n) => THUMB.test(n)) ?? (names.includes(POSTER) ? POSTER : undefined)
  return { video, mime: video?.endsWith('.mp4') ? 'video/mp4' : 'video/webm', proxy, poster: thumb, gif: names.includes(GIF) ? GIF : undefined }
}

export function mimeOf(name: string): string {
  const ext = path.extname(name).toLowerCase()
  return ({ '.mp4': 'video/mp4', '.webm': 'video/webm', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.vtt': 'text/vtt; charset=utf-8' } as Record<string, string>)[ext] ?? 'application/octet-stream'
}

/** The captions' cues as transcript lines (R3-40's neighbour: the transcript panel). */
export function parseVtt(text: string): { startMs: number; text: string }[] {
  const out: { startMs: number; text: string }[] = []
  for (const block of text.replace(/\r/g, '').split(/\n\n+/)) {
    const lines = block.split('\n')
    const at = lines.findIndex((l) => l.includes('-->'))
    if (at < 0) continue
    const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{3})/.exec(lines[at]!.trim())
    if (!m) continue
    const startMs = ((Number(m[1] ?? 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number(m[4])
    const body = lines.slice(at + 1).join(' ').replace(/<[^>]*>/g, '').trim()
    if (body) out.push({ startMs, text: body.slice(0, 2000) })
  }
  return out.slice(0, 5000)
}

/** The engage feature's calls to action, read defensively: any shape it writes, only http(s) links survive. */
export function ctasFrom(value: unknown): { label: string; url: string }[] {
  const root = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const list = [root['ctas'], root['cta'], root['buttons']].find(Array.isArray) as unknown[] | undefined
  const out: { label: string; url: string }[] = []
  for (const item of list ?? []) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const label = typeof o['label'] === 'string' ? o['label'] : typeof o['text'] === 'string' ? o['text'] : ''
    const url = typeof o['url'] === 'string' ? o['url'] : typeof o['href'] === 'string' ? o['href'] : ''
    try {
      const u = new URL(url)
      if ((u.protocol === 'https:' || u.protocol === 'http:') && label.trim()) out.push({ label: label.trim().slice(0, 60), url: u.toString() })
    } catch {
      // not a link
    }
  }
  return out.slice(0, 4)
}

export async function viewData(library: Library, rec: Recording, share: Share, branding: Branding, opts: { downloadsAllowed: boolean; views: number }): Promise<ViewData> {
  const dir = library.folder(rec.id)
  const media = await mediaFiles(library, rec)
  const captions = await readFile(path.join(dir, 'captions.vtt'), 'utf8').catch(() => '')
  const engage = await readFile(path.join(dir, 'engage.json'), 'utf8').then((t) => JSON.parse(t) as unknown, () => undefined)
  return {
    shareId: share.shareId,
    title: rec.title,
    summary: rec.summary,
    message: share.message,
    createdAt: rec.createdAt,
    durationMs: rec.durationMs,
    audioOnly: !rec.video && rec.tracks.length > 0,
    chapters: rec.chapters.map((c) => ({ title: c.title, startMs: c.startMs })),
    transcript: parseVtt(captions),
    ctas: ctasFrom(engage),
    speed: share.speed,
    download: share.download && opts.downloadsAllowed,
    views: share.showViews ? opts.views : null,
    hasProxy: Boolean(media.proxy),
    hasPoster: Boolean(media.poster),
    hasCaptions: captions.includes('-->'),
    brand: {
      accent: share.branding.accent || branding.accent,
      name: branding.name,
      logo: branding.logo,
      hideBranding: share.branding.hideBranding ?? branding.hideBranding,
    },
  }
}
