import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { z } from 'zod'
import { readJsonBody } from '../server/files.js'
import { CONSENT_CHOICES, ConsentBroker, OUTSIDE_POLICIES, type ConsentEvent } from '../mcp/consent.js'
import { LaunchRefused } from '../agents/win-launch.js'
import { ptyMissing } from './pty.js'
import { AGENT_TABS, agentEnv, childEnv, claudeConfig, hasEntryFile, installArgv, installLine, locate, ollamaAnswers, ollamaSetting, programLaunch, programStatus, PROGRAMS, removeFile, removeTabEntry, shellLaunch, tabToken, warmLookup, writeProjectEntry, writeTabEntry, type AgentTab } from './programs.js'
import { originAllowed, TerminalSockets, Tickets } from './socket.js'
import { NoPty, Terminals, TooMany, typeWhenReady, type Launch, type Session } from './terminals.js'
import { WINDOW_ONLY, type WindowKey } from '../server/window-key.js'

export const DOCK_CONTRACT = '2.3.0'

export interface DockServerOptions {
  dataDir: string
  port(): number | undefined
  codebase?: { root: string }
  /** The agent bridge (src/window/bridge.ts): a consent stream opened with `?window=1` carries its events too. */
  windows?: { attach(req: IncomingMessage, res: ServerResponse): void }
  /**
   * The window key (src/server/window-key.ts). Every dock route but `POST /api/mcp/consent/ask` needs it: the
   * terminals, the questions waiting, the answers and the outside-agents policy are the window's alone.
   */
  window: WindowKey
  /** The tools the app offers, name to title: a question another process relays must name one of them. */
  tools?: () => ReadonlyMap<string, string>
}

/** The first line of a relayed question's notes: the arguments come from the agent's own process, unchecked. */
export const RELAYED_NOTE = 'As the agent\'s own process reported them (FormREC did not see the call):'

export interface DockServer {
  routes(req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<boolean>
  owns(req: IncomingMessage): boolean
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void
  tabTokens(): string[]
  consent: ConsentBroker
  close(): void
}

class Refusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}

const Size = { cols: z.number().int().optional(), rows: z.number().int().optional() }
const OpenBody = z.object({ ...Size, title: z.string().max(60).optional() }).passthrough()
const ClaudeBody = z.object({ ...Size, prompt: z.string().max(100_000).optional(), resume: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/).optional(), fresh: z.boolean().optional() }).passthrough()
const AgentBody = z.object({ ...Size, kind: z.enum(AGENT_TABS) }).passthrough()
const InstallBody = z.object({ ...Size, kind: z.enum(['claude', ...AGENT_TABS]) }).passthrough()
const SizeBody = z.object({ cols: z.number().int(), rows: z.number().int() }).passthrough()
const ResultBody = z.object({ id: z.unknown().optional(), result: z.unknown().optional() }).passthrough()
const AskBody = z.object({
  agent: z.string().max(200),
  tool: z.string().min(1).max(120),
  title: z.string().max(200).optional(),
  args: z.string().max(4000).optional(),
  notes: z.array(z.string().max(1100)).max(14).optional(),
})
const AnswerBody = z.object({ id: z.string().min(1).max(80), choice: z.enum(CONSENT_CHOICES) })
const PolicyBody = z.object({ policy: z.enum(OUTSIDE_POLICIES) })
const ForgetBody = z.object({ tool: z.string().max(120).optional() })

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
}

function refuse(res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { error: message, detail: message, code })
}

async function body<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown = {}
  try {
    raw = await readJsonBody(req, 256 * 1024)
  } catch {
    raw = {}
  }
  const parsed = schema.safeParse(raw ?? {})
  if (!parsed.success) throw new Refusal(422, 'bad-request', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '))
  return parsed.data
}

export function createDock(o: DockServerOptions): DockServer {
  const terminals = new Terminals()
  const tickets = new Tickets()
  const sockets = new TerminalSockets(terminals, tickets)
  const tokens = new Set<string>()
  const home = (): string => o.codebase?.root ?? os.homedir()
  const tabsDir = (): string => path.join(o.dataDir, 'agent-tabs')
  const mcpUrl = (): string => `http://127.0.0.1:${o.port() ?? 8770}/mcp`
  const consent = new ConsentBroker(o.dataDir)
  const streams = new Set<ServerResponse>()
  warmLookup()

  const consentStream = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
    const send = (event: ConsentEvent): void => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`) }
    send({ type: 'state', state: await consent.state() })
    for (const question of consent.questions()) send({ type: 'add', question })
    const off = consent.watch(send)
    const beat = setInterval(() => { if (!res.writableEnded) res.write(': keep\n\n') }, 25_000)
    beat.unref()
    streams.add(res)
    req.on('close', () => { off(); clearInterval(beat); streams.delete(res) })
    // The app's window: one long request carries both, so it holds one of the browser's six connections to this host.
    if (o.windows && new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('window') === '1') o.windows.attach(req, res)
  }

  const consentRoutes = async (req: IncomingMessage, res: ServerResponse, b: string | undefined, method: string): Promise<boolean> => {
    if (b === undefined && method === 'GET') { sendJson(res, 200, { ...(await consent.state()), questions: consent.questions(), watching: consent.watching() }); return true }
    if (b === 'stream' && method === 'GET') { await consentStream(req, res); return true }
    if (method !== 'POST') return false
    if (b === 'ask') {
      const a = await body(req, AskBody)
      // The asker names a tool; the app words the question from its own list, so it cannot be dressed up.
      const title = o.tools?.().get(a.tool)
      if (title === undefined) throw new Refusal(400, 'unknown-tool', `${a.tool.slice(0, 120)} is not a FormREC tool.`)
      const verdict = await consent.ask({ agent: a.agent, tool: a.tool, title, notes: [RELAYED_NOTE, ...(a.notes ?? []).slice(0, 13)] })
      sendJson(res, 200, { verdict })
      return true
    }
    if (b === 'answer') {
      const a = await body(req, AnswerBody)
      if (!(await consent.answer(a.id, a.choice))) throw new Refusal(404, 'no-question', 'That question was already answered or has expired.')
      sendJson(res, 200, { ok: true })
      return true
    }
    if (b === 'policy') { sendJson(res, 200, await consent.setPolicy((await body(req, PolicyBody)).policy)); return true }
    if (b === 'forget') { sendJson(res, 200, await consent.forget((await body(req, ForgetBody)).tool)); return true }
    return false
  }

  const open = (start: () => Session): Session => {
    const missing = ptyMissing()
    if (missing) throw new Refusal(503, 'no-pty', missing)
    try {
      return start()
    } catch (error) {
      if (error instanceof NoPty) throw new Refusal(503, 'no-pty', error.message)
      if (error instanceof TooMany) throw new Refusal(429, 'too-many', error.message)
      throw new Refusal(500, 'not-started', `The program could not start: ${(error as Error).message}`)
    }
  }

  const withToken = (start: (token: string) => Session, undo: (token: string) => void = () => undefined): Session => {
    const token = tabToken()
    tokens.add(token)
    try {
      const session = start(token)
      session.onClose.push(() => { tokens.delete(token); undo(token) })
      return session
    } catch (error) {
      tokens.delete(token)
      undo(token)
      throw error
    }
  }

  const openShell = (cols?: number, rows?: number, title?: string): Session =>
    open(() => terminals.open('shell', title || `Terminal ${terminals.shells() + 1}`, home(), shellLaunch(), childEnv(), cols ?? 100, rows ?? 30))

  const openClaude = async (b: z.infer<typeof ClaudeBody>): Promise<Session> => {
    const file = await locate('claude')
    if (!file) throw new Refusal(409, 'not-installed', `Claude Code is not installed. Install it with ${installLine('claude')}, then sign in once by running claude in a terminal.`)
    const env = await agentEnv(file, { FORMREC_MCP_URL: mcpUrl() })
    let config = ''
    return withToken((token) => open(() => {
      config = claudeConfig(path.join(tabsDir(), 'claude'), tabToken().slice(0, 12), mcpUrl(), token)
      const args = ['--mcp-config', config, ...(b.resume ? ['--resume', b.resume] : [])]
      let launch: Launch
      let typed: string | undefined
      try {
        launch = programLaunch(file, b.prompt ? [...args, b.prompt] : args, env)
      } catch (error) {
        if (!(error instanceof LaunchRefused) || !b.prompt) throw error
        launch = programLaunch(file, args, env)
        typed = b.prompt
      }
      const session = terminals.open('claude', 'Claude Code', home(), launch, env, b.cols ?? 100, b.rows ?? 30)
      if (typed) typeWhenReady(session, typed)
      return session
    }), () => { if (config) removeFile(config) })
  }

  const openAgent = async (kind: AgentTab, cols?: number, rows?: number): Promise<Session> => {
    const file = await locate(kind)
    const ollama = kind === 'ollama' ? ollamaSetting(o.dataDir) : undefined
    if (!file && ollama && (await ollamaAnswers(ollama.base))) throw new Refusal(409, 'not-installed', `Ollama answers at ${ollama.base}, but its program is not on this computer, so it cannot open in a tab. Use it as the Ollama provider in Settings, AI.`)
    if (!file) throw new Refusal(409, 'not-installed', `${PROGRAMS[kind].title} is not installed.${installLine(kind) ? ` Install it with ${installLine(kind)}.` : ''}`)
    if (ollama && !ollama.model) throw new Refusal(409, 'no-model', 'Choose the Ollama model in Settings, AI (Language model: Ollama, then Model), then open Ollama again.')
    const args = ollama ? ['run', ollama.model] : []
    const entry = hasEntryFile(kind) ? kind : undefined
    const own = entry ? path.join(tabsDir(), kind) : undefined
    const base = await agentEnv(file, { FORMREC_MCP_URL: mcpUrl() })
    return withToken((token) => open(() => {
      if (own && entry === 'grok') writeProjectEntry(own, mcpUrl(), token)
      else if (own) writeTabEntry(own, mcpUrl(), token)
      const env = { ...base, FORMREC_INAPP_TOKEN: token }
      return terminals.open(kind, PROGRAMS[kind].title, own ?? home(), programLaunch(file, args, env), env, cols ?? 100, rows ?? 30)
    }), (token) => { if (own && entry) removeTabEntry(own, token, entry) })
  }

  const openInstall = (b: z.infer<typeof InstallBody>): Record<string, unknown> => {
    const title = `Install ${PROGRAMS[b.kind].title}`
    const running = terminals.list().find((t) => t.kind === 'shell' && t.alive && t.title === title)
    if (running) return { ...running, install: installLine(b.kind) }
    const argv = installArgv(b.kind)
    if (!argv.length) throw new Refusal(404, 'no-install', `${PROGRAMS[b.kind].title} has no install line for this system.`)
    const session = open(() => terminals.open('shell', title, os.homedir(), { command: argv[0]!, args: argv.slice(1) }, childEnv(), b.cols ?? 100, b.rows ?? 30))
    session.show(`${installLine(b.kind)}\r\n`)
    return { ...session.describe(), install: installLine(b.kind) }
  }

  const status = async (): Promise<Record<string, unknown>> => {
    const [claude, codex, cursor, antigravity, grok, opencode, found] = await Promise.all((['claude', 'codex', 'cursor', 'antigravity', 'grok', 'opencode', 'ollama'] as const).map(programStatus))
    const { base } = ollamaSetting(o.dataDir)
    const ollama = !found!.installed && (await ollamaAnswers(base)) ? { ...found!, said: `Ollama answers at ${base}; it is the Ollama provider in Settings, AI. Its program is not on this computer, so it has no tab here.` } : found
    return { ...claude!, running: false, state: 'idle', session: null, contract: DOCK_CONTRACT, terminals: ptyMissing() === undefined, agents: { codex, cursor, antigravity, grok, opencode, ollama } }
  }

  async function handle(req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<boolean> {
    const [, area, a, b] = parts
    const method = req.method ?? 'GET'
    if (area === 'claude-code' && a === 'status' && parts.length === 3 && method === 'GET') {
      sendJson(res, 200, await status())
      return true
    }
    if (area === 'mcp' && a === 'consent' && parts.length <= 4) return consentRoutes(req, res, b, method)
    if (area === 'mcp' && a === 'bridge' && parts.length === 4) {
      if (b === 'questions' && method === 'GET') { sendJson(res, 200, { questions: [] }); return true }
      if (b === 'result' && method === 'POST') { await body(req, ResultBody); sendJson(res, 200, { ok: true }); return true }
      return false
    }
    if (area !== 'terminal') return false
    if (parts.length === 2 && method === 'GET') { sendJson(res, 200, { terminals: terminals.list() }); return true }
    if (parts.length === 2 && method === 'POST') {
      const o2 = await body(req, OpenBody)
      sendJson(res, 200, openShell(o2.cols, o2.rows, o2.title).describe())
      return true
    }
    if (parts.length === 3 && a === 'ticket' && method === 'POST') { sendJson(res, 200, { ticket: tickets.issue() }); return true }
    if (parts.length === 3 && a === 'claude' && method === 'POST') { sendJson(res, 200, (await openClaude(await body(req, ClaudeBody))).describe()); return true }
    if (parts.length === 3 && a === 'install' && method === 'POST') { sendJson(res, 200, openInstall(await body(req, InstallBody))); return true }
    if (parts.length === 3 && a === 'agent' && method === 'POST') {
      const o2 = await body(req, AgentBody)
      sendJson(res, 200, (await openAgent(o2.kind, o2.cols, o2.rows)).describe())
      return true
    }
    if (!a) return false
    const session = terminals.get(a)
    if (parts.length === 3 && method === 'DELETE') { terminals.close(a); sendJson(res, 200, { ok: true }); return true }
    if (parts.length !== 4 || method !== 'POST') return false
    if (!session) throw new Refusal(404, 'no-terminal', 'There is no such terminal.')
    if (b === 'resize') {
      const s = await body(req, SizeBody)
      session.resize(s.cols, s.rows)
      sendJson(res, 200, { ok: true })
      return true
    }
    if (b === 'restart') {
      try {
        session.restart()
      } catch (error) {
        throw new Refusal(error instanceof NoPty ? 503 : 500, error instanceof NoPty ? 'no-pty' : 'not-started', (error as Error).message)
      }
      sendJson(res, 200, session.describe())
      return true
    }
    return false
  }

  return {
    async routes(req, res, parts) {
      const area = parts[1]
      if (area !== 'terminal' && area !== 'claude-code' && !(area === 'mcp' && (parts[2] === 'bridge' || parts[2] === 'consent'))) return false
      if (!originAllowed(req.headers.origin)) {
        refuse(res, 403, 'refused', 'Only the FormREC window may use the terminals.')
        return true
      }
      // Asking is open to every holder of the run's token or the MCP token; everything else here is the window's.
      const asking = area === 'mcp' && parts[2] === 'consent' && parts[3] === 'ask' && parts.length === 4
      if (!asking && !o.window.held(req)) {
        refuse(res, 403, 'window-only', WINDOW_ONLY)
        return true
      }
      try {
        return await handle(req, res, parts)
      } catch (error) {
        if (error instanceof Refusal) refuse(res, error.status, error.code, error.message)
        else refuse(res, 500, 'failed', (error as Error).message)
        return true
      }
    },
    owns: (req) => sockets.owns(req),
    upgrade: (req, socket, head) => sockets.upgrade(req, socket, head),
    tabTokens: () => [...tokens],
    consent,
    close() {
      for (const res of streams) res.end()
      streams.clear()
      terminals.closeAll()
      sockets.close()
    },
  }
}
