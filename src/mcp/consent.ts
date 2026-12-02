import { randomUUID } from 'node:crypto'
import http from 'node:http'
import { access, chmod, mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { atomicWrite } from '../store/library.js'
import { liveServers, serversDir } from '../store/server-file.js'
import { loadToken } from '../server/token.js'

export const OUTSIDE_POLICIES = ['ask', 'allowed', 'blocked'] as const
export type OutsidePolicy = (typeof OUTSIDE_POLICIES)[number]
export const CONSENT_CHOICES = ['deny', 'once', 'always'] as const
export type ConsentChoice = (typeof CONSENT_CHOICES)[number]
export type ConsentVerdict = 'allow' | 'deny' | 'timeout' | 'no-window'
export const CONSENT_SECONDS = 120
const MAX_AGENTS = 64
const MAX_PENDING = 32

export interface ConsentState {
  policy: OutsidePolicy
  agents: string[]
}

export interface ConsentCall {
  agent: string
  tool: string
  title?: string
  args?: unknown
  token?: string
}

export type ConsentGate = (call: ConsentCall) => Promise<string | undefined>

export interface ConsentQuestion {
  id: string
  agent: string
  tool: string
  what: string
  notes: string[]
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

export async function readConsent(dataDir: string): Promise<ConsentState> {
  try {
    const raw = JSON.parse(await readFile(consentFile(dataDir), 'utf8')) as { policy?: unknown; agents?: unknown }
    const policy = OUTSIDE_POLICIES.find((p) => p === raw.policy) ?? 'ask'
    const agents = Array.isArray(raw.agents) ? [...new Set(raw.agents.map(cleanAgent).filter(Boolean))].slice(0, MAX_AGENTS) : []
    return { policy, agents }
  } catch {
    return { policy: 'ask', agents: [] }
  }
}

export async function writeConsent(dataDir: string, state: ConsentState): Promise<ConsentState> {
  const dir = path.dirname(consentFile(dataDir))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)
  const kept: ConsentState = { policy: state.policy, agents: [...new Set(state.agents.map(cleanAgent).filter(Boolean))].slice(0, MAX_AGENTS) }
  await atomicWrite(consentFile(dataDir), `${JSON.stringify(kept, null, 2)}\n`)
  await chmod(consentFile(dataDir), 0o600)
  return kept
}

export function summarise(args: unknown): string {
  if (typeof args === 'string') return args.length <= 140 ? args : `${args.slice(0, 137)}...`
  if (!args || typeof args !== 'object') return ''
  const short: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (v === undefined) continue
    short[k] = typeof v === 'string' && v.length > 60 ? `${v.slice(0, 57)}...` : v
  }
  let text = ''
  try { text = JSON.stringify(short) } catch { return '' }
  if (!text || text === '{}') return ''
  return text.length <= 140 ? text : `${text.slice(0, 137)}...`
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
      return `The person did not answer in FormREC within ${CONSENT_SECONDS} seconds, so ${tool} did not run. Tell them the question waits in the FormREC window, and retry when they are there.`
    default:
      return `FormREC asks the person before an outside agent changes anything, and no FormREC window is open to ask, so ${tool} did not run. Ask the person to open FormREC and retry, or to set Preferences, Agents, Outside agents to Allowed.`
  }
}

function standing(state: ConsentState, agent: string): 'run' | 'ask' | 'blocked' {
  if (state.policy === 'blocked') return 'blocked'
  if (state.policy === 'allowed' || (agent !== '' && state.agents.includes(agent))) return 'run'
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
    const args = summarise(call.args)
    const question: ConsentQuestion = {
      id: randomUUID(),
      agent: cleanAgent(call.agent),
      tool: call.tool,
      what: what(call),
      notes: args ? [args] : [],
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
    if (choice === 'once') return this.settle(id, 'allow')
    const now = await this.state()
    const agent = p.question.agent
    const next = agent ? { ...now, agents: [...now.agents.filter((a) => a !== agent), agent] } : { ...now, policy: 'allowed' as const }
    await this.publish(next)
    return true
  }

  async setPolicy(policy: OutsidePolicy): Promise<ConsentState> {
    return this.publish({ ...(await this.state()), policy })
  }

  async forget(agent?: string): Promise<ConsentState> {
    const now = await this.state()
    return this.publish({ ...now, agents: agent ? now.agents.filter((a) => a !== agent) : [] })
  }

  private async publish(state: ConsentState): Promise<ConsentState> {
    const kept = await writeConsent(this.dataDir, state)
    for (const p of [...this.pending.values()]) {
      const s = standing(kept, p.question.agent)
      if (s === 'blocked') this.settle(p.question.id, 'deny')
      else if (s === 'run') this.settle(p.question.id, 'allow')
    }
    this.emit({ type: 'state', state: kept })
    return kept
  }

  gate(outside: (token: string | undefined) => Promise<boolean>): ConsentGate {
    return async (call) => {
      if (!(await outside(call.token))) return undefined
      const s = standing(await this.state(), cleanAgent(call.agent))
      if (s === 'run') return undefined
      if (s === 'blocked') return refusal('blocked', call.tool)
      const verdict = await this.ask(call)
      return verdict === 'allow' ? undefined : refusal(verdict, call.tool)
    }
  }
}

function askServer(port: number, token: string, call: ConsentCall): Promise<ConsentVerdict> {
  const body = JSON.stringify({ agent: call.agent, tool: call.tool, title: call.title ?? '', args: summarise(call.args) })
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

export function remoteGate(dataDir: string): ConsentGate {
  return async (call) => {
    const s = standing(await readConsent(dataDir), cleanAgent(call.agent))
    if (s === 'run') return undefined
    if (s === 'blocked') return refusal('blocked', call.tool)
    const published = await access(serversDir(dataDir)).then(() => true, () => false)
    const token = published ? await loadToken(dataDir).catch(() => '') : ''
    const servers = token ? await liveServers(dataDir, token).catch(() => []) : []
    for (const server of servers) {
      const verdict = await askServer(server.port, token, call)
      if (verdict === 'no-window') continue
      return verdict === 'allow' ? undefined : refusal(verdict, call.tool)
    }
    return refusal('no-window', call.tool)
  }
}
