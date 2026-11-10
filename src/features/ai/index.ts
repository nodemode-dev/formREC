/**
 * The ai feature: titles, summaries, chapters, tasks, calls to action, documents, bug reports, messages, meeting notes,
 * speaker notes, suggested cuts, overlays and the prompt for agents, made from a recording by the provider chosen in
 * Settings (the Anthropic API with the person's key, the person's own agent over MCP, or local templates), plus search
 * and chat over the library with citations to timestamps.
 *
 * Routes (behind the token):
 *   GET  /api/ai/settings                         provider, model, auto outputs, hasKey (never the key)
 *   PUT  /api/ai/settings                         { provider?, model?, auto?, key?: string | null }
 *   GET  /api/ai/recordings/:id                   ai.json (empty when nothing was made)
 *   POST /api/ai/recordings/:id/generate          { kinds, tone?, target?, provider? }
 *   PUT  /api/ai/recordings/:id/outputs/:kind     { text, items? } an edit by the person
 *   POST /api/ai/recordings/:id/tasks/:n          { done } check a task off
 *   POST /api/ai/recordings/:id/frames            a frame at each step (ffmpeg)
 *   POST /api/ai/recordings/:id/voice             { script? } a synthesised voice-over (local TTS)
 *   POST /api/ai/recordings/:id/translate         { kind, to }
 *   POST /api/ai/recordings/:id/apply             { kind: title | summary } use it as the recording's own;
 *                                                 { kind: overlays } add the suggested overlays to the annotate track;
 *                                                 { kind: jira-updates, which? } create the Jira work items (integrations)
 *   GET  /api/ai/recordings/:id/jira-updates      { updates }: the suggested updates, as apply would create them
 *   POST /api/ai/recordings/:id/avatar            { on } the synthetic avatar that speaks the voice-over (avatar.ts)
 *   GET  /api/ai/recordings/:id/figma            a zip: a PNG at each step and README.txt, for Figma (figma.ts)
 *   GET  /api/ai/material/:id?kind=               the material and instruction (what the agent provider hands out)
 *   GET  /api/ai/search?q=&id=                    moments that match
 *   POST /api/ai/ask                              { question, id? } an answer with citations
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Feature, FeatureContext, FeatureMcpDeps } from '../types.js'
import { readJsonBody } from '../../server/files.js'
import { sendJson } from '../../server/http.js'
import { BadId } from '../../store/library.js'
import { AI_FILES, ItemSchema, KINDS, KindSchema, LABELS, ProviderIdSchema, SettingsSchema, TargetSchema, ToneSchema, type Kind } from './schema.js'
import { AiEngine, AiError } from './engine.js'
import { ProviderError } from './provider.js'
import { ToolMissing } from './media.js'
import { materialText } from './material.js'
import { instruction } from './provider.js'
import { agentPrompt, steps } from './heuristic.js'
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
  key: z.string().min(10).max(400).nullable().optional(),
})
const SetBody = z.object({ text: z.string().max(200_000), items: z.array(ItemSchema).max(500).optional(), tone: ToneSchema.optional(), target: TargetSchema.optional() })
const ApplyBody = z.object({ kind: z.enum(['title', 'summary', 'overlays', 'jira-updates']), which: z.array(z.number().int().min(0).max(49)).max(50).optional() })
const AskBody =z.object({ question: z.string().min(1).max(2000), id: z.string().regex(ID).optional() })

function status(error: unknown): number {
  if (error instanceof AiError || error instanceof ProviderError || error instanceof ToolMissing) return error.status
  if (error instanceof z.ZodError || error instanceof SyntaxError) return 400
  if (error instanceof BadId) return 404
  return 500
}

async function body<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  return schema.parse(await readJsonBody(req))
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
      if (what === 'search' && parts.length === 3 && method === 'GET') {
        const only = url.searchParams.get('id') ?? undefined
        if (only && !ID.test(only)) throw new AiError('not a recording id')
        return done(res, await engine.search((url.searchParams.get('q') ?? '').slice(0, 500), 20, only))
      }
      if (what === 'ask' && parts.length === 3 && method === 'POST') {
        const input = await body(req, AskBody)
        return done(res, await engine.ask(input.question, input.id))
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
        if (verb === 'figma' && parts.length === 5 && method === 'GET') {
          const made = await engine.figma(id)
          res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': made.zip.length, 'Content-Disposition': `attachment; filename="${made.name}"`, 'Cache-Control': 'no-store', 'X-Frames': String(made.frames) })
          res.end(made.zip)
          return true
        }
        if (verb === 'jira-updates' && parts.length === 5 && method === 'GET') return done(res, { updates: jiraUpdates(await engine.read(id)) })
      }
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
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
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
    description: 'Make outputs for a recording with the provider chosen in FormRec Settings: local templates (no network) or the Anthropic API with the saved key (sends the transcript to Anthropic). With the agent provider this answers with what to do instead: use formrec_ai_material and formrec_ai_set.',
    inputSchema: { id: rid, kinds: z.array(KindSchema).min(1).max(KINDS.length), tone: ToneSchema.optional(), target: TargetSchema.optional(), provider: z.enum(['local', 'anthropic']).optional().describe('override the provider in Settings') },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, (input) => reply(async () => {
    const file = await engine.generate(input.id, input.kinds, input)
    return Object.fromEntries(input.kinds.map((k) => [k, file.outputs[k]]))
  }))
  server.registerTool('formrec_ai_get', {
    title: 'Read AI outputs',
    description: 'Every AI output saved for a recording (title, summary, chapters, tasks with check marks, links, documents, issues, messages, prompt for agents), with who wrote each.',
    inputSchema: { id: rid },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, (input) => reply(() => engine.read(input.id)))
  server.registerTool('formrec_agent_prompt', {
    title: 'Recording as a prompt for an agent',
    description: 'Record for agent: turn a recording (narration, chapters, pages, code anchors, frames) into a step-by-step task prompt with timestamps, for Claude Code, Cursor or Codex. Read it and do the task, or hand it on.',
    inputSchema: { id: rid, target: TargetSchema.default('claude') },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, (input) => reply(async () => {
    const saved = (await engine.read(input.id)).outputs['agent-prompt']
    if (saved && saved.provider !== 'local' && (saved.target ?? 'claude') === input.target) return saved.text
    const m = await engine.material(input.id)
    return agentPrompt(m, steps(m), input.target)
  }))
  server.registerTool('formrec_search', {
    title: 'Search recordings',
    description: 'Search every recording\'s transcript, titles and chapters. Answers with moments: recording id, title, time in ms and the words, best first.',
    inputSchema: { query: z.string().min(1).max(500), id: z.string().regex(ID).optional().describe('only this recording') },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, (input) => reply(() => engine.search(input.query, 20, input.id)))
  server.registerTool('formrec_ask', {
    title: 'Ask your recordings',
    description: 'Ask a question across the library (or one recording): an answer with numbered citations to moments (recording id and time). Uses the Anthropic API when it is the provider in Settings, otherwise quotes the best moments.',
    inputSchema: { question: z.string().min(1).max(2000), id: z.string().regex(ID).optional() },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  }, (input) => reply(() => engine.ask(input.question, input.id)))
  server.registerTool('formrec_ai_tasks', {
    title: 'Check off a task',
    description: 'Mark one of a recording\'s tasks (index from formrec_ai_get outputs.tasks.items) done or not done.',
    inputSchema: { id: rid, index: z.number().int().min(0).max(499), done: z.boolean() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => reply(async () => (await engine.task(input.id, input.index, input.done)).outputs.tasks))
}

let stopAuto: (() => void) | undefined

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
    ctx.events.on('saved', onSaved)
    stopAuto = () => ctx.events.off('saved', onSaved)
  },
  async stop() {
    stopAuto?.()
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
    })
    engines.set(ctx, engine)
  }
  return engine
}

export type { Kind }
