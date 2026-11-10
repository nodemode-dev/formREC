/**
 * Screenshots (R1-53): a still of the screen or the camera, kept like a recording but in its own folder,
 * <data>/studio/screenshots/<id>.png beside <id>.json. Ids are made here (newId), never taken from a request; the
 * image must be a PNG (its signature is checked) and at most SHOT_LIMIT bytes. Files 0600, the folder 0700.
 */
import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { atomicWrite, newId } from '../store/library.js'

export const SHOT_LIMIT = 24 * 1024 * 1024
export const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const SHOT_ID = /^[a-z0-9][a-z0-9-]{0,80}$/

export const ShotSchema = z.object({
  formrec: z.literal(1),
  id: z.string().regex(SHOT_ID),
  kind: z.literal('screenshot'),
  title: z.string().min(1).max(200),
  source: z.enum(['screen', 'camera', 'stage']),
  width: z.number().int().min(1).max(16384),
  height: z.number().int().min(1).max(16384),
  bytes: z.number().int().min(1),
  createdAt: z.string(),
})
export type Shot = z.infer<typeof ShotSchema>

export const NewShotSchema = z.object({
  title: z.string().min(1).max(200).default('Screenshot'),
  source: z.enum(['screen', 'camera', 'stage']).default('stage'),
})

export class ShotError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

/** Width and height from a PNG's IHDR chunk. */
export function pngSize(data: Buffer): { width: number; height: number } {
  if (data.length < 24 || !data.subarray(0, 8).equals(PNG_MAGIC) || data.subarray(12, 16).toString('latin1') !== 'IHDR') {
    throw new ShotError(415, 'a screenshot must be a PNG')
  }
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
}

export class Screenshots {
  constructor(readonly dataDir: string, private readonly clock: () => number = Date.now) {}

  get dir(): string {
    return path.join(this.dataDir, 'studio', 'screenshots')
  }

  private file(id: string, ext: 'png' | 'json'): string {
    if (!SHOT_ID.test(id)) throw new ShotError(404, `no screenshot ${id}`)
    return path.join(this.dir, `${id}.${ext}`)
  }

  async add(input: z.input<typeof NewShotSchema>, data: Buffer): Promise<Shot> {
    const details = NewShotSchema.parse(input)
    if (data.length > SHOT_LIMIT) throw new ShotError(413, `a screenshot may be at most ${SHOT_LIMIT} bytes`)
    const { width, height } = pngSize(data)
    const shot = ShotSchema.parse({
      formrec: 1, id: newId(details.title, new Date(this.clock())), kind: 'screenshot', title: details.title, source: details.source,
      width, height, bytes: data.length, createdAt: new Date(this.clock()).toISOString(),
    })
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    await atomicWrite(this.file(shot.id, 'png'), data)
    await atomicWrite(this.file(shot.id, 'json'), `${JSON.stringify(shot, null, 2)}\n`)
    return shot
  }

  async get(id: string): Promise<Shot> {
    const text = await readFile(this.file(id, 'json'), 'utf8').catch(() => {
      throw new ShotError(404, `no screenshot ${id}`)
    })
    return ShotSchema.parse(JSON.parse(text))
  }

  async image(id: string): Promise<Buffer> {
    await this.get(id)
    return readFile(this.file(id, 'png'))
  }

  async list(): Promise<Shot[]> {
    const names = await readdir(this.dir).catch(() => [] as string[])
    const shots = await Promise.all(names.filter((n) => n.endsWith('.json')).map((n) => this.get(n.slice(0, -5)).catch(() => undefined)))
    return shots.filter((s): s is Shot => s !== undefined).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  async rename(id: string, title: string): Promise<Shot> {
    const next = ShotSchema.parse({ ...(await this.get(id)), title })
    await atomicWrite(this.file(id, 'json'), `${JSON.stringify(next, null, 2)}\n`)
    return next
  }

  async remove(id: string): Promise<boolean> {
    await this.get(id)
    await rm(this.file(id, 'png'), { force: true })
    await rm(this.file(id, 'json'), { force: true })
    return true
  }
}
