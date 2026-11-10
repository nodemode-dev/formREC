/**
 * oEmbed answers for share links, after the oEmbed 1.0 specification (https://oembed.com/): the consumer asks
 * GET /oembed?url=&format=json|xml&maxwidth=&maxheight=, the provider answers a "video" with html, width and height
 * (section 2.3.4.2), thumbnail_url, thumbnail_width and thumbnail_height all or none (section 2.3.4), and honours
 * maxwidth and maxheight. XML is a root element "oembed" with one child per field, escaped PCDATA (section 2.3.2).
 * The same numbers feed the Open Graph video tags (https://ogp.me/), so Slack, Discord, Notion and Iframely read the
 * same player size from either route. No file here reads a recording: the listener passes the facts in.
 */
import { esc } from './page.js'

export const DEFAULT_WIDTH = 960
export const MIN_WIDTH = 200
export const MAX_WIDTH = 1920
export const POSTER_SIZE = { width: 1280, height: 720 }

export interface Player {
  width: number
  height: number
}

/** The aspect (width over height) of a recording's picture; 16:9 when it is not known. */
export function aspectOf(viewport: { width: number; height: number } | undefined): number {
  return viewport && viewport.width > 0 && viewport.height > 0 ? viewport.width / viewport.height : 16 / 9
}

function positive(value: string | null): number | undefined {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

/**
 * The player's size: DEFAULT_WIDTH wide unless maxwidth says less, shrunk further to fit maxheight, the aspect kept.
 * A provider must not exceed what the consumer asked for (section 2.2), so the bounds apply after the clamp and a
 * request below MIN_WIDTH still gets a player no larger than it asked for.
 */
export function playerSize(aspect: number, maxwidth: string | null, maxheight: string | null): Player {
  const mw = positive(maxwidth)
  const mh = positive(maxheight)
  let width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, mw ?? DEFAULT_WIDTH))
  if (mw !== undefined) width = Math.min(width, Math.max(1, Math.floor(mw)))
  let height = Math.round(width / aspect)
  if (mh !== undefined && height > mh) {
    height = Math.max(1, Math.floor(mh))
    width = Math.max(1, Math.round(height * aspect))
  }
  return { width, height }
}

export interface OembedInput {
  title: string
  origin: string
  shareId: string
  player: Player
  durationMs: number
  /** The poster's URL when previews are allowed and the recording has one. */
  poster?: string
}

export type OembedResponse = Record<string, string | number>

export function iframeHtml(src: string, title: string, player: Player): string {
  return `<iframe src="${esc(src)}" width="${player.width}" height="${player.height}" frameborder="0" allow="fullscreen; picture-in-picture" allowfullscreen title="${esc(title)}"></iframe>`
}

/** The thumbnail fitted inside maxwidth and maxheight, 16:9, as the spec asks (all three fields or none). */
function thumbnailSize(player: Player): Player {
  const width = Math.max(1, Math.floor(Math.min(POSTER_SIZE.width, player.width, (player.height * POSTER_SIZE.width) / POSTER_SIZE.height)))
  return { width, height: Math.max(1, Math.round((width * POSTER_SIZE.height) / POSTER_SIZE.width)) }
}

export function buildOembed(i: OembedInput): OembedResponse {
  const thumb = thumbnailSize(i.player)
  return {
    version: '1.0',
    type: 'video',
    provider_name: 'FormRec',
    provider_url: i.origin,
    title: i.title,
    width: i.player.width,
    height: i.player.height,
    html: iframeHtml(`${i.origin}/e/${i.shareId}`, i.title, i.player),
    ...(i.poster ? { thumbnail_url: i.poster, thumbnail_width: thumb.width, thumbnail_height: thumb.height } : {}),
    duration: Math.round(i.durationMs / 1000),
  }
}

/** Section 2.3.2: text/xml, root "oembed", one element per field, values escaped. */
export function oembedXml(data: OembedResponse): string {
  const rows = Object.entries(data).map(([key, value]) => `  <${key}>${esc(String(value))}</${key}>`)
  return `<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n<oembed>\n${rows.join('\n')}\n</oembed>\n`
}

export function oembedLinks(origin: string, pageUrl: string): { json: string; xml: string } {
  const target = encodeURIComponent(pageUrl)
  return { json: `${origin}/oembed?format=json&url=${target}`, xml: `${origin}/oembed?format=xml&url=${target}` }
}
