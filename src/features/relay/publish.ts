/**
 * Publishing a recording to the relay, and taking it down. What goes is exactly what the share page needs (the relay's
 * allowlist, src/relay/allow.ts): the recording and share records, the per-video settings (workspace.json: speed,
 * downloads, comments, reactions, view counts, branded player, GIF thumbnail, transcript shown, Noise filter), the
 * captions, chapters and transcript (unless the owner hid the transcript from viewers), the call-to-action data, the
 * poster, the GIF (unless turned off), the picture, the MP4 and renditions share made, the AI avatar's view, voice
 * and photo, the interactive demo with the pictures of the steps that are shown, and the keystroke layer's choices and
 * keys only while the owner has it on for viewers (recording.json goes without the runner's keys otherwise). A publish names the whole set; the relay keeps what it already has with the same hash, so a
 * second publish sends only what changed. Hashes are cached by size and mtime, so noticing a change costs a stat.
 */
import { createReadStream } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { sha256Hex } from '../../relay/sign.js'
import { videoSettings } from '../workspace/video-settings.js'
import { AVATAR_PUSHED, avatarPush, CAPTIONS, mediaFiles, MP4 } from '../share/content.js'
import { getShare, readSettings } from '../share/store.js'
import { EngageSchema } from '../engage/model.js'
import { readDemo } from '../interactive/store.js'
import { DEMO_FILE, visibleSteps } from '../interactive/model.js'
import { publishable } from '../interactive/public.js'
import { pushedSidecar } from '../keycast/store.js'
import { RelayClient, RelayHttpError } from './client.js'
import { readConnection, readKeys, readPublished, readRelayJson, removeRelayJson, writePublished, writeRelayJson, type Sidecar } from './state.js'
import type { EngageStore } from '../engage/store.js'

export interface RelayEnv {
  library: Library
  dataDir: string
  now(): Date
  engage: EngageStore
  fetch?: typeof fetch
}

export async function clientFor(env: Pick<RelayEnv, 'dataDir' | 'now' | 'fetch'>): Promise<{ client: RelayClient; url: string }> {
  const conn = await readConnection(env.dataDir)
  const keys = await readKeys(env.dataDir)
  if (!conn || !keys) throw new RelayHttpError(409, 'not connected to a relay; connect one in Settings, Relay')
  return { client: new RelayClient(conn.url, keys, env.now, env.fetch), url: conn.url }
}

export interface PlannedFile {
  name: string
  /** A file on disk, or bytes made here (engage.json without comments). */
  file?: string
  data?: Buffer
  size: number
  mtimeMs: number
}

/** The files a recording's share page needs, as they are now. */
export async function planFiles(env: Pick<RelayEnv, 'library' | 'dataDir'>, rec: Recording): Promise<PlannedFile[]> {
  const dir = env.library.folder(rec.id)
  const names = new Set(await readdir(dir).catch(() => [] as string[]))
  const share = await getShare(env.library, rec.id)
  if (!share) throw new RelayHttpError(409, 'this recording is not shared; share it first')
  const settings = await readSettings(env.dataDir)
  const media = await mediaFiles(env.library, rec)
  // The per-video settings are made if the recording has none yet, then travel as the file: the relay's page reads
  // speed, downloads, comments, reactions, view counts, the branded player, the GIF, the transcript and the Noise
  // filter from it exactly as the LAN listener does (share/content.ts, listener.ts).
  const own = await videoSettings(env.library, rec.id)
  const wanted = new Set<string>(['recording.json', 'share.json', 'workspace.json', 'chapters.vtt'])
  // Captions stay when the transcript is hidden from viewers (as on the LAN); the transcript itself does not.
  for (const n of CAPTIONS) wanted.add(n)
  if (own.transcriptShown) wanted.add('transcripts.json')
  if (media.video) wanted.add(media.video)
  if (media.poster) wanted.add(media.poster)
  if (media.gif && own.gifThumbnail) wanted.add(media.gif)
  if (own.download && settings.policy.downloads) wanted.add(MP4)
  for (const n of names) if (/^share-(360|720|1080|2160)\.mp4$/.test(n) || n === 'share-renditions.json') wanted.add(n)
  const avatar = await avatarPush(env.library, rec).catch(() => undefined)
  for (const n of avatar?.files ?? []) wanted.add(n)
  // The interactive demo travels with the steps that are shown: a hidden step's words and picture stay home.
  const demo = await readDemo(env.library, rec.id).catch(() => undefined)
  for (const s of demo ? visibleSteps(demo) : []) wanted.add(s.image)
  // Keystrokes (keycast): the runner's keys sit in recording.json, so while the layer is off for viewers the file goes
  // without them; with it on, the owner's choices and a browser's keys go as keycast.json.
  const withoutKeys = Boolean(rec.keys && rec.keys.length > 0) && !own.keycast
  const out: PlannedFile[] = []
  for (const name of [...wanted].sort()) {
    if (!names.has(name) || (withoutKeys && name === 'recording.json')) continue
    const info = await stat(path.join(dir, name)).catch(() => undefined)
    if (info?.isFile()) out.push({ name, file: path.join(dir, name), size: info.size, mtimeMs: info.mtimeMs })
  }
  // Calls to action, switches and tasks only: comments and the rest travel through sync, merged by id.
  const engage = names.has('engage.json') ? EngageSchema.safeParse(JSON.parse(await readFile(path.join(dir, 'engage.json'), 'utf8').catch(() => '{}'))) : undefined
  if (engage?.success) {
    const data = Buffer.from(`${JSON.stringify({ engage: 1, ctas: engage.data.ctas, tasks: engage.data.tasks, switches: engage.data.switches })}\n`)
    out.push({ name: 'engage.json', data, size: data.length, mtimeMs: 0 })
  }
  if (avatar) out.push({ name: AVATAR_PUSHED, data: avatar.data, size: avatar.data.length, mtimeMs: 0 })
  if (withoutKeys) {
    const data = Buffer.from(`${JSON.stringify({ ...rec, keys: undefined }, null, 2)}\n`)
    out.push({ name: 'recording.json', data, size: data.length, mtimeMs: 0 })
  }
  const pushedKeys = own.keycast ? await pushedSidecar(env.library, rec.id).catch(() => undefined) : undefined
  if (pushedKeys) out.push({ name: 'keycast.json', data: pushedKeys, size: pushedKeys.length, mtimeMs: 0 })
  if (demo) {
    const data = Buffer.from(`${JSON.stringify(publishable(demo))}\n`)
    out.push({ name: DEMO_FILE, data, size: data.length, mtimeMs: 0 })
  }
  return out
}

async function hashOf(file: string): Promise<string> {
  const h = createHash('sha256')
  for await (const part of createReadStream(file)) h.update(part as Buffer)
  return h.digest('hex')
}

/** The plan with hashes, taken from the sidecar's cache when size and mtime are unchanged. */
export async function hashPlan(plan: PlannedFile[], cache: Sidecar['files']): Promise<{ name: string; sha256: string; entry: PlannedFile }[]> {
  const out = []
  for (const entry of plan) {
    const c = cache[entry.name]
    const sha256 = entry.data ? sha256Hex(entry.data) : c && c.size === entry.size && c.mtimeMs === entry.mtimeMs ? c.sha256 : await hashOf(entry.file!)
    out.push({ name: entry.name, sha256, entry })
  }
  return out
}

/** Whether what is published still matches the recording (a cheap check: stats, plus the small files' bytes). */
export async function isCurrent(env: RelayEnv, rec: Recording, side: Sidecar): Promise<boolean> {
  const share = await getShare(env.library, rec.id).catch(() => undefined)
  if (!share || share.shareId !== side.shareId) return false
  const plan = await planFiles(env, rec)
  const hashed = await hashPlan(plan, side.files)
  const have = Object.keys(side.files)
  return hashed.length === have.length && hashed.every((h) => side.files[h.name]?.sha256 === h.sha256)
}

export interface PublishResult {
  recordingId: string
  shareId: string
  url: string
  link: string
  sent: string[]
  skipped: string[]
}

export async function publishRecording(env: RelayEnv, recordingId: string): Promise<PublishResult> {
  const { client, url } = await clientFor(env)
  const rec = await env.library.get(recordingId)
  if (!rec) throw new RelayHttpError(404, `no recording ${recordingId}`)
  const share = await getShare(env.library, recordingId)
  if (!share) throw new RelayHttpError(409, 'this recording is not shared; share it first')
  const side = await readRelayJson(env.library, recordingId)
  const hashed = await hashPlan(await planFiles(env, rec), side?.url === url ? side.files : {})
  const remote = await client.json<{ files: Record<string, { sha256: string }> }>('GET', `/relay-api/recordings/${encodeURIComponent(recordingId)}`).catch((e: unknown) => {
    if (e instanceof RelayHttpError && e.status === 404) return { files: {} as Record<string, { sha256: string }> }
    throw e
  })
  const sent: string[] = []
  const skipped: string[] = []
  for (const h of hashed) {
    if (remote.files[h.name]?.sha256 === h.sha256) skipped.push(h.name)
    else {
      await client.putFile(recordingId, h.name, h.entry.data ? { data: h.entry.data } : { file: h.entry.file! })
      sent.push(h.name)
    }
  }
  await client.json('POST', `/relay-api/recordings/${encodeURIComponent(recordingId)}/publish`, { files: hashed.map((h) => ({ name: h.name, sha256: h.sha256 })) })
  const now = env.now().toISOString()
  const files = Object.fromEntries(hashed.map((h) => [h.name, { sha256: h.sha256, size: h.entry.size, mtimeMs: h.entry.mtimeMs }]))
  const keepSent = side?.url === url && side.shareId === share.shareId ? side.sent : undefined
  await writeRelayJson(env.library, recordingId, { relay: 1, url, shareId: share.shareId, publishedAt: side?.publishedAt ?? now, files, sent: keepSent ?? { comments: {}, reactions: [], follows: {} } })
  const published = await readPublished(env.dataDir)
  const link = `${url}/v/${share.shareId}`
  await writePublished(env.dataDir, { items: { ...published.items, [recordingId]: { shareId: share.shareId, title: rec.title, publishedAt: side?.publishedAt ?? now, url: link } } })
  return { recordingId, shareId: share.shareId, url, link, sent, skipped }
}

/** Take a recording down from the relay and forget it here; fine when it is already gone from the relay. */
export async function unpublishRecording(env: RelayEnv, recordingId: string): Promise<{ removed: boolean }> {
  const { client } = await clientFor(env)
  let removed = true
  try {
    await client.json('DELETE', `/relay-api/recordings/${encodeURIComponent(recordingId)}`)
  } catch (error) {
    if (!(error instanceof RelayHttpError && error.status === 404)) throw error
    removed = false
  }
  const published = await readPublished(env.dataDir)
  const { [recordingId]: _gone, ...rest } = published.items
  await writePublished(env.dataDir, { items: rest })
  await removeRelayJson(env.library, recordingId).catch(() => undefined)
  return { removed }
}
