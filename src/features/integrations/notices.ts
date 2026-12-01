/**
 * What other features announce, turned into outgoing webhook events (webhooks.ts), so a webhook hears more than
 * `saved`:
 *
 *   share   saveShare, a new share          -> shared        { recording, share: { shareId, privacy, expiresAt } }
 *   share   a view event on a share page    -> viewed        { recording, viewer, shareId, visit }
 *   share   a one-time code asked for       -> code          an email-style notice to the viewer with the code
 *   engage  a comment, reply or mention     -> commented     { recording, comment: { id, kind, title, body, atMs } }
 *   engage  any notification but the digest -> notification  an email-style notice to the person it is for
 *   engage  the daily digest (when "send")  -> digest        an email-style notice to the owner
 *
 * An email-style notice is { to, subject, text } plus the facts it was made from. When the person set up email
 * (Settings, Email: their SMTP, Gmail or Outlook) index.ts `fire` also emails it straight to `to` (mail/send.ts
 * emailNotice); a webhook to a mail step (Zapier, Make, n8n, a small script) still gets it, as an option. `to` is left
 * out when the address is not known (the owner set no email in Settings, Notifications), and then nothing is emailed.
 *
 * Events are heard only from this app's own data folder and only while the app runs (index.ts start); a share saved
 * by the separate MCP process fires nothing.
 */
import type { FeatureContext } from '../types.js'
import type { Recording } from '../../model/recording.js'
import type { WebhookEvent } from './connections.js'
import { engageStore } from '../engage/index.js'
import { OWNER_ID } from '../engage/store.js'
import type { Notification } from '../engage/model.js'
import type { DigestValue } from '../engage/store.js'
import { digestText } from '../engage/hub.js'
import { findShare, shareNews } from '../share/store.js'
import type { Share, ShareEvent } from '../share/model.js'
import { runtimeFor } from '../share/runtime.js'
import type { PendingCode } from '../share/access.js'

export type Fire = (event: Exclude<WebhookEvent, 'test' | 'saved'>, data: Record<string, unknown>) => void
/** The recording as webhooks carry it: id, title and link (subject.ts). */
export type Describe = (rec: Recording) => Promise<{ id: string; title: string; link: string }>

const COMMENT_KINDS = new Set(['comment', 'reply', 'mention'])

async function recordingOf(ctx: FeatureContext, id: string | undefined): Promise<Recording | undefined> {
  if (!id) return undefined
  try {
    return await ctx.library.get(id)
  } catch {
    return undefined
  }
}

/** Start listening; returns the function that stops. */
export function subscribe(ctx: FeatureContext, fire: Fire, describe: Describe): () => void {
  const store = engageStore(ctx)
  const access = runtimeFor(ctx).access
  const run = (work: () => Promise<void>) => { void work().catch(() => undefined) }
  const about = async (id: string | undefined) => {
    const rec = await recordingOf(ctx, id)
    return rec ? await describe(rec) : undefined
  }
  const emailOf = async (personId: string): Promise<string | undefined> => {
    if (personId === OWNER_ID) return (await store.settings()).ownerEmail
    return (await store.people()).find((p) => p.id === personId)?.email
  }

  const onShared = (dataDir: string, recordingId: string, share: Share, created: boolean) => {
    if (dataDir !== ctx.dataDir || !created) return
    run(async () => {
      const recording = await about(recordingId)
      if (recording) fire('shared', { recording, share: { shareId: share.shareId, privacy: share.privacy, expiresAt: share.expiresAt } })
    })
  }
  const onShareEvent = (dataDir: string, recordingId: string, event: ShareEvent) => {
    if (dataDir !== ctx.dataDir || event.type !== 'view') return
    run(async () => {
      const recording = await about(recordingId)
      if (recording) fire('viewed', { recording, viewer: event.email ?? 'someone', shareId: event.shareId, visit: event.visit, at: event.ts })
    })
  }
  const onCode = (code: PendingCode) => {
    run(async () => {
      const found = await findShare(ctx.library, code.shareId)
      const recording = await about(found?.recordingId)
      const expiresAt = new Date(code.until).toISOString()
      fire('code', {
        to: code.email,
        subject: recording ? `Your code to watch "${recording.title}"` : 'Your FormREC code',
        text: `Your one-time code is ${code.code}. It works until ${expiresAt}.${recording ? `\n\n${recording.link}` : ''}`,
        code: code.code, expiresAt, shareId: code.shareId, ...(recording ? { recording } : {}),
      })
    })
  }
  const onNotification = (n: Notification) => {
    if (n.kind === 'digest') return
    run(async () => {
      const recording = await about(n.recordingId)
      if (COMMENT_KINDS.has(n.kind) && recording) {
        fire('commented', { recording, comment: { id: n.commentId, kind: n.kind, title: n.title, body: n.body, atMs: n.atMs } })
      }
      const to = await emailOf(n.to)
      fire('notification', {
        ...(to ? { to } : {}),
        subject: n.title,
        text: `${n.body}${n.snippet ? `\n\n"${n.snippet}"` : ''}${recording ? `\n\n${recording.link}` : ''}`,
        kind: n.kind, at: n.at, ...(recording ? { recording } : {}),
      })
    })
  }
  const onDigest = (d: DigestValue) => {
    run(async () => {
      const to = (await store.settings()).ownerEmail
      const lines = d.recordings.map((r) => `- ${r.title}: ${r.views} ${r.views === 1 ? 'view' : 'views'}, ${r.comments} ${r.comments === 1 ? 'comment' : 'comments'}`)
      fire('digest', { ...(to ? { to } : {}), subject: 'Your FormREC daily digest', text: [digestText(d), '', ...lines].join('\n').trim(), digest: d })
    })
  }

  shareNews.on('shared', onShared)
  shareNews.on('event', onShareEvent)
  access.events.on('code', onCode)
  store.events.on('notification', onNotification)
  store.events.on('digest', onDigest)
  return () => {
    shareNews.off('shared', onShared)
    shareNews.off('event', onShareEvent)
    access.events.off('code', onCode)
    store.events.off('notification', onNotification)
    store.events.off('digest', onDigest)
  }
}
