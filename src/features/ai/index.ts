/**
 * The ai feature: titles, summaries, chapters, tasks, calls to action, documents, bug reports, messages, meeting notes,
 * speaker notes, suggested cuts, overlays and the prompt for agents, made from a recording by the provider chosen in
 * Settings (a language model from the providers in providers.ts with the person's key, the person's own agent over MCP, or local templates), plus search
 * and chat over the library with citations to timestamps.
 *
 * Routes (behind the token):
 *   GET  /api/ai/settings                         provider, model, auto outputs, hasKey (never the key)
 *   PUT  /api/ai/settings                         { provider?, model?, auto?, key?: string | null, tts?, ttsKey?: string | null, avatar?: { look }, providers?, providerKey?: { id, key | null }, assistant?: { enabled } }
 *   GET  /api/ai/models[?id=]                     { models: [{ id, messages }] } from the provider's GET /models (providers.ts)
 *   PUT  /api/ai/avatar/photo[?landmarks=json]    body = a PNG, JPEG or WebP (at most 8 MB): the photo avatar's picture (avatar-photo.ts)
 *   GET  /api/ai/avatar/photo                     the kept photo
 *   PUT  /api/ai/avatar/landmarks                 { eyeL, eyeR, mouth } where the photo's eyes and mouth are, 0 to 1
 *   GET  /api/ai/recordings/:id/avatar            { avatar } what a page needs to draw the avatar (avatar-view.ts), or null when off
 *   POST /api/ai/recordings/:id/avatar-track      { on } the studio recorded the avatar as the camera track
 *   GET  /api/ai/recordings/:id                   ai.json (empty when nothing was made)
 *   POST /api/ai/recordings/:id/generate          { kinds, tone?, target?, provider? }
 *   PUT  /api/ai/recordings/:id/outputs/:kind     { text, items? } an edit by the person
 *   POST /api/ai/recordings/:id/tasks/:n          { done } check a task off
 *   POST /api/ai/recordings/:id/frames            a frame at each step (ffmpeg)
 *   POST /api/ai/recordings/:id/voice             { script? } a synthesised voice-over (local TTS)
 *   POST /api/ai/recordings/:id/translate         { kind, to }
 *   POST /api/ai/recordings/:id/apply             { kind: title | summary | overlays | jira-updates, which? } title or summary: use it as the recording's own; overlays: onto the annotate track; jira-updates: Jira work items (integrations)
 *   GET  /api/ai/recordings/:id/jira-updates      { updates }: the suggested updates, as apply would create them
 *   GET  /api/ai/:id/scenes                       { suggestions, items, text, tools, settings, note? }: chapter suggestions from screen changes
 *                                                 merged with the recording's chapters and speech (scenes.ts); saves nothing
 *   POST /api/ai/recordings/:id/avatar            { on } the synthetic avatar that speaks the voice-over (avatar.ts)
 *   GET  /api/ai/recordings/:id/figma            a zip: a PNG at each step and README.txt, for Figma (figma.ts)
 *   GET  /api/ai/material/:id?kind=               the material and instruction (what the agent provider hands out)
 *   GET  /api/ai/search?q=&id=&space=&tag=&from=&to=&person=   moments that match (a list; the hybrid index, semantic.ts)
 *   GET  /api/ai/semantic?q=&...same filters&limit=  { hits, mode, model, indexed, pending, warning? }: search inside recordings
 *   GET  /api/ai/index                            { model, recordings, chunks, embedded, pending, errors }: the search index
 *   POST /api/ai/index                            { rebuild? } bring the index up to date (or make every vector again)
 *   POST /api/ai/ask                              { question, id?, space?, tag?, from?, to?, person? } an answer with citations
 *                                                 ({ answer, markdown, citations: [{ n, recordingId, title, atMs, time, label, link }] })
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Feature, FeatureContext, FeatureMcpDeps } from '../types.js'
import { readJsonBody, sendFile } from '../../server/files.js'
import { sendJson } from '../../server/http.js'
import { BadId } from '../../store/library.js'
import { allowedRoots } from '../../anchors/codebase.js'
import { ProvidersSchema } from './providers.js'
import { AI_FILES, EmbeddingSettingsSchema, ItemSchema, KINDS, KindSchema, LABELS, LandmarksSchema, ProviderIdSchema, SettingsSchema, TargetSchema, ToneSchema, type Kind } from './schema.js'
import { PHOTO_LIMIT } from './avatar-photo.js'
import { AiEngine, AiError } from './engine.js'
import { ProviderError } from './provider.js'
import { ToolMissing } from './media.js'
import { materialText } from './material.js'
import { instruction } from './provider.js'
import { agentPromptText } from './prompt-text.js'
import { jiraUpdates } from './apply.js'

const ID = /^[a-z0-9][a-z0-9-]{0,80}$/

const GenerateBody = z.object({
  kinds: z.array(KindSchema).min(1).max(KINDS.length),
  tone: ToneSchema.optional(),
  target: TargetSchema.optional(),
  provider: ProviderIdSchema.optional(),
})
// No defaults here: a field left out keeps its saved value.
const SettingsBody = z.object({
  provider: ProviderIdSchema.optional(),
  model: SettingsSchema.shape.model.unwrap().optional(),
  auto: z.array(KindSchema).max(KINDS.length).optional(),
  embeddings: EmbeddingSettingsSchema.optional(),
  key: z.string().min(10).max(400).nullable().optional(),
  ttsKey: z.string().min(8).max(400).nullable().optional(),
  tts: SettingsSchema.shape.tts.optional(),
  avatar: z.object({ look: z.enum(['classic', 'minimal', 'robot', 'photo']) }).optional(),
  providers: ProvidersSchema.optional(),
  providerKey: z.object({ id: z.string().max(42), key: z.string().min(8).max(400).nullable() }).optional(),
  assistant: z.object({ enabled: z.boolean() }).optional(),
})
const SetBody = z.object({ text: z.string().max(200_000), items: z.array(ItemSchema).max(500).optional(), tone: ToneSchema.optional(), target: TargetSchema.optional() })
const ApplyBody = z.object({ kind: z.enum(['title', 'summary', 'overlays', 'jira-updates']), which: z.array(z.number().int().min(0).max(49)).max(50).optional() })
const DAY = /^\d{4}-\d{2}-\d{2}$/
const FilterShape = {
  id: z.string().regex(ID).optional(),
  space: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/).optional(),
  tag: z.string().regex(/^#?[a-z0-9][a-z0-9_-]{0,39}$/i).optional(),
  from: z.string().regex(DAY).optional(),
  to: z.string().regex(DAY).optional(),
  person: z.string().min(1).max(80).optional(),
}
const AskBody = z.object({ question: z.string().min(1).max(2000), ...FilterShape })
const FilterQuery = z.object(FilterShape)
const IndexBody = z.object({ rebuild: z.boolean().optional() })

/** The filters in a request's query string (empty values are left out). */
function filtersOf(url: URL): z.infer<typeof FilterQuery> {
  const raw = Object.fromEntries(['id', 'space', 'tag', 'from', 'to', 'person'].flatMap((k) => (url.searchParams.get(k) ? [[k, url.searchParams.get(k)!]] : [])))
  return FilterQuery.parse(raw)
}

function status(error: unknown): number {
  if (error instanceof AiError || error instanceof ProviderError || error instanceof ToolMissing) return error.status
  if (error instanceof z.ZodError || error instanceof SyntaxError) return 400
  if (error instanceof BadId) return 404
  return 500
}

async function body<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  return schema.parse(await readJsonBody(req))
}

/** A raw body of at most `limit` bytes (the avatar's photo). */
async function readBytes(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > limit) throw new AiError(`The photo is larger than ${limit / 1024 / 1024} MB.`, 413)
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

export function aiRoutes(ctx: FeatureContext, engine: AiEngine) {
  return async (req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<boolean> => {
    if (parts[1] !== 'ai') return false
    const method = req.method ?? 'GET'
    const [, , what, id, verb, arg] = parts
    try {
      if (what === 'settings' && parts.length === 3) {
        if (method === 'GET') return done(res, await engine.settings())
        if (method === 'PUT') return done(res, await engine.setSettings(await body(req, SettingsBody)))
      }
      if (what === 'models' && parts.length === 3 && method === 'GET') return done(res, { models: await engine.models(url.searchParams.get('id') ?? undefined) })
      if (what === 'avatar' && id === 'photo' && parts.length === 4) {
        if (method === 'PUT') {
          const bytes = await readBytes(req, PHOTO_LIMIT)
          const landmarks = url.searchParams.get('landmarks')
          return done(res, await engine.setPhoto(bytes, landmarks ? LandmarksSchema.parse(JSON.parse(landmarks)) : undefined))
        }
        if (method === 'GET') {
          const photo = await engine.photoFile()
          if (!photo) {
            sendJson(res, 404, { error: 'no photo' })
            return true
          }
          await sendFile(req, res, photo.file, photo.type)
          return true
        }
      }
      if (what === 'avatar' && id === 'landmarks' && parts.length === 4 && method === 'PUT') {
        return done(res, await engine.setLandmarks(await body(req, LandmarksSchema)))
      }
      if (what === 'search' && parts.length === 3 && method === 'GET') {
        return done(res, await engine.search((url.searchParams.get('q') ?? '').slice(0, 500), 20, undefined, filtersOf(url)))
      }
      if (what === 'semantic' && parts.length === 3 && method === 'GET') {
        const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') ?? 20) || 20))
        return done(res, await engine.searchMoments((url.searchParams.get('q') ?? '').slice(0, 500), limit, filtersOf(url)))
      }
      if (what === 'index' && parts.length === 3) {
        if (method === 'GET') return done(res, await engine.indexStatus())
        if (method === 'POST') return done(res, await engine.reindex((await body(req, IndexBody)).rebuild))
      }
      if (what === 'ask' && parts.length === 3 && method === 'POST') {
        const { question, ...filters } = await body(req, AskBody)
        return done(res, await engine.ask(question, undefined, filters, true))
      }
      if (what === 'material' && id && parts.length === 4 && method === 'GET') {
        const kind = KindSchema.parse(url.searchParams.get('kind') ?? 'summary')
        const m = await engine.material(id)
        return done(res, { kind, instruction: instruction(kind), material: materialText(m), frames: m.frames })
      }
      if (what === 'recordings' && id && ID.test(id)) {
        if (parts.length === 4 && method === 'GET') return done(res, await engine.read(id))
        if (verb === 'generate' && parts.length === 5 && method === 'POST') {
          const input = await body(req, GenerateBody)
          return done(res, await engine.generate(id, input.kinds, input))
        }
        if (verb === 'outputs' && arg && parts.length === 6 && method === 'PUT') {
          return done(res, await engine.set(id, KindSchema.parse(arg), { ...(await body(req, SetBody)), provider: 'person' }))
        }
        if (verb === 'tasks' && arg && /^\d{1,3}$/.test(arg) && parts.length === 6 && method === 'POST') {
          return done(res, await engine.task(id, Number(arg), (await body(req, z.object({ done: z.boolean() }))).done))
        }
        if (verb === 'frames' && parts.length === 5 && method === 'POST') return done(res, await engine.frames(id))
        if (verb === 'voice' && parts.length === 5 && method === 'POST') {
          return done(res, await engine.voice(id, (await body(req, z.object({ script: z.string().max(20_000).optional() }))).script))
        }
        if (verb === 'translate' && parts.length === 5 && method === 'POST') {
          const input = await body(req, z.object({ kind: KindSchema, to: z.string().max(20) }))
          return done(res, await engine.translate(id, input.kind, input.to))
        }
        if (verb === 'apply' && parts.length === 5 && method === 'POST') {
          const input = await body(req, ApplyBody)
          if (input.kind === 'overlays') return done(res, await engine.applyOverlays(id))
          if (input.kind === 'jira-updates') return done(res, await engine.applyJira(id, input.which))
          return done(res, await engine.apply(id, input.kind))
        }
        if (verb === 'avatar' && parts.length === 5 && method === 'POST') {
          return done(res, await engine.avatar(id, (await body(req, z.object({ on: z.boolean() }))).on))
        }
        if (verb === 'avatar' && parts.length === 5 && method === 'GET') return done(res, { avatar: (await engine.avatarView(id)) ?? null })
        if (verb === 'avatar-track' && parts.length === 5 && method === 'POST') {
          return done(res, await engine.avatarTrack(id, (await body(req, z.object({ on: z.boolean() }))).on))
        }
        if (verb === 'figma' && parts.length === 5 && method === 'GET') {
          const made = await engine.figma(id)
          res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': made.zip.length, 'Content-Disposition': `attachment; filename="${made.name}"`, 'Cache-Control': 'no-store', 'X-Frames': String(made.frames) })
          res.end(made.zip)
          return true
        }
        if (verb === 'jira-updates' && parts.length === 5 && method === 'GET') return done(res, { updates: jiraUpdates(await engine.read(id)) })
      }
      if (what && ID.test(what) && id === 'scenes' && parts.length === 4 && method === 'GET') return done(res, await engine.sceneChapters(what))
      void ctx
      return false
    } catch (error) {
      sendJson(res, status(error), { error: (error as Error).message })
      return true
    }
  }
}

function done(res: ServerResponse, value: unknown): true {
  sendJson(res, 200, value)
  return true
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

const KIND_LIST = KINDS.map((k) => `${k} (${LABELS[k]})`).join(', ')

export function aiTools(server: McpServer, deps: FeatureMcpDeps, make: (deps: FeatureMcpDeps) => AiEngine = (d) => new AiEngine({
  library: d.library, dataDir: d.dataDir,
  player: async (id) => { const base = await d.playerBase(); return base ? `${base}#/f/${id}` : undefined },
})): void {
  const engine = make(deps)
  const rid = z.string().regex(ID).describe('recording id from formrec_list')
  server.registerTool('formrec_ai_material', {
    title: 'Recording material for an AI output',
    description: `The "your agent" provider: a recording's transcript with timestamps, chapters, code anchors, links, frames and metadata, plus the instruction for one output. Write the output yourself, then save it with formrec_ai_set. Kinds: ${KIND_LIST}.`,
    inputSchema: { id: rid, kind: KindSchema.default('summary').describe('which output to write'), tone: ToneSchema.optional(), target: TargetSchema.optional() },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => reply(async () => {
    const m = await engine.material(input.id)
    return { kind: input.kind, instruction: instruction(input.kind, input), saveWith: `formrec_ai_set { id: "${input.id}", kind: "${input.kind}", text }`, material: materialText(m), frames: m.frames }
  }))
  server.registerTool('formrec_ai_set', {
    title: 'Save an AI output',
    description: 'Save the text you wrote for one output of a recording (replacing that output). Chapters, tasks, cuts and overlays are lines like "1:02 text"; calls to action "1:02 label https://...". Shown in the player\'s AI panel as written by your agent.',
    inputSchema: { id: rid, kind: KindSchema, text: z.string().max(200_000), tone: ToneSchema.optional(), target: TargetSchema.optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, (input) => reply(async () => {
    const file = await engine.set(input.id, input.kind, { text: input.text, provider: 'agent', tone: input.tone, target: input.target })
    return { saved: input.kind, output: file.outputs[input.kind] }
  }))
  server.registerTool('formrec_ai_generate', {
    title: 'Make AI outputs with the configured provider',
    description: 'Make outputs for a recording with the provider chosen in FormREC Settings: local templates (no network) or the language model chosen in Settings, AI (OpenCode, OpenCode Go, Anthropic, OpenAI, xAI, Google, OpenRouter, Ollama, LM Studio or one the person added, with its saved key; sends the transcript to that provider). With the agent provider this answers with what to do instead: use formrec_ai_material and formrec_ai_set.',
    inputSchema: { id: rid, kinds: z.array(KindSchema).min(1).max(KINDS.length), tone: ToneSchema.optional(), target: TargetSchema.optional(), provider: z.enum(['local', 'anthropic']).optional().describe('override the provider in Settings') },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, (input) => reply(async () => {
    const file = await engine.generate(input.id, input.kinds, input)
    return Object.fromEntries(input.kinds.map((k) => [k, file.outputs[k]]))
  }))
  server.registerTool('formrec_ai_get', {
    title: 'Read AI outputs',
    description: 'Every AI output saved for a recording (title, summary, chapters, tasks with check marks, links, documents, issues, messages, prompt for agents), with who wrote each.',
    inputSchema: { id: rid },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => reply(() => engine.read(input.id)))
  server.registerTool('formrec_agent_prompt', {
    title: 'Recording as a prompt for an agent',
    description: 'Record for agent: turn a recording (narration, chapters, pages, code anchors, frames) into a step-by-step task prompt with timestamps, for Claude Code, Cursor or Codex. Read it and do the task, or hand it on.',
    inputSchema: { id: rid, target: TargetSchema.default('claude') },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => reply(() => agentPromptText(engine, input.id, input.target)))
  server.registerTool('formrec_search', {
    title: 'Search recordings',
    description: 'Search inside recordings by words and by meaning (hybrid: keyword ranking and vector similarity, merged). Covers transcripts, titles, summaries, chapters, comments and documents. Answers with moments, best first: recording id, title, atMs and endMs, time (m:ss), speaker, the words, and a formrec://f/<id>?t=<seconds> link that opens the player at that moment. Filters: id, space, tag, from and to (YYYY-MM-DD), person.',
    inputSchema: { query: z.string().min(1).max(500), limit: z.number().int().min(1).max(50).default(20).optional(), ...FilterShape, id: z.string().regex(ID).optional().describe('only this recording') },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => reply(async () => {
    const { query, limit, ...filters } = input
    return engine.search(query, limit ?? 20, undefined, filters)
  }))
  server.registerTool('formrec_ask', {
    title: 'Ask your recordings',
    description: 'Ask a question across the library (or one recording): an answer with numbered citations to moments (recording id, time in ms and m:ss, a link that opens the player at that time), and `markdown` with each [n] written as [Title, m:ss](link). Retrieval is the hybrid search of formrec_search. Uses the language model chosen in Settings, AI when a language model is the provider, otherwise quotes the best moments. Same filters as formrec_search.',
    inputSchema: { question: z.string().min(1).max(2000), ...FilterShape },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, (input) => reply(() => {
    const { question, ...filters } = input
    return engine.ask(question, undefined, filters)
  }))
  server.registerTool('formrec_scene_chapters', {
    title: 'Chapter suggestions from screen changes',
    description: 'Suggest chapters for a recording from what changes on screen (FFmpeg scene detection; a page change counts, a cursor move or typing does not), merged with its walkthrough steps and transcript chapters: a chapter near a screen change moves to the change, long silent stretches get scene chapters. Named from the walkthrough step, else the text at the top of the frame (Tesseract, when installed), else "Scene N". Saves nothing: answers suggestions, items and `text` ("m:ss title" lines); save them with formrec_ai_set kind "chapters" or let the person accept them in the player\'s AI panel.',
    inputSchema: { id: rid },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => reply(() => engine.sceneChapters(input.id)))
  server.registerTool('formrec_ai_tasks', {
    title: 'Check off a task',
    description: 'Mark one of a recording\'s tasks (index from formrec_ai_get outputs.tasks.items) done or not done.',
    inputSchema: { id: rid, index: z.number().int().min(0).max(499), done: z.boolean() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => reply(async () => (await engine.task(input.id, input.index, input.done)).outputs.tasks))
}

let stopAuto: (() => Promise<void>) | undefined

export const feature: Feature = {
  id: 'ai',
  files: AI_FILES,
  routes(ctx) {
    return aiRoutes(ctx, engineFor(ctx))
  },
  async start(ctx) {
    const engine = engineFor(ctx)
    const onSaved = (rec: Parameters<AiEngine['auto']>[0]): void => {
      void engine.auto(rec).catch((error: unknown) => process.stderr.write(`formrec: ai outputs for ${rec.id} were not made: ${(error as Error).message}\n`))
    }
    // Search inside recordings: a saved recording is queued for the index, a removed one leaves it; the periodic check in
    // start() finds transcripts, comments and documents that changed since (their writers do not announce it).
    const index = engine.semantic()
    const onIndex = (rec: { id: string }): void => index.enqueue(rec.id)
    const onGone = (id: string): void => void index.remove(id).catch(() => undefined)
    ctx.events.on('saved', onSaved)
    ctx.events.on('saved', onIndex)
    ctx.events.on('removed', onGone)
    index.start()
    stopAuto = async () => {
      ctx.events.off('saved', onSaved)
      ctx.events.off('saved', onIndex)
      ctx.events.off('removed', onGone)
      index.stop()
      await index.idle()
    }
  },
  async stop() {
    await stopAuto?.()
    stopAuto = undefined
  },
  mcp(server, deps) {
    aiTools(server, deps)
  },
}

const engines = new WeakMap<FeatureContext, AiEngine>()

export function engineFor(ctx: FeatureContext): AiEngine {
  let engine = engines.get(ctx)
  if (!engine) {
    engine = new AiEngine({
      library: ctx.library, dataDir: ctx.dataDir, now: ctx.now,
      player: async (id) => { const port = ctx.port(); return port ? `http://127.0.0.1:${port}/#/f/${id}` : undefined },
      roots: () => (ctx.codebase ? [ctx.codebase.root] : allowedRoots([])),
    })
    engines.set(ctx, engine)
  }
  return engine
}

export type { Kind }
