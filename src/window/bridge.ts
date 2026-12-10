/**
 * The agent bridge to the open window: the app's whole command registry (web/src/features/registry.ts `commands`,
 * every menu item, sidebar page, recording action, player control and client preference) offered to agents, as
 * FormDeck's list_commands and run_command and FormCite's window_commands do.
 *
 * The window keeps one event stream open (server-sent events read with fetch, since an EventSource cannot send the
 * token): the app's window reads these events on the consent stream, `GET /api/mcp/consent/stream?window=1`, and
 * `GET /api/window/stream` carries them alone for any other client. The engine sends it calls ({ type: 'call', callId, op, ... }) and the window
 * answers each with `POST /api/window/result`. The window that last took focus answers; the others are spares. The
 * same stream carries `changed` notices, sent after an agent's tool changed something, so the window shows the change
 * at once (web/src/agent-bridge.ts).
 *
 * Routes (behind the run's token, like every /api route; stream, result and focus also need the window key, and an
 * outside agent's own process reaches commands, run and changed with the MCP token, src/server/http.ts AGENT_ROUTES):
 *   GET  /api/window/stream                 the window's end: events hello, call (list, describe, run) and changed
 *                                           (the app's window takes them on /api/mcp/consent/stream?window=1)
 *   POST /api/window/result                 { callId, ok, value?, error? } the window's answer to a call
 *   POST /api/window/focus                  { windowId } this window answers the next calls
 *   GET  /api/window/commands?query=&id=    the window's commands (id, label, args, risk), or one described in full
 *   POST /api/window/run                    { id, args?, agent? } runs one after asking the person (the run's token needs the window key)
 *   POST /api/window/claim                  { code } the page trades its address's one-use code for { key, pageKey }: every change made with the run's token needs the page key (`x-formrec-page`), the person's own decisions the window key (`x-formrec-window`, src/server/http.ts PERSON_ROUTES)
 *   POST /api/window/changed                { ids, tool } an agent in another process (`formrec mcp`) changed these recordings
 *
 * Approval: the app asks the person before every command an agent runs, here and not in the agent's process, whoever
 * the agent is. Always for `formrec_window_command_run` covers the low-risk ones; a command whose risk is destructive,
 * external or privacy (deleting, publishing outside this computer, the camera, microphone or screen) is asked every
 * time (deny or once), even when outside agents are Allowed. The MCP tool itself is not asked about a second time
 * (mcp/server.ts ASKED_BY_THE_APP). Only the window holding the window key can answer a call, so no other caller can pose as the window
 * and describe a risky command as harmless.
 */
import { randomUUID } from 'node:crypto'
import http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { readJsonBody } from '../server/files.js'
import type { ConsentGate } from '../mcp/consent.js'
import { liveServers } from '../store/server-file.js'
import { mcpToken } from '../mcp/token.js'
import type { WindowClaims, WindowKey } from '../server/window-key.js'

export const CALL_MS = 15_000
const RISKY = new Set(['destructive', 'external', 'privacy'])

export type WindowEvent =
  | { type: 'hello'; windowId: string }
  | { type: 'call'; callId: string; op: 'list' | 'describe' | 'run'; id?: string; args?: Record<string, unknown>; query?: string }
  | { type: 'changed'; ids: string[]; tool: string }

/** What `describe` answers for one command (the window builds it, web/src/agent-bridge.ts). */
export interface CommandInfo {
  id: string
  label: string
  risk: string
  unavailable?: string
  params?: Record<string, unknown>
}

/** What the MCP tools call: in the app the bridge itself, from `formrec mcp` the running app over HTTP. */
export interface WindowCaller {
  commands(input: { query?: string; id?: string; limit?: number }): Promise<unknown>
  run(input: { id: string; args?: Record<string, unknown>; agent: string }): Promise<unknown>
  /** An agent changed these recordings (or the library, when ids is empty); open windows show it. Never throws. */
  changed(ids: string[], tool: string): void
}

export class NoWindow extends Error {
  constructor() {
    super('No FormREC window is open, so window commands cannot run. Ask the person to open FormREC (formrec, or the desktop app), or use the engine tools, which work without a window.')
  }
}

interface Win { send(event: WindowEvent): void; focusedAt: number }

export class WindowBridge {
  private readonly windows = new Map<string, Win>()
  private readonly pending = new Map<string, { resolve(v: unknown): void; reject(e: Error): void; timer: NodeJS.Timeout }>()

  open(): number {
    return this.windows.size
  }

  /** The window's end on its own event stream, which lives as long as the request. */
  stream(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
    this.attach(req, res)
    const beat = setInterval(() => { if (!res.writableEnded) res.write(': keep\n\n') }, 25_000)
    beat.unref()
    req.on('close', () => clearInterval(beat))
  }

  /**
   * The window's end on an event stream that is already open: the app's window reads the consent stream with
   * `?window=1` (src/dock/index.ts) and takes these events from it, so a window holds one long request, not two, of
   * the six a browser opens to one host (the player's media and the studio's uploads need the rest).
   */
  attach(req: IncomingMessage, res: ServerResponse): void {
    if (res.destroyed || res.writableEnded) return
    const windowId = randomUUID()
    const send = (event: WindowEvent): void => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`) }
    this.windows.set(windowId, { send, focusedAt: Date.now() })
    send({ type: 'hello', windowId })
    req.on('close', () => { this.windows.delete(windowId) })
  }

  focus(windowId: string): boolean {
    const w = this.windows.get(windowId)
    if (w) w.focusedAt = Date.now()
    return w !== undefined
  }

  result(body: { callId?: unknown; ok?: unknown; value?: unknown; error?: unknown }): boolean {
    const p = typeof body.callId === 'string' ? this.pending.get(body.callId) : undefined
    if (!p) return false
    this.pending.delete(body.callId as string)
    clearTimeout(p.timer)
    if (body.ok === true) p.resolve(body.value)
    else p.reject(new Error(typeof body.error === 'string' && body.error ? body.error.slice(0, 2000) : 'the window refused the command'))
    return true
  }

  /** Ask the window that took focus last. */
  call(op: 'list' | 'describe' | 'run', payload: { id?: string; args?: Record<string, unknown>; query?: string }, ms = CALL_MS): Promise<unknown> {
    const front = [...this.windows.values()].sort((a, b) => b.focusedAt - a.focusedAt)[0]
    if (!front) return Promise.reject(new NoWindow())
    const callId = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(callId)
        reject(new Error(`The FormREC window did not answer within ${Math.round(ms / 1000)} seconds. It may be busy or hidden; if the command was started it may still finish there.`))
      }, ms)
      timer.unref()
      this.pending.set(callId, { resolve, reject, timer })
      front.send({ type: 'call', callId, op, ...payload })
    })
  }

  changed(ids: string[], tool: string): void {
    const clean = [...new Set(ids.filter((i) => typeof i === 'string' && /^[a-z0-9][a-z0-9-]{0,80}$/.test(i)))].slice(0, 50)
    for (const w of this.windows.values()) w.send({ type: 'changed', ids: clean, tool })
  }
}

/**
 * Runs a command in the window after asking the person, in the app, for every command an agent runs: Always for
 * `formrec_window_command_run` covers the low-risk ones only; a destructive, external or privacy command is asked
 * every time, whatever the standing choice (consent.ts `always: false`).
 */
export async function runWithApproval(bridge: WindowBridge, consent: ConsentGate | undefined, input: { id: string; args?: Record<string, unknown>; agent: string }): Promise<unknown> {
  const info = (await bridge.call('describe', { id: input.id, args: input.args ?? {} })) as CommandInfo
  if (info.unavailable) throw new Error(`${input.id} cannot run now: ${info.unavailable}`)
  if (!consent) throw new Error(`${input.id} needs the person's approval and this server cannot ask; run it from the FormREC app's MCP.`)
  const name = info.label.length <= 60 ? info.label : input.id
  const why = await consent({ agent: input.agent, tool: 'formrec_window_command_run', title: `Run ${name} (${info.risk})`, args: { command: input.id, ...(input.args ?? {}) }, always: !RISKY.has(info.risk) })
  if (why) throw new Error(`${why} (${input.id}, ${info.risk})`)
  const value = await bridge.call('run', { id: input.id, args: input.args ?? {} })
  return { ok: true, id: input.id, risk: info.risk, ...(value === undefined || value === null ? {} : { value }) }
}

export function localCaller(bridge: WindowBridge, consent: ConsentGate | undefined): WindowCaller {
  return {
    commands: (input) => bridge.call(input.id ? 'describe' : 'list', input.id ? { id: input.id } : { query: input.query, args: { limit: input.limit ?? 200 } }),
    run: (input) => runWithApproval(bridge, consent, input),
    changed: (ids, tool) => bridge.changed(ids, tool),
  }
}

function request(port: number, token: string, method: string, path: string, payload?: unknown): Promise<unknown> {
  const body = payload === undefined ? '' : JSON.stringify(payload)
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}) } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        let value: unknown
        try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { value = undefined }
        if ((res.statusCode ?? 500) >= 400) reject(new Error(typeof (value as { error?: unknown })?.error === 'string' ? (value as { error: string }).error : `the FormREC app answered ${res.statusCode}`))
        else resolve(value)
      })
      res.on('error', reject)
    })
    req.setTimeout(200_000, () => req.destroy(new Error('the FormREC app did not answer')))
    req.on('error', reject)
    req.end(body)
  })
}

/**
 * For `formrec mcp` (stdio or --http on its own port): the running app's bridge, found through its server file, reached
 * with the MCP token, which opens the window's commands and nothing else of the app.
 */
export function remoteCaller(dataDir: string): WindowCaller {
  const target = async (): Promise<{ port: number; token: string }> => {
    const token = await mcpToken(dataDir).catch(() => '')
    const server = token ? (await liveServers(dataDir, token).catch(() => []))[0] : undefined
    if (!server) throw new NoWindow()
    return { port: server.port, token }
  }
  return {
    async commands(input) {
      const t = await target()
      const q = new URLSearchParams()
      if (input.query) q.set('query', input.query)
      if (input.id) q.set('id', input.id)
      if (input.limit) q.set('limit', String(input.limit))
      return request(t.port, t.token, 'GET', `/api/window/commands?${q}`)
    },
    async run(input) {
      const t = await target()
      return request(t.port, t.token, 'POST', '/api/window/run', input)
    },
    changed(ids, tool) {
      void target().then((t) => request(t.port, t.token, 'POST', '/api/window/changed', { ids, tool }), () => undefined).catch(() => undefined)
    },
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

/** The /api/window routes. */
export function windowRoutes(bridge: WindowBridge, consent: ConsentGate | undefined, key: WindowKey, claims?: WindowClaims) {
  return async (req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<boolean> => {
    if (parts[1] !== 'window' || parts.length !== 3) return false
    const what = parts[2]
    const method = req.method ?? 'GET'
    // The page trades the one-use code of the address it was opened at for the key (window-key.ts WindowClaims).
    if (what === 'claim' && method === 'POST') {
      const got = claims?.redeem(obj(await readJsonBody(req, 4096).catch(() => ({})))['code'])
      sendJson(res, got ? 200 : 403, got ?? { error: 'that claim code is not valid (each works once)', code: 'window-only' })
      return true
    }
    // The window's own end: taking calls and answering them. Anyone else here could answer in the window's name.
    if ((what === 'stream' || what === 'result' || what === 'focus') && !key.require(req, res)) return true
    try {
      if (what === 'stream' && method === 'GET') { bridge.stream(req, res); return true }
      if (what === 'result' && method === 'POST') { sendJson(res, bridge.result(obj(await readJsonBody(req, 1024 * 1024))) ? 200 : 404, {}); return true }
      if (what === 'focus' && method === 'POST') { const b = obj(await readJsonBody(req, 4096)); sendJson(res, 200, { ok: bridge.focus(String(b['windowId'] ?? '')) }); return true }
      if (what === 'commands' && method === 'GET') {
        const id = url.searchParams.get('id') ?? undefined
        const limit = Number(url.searchParams.get('limit') ?? 200)
        sendJson(res, 200, await localCaller(bridge, consent).commands({ id, query: url.searchParams.get('query') ?? undefined, limit }))
        return true
      }
      if (what === 'run' && method === 'POST') {
        const b = obj(await readJsonBody(req, 256 * 1024))
        if (typeof b['id'] !== 'string' || !b['id']) { sendJson(res, 400, { error: 'id is required' }); return true }
        const agent = typeof b['agent'] === 'string' ? b['agent'] : ''
        sendJson(res, 200, await runWithApproval(bridge, consent, { id: b['id'], args: obj(b['args']), agent }))
        return true
      }
      if (what === 'changed' && method === 'POST') {
        const b = obj(await readJsonBody(req, 64 * 1024))
        bridge.changed(Array.isArray(b['ids']) ? (b['ids'] as unknown[]).filter((i): i is string => typeof i === 'string') : [], typeof b['tool'] === 'string' ? b['tool'].slice(0, 80) : '')
        sendJson(res, 200, {})
        return true
      }
    } catch (error) {
      sendJson(res, error instanceof NoWindow ? 409 : 400, { error: (error as Error).message })
      return true
    }
    return false
  }
}
