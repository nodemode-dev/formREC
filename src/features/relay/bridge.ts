/**
 * The owner's bridge, this computer's half (R2-40, R4-84): while FormRec is running, the bridge switch is on and this
 * install holds the relay's owner key, it keeps one outbound long poll open to the relay (POST /relay-api/bridge/poll,
 * signed with the install's Ed25519 key like every relay call) and runs the JSON-RPC messages the relay forwards from the
 * owner's signed-in agent through the same buildServer the stdio and loopback HTTP servers use, so the agent gets the local tool set the owner
 * chose: everything (the default), no destructive tools, or read only tools, less a deny list (RemoteSettings scope and
 * deny, read on every call so a change reaches a live session at once; a call to a tool not offered answers with a tool
 * error that says why). Inside that choice every call that changes something is asked about in the FormREC window, as
 * for any outside agent (mcp/consent.ts), and refused when no window is open to ask. Nothing listens for an inbound connection: the computer only ever calls out. The answer goes back with
 * POST /relay-api/bridge/reply. One MCP server per remote session (the relay mints the session id); sessions idle for 30
 * minutes are closed. Settings, Agents holds the switch and the owner's address (<data>/relay/remote.json); the relay keeps
 * its own copy of both (bridge.json there) so it can refuse anyone else.
 */
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { buildServer, toolReport } from '../../mcp/server.js'
import { TOOL_SCOPES } from '../../mcp/scope.js'
import { refusal, type ConsentGate } from '../../mcp/consent.js'
import type { ToolDeps } from '../../mcp/tools.js'
import { version } from '../../version.js'
import type { BridgeCall } from '../../relay/bridge.js'
import { readFeatureJson, writeFeatureJson } from '../store.js'
import type { FeatureContext } from '../types.js'
import { RelayHttpError, type RelayClient } from './client.js'
import { clientFor } from './publish.js'
import { readConnection } from './state.js'

/** Tool names as typed, each once. */
export const DenyListSchema = z.array(z.string().trim().regex(/^[a-z][a-z0-9_]{0,79}$/, 'not a tool name')).max(100).transform((names) => [...new Set(names)])

export const RemoteSettingsSchema = z.object({
  /** The bridge switch: while on (and connected as the owner), the owner's agent may use this computer through the relay. */
  bridge: z.boolean().default(false),
  /** The address the owner signs in with on the relay. */
  ownerEmail: z.string().trim().toLowerCase().max(254).default(''),
  /** What the bridge offers a remote agent: everything (the default), no destructive tools, or read only tools. */
  scope: z.enum(TOOL_SCOPES).default('all'),
  /** Tool names never offered, whatever the scope. */
  deny: DenyListSchema.default([]),
})
export type RemoteSettings = z.infer<typeof RemoteSettingsSchema>

export const readRemote = async (dataDir: string): Promise<RemoteSettings> => (await readFeatureJson(dataDir, 'relay', 'remote', RemoteSettingsSchema).catch(() => undefined)) ?? RemoteSettingsSchema.parse({})
export const writeRemote = (dataDir: string, value: RemoteSettings): Promise<RemoteSettings> => writeFeatureJson(dataDir, 'relay', 'remote', RemoteSettingsSchema, RemoteSettingsSchema.parse(value))

const MAX_SESSIONS = 16
const IDLE_MS = 30 * 60_000

/** A transport for one remote session: messages come from the relay, answers go back to it (no socket, no stream). */
export class RpcTransport implements Transport {
  onmessage?: (message: JSONRPCMessage) => void
  onclose?: () => void
  onerror?: (error: Error) => void
  private waiting = new Map<string | number, (message: JSONRPCMessage) => void>()

  async start(): Promise<void> {}

  async send(message: JSONRPCMessage): Promise<void> {
    // Only answers travel back; a request the server would send to the agent (sampling, roots) has no channel here.
    if ('id' in message && message.id !== undefined && ('result' in message || 'error' in message)) {
      const done = this.waiting.get(message.id)
      this.waiting.delete(message.id)
      done?.(message)
    }
  }

  async close(): Promise<void> {
    this.onclose?.()
  }

  /** Hand the server one message; resolves with its answer, or nothing for a notification. */
  deliver(message: JSONRPCMessage): Promise<JSONRPCMessage | undefined> {
    if (!('method' in message) || !('id' in message) || message.id === undefined) {
      this.onmessage?.(message)
      return Promise.resolve(undefined)
    }
    const id = message.id
    return new Promise((resolve) => {
      this.waiting.set(id, resolve)
      this.onmessage?.(message)
    })
  }
}

interface Session { server: McpServer; transport: RpcTransport; seen: number; policy: string }

/** What the owner offers, as one comparable string: a session built under another one is rebuilt before it answers. */
const policyKey = (s: Pick<RemoteSettings, 'scope' | 'deny'>): string => JSON.stringify([s.scope, [...s.deny].sort()])

/** The JSON-RPC answer for a call to a tool the owner does not offer: a tool error the agent can read, not a protocol failure. */
function refusedAnswer(message: JSONRPCMessage, why: string): JSONRPCMessage {
  return { jsonrpc: '2.0', id: (message as { id: string | number }).id, result: { content: [{ type: 'text', text: why }], isError: true } }
}

export interface BridgeStatus {
  /** The loop is running (the switch is on and this install is the owner key). */
  running: boolean
  lastCallAt?: string
  lastError?: { at: string; message: string }
}

export class BridgeRuntime {
  private sessions = new Map<string, Session>()
  private abort = new AbortController()
  private loop: Promise<void> | undefined
  private stopped = true
  private wake: (() => void) | undefined
  private failures = 0
  private state: BridgeStatus = { running: false }

  constructor(private readonly ctx: FeatureContext, private readonly deps: () => ToolDeps, private readonly fetchFn?: typeof fetch) {}

  status(): BridgeStatus {
    return this.state
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.abort = new AbortController()
    this.loop = this.run()
  }

  /** The settings changed: look again now instead of at the next tick. */
  poke(): void {
    this.wake?.()
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.abort.abort()
    this.wake?.()
    await this.loop?.catch(() => undefined)
    this.loop = undefined
    for (const id of [...this.sessions.keys()]) await this.close(id)
    this.state = { ...this.state, running: false }
  }

  private pause(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms)
      timer.unref()
      this.wake = () => {
        clearTimeout(timer)
        resolve()
      }
    }).then(() => {
      this.wake = undefined
    })
  }

  private async run(): Promise<void> {
    while (!this.stopped) {
      try {
        const [settings, conn] = await Promise.all([readRemote(this.ctx.dataDir), readConnection(this.ctx.dataDir)])
        if (!settings.bridge || !conn?.owner) {
          this.state = { ...this.state, running: false }
          await this.pause(5_000)
          continue
        }
        const { client } = await clientFor({ dataDir: this.ctx.dataDir, now: this.ctx.now, fetch: this.fetchFn })
        this.state = { ...this.state, running: true }
        const out = await client.json<{ calls: BridgeCall[] }>('POST', '/relay-api/bridge/poll', {}, this.abort.signal)
        this.failures = 0
        for (const call of out.calls) void this.answer(client, call)
        await this.sweep()
      } catch (error) {
        if (this.stopped) break
        this.failures += 1
        this.state = { ...this.state, lastError: { at: this.ctx.now().toISOString(), message: (error instanceof RelayHttpError ? error.message : (error as Error).message).slice(0, 300) } }
        await this.pause(Math.min(30_000, 1_000 * 2 ** Math.min(this.failures, 5)))
      }
    }
    this.state = { ...this.state, running: false }
  }

  private async sweep(): Promise<void> {
    const cutoff = Date.now() - IDLE_MS
    for (const [id, s] of this.sessions) if (s.seen < cutoff) await this.close(id)
  }

  private async close(id: string): Promise<void> {
    const s = this.sessions.get(id)
    this.sessions.delete(id)
    await s?.server.close().catch(() => undefined)
  }

  private async make(settings: RemoteSettings): Promise<Session> {
    // A remote agent is an outside agent: every call that can change something asks the person in the window first,
    // and with no window open it is refused (mcp/consent.ts). With no gate at all (a context built without one), refuse.
    const gate: ConsentGate = this.ctx.consent ?? (async (call) => refusal('no-window', call.tool))
    const server = buildServer(this.deps(), version(), { scope: settings.scope, deny: settings.deny }, gate)
    const transport = new RpcTransport()
    await server.connect(transport)
    return { server, transport, seen: Date.now(), policy: policyKey(settings) }
  }

  /** The session for a call, built under what the owner offers now: a changed choice reaches a live session on its next call. */
  private async session(id: string, first: boolean, settings: RemoteSettings): Promise<Session | undefined> {
    const have = this.sessions.get(id)
    if (have && have.policy === policyKey(settings)) return have
    if (!have && (!first || this.sessions.size >= MAX_SESSIONS)) return undefined
    const made = await this.make(settings)
    this.sessions.set(id, made)
    if (have) await have.server.close().catch(() => undefined)
    return made
  }

  /** Names in the deny list that no tool has (a typo would otherwise offer the tool it meant to hide). */
  async unknownDeny(deny: readonly string[]): Promise<string[]> {
    if (deny.length === 0) return []
    const probe = buildServer(this.deps(), version())
    const names = new Set(toolReport(probe).names)
    await probe.close().catch(() => undefined)
    return deny.filter((n) => !names.has(n))
  }

  /** Run one forwarded call and send the relay its answer. */
  private async answer(client: RelayClient, call: BridgeCall): Promise<void> {
    let reply: { response?: unknown; status?: number; error?: string }
    try {
      reply = await this.execute(call)
    } catch (error) {
      reply = { status: 500, error: (error as Error).message.slice(0, 300) }
    }
    this.state = { ...this.state, lastCallAt: this.ctx.now().toISOString() }
    await client.json('POST', '/relay-api/bridge/reply', { id: call.id, ...reply }).catch((error: unknown) => {
      this.state = { ...this.state, lastError: { at: this.ctx.now().toISOString(), message: `could not answer the relay: ${(error as Error).message}`.slice(0, 300) } }
    })
  }

  private async execute(call: BridgeCall): Promise<{ response?: unknown; status?: number; error?: string }> {
    if (call.kind === 'close') {
      await this.close(call.session)
      return {}
    }
    const message = call.message as JSONRPCMessage
    const first = 'method' in message && message.method === 'initialize'
    const session = await this.session(call.session, first, await readRemote(this.ctx.dataDir))
    if (!session) return { status: first ? 503 : 404, error: first ? 'too many remote sessions are open on this computer' : 'unknown or expired session' }
    session.seen = Date.now()
    const why = this.refusal(session, message)
    if (why) return { response: refusedAnswer(message, why) }
    return { response: await session.transport.deliver(message) }
  }

  /** A tools/call for a tool this session does not offer: the owner's reason, said plainly. */
  private refusal(session: Session, message: JSONRPCMessage): string | undefined {
    if (!('method' in message) || message.method !== 'tools/call' || !('id' in message) || message.id === undefined) return undefined
    const name = (message.params as { name?: unknown } | undefined)?.name
    return typeof name === 'string' ? toolReport(session.server).refused.get(name) : undefined
  }
}
