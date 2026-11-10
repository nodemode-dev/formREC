/**
 * The HTML and plain text of FormRec's emails. Layout is nested tables with inline styles (what Gmail, Outlook's Word
 * engine and Apple Mail all draw the same): a 600 pixel centred column on a grey page, a hidden preheader, an optional
 * picture that is a link (width and height attributes set, so nothing shifts as it loads), text paragraphs, and a
 * button made of a table cell with a background colour (the "bulletproof button" Outlook honours). Every text is
 * escaped. The only image is the one the caller attaches inline (cid:); nothing is fetched from anywhere.
 */
import type { MailAttachment } from './mime.js'

export interface MailCard {
  /** Shown in the inbox list after the subject, not in the body. */
  preheader?: string
  heading: string
  paragraphs: string[]
  /** A big number or code shown in its own box (a one-time code). */
  code?: string
  button?: { label: string; href: string }
  /** An inline picture linked to `href`; `cid` names the attachment that holds it. */
  image?: { cid: string; href: string; alt: string; width: number; height: number }
  /** Small print under the card. */
  footer?: string
}

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

/** Only http(s) links go into the email. */
function safeHref(href: string): string {
  try {
    const u = new URL(href)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : '#'
  } catch {
    return '#'
  }
}

const FONT = "font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif"

export function renderHtml(card: MailCard): string {
  const pre = card.preheader
    ? `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all">${esc(card.preheader)}</div>`
    : ''
  const img = card.image
    ? `<tr><td align="center" style="padding:0 32px 24px 32px"><a href="${esc(safeHref(card.image.href))}" target="_blank" style="text-decoration:none"><img src="cid:${esc(card.image.cid)}" width="${card.image.width}" height="${card.image.height}" alt="${esc(card.image.alt)}" style="display:block;border:0;outline:none;text-decoration:none;width:${card.image.width}px;max-width:100%;height:auto;border-radius:8px"></a></td></tr>`
    : ''
  const paragraphs = card.paragraphs
    .map((p) => `<tr><td style="padding:0 32px 16px 32px;${FONT};font-size:15px;line-height:22px;color:#3f3f46">${esc(p).replace(/\n/g, '<br>')}</td></tr>`)
    .join('')
  const code = card.code
    ? `<tr><td align="center" style="padding:4px 32px 24px 32px"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#f4f4f5" style="padding:14px 28px;border-radius:8px;${FONT};font-size:32px;line-height:36px;letter-spacing:8px;font-weight:700;color:#18181b">${esc(card.code)}</td></tr></table></td></tr>`
    : ''
  const button = card.button
    ? `<tr><td align="center" style="padding:4px 32px 28px 32px"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#f97316" style="border-radius:8px"><a href="${esc(safeHref(card.button.href))}" target="_blank" style="display:inline-block;padding:12px 28px;${FONT};font-size:15px;font-weight:600;line-height:20px;color:#ffffff;text-decoration:none;border-radius:8px">${esc(card.button.label)}</a></td></tr></table></td></tr>`
    : ''
  const footer = card.footer
    ? `<tr><td align="center" style="padding:16px 32px 0 32px;${FONT};font-size:12px;line-height:18px;color:#71717a">${esc(card.footer).replace(/\n/g, '<br>')}</td></tr>`
    : ''
  return `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${esc(card.heading)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f4f5">
${pre}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f4f4f5" style="background-color:#f4f4f5">
<tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="width:600px;max-width:100%;background-color:#ffffff;border-radius:12px">
<tr><td style="padding:32px 32px 16px 32px;${FONT};font-size:22px;line-height:28px;font-weight:700;color:#18181b">${esc(card.heading)}</td></tr>
${paragraphs}${code}${img}${button}
</table>
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:100%">${footer}</table>
</td></tr>
</table>
</body>
</html>
`
}

export function renderText(card: MailCard): string {
  return [
    card.heading,
    '',
    ...card.paragraphs.flatMap((p) => [p, '']),
    ...(card.code ? [card.code, ''] : []),
    ...(card.image ? [`${card.image.alt}: ${card.image.href}`, ''] : []),
    ...(card.button ? [`${card.button.label}: ${card.button.href}`, ''] : []),
    ...(card.footer ? ['--', card.footer] : []),
  ].join('\n').trimEnd() + '\n'
}

export function renderCard(card: MailCard): { html: string; text: string } {
  return { html: renderHtml(card), text: renderText(card) }
}

/** Width and height of a GIF (its logical screen), or undefined when the bytes are not a GIF. */
export function gifSize(data: Buffer): { width: number; height: number } | undefined {
  if (data.length < 10 || !/^GIF8[79]a$/.test(data.subarray(0, 6).toString('latin1'))) return undefined
  return { width: data.readUInt16LE(6), height: data.readUInt16LE(8) }
}

/** Width and height of a JPEG, from its first start-of-frame marker. */
export function jpegSize(data: Buffer): { width: number; height: number } | undefined {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return undefined
  let i = 2
  while (i + 9 < data.length) {
    if (data[i] !== 0xff) return undefined
    const marker = data[i + 1]!
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: data.readUInt16BE(i + 5), width: data.readUInt16BE(i + 7) }
    }
    i += 2 + data.readUInt16BE(i + 2)
  }
  return undefined
}

/** An inline picture as an attachment and the card image that shows it, scaled to at most `maxWidth`. */
export function inlinePicture(kind: 'gif' | 'jpeg', content: Buffer, cid: string, href: string, alt: string, maxWidth = 480): { attachment: MailAttachment; image: NonNullable<MailCard['image']> } | undefined {
  const size = kind === 'gif' ? gifSize(content) : jpegSize(content)
  if (!size || size.width === 0 || size.height === 0) return undefined
  const width = Math.min(size.width, maxWidth)
  return {
    attachment: { filename: kind === 'gif' ? 'preview.gif' : 'poster.jpg', contentType: kind === 'gif' ? 'image/gif' : 'image/jpeg', content, cid },
    image: { cid, href, alt, width, height: Math.round((size.height * width) / size.width) },
  }
}
