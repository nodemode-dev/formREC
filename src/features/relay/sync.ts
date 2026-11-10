/**
 * Keeping the relay and this computer in step. The computer is the source of truth; one pass does, in order:
 *  1. republish what changed (the recording, its share, the transcript...) and take down what is no longer shared,
 *     no longer here, or in the Trash;
 *  2. push the workspace (policy, branding, people), the video requests and the recorder SDK apps, when they changed
 *     (owner key);
 *  3. pull what happened on the relay since the cursor (views, comments, reactions, replies, follows, CTA clicks,
 *     identified emails, video request answers, recordings made through the recorder SDK) and merge it into this
 *     computer's stores by id, so insights,
 *     notifications and webhooks fire here as if a viewer had used the LAN;
 *  4. push this computer's comments, replies, reactions and follows (and deletions as tombstones).
 * Merging is the union by id, the latest updatedAt wins for edits, tombstones win (src/relay/merge.ts).
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { atomicWrite, newId as newRecordingId } from '../../store/library.js'
import type { Change } from '../../relay/changes.js'
import { diffAgainst, mergeEngage, snapshotOf, updatedAtOf } from '../../relay/merge.js'
import { afterComment, snippetAt } from '../engage/handlers.js'
import { OWNER_ID, viewerIdFor, type Viewer } from '../engage/store.js'
import { isReady, readMailSettings, type MailSettings } from '../../mail/settings.js'
import { readAuthSettings } from '../share/auth-store.js'
import { appendEvent, getShare, readEvents } from '../share/store.js'
import { idFor, readPeople, savePeople, type JoinRequest, type Person } from '../workspace/people.js'
import { joinSpaces } from '../workspace/invitations.js'
import { logActivity } from '../workspace/activity.js'
import { snapshotVisibility } from '../workspace/visibility.js'
import { branding, policy } from '../workspace/policy.js'
import { imagePath } from '../workspace/people.js'
import { clientFor, isCurrent, publishRecording, unpublishRecording, type RelayEnv } from './publish.js'
import { readConnection, readPublished, readRelayJson, writeConnection, writeRelayJson, type Connection, type Sidecar } from './state.js'
import { RelayHttpError, type RelayClient } from './client.js'
import { adoptSdkRecording } from './sdk-adopt.js'
import { syncSdkApps } from '../integrations/recsdk.js'
import { SsoSummarySchema, writeSsoSummary } from '../sso/model.js'
import { applyScim } from './scim-pull.js'
import { pushDirectory, refreshTeam, retryHandOvers } from '../teamsync/service.js'

export interface SyncResult {
  at: string
  republished: string[]
  unpublished: string[]
  workspace: boolean
  pulled: number
  pushed: number
}

const clock = (ms: number): string => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`

/** Republish what changed, take down what is gone or no longer shared. */
async function reconcile(env: RelayEnv, result: SyncResult): Promise<void> {
  for (const id of Object.keys((await readPublished(env.dataDir)).items)) {
    const rec = await env.library.get(id).catch(() => undefined)
    const share = rec ? await getShare(env.library, id).catch(() => undefined) : undefined
    if (!rec || !share) {
      await unpublishRecording(env, id)
      result.unpublished.push(id)
      continue
    }
    const side = await readRelayJson(env.library, id)
    if (!side || !(await isCurrent(env, rec, side))) {
      await publishRecording(env, id)
      result.republished.push(id)
    }
  }
}

async function pushableMail(dataDir: string): Promise<MailSettings | null> {
  const s = await readMailSettings(dataDir)
  return isReady(s) ? s : null
}

/**
 * Take in what the relay's people did since the last pass: invitations accepted there, people who joined through a
 * domain, and join requests waiting for an admin. They become people here (the computer is the source of truth), and
 * the spaces an accepted invitation named are joined here too. What was taken in is remembered (ackedPeople) so a
 * person the owner later deletes is not brought back, and so the next push does not restore them on the relay.
 */
async function pullWorkspace(env: RelayEnv, client: RelayClient, conn: Connection): Promise<Connection> {
  let remote: { people: Person[]; requests: JoinRequest[]; invitations: { id: string; email: string; usedAt?: string; spaces: string[] }[]; scim?: unknown; sso?: unknown }
  try {
    remote = await client.json('GET', `/relay-api/workspace?scimSince=${conn.scimRev}`)
  } catch (error) {
    if (error instanceof RelayHttpError && (error.status === 403 || error.status === 404)) return conn
    throw error
  }
  const acked = new Set(conn.ackedPeople)
  const fresh = remote.people.filter((p) => !acked.has(p.email))
  const freshRequests = remote.requests.filter((r) => !acked.has(r.email))
  const current = await readPeople(env.dataDir)
  const have = new Set(current.people.map((p) => p.email))
  const used = new Map(remote.invitations.map((i) => [i.id, i]))
  const taken = new Set(current.people.map((p) => p.id))
  const people = [...current.people]
  for (const p of fresh.filter((q) => !have.has(q.email))) {
    const id = taken.has(p.id) ? idFor(p.name, taken) : p.id
    taken.add(id)
    people.push({ ...p, id })
  }
  const requests = [...current.requests, ...freshRequests.filter((r) => !have.has(r.email) && !fresh.some((p) => p.email === r.email) && !current.requests.some((q) => q.email === r.email))]
  const invitations = current.invitations.map((i) => (used.has(i.id) && !i.usedAt ? { ...i, usedAt: used.get(i.id)!.usedAt } : i))
  if (fresh.length + freshRequests.length > 0 || invitations.some((i, n) => i.usedAt !== current.invitations[n]!.usedAt)) {
    await savePeople(env.dataDir, { ...current, people, requests, invitations })
  }
  for (const p of fresh) {
    const inv = remote.invitations.find((i) => i.email === p.email && i.usedAt)
    if (inv && inv.spaces.length > 0) await joinSpaces(env, p.email, inv.spaces)
    await logActivity(env.dataDir, { actor: 'system', action: 'person-joined-on-relay', target: p.email, detail: p.role }, env.now())
  }
  // What the identity provider provisioned (SCIM) and the SSO state for the MCP tools, from the same answer.
  conn = await applyScim(env, remote.scim, conn)
  const sso = SsoSummarySchema.safeParse(remote.sso)
  if (sso.success) await writeSsoSummary(env.dataDir, sso.data).catch(() => undefined)
  if (fresh.length + freshRequests.length === 0) return conn
  return { ...conn, ackedPeople: [...conn.ackedPeople, ...fresh.map((p) => p.email), ...freshRequests.map((r) => r.email)].slice(-5000) }
}

async function pushWorkspace(env: RelayEnv, client: RelayClient, conn: Connection): Promise<Connection> {
  conn = await pullWorkspace(env, client, conn)
  const b = await branding(env.dataDir)
  const logoFile = await imagePath(env.dataDir, 'logo', b.logo)
  const body = {
    policy: await policy(env.dataDir),
    branding: b,
    people: await readPeople(env.dataDir),
    // Roles are in people; the closed spaces and where recordings sit go with them, so the relay enforces the same rules.
    visibility: await snapshotVisibility(env.dataDir),
    ack: conn.ackedPeople,
    scimAck: conn.scimRev,
    logo: logoFile ? (await readFile(logoFile)).toString('base64') : null,
    // Viewer sign-in on the relay: the providers (secrets included, over the signed owner push) and, when the owner
    // has a way to send set up, the mail the relay's email links go out through. No mail set up pushes null.
    auth: await readAuthSettings(env.dataDir),
    mail: await pushableMail(env.dataDir),
  }
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex')
  if (hash !== conn.workspaceHash) {
    await client.json('PUT', '/relay-api/workspace', body)
    conn = { ...conn, workspaceHash: hash }
  }
  const items = await env.engage.requests()
  const rhash = createHash('sha256').update(JSON.stringify(items)).digest('hex')
  if (rhash !== conn.requestsHash) {
    await client.json('PUT', '/relay-api/requests', { items })
    conn = { ...conn, requestsHash: rhash }
  }
  conn = await syncSdkApps(env.dataDir, client, conn)
  return conn
}

type Sides = Map<string, Sidecar>

async function sideOf(env: RelayEnv, sides: Sides, id: string): Promise<Sidecar | undefined> {
  if (!sides.has(id)) {
    const s = await readRelayJson(env.library, id)
    if (s) sides.set(id, s)
  }
  return sides.get(id)
}

async function fetchReply(env: RelayEnv, client: RelayClient, recordingId: string, file: string): Promise<void> {
  const target = path.join(env.library.folder(recordingId), file)
  if (await readFile(target).then(() => true, () => false)) return
  await atomicWrite(target, await client.download(`/relay-api/recordings/${encodeURIComponent(recordingId)}/files/${encodeURIComponent(file)}`))
}

/**
 * Whether a click the full pull hands over (it carries its time, clickedAt) was heard before this computer's last sync:
 * it is older than five minutes before that sync began (lastSync is the start of the last pass, and the relay's clock
 * may differ a little), or this computer already has a notification for that call to action made after the click and
 * within ten minutes of that start (the journal delivered it in that pass). Clicks made since are news.
 */
async function heardBefore(engage: RelayEnv['engage'], recordingId: string, c: Extract<Change, { type: 'cta-click' }>, lastSync: string): Promise<boolean> {
  const clickedAt = c.clickedAt ?? ''
  const started = Date.parse(lastSync)
  if (clickedAt < new Date(started - 300_000).toISOString()) return true
  const until = new Date(started + 600_000).toISOString()
  return (await engage.notifications()).items.some((n) => n.kind === 'cta-click' && n.recordingId === recordingId && n.body === c.body && n.at >= clickedAt && n.at <= until)
}

async function applyOne(env: RelayEnv, client: RelayClient, conn: Connection, c: Change, sides: Sides, seenEvents: Map<string, Set<string>>): Promise<void> {
  const { engage, library } = env
  const id = c.recordingId
  if (c.type === 'request-answer') return answerRequest(env, client, c)
  if (c.type === 'sdk-recording') return adoptSdkRecording(env, client, c)
  const rec = await library.get(id).catch(() => undefined)
  if (!rec) return
  const side = await sideOf(env, sides, id)
  if (c.type === 'view') {
    let sigs = seenEvents.get(id)
    if (!sigs) {
      sigs = new Set((await readEvents(library, id)).map((e) => `${e.visit}|${e.type}|${e.ts}|${e.atMs}`))
      seenEvents.set(id, sigs)
    }
    const e = c.event
    const sig = `${e.visit}|${e.type}|${e.ts}|${e.atMs}`
    if (!sigs.has(sig)) {
      sigs.add(sig)
      await appendEvent(library, id, e)
    }
    return
  }
  if (c.type === 'identify') {
    await engage.remember({ id: viewerIdFor({ email: c.email }), name: c.email.split('@')[0] || 'Viewer', email: c.email, owner: false })
    return
  }
  if (c.type === 'cta-click') {
    if (conn.applied.includes(c.cursor)) return
    if (c.clickedAt && conn.lastSync && (await heardBefore(engage, id, c, conn.lastSync))) return
    await engage.notify({ kind: 'cta-click', to: OWNER_ID, recordingId: id, title: c.title, body: c.body })
    conn.applied = [...conn.applied, c.cursor].slice(-5000)
    await writeConnection(env.dataDir, conn)
    return
  }
  const local = await engage.read(id)
  if (c.type === 'comment') {
    const known = local.comments.some((x) => x.id === c.comment.id)
    // Sent to the relay before and gone here: the owner deleted it; the push will tell the relay.
    if (!known && side?.sent.comments[c.comment.id] !== undefined) return
    if (c.comment.reply) await fetchReply(env, client, id, c.comment.reply.file)
    const next = await engage.update(id, (v) => mergeEngage(v, { comments: [c.comment] }))
    if (side) side.sent.comments[c.comment.id] = updatedAtOf(c.comment)
    if (!known) {
      const viewer: Viewer = { id: c.comment.authorId, name: c.comment.authorName, owner: false }
      await engage.remember(viewer)
      await afterComment(engage, viewer, rec, next, c.comment)
      await engage.log(viewer, c.comment.reply ? 'reply' : 'comment', id, c.comment.text.slice(0, 200))
    }
  } else if (c.type === 'reaction') {
    const r = c.reaction
    const known = local.reactions.some((x) => x.id === r.id)
    if (!known && side?.sent.reactions.includes(r.id)) return
    await engage.update(id, (v) => mergeEngage(v, { reactions: [r] }))
    if (side && !side.sent.reactions.includes(r.id)) side.sent.reactions.push(r.id)
    if (!known) {
      const viewer: Viewer = { id: r.authorId, name: r.authorName, owner: false }
      await engage.remember(viewer)
      await engage.notify({ kind: 'reaction', to: OWNER_ID, recordingId: id, atMs: r.atMs, snippet: await snippetAt(engage, id, r.atMs), title: `${r.authorName} reacted to "${rec.title}" at ${clock(r.atMs)}`, body: r.kind })
      await engage.log(viewer, 'reaction', id, r.kind)
    }
  } else if (c.type === 'follow') {
    await engage.update(id, (v) => mergeEngage(v, { follows: [c.follow] }))
    if (side) side.sent.follows[c.follow.personId] = c.follow.since
  } else if (c.type === 'gone') {
    await engage.update(id, (v) => mergeEngage(v, {}, [c.tomb]))
    if (side) {
      if (c.tomb.kind === 'comment') delete side.sent.comments[c.tomb.id]
      else if (c.tomb.kind === 'reaction') side.sent.reactions = side.sent.reactions.filter((x) => x !== c.tomb.id)
      else delete side.sent.follows[c.tomb.id]
    }
  }
}

/** A person recorded an answer to a video request on the relay: it becomes a recording here. */
async function answerRequest(env: RelayEnv, client: RelayClient, c: Extract<Change, { type: 'request-answer' }>): Promise<void> {
  const { engage, library } = env
  const req = (await engage.requests()).find((r) => r.id === c.requestId)
  if (!req || req.status === 'fulfilled') return
  const data = await client.download(`/relay-api/recordings/${encodeURIComponent(c.recordingId)}/files/video.webm`)
  const id = newRecordingId(req.title, env.now())
  const dir = await library.prepare(id)
  await writeFile(path.join(dir, 'video.webm'), data, { mode: 0o600 })
  await library.save({
    formrec: 1, id, title: req.title, summary: c.note || `Recorded by ${c.fulfilledBy} for your request.`, source: 'person',
    createdAt: c.fulfilledAt, mode: 'camera', video: 'video.webm', durationMs: c.durationMs, chapters: [],
  })
  await engage.updateRequests((items) => items.map((x) => (x.id === req.id ? { ...x, status: 'fulfilled' as const, recordingId: id, fulfilledBy: c.fulfilledBy, fulfilledAt: c.fulfilledAt } : x)))
  const viewer: Viewer = { id: viewerIdFor({ name: c.fulfilledBy }), name: c.fulfilledBy, owner: false }
  await engage.remember(viewer)
  await engage.log(viewer, 'request-fulfilled', id, req.title)
  await engage.notify({ kind: 'request', to: OWNER_ID, recordingId: id, title: `${c.fulfilledBy} recorded "${req.title}" for you`, body: c.note.slice(0, 600) })
  await client.json('DELETE', `/relay-api/recordings/${encodeURIComponent(c.recordingId)}`).catch(() => undefined)
}

/** Pull and apply everything after the cursor; the cursor moves only past changes that were applied. */
async function pull(env: RelayEnv, client: RelayClient, conn: Connection): Promise<{ conn: Connection; count: number }> {
  const sides: Sides = new Map()
  const seenEvents = new Map<string, Set<string>>()
  let count = 0
  for (let rounds = 0; rounds < 50; rounds += 1) {
    const page = await client.json<{ changes: Change[]; cursor: string; more: boolean }>('GET', `/relay-api/changes?since=${encodeURIComponent(conn.cursor)}&limit=500`)
    for (const c of page.changes) {
      await applyOne(env, client, conn, c, sides, seenEvents)
      count += 1
    }
    for (const [id, s] of sides) await writeRelayJson(env.library, id, s)
    conn = { ...conn, cursor: page.cursor, applied: conn.applied }
    await writeConnection(env.dataDir, conn)
    if (!page.more) break
  }
  return { conn, count }
}

/** Send this computer's comments, replies, reactions and follows the relay has not seen, and deletions as tombstones. */
async function pushEngage(env: RelayEnv, client: RelayClient): Promise<number> {
  let pushed = 0
  for (const id of Object.keys((await readPublished(env.dataDir)).items)) {
    const side = await readRelayJson(env.library, id)
    if (!side || !(await env.library.exists(id))) continue
    const local = await env.engage.read(id)
    const d = diffAgainst(local, side.sent, env.now().toISOString())
    const n = d.comments.length + d.reactions.length + d.follows.length + d.gone.length
    if (n === 0) continue
    for (const c of d.comments) {
      if (c.reply) await client.putFile(id, c.reply.file, { file: path.join(env.library.folder(id), c.reply.file) }).catch(() => undefined)
    }
    await client.json('POST', `/relay-api/recordings/${encodeURIComponent(id)}/engage`, { comments: d.comments, reactions: d.reactions, follows: d.follows, deleted: d.gone })
    await writeRelayJson(env.library, id, { ...side, sent: snapshotOf(local) })
    pushed += n
  }
  return pushed
}

export async function syncOnce(env: RelayEnv): Promise<SyncResult> {
  let conn = await readConnection(env.dataDir)
  if (!conn) throw new RelayHttpError(409, 'not connected to a relay')
  const { client } = await clientFor(env)
  const result: SyncResult = { at: env.now().toISOString(), republished: [], unpublished: [], workspace: false, pulled: 0, pushed: 0 }
  await reconcile(env, result)
  if (conn.owner) {
    const before = conn.workspaceHash
    conn = await pushWorkspace(env, client, conn)
    result.workspace = conn.workspaceHash !== before
    await writeConnection(env.dataDir, conn)
  }
  // The team library never fails the pass (an older relay has no team routes): the space directory and the hand-overs
  // still owed (owner key), then the Team index this key may see.
  if (conn.owner) {
    await retryHandOvers(env).catch(() => undefined)
    await pushDirectory(env).catch(() => undefined)
  }
  await refreshTeam(env).catch(() => undefined)
  const pulled = await pull(env, client, (await readConnection(env.dataDir)) ?? conn)
  result.pulled = pulled.count
  result.pushed = await pushEngage(env, client)
  await mkdir(env.dataDir, { recursive: true })
  await writeConnection(env.dataDir, { ...((await readConnection(env.dataDir)) ?? pulled.conn), lastSync: result.at, lastError: undefined })
  return result
}
