/**
 * Which phone made which unsaved take. A phone records into its own studio session (never the host's room), and may
 * write, save or discard only a take it started. Kept in <data>/phone/takes.json so a take survives a restart; a take
 * leaves the list when it is saved or discarded (an abandoned one is swept with the library's orphans after a day).
 */
import { z } from 'zod'
import { readFeatureJson, writeFeatureJson } from '../store.js'

/** Unsaved takes one phone may hold at a time. */
export const OPEN_TAKES = 3

const TakeSchema = z.object({ id: z.string(), device: z.string(), created: z.string() })
const FileSchema = z.object({ takes: z.array(TakeSchema) })
export type PhoneTake = z.infer<typeof TakeSchema>

export class PhoneTakes {
  private cache: PhoneTake[] | undefined
  private writing: Promise<unknown> = Promise.resolve()

  constructor(private readonly dataDir: string) {}

  async list(): Promise<PhoneTake[]> {
    if (!this.cache) this.cache = (await readFeatureJson(this.dataDir, 'phone', 'takes', FileSchema).catch(() => undefined))?.takes ?? []
    return this.cache
  }

  async ofDevice(device: string): Promise<PhoneTake[]> {
    return (await this.list()).filter((t) => t.device === device)
  }

  /** True only when this device started this take. */
  async owns(device: string, id: string): Promise<boolean> {
    return (await this.list()).some((t) => t.id === id && t.device === device)
  }

  add(take: PhoneTake): Promise<PhoneTake[]> {
    return this.change((all) => [...all, take])
  }

  remove(id: string): Promise<PhoneTake[]> {
    return this.change((all) => all.filter((t) => t.id !== id))
  }

  private change(fn: (all: PhoneTake[]) => PhoneTake[]): Promise<PhoneTake[]> {
    const run = this.writing.catch(() => undefined).then(async () => {
      const next = fn(await this.list())
      this.cache = next
      await writeFeatureJson(this.dataDir, 'phone', 'takes', FileSchema, { takes: next })
      return next
    })
    this.writing = run
    return run
  }
}
