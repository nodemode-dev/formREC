import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { reply, READ_ONLY, WRITES } from '../../mcp/reply.js'
import { readJsonBody } from '../../server/files.js'
import { BadId, type Library } from '../../store/library.js'
import type { Feature, FeatureContext, FeatureMcpDeps } from '../types.js'
import { queueFor } from '../share/renditions.js'
import { getShare, listShares } from '../share/store.js'
import { DEFAULT_VOICE, kokoro, MAX_SPEED, MIN_SPEED, VoiceError } from './kokoro.js'
import { change, ChangeSchema, generate, LINE_FILE, MAX_NOTES, MAX_TEXT, readVoiceSettings, removeAll, SettingsPatchSchema, stateOf, voiceoverVtt, writeVoiceSettings, type VoiceoverState } from './store.js'

const REC = /^[a-z0-9][a-z0-9-]{0,80}$/
const STEP = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/
const GenerateSchema = z.object({ stepId: z.string().regex(STEP).optional(), all: z.boolean().optional() })
const PreviewSchema = z.object({ text: z.string().min(1).max(400), voice: z.string().max(40).optional(), speed: z.number().min(MIN_SPEED).max(MAX_SPEED).optional() })

function send(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
  return true
}

export async function engineState(dataDir: string) {
  return { engine: await kokoro(dataDir).status(), settings: await readVoiceSettings(dataDir) }
}

async function shared(library: Library, id: string, state: VoiceoverState): Promise<VoiceoverState> {
  void getShare(library, id).then((share) => { if (share) queueFor(library).enqueue(id, { changed: true }) }, () => undefined)
  return state
}

function reshareAll(library: Library): void {
  void listShares(library).then((all) => { for (const { recordingId } of all) queueFor(library).enqueue(recordingId, { delayMs: 3000 }) }, () => undefined)
}

function vtt(res: ServerResponse, body: string): true {
  res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'no-store' }).end(body)
  return true
}

function routes(ctx: FeatureContext) {
  const engine = kokoro(ctx.dataDir)
  return async (req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<boolean> => {
    if (parts[1] !== 'voiceover') return false
    const id = parts[2]
    const sub = parts[3]
    const method = req.method ?? 'GET'
    try {
      if (id === '-') {
        if (sub === 'status' && method === 'GET' && parts.length === 4) return send(res, 200, await engineState(ctx.dataDir))
        if (sub === 'settings' && method === 'PUT' && parts.length === 4) {
          const patch = SettingsPatchSchema.parse(await readJsonBody(req, 4096))
          await writeVoiceSettings(ctx.dataDir, patch)
          if (patch.duck !== undefined || patch.duckLevel !== undefined || patch.loudness !== undefined) reshareAll(ctx.library)
          return send(res, 200, await engineState(ctx.dataDir))
        }
        if (sub === 'setup' && method === 'POST' && parts.length === 4) { engine.startSetup(); return send(res, 202, await engineState(ctx.dataDir)) }
        if (sub === 'setup' && method === 'DELETE' && parts.length === 4) { await engine.remove(); return send(res, 200, await engineState(ctx.dataDir)) }
        if (sub === 'cancel' && method === 'POST' && parts.length === 4) { engine.cancelSetup(); return send(res, 200, await engineState(ctx.dataDir)) }
        if (sub === 'voices' && method === 'GET' && parts.length === 4) return send(res, 200, { voices: await engine.voices(), default: DEFAULT_VOICE })
        if (sub === 'preview' && method === 'POST' && parts.length === 4) {
          const body = PreviewSchema.parse(await readJsonBody(req, 4096))
          const settings = await readVoiceSettings(ctx.dataDir)
          const speech = await engine.speak(body.text, { voice: body.voice ?? settings.voice, speed: body.speed ?? settings.speed })
          res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': String(speech.audio.length), 'Cache-Control': 'no-store' }).end(speech.audio)
          return true
        }
        return false
      }
      if (!id || !REC.test(id)) return false
      if (!(await ctx.library.exists(id))) return send(res, 404, { error: 'no such recording' })
      if (parts.length === 3 && method === 'GET') return send(res, 200, await stateOf(ctx.library, id))
      if (parts.length === 3 && method === 'PUT') return send(res, 200, await shared(ctx.library, id, await change(ctx.library, id, ChangeSchema.parse(await readJsonBody(req, 512 * 1024)))))
      if (parts.length === 3 && method === 'DELETE') return send(res, 200, await shared(ctx.library, id, await removeAll(ctx.library, id)))
      if (sub === 'generate' && parts.length === 4 && method === 'POST') return send(res, 200, await shared(ctx.library, id, await generate(ctx.library, id, GenerateSchema.parse(await readJsonBody(req, 4096).catch(() => ({}))))))
      if (sub === 'captions.vtt' && parts.length === 4 && method === 'GET') return vtt(res, voiceoverVtt(await stateOf(ctx.library, id)))
      return false
    } catch (error) {
      if (error instanceof z.ZodError) return send(res, 400, { error: error.issues.map((i) => `${i.path.join('.') || 'value'}: ${i.message}`).join('; ') })
      if (error instanceof BadId) return send(res, 400, { error: error.message })
      if (error instanceof VoiceError) return send(res, error.status, { error: error.message })
      throw error
    }
  }
}

async function voicesReply(dataDir: string) {
  const status = await kokoro(dataDir).status()
  const settings = await readVoiceSettings(dataDir)
  if (!status.ready) {
    const reason = !status.platform.supported ? status.platform.note
      : status.job?.state === 'running' ? 'The built-in voice is being set up in FormREC right now. Retry when the setup has finished.'
        : 'The built-in voice is not set up yet. The person sets it up once in FormREC, in Settings, Voice.'
    return { engine: 'builtin', ready: false, reason, settings }
  }
  const voices = await kokoro(dataDir).voices()
  return { engine: 'builtin', ready: true, settings, voices: voices.map((v) => ({ id: v.id, name: v.name, language: v.language, group: v.group })) }
}

function voiceTools(server: McpServer, deps: FeatureMcpDeps): void {
  server.registerTool('formrec_list_voices', {
    title: 'Voice-over voices',
    description: 'Reads the built-in voice (Kokoro, offline on this computer): whether it is ready, why not when it is not, the default voice and speed from Settings, Voice, and its voices with id, name, language and group when it is ready.',
    inputSchema: {},
    annotations: READ_ONLY,
  }, () => reply(() => voicesReply(deps.dataDir)))

  server.registerTool('formrec_voiceover', {
    title: 'Voice-over for a recording',
    description: 'Reads or makes the spoken voice-over of a recording with the built-in voice (Kokoro). Each line starts at its chapter (its say text, or text given here) and is mixed into the player, exports and share renditions, with the recording\'s own sound ducked under it (Settings, Voice). Give only the recording to read its lines. text with stepId changes that line; text with atMs adds a line; notes turns speaker notes or a script into lines (a row starting m:ss lands at that time, other paragraphs go one per chapter in order); generate speaks every missing or changed line (all: true for every line, or stepId for one); voice and speed (0.5 to 2) set this recording\'s voice, or with stepId only that line\'s (null goes back to the recording\'s); on turns the voice-over on or off; remove clears one line; captions: true adds the spoken lines as WebVTT on the recording\'s timeline.',
    inputSchema: {
      recording: z.string().regex(REC).describe('the recording (from formrec_list)'),
      stepId: z.string().regex(STEP).optional().describe('a line, as this tool lists it (a chapter step id)'),
      text: z.string().min(1).max(MAX_TEXT).optional().describe('the words to speak'),
      atMs: z.number().int().min(0).optional().describe('where a new line starts, in ms on the recording'),
      voice: z.string().max(40).nullable().optional().describe('a voice id from formrec_list_voices; with stepId, that line only'),
      speed: z.number().min(MIN_SPEED).max(MAX_SPEED).nullable().optional().describe('0.5 to 2; with stepId, that line only'),
      notes: z.string().min(1).max(MAX_NOTES).optional().describe('speaker notes or a script to make lines from'),
      on: z.boolean().optional(),
      generate: z.boolean().optional().describe('speak the lines now'),
      all: z.boolean().optional().describe('with generate, speak every line again'),
      remove: z.string().regex(STEP).optional().describe('a line to clear'),
      captions: z.boolean().optional().describe('add the spoken lines as WebVTT'),
    },
    annotations: WRITES,
  }, (input) => reply(async () => {
    const { recording, stepId, text, atMs, voice, speed, notes, on, all, remove } = input
    if (typeof voice === 'string' && !/^[a-z]{2}_[a-z0-9]{1,30}$/.test(voice)) throw new VoiceError(`There is no built-in voice named ${voice}.`, 422)
    const line = stepId && (text !== undefined || voice !== undefined || speed !== undefined)
      ? { stepId, ...(text !== undefined ? { text } : {}), ...(voice !== undefined ? { voice } : {}), ...(speed !== undefined ? { speed } : {}) }
      : undefined
    const edits = {
      ...(on !== undefined ? { on } : {}),
      ...(!stepId && voice !== undefined ? { voice } : {}),
      ...(!stepId && speed !== undefined ? { speed } : {}),
      ...(line ? { lines: [line] } : {}),
      ...(text !== undefined && !stepId && atMs !== undefined ? { add: { text, atMs } } : {}),
      ...(notes !== undefined ? { fromNotes: notes } : {}),
      ...(remove ? { remove } : {}),
    }
    let state = Object.keys(edits).length > 0 ? await change(deps.library, recording, edits) : await stateOf(deps.library, recording)
    if (input.generate) state = await generate(deps.library, recording, { ...(stepId ? { stepId } : {}), ...(all ? { all } : {}) })
    if (Object.keys(edits).length > 0 || input.generate) await shared(deps.library, recording, state)
    return {
      ...state,
      lines: state.lines.map(({ cues, file, ...l }) => ({ ...l, made: Boolean(file), sentences: cues.length })),
      ...(input.captions ? { captions: voiceoverVtt(state) } : {}),
    }
  }))
}

export const feature: Feature = {
  id: 'voiceover',
  routes,
  files: LINE_FILE,
  mcp: voiceTools,
}
