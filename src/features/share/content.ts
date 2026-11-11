/**
 * What a share page shows, built from a recording and its share: the text (title, summary, the owner's message),
 * chapters, the transcript (the transcripts feature's segments, else the captions' cues, and none when the owner hid
 * it from viewers), the calls to action (the engage feature's engage.json: enabled, accepted ones with their timing),
 * the player's defaults, and which of the recording's files are the picture, the captions and the poster.
 * Files are chosen here from the recording's own data and fixed names, never from a name a request gave.
 */
import { readdir } from 'node:fs/promises'
import { readText } from '../../store/sealed.js'
import path from 'node:path'
import { z } from 'zod'
import type { Recording } from '../../model/recording.js'
import type { Library } from '../../store/library.js'
import { readRenditions } from '../edit/renditions.js'
import { avatarView } from '../ai/avatar-view.js'
import type { AvatarView } from '../../../shared/avatar-logic.js'
import { readTranscript, transcriptHidden } from '../transcripts/store.js'
import { videoSettings } from '../workspace/video-settings.js'
import type { Branding, Share } from './model.js'

export interface ViewCta {
  id?: string
  label: string
  url: string
  /** As engage's CTAs: 'whole' recording, the last 3 s ('end'), or between startMs and endMs ('window'). */
  show: 'whole' | 'end' | 'window'
  startMs?: number
  endMs?: number
}

export interface ViewData {
  shareId: string
  title: string
  summary: string
  message: string
  createdAt: string
  /** When a re-record last made this recording a new version (src/wtdiff); the page then says "Updated on". */
  updatedAt?: string
  durationMs: number
  audioOnly: boolean
  chapters: { title: string; startMs: number }[]
  transcript: { startMs: number; text: string }[]
  ctas: ViewCta[]
  speed: number
  download: boolean
  views: number | null
  hasPoster: boolean
  hasCaptions: boolean
  /** The qualities the page can switch to, smallest first (none: the original only). */
  qualities: Quality[]
  brand: { accent: string; name: string; logo: boolean; hideBranding: boolean }
  /** The recording's AI avatar, drawn over the picture where the camera bubble would be (set by the listener, not by viewData). */
  avatar?: { look: string; shape: string }
  /** The keystrokes layer's place on the page, when the owner turned it on and the recording has keys (set by the listener). */
  keycast?: { position: string }
}

/** One quality a viewer can pick (the share renditions edit makes: share-<height>.mp4). */
export interface Quality {
  height: number
  width: number
  kbps: number
}

export const POSTER = 'share-poster.jpg'
export const GIF = 'share-preview.gif'
export const MP4 = 'share-download.mp4'
/**
 * The poster, first found wins (R3-27): edit's custom thumbnail, documents' poster (made on every save), then the one
 * share makes with FFmpeg.
 */
export const POSTERS = ['edit-thumb.png', 'documents-poster.png', POSTER] as const
/** Captions, first found wins: the transcripts feature's transcript.vtt, then the recording's own captions.vtt. */
export const CAPTIONS = ['transcript.vtt', 'captions.vtt'] as const

export interface MediaFiles {
  video?: string
  mime: string
  poster?: string
  gif?: string
  captions?: string
}

export async function mediaFiles(library: Library, rec: Recording): Promise<MediaFiles> {
  const dir = library.folder(rec.id)
  const names = await readdir(dir).catch(() => [] as string[])
  const main = rec.video ?? (rec.tracks.length === 0 ? 'video.webm' : rec.tracks.find((t) => t.kind === 'mic')?.file)
  const video = main && names.includes(main) ? main : undefined
  return {
    video,
    mime: video?.endsWith('.mp4') ? 'video/mp4' : 'video/webm',
    poster: POSTERS.find((n) => names.includes(n)),
    gif: names.includes(GIF) ? GIF : undefined,
    captions: CAPTIONS.find((n) => names.includes(n)),
  }
}

/** The renditions edit made for this recording, smallest first, each with its file name (R3-33). */
export async function renditionsOf(library: Library, id: string): Promise<(Quality & { name: string })[]> {
  const found = await readRenditions(library.folder(id))
  return (found?.renditions ?? []).map((r) => ({ name: r.name, height: r.height, width: r.width, kbps: r.kbps })).sort((a, b) => a.height - b.height)
}

/**
 * Which rendition answers video?q=<height>. No q: the highest at or below 720, else none (the original export).
 * A q: that exact height, else the highest below it, else the lowest there is. `original` (or no renditions) is none.
 */
export function pickRendition<T extends { height: number }>(list: readonly T[], q: number | 'original' | undefined): T | undefined {
  if (list.length === 0 || q === 'original') return undefined
  const sorted = [...list].sort((a, b) => a.height - b.height)
  if (q === undefined) return sorted.filter((r) => r.height <= 720).at(-1)
  return sorted.find((r) => r.height === q) ?? sorted.filter((r) => r.height <= q).at(-1) ?? sorted[0]
}

/** The q of a media request: a height, `original`, or undefined when absent or not understood. */
export function qualityParam(value: string | null): number | 'original' | undefined {
  if (value === 'original') return 'original'
  return value !== null && /^\d{3,4}$/.test(value) ? Number(value) : undefined
}

/**
 * The recording's AI avatar for its share page (ai feature, R2-45): what the client draws (`view`), what the first
 * frame of the page reserves and labels (`page`), and the file that carries the voice (the Opus track the voice-over
 * made, else ai-voice.wav). The share page plays the recording's picture file, which does not carry the voice-over, so the
 * layer plays the voice itself. The share renditions are made without the avatar and its voice (edit's `avatar: false`),
 * so the layer draws over every quality alike. Undefined when the avatar is off.
 */
export async function avatarFiles(library: Library, rec: Recording): Promise<AvatarFiles | undefined> {
  const dir = library.folder(rec.id)
  const names = await readdir(dir).catch(() => [] as string[])
  // On a relay the owner's computer already decided: share-avatar.json is what it computed (avatarPush below).
  if (names.includes(AVATAR_PUSHED)) return readPushedAvatar(path.join(dir, AVATAR_PUSHED))
  const view = await avatarView(library, rec)
  if (!view) return undefined
  const voice = rec.tracks.some((t) => t.id === 'ai-voice') && names.includes('track-ai-voice.webm') ? 'track-ai-voice.webm' : 'ai-voice.wav'
  return { view: { ...view, ownVoice: true }, page: { look: view.look, shape: view.shape }, voice }
}

export interface AvatarFiles { view: AvatarView; page: { look: string; shape: string }; voice: string }

/** The file a publish to a relay carries the avatar's view in; ai.json (every AI output) never leaves the computer. */
export const AVATAR_PUSHED = 'share-avatar.json'

const PushedAvatarSchema = z.object({
  share: z.literal(1),
  voice: z.string().regex(/^(track-ai-voice\.webm|ai-voice\.wav)$/),
  view: z.object({
    look: z.string().max(40),
    seed: z.number(),
    durationMs: z.number(),
    visemes: z.string().max(4_000_000),
    shape: z.string().max(40),
    box: z.object({ w: z.string().max(40), h: z.string().max(40), tx: z.string().max(40), ty: z.string().max(40) }),
    photo: z.boolean(),
    photoFile: z.string().regex(/^ai-avatar-photo\.(jpg|png|webp)$/).optional(),
    landmarks: z.custom<NonNullable<AvatarView['landmarks']>>((v) => typeof v === 'object' && v !== null).optional(),
    ownVoice: z.boolean(),
    inVideo: z.boolean().optional(),
  }),
})

async function readPushedAvatar(file: string): Promise<AvatarFiles | undefined> {
  try {
    const { view, voice } = PushedAvatarSchema.parse(JSON.parse(await readText(file)))
    return { view: view as AvatarView, page: { look: view.look, shape: view.shape }, voice }
  } catch {
    return undefined
  }
}

/**
 * What a relay needs of the avatar, from the owner's computer: share-avatar.json (the view avatarFiles built, so the
 * relay computes nothing from ai.json), the voice file and the photo file. Undefined when the page shows no avatar.
 */
export async function avatarPush(library: Library, rec: Recording): Promise<{ data: Buffer; files: string[] } | undefined> {
  const avatar = await avatarFiles(library, rec)
  if (!avatar) return undefined
  const data = Buffer.from(`${JSON.stringify({ share: 1, voice: avatar.voice, view: avatar.view })}\n`)
  return { data, files: [avatar.voice, ...(avatar.view.photoFile ? [avatar.view.photoFile] : [])] }
}

/** Whether a CTA is on screen at ms, by the owner player's rule (web/src/features/engage.ts). */
export function ctaVisible(c: Pick<ViewCta, 'show' | 'startMs' | 'endMs'>, ms: number, durationMs: number): boolean {
  if (c.show === 'end') return durationMs > 0 && ms >= durationMs - 3000
  if (c.show === 'window') return ms >= (c.startMs ?? 0) && ms < (c.endMs ?? 0)
  return true
}

export function mimeOf(name: string): string {
  const ext = path.extname(name).toLowerCase()
  return ({ '.mp4': 'video/mp4', '.webm': 'video/webm', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.wav': 'audio/wav', '.vtt': 'text/vtt; charset=utf-8' } as Record<string, string>)[ext] ?? 'application/octet-stream'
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

/**
 * The engage feature's calls to action, read defensively: only enabled, accepted (not 'suggested') ones with http(s)
 * links, with their timing (R3-43). Engage keeps at most 20.
 */
export function ctasFrom(value: unknown): ViewCta[] {
  const root = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const list = [root['ctas'], root['cta'], root['buttons']].find(Array.isArray) as unknown[] | undefined
  const out: ViewCta[] = []
  const ms = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined)
  for (const item of list ?? []) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    if (o['enabled'] === false || o['source'] === 'suggested') continue
    const label = typeof o['label'] === 'string' ? o['label'] : typeof o['text'] === 'string' ? o['text'] : ''
    const url = typeof o['url'] === 'string' ? o['url'] : typeof o['href'] === 'string' ? o['href'] : ''
    const show = o['show'] === 'end' || o['show'] === 'window' ? o['show'] : 'whole'
    const id = typeof o['id'] === 'string' && /^[A-Za-z0-9_-]{1,41}$/.test(o['id']) ? o['id'] : undefined
    try {
      const u = new URL(url)
      if (!((u.protocol === 'https:' || u.protocol === 'http:') && label.trim())) continue
      const cta: ViewCta = { label: label.trim().slice(0, 60), url: u.toString(), show }
      if (id) cta.id = id
      if (show === 'window') {
        cta.startMs = ms(o['startMs']) ?? 0
        cta.endMs = ms(o['endMs']) ?? 0
      }
      out.push(cta)
    } catch {
      // not a link
    }
  }
  return out.slice(0, 20)
}

export async function viewData(library: Library, rec: Recording, share: Share, branding: Branding, opts: { downloadsAllowed: boolean; views: number }): Promise<ViewData> {
  const dir = library.folder(rec.id)
  const media = await mediaFiles(library, rec)
  const own = await videoSettings(library, rec.id)
  // "Show to viewers" off in the transcripts feature hides the transcript panel; captions stay, because they are how
  // a viewer who cannot hear follows the video (Loom keeps captions when the transcript is hidden too).
  const hidden = await transcriptHidden(library, rec.id).catch(() => false)
  const captions = !media.captions ? '' : await readText(path.join(dir, media.captions)).catch(() => '')
  const segments = hidden ? [] : ((await readTranscript(library, rec.id).catch(() => undefined))?.segments ?? [])
  const transcript = hidden
    ? []
    : segments.length > 0
      ? segments.filter((s) => s.text.trim() !== '').slice(0, 5000).map((s) => ({ startMs: Math.round(s.startMs), text: s.text.trim().slice(0, 2000) }))
      : parseVtt(captions)
  const engage = await readText(path.join(dir, 'engage.json')).then((t) => JSON.parse(t) as unknown, () => undefined)
  return {
    shareId: share.shareId,
    title: rec.title,
    summary: rec.summary,
    message: share.message,
    createdAt: rec.createdAt,
    ...(rec.updatedAt ? { updatedAt: rec.updatedAt } : {}),
    durationMs: rec.durationMs,
    audioOnly: !rec.video && rec.tracks.length > 0,
    chapters: rec.chapters.map((c) => ({ title: c.title, startMs: c.startMs })),
    transcript,
    ctas: ctasFrom(engage),
    speed: own.speed,
    download: own.download && opts.downloadsAllowed,
    views: own.viewCounts ? opts.views : null,
    hasPoster: Boolean(media.poster),
    hasCaptions: captions.includes('-->'),
    qualities: (await renditionsOf(library, rec.id)).map(({ height, width, kbps }) => ({ height, width, kbps })),
    brand: own.brandedPlayer
      ? {
        accent: share.branding.accent || branding.accent,
        name: branding.name,
        logo: branding.logo,
        hideBranding: share.branding.hideBranding ?? branding.hideBranding,
      }
      : { accent: '', name: '', logo: false, hideBranding: false },
  }
}
