/**
 * Builds an RFC 5322 / MIME message as bytes with CRLF line ends, for the SMTP client and the Gmail API (which takes
 * the same message base64url encoded). Pure functions; nothing here touches the network.
 *
 *   headers      From, To, Subject, Date, Message-ID, MIME-Version; every non-ASCII word is an RFC 2047 encoded word
 *                (B encoding, at most 75 characters each, never splitting a UTF-8 character); long headers are folded
 *   structure    text only                         text/plain
 *                text and html                     multipart/alternative [text/plain, text/html]
 *                + inline images (a cid)           the html becomes multipart/related [text/html, image/* with Content-ID]
 *                + attachments (no cid)            everything is wrapped in multipart/mixed
 *   encoding     text parts are quoted-printable (lines of at most 76 characters), binary parts base64 in 76 columns,
 *                so no line is ever longer than SMTP's 998 and a line never starts with a bare dot unquoted
 *   file names   ASCII ones as a quoted string, others as RFC 2231 `filename*=UTF-8''...`
 */
import { randomBytes } from 'node:crypto'

export interface MailAttachment {
  filename: string
  contentType: string
  content: Buffer
  /** Content-ID without the angle brackets; with it the part is inline and the html refers to it as cid:<cid>. */
  cid?: string
}

export interface MailMessage {
  to: string[]
  subject: string
  text: string
  html?: string
  attachments?: MailAttachment[]
}

export interface BuiltMessage {
  /** The Message-ID without angle brackets. */
  id: string
  /** The whole message, CRLF line ends, ending with CRLF. */
  data: Buffer
}

export class MailFormatError extends Error {}

const CRLF = '\r\n'
const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/

/** The bare address of "Name <addr>" or "addr"; throws when it is not a plain ASCII address. */
export function addressOf(value: string): string {
  const m = /<([^<>]*)>\s*$/.exec(value)
  const address = (m ? m[1]! : value).trim()
  if (!ADDRESS.test(address) || address.length > 254) throw new MailFormatError(`not an email address: ${value.replace(/[\r\n]/g, ' ').slice(0, 80)}`)
  return address
}

/** The display name of "Name <addr>", or ''. */
export function nameOf(value: string): string {
  const m = /^(.*)<[^<>]*>\s*$/.exec(value)
  return m ? m[1]!.trim().replace(/^"(.*)"$/, '$1') : ''
}

/** RFC 2047 B encoded words for a header value, joined by folding whitespace; ASCII text without specials is left as is. */
export function encodeWords(value: string): string {
  const clean = value.replace(/[\r\n]+/g, ' ')
  if (/^[\x20-\x7e]*$/.test(clean)) return clean
  const words: string[] = []
  let current = ''
  // 45 bytes of UTF-8 make 60 base64 characters; with =?UTF-8?B?...?= that is 72, inside the 75 limit.
  for (const ch of clean) {
    if (Buffer.byteLength(current + ch) > 45) {
      words.push(current)
      current = ''
    }
    current += ch
  }
  if (current) words.push(current)
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join(`${CRLF} `)
}

/** "Name <addr>" with the name as an encoded word or a quoted string. */
export function formatAddress(value: string): string {
  const address = addressOf(value)
  const name = nameOf(value)
  if (!name) return address
  if (/^[\x20-\x7e]*$/.test(name)) return /^[A-Za-z0-9 ]+$/.test(name) ? `${name} <${address}>` : `"${name.replace(/(["\\])/g, '\\$1')}" <${address}>`
  return `${encodeWords(name)} <${address}>`
}

/** Fold a header at spaces so no line is over 78 characters (an encoded word is never split). */
export function fold(name: string, value: string): string {
  const lines: string[] = []
  let line = `${name}:`
  for (const token of value.replace(/\r\n /g, ' ').split(' ').filter(Boolean)) {
    if (line.length + 1 + token.length > 78) {
      // A fold right after the field name is allowed (RFC 5322 3.2.2), so a long first word still fits.
      lines.push(line)
      line = ` ${token}`
    } else {
      line += ` ${token}`
    }
  }
  lines.push(line)
  return lines.join(CRLF)
}

/** Quoted-printable (RFC 2045) of text, CRLF line ends, soft breaks so lines are at most 76 characters. */
export function quotedPrintable(input: string): string {
  const bytes = Buffer.from(input.replace(/\r\n|\r|\n/g, '\n'), 'utf8')
  const out: string[] = []
  let line = ''
  const emit = (chunk: string) => {
    if (line.length + chunk.length > 75) {
      out.push(`${line}=`)
      line = ''
    }
    line += chunk
  }
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!
    if (b === 0x0a) {
      // trailing whitespace before a line end must be encoded
      if (line.endsWith(' ') || line.endsWith('\t')) {
        const last = line.slice(-1)
        line = line.slice(0, -1)
        emit(`=${last.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)
      }
      out.push(line)
      line = ''
      continue
    }
    const plain = (b >= 33 && b <= 126 && b !== 61) || b === 32 || b === 9
    emit(plain ? String.fromCharCode(b) : `=${b.toString(16).toUpperCase().padStart(2, '0')}`)
  }
  out.push(line)
  return out.join(CRLF)
}

/** Base64 in lines of 76 characters. */
export function base64Lines(data: Buffer): string {
  const b64 = data.toString('base64')
  const lines: string[] = []
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76))
  return lines.join(CRLF)
}

function boundary(): string {
  return `=_formrec_${randomBytes(12).toString('hex')}`
}

function headerParam(name: string, value: string): string {
  const safe = value.replace(/[\r\n]/g, ' ')
  if (/^[\x20-\x7e]*$/.test(safe)) return `${name}="${safe.replace(/(["\\])/g, '\\$1')}"`
  return `${name}*=UTF-8''${[...Buffer.from(safe, 'utf8')].map((b) => (/[A-Za-z0-9!#$&+.^_`|~-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`)).join('')}`
}

interface Part {
  headers: string[]
  body: string
}

function render(part: Part): string {
  return `${part.headers.join(CRLF)}${CRLF}${CRLF}${part.body}`
}

function multipart(subtype: string, parts: Part[]): Part {
  const b = boundary()
  const body = parts.map((p) => `--${b}${CRLF}${render(p)}`).join(CRLF) + `${CRLF}--${b}--`
  return { headers: [`Content-Type: multipart/${subtype};${CRLF} boundary="${b}"`], body }
}

function textPart(type: 'plain' | 'html', content: string): Part {
  return { headers: [`Content-Type: text/${type}; charset=UTF-8`, 'Content-Transfer-Encoding: quoted-printable'], body: quotedPrintable(content) }
}

function fileType(value: string): string {
  const t = value.replace(/[\r\n;"\s]/g, '')
  return /^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/.test(t) ? t : 'application/octet-stream'
}

function filePart(a: MailAttachment): Part {
  const type = fileType(a.contentType)
  const headers = [`Content-Type: ${type};${CRLF} ${headerParam('name', a.filename)}`, 'Content-Transfer-Encoding: base64']
  if (a.cid) {
    if (!/^[A-Za-z0-9._@+-]{1,200}$/.test(a.cid)) throw new MailFormatError('a Content-ID may hold only letters, digits and . _ @ + -')
    headers.push(`Content-ID: <${a.cid}>`, `Content-Disposition: inline;${CRLF} ${headerParam('filename', a.filename)}`)
  } else {
    headers.push(`Content-Disposition: attachment;${CRLF} ${headerParam('filename', a.filename)}`)
  }
  return { headers, body: base64Lines(a.content) }
}

/** The message's body part (no top-level addressing headers). */
export function bodyPart(message: Pick<MailMessage, 'text' | 'html' | 'attachments'>): Part {
  const files = message.attachments ?? []
  const inline = files.filter((a) => a.cid)
  const attached = files.filter((a) => !a.cid)
  let main: Part = textPart('plain', message.text)
  if (message.html !== undefined) {
    const html = inline.length > 0 ? multipart('related', [textPart('html', message.html), ...inline.map(filePart)]) : textPart('html', message.html)
    main = multipart('alternative', [textPart('plain', message.text), html])
  } else if (inline.length > 0) {
    main = multipart('mixed', [main, ...inline.map(filePart)])
  }
  return attached.length > 0 ? multipart('mixed', [main, ...attached.map(filePart)]) : main
}

export interface BuildOptions {
  /** "Name <addr>" or "addr". Left out of the headers when undefined (the Gmail API fills in the account's own). */
  from?: string
  now?: Date
  /** Domain for the Message-ID. */
  domain?: string
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** RFC 5322 date in UTC: "Tue, 10 Nov 2026 09:30:00 +0000". */
export function rfc5322Date(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${DAYS[d.getUTCDay()]}, ${p(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`
}

export function buildMessage(message: MailMessage, opts: BuildOptions = {}): BuiltMessage {
  if (message.to.length === 0) throw new MailFormatError('a message needs at least one recipient')
  if (message.to.length > 100) throw new MailFormatError('at most 100 recipients')
  const domain = (opts.domain && /^[A-Za-z0-9.-]+$/.test(opts.domain) ? opts.domain : 'formrec.local').toLowerCase()
  const id = `${Date.now().toString(36)}.${randomBytes(12).toString('hex')}@${domain}`
  const body = bodyPart(message)
  const top = [
    ...(opts.from ? [fold('From', formatAddress(opts.from))] : []),
    fold('To', message.to.map(formatAddress).join(', ')),
    fold('Subject', encodeWords(message.subject)),
    `Date: ${rfc5322Date(opts.now ?? new Date())}`,
    `Message-ID: <${id}>`,
    'MIME-Version: 1.0',
    ...body.headers,
  ]
  const text = `${top.join(CRLF)}${CRLF}${CRLF}${body.body}${CRLF}`
  return { id, data: Buffer.from(text, 'latin1') }
}
