/**
 * What FormRec emails, built on src/mail (the transports):
 *
 *   invitations  a 'people' share, when it is made or when people are added: each new person gets an email with the
 *                share's animated GIF inline (the picture is a link to the page; width and height are set), the
 *                owner's note and a button. No GIF (no FFmpeg) falls back to the poster, then to no picture.
 *   notices      the email-style notices integrations/notices.ts builds (a one-time code, a notification, the digest)
 *                go to their `to` address directly. Webhooks keep getting the same events; they are an option, not the way.
 *
 * Every attempt is logged in <data>/mail/log.json (the last 30: when, to, subject, ok or the error) for Settings, Email.
 * Nothing here throws: a mail that cannot go never fails the share, the comment or the viewer's code.
 */
import { mkdir, stat } from 'node:fs/promises'
import { readBytes, readText } from '../../store/sealed.js'
import path from 'node:path'
import { mailStatus, sendMail, type MailAttachment } from '../../mail/index.js'
import { inlinePicture, renderCard, type MailCard } from '../../mail/templates.js'
import { atomicWrite } from '../../store/library.js'
import type { FeatureContext } from '../types.js'
import type { Recording } from '../../model/recording.js'
import type { Share } from '../share/model.js'
import { GIF, POSTER } from '../share/content.js'
import { makeGif } from '../share/media.js'
import { shareLinks } from '../share/origin.js'
import { runtimeFor } from '../share/runtime.js'

export interface LogEntry { at: string; to: string[]; subject: string; ok: boolean; via?: string; error?: string }

const LOG_MAX = 30
const GIF_MAX = 2.5 * 1024 * 1024
const queues = new Map<string, Promise<unknown>>()

function serial<T>(key: string, work: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).then(work, work)
  queues.set(key, next.catch(() => undefined))
  return next
}

const logFile = (dataDir: string) => path.join(dataDir, 'mail', 'log.json')

export async function readLog(dataDir: string): Promise<LogEntry[]> {
  try {
    const parsed: unknown = JSON.parse(await readText(logFile(dataDir)))
    return Array.isArray(parsed) ? (parsed as LogEntry[]) : []
  } catch {
    return []
  }
}

export function logSend(dataDir: string, entry: LogEntry): Promise<void> {
  return serial(`log:${dataDir}`, async () => {
    await mkdir(path.join(dataDir, 'mail'), { recursive: true, mode: 0o700 })
    await atomicWrite(logFile(dataDir), JSON.stringify([entry, ...(await readLog(dataDir))].slice(0, LOG_MAX), null, 2))
  })
}

/** Send and log; returns whether it went. */
export async function deliver(dataDir: string, message: Parameters<typeof sendMail>[1], now = new Date()): Promise<boolean> {
  try {
    const sent = await sendMail(dataDir, message)
    await logSend(dataDir, { at: now.toISOString(), to: message.to, subject: message.subject, ok: true, via: sent.via }).catch(() => undefined)
    return true
  } catch (error) {
    await logSend(dataDir, { at: now.toISOString(), to: message.to, subject: message.subject, ok: false, error: (error as Error).message.slice(0, 300) }).catch(() => undefined)
    return false
  }
}

// --- notices (a one-time code, a notification, the digest) ---

const NOTICE_EVENTS = new Set(['code', 'notification', 'digest'])

interface NoticeData {
  to?: unknown
  subject?: unknown
  text?: unknown
  code?: unknown
  expiresAt?: unknown
  recording?: { title?: unknown; link?: unknown }
}

/** The email for an email-style notice, or undefined when it has no address or text. */
export function noticeCard(event: string, data: NoticeData): { to: string; subject: string; card: MailCard } | undefined {
  if (!NOTICE_EVENTS.has(event) || typeof data.to !== 'string' || typeof data.subject !== 'string' || typeof data.text !== 'string') return undefined
  const link = typeof data.recording?.link === 'string' ? data.recording.link : undefined
  const paragraphs = data.text.split(/\n{2,}/).map((p) => p.trim()).filter((p) => p && p !== link)
  const code = typeof data.code === 'string' ? data.code : undefined
  const body = code ? paragraphs.filter((p) => !p.includes(code)) : paragraphs
  if (code) body.unshift(typeof data.recording?.title === 'string' ? `Use this one-time code to watch "${data.recording.title}".` : 'Use this one-time code.')
  if (code && typeof data.expiresAt === 'string') body.push(`It works until ${data.expiresAt.replace('T', ' ').replace(/\.\d+Z$/, ' UTC')} and only once.`)
  return {
    to: data.to,
    subject: data.subject,
    card: {
      preheader: body[0]?.slice(0, 90),
      heading: data.subject,
      paragraphs: body,
      ...(code ? { code } : {}),
      ...(link ? { button: { label: code ? 'Open the recording' : 'Open in FormREC', href: link } } : {}),
      footer: 'Sent by FormREC from the email account its owner connected.',
    },
  }
}

/** Email a notice built by integrations/notices.ts when mail is set up. Never throws. */
export async function emailNotice(dataDir: string, event: string, data: Record<string, unknown>): Promise<boolean> {
  try {
    const n = noticeCard(event, data as NoticeData)
    if (!n || !(await mailStatus(dataDir)).configured) return false
    const { html, text } = renderCard(n.card)
    return await deliver(dataDir, { to: [n.to], subject: n.subject, text, html })
  } catch {
    return false
  }
}

// --- invitations ---

const invitedFile = (dataDir: string) => path.join(dataDir, 'mail', 'invited.json')

async function readInvited(dataDir: string): Promise<Record<string, string[]>> {
  try {
    const parsed = JSON.parse(await readText(invitedFile(dataDir))) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, string[]>) : {}
  } catch {
    return {}
  }
}

async function exists(file: string): Promise<boolean> {
  return stat(file).then((s) => s.isFile() && s.size > 0, () => false)
}

/** The share's picture for the email: its GIF (made now when FFmpeg is there), else its poster. */
async function pictureFor(ctx: FeatureContext, rec: Recording, link: string): Promise<{ attachment: MailAttachment; image: NonNullable<MailCard['image']> } | undefined> {
  const dir = ctx.library.folder(rec.id)
  const gif = path.join(dir, GIF)
  if (!(await exists(gif))) await makeGif(ctx.library, rec).catch(() => undefined)
  if (await exists(gif)) {
    const data = await readBytes(gif)
    if (data.length <= GIF_MAX) {
      const picture = inlinePicture('gif', data, `preview-${rec.id.replace(/[^A-Za-z0-9]/g, '').slice(0, 24) || 'rec'}@formrec`, link, rec.title)
      if (picture) return picture
    }
  }
  const poster = path.join(dir, POSTER)
  if (await exists(poster)) return inlinePicture('jpeg', await readBytes(poster), `poster-${rec.id.replace(/[^A-Za-z0-9]/g, '').slice(0, 24) || 'rec'}@formrec`, link, rec.title)
  return undefined
}

/** The invitation card for one share (exported for tests of the layout). */
export function invitationCard(rec: Recording, share: Share, link: string, image?: MailCard['image']): MailCard {
  const paragraphs = [
    ...(share.message ? [share.message] : []),
    `You can watch "${rec.title}" in your browser. FormREC asks for your email address and sends a one-time code to it, so only the people it was shared with can watch.`,
  ]
  return {
    preheader: share.message || `"${rec.title}" was shared with you`,
    heading: `"${rec.title}" was shared with you`,
    paragraphs,
    ...(image ? { image } : {}),
    button: { label: 'Watch the recording', href: link },
    footer: 'Sent by FormREC from the email account its owner connected.',
  }
}

/**
 * Invite the people of a 'people' share who have not been invited yet. Returns how many emails went.
 * A share that is not a people share, or has no link yet (no listener, relay or tunnel), sends nothing.
 */
export function inviteShare(ctx: FeatureContext, rec: Recording, share: Share): Promise<number> {
  return serial(`invite:${ctx.dataDir}`, async () => {
    try {
      if (share.privacy !== 'people' || share.people.length === 0 || !(await mailStatus(ctx.dataDir)).configured) return 0
      const invited = await readInvited(ctx.dataDir)
      const todo = share.people.filter((p) => !(invited[share.shareId] ?? []).includes(p))
      if (todo.length === 0) return 0
      const link = (await shareLinks(ctx.library, rec.id, share, await runtimeFor(ctx).listenerInfo()))[0]
      if (!link) return 0
      const picture = await pictureFor(ctx, rec, link)
      const { html, text } = renderCard(invitationCard(rec, share, link, picture?.image))
      const done: string[] = []
      for (const person of todo) {
        const ok = await deliver(ctx.dataDir, { to: [person], subject: `"${rec.title}" was shared with you`, text, html, ...(picture ? { attachments: [picture.attachment] } : {}) }, ctx.now())
        if (ok) done.push(person)
      }
      if (done.length > 0) {
        await mkdir(path.join(ctx.dataDir, 'mail'), { recursive: true, mode: 0o700 })
        await atomicWrite(invitedFile(ctx.dataDir), JSON.stringify({ ...invited, [share.shareId]: [...(invited[share.shareId] ?? []), ...done] }, null, 2))
      }
      return done.length
    } catch {
      return 0
    }
  })
}
