/**
 * The engage feature's formats. Per recording: <data>/recordings/<id>/engage.json (EngageSchema): comments with threads,
 * mentions, timestamps and a resolved state, reactions, call-to-action buttons, tasks, followers and the recording's own
 * switches. Per library: <data>/engage/*.json (people, notifications, settings, history, activity, requests, plays).
 * Everything here is untrusted input from viewers and agents and is parsed with zod before it is stored.
 */
import { z } from 'zod'

export const FEATURE_ID = 'engage'

/** Reaction kinds. No emoji anywhere: each kind is drawn as an inline SVG glyph (web/src/engage-widgets.ts). */
export const REACTION_KINDS = ['like', 'love', 'laugh', 'wow', 'clap', 'idea'] as const
export type ReactionKind = (typeof REACTION_KINDS)[number]

const Id = z.string().regex(/^[a-z0-9][a-z0-9-]{2,40}$/)
const Ms = z.number().int().min(0).max(24 * 60 * 60 * 1000)
const Iso = z.string().min(10).max(40)
const Name = z.string().trim().min(1).max(80)
const Email = z.string().trim().toLowerCase().email().max(200)

/** Only http(s) links are stored, so nothing else can ever be rendered as a link. */
export const HttpUrl = z.string().trim().max(2000).refine((value) => {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}, 'must be an http(s) URL')

export const ReplyMediaSchema = z.object({
  file: z.string().regex(/^engage-reply-[a-z0-9]{6,24}\.webm$/),
  kind: z.enum(['camera', 'screen']),
  durationMs: Ms,
  bytes: z.number().int().min(0),
})

export const CommentSchema = z.object({
  id: Id,
  parentId: Id.optional(),
  authorId: Id,
  authorName: Name,
  text: z.string().max(4000),
  /** Where on the timeline it was left; absent for a comment on the whole recording. */
  atMs: Ms.optional(),
  createdAt: Iso,
  editedAt: Iso.optional(),
  /** Person ids named with @ in the text. */
  mentions: z.array(Id).max(20).default([]),
  resolved: z.boolean().default(false),
  resolvedAt: Iso.optional(),
  resolvedBy: Id.optional(),
  /** A recorded reply (camera or screen) attached to this comment. */
  reply: ReplyMediaSchema.optional(),
})

export const ReactionSchema = z.object({
  id: Id,
  kind: z.enum(REACTION_KINDS),
  atMs: Ms,
  authorId: Id,
  authorName: Name,
  createdAt: Iso,
})

export const CTA_STYLES = ['primary', 'secondary', 'outline'] as const
export const CtaSchema = z.object({
  id: Id,
  label: z.string().trim().min(1).max(60),
  url: HttpUrl,
  /** 'whole': pinned for the whole recording; 'end': shown when it ends; 'window': between startMs and endMs. */
  show: z.enum(['whole', 'end', 'window']).default('whole'),
  startMs: Ms.optional(),
  endMs: Ms.optional(),
  style: z.enum(CTA_STYLES).default('primary'),
  /** 'suggested' came from the pages visited while recording (R2-43, R3-44) and is not shown until accepted. */
  source: z.enum(['manual', 'suggested']).default('manual'),
  enabled: z.boolean().default(true),
})

export const TaskSchema = z.object({
  id: Id,
  text: z.string().trim().min(1).max(400),
  atMs: Ms.optional(),
  done: z.boolean().default(false),
  doneAt: Iso.optional(),
  doneBy: Id.optional(),
  createdAt: Iso,
  createdBy: Id,
})

export const RecordingSwitchesSchema = z.object({
  comments: z.boolean().default(true),
  reactions: z.boolean().default(true),
  replies: z.boolean().default(true),
  /** Viewers see how often the recording was watched (R3-53). */
  showViewCount: z.boolean().default(false),
  /** Notify the owner of new comments on this recording (per recording, R3-58). */
  notifyComments: z.boolean().default(true),
})

export const EngageSchema = z.object({
  engage: z.literal(1).default(1),
  comments: z.array(CommentSchema).max(5000).default([]),
  reactions: z.array(ReactionSchema).max(20000).default([]),
  ctas: z.array(CtaSchema).max(20).default([]),
  tasks: z.array(TaskSchema).max(200).default([]),
  follows: z.array(z.object({ personId: Id, since: Iso })).max(500).default([]),
  switches: RecordingSwitchesSchema.prefault({}),
})
export type Engage = z.infer<typeof EngageSchema>
export type Comment = z.infer<typeof CommentSchema>
export type Reaction = z.infer<typeof ReactionSchema>
export type Cta = z.infer<typeof CtaSchema>
export type Task = z.infer<typeof TaskSchema>

export const PersonSchema = z.object({
  id: Id,
  name: Name,
  email: Email.optional(),
  kind: z.enum(['owner', 'viewer']),
  firstSeen: Iso,
  lastSeen: Iso,
})
export type Person = z.infer<typeof PersonSchema>
export const PeopleSchema = z.object({ people: z.array(PersonSchema).max(5000).default([]) })

export const NOTIFY_KINDS = ['first-view', 'comment', 'mention', 'reply', 'reaction', 'task', 'cta-click', 'request', 'digest'] as const
export type NotifyKind = (typeof NOTIFY_KINDS)[number]
export const NotificationSchema = z.object({
  id: Id,
  kind: z.enum(NOTIFY_KINDS),
  /** Who it is for (a person id; 'owner' for the person running FormRec). */
  to: Id,
  recordingId: z.string().max(81).optional(),
  commentId: Id.optional(),
  title: z.string().max(200),
  body: z.string().max(600),
  /** The words spoken at that moment, from the recording's captions (R4-19). */
  snippet: z.string().max(300).optional(),
  atMs: Ms.optional(),
  at: Iso,
  read: z.boolean().default(false),
})
export type Notification = z.infer<typeof NotificationSchema>
export const NotificationsSchema = z.object({ items: z.array(NotificationSchema).max(2000).default([]), scannedBytes: z.record(z.string(), z.number()).default({}) })

export const SettingsSchema = z.object({
  ownerName: Name.default('You'),
  ownerEmail: Email.optional(),
  kinds: z.object(Object.fromEntries(NOTIFY_KINDS.map((k) => [k, z.boolean().default(true)])) as Record<NotifyKind, z.ZodDefault<z.ZodBoolean>>).prefault({}),
  /** Native notifications through the desktop shell (the client fires formrec:notify). */
  os: z.boolean().default(true),
  digest: z.object({
    enabled: z.boolean().default(true),
    hour: z.number().int().min(0).max(23).default(9),
    /** Also hand the digest to the integrations feature (email, webhook) when it is present. */
    send: z.boolean().default(false),
  }).prefault({}),
})
export type Settings = z.infer<typeof SettingsSchema>

export const HistorySchema = z.object({ items: z.array(z.object({ recordingId: z.string().max(81), at: Iso, positionMs: Ms })).max(200).default([]) })
export type History = z.infer<typeof HistorySchema>

export const ACTIVITY_KINDS = ['view', 'comment', 'reply', 'edit', 'delete', 'resolve', 'reopen', 'reaction', 'task', 'task-done', 'cta', 'cta-click', 'follow', 'unfollow', 'request', 'request-fulfilled', 'switches'] as const
export const ActivitySchema = z.object({
  items: z.array(z.object({
    at: Iso,
    kind: z.enum(ACTIVITY_KINDS),
    actorId: Id,
    actorName: z.string().max(80),
    recordingId: z.string().max(81).optional(),
    detail: z.string().max(300).default(''),
  })).max(5000).default([]),
})
export type Activity = z.infer<typeof ActivitySchema>['items'][number]

export const RequestSchema = z.object({
  id: Id,
  /** The secret part of the request link; only the share listener's request route knows it. */
  secret: z.string().regex(/^[A-Za-z0-9_-]{24,64}$/),
  title: z.string().trim().min(1).max(200),
  message: z.string().max(2000).default(''),
  toName: z.string().max(80).default(''),
  createdAt: Iso,
  status: z.enum(['open', 'fulfilled', 'closed']).default('open'),
  recordingId: z.string().max(81).optional(),
  fulfilledBy: z.string().max(80).optional(),
  fulfilledAt: Iso.optional(),
})
export type VideoRequest = z.infer<typeof RequestSchema>
export const RequestsSchema = z.object({ items: z.array(RequestSchema).max(500).default([]) })

/** A play in the owner's app (the share agent's viewers arrive in share-events.jsonl instead). */
export const PlaySchema = z.object({
  recordingId: z.string().max(81),
  viewerId: Id,
  viewId: Id,
  type: z.enum(['start', 'progress', 'complete']),
  positionMs: Ms,
  at: Iso,
})
export const PlaysSchema = z.object({ items: z.array(PlaySchema).max(20000).default([]) })

/**
 * One line of the share agent's share-events.jsonl, read leniently: unknown fields are ignored, a few spellings of the
 * event type are accepted, and a line that does not parse is skipped (docs/parity/engage.md has the agreed shape).
 */
export const ShareEventSchema = z.object({
  type: z.string().max(40),
  at: z.union([z.string().max(40), z.number()]).optional(),
  t: z.union([z.string().max(40), z.number()]).optional(),
  recordingId: z.string().max(81).optional(),
  shareId: z.string().max(80).optional(),
  viewerId: z.string().max(80).optional(),
  viewId: z.string().max(80).optional(),
  sessionId: z.string().max(80).optional(),
  email: z.string().max(200).optional(),
  name: z.string().max(80).optional(),
  positionMs: z.number().min(0).optional(),
  watchedMs: z.number().min(0).optional(),
  durationMs: z.number().min(0).optional(),
  ctaId: z.string().max(80).optional(),
  // What the share listener's appendEvent writes (src/features/share/store.ts): ts, visit, atMs, label, percent.
  ts: z.union([z.string().max(40), z.number()]).optional(),
  visit: z.string().max(80).optional(),
  atMs: z.number().min(0).optional(),
  label: z.string().max(80).optional(),
  percent: z.number().min(0).max(100).optional(),
}).passthrough()
