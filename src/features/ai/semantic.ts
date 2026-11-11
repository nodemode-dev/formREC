/**
 * Search inside recordings: the index and the hybrid search over it.
 *
 * The index lives in <data>/ai/index/: per recording a manifest <id>.json (the model id that made the vectors, their size,
 * a signature of the files it was made from, the chunks with their start and end in ms, and how many chunks have vectors)
 * and <id>.f32 (the vectors, Float32 little-endian, one after another, in chunk order). A different model id, a different
 * signature or fewer vectors than chunks means the recording is queued again; vectors of chunks whose text did not change
 * are reused, which is also how an interrupted build resumes: the vectors written so far are reused by the next one.
 *
 * Building is a background queue, one recording at a time. It runs when a recording is saved, when the recording's
 * transcript, comments or documents change (the periodic check compares file signatures), at start-up for anything stale,
 * and before a search (bounded wait). A removed recording's files are removed with it.
 *
 * Search is hybrid: BM25 over the chunks' words and cosine over the vectors, each a ranked list, merged by reciprocal
 * rank fusion (score = sum of 1 / (60 + rank)). Without vectors (the provider is down, or a recording is not embedded yet)
 * the keyword list alone ranks. Filters: recording, space, tag, date and person.
 */
import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import type { Library } from '../../store/library.js'
import { atomicWrite } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { featureDir } from '../store.js'
import { buildChunks, hashText, type Chunk } from './chunks.js'
import { cosine, embedderFor } from './embed.js'
import { clock } from './material.js'
import type { EmbeddingProvider, Fetch } from './provider.js'
import type { EmbeddingSettings } from './schema.js'
import { EmbeddingSettingsSchema } from './schema.js'
import { words } from './text.js'

const BATCH = 32
const RRF_K = 60
const POOL = 100
const RETRY_AFTER_MS = 60_000
const SIDE_FILES = ['recording.json', 'transcripts.json', 'engage.json', 'ai.json', 'studio.json']

const ChunkSchema = z.object({
  kind: z.enum(['title', 'chapter', 'transcript', 'comment', 'document']),
  startMs: z.number().min(0),
  endMs: z.number().min(0),
  speaker: z.string().max(80).optional(),
  text: z.string().max(20_000),
  h: z.string().max(40),
})
const ManifestSchema = z.object({
  ai: z.literal('index-1'),
  recordingId: z.string(),
  model: z.string(),
  dims: z.number().int().min(0),
  sig: z.string(),
  chunks: z.array(ChunkSchema),
  embedded: z.number().int().min(0),
  people: z.array(z.string()).default([]),
  builtAt: z.string(),
  error: z.string().optional(),
  errorAt: z.string().optional(),
})
export type Manifest = z.infer<typeof ManifestSchema>

export interface SearchFilters {
  /** One recording. */
  id?: string
  space?: string
  tag?: string
  /** Dates as YYYY-MM-DD, inclusive, on the recording's creation day. */
  from?: string
  to?: string
  /** A person's name (a track's, a speaker's, a commenter's), matched without regard to case. */
  person?: string
}

export interface Moment {
  recordingId: string
  title: string
  atMs: number
  endMs: number
  kind: Chunk['kind']
  speaker?: string
  text: string
  score: number
  /** m:ss */
  time: string
  /** formrec://f/<id>?t=<seconds>, the deep link the documents feature resolves. */
  link: string
  /** Which lists ranked it: keyword (BM25), meaning (vectors). */
  via: ('keyword' | 'meaning')[]
}

export interface SearchResult {
  hits: Moment[]
  mode: 'hybrid' | 'keyword'
  model: string
  indexed: number
  pending: number
  warning?: string
}

export interface IndexStatus {
  model: string
  recordings: number
  chunks: number
  embedded: number
  pending: number
  errors: { id: string; error: string }[]
  warning?: string
}

export interface SemanticDeps {
  library: Library
  dataDir: string
  embeddings(): Promise<EmbeddingSettings>
  fetcher?: Fetch
  now?(): Date
}

interface Loaded {
  key: string
  manifest: Manifest
  vectors: Float32Array
  /** How many leading chunks have a vector in the file (the manifest's claim, held to what the file really holds). */
  embedded: number
  tokens: string[][]
}

export const momentLink = (id: string, atMs: number): string => `formrec://f/${id}?t=${Math.floor(atMs / 1000)}`

export class SemanticIndex {
  private readonly queue = new Set<string>()
  private readonly forced = new Set<string>()
  private readonly removed = new Set<string>()
  private running: Promise<void> | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  private readonly cache = new Map<string, Loaded>()
  private configError: string | undefined

  constructor(private readonly deps: SemanticDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date()
  }

  private async dir(): Promise<string> {
    const dir = path.join(await featureDir(this.deps.dataDir, 'ai'), 'index')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    return dir
  }

  /** The embedder Settings asks for; a bad setting is remembered and reported, and nothing is embedded meanwhile. */
  private async provider(): Promise<EmbeddingProvider | undefined> {
    try {
      const settings = EmbeddingSettingsSchema.parse(await this.deps.embeddings())
      const provider = embedderFor(settings, this.deps.fetcher)
      this.configError = undefined
      return provider
    } catch (error) {
      this.configError = (error as Error).message
      return undefined
    }
  }

  // Files -------------------------------------------------------------------------------------------------------------

  private async readManifest(id: string): Promise<Manifest | undefined> {
    try {
      return ManifestSchema.parse(JSON.parse(await readFile(path.join(await this.dir(), `${id}.json`), 'utf8')))
    } catch {
      return undefined
    }
  }

  private async readVectors(id: string, manifest: Manifest): Promise<Float32Array> {
    try {
      const buf = await readFile(path.join(await this.dir(), `${id}.f32`))
      const count = Math.floor(buf.byteLength / 4)
      const copy = buf.buffer.slice(buf.byteOffset, buf.byteOffset + count * 4)
      const all = new Float32Array(copy)
      return all.subarray(0, Math.min(all.length, manifest.embedded * manifest.dims))
    } catch {
      return new Float32Array(0)
    }
  }

  private async writeFiles(id: string, manifest: Manifest, vectors: Float32Array): Promise<void> {
    const dir = await this.dir()
    await atomicWrite(path.join(dir, `${id}.f32`), new Uint8Array(vectors.buffer, vectors.byteOffset, vectors.byteLength))
    await atomicWrite(path.join(dir, `${id}.json`), `${JSON.stringify(manifest)}\n`)
    this.cache.delete(id)
  }

  private async removeFiles(id: string): Promise<void> {
    const dir = await this.dir()
    await rm(path.join(dir, `${id}.json`), { force: true })
    await rm(path.join(dir, `${id}.f32`), { force: true })
    this.cache.delete(id)
  }

  /** The files a recording's chunks come from, as one string: any change to them changes it. */
  private async signature(id: string): Promise<string> {
    const parts = await Promise.all(SIDE_FILES.map(async (name) => {
      try {
        const s = await stat(path.join(this.deps.library.folder(id), name))
        return `${name}:${Math.floor(s.mtimeMs)}:${s.size}`
      } catch {
        return `${name}:-`
      }
    }))
    return parts.join('|')
  }

  // Building ----------------------------------------------------------------------------------------------------------

  /** Queue a recording (after a save or a change to its transcript). */
  enqueue(id: string, force = false): void {
    this.removed.delete(id)
    this.queue.add(id)
    if (force) this.forced.add(id)
    this.kick()
  }

  /** A recording was removed: its index goes, and a build in flight does not write it back. */
  async remove(id: string): Promise<void> {
    this.removed.add(id)
    this.queue.delete(id)
    this.forced.delete(id)
    await this.removeFiles(id)
  }

  private kick(): void {
    if (this.running) return
    this.running = this.drain().finally(() => {
      this.running = undefined
      if (this.queue.size > 0) this.kick()
    })
  }

  private async drain(): Promise<void> {
    while (this.queue.size > 0) {
      const id = this.queue.values().next().value as string
      this.queue.delete(id)
      const force = this.forced.delete(id)
      try {
        await this.build(id, force)
      } catch (error) {
        process.stderr.write(`formrec: the search index for ${id} was not built: ${(error as Error).message}\n`)
      }
    }
  }

  /** Resolves when the queue is empty and nothing is being built. */
  async idle(): Promise<void> {
    while (this.running) await this.running
  }

  private async build(id: string, force: boolean): Promise<void> {
    const provider = await this.provider()
    if (!provider) return
    const rec = await this.deps.library.get(id)
    if (!rec || this.removed.has(id)) {
      await this.removeFiles(id)
      return
    }
    const sig = await this.signature(id)
    const old = await this.readManifest(id)
    const sameModel = old?.model === provider.model
    if (old && sameModel && old.sig === sig && old.embedded >= old.chunks.length && !force) return
    const built = await buildChunks(this.deps.library, rec)
    const chunks = built.chunks.map((c) => ({ ...c, h: hashText(`${c.kind}|${c.text}`) }))
    // Vectors already made for the same text under the same model are reused; this is also how a build resumes.
    const reuse = new Map<string, Float32Array>()
    let dims = 0
    if (old && sameModel && !force && old.dims > 0) {
      dims = old.dims
      const vectors = await this.readVectors(id, old)
      for (let i = 0; i < old.embedded; i++) reuse.set(old.chunks[i]!.h, vectors.subarray(i * dims, (i + 1) * dims))
    }
    const made: (Float32Array | undefined)[] = chunks.map((c) => reuse.get(c.h))
    const todo = made.flatMap((v, i) => (v ? [] : [i]))
    let error: string | undefined
    for (let at = 0; at < todo.length; at += BATCH) {
      const batch = todo.slice(at, at + BATCH)
      let out: Float32Array[]
      try {
        out = await provider.embed(batch.map((i) => chunks[i]!.text))
        if (out.length !== batch.length || (dims > 0 && out.some((v) => v.length !== dims))) throw new Error('the embedder answered vectors of an unexpected size')
      } catch (e) {
        error = (e as Error).message
        break
      }
      dims = dims || (out[0]?.length ?? 0)
      batch.forEach((i, k) => { made[i] = out[k] })
      if (this.removed.has(id)) return
      await this.save(id, rec, provider, sig, chunks, made, dims, built.people)
    }
    if (this.removed.has(id)) return
    await this.save(id, rec, provider, sig, chunks, made, dims, built.people, error)
  }

  /** Write the leading run of chunks that have vectors, then the manifest that says how many that is. */
  private async save(id: string, rec: Recording, provider: EmbeddingProvider, sig: string, chunks: (Chunk & { h: string })[], made: (Float32Array | undefined)[], dims: number, people: string[], error?: string): Promise<void> {
    let embedded = 0
    while (embedded < made.length && made[embedded]) embedded++
    const vectors = new Float32Array(embedded * dims)
    for (let i = 0; i < embedded; i++) vectors.set(made[i]!, i * dims)
    const manifest: Manifest = {
      ai: 'index-1', recordingId: rec.id, model: provider.model, dims, sig, chunks, embedded, people,
      builtAt: this.now().toISOString(), ...(error ? { error, errorAt: this.now().toISOString() } : {}),
    }
    await this.writeFiles(id, manifest, vectors)
  }

  /** Queue everything stale, drop what no recording owns, and wait (up to maxWaitMs) for the queue. */
  async sync(maxWaitMs = 20_000): Promise<void> {
    const provider = await this.provider()
    const recs = await this.deps.library.list()
    const live = new Set(recs.map((r) => r.id))
    await this.collect(live)
    if (provider) {
      for (const rec of recs) {
        const m = await this.readManifest(rec.id)
        // A failed build is tried again after a minute, unless the model changed since: that is tried at once.
        const retry = !m?.errorAt || m.model !== provider.model || this.now().getTime() - Date.parse(m.errorAt) > RETRY_AFTER_MS
        const incomplete = m !== undefined && m.embedded < m.chunks.length
        const stale = !m || m.model !== provider.model || m.sig !== (await this.signature(rec.id)) || incomplete
        if (stale && retry) this.enqueue(rec.id)
      }
    }
    if (maxWaitMs > 0 && (this.running || this.queue.size > 0)) {
      await Promise.race([this.idle(), new Promise<void>((resolve) => setTimeout(resolve, maxWaitMs).unref())])
    }
  }

  /** Index files of recordings that are gone (and not waiting in the Trash) are removed. */
  private async collect(live: Set<string>): Promise<void> {
    const names = await readdir(await this.dir()).catch(() => [] as string[])
    for (const name of names) {
      const m = /^([a-z0-9][a-z0-9-]{0,80})\.(json|f32)$/.exec(name)
      if (!m || live.has(m[1]!)) continue
      const inTrash = await stat(path.join(this.deps.dataDir, 'trash', m[1]!)).then(() => true, () => false)
      if (!inTrash) await rm(path.join(await this.dir(), name), { force: true })
    }
  }

  /** The app is running: check for stale recordings now and then (a transcript or a comment changed). */
  start(intervalMs = 15_000): void {
    void this.sync(0).catch(() => undefined)
    this.timer = setInterval(() => void this.sync(0).catch(() => undefined), intervalMs)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  async status(): Promise<IndexStatus> {
    const provider = await this.provider()
    const recs = await this.deps.library.list()
    let chunks = 0
    let embedded = 0
    let indexed = 0
    const errors: { id: string; error: string }[] = []
    for (const rec of recs) {
      const m = await this.readManifest(rec.id)
      if (!m) continue
      indexed++
      chunks += m.chunks.length
      embedded += provider && m.model === provider.model ? m.embedded : 0
      if (m.error) errors.push({ id: rec.id, error: m.error })
    }
    return { model: provider?.model ?? '', recordings: indexed, chunks, embedded, pending: this.queue.size + (this.running ? 1 : 0), errors, ...(this.configError ? { warning: this.configError } : {}) }
  }

  // Search ------------------------------------------------------------------------------------------------------------

  private async load(id: string): Promise<Loaded | undefined> {
    const dir = await this.dir()
    const stamp = async (name: string): Promise<string> => stat(path.join(dir, name)).then((s) => `${s.mtimeMs}:${s.size}`, () => '-')
    const key = `${await stamp(`${id}.json`)}|${await stamp(`${id}.f32`)}`
    const hit = this.cache.get(id)
    if (hit?.key === key) return hit
    const manifest = await this.readManifest(id)
    if (!manifest) return undefined
    const vectors = await this.readVectors(id, manifest)
    const embedded = manifest.dims > 0 ? Math.min(manifest.embedded, Math.floor(vectors.length / manifest.dims)) : 0
    const loaded: Loaded = { key, manifest, vectors, embedded, tokens: manifest.chunks.map((c) => words(c.text)) }
    this.cache.set(id, loaded)
    return loaded
  }

  private async allowed(recs: Recording[], f: SearchFilters): Promise<Recording[]> {
    let list = recs
    if (f.id) list = list.filter((r) => r.id === f.id)
    if (f.from) list = list.filter((r) => r.createdAt.slice(0, 10) >= f.from!)
    if (f.to) list = list.filter((r) => r.createdAt.slice(0, 10) <= f.to!)
    if (f.space || f.tag) {
      const { LibraryStore } = await import('../library/store.js')
      const org = await new LibraryStore(this.deps.library, this.deps.dataDir).org()
      const tag = f.tag?.replace(/^#/, '').toLowerCase()
      list = list.filter((r) => {
        const p = org.placements[r.id]
        if (f.space && f.space !== 'all' && !(p?.spaces ?? []).includes(f.space)) return false
        if (tag && !(p?.tags ?? []).includes(tag)) return false
        return true
      })
    }
    return list
  }

  /** The moments that answer a question, best first. */
  async search(query: string, limit = 12, filters: SearchFilters = {}): Promise<SearchResult> {
    await this.sync(20_000)
    const provider = await this.provider()
    const terms = [...new Set(words(query))]
    const recs = await this.allowed(await this.deps.library.list(), filters)
    interface Cand { rec: Recording; loaded: Loaded; i: number }
    const cands: Cand[] = []
    const person = filters.person?.trim().toLowerCase()
    let indexed = 0
    for (const rec of recs) {
      const loaded = await this.load(rec.id)
      if (!loaded) continue
      indexed++
      const recHas = person ? loaded.manifest.people.some((p) => p.toLowerCase().includes(person)) : false
      loaded.manifest.chunks.forEach((c, i) => {
        if (person) {
          const speaker = c.speaker?.toLowerCase()
          if (speaker ? !speaker.includes(person) : !recHas) return
        }
        cands.push({ rec, loaded, i })
      })
    }
    const pending = this.queue.size + (this.running ? 1 : 0)
    const base = { model: provider?.model ?? '', indexed, pending, ...(this.configError ? { warning: this.configError } : {}) }
    if (cands.length === 0 || (terms.length === 0 && query.trim() === '')) return { hits: [], mode: 'keyword', ...base }

    // Keyword list: BM25 over the candidates.
    const df = new Map<string, number>()
    let total = 0
    for (const c of cands) {
      const t = c.loaded.tokens[c.i]!
      total += t.length
      for (const w of new Set(t)) df.set(w, (df.get(w) ?? 0) + 1)
    }
    const avg = total / cands.length || 1
    const bm25 = cands.map((c, n) => {
      const t = c.loaded.tokens[c.i]!
      const tf = new Map<string, number>()
      for (const w of t) tf.set(w, (tf.get(w) ?? 0) + 1)
      let s = 0
      for (const w of terms) {
        const f = tf.get(w)
        if (!f) continue
        const d = df.get(w) ?? 0
        s += Math.log(1 + (cands.length - d + 0.5) / (d + 0.5)) * ((f * 2.2) / (f + 1.2 * (0.25 + (0.75 * t.length) / avg)))
      }
      return { n, s }
    }).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, POOL)

    // Meaning list: cosine of the question's vector with each embedded chunk's.
    let meaning: { n: number; s: number }[] = []
    let warning = base.warning
    let mode: SearchResult['mode'] = 'keyword'
    if (provider) {
      try {
        const [q] = await provider.embed([query])
        if (q) {
          const scored: { n: number; s: number }[] = []
          cands.forEach((c, n) => {
            const m = c.loaded.manifest
            if (m.model !== provider.model || c.i >= c.loaded.embedded || m.dims !== q.length) return
            scored.push({ n, s: cosine(q, c.loaded.vectors.subarray(c.i * m.dims, (c.i + 1) * m.dims)) })
          })
          scored.sort((a, b) => b.s - a.s)
          const floor = Math.max(provider.id === 'builtin' ? 0.18 : 0.15, (scored[0]?.s ?? 0) * 0.5)
          meaning = scored.filter((x) => x.s >= floor).slice(0, POOL)
          if (scored.length > 0) mode = 'hybrid'
        }
      } catch (error) {
        warning = `Search by meaning is off for now: ${(error as Error).message}`
      }
    }

    // Reciprocal rank fusion.
    const fused = new Map<number, { score: number; via: Set<'keyword' | 'meaning'> }>()
    const add = (list: { n: number }[], via: 'keyword' | 'meaning'): void => {
      list.forEach((x, rank) => {
        const e = fused.get(x.n) ?? { score: 0, via: new Set() }
        e.score += 1 / (RRF_K + rank + 1)
        e.via.add(via)
        fused.set(x.n, e)
      })
    }
    add(bm25, 'keyword')
    add(meaning, 'meaning')
    const ranked = [...fused].sort((a, b) => b[1].score - a[1].score || cands[a[0]]!.rec.id.localeCompare(cands[b[0]]!.rec.id))
    const seen = new Set<string>()
    const hits: Moment[] = []
    for (const [n, f] of ranked) {
      const c = cands[n]!
      const chunk = c.loaded.manifest.chunks[c.i]!
      const key = `${c.rec.id}@${chunk.startMs}`
      if (seen.has(key)) continue
      seen.add(key)
      hits.push({
        recordingId: c.rec.id, title: c.rec.title, atMs: chunk.startMs, endMs: chunk.endMs, kind: chunk.kind,
        ...(chunk.speaker ? { speaker: chunk.speaker } : {}), text: chunk.text, score: Math.round(f.score * RRF_K * 10_000) / 10_000,
        time: clock(chunk.startMs), link: momentLink(c.rec.id, chunk.startMs), via: [...f.via],
      })
      if (hits.length >= limit) break
    }
    return { hits, mode, ...base, ...(warning ? { warning } : {}) }
  }
}
