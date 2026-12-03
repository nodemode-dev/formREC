/**
 * The window's end of the agent bridge (src/window/bridge.ts): it keeps /api/window/stream open, answers the engine's
 * calls (list the commands, describe one, run one) from the command registry (./features/registry.ts, filled by every
 * feature and by ./agent-commands.ts), and turns the engine's `changed` notices into a 'formrec:agent-change' event
 * that app.ts answers by showing the change. Arguments are checked here against each command's params before it runs.
 * The person's approval for risky commands is asked by the engine first (the dock's consent dialog).
 */
import { authHeaders } from './api.js'
import { commands, type Command, type CommandParam } from './features/registry.js'
import { riskOf } from './agent-commands.js'

type Call = { type: 'call'; callId: string; op: 'list' | 'describe' | 'run'; id?: string; args?: Record<string, unknown>; query?: string }
type Event = { type: 'hello'; windowId: string } | Call | { type: 'changed'; ids: string[]; tool: string }

/** Agents' changes, for app.ts: the recordings named (empty: the library as a whole) and the tool that changed them. */
export const AGENT_CHANGE = 'formrec:agent-change'

const MAX_VALUE = 16_000
let windowId = ''

const values = (p: CommandParam): readonly string[] | undefined => (typeof p.enum === 'function' ? p.enum() : p.enum)

/** `name?: type` with the allowed values when there are few, as FormDeck's list_commands shows them. */
function brief(params: Command['params']): string {
  return Object.entries(params ?? {}).map(([k, p]) => {
    const e = values(p)
    const type = e && e.length <= 8 ? e.join('|') : e ? `${p.type} (${e.length} values, describe)` : p.type
    const range = p.min !== undefined || p.max !== undefined ? ` ${p.min ?? ''}..${p.max ?? ''}` : ''
    return `${k}${p.optional ? '?' : ''}: ${type}${range}`
  }).join(', ')
}

function describe(c: Command, args: Record<string, unknown> = {}): Record<string, unknown> {
  const params = Object.fromEntries(Object.entries(c.params ?? {}).map(([k, p]) => [k, { ...p, enum: values(p) }]))
  const unavailable = c.unavailable?.()
  return { id: c.id, label: c.label, risk: riskOf(c, args), ...(c.shortcut ? { shortcut: c.shortcut } : {}), ...(unavailable ? { unavailable } : {}), ...(c.params ? { params } : {}) }
}

/** The problems with these arguments, or '' when they are right. */
export function checkArgs(c: Command, args: Record<string, unknown>): string {
  const params = c.params ?? {}
  const problems: string[] = []
  for (const k of Object.keys(args)) if (!(k in params)) problems.push(`${k} is not an argument of ${c.id}${Object.keys(params).length ? ` (it takes ${Object.keys(params).join(', ')})` : ' (it takes none)'}`)
  for (const [k, p] of Object.entries(params)) {
    const v = args[k]
    if (v === undefined || v === null) { if (!p.optional) problems.push(`${k} is required`); continue }
    if (typeof v !== p.type) { problems.push(`${k} must be a ${p.type}`); continue }
    if (p.type === 'number' && (!Number.isFinite(v) || (p.min !== undefined && (v as number) < p.min) || (p.max !== undefined && (v as number) > p.max))) problems.push(`${k} must be a number from ${p.min ?? '-'} to ${p.max ?? '-'}`)
    const e = values(p)
    if (e && !e.includes(v as string)) problems.push(`${k} must be one of ${e.join(', ')}`)
  }
  return problems.join('; ')
}

function compact(value: unknown): unknown {
  if (value === undefined) return undefined
  let text: string
  try { text = JSON.stringify(value) } catch { return undefined }
  if (text === undefined) return undefined
  return text.length <= MAX_VALUE ? JSON.parse(text) : { truncated: true, text: text.slice(0, MAX_VALUE) }
}

async function answer(call: Call): Promise<unknown> {
  if (call.op === 'list') {
    const words = (call.query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
    const limit = Math.max(1, Math.min(500, Number(call.args?.['limit'] ?? 200) || 200))
    const all = commands.all().filter((c) => words.every((w) => `${c.id} ${c.label}`.toLowerCase().includes(w)))
    const state = commands.all().find((c) => c.id === 'window.state')
    return {
      window: state ? await state.run() : { page: location.hash.slice(1) || '/' },
      count: all.length,
      commands: all.slice(0, limit).map((c) => {
        const args = brief(c.params)
        return { id: c.id, label: c.label, risk: riskOf(c, {}), ...(args ? { args } : {}) }
      }),
      ...(all.length > limit ? { more: all.length - limit } : {}),
    }
  }
  const c = commands.all().find((x) => x.id === call.id)
  if (!c) throw new Error(`no command ${call.id ?? ''} in this window; formrec_window_commands lists them`)
  const args = call.args ?? {}
  if (call.op === 'describe') return describe(c, args)
  const why = c.unavailable?.()
  if (why) throw new Error(`${c.id} cannot run now: ${why}`)
  const wrong = checkArgs(c, args)
  if (wrong) throw new Error(wrong)
  return compact(await c.run(args))
}

async function post(path: string, body: unknown): Promise<void> {
  await fetch(path, { method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => undefined)
}

function take(event: Event): void {
  if (event.type === 'hello') { windowId = event.windowId; if (document.hasFocus()) void post('/api/window/focus', { windowId }); return }
  if (event.type === 'changed') { window.dispatchEvent(new CustomEvent(AGENT_CHANGE, { detail: { ids: event.ids, tool: event.tool } })); return }
  void answer(event).then(
    (value) => post('/api/window/result', { callId: event.callId, ok: true, value }),
    (error: unknown) => post('/api/window/result', { callId: event.callId, ok: false, error: error instanceof Error ? error.message : String(error) }),
  )
}

/** Opens the bridge and keeps it open (it reconnects after the engine restarts). */
export function startAgentBridge(): void {
  window.addEventListener('focus', () => { if (windowId) void post('/api/window/focus', { windowId }) })
  void (async () => {
    for (;;) {
      try {
        const r = await fetch('/api/window/stream', { headers: authHeaders() })
        if (r.ok && r.body) {
          const reader = r.body.pipeThrough(new TextDecoderStream()).getReader()
          let held = ''
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            held += value
            let cut = held.indexOf('\n\n')
            while (cut >= 0) {
              const block = held.slice(0, cut)
              held = held.slice(cut + 2)
              const data = block.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n')
              if (data) { try { take(JSON.parse(data) as Event) } catch { /* a malformed event is skipped */ } }
              cut = held.indexOf('\n\n')
            }
          }
        }
      } catch {
        // The engine is restarting or the workspace switched; try again shortly.
      }
      windowId = ''
      await new Promise((r) => setTimeout(r, 3000))
    }
  })()
}
