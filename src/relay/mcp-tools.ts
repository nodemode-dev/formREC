/**
 * The MCP tools a remote agent gets at the relay's /mcp (Loom's Atlassian MCP stand-in, R2-40, R4-84, R3-69): they work
 * over what is published on this relay and answer as the person who signed in, never wider. Same reply shape as every
 * FormRec tool (src/mcp/reply.ts): titles, annotations, output schemas, errors as text with isError.
 *
 * Privacy is the share's own (access.ts gateFor, the rule the share page uses): a people or workspace share opens for the
 * addresses it names, a password share needs its password in the call, a link share opens for whoever holds its id (as a
 * link does) but is never listed, an expired or policy-closed share is gone, and the relay's owner (the address
 * given with the bridge switch) reads everything published. A share the person may not open answers exactly as one that
 * does not exist. Tools need the grant's scope: formrec.read for the readers, formrec.write for comment and react.
 *   formrec_relay_list, formrec_relay_search, formrec_relay_shared_with_me, formrec_relay_get, formrec_relay_transcript,
 *   formrec_relay_comments, formrec_relay_comment, formrec_relay_react, formrec_relay_insights (owner)
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { READ_ONLY, reply, WRITES } from '../mcp/reply.js'
import type { Recording } from '../model/recording.js'
import type { Library } from '../store/library.js'
import { addComment, addReaction, getState, insightsFor } from '../features/engage/handlers.js'
import { REACTION_KINDS } from '../features/engage/model.js'
import { viewerIdFor, type EngageStore, type Viewer } from '../features/engage/store.js'
import { gateFor, type Access } from '../features/share/access.js'
import { viewData } from '../features/share/content.js'
import { SHARE_ID, type Settings, type Share } from '../features/share/model.js'
import { checkPassword, findShare, listShares, readSettings } from '../features/share/store.js'
import { nameFromEmail } from '../features/share/viewer-auth.js'
import type { Scope } from './oauth-store.js'

export interface RelayToolEnv {
  library: Library
  dataDir: string
  engage: EngageStore
  access: Access
  now(): Date
  origin(): string
  /** Called after a person's write so the relay's journal tells the owner's computer (changes.ts afterViewer). */
  afterWrite(recordingId: string): Promise<unknown>
  /** Whether this address is the relay's owner (the bridge settings' address). Asked on every call. */
  isOwner(email: string): Promise<boolean>
}

export interface RelayWho {
  email: string
  scope: readonly Scope[]
}

const NOT_YOURS = 'there is no recording you can open with that share id'
const MAX_LISTED = 500

const shareIdField = z.string().regex(SHARE_ID).describe('the share id: the 22 characters after /v/ in a share link (the list tools give them)')
const passwordField = z.string().min(1).max(200).optional().describe('the share\'s password, only for a share protected with one')

const Item = z.object({
  shareId: z.string(),
  title: z.string(),
  summary: z.string(),
  createdAt: z.string(),
  durationMs: z.number(),
  privacy: z.enum(['link', 'password', 'people', 'workspace']),
  link: z.string().describe('the share page on this relay'),
})
type ItemValue = z.infer<typeof Item>
const Matches = z.array(z.object({ atMs: z.number(), text: z.string() }))
const Segment = z.object({ startMs: z.number(), text: z.string() })

interface Opened {
  recordingId: string
  share: Share
  rec: Recording
  settings: Settings
}

class Tools {
  private ownerCache: Promise<boolean> | undefined

  constructor(private readonly env: RelayToolEnv, private readonly who: RelayWho) {}

  owner(): Promise<boolean> {
    this.ownerCache ??= this.env.isOwner(this.who.email)
    return this.ownerCache
  }

  private session() {
    return { email: this.who.email, verified: true, session: true }
  }

  private item(o: Opened): ItemValue {
    return { shareId: o.share.shareId, title: o.rec.title, summary: o.rec.summary, createdAt: o.rec.createdAt, durationMs: o.rec.durationMs, privacy: o.share.privacy, link: `${this.env.origin()}/v/${o.share.shareId}` }
  }

  /** The shares this person is told about: those that name them (or, for the owner, every one published). */
  async visible(onlyNamed = false): Promise<Opened[]> {
    const settings = await readSettings(this.env.dataDir)
    const owner = !onlyNamed && (await this.owner())
    const out: Opened[] = []
    for (const { recordingId, share } of (await listShares(this.env.library)).slice(0, MAX_LISTED)) {
      const named = (share.privacy === 'people' || share.privacy === 'workspace') && !gateFor(this.env.access, share, settings, {}, this.env.now(), this.session())
      if (!(named || owner)) continue
      const rec = await this.env.library.get(recordingId).catch(() => undefined)
      if (rec) out.push({ recordingId, share, rec, settings })
    }
    return out
  }

  /** One share by id, if this person may open it (the share's gate, its password when given). */
  async open(shareId: string, password?: string): Promise<Opened> {
    const found = await findShare(this.env.library, shareId)
    const rec = found ? await this.env.library.get(found.recordingId).catch(() => undefined) : undefined
    if (!found || !rec) throw new Error(NOT_YOURS)
    const settings = await readSettings(this.env.dataDir)
    const opened = { recordingId: found.recordingId, share: found.share, rec, settings }
    if (await this.owner()) return opened
    const gate = gateFor(this.env.access, found.share, settings, {}, this.env.now(), this.session())
    if (!gate) return opened
    if (gate === 'password' && password !== undefined) {
      if (!this.env.access.allow(`mcp-pw:${this.who.email}:${shareId}`, 10)) throw new Error('too many password tries; wait a minute')
      if (await checkPassword(found.share.password, password)) return opened
    }
    throw new Error(NOT_YOURS)
  }

  private async viewer(): Promise<Viewer> {
    return { id: viewerIdFor({ email: this.who.email }), name: nameFromEmail(this.who.email), email: this.who.email, owner: false }
  }

  private async lookerAt(): Promise<Viewer> {
    return { ...(await this.viewer()), owner: await this.owner() }
  }

  async transcript(o: Opened): Promise<{ startMs: number; text: string }[]> {
    return (await viewData(this.env.library, o.rec, o.share, o.settings.branding, { downloadsAllowed: false, views: 0 })).transcript
  }

  async list(args: { limit: number; offset: number }) {
    const all = await this.visible()
    return { total: all.length, items: all.slice(args.offset, args.offset + args.limit).map((o) => this.item(o)) }
  }

  async search(args: { query: string; limit: number }) {
    const terms = args.query.toLowerCase().split(/\s+/).filter(Boolean)
    const results: (ItemValue & { matches: z.infer<typeof Matches> })[] = []
    for (const o of await this.visible()) {
      const head = `${o.rec.title} ${o.rec.summary} ${o.rec.chapters.map((c) => c.title).join(' ')}`.toLowerCase()
      const lines = (await this.transcript(o).catch(() => [])).filter((s) => terms.some((t) => s.text.toLowerCase().includes(t)))
      const inHead = terms.every((t) => head.includes(t))
      const inSpeech = lines.length > 0 && terms.every((t) => head.includes(t) || lines.some((s) => s.text.toLowerCase().includes(t)))
      if (!inHead && !inSpeech) continue
      results.push({ ...this.item(o), matches: lines.slice(0, 3).map((s) => ({ atMs: s.startMs, text: s.text.slice(0, 300) })) })
      if (results.length >= args.limit) break
    }
    return { query: args.query, results }
  }

  async sharedWithMe() {
    const mine = await this.visible(true)
    return { items: mine.map((o) => ({ ...this.item(o), message: o.share.message, expiresAt: o.share.expiresAt })) }
  }

  async get(args: { shareId: string; password?: string }) {
    const o = await this.open(args.shareId, args.password)
    const state = await getState(this.env.engage, await this.lookerAt(), o.recordingId)
    return {
      ...this.item(o),
      chapters: o.rec.chapters.map((c) => ({ title: c.title, startMs: c.startMs })),
      commentCount: state.comments.length,
      reactionCount: state.reactions.length,
      commentsOpen: state.switches.comments,
      reactionsOpen: state.switches.reactions,
    }
  }

  async comments(args: { shareId: string; password?: string }) {
    const o = await this.open(args.shareId, args.password)
    const state = await getState(this.env.engage, await this.lookerAt(), o.recordingId)
    return {
      shareId: o.share.shareId,
      commentsOpen: state.switches.comments,
      comments: state.comments.map((c) => ({ id: c.id, parentId: c.parentId, author: c.authorName, text: c.text, atMs: c.atMs, createdAt: c.createdAt, resolved: c.resolved })),
      reactions: state.reactions.map((r) => ({ id: r.id, kind: r.kind, atMs: r.atMs, author: r.authorName })),
    }
  }

  private limited(): void {
    if (!this.env.access.allow(`mcp-write:${this.who.email}`, 30)) throw new Error('too many changes; wait a minute')
  }

  async comment(args: { shareId: string; text: string; atMs?: number; parentId?: string; password?: string }) {
    const o = await this.open(args.shareId, args.password)
    this.limited()
    const made = await addComment(this.env.engage, await this.viewer(), o.recordingId, { text: args.text, atMs: args.atMs, parentId: args.parentId })
    await this.env.afterWrite(o.recordingId)
    return { id: made.id, parentId: made.parentId, author: made.authorName, text: made.text, atMs: made.atMs, createdAt: made.createdAt }
  }

  async react(args: { shareId: string; kind: (typeof REACTION_KINDS)[number]; atMs: number; password?: string }) {
    const o = await this.open(args.shareId, args.password)
    this.limited()
    const made = await addReaction(this.env.engage, await this.viewer(), o.recordingId, { kind: args.kind, atMs: args.atMs })
    await this.env.afterWrite(o.recordingId)
    return { id: made.id, kind: made.kind, atMs: made.atMs, author: made.authorName }
  }

  async insights(args: { shareId?: string }) {
    if (!(await this.owner())) throw new Error('only the owner of this relay sees view insights')
    const rows = args.shareId ? [await this.open(args.shareId)] : await this.visible()
    const out = []
    for (const o of rows) {
      const i = await insightsFor(this.env.engage, o.recordingId, o.rec)
      out.push({
        shareId: o.share.shareId, title: o.rec.title, views: i.views, uniqueViewers: i.uniqueViewers, completionRate: i.completionRate,
        avgWatchMs: i.avgWatchMs, comments: i.comments, reactions: i.reactions, firstViewAt: i.firstViewAt, lastViewAt: i.lastViewAt,
        ...(args.shareId ? { byDay: i.byDay, heatmap: i.heatmap, viewers: i.viewers.map((v) => ({ name: v.name, email: v.email, views: v.views, furthestPct: v.furthestPct, watchMs: v.watchMs })) } : {}),
      })
    }
    return { recordings: out }
  }
}

/** Register the relay tools this grant may use. */
export function registerRelayTools(server: McpServer, env: RelayToolEnv, who: RelayWho): void {
  const t = new Tools(env, who)
  const reads = who.scope.includes('formrec.read')
  const writes = who.scope.includes('formrec.write')
  if (reads) {
    server.registerTool('formrec_relay_list', {
      title: 'List recordings you can open',
      description: 'The recordings published on this relay that you may open: those shared with your email or your workspace (and, for the relay\'s owner, every published recording). Newest first. Link shares are not listed; open one by its share id.',
      inputSchema: { limit: z.number().int().min(1).max(100).default(25), offset: z.number().int().min(0).default(0) },
      outputSchema: { total: z.number(), items: z.array(Item) },
      annotations: READ_ONLY,
    }, (a) => reply(() => t.list(a), { structured: true }))
    server.registerTool('formrec_relay_search', {
      title: 'Search recordings',
      description: 'Search the recordings you may open by words in the title, summary, chapter titles and transcript. Every word must appear. Each result lists up to three transcript lines with their time.',
      inputSchema: { query: z.string().trim().min(1).max(200), limit: z.number().int().min(1).max(50).default(10) },
      outputSchema: { query: z.string(), results: z.array(Item.extend({ matches: Matches })) },
      annotations: READ_ONLY,
    }, (a) => reply(() => t.search(a), { structured: true }))
    server.registerTool('formrec_relay_shared_with_me', {
      title: 'Recordings shared with you',
      description: 'The recordings whose share names your email, your domain, one of your workspace groups or your workspace, with the note the sender left.',
      inputSchema: {},
      outputSchema: { items: z.array(Item.extend({ message: z.string(), expiresAt: z.string().nullable() })) },
      annotations: READ_ONLY,
    }, () => reply(() => t.sharedWithMe(), { structured: true }))
    server.registerTool('formrec_relay_get', {
      title: 'Get a recording',
      description: 'A recording\'s title, summary, chapters (title and start time), and how many comments and reactions it has. Read the transcript with formrec_relay_transcript and the comments with formrec_relay_comments.',
      inputSchema: { shareId: shareIdField, password: passwordField },
      outputSchema: {
        ...Item.shape,
        chapters: z.array(z.object({ title: z.string(), startMs: z.number() })),
        commentCount: z.number(), reactionCount: z.number(), commentsOpen: z.boolean(), reactionsOpen: z.boolean(),
      },
      annotations: READ_ONLY,
    }, (a) => reply(() => t.get(a), { structured: true }))
    server.registerTool('formrec_relay_transcript', {
      title: 'Read a transcript',
      description: 'The transcript of a recording as lines with their start time in milliseconds. Empty when the owner hides the transcript from viewers or there is none.',
      inputSchema: { shareId: shareIdField, password: passwordField },
      outputSchema: { shareId: z.string(), title: z.string(), segments: z.array(Segment) },
      annotations: READ_ONLY,
    }, (a) => reply(async () => {
      const o = await t.open(a.shareId, a.password)
      return { shareId: o.share.shareId, title: o.rec.title, segments: await t.transcript(o) }
    }, { structured: true }))
    server.registerTool('formrec_relay_comments', {
      title: 'Read comments and reactions',
      description: 'The comments (with their replies, in order) and reactions on a recording, each with the time it was left at. Empty when the owner turned comments off.',
      inputSchema: { shareId: shareIdField, password: passwordField },
      outputSchema: {
        shareId: z.string(), commentsOpen: z.boolean(),
        comments: z.array(z.object({ id: z.string(), parentId: z.string().optional(), author: z.string(), text: z.string(), atMs: z.number().optional(), createdAt: z.string(), resolved: z.boolean() })),
        reactions: z.array(z.object({ id: z.string(), kind: z.string(), atMs: z.number(), author: z.string() })),
      },
      annotations: READ_ONLY,
    }, (a) => reply(() => t.comments(a), { structured: true }))
    server.registerTool('formrec_relay_insights', {
      title: 'View insights (owner)',
      description: 'For the relay\'s owner only: views, unique viewers, completion rate and average watch time for one recording (with the viewers and a per-day count) or for every published recording.',
      inputSchema: { shareId: shareIdField.optional() },
      outputSchema: {
        recordings: z.array(z.object({
          shareId: z.string(), title: z.string(), views: z.number(), uniqueViewers: z.number(), completionRate: z.number(), avgWatchMs: z.number(),
          comments: z.number(), reactions: z.number(), firstViewAt: z.string().optional(), lastViewAt: z.string().optional(),
          byDay: z.record(z.string(), z.number()).optional(), heatmap: z.array(z.number()).optional(),
          viewers: z.array(z.object({ name: z.string(), email: z.string().optional(), views: z.number(), furthestPct: z.number(), watchMs: z.number() })).optional(),
        })),
      },
      annotations: READ_ONLY,
    }, (a) => reply(() => t.insights(a), { structured: true }))
  }
  if (writes) {
    server.registerTool('formrec_relay_comment', {
      title: 'Add a comment',
      description: 'Add a comment to a recording as you (the account you signed in with). Give atMs to pin it to a time in the recording, parentId to reply in a thread. The owner is told, like any viewer\'s comment.',
      inputSchema: { shareId: shareIdField, text: z.string().trim().min(1).max(4000), atMs: z.number().int().min(0).optional(), parentId: z.string().max(41).optional(), password: passwordField },
      outputSchema: { id: z.string(), parentId: z.string().optional(), author: z.string(), text: z.string(), atMs: z.number().optional(), createdAt: z.string() },
      annotations: WRITES,
    }, (a) => reply(() => t.comment(a), { structured: true }))
    server.registerTool('formrec_relay_react', {
      title: 'React to a moment',
      description: `React to a moment of a recording as you. kind is one of ${REACTION_KINDS.join(', ')}; atMs is the time in milliseconds.`,
      inputSchema: { shareId: shareIdField, kind: z.enum(REACTION_KINDS), atMs: z.number().int().min(0), password: passwordField },
      outputSchema: { id: z.string(), kind: z.string(), atMs: z.number(), author: z.string() },
      annotations: WRITES,
    }, (a) => reply(() => t.react(a), { structured: true }))
  }
}
