/**
 * Transcripts: timed words for every recording, made locally (whisper.cpp), imported (VTT, SRT, TXT), pasted, or taken
 * from a walkthrough's captions; corrected by hand; written as transcript.vtt/.srt/.txt; translated through the ai
 * feature's provider; searched by the library. Routes (behind the run's token):
 *   GET    /api/transcripts/status                engine, FFmpeg, models, settings, languages, translator, jobs
 *   PUT    /api/transcripts/settings              { auto?, model?, language? }
 *   POST   /api/transcripts/models/:name          download a model (opt-in, checksum-verified) -> job
 *   GET    /api/transcripts/search?q=             [{ id, title, hits: [{ startMs, text }] }]
 *   GET    /api/transcripts/:id                   { transcript, job, hidden } (transcript null when there is none)
 *   PUT    /api/transcripts/:id                   { words, language? } a corrected transcript
 *   DELETE /api/transcripts/:id                   remove the transcript and its files
 *   POST   /api/transcripts/:id/transcribe        { language?, model?, replace? } -> job
 *   GET    /api/transcripts/:id/job               the job's state and progress
 *   POST   /api/transcripts/:id/import            { text, format? } a VTT, SRT or TXT file, or pasted text
 *   POST   /api/transcripts/:id/translate         { to } captions in another language
 *   PUT    /api/transcripts/:id/visibility        { hidden } hide the transcript from viewers
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { sendJson } from '../../server/http.js'
import { readJsonBody } from '../../server/files.js'
import { BadId, type Library } from '../../store/library.js'
import type { Feature, FeatureContext, FeatureMcpDeps } from '../types.js'
import { findFfmpeg, findWhisper, LANGUAGES, MODELS, modelPresent, type Engine, type ModelName } from './engine.js'
import { parseCues, parsePlain, sniff, toText, wordsFromCues } from './formats.js'
import { Queue } from './queue.js'
import { LANGUAGE, SettingsSchema, WordSchema, type Transcript } from './schema.js'
import {
  corrected, FEATURE, FILES, finish, fromCaptions, readSettings, readTranscript, removeTranscript, searchTranscripts,
  transcriptHidden, writeSettings, writeTranscript,
} from './store.js'
import { setVideoSettings, videoSettings } from '../workspace/video-settings.js'
import { NotConfigured, translateLines, translatorReady } from './translate.js'

export { TranscriptSchema, type Transcript, type Word, type Segment } from './schema.js'
export { transcriptHidden, searchTranscripts, readTranscript } from './store.js'

const IMPORT_LIMIT = 8 * 1024 * 1024
const ModelSchema = z.enum(['tiny', 'base'])
const TranscribeSchema = z.object({
  language: z.union([z.literal('auto'), z.string().regex(LANGUAGE)]).optional(),
  model: ModelSchema.optional(),
  replace: z.boolean().optional(),
}).strict()
const CorrectSchema = z.object({ words: z.array(WordSchema).max(200_000), language: z.string().regex(LANGUAGE).optional() }).strict()
const ImportSchema = z.object({
  text: z.string().min(1).max(IMPORT_LIMIT),
  format: z.enum(['vtt', 'srt', 'txt']).optional(),
  language: z.string().regex(LANGUAGE).optional(),
}).strict()
const TranslateSchema = z.object({ to: z.string().regex(LANGUAGE) }).strict()
const SettingsPatch = SettingsSchema.pick({ auto: true, model: true, language: true }).partial().strict()

/** One queue per data folder (an app, or the MCP server). */
const queues = new Map<string, Queue>()
let engineOverride: Engine | undefined
let fetchOverride: typeof fetch | undefined

/** Tests run a fake engine (whisper.cpp is not on every computer) and a fake download. */
export function useEngine(engine: Engine | undefined, fetchImpl?: typeof fetch): void {
  engineOverride = engine
  fetchOverride = fetchImpl
  for (const q of queues.values()) if (engine) q.engine = engine
}

export function queueFor(library: Library, dataDir: string): Queue {
  let q = queues.get(dataDir)
  if (!q) {
    q = new Queue(library, dataDir, engineOverride, fetchOverride)
    queues.set(dataDir, q)
  }
  return q
}

/** The transcript of a recording; an agent's walkthrough gets one from its captions the first time it is asked. */
export async function transcriptOf(library: Library, id: string): Promise<Transcript | undefined> {
  const t = await readTranscript(library, id)
  if (t) return t
  const rec = await library.get(id)
  const made = rec?.source === 'agent' ? fromCaptions(rec) : undefined
  return made ? writeTranscript(library, id, made) : undefined
}

export async function importTranscript(library: Library, id: string, body: z.infer<typeof ImportSchema>): Promise<Transcript> {
  const rec = await library.get(id)
  if (!rec) throw new BadId(`no recording ${id}`)
  const format = body.format ?? sniff(body.text)
  const cues = format === 'txt' ? parsePlain(body.text, rec.durationMs) : parseCues(body.text)
  if (cues.length === 0) throw new Error(`no ${format === 'txt' ? 'text' : 'cues'} found in that ${format.toUpperCase()}`)
  const words = wordsFromCues(cues)
  return writeTranscript(library, id, finish({
    language: body.language ?? 'en',
    engine: format === 'txt' ? 'imported text' : `imported ${format.toUpperCase()}`,
    words,
    // Each cue (or line of text) stays one caption, as the person wrote it.
    segments: cues.map((c) => ({ startMs: c.startMs, endMs: c.endMs, text: c.text, ...(c.speaker ? { speaker: c.speaker } : {}) })),
    edited: false,
    durationMs: rec.durationMs,
  }))
}

export async function translateTranscript(library: Library, dataDir: string, id: string, to: string): Promise<Transcript> {
  const t = await transcriptOf(library, id)
  if (!t) throw new BadId(`recording ${id} has no transcript`)
  if (to === t.language) throw new Error(`the transcript is already in ${to}`)
  const lines = await translateLines(t.segments.map((s) => s.text), to, { dataDir, from: t.language })
  const translated = t.segments.map((s, i) => ({ ...s, text: lines[i] ?? '' }))
  return writeTranscript(library, id, { ...t, translations: { ...(t.translations ?? {}), [to]: translated } })
}

async function status(library: Library, dataDir: string) {
  const [whisper, ffmpeg, settings, translator] = await Promise.all([findWhisper(), findFfmpeg(), readSettings(dataDir), translatorReady()])
  const q = queueFor(library, dataDir)
  const models = await Promise.all((Object.keys(MODELS) as ModelName[]).map(async (name) => ({
    name, bytes: MODELS[name].bytes, present: await modelPresent(dataDir, name), job: q.get(`model-${name}`) ?? null,
  })))
  const fake = engineOverride && engineOverride.name !== 'whisper.cpp' ? engineOverride.name : undefined
  return {
    engine: { name: fake ?? 'whisper.cpp', available: Boolean(fake ?? whisper), path: fake ? undefined : whisper },
    ffmpeg: { available: Boolean(ffmpeg) },
    models,
    settings: { auto: settings.auto, model: settings.model, language: settings.language },
    languages: LANGUAGES,
    translator: { configured: translator },
    jobs: q.list().filter((j) => j.state === 'queued' || j.state === 'running'),
  }
}

async function body<T>(req: IncomingMessage, schema: z.ZodType<T>, limit?: number): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  const raw = await readJsonBody(req, limit).catch(() => undefined)
  const parsed = schema.safeParse(raw)
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') }
}

function routes(ctx: FeatureContext) {
  const { library, dataDir } = ctx
  return async (req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<boolean> => {
    if (parts[1] !== FEATURE) return false
    const method = req.method ?? 'GET'
    const [, , first, second, third] = parts
    const q = queueFor(library, dataDir)
    try {
      if (first === 'status' && !second && method === 'GET') return void sendJson(res, 200, await status(library, dataDir)), true
      if (first === 'settings' && !second && method === 'PUT') {
        const b = await body(req, SettingsPatch)
        if (!b.ok) return void sendJson(res, 400, { error: b.error }), true
        const next = await writeSettings(dataDir, { ...(await readSettings(dataDir)), ...b.value })
        return void sendJson(res, 200, { auto: next.auto, model: next.model, language: next.language }), true
      }
      if (first === 'models' && second && !third && method === 'POST') {
        const name = ModelSchema.safeParse(second)
        if (!name.success) return void sendJson(res, 404, { error: 'no such model' }), true
        return void sendJson(res, 202, q.download(name.data)), true
      }
      if (first === 'search' && !second && method === 'GET') {
        return void sendJson(res, 200, await searchTranscripts(library, url.searchParams.get('q') ?? '', { limit: 100 })), true
      }
      if (!first || ['status', 'settings', 'models', 'search'].includes(first) || parts.length > 4) return void sendJson(res, 404, { error: 'no such route' }), true
      const id = first
      library.folder(id)
      if (!(await library.exists(id))) return void sendJson(res, 404, { error: `no recording ${id}` }), true
      if (!second && method === 'GET') {
        const t = await transcriptOf(library, id)
        const hidden = await transcriptHidden(library, id)
        return void sendJson(res, 200, { transcript: t ?? null, job: q.get(id) ?? null, hidden }), true
      }
      if (!second && method === 'PUT') {
        const b = await body(req, CorrectSchema, 32 * 1024 * 1024)
        if (!b.ok) return void sendJson(res, 400, { error: b.error }), true
        const rec = await library.get(id)
        const t = corrected(await readTranscript(library, id), b.value.words, { language: b.value.language, durationMs: rec?.durationMs })
        return void sendJson(res, 200, await writeTranscript(library, id, t)), true
      }
      if (!second && method === 'DELETE') {
        await removeTranscript(library, id)
        return void sendJson(res, 200, { deleted: id }), true
      }
      if (second === 'transcribe' && method === 'POST') {
        const b = await body(req, TranscribeSchema)
        if (!b.ok) return void sendJson(res, 400, { error: b.error }), true
        if (!(await videoSettings(library, id)).transcript) return void sendJson(res, 409, { error: 'transcripts are turned off for this recording; turn them on in its settings first' }), true
        return void sendJson(res, 202, q.transcribe(id, b.value)), true
      }
      if (second === 'job' && method === 'GET') return void sendJson(res, 200, q.get(id) ?? null), true
      if (second === 'import' && method === 'POST') {
        const b = await body(req, ImportSchema, IMPORT_LIMIT + 4096)
        if (!b.ok) return void sendJson(res, 400, { error: b.error }), true
        return void sendJson(res, 200, await importTranscript(library, id, b.value)), true
      }
      if (second === 'translate' && method === 'POST') {
        const b = await body(req, TranslateSchema)
        if (!b.ok) return void sendJson(res, 400, { error: b.error }), true
        return void sendJson(res, 200, await translateTranscript(library, dataDir, id, b.value.to)), true
      }
      if (second === 'visibility' && method === 'PUT') {
        const b = await body(req, z.object({ hidden: z.boolean() }).strict())
        if (!b.ok) return void sendJson(res, 400, { error: b.error }), true
        await setVideoSettings(library, id, { transcriptShown: !b.value.hidden })
        return void sendJson(res, 200, { hidden: b.value.hidden }), true
      }
      return void sendJson(res, 404, { error: 'no such route' }), true
    } catch (error) {
      if (error instanceof BadId) return void sendJson(res, 404, { error: error.message }), true
      if (error instanceof NotConfigured) return void sendJson(res, 409, { error: error.message, code: 'not-configured' }), true
      return void sendJson(res, 400, { error: (error as Error).message }), true
    }
  }
}

type Result = { content: { type: 'text'; text: string }[]; isError?: boolean }
async function reply(work: () => Promise<unknown>): Promise<Result> {
  try {
    const value = await work()
    return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] }
  } catch (error) {
    return { content: [{ type: 'text', text: (error as Error).message }], isError: true }
  }
}

const ID = z.string().regex(/^[a-z0-9][a-z0-9-]{0,80}$/).describe('recording id from formrec_list')

function mcp(server: import('@modelcontextprotocol/sdk/server/mcp.js').McpServer, deps: FeatureMcpDeps): void {
  const { library, dataDir } = deps
  server.registerTool('formrec_transcribe', {
    title: 'Transcribe a recording',
    description: 'Transcribe a recording on this computer with whisper.cpp (or turn a walkthrough\'s captions into a transcript) and wait for it. Returns the language and word count. Needs whisper.cpp and a downloaded model (see Settings, Transcripts); a hand-corrected transcript is kept unless replace is true.',
    inputSchema: {
      id: ID,
      language: z.string().optional().describe('a language code such as "en" or "de", or "auto" to detect it (default: the Settings choice)'),
      replace: z.boolean().optional().describe('overwrite a transcript a person corrected'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, (input) => reply(async () => {
    const parsed = TranscribeSchema.parse({ language: input.language, replace: input.replace })
    const q = queueFor(library, dataDir)
    q.transcribe(input.id, parsed)
    await q.idle()
    const job = q.get(input.id)
    if (job?.state === 'error') throw new Error(job.message)
    const t = await readTranscript(library, input.id)
    return { id: input.id, language: t?.language, engine: t?.engine, words: t?.words.length ?? 0, message: job?.message }
  }))
  server.registerTool('formrec_get_transcript', {
    title: 'Get a transcript',
    description: 'A recording\'s transcript: plain text with [m:ss] timestamps, or with format "json" the segments and every word with startMs and endMs (filler words marked, silences listed). Walkthroughs get theirs from their captions.',
    inputSchema: {
      id: ID,
      format: z.enum(['text', 'json']).optional().describe('text (default) or json with word timings'),
      language: z.string().optional().describe('a translation\'s language code, when one was made'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, (input) => reply(async () => {
    const t = await transcriptOf(library, input.id)
    if (!t) throw new Error(`recording ${input.id} has no transcript yet: run formrec_transcribe, or import one in the player`)
    const segments = input.language && input.language !== t.language ? t.translations?.[input.language] : t.segments
    if (!segments) throw new Error(`no ${input.language} translation; there are: ${Object.keys(t.translations ?? {}).join(', ') || 'none'}`)
    if (input.format === 'json') return input.language && input.language !== t.language ? { language: input.language, segments } : t
    return toText(segments)
  }))
  server.registerTool('formrec_search_transcripts', {
    title: 'Search transcripts',
    description: 'Find recordings by words said in them (and by title). Every word must appear; put a phrase in double quotes to match it exactly. Returns ids, titles and the matching lines with startMs, to open at #/f/<id>.',
    inputSchema: { query: z.string().min(1).max(200).describe('words or a "quoted phrase"') },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, (input) => reply(() => searchTranscripts(library, input.query)))
  server.registerTool('formrec_set_transcript', {
    title: 'Set a corrected transcript',
    description: 'Replace a recording\'s transcript with corrected words (text, startMs, endMs, optional speaker and filler). Captions and the VTT, SRT and TXT files are made again; translations are dropped because they no longer match. Get the current words first with formrec_get_transcript format json.',
    inputSchema: {
      id: ID,
      words: z.array(z.object({
        text: z.string().min(1).max(200), startMs: z.number().min(0), endMs: z.number().min(0),
        speaker: z.string().max(80).optional(), filler: z.boolean().optional(),
      })).max(200_000).describe('every word, in order'),
      language: z.string().optional().describe('the transcript\'s language code, if it changed'),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, (input) => reply(async () => {
    const parsed = CorrectSchema.parse({ words: input.words, language: input.language })
    if (!(await library.exists(input.id))) throw new Error(`no recording ${input.id}`)
    const rec = await library.get(input.id)
    const t = await writeTranscript(library, input.id, corrected(await readTranscript(library, input.id), parsed.words, { language: parsed.language, durationMs: rec?.durationMs }))
    return { id: input.id, words: t.words.length, segments: t.segments.length, edited: t.edited }
  }))
}

/** What start() hung on each app's events, so stop() can take it off. */
const listening: (() => void)[] = []

export const feature: Feature = {
  id: FEATURE,
  files: FILES,
  routes,
  async start(ctx) {
    const q = queueFor(ctx.library, ctx.dataDir)
    // Transcribe after a recording is saved, when the person turned that on; walkthroughs always get theirs.
    const saved = (rec: import('../../model/recording.js').Recording): void => {
      void (async () => {
        if (await readTranscript(ctx.library, rec.id).catch(() => undefined)) return
        if (rec.source === 'agent') {
          const made = fromCaptions(rec)
          if (made) await writeTranscript(ctx.library, rec.id, made)
          return
        }
        if ((await readSettings(ctx.dataDir)).auto && (await videoSettings(ctx.library, rec.id)).transcript) q.transcribe(rec.id)
      })().catch(() => undefined)
    }
    const removed = (id: string): void => {
      void (async () => {
        const s = await readSettings(ctx.dataDir)
        if (s.hidden.includes(id)) await writeSettings(ctx.dataDir, { ...s, hidden: s.hidden.filter((x) => x !== id) })
      })().catch(() => undefined)
    }
    ctx.events.on('saved', saved)
    ctx.events.on('removed', removed)
    listening.push(() => {
      ctx.events.off('saved', saved)
      ctx.events.off('removed', removed)
    })
  },
  async stop() {
    for (const off of listening.splice(0)) off()
    const all = [...queues.values()]
    queues.clear()
    for (const q of all) q.stop()
    await Promise.all(all.map((q) => q.idle()))
  },
  mcp,
}
