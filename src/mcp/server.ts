import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { refusalFor, TOOL_SCOPES, type ToolScope } from './scope.js'
import { remoteGate, type ConsentGate } from './consent.js'
import { contractConfig } from './contract.js'
import { GUIDE } from './guide.js'
import { demosTool } from './demos.js'
import {
  deleteTool,
  formcutTool,
  getTool,
  listPage,
  RECORD_MAX_MINUTES,
  recordTool,
  renameTool,
  resolvePlayerBase,
  validateTool,
  type ToolDeps,
} from './tools.js'
import { DESTRUCTIVE, OPEN_WORLD, READ_ONLY, UPDATES, reply, type ToolReply } from './reply.js'
import { keyReply } from './player-links.js'
import { DeleteOutput, DemosOutput, FormcutOutput, GetOutput, ListOutput, RecordOutput, RenameOutput, ValidateOutput } from './schemas.js'
import { FEATURES } from '../features/index.js'
import { registerJobTools, JOB_TOOLS, type JobTarget } from './jobs.js'
import { registerWindowTools, WINDOW_TOOLS } from '../window/tools.js'
import { remoteCaller } from '../window/bridge.js'

const walkInput = {
  walkthrough: z.record(z.string(), z.unknown()).optional().describe('the walkthrough object (see formrec_guide)'),
  file: z.string().optional().describe('or a path to a walkthrough JSON file inside the allowed folders'),
}

const recordingId = z.string().min(1).max(81).describe('recording id from formrec_list or formrec_record')

/** What `initialize` tells every agent before its first call: how to look, how to change things, and who decides. */
export const INSTRUCTIONS =
  'FormREC records walkthroughs of websites and keeps a library of recordings on this computer. Read formrec_guide first. ' +
  'Look before and after you change anything: formrec_list and formrec_get read the library, formrec_window_commands shows what the open window can do. ' +
  'Every tool that changes something asks the person in the FormREC window first, per call: they can deny, allow once, or always allow that tool. ' +
  'A refusal says why; do not retry a declined or blocked call unless the person asks. With no FormREC window open, changes are refused unless the person allowed outside agents in Settings, Agents. ' +
  'Library and document imports and exports reach the home or temporary folder only, and never replace an existing file. ' +
  'Long work (recording, exports, transcripts) can run as a background job with formrec_job_start and formrec_job_status.'

/** The core tools' names, in the order they are registered; feature tools come after them. */
export const CORE_TOOLS = [
  'formrec_guide',
  'formrec_validate',
  'formrec_record',
  'formrec_list',
  'formrec_get',
  'formrec_rename',
  'formrec_delete',
  'formrec_open_in_formcut',
  'formrec_demos',
] as const

/**
 * Registered right after the core tools, but only where the server has a window caller (the app's /mcp,
 * `formrec mcp` and `formrec mcp --http`): the window's commands and background jobs. Not on the relay's bridge.
 */
export const WINDOW_AND_JOB_TOOLS = [...WINDOW_TOOLS, ...JOB_TOOLS] as const

/** The ids a tool's arguments or answer name: the recordings a window should show again after an agent changed them. */
function changedIds(args: unknown, out: ToolReply): string[] {
  const ids: string[] = []
  const take = (v: unknown): void => { if (typeof v === 'string') ids.push(v); else if (Array.isArray(v)) for (const x of v) if (typeof x === 'string') ids.push(x) }
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
  for (const k of ['id', 'ids', 'recordingId', 'recordingIds']) take(a[k])
  const s = out.structuredContent ?? {}
  take(s['id'])
  take((s['recording'] as { id?: unknown } | undefined)?.id)
  return ids
}

/**
 * Which tools a server offers. Stdio, HTTP inside the app and `formrec mcp --http` offer all of them (no `ToolSet`);
 * the relay passes the subset a remote agent may use. Names not listed are not registered at all.
 */
export interface ToolSet {
  /** Core tool names (CORE_TOOLS); default all. */
  core?: readonly string[]
  /** Feature ids (src/features); default all. */
  features?: readonly string[]
  /** What the owner offers (the bridge's choice, from each tool's annotations); default everything. */
  scope?: ToolScope
  /** Tool names never offered, whatever the scope. */
  deny?: readonly string[]
}

export { refusalFor, TOOL_SCOPES, type ToolScope }

const built = new WeakMap<McpServer, { names: string[]; refused: Map<string, string>; titles: Map<string, string> }>()

/** Every tool the server registered, and the reason for each one it does not offer. */
export function toolReport(server: McpServer): { names: readonly string[]; refused: ReadonlyMap<string, string>; titles: ReadonlyMap<string, string> } {
  return built.get(server) ?? { names: [], refused: new Map(), titles: new Map() }
}

/**
 * Tools whose changes go through an app route that asks the person itself (server/http.ts `askedRoute`, the window's
 * /api/window/run): asking here as well would ask twice, and an ask in the agent's own process is only advisory.
 */
export const ASKED_BY_THE_APP: ReadonlySet<string> = new Set(['formrec_window_command_run', 'formrec_tunnel', 'formrec_phone'])

type Hints = { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean } | undefined
interface Subject { tool: string; title?: string; args: unknown; quiet: boolean; risky: boolean }

/** Not asked about: a tool that only reads this computer, or one the app asks about at its own route. */
const quiet = (name: string, a: Hints): boolean => ASKED_BY_THE_APP.has(name) || (a?.readOnlyHint === true && a.openWorldHint !== true)
/** May destroy or reach outside: asked about even for an agent the person started in the dock. */
const risky = (a: Hints): boolean => (a?.readOnlyHint !== true && a?.destructiveHint !== false) || a?.openWorldHint !== false

/** The one place an MCP server is built, for every transport: stdio, Streamable HTTP, and the relay's remote agents. */
export function buildServer(deps: ToolDeps, version: string, tools: ToolSet = {}, consent?: ConsentGate): McpServer {
  const server = new McpServer({ name: 'formrec', version }, { instructions: INSTRUCTIONS })
  const registered = new Map<string, RegisteredTool>()
  const register = server.registerTool.bind(server)
  const base = (): Promise<string | undefined> => resolvePlayerBase(deps.playerBase)
  // What a background job runs (jobs.ts): the tool's own handler, after the consent formrec_job_start already passed.
  const runners = new Map<string, JobTarget>()
  const jobSubject = (input: unknown): Subject => {
    const given = (input && typeof input === 'object' ? input : {}) as { tool?: unknown; args?: unknown }
    const target = typeof given.tool === 'string' ? registered.get(given.tool) : undefined
    // A name that is not a tool is asked about as the job tool itself (jobs.ts then refuses it), never stored as Always.
    if (!target || typeof given.tool !== 'string') return { tool: 'formrec_job_start', args: given.args, quiet: false, risky: true }
    return { tool: given.tool, title: target.title ? `${target.title} (as a background job)` : undefined, args: given.args, quiet: quiet(given.tool, target.annotations), risky: risky(target.annotations) }
  }
  server.registerTool = ((name: string, ...rest: unknown[]) => {
    // Every answer's player links get their form in one place (player-links.ts): no run token, a player key per recording.
    const handler = rest[rest.length - 1] as (...args: unknown[]) => unknown
    // The contract (contract.ts): a tool with no real title or a hint left out does not load; schemas are strict.
    const config = contractConfig(name, rest[0] as { title?: string; inputSchema?: Record<string, z.ZodType> | z.ZodType; annotations?: Hints } | undefined)
    const reads = config?.annotations?.readOnlyHint === true
    const asks = consent !== undefined
    const finish = async (args: unknown, out: ToolReply): Promise<ToolReply> => {
      const keyedOut = await keyReply(out, base, deps.library.dataDir)
      // An agent's change shows in the open window at once (window/bridge.ts `changed`).
      if (!reads && !keyedOut.isError && deps.window && !name.startsWith('formrec_window_') && !name.startsWith('formrec_job_')) deps.window.changed(changedIds(args, keyedOut), name)
      return keyedOut
    }
    const keyed = async (...args: unknown[]): Promise<unknown> => {
      if (asks) {
        const extra = args[args.length - 1] as { authInfo?: { token?: string } } | undefined
        const input = args.length > 1 ? args[0] : undefined
        // A background job is asked about as the tool it runs, so "always" for one tool never covers every other one.
        const subject: Subject = name === 'formrec_job_start' ? jobSubject(input) : { tool: name, title: config?.title, args: input, quiet: quiet(name, config?.annotations), risky: risky(config?.annotations) }
        if (!subject.quiet) {
          const why = await consent({ agent: server.server.getClientVersion()?.name ?? '', tool: subject.tool, title: subject.title, args: subject.args, token: extra?.authInfo?.token, risky: subject.risky })
          if (why) return { content: [{ type: 'text', text: why }], isError: true }
        }
      }
      return finish(args.length > 1 ? args[0] : undefined, (await handler(...args)) as ToolReply)
    }
    const shape = config?.inputSchema
    const schema = shape === undefined ? undefined : shape instanceof z.ZodType ? shape : z.object(shape)
    runners.set(name, {
      check: (args) => {
        if (!schema) return { ok: true, value: undefined }
        const parsed = schema.safeParse(args)
        return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: parsed.error.issues.map((i) => `${i.path.join('.') || 'args'}: ${i.message}`).join('; ') }
      },
      run: async (args, extra) => finish(args, (await (schema ? handler(args, extra) : handler(extra))) as ToolReply),
    })
    const tool = (register as (n: string, ...r: unknown[]) => RegisteredTool)(name, config, ...rest.slice(1, -1), keyed)
    registered.set(name, tool)
    return tool
  }) as typeof server.registerTool
  server.registerTool(
    'formrec_guide',
    {
      title: 'How to record with FormREC',
      description: 'How to write a walkthrough that records any website or web app (yours or anyone\'s), and what the other tools do. Read this first.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    () => reply(async () => GUIDE),
  )
  server.registerTool(
    'formrec_validate',
    {
      title: 'Check a walkthrough',
      description:
        'Parse a walkthrough and resolve its optional code anchors without recording. problems lists every anchor that is not ok; fix them (or drop the anchors) before formrec_record. An invalid walkthrough is an error naming each bad field.',
      inputSchema: walkInput,
      outputSchema: ValidateOutput,
      annotations: READ_ONLY,
    },
    (input) => reply(() => validateTool(deps, input), { structured: true }),
  )
  server.registerTool(
    'formrec_record',
    {
      title: 'Record a walkthrough',
      description:
        'Play a walkthrough in a headless browser on any http(s) website or web app and save it as a recording: video, captions and chapters (with code anchors when the walkthrough names a codebase). Sends a progress notification per step when the request has a progressToken, stops when the request is cancelled (nothing is saved), and stops after maxMinutes. Check failedSteps before reporting.',
      inputSchema: {
        ...walkInput,
        headed: z.boolean().optional().describe('show the browser window while recording'),
        baseUrl: z.string().optional().describe("override the walkthrough's baseUrl, for example a dev server's port or a staging site"),
        autoRedact: z.boolean().optional().describe("cover passwords, card fields and anything that looks like a key, token, card number or email on the page before it is recorded; default: the owner's setting, which is on"),
        maxMinutes: z
          .number()
          .min(0.1)
          .max(RECORD_MAX_MINUTES)
          .optional()
          .describe(`stop and fail the recording after this many minutes (default and most ${RECORD_MAX_MINUTES})`),
      },
      outputSchema: RecordOutput,
      annotations: OPEN_WORLD,
    },
    (input, extra) => {
      const token = extra._meta?.progressToken
      const progress = (progress: number, total: number, message: string): void => {
        if (token === undefined) return
        void extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress, total, message } }).catch(() => undefined)
      }
      const onStep = token === undefined ? undefined : (i: number, n: number, title: string): void => progress(i, n, `step ${i + 1} of ${n}: ${title}`)
      return reply(async () => {
        const done = await recordTool(deps, input, { onStep, signal: extra.signal })
        progress(done.chapters.length, done.chapters.length, 'saved')
        return done
      }, { structured: true })
    },
  )
  server.registerTool(
    'formrec_list',
    {
      title: 'List recordings',
      description: 'The saved recordings, newest first: id, title, who made it (person or agent), mode, length, chapters and tracks. Filter with query (words in the title or summary) and source; cut with limit.',
      inputSchema: {
        limit: z.number().int().min(1).max(1000).optional().describe('at most this many (default 100)'),
        query: z.string().max(200).optional().describe('words that must all be in the title, summary or id'),
        source: z.enum(['person', 'agent']).optional().describe('only recordings a person made in the studio, or only agent walkthroughs'),
      },
      outputSchema: ListOutput,
      annotations: READ_ONLY,
    },
    (input) => reply(() => listPage(deps, input), { structured: true }),
  )
  server.registerTool(
    'formrec_get',
    {
      title: 'Read a recording',
      description:
        'One recording: chapters with timestamps and captions, tracks, UI anchors and resolved code anchors (path, line, snippet, commit, link) when it has any, its files on disk and the player link.',
      inputSchema: { id: recordingId },
      outputSchema: GetOutput,
      annotations: READ_ONLY,
    },
    (input) => reply(() => getTool(deps, input), { structured: true }),
  )
  server.registerTool(
    'formrec_rename',
    {
      title: 'Rename a recording',
      description: 'Set a recording\'s title and/or summary (what the library, the player and exports show). Nothing else changes.',
      inputSchema: {
        id: recordingId,
        title: z.string().max(200).optional().describe('the new title'),
        summary: z.string().max(2000).optional().describe('the new summary, empty to clear it'),
      },
      outputSchema: RenameOutput,
      annotations: UPDATES,
    },
    (input) => reply(() => renameTool(deps, input), { structured: true }),
  )
  server.registerTool(
    'formrec_delete',
    {
      title: 'Delete a recording',
      description:
        'Delete a recording and every file in its folder (video, tracks, captions, feature files). It cannot be undone: ask the person first, and pass confirm with the id again.',
      inputSchema: { id: recordingId, confirm: z.string().describe('the id again, to show the deletion is meant') },
      outputSchema: DeleteOutput,
      annotations: DESTRUCTIVE,
    },
    (input) => reply(() => deleteTool(deps, input), { structured: true }),
  )
  server.registerTool(
    'formrec_open_in_formcut',
    {
      title: 'Open in FormCut',
      description:
        'Hand a recording to FormCut, the Form family video editor, as a new project with each track (or the video) on its own timeline track. Needs FormCut running on this computer; the error says so when it is not.',
      inputSchema: { id: recordingId },
      outputSchema: FormcutOutput,
      annotations: OPEN_WORLD,
    },
    (input) => reply(() => formcutTool(deps, input), { structured: true }),
  )
  server.registerTool(
    'formrec_demos',
    {
      title: 'List the demos',
      description:
        'The demos that ship with FormREC: id, title, what each shows, its chapters, and the player link (#/demo/<id> on the running server) to point a person at.',
      inputSchema: {},
      outputSchema: DemosOutput,
      annotations: READ_ONLY,
    },
    () => reply(() => demosTool(deps), { structured: true }),
  )
  if (deps.window) {
    registerWindowTools(server, deps.window, () => server.server.getClientVersion()?.name ?? '')
    // A job may run only what this server offers: not a tool removed below, nor one its scope disabled.
    registerJobTools(server, (tool) => {
      const r = registered.get(tool)
      const runner = runners.get(tool)
      if (!r || !runner) return `no tool ${tool} on this server`
      if (!r.enabled) return `${tool} is not offered on this server`
      return runner
    })
  }
  if (tools.core) {
    for (const [name, tool] of [...registered]) {
      if (tools.core.includes(name)) continue
      tool.remove()
      registered.delete(name)
    }
  }
  // Each feature registers its own tools (src/features/<id>/index.ts `mcp`).
  const featureDeps = { library: deps.library, dataDir: deps.library.dataDir, playerBase: base }
  for (const feature of FEATURES) if (!tools.features || tools.features.includes(feature.id)) feature.mcp?.(server, featureDeps)
  const refused = new Map<string, string>()
  for (const [name, tool] of registered) {
    const why = refusalFor(name, tool.annotations, tools.scope, tools.deny)
    if (!why) continue
    refused.set(name, why)
    tool.disable()
  }
  built.set(server, { names: [...registered.keys()], refused, titles: new Map([...registered].map(([n, t]) => [n, t.title ?? n])) })
  return server
}

function stdioServer(deps: ToolDeps, version: string): McpServer {
  // Window commands reach the running app's window over its loopback API (window/bridge.ts remoteCaller).
  const withWindow: ToolDeps = { ...deps, window: deps.window ?? remoteCaller(deps.library.dataDir) }
  return buildServer(withWindow, version, {}, remoteGate(deps.library.dataDir))
}

export async function serveMcp(deps: ToolDeps, version: string): Promise<void> {
  await stdioServer(deps, version).connect(new StdioServerTransport())
}

/** `formrec run mcp --check`: the stdio server's name, version and tool count, asked of the server itself. */
export async function checkLine(deps: ToolDeps, version: string): Promise<string> {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
  const [near, far] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'formrec-check', version: '1' })
  await Promise.all([stdioServer(deps, version).connect(far), client.connect(near)])
  const { tools } = await client.listTools()
  const said = client.getServerVersion()
  await client.close()
  return JSON.stringify({ app: said?.name, version: said?.version, tools: tools.length, transports: ['stdio', 'http'] })
}
