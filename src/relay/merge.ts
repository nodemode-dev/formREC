/**
 * How engage data from two places becomes one (the relay and the computer both keep comments, reactions and follows):
 * union by id, the latest updatedAt wins for an edit, a tombstone wins over the item it names. A follow is a
 * person's id; one made after its tombstone survives it (following again after unfollowing). Pure functions: values in,
 * a new value out, safe to apply twice (idempotent), which is what lets a sync batch be replayed after a crash.
 */
import type { Comment, Engage, Reaction } from '../features/engage/model.js'

export type TombKind = 'comment' | 'reaction' | 'follow'
export interface Tombstone {
  kind: TombKind
  id: string
  at: string
}

/** When a comment last changed: its edit, its resolving, or its making. */
export function updatedAtOf(c: Pick<Comment, 'createdAt' | 'editedAt' | 'resolvedAt'>): string {
  return [c.createdAt, c.editedAt ?? '', c.resolvedAt ?? ''].reduce((a, b) => (b > a ? b : a))
}

/** The part of an engage.json that travels between a computer and its relay. */
export interface EngageDelta {
  comments?: Comment[]
  reactions?: Reaction[]
  follows?: { personId: string; since: string }[]
  /** Owner-authored parts, taken as they are when present (a publish carries them; sync's delta does not). */
  ctas?: Engage['ctas']
  tasks?: Engage['tasks']
  switches?: Engage['switches']
}

export function mergeEngage(base: Engage, incoming: EngageDelta, tombstones: readonly Tombstone[] = []): Engage {
  const dead = (kind: TombKind, id: string): Tombstone | undefined => tombstones.find((t) => t.kind === kind && t.id === id)

  const comments = new Map<string, Comment>(base.comments.map((c) => [c.id, c]))
  for (const c of incoming.comments ?? []) {
    const have = comments.get(c.id)
    if (!have || updatedAtOf(c) > updatedAtOf(have)) comments.set(c.id, c)
  }
  const reactions = new Map<string, Reaction>(base.reactions.map((r) => [r.id, r]))
  for (const r of incoming.reactions ?? []) if (!reactions.has(r.id)) reactions.set(r.id, r)
  const follows = new Map(base.follows.map((f) => [f.personId, f]))
  for (const f of incoming.follows ?? []) {
    const have = follows.get(f.personId)
    if (!have || f.since > have.since) follows.set(f.personId, f)
  }

  return {
    ...base,
    comments: [...comments.values()].filter((c) => !dead('comment', c.id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(-5000),
    reactions: [...reactions.values()].filter((r) => !dead('reaction', r.id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(-20000),
    follows: [...follows.values()].filter((f) => {
      const t = dead('follow', f.personId)
      return !t || f.since > t.at
    }).slice(-500),
    ctas: incoming.ctas ?? base.ctas,
    tasks: incoming.tasks ?? base.tasks,
    switches: incoming.switches ?? base.switches,
  }
}

/** Tombstones kept for one recording: newest per kind and id, at most 5000. */
export function addTombstones(have: readonly Tombstone[], more: readonly Tombstone[]): Tombstone[] {
  const out = new Map(have.map((t) => [`${t.kind}:${t.id}`, t]))
  for (const t of more) {
    const old = out.get(`${t.kind}:${t.id}`)
    if (!old || t.at > old.at) out.set(`${t.kind}:${t.id}`, t)
  }
  return [...out.values()].slice(-5000)
}

/** What a snapshot of an engage value remembers: enough to see what changed since. */
export interface Snapshot {
  comments: Record<string, string>
  reactions: string[]
  follows: Record<string, string>
}

export function snapshotOf(value: Pick<Engage, 'comments' | 'reactions' | 'follows'>): Snapshot {
  return {
    comments: Object.fromEntries(value.comments.map((c) => [c.id, updatedAtOf(c)])),
    reactions: value.reactions.map((r) => r.id),
    follows: Object.fromEntries(value.follows.map((f) => [f.personId, f.since])),
  }
}

export const EMPTY_SNAPSHOT: Snapshot = { comments: {}, reactions: [], follows: {} }

export interface Diff {
  comments: Comment[]
  reactions: Reaction[]
  follows: { personId: string; since: string }[]
  gone: Tombstone[]
}

/** Items in value that the snapshot has not seen (or saw older), and ids the snapshot has that value no longer does. */
export function diffAgainst(value: Pick<Engage, 'comments' | 'reactions' | 'follows'>, seen: Snapshot, at: string): Diff {
  const reactionIds = new Set(seen.reactions)
  const nowFollows = new Set(value.follows.map((f) => f.personId))
  const nowComments = new Set(value.comments.map((c) => c.id))
  const nowReactions = new Set(value.reactions.map((r) => r.id))
  const gone: Tombstone[] = [
    ...Object.keys(seen.comments).filter((id) => !nowComments.has(id)).map((id) => ({ kind: 'comment' as const, id, at })),
    ...seen.reactions.filter((id) => !nowReactions.has(id)).map((id) => ({ kind: 'reaction' as const, id, at })),
    ...Object.keys(seen.follows).filter((id) => !nowFollows.has(id)).map((id) => ({ kind: 'follow' as const, id, at })),
  ]
  return {
    comments: value.comments.filter((c) => (seen.comments[c.id] ?? '') < updatedAtOf(c)),
    reactions: value.reactions.filter((r) => !reactionIds.has(r.id)),
    follows: value.follows.filter((f) => (seen.follows[f.personId] ?? '') < f.since),
    gone,
  }
}
