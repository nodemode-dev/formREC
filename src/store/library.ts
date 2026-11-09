/**
 * The library: one folder per froom under <data>/frooms/<id>/ holding
 * froom.json, the video, captions.vtt, chapters.vtt and (for agent-made
 * frooms) the walkthrough it was made from.
 */
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { FroomSchema, type Froom } from '../model/froom.js'
import { captionsVtt, chaptersVtt } from '../captions/vtt.js'

const ID = /^[a-z0-9][a-z0-9-]{0,80}$/

export function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return slug === '' ? 'froom' : slug
}

/** A new id: the title's slug, the date and a short random tail. */
export function newId(title: string, now: Date = new Date()): string {
  const day = now.toISOString().slice(0, 10)
  return `${slugify(title)}-${day}-${randomBytes(3).toString('hex')}`
}

export class Library {
  constructor(readonly dataDir: string) {}

  get root(): string {
    return path.join(this.dataDir, 'frooms')
  }

  /** The folder for id; throws on anything that is not a froom id. */
  folder(id: string): string {
    if (!ID.test(id)) throw new Error(`not a froom id: ${id}`)
    return path.join(this.root, id)
  }

  async prepare(id: string): Promise<string> {
    const dir = this.folder(id)
    await mkdir(dir, { recursive: true })
    return dir
  }

  /** Write froom.json and both tracks, each atomically. */
  async save(froom: Froom): Promise<Froom> {
    const valid = FroomSchema.parse(froom)
    const dir = await this.prepare(valid.id)
    await atomicWrite(path.join(dir, 'captions.vtt'), captionsVtt(valid.chapters))
    await atomicWrite(path.join(dir, 'chapters.vtt'), chaptersVtt(valid.chapters))
    await atomicWrite(path.join(dir, 'froom.json'), `${JSON.stringify(valid, null, 2)}\n`)
    return valid
  }

  async get(id: string): Promise<Froom | undefined> {
    try {
      const text = await readFile(path.join(this.folder(id), 'froom.json'), 'utf8')
      return FroomSchema.parse(JSON.parse(text))
    } catch (error) {
      if (isMissing(error)) return undefined
      throw new Error(`froom ${id} is unreadable: ${(error as Error).message}`)
    }
  }

  /** Every readable froom, newest first. Unreadable folders are skipped. */
  async list(): Promise<Froom[]> {
    const names = await readdir(this.root).catch((error: unknown) => {
      if (isMissing(error)) return [] as string[]
      throw error
    })
    const frooms = await Promise.all(
      names.filter((n) => ID.test(n)).map((n) => this.get(n).catch(() => undefined)),
    )
    return frooms
      .filter((f): f is Froom => f !== undefined)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  /** A file inside a froom's folder, by a fixed name only. */
  file(id: string, name: 'video.webm' | 'captions.vtt' | 'chapters.vtt' | 'froom.json' | 'walkthrough.json'): string {
    return path.join(this.folder(id), name)
  }

  async remove(id: string): Promise<void> {
    await rm(this.folder(id), { recursive: true, force: true })
  }
}

export async function atomicWrite(file: string, data: string | Uint8Array): Promise<void> {
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmp, data)
  await rename(tmp, file)
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}
