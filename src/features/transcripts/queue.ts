/**
 * The background queue: one transcription (or model download) at a time, each with a state and a progress the
 * client polls. Jobs live in memory; a transcript, once written, is on disk.
 */
import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { downloadModel, keptWordsOf, whisperEngine, type Engine, type ModelName } from './engine.js'
import type { Word } from './schema.js'
import { finish, fromCaptions, readSettings, readTranscript, writeTranscript } from './store.js'

export interface Job {
  id: string
  kind: 'transcribe' | 'download'
  state: 'queued' | 'running' | 'done' | 'error'
  progress: number
  message: string
  startedAt?: number
}

export class Queue {
  private jobs = new Map<string, Job>()
  private chain: Promise<void> = Promise.resolve()
  private stopped = new AbortController()
  engine: Engine

  constructor(private library: Library, private dataDir: string, engine?: Engine, private fetchImpl?: typeof fetch) {
    this.engine = engine ?? whisperEngine(dataDir)
  }

  get(key: string): Job | undefined {
    return this.jobs.get(key)
  }

  list(): Job[] {
    return [...this.jobs.values()]
  }

  /** Resolves when every job queued so far has finished (tests, and close). */
  idle(): Promise<void> {
    return this.chain
  }

  stop(): void {
    this.stopped.abort()
  }

  private add(key: string, kind: Job['kind'], work: (job: Job) => Promise<string>): Job {
    const running = this.jobs.get(key)
    if (running && (running.state === 'queued' || running.state === 'running')) return running
    const job: Job = { id: key, kind, state: 'queued', progress: 0, message: 'Waiting' }
    this.jobs.set(key, job)
    this.chain = this.chain.then(async () => {
      if (this.stopped.signal.aborted) return
      job.state = 'running'
      job.startedAt = Date.now()
      job.message = 'Working'
      try {
        job.message = await work(job)
        job.state = 'done'
        job.progress = 1
      } catch (error) {
        job.state = 'error'
        job.message = (error as Error).message
      }
    })
    return job
  }

  /** Transcribe one recording. An edited transcript is kept unless `replace` is set. */
  transcribe(id: string, opts: { language?: string; model?: ModelName; replace?: boolean } = {}): Job {
    return this.add(id, 'transcribe', async (job) => {
      const rec = await this.library.get(id)
      if (!rec) throw new Error(`no recording ${id}`)
      const old = await readTranscript(this.library, id)
      if (old?.edited && !opts.replace) throw new Error('This transcript was corrected by hand; transcribe again with replace to overwrite it.')
      const settings = await readSettings(this.dataDir)
      const language = opts.language ?? settings.language
      const model = opts.model ?? settings.model
      const sources = await mediaOf(this.library, rec)
      if (sources.length === 0) {
        const captions = fromCaptions(rec)
        if (!captions) throw new Error('This recording has no sound to transcribe and no captions.')
        await writeTranscript(this.library, id, captions)
        return 'Made from the walkthrough captions'
      }
      const words: Word[] = []
      let detected: string | undefined
      for (const [i, src] of sources.entries()) {
        job.message = sources.length > 1 ? `Transcribing ${src.speaker ?? 'track'} (${i + 1} of ${sources.length})` : 'Transcribing'
        const result = await this.engine.transcribe(src.file, { language, model, signal: this.stopped.signal }, (p) => {
          job.progress = Math.min(0.99, (i + p) / sources.length)
        })
        detected ??= result.language
        for (const w of result.words) {
          words.push({ ...w, startMs: w.startMs + src.offsetMs, endMs: w.endMs + src.offsetMs, ...(src.speaker ? { speaker: src.speaker } : {}) })
        }
      }
      const t = finish({
        language: language === 'auto' ? detected ?? 'en' : language,
        engine: `${this.engine.name} ${model}`,
        words: await keptWordsOf(this.library, rec, words),
        edited: false,
        durationMs: rec.durationMs,
      })
      await writeTranscript(this.library, id, t)
      return `${t.words.length} words in ${t.language}`
    })
  }

  download(model: ModelName): Job {
    return this.add(`model-${model}`, 'download', async (job) => {
      job.message = `Downloading the ${model} model`
      await downloadModel(this.dataDir, model, (p) => { job.progress = p }, { fetchImpl: this.fetchImpl, signal: this.stopped.signal })
      return `The ${model} model is ready`
    })
  }
}

/**
 * The sound of a recording, as files to transcribe: each microphone track (speaker = its person, placed at its offset)
 * for studio recordings, the main video for an upload. Agent walkthroughs have no sound: their captions are used.
 */
export async function mediaOf(library: Library, rec: Recording): Promise<{ file: string; offsetMs: number; speaker?: string }[]> {
  const dir = library.folder(rec.id)
  const exists = async (name: string): Promise<boolean> => (await stat(path.join(dir, name)).catch(() => undefined))?.isFile() === true
  const mics = rec.tracks.filter((t) => t.kind === 'mic')
  if (mics.length > 0) {
    const out = []
    const many = new Set(mics.map((m) => m.person)).size > 1
    for (const t of mics) if (await exists(t.file)) out.push({ file: path.join(dir, t.file), offsetMs: t.offsetMs, ...(many ? { speaker: t.person } : {}) })
    return out
  }
  if (rec.source === 'agent') return []
  const video = rec.video ?? 'video.webm'
  if (/^(video\.webm|track-[a-z0-9][a-z0-9-]{0,40}\.webm)$/.test(video) && (await exists(video))) return [{ file: path.join(dir, video), offsetMs: 0 }]
  return []
}
