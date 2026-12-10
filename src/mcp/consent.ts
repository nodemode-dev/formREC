/**
 * Consent for outside agents: before an outside agent's call that can change anything runs, the person is asked in the
 * FormREC window, per call and per tool, with the call's arguments shown: deny, allow once, or always allow this tool.
 * "Always" is kept per tool name (never per agent name, which the agent reports itself and any agent can copy). With no
 * window open the call is refused; nobody answers within CONSENT_SECONDS and it is refused. Only the window answers
 * (src/dock/index.ts checks the window key).
 */
import { randomUUID } from 'node:crypto'
import http from 'node:http'
import { access, chmod, mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { atomicWrite } from '../store/library.js'
import { liveServers, serversDir } from '../store/server-file.js'
import { mcpToken } from './token.js'

export const OUTSIDE_POLICIES = ['ask', 'allowed', 'blocked'] as const
export type OutsidePolicy = (typeof OUTSIDE_POLICIES)[number]
export const CONSENT_CHOICES = ['deny', 'once', 'always'] as const
export type ConsentChoice = (typeof CONSENT_CHOICES)[number]
export type ConsentVerdict = 'allow' | 'deny' | 'timeout' | 'no-window'
export const CONSENT_SECONDS = 90
const MAX_TOOLS = 256
const MAX_PENDING = 32
const MAX_ARG_LINES = 12
const PATHLIKE = /(^|_|[a-z])(path|file|folder|dir|dest|out|target)s?($|_|[A-Z])/i
const TOOL_NAME = /^[a-z][a-z0-9_]{0,119}$/

export interface ConsentState {
  policy: OutsidePolicy
  /** Tools the person chose "Always allow" for. */
  tools: string[]
}

export interface ConsentCall {
  /** The name the agent gave itself: shown, labelled as self-reported, never trusted. */
  agent: string
  tool: string
  title?: string
  args?: unknown
  token?: string
  /** false: the question offers deny and once only (a window command that asks every time); no standing choice, not
   * even the Allowed policy, answers it. */
  always?: boolean
  /** The tool may destroy or reach outside this computer (its hints): an agent tab the person started is asked too. */
  risky?: boolean
  /** The argument lines already written by describeArgs (a question relayed from another process). */
  notes?: string[]
}

export type ConsentGate = (call: ConsentCall) => Promise<string | undefined>

export interface ConsentQuestion {
  id: string
  agent: string
  tool: string
  what: string
  notes: string[]
  offers: ConsentChoice[]
  expires: number
}

export type ConsentEvent =
  | { type: 'add'; question: ConsentQuestion }
  | { type: 'withdraw'; id: string }
  | { type: 'state'; state: ConsentState }

export function consentFile(dataDir: string): string {
  return path.join(dataDir, 'mcp', 'consent.json')
}

const cleanAgent = (name: unknown): string => (typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80) : '')
const cleanTools = (list: unknown): string[] =>
  Array.isArray(list) ? [...new Set(list.filter((t): t is string => typeof t === 'string' && TOOL_NAME.test(t)))].slice(0, MAX_TOOLS) : []

/** The stored choice. A file from before per-tool consent (an `agents` list of names) keeps its policy and drops the names. */
export async function readConsent(dataDir: string): Promise<ConsentState> {
  try {
    const raw = JSON.parse(await readFile(consentFile(dataDir), 'utf8')) as { policy?: unknown; tools?: unknown }
    const policy = OUTSIDE_POLICIES.find((p) => p === raw.policy) ?? 'ask'
    return { policy, tools: cleanTools(raw.tools) }
  } catch {
    return { policy: 'ask', tools: [] }
  }
}

export async function writeConsent(dataDir: string, state: ConsentState): Promise<ConsentState> {
  const dir = path.dirname(consentFile(dataDir))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)
  const kept: ConsentState = { policy: state.policy, tools: cleanTools(state.tools) }
  await atomicWrite(consentFile(dataDir), `${JSON.stringify(kept, null, 2)}\n`)
  await chmod(consentFile(dataDir), 0o600)
  return kept
}

const raw = (value: unknown): string => {
  try { return typeof value === 'string' ? value : JSON.stringify(value) ?? String(value) } catch { return String(value) }
}
/** Printable text only, cut at max characters (the cut is made before the scan, so a huge argument costs nothing). */
const plain = (value: unknown, max = 2000): string => raw(value).slice(0, max).replace(/[\u0000-\u001f\u007f]/g, ' ')

/**
 * The call's arguments as the person reads them: one line per argument, a path-like one in full (up to 1000
 * characters) so the person sees exactly which file or folder, the rest cut at 240. At most MAX_ARG_LINES lines.
 */
export function describeArgs(args: unknown): string[] {
  if (typeof args === 'string') return args.trim() ? [`Arguments the agent sent: ${plain(args)}`] : []
  if (!args || typeof args !== 'object' || Array.isArray(args)) return []
  const given = Object.entries(args as Record<string, unknown>).filter(([, v]) => v !== undefined)
  if (given.length === 0) return []
  const lines = given.slice(0, MAX_ARG_LINES).map(([k, v]) => {
    const whole = raw(v).length
    const limit = PATHLIKE.test(k) ? 1000 : 240
    return `${plain(k, 60)}: ${whole <= limit ? plain(v, limit) : `${plain(v, limit)}... (${whole - limit} more characters not shown)`}`
  })
  if (given.length > MAX_ARG_LINES) lines.push(`and ${given.length - MAX_ARG_LINES} more arguments not shown`)
  return ['Arguments the agent sent:', ...lines]
}

function what(call: ConsentCall): string {
  const title = call.title?.trim()
  if (title) return `${title.charAt(0).toLowerCase()}${title.slice(1)} (${call.tool})`
  return `use ${call.tool}`
}

export function refusal(verdict: Exclude<ConsentVerdict, 'allow'> | 'blocked', tool: string): string {
  switch (verdict) {
    case 'blocked':
      return `Outside agents are blocked in FormREC (Preferences, Agents, Outside agents is Blocked), so ${tool} did not run. Do not retry; ask the person to change that setting if you should continue.`
    case 'deny':
      return `The person declined ${tool} in FormREC, so it did not run. Do not retry it; ask them what they want instead.`
    case 'timeout':
      return `The person did not answer in FormREC within ${CONSENT_SECONDS} seconds, so ${tool} did not run. Ask them to be at the FormREC window, then retry.`
    default:
      return `FormREC asks the person before an outside agent changes anything, and no FormREC window is open to ask, so ${tool} did not run. Ask the person to open FormREC and retry, or to set Preferences, Agents, Outside agents to Allowed.`
  }
}

function standing(state: ConsentState, tool: string, always = true): 'run' | 'ask' | 'blocked' {
  if (state.policy === 'blocked') return 'blocked'
  if (!always) return 'ask'
  if (state.policy === 'allowed' || state.tools.includes(tool)) return 'run'
  return 'ask'
}

interface Pending {
  question: ConsentQuestion
  done(verdict: ConsentVerdict): void
  timer: NodeJS.Timeout
}

export class ConsentBroker {
  private readonly pending = new Map<string, Pending>()
  private readonly watchers = new Set<(event: ConsentEvent) => void>()

  constructor(private readonly dataDir: string) {}

  watching(): boolean {
    return this.watchers.size > 0
  }

  watch(fn: (event: ConsentEvent) => void): () => void {
    this.watchers.add(fn)
    return () => { this.watchers.delete(fn) }
  }

  questions(): ConsentQuestion[] {
    return [...this.pending.values()].map((p) => p.question)
  }

  state(): Promise<ConsentState> {
    return readConsent(this.dataDir)
  }

  private emit(event: ConsentEvent): void {
    for (const fn of [...this.watchers]) {
      try { fn(event) } catch { this.watchers.delete(fn) }
    }
  }

  ask(call: ConsentCall): Promise<ConsentVerdict> {
    if (!this.watching()) return Promise.resolve('no-window')
    if (this.pending.size >= MAX_PENDING) return Promise.resolve('timeout')
    const question: ConsentQuestion = {
      id: randomUUID(),
      agent: cleanAgent(call.agent),
      tool: call.tool,
      what: what(call),
      notes: (call.notes ?? describeArgs(call.args)).slice(0, MAX_ARG_LINES + 2).map((n) => plain(n).slice(0, 1100)),
      offers: call.always === false || !TOOL_NAME.test(call.tool) ? ['deny', 'once'] : ['deny', 'once', 'always'],
      expires: Date.now() + CONSENT_SECONDS * 1000,
    }
    return new Promise<ConsentVerdict>((resolve) => {
      const timer = setTimeout(() => this.settle(question.id, 'timeout'), CONSENT_SECONDS * 1000)
      timer.unref()
      this.pending.set(question.id, { question, done: resolve, timer })
      this.emit({ type: 'add', question })
    })
  }

  private settle(id: string, verdict: ConsentVerdict): boolean {
    const p = this.pending.get(id)
    if (!p) return false
    this.pending.delete(id)
    clearTimeout(p.timer)
    p.done(verdict)
    this.emit({ type: 'withdraw', id })
    return true
  }

  async answer(id: string, choice: ConsentChoice): Promise<boolean> {
    const p = this.pending.get(id)
    if (!p) return false
    if (choice === 'deny') return this.settle(id, 'deny')
    if (choice === 'once' || !p.question.offers.includes('always')) return this.settle(id, 'allow')
    const now = await this.state()
    const tool = p.question.tool
    this.settle(id, 'allow')
    await this.publish({ ...now, tools: [...now.tools.filter((t) => t !== tool), tool] })
    return true
  }

  async setPolicy(policy: OutsidePolicy): Promise<ConsentState> {
    return this.publish({ ...(await this.state()), policy })
  }

  /** Forget "Always allow" for one tool, or for every tool. */
  async forget(tool?: string): Promise<ConsentState> {
    const now = await this.state()
    return this.publish({ ...now, tools: tool ? now.tools.filter((t) => t !== tool) : [] })
  }

  private async publish(state: ConsentState): Promise<ConsentState> {
    const kept = await writeConsent(this.dataDir, state)
    for (const p of [...this.pending.values()]) {
      const s = standing(kept, p.question.tool, p.question.offers.includes('always'))
      if (s === 'blocked') this.settle(p.question.id, 'deny')
      else if (s === 'run') this.settle(p.question.id, 'allow')
    }
    this.emit({ type: 'state', state: kept })
    return kept
  }

  /** `outside`: whether this call is asked about at all (app.ts: every caller but an agent tab, and tabs for risky tools). */
  gate(outside: (call: ConsentCall) => Promise<boolean>): ConsentGate {
    return async (call) => {
      if (!(await outside(call))) return undefined
      const s = standing(await this.state(), call.tool, call.always !== false)
      if (s === 'run') return undefined
      if (s === 'blocked') return refusal('blocked', call.tool)
      const verdict = await this.ask(call)
      return verdict === 'allow' ? undefined : refusal(verdict, call.tool)
    }
  }
}

function askServer(port: number, token: string, call: ConsentCall): Promise<ConsentVerdict> {
  const body = JSON.stringify({ agent: cleanAgent(call.agent), tool: call.tool, title: call.title ?? '', notes: describeArgs(call.args) })
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/api/mcp/consent/ask', method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          try {
            const v = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { verdict?: unknown }).verdict
            resolve(v === 'allow' || v === 'deny' || v === 'timeout' ? v : 'no-window')
          } catch {
            resolve('no-window')
          }
        })
        res.on('error', () => resolve('no-window'))
      },
    )
    req.setTimeout((CONSENT_SECONDS + 15) * 1000, () => req.destroy())
    req.on('error', () => resolve('no-window'))
    req.end(body)
  })
}

/**
 * The gate of `formrec mcp` (stdio, or --http on its own port), which runs in the agent's own process: it asks the
 * running app over loopback with the MCP token (never the run's token), and the app asks its window.
 */
export function remoteGate(dataDir: string): ConsentGate {
  return async (call) => {
    const s = standing(await readConsent(dataDir), call.tool, call.always !== false)
    if (s === 'run') return undefined
    if (s === 'blocked') return refusal('blocked', call.tool)
    const published = await access(serversDir(dataDir)).then(() => true, () => false)
    const token = published ? await mcpToken(dataDir).catch(() => '') : ''
    const servers = token ? await liveServers(dataDir, token).catch(() => []) : []
    for (const server of servers) {
      const verdict = await askServer(server.port, token, call)
      if (verdict === 'no-window') continue
      return verdict === 'allow' ? undefined : refusal(verdict, call.tool)
    }
    return refusal('no-window', call.tool)
  }
}
