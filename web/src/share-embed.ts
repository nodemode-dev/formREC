/**
 * A small embed helper for pages that show FormRec share links (R3-21), served by the share listener at
 * /s/share-embed.js and usable on any page: <script type="module" src="https://<address>:<port>/s/share-embed.js">.
 *   FormRecEmbed.oembed(url)        the listener's oEmbed answer for a share link
 *   FormRecEmbed.linkReplace(sel)   turn links to /v/<shareId> inside sel into players
 *   FormRecEmbed.embedUrl(url, opt) the /e/ player URL with autoplay, t, muted, hide_title, speed, hide_speed
 * Players are built with DOM calls (never from HTML text).
 */
const SHARE = /^\/(?:v|e)\/([A-Za-z0-9_-]{22})$/

export interface EmbedOptions { autoplay?: boolean; t?: string; muted?: boolean; hideTitle?: boolean; speed?: number; hideSpeed?: boolean }

export function embedUrl(link: string, o: EmbedOptions = {}): string | undefined {
  let u: URL
  try {
    u = new URL(link)
  } catch {
    return undefined
  }
  const m = SHARE.exec(u.pathname)
  if (!m || (u.protocol !== 'https:' && u.protocol !== 'http:')) return undefined
  const out = new URL(`/e/${m[1]}`, u.origin)
  if (o.autoplay) out.searchParams.set('autoplay', '1')
  if (o.t) out.searchParams.set('t', o.t)
  else if (u.searchParams.get('t')) out.searchParams.set('t', u.searchParams.get('t')!)
  if (o.muted) out.searchParams.set('muted', '1')
  if (o.hideTitle) out.searchParams.set('hide_title', '1')
  if (o.speed) out.searchParams.set('speed', String(o.speed))
  if (o.hideSpeed) out.searchParams.set('hide_speed', '1')
  return out.toString()
}

export async function oembed(link: string): Promise<unknown> {
  const u = new URL(link)
  const res = await fetch(new URL(`/oembed?format=json&url=${encodeURIComponent(link)}`, u.origin))
  if (!res.ok) throw new Error(`oEmbed answered ${res.status}`)
  return res.json()
}

export function linkReplace(selector: string, o: EmbedOptions = {}): number {
  let n = 0
  for (const a of document.querySelectorAll<HTMLAnchorElement>(`${selector} a[href]`)) {
    const src = embedUrl(a.href, o)
    if (!src) continue
    const box = document.createElement('div')
    box.style.position = 'relative'
    box.style.aspectRatio = '16 / 9'
    const frame = document.createElement('iframe')
    frame.src = src
    frame.title = a.textContent ?? 'FormRec recording'
    frame.allow = 'fullscreen; picture-in-picture'
    frame.style.position = 'absolute'
    frame.style.inset = '0'
    frame.style.width = '100%'
    frame.style.height = '100%'
    frame.style.border = '0'
    box.append(frame)
    a.replaceWith(box)
    n += 1
  }
  return n
}

const api = { embedUrl, oembed, linkReplace }
;(globalThis as unknown as { FormRecEmbed?: typeof api }).FormRecEmbed = api
