/**
 * What a relay keeps of a published recording: staging, the atomic commit, the manifest and removal.
 * A publish is two steps. Files arrive one by one (chunks, each checked against its X-FormRec-Sha256) into
 * <data>/relay/staging/<id>/; then the publish names the full set of files with their SHA-256 and the relay checks
 * every one, moves them into <data>/recordings/<id>/ with a rename each (sealing media first when it has a seal key),
 * writes recording.json and share.json last, and points the share index at the recording. A viewer never sees a
 * recording without its recording.json. relay-manifest.json in the folder records the plain hashes (a sealed file's
 * bytes differ), which key published it and when.
 */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Transform, Writable } from 'node:stream'
import type { IncomingMessage } from 'node:http'
import { z } from 'zod'
import { atomicWrite, type Library } from '../store/library.js'
import { appendText, plainLength, plainSize, plainStream, readBytes, readText } from '../store/sealed.js'
import { RecordingSchema, type Recording } from '../model/recording.js'
import { EngageSchema } from '../features/engage/model.js'
import { IndexSchema, ShareSchema, type Share } from '../features/share/model.js'
import { forgetRecording } from '../features/share/store.js'
import { readFeatureJson, writeFeatureJson } from '../features/store.js'
import { allowed, isMedia, RELAY_OWN, SHA256 } from './allow.js'
import type { Capture } from './changes.js'
import { openSealed, sealFile } from './seal.js'

export class RelayError extends Error {
  constructor(readonly status: number, message: string, readonly detail?: unknown) {
    super(message)
  }
}

const ManifestSchema = z.object({
  id: z.string(),
  shareId: z.string(),
  publishedBy: z.string(),
  publishedAt: z.string(),
  files: z.record(z.string(), z.object({ sha256: z.string(), bytes: z.number() })),
})
export type Manifest = z.infer<typeof ManifestSchema>

export interface Publisher {
  keyId: string
  owner: boolean
}

/** The largest chunk a sealed relay takes in one request (installs send 16 MiB chunks; Cloud Run's request cap is 32 MiB). */
const SEALED_CHUNK_MAX = 64 * 1024 * 1024

async function hashFile(file: string): Promise<string> {
  const h = createHash('sha256')
  for await (const part of plainStream(file)) h.update(part as Buffer)
  return h.digest('hex')
}

/** The picture file the share page plays for this recording, by the rule share's mediaFiles uses. */
function mainVideo(rec: Recording): string | undefined {
  return rec.video ?? (rec.tracks.length === 0 ? 'video.webm' : rec.tracks.find((t) => t.kind === 'mic')?.file)
}

export class RelayStore {
  private locks = new Map<string, Promise<unknown>>()

  constructor(
    readonly library: Library,
    readonly dataDir: string,
    private readonly capture: Capture,
    private readonly sealKey: Buffer | undefined,
    private readonly now: () => Date,
  ) {}

  private locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(id) ?? Promise.resolve()).then(fn)
    this.locks.set(id, run.catch(() => undefined))
    return run
  }

  stagingDir(id: string): string {
    this.library.folder(id)
    return path.join(this.dataDir, 'relay', 'staging', id)
  }

  async manifest(id: string): Promise<Manifest | undefined> {
    try {
      return ManifestSchema.parse(JSON.parse(await readText(path.join(this.library.folder(id), 'relay-manifest.json'))))
    } catch {
      return undefined
    }
  }

  /** Every published recording this key may see (the owner sees all). */
  async list(publisher: Publisher): Promise<Manifest[]> {
    const out: Manifest[] = []
    for (const name of await readdir(this.library.root).catch(() => [] as string[])) {
      const m = await this.manifest(name).catch(() => undefined)
      if (m && (publisher.owner || m.publishedBy === publisher.keyId)) out.push(m)
    }
    return out.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
  }

  private mayChange(m: Manifest | undefined, p: Publisher): void {
    if (m && !p.owner && m.publishedBy !== p.keyId) throw new RelayError(403, 'another key published this recording')
  }

  /** One chunk of one file into staging; offset 0 starts the file over, later offsets must continue it. */
  async stage(id: string, name: string, offset: number, body: IncomingMessage, claimedSha: string, publisher: Publisher): Promise<{ bytes: number; size: number }> {
    const rule = allowed(name)
    if (!rule) throw new RelayError(400, `${name} is not a file a relay takes`)
    this.mayChange(await this.manifest(id), publisher)
    const dir = this.stagingDir(id)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const file = path.join(dir, name)
    // A sealed relay keeps a staged file sealed too: each chunk is one record (store/sealed.ts appendText), held whole in
    // memory for the moment between its last byte and its seal, so a chunk is capped (the installs send 16 MiB ones).
    const sealed = Boolean(this.sealKey)
    const have = offset === 0 ? 0 : await plainLength(file, true).catch(() => undefined)
    if (have === undefined || have !== offset) throw new RelayError(409, `the staged ${name} is ${have ?? 'not there'} bytes, not ${offset}`, { size: have ?? 0 })
    const chunk = `${file}.chunk`
    const hash = createHash('sha256')
    const held: Buffer[] = []
    let bytes = 0
    const meter = new Transform({
      transform(part: Buffer, _enc, done) {
        bytes += part.length
        hash.update(part)
        if (sealed) held.push(part)
        done(offset + bytes > rule.max ? new RelayError(413, `${name} is larger than ${rule.max} bytes`) : sealed && bytes > SEALED_CHUNK_MAX ? new RelayError(413, `a chunk of ${name} is larger than ${SEALED_CHUNK_MAX} bytes`) : null, part)
      },
    })
    try {
      await pipeline(body, meter, sealed ? new Writable({ write: (_part, _enc, done) => done() }) : createWriteStream(chunk, { mode: 0o600 }))
      if (hash.digest('hex') !== claimedSha) throw new RelayError(400, 'the body does not match X-FormRec-Sha256')
      if (sealed) {
        if (offset === 0) await rm(file, { force: true })
        await appendText(file, Buffer.concat(held))
      } else if (offset === 0) await rename(chunk, file)
      else {
        await pipeline(createReadStream(chunk), createWriteStream(file, { flags: 'a', mode: 0o600 }))
        await rm(chunk, { force: true })
      }
    } catch (error) {
      await rm(chunk, { force: true })
      throw error
    }
    return { bytes, size: offset + bytes }
  }

  async commit(id: string, list: { name: string; sha256: string }[], publisher: Publisher): Promise<{ shareId: string; created: boolean; files: number }> {
    return this.locked(id, () => this.commitNow(id, list, publisher))
  }

  private async commitNow(id: string, list: { name: string; sha256: string }[], publisher: Publisher): Promise<{ shareId: string; created: boolean; files: number }> {
    const dest = this.library.folder(id)
    const stage = this.stagingDir(id)
    const old = await this.manifest(id)
    this.mayChange(old, publisher)
    const names = new Set(list.map((f) => f.name))
    if (names.size !== list.length) throw new RelayError(400, 'a file is named twice')
    for (const f of list) {
      if (!allowed(f.name)) throw new RelayError(400, `${f.name} is not a file a relay takes`)
      if (!SHA256.test(f.sha256)) throw new RelayError(400, `${f.name}: sha256 must be 64 hex digits`)
    }
    // Every file is either staged (checked now) or already here with the same hash.
    const staged = new Set<string>()
    const bad: string[] = []
    for (const f of list) {
      const s = path.join(stage, f.name)
      if ((await stat(s).catch(() => undefined))?.isFile()) {
        if ((await hashFile(s)) === f.sha256) staged.add(f.name)
        else bad.push(f.name)
      } else if (old?.files[f.name]?.sha256 !== f.sha256) bad.push(f.name)
    }
    if (bad.length) throw new RelayError(409, `these files are missing or do not match: ${bad.join(', ')}`, { missing: bad })
    const shaOf = (name: string): string => list.find((f) => f.name === name)!.sha256
    const text = async (name: string): Promise<string> => {
      if (staged.has(name)) return readText(path.join(stage, name))
      if (name === 'share.json' || name === 'recording.json') return readText(path.join(dest, name))
      throw new RelayError(400, `${name} is required`)
    }
    if (!names.has('recording.json') || !names.has('share.json')) throw new RelayError(400, 'a publish needs recording.json and share.json')
    let rec: Recording
    let share: Share
    try {
      rec = RecordingSchema.parse(JSON.parse(await text('recording.json')))
      share = ShareSchema.parse(JSON.parse(await text('share.json')))
    } catch (error) {
      throw new RelayError(400, `recording.json or share.json is not valid: ${(error as Error).message.slice(0, 200)}`)
    }
    if (rec.id !== id) throw new RelayError(400, 'recording.json names another recording')
    const main = mainVideo(rec)
    for (const f of list) {
      if (allowed(f.name)!.main && f.name !== main) throw new RelayError(400, `${f.name} is not this recording's picture`)
    }
    const index = (await readFeatureJson(this.dataDir, 'share', 'index', IndexSchema))?.shares ?? {}
    if (index[share.shareId] && index[share.shareId] !== id) throw new RelayError(409, 'this share id belongs to another recording')

    await mkdir(dest, { recursive: true, mode: 0o700 })
    const last = ['recording.json', 'share.json']
    const order = [...list.filter((f) => !last.includes(f.name) && f.name !== 'engage.json'), ...last.map((n) => list.find((f) => f.name === n)!)]
    for (const f of order) {
      if (!staged.has(f.name)) continue
      const from = path.join(stage, f.name)
      const to = path.join(dest, f.name)
      if (this.sealKey && isMedia(f.name)) {
        await this.sealInto(from, to)
        await rm(from, { force: true })
      } else if (this.sealKey) {
        await atomicWrite(to, await readBytes(from))
        await rm(from, { force: true })
      } else {
        await rename(from, to)
      }
    }
    if (staged.has('engage.json') || names.has('engage.json')) {
      const raw = staged.has('engage.json') ? await readText(path.join(stage, 'engage.json')) : undefined
      if (raw) {
        const owner = EngageSchema.parse(JSON.parse(raw))
        await this.capture.mergeFromOwner(id, { ctas: owner.ctas, tasks: owner.tasks, switches: owner.switches }, [])
      }
    }
    // What this publish no longer lists is taken away (a transcript hidden since, a download turned off), except
    // the files the relay itself made.
    for (const name of await readdir(dest).catch(() => [] as string[])) {
      if (!names.has(name) && allowed(name) && !RELAY_OWN.test(name)) await rm(path.join(dest, name), { force: true })
    }
    const first = !old
    const files = Object.fromEntries(list.map((f) => [f.name, { sha256: shaOf(f.name), bytes: staged.has(f.name) ? (-1) : (old?.files[f.name]?.bytes ?? 0) }]))
    for (const f of list) {
      if (staged.has(f.name)) files[f.name]!.bytes = await this.plainSize(path.join(dest, f.name), f.name)
    }
    const manifest: Manifest = { id, shareId: share.shareId, publishedBy: old?.publishedBy ?? publisher.keyId, publishedAt: this.now().toISOString(), files }
    await atomicWrite(path.join(dest, 'relay-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    const kept = Object.fromEntries(Object.entries(index).filter(([, rec2]) => rec2 !== id))
    await writeFeatureJson(this.dataDir, 'share', 'index', IndexSchema, { shares: { ...kept, [share.shareId]: id } })
    await rm(stage, { recursive: true, force: true })
    this.library.events.emit('saved', rec)
    return { shareId: share.shareId, created: first, files: list.length }
  }

  private async plainSize(file: string, name: string): Promise<number> {
    if (this.sealKey && isMedia(name)) {
      const src = await openSealed(file, this.sealKey).catch(() => undefined)
      if (src) return src.size
    }
    return plainSize(file)
  }

  /** Seal one media file into place (to is written whole, then renamed over). */
  private async sealInto(from: string, to: string): Promise<void> {
    const tmp = `${to}.seal`
    await sealFile(from, tmp, this.sealKey!, { size: await plainLength(from), read: () => plainStream(from) })
    await rename(tmp, to)
  }

  /** The owner's recorded reply, staged like any file, joins the recording's folder when its comment arrives. */
  async adoptReply(id: string, name: string): Promise<boolean> {
    if (!/^engage-reply-[a-z0-9]{6,24}\.webm$/.test(name)) return false
    const from = path.join(this.stagingDir(id), name)
    if (!(await stat(from).catch(() => undefined))?.isFile()) return false
    const to = path.join(this.library.folder(id), name)
    if (this.sealKey) {
      await this.sealInto(from, to)
      await rm(from, { force: true })
    } else {
      await rename(from, to)
    }
    return true
  }

  /** Hand a published recording to another key (the link, the share id and the files stay as they are). */
  async reassign(id: string, keyId: string): Promise<void> {
    await this.locked(id, async () => {
      const m = await this.manifest(id)
      if (!m) return
      await atomicWrite(path.join(this.library.folder(id), 'relay-manifest.json'), `${JSON.stringify({ ...m, publishedBy: keyId }, null, 2)}\n`)
    })
  }

  async remove(id: string, publisher: Publisher): Promise<boolean> {
    return this.locked(id, async () => {
      const m = await this.manifest(id)
      this.mayChange(m, publisher)
      const had = await this.library.exists(id)
      await rm(this.stagingDir(id), { recursive: true, force: true })
      if (!m && !publisher.owner) return false
      await this.library.remove(id)
      await forgetRecording(this.dataDir, id)
      return had
    })
  }
}
