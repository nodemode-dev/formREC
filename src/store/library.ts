/**
 * The library: one folder per recording under <data>/recordings/<id>/ holding
 * recording.json, the video, captions.vtt, chapters.vtt and (for agent-made
 * recordings) the walkthrough it was made from.
 */
import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { Events, FeatureEvents } from '../features/types.js'
import { RecordingSchema, TRACK_FILE, TRACK_ID, trackFileName, type Recording, type RecordingInput, type TrackFormat } from '../model/recording.js'
import { captionsVtt, chaptersVtt } from '../captions/vtt.js'
import { readText, writeAtomic } from './sealed.js'

const ID = /^[a-z0-9][a-z0-9-]{0,80}$/

/** An id that cannot name anything in the library. */
export class BadId extends Error {}

export function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return slug === '' ? 'formrec' : slug
}

/** A new id: the title's slug, the date and a short random tail. */
export function newId(title: string, now: Date = new Date()): string {
  const day = now.toISOString().slice(0, 10)
  return `${slugify(title)}-${day}-${randomBytes(3).toString('hex')}`
}

export class Library {
  /** Features listen here for recordings saved and removed (src/features/types.ts). */
  readonly events: Events = new EventEmitter() as Events

  constructor(readonly dataDir: string) {}

  get root(): string {
    return path.join(this.dataDir, 'recordings')
  }

  /** The folder for id; throws on anything that is not a recording id. */
  folder(id: string): string {
    if (!ID.test(id)) throw new BadId(`not a recording id: ${id}`)
    return path.join(this.root, id)
  }

  async prepare(id: string): Promise<string> {
    const dir = this.folder(id)
    // Recordings are private to the person running formrec: 0700 folders, 0600 files.
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 })
    await mkdir(dir, { recursive: true, mode: 0o700 })
    return dir
  }

  /** Whether id has a saved recording.json (an upload alone does not count). */
  async exists(id: string): Promise<boolean> {
    return stat(path.join(this.folder(id), 'recording.json')).then(() => true, () => false)
  }

  /**
   * Remove folders that never became a recording (an upload whose details never
   * arrived) once they are older than maxAgeMs. Returns the removed ids. A folder
   * holding a studio take (session.json or any track file) is never swept: an
   * unsaved take is recovered or discarded only on request (P-04).
   */
  async sweepOrphans(maxAgeMs: number, now = Date.now()): Promise<string[]> {
    const names = await readdir(this.root).catch(() => [] as string[])
    const removed: string[] = []
    for (const name of names.filter((n) => ID.test(n))) {
      if (await this.exists(name)) continue
      const inside = await readdir(path.join(this.root, name)).catch(() => [] as string[])
      if (inside.some((f) => f === 'session.json' || TRACK_FILE.test(f))) continue
      const info = await stat(path.join(this.root, name)).catch(() => undefined)
      if (info && now - info.mtimeMs > maxAgeMs) {
        await this.remove(name)
        removed.push(name)
      }
    }
    return removed
  }

  /** Write recording.json and both tracks, each atomically. */
  async save(rec: RecordingInput): Promise<Recording> {
    const valid = RecordingSchema.parse(rec)
    const dir = await this.prepare(valid.id)
    await atomicWrite(path.join(dir, 'captions.vtt'), captionsVtt(valid.chapters))
    await atomicWrite(path.join(dir, 'chapters.vtt'), chaptersVtt(valid.chapters))
    await atomicWrite(path.join(dir, 'recording.json'), `${JSON.stringify(valid, null, 2)}\n`)
    this.announce('saved', valid)
    return valid
  }

  /** Listeners are features; one that throws must not fail a save or a removal. */
  private announce<K extends keyof FeatureEvents>(name: K, ...args: FeatureEvents[K]): void {
    try {
      ;(this.events.emit as (event: K, ...rest: FeatureEvents[K]) => boolean)(name, ...args)
    } catch {
      // ignored on purpose
    }
  }

  async get(id: string): Promise<Recording | undefined> {
    try {
      const text = await readText(path.join(this.folder(id), 'recording.json'))
      return RecordingSchema.parse(JSON.parse(text))
    } catch (error) {
      if (isMissing(error)) return undefined
      throw new Error(`recording ${id} is unreadable: ${(error as Error).message}`)
    }
  }

  /** Every readable rec, newest first. Unreadable folders are skipped. */
  async list(): Promise<Recording[]> {
    const names = await readdir(this.root).catch((error: unknown) => {
      if (isMissing(error)) return [] as string[]
      throw error
    })
    const recordings = await Promise.all(
      names.filter((n) => ID.test(n)).map((n) => this.get(n).catch(() => undefined)),
    )
    return recordings
      .filter((f): f is Recording => f !== undefined)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  /** A file inside a recording's folder, by a fixed name only. */
  file(id: string, name: 'video.webm' | 'captions.vtt' | 'chapters.vtt' | 'recording.json' | 'walkthrough.json'): string {
    return path.join(this.folder(id), name)
  }

  /** A track's file inside a recording's folder; the track id is checked. WebM unless the track is MP4. */
  trackFile(id: string, trackId: string, format: TrackFormat = 'webm'): string {
    if (!TRACK_ID.test(trackId)) throw new BadId(`not a track id: ${trackId}`)
    return path.join(this.folder(id), trackFileName(trackId, format))
  }

  async remove(id: string): Promise<void> {
    const had = await this.exists(id)
    await rm(this.folder(id), { recursive: true, force: true })
    if (had) this.announce('removed', id)
  }
}

/** Write a file whole, atomically and privately; sealed when it sits in a relay's sealed data folder (store/sealed.ts). */
export async function atomicWrite(file: string, data: string | Uint8Array): Promise<void> {
  await writeAtomic(file, data)
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}
