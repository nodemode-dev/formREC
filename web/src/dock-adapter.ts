import type { ConsentChoice, ConsentRequest, DockAdapter, DockAgentStatus, DockChannel, DockOwnChat, DockProgramStatus, DockTerminal, PtyKind, StoredChoice } from './dock/adapter.js'
import { Dock } from './dock/dock.js'
import { askView } from './ai-ask.js'
import { authHeaders } from './api.js'
import { DOCK_KEY, setDockTourSeen } from './dock-tour.js'
import { commands } from './features/registry.js'
import { openSettings } from './settings.js'

export type OwnKind = 'antigravity' | 'grok' | 'opencode' | 'ollama'
export const DOCK_SIZES = { minHeight: 120, maxHeightShare: 0.7, defaultHeight: 280, minWidth: 320, maxWidthShare: 0.6, defaultWidth: 440 }
const KINDS: Array<PtyKind | OwnKind> = ['shell', 'claude', 'codex', 'cursor', 'antigravity', 'grok', 'opencode', 'ollama']
const INSTALLS = [['claude', 'Claude Code'], ['codex', 'Codex'], ['cursor', 'Cursor'], ['antigravity', 'Antigravity'], ['grok', 'Grok Build'], ['opencode', 'OpenCode'], ['ollama', 'Ollama']] as const
const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)

export class DockError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message)
  }
}

async function call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const headers: Record<string, string> = { ...authHeaders(), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }
  const r = await fetch(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const said = (await r.json().catch(() => ({}))) as { detail?: unknown; error?: unknown; code?: unknown }
  if (!r.ok) {
    const text = typeof said.detail === 'string' ? said.detail : typeof said.error === 'string' ? said.error : r.statusText
    throw new DockError(text, r.status, typeof said.code === 'string' ? said.code : '')
  }
  return said as T
}

function socketChannel(socket: WebSocket): DockChannel {
  let data = (_chunk: string | Uint8Array): void => undefined
  let exit = (): void => undefined
  let closed = (): void => undefined
  socket.binaryType = 'arraybuffer'
  socket.addEventListener('message', (msg) => {
    if (typeof msg.data === 'string') { data(msg.data); return }
    try { if ((JSON.parse(new TextDecoder().decode(msg.data as ArrayBuffer)) as { type?: string }).type === 'exit') exit() } catch { return }
  })
  socket.addEventListener('close', () => closed())
  const send = (frame: string): void => {
    if (socket.readyState === WebSocket.OPEN) socket.send(frame)
    else if (socket.readyState === WebSocket.CONNECTING) socket.addEventListener('open', () => socket.send(frame), { once: true })
  }
  return {
    send: (chunk) => send(JSON.stringify({ type: 'input', data: chunk })),
    resize: (cols, rows) => send(JSON.stringify({ type: 'resize', cols, rows })),
    onData: (handler) => { data = handler },
    onExit: (handler) => { exit = handler },
    onClose: (handler) => { closed = handler },
    close: () => socket.close(),
  }
}

interface EngineTerminal { id: string; title: string; kind?: string; alive?: boolean; tip?: string; cwd?: string }
const record = (x: EngineTerminal): DockTerminal<OwnKind> => ({ id: x.id, title: x.title, alive: x.alive !== false, kind: KINDS.find((k) => k === x.kind) ?? 'shell', ...(x.tip ?? x.cwd ? { tip: x.tip ?? x.cwd ?? '' } : {}) })
type Said = { installed?: unknown; version?: unknown; install?: unknown; signedIn?: unknown; said?: unknown; finding?: unknown }
const text = (v: unknown): string => (typeof v === 'string' ? v : '')
const program = (s: Said | undefined): DockProgramStatus | undefined => s && {
  installed: s.installed === true, version: text(s.version) || null, install: text(s.install), signedIn: typeof s.signedIn === 'boolean' ? s.signedIn : null,
  ...(s.installed !== true && text(s.said) ? { note: text(s.said) } : {}),
}

/**
 * Android (CONTRACTS.md C3): no terminals in the app. The dock offers Ask (the providers), Ollama when a server answers
 * at the Ollama provider's address, and the agents Termux found on its PATH, started through Termux's command intent
 * (android/.../Termux.kt); with no Termux, no permission or allow-external-apps unset, it explains the two steps.
 */
const onAndroid = (): boolean => document.documentElement.classList.contains('is-android')
const TERMUX: Record<string, 'claude' | 'codex' | 'opencode' | 'grok'> = { 'claude-code': 'claude', codex: 'codex', opencode: 'opencode', 'grok-build': 'grok' }
interface AndroidAgents {
  termux: { installed: boolean; permitted: boolean; answered: boolean; agents: { id: string; label: string }[]; steps: string[]; note: string }
  ollama: { base: string; answers: boolean }
}
let androidSeen: AndroidAgents | null = null

function termuxSays(now: AndroidAgents): string {
  const t = now.termux
  if (!t.installed) return 'Claude Code, Codex, OpenCode and Grok Build run on Android inside Termux. Install Termux, install the agent there, then: ' + t.steps.map((s, i) => `${i + 1}. ${s}`).join(' ')
  if (!t.permitted || !t.answered) return `${t.note ? `${t.note} ` : ''}Two steps let FormREC start agents in Termux: ${t.steps.map((s, i) => `${i + 1}. ${s}`).join(' ')}`
  return 'Termux answered, but none of claude, codex, opencode or grok is on its PATH. Install the agent in Termux, then open the dock again.'
}

async function androidStatus(): Promise<DockAgentStatus<OwnKind>> {
  const now = await call<AndroidAgents>('/api/android/agents')
  androidSeen = now
  const found = new Set(now.termux.agents.map((a) => TERMUX[a.id]).filter((k) => k !== undefined))
  const yes: DockProgramStatus = { installed: true, version: null, install: '', signedIn: null }
  const out: DockAgentStatus<OwnKind> = { claude: found.has('claude') ? yes : { installed: false, version: null, install: '', signedIn: null, note: termuxSays(now) } }
  for (const kind of ['codex', 'opencode', 'grok'] as const) if (found.has(kind)) out[kind] = yes
  if (now.ollama.answers) out.ollama = yes
  return out
}

async function androidOpen(kind: string): Promise<never> {
  const now = androidSeen ?? (await call<AndroidAgents>('/api/android/agents'))
  if (kind === 'ollama') {
    openSettings('ai')
    throw new DockError(`Ollama answers at ${now.ollama.base}. It is the Ollama provider in Settings, AI; choose it there and Ask uses it.`, 400, 'android')
  }
  const id = Object.entries(TERMUX).find(([, k]) => k === kind)?.[0]
  const agent = now.termux.agents.find((a) => a.id === id)
  if (!id || !agent) throw new DockError(termuxSays(now), 400, 'android')
  const { started } = await call<{ started: boolean }>('/api/android/agents/start', 'POST', { id })
  throw new DockError(started ? `${agent.label} started in Termux. Switch to Termux to work with it.` : `Termux did not start ${agent.label}. ${termuxSays(now)}`, 400, 'android')
}

const installVia: NonNullable<DockAdapter<OwnKind>['install']> = async (kind, o) => record(await call<EngineTerminal>('/api/terminal/install', 'POST', { kind, cols: o.cols, rows: o.rows }))

interface OutsideState { policy: StoredChoice; tools: string[] }
interface OutsideQuestion { id: string; agent: string; what: string; notes: string[]; offers?: ('deny' | 'once' | 'always')[]; expires: number }
type OutsideEvent = { type: 'add'; question: OutsideQuestion } | { type: 'withdraw'; id: string } | { type: 'state'; state: OutsideState }
/** The agent bridge's end of the shared stream: each of its events, and the stream ending (it opens again). */
export interface WindowEvents { take(event: { type: string }): void; lost(): void }

export const outsideAgents = (() => {
  const adders: Array<(r: ConsentRequest) => void> = []
  const withdrawers: Array<(id: string) => void> = []
  let state: OutsideState = { policy: 'ask', tools: [] }
  let started = false
  const request = (q: OutsideQuestion): ConsentRequest => ({
    // "Always" is per tool (the server keeps it by tool name, never by the agent's self-given name): the 'all' label is
    // the adapter's consentAlwaysAll string, "Always allow this tool".
    id: q.id, agent: q.agent, what: q.what, offers: q.offers ?? ['deny', 'once'], always: 'all', escape: 'deny', expires: q.expires, ...(q.notes.length ? { notes: q.notes } : {}),
  })
  const mark = (): void => {
    for (const b of document.querySelectorAll<HTMLElement>('[data-outside-set]')) {
      const on = String(b.dataset.outsideSet === state.policy)
      if (b.getAttribute('aria-pressed') !== on) b.setAttribute('aria-pressed', on)
    }
    const names = state.tools.length ? state.tools.join(', ') : 'None'
    for (const slot of document.querySelectorAll<HTMLElement>('[data-outside-agents]')) {
      if (slot.textContent !== names) slot.textContent = names
      if (slot.title !== names) slot.title = names
    }
    for (const b of document.querySelectorAll<HTMLButtonElement>('[data-outside-forget]')) if (b.disabled !== !state.tools.length) b.disabled = !state.tools.length
  }
  // The agent bridge (agent-bridge.ts) takes its events on this stream (`?window=1`), so the window holds one long
  // request to the engine, not two: the browser opens six to one host, and the player's media and the uploads need them.
  let carried: WindowEvents | undefined
  let open: { controller: AbortController; window: boolean } | undefined
  const take = (event: OutsideEvent | { type: string }): void => {
    if (event.type === 'state') { state = (event as { state: OutsideState }).state; mark(); return }
    if (event.type === 'add') { const r = request((event as { question: OutsideQuestion }).question); for (const add of adders) add(r); return }
    if (event.type === 'withdraw') { for (const withdraw of withdrawers) withdraw((event as { id: string }).id); return }
    carried?.take(event)
  }
  const listen = async (): Promise<void> => {
    for (;;) {
      const controller = new AbortController()
      open = { controller, window: carried !== undefined }
      try {
        const r = await fetch(open.window ? '/api/mcp/consent/stream?window=1' : '/api/mcp/consent/stream', { headers: authHeaders(), signal: controller.signal })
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
              if (data) { try { take(JSON.parse(data) as OutsideEvent) } catch { held = '' } }
              cut = held.indexOf('\n\n')
            }
          }
        }
      } catch {
        state = { ...state }
      }
      open = undefined
      carried?.lost()
      // Opened again at once when the bridge asked for its events after this stream began; otherwise after a pause.
      if (!controller.signal.aborted) await new Promise((r) => setTimeout(r, 3000))
    }
  }
  const post = async (path: string, payload: unknown): Promise<OutsideState | null> => {
    const r = await fetch(path, { method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
    return r.ok ? ((await r.json()) as OutsideState) : null
  }
  const set = async (value: StoredChoice): Promise<void> => {
    const next = await post('/api/mcp/consent/policy', { policy: value }).catch(() => null)
    if (next) { state = { policy: next.policy, tools: next.tools }; mark() }
  }
  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement
    const pick = target.closest<HTMLElement>('[data-outside-set]')?.dataset.outsideSet
    if (pick === 'ask' || pick === 'allowed' || pick === 'blocked') { void set(pick); return }
    if (target.closest('[data-outside-forget]')) void post('/api/mcp/consent/forget', {}).then((next) => { if (next) { state = { policy: next.policy, tools: next.tools }; mark() } }, () => undefined)
  })
  return {
    start(): void {
      if (started) return
      started = true
      void listen()
    },
    /** The agent bridge's events (any type but the consent ones) go to events; the stream opens if it was not open. */
    carry(events: WindowEvents): void {
      carried = events
      if (open && !open.window) open.controller.abort()
      outsideAgents.start()
    },
    subscribe(add: (r: ConsentRequest) => void, withdraw: (id: string) => void): void {
      adders.push(add)
      withdrawers.push(withdraw)
      outsideAgents.start()
    },
    async answer(id: string, choice: ConsentChoice): Promise<void> {
      await post('/api/mcp/consent/answer', { id, choice }).catch(() => null)
    },
    get: async () => ({ value: state.policy, changedOutside: false }),
    set,
  }
})()

function askPane(host: HTMLElement): DockOwnChat {
  const view = askView()
  view.classList.add('rec-dock-ask')
  host.append(view)
  const input = view.querySelector<HTMLInputElement>('[data-ai-ask-input]')
  const form = view.querySelector<HTMLFormElement>('[data-ai-ask]')
  const go = view.querySelector<HTMLButtonElement>('[data-ai-ask-go]')
  return {
    send: (question) => {
      if (!input || !form || go?.disabled) return false
      input.value = question
      form.requestSubmit()
      return true
    },
    busy: () => go?.disabled === true,
  }
}

export function formrecDock(): DockAdapter<OwnKind> {
  return {
    words: {
      app: 'FormREC', noun: 'recordings', example: 'what did we decide about the release?',
      lead: 'Ask your recordings in the line below. FormREC answers from every transcript, chapter, comment and document in your library, and cites the moments it used.',
    },
    strings: {
      consentAlwaysAll: 'Always allow this tool',
      chatAbout: 'Ask your recordings',
      chatWith: 'Ask your recordings',
      chat: 'Ask',
      closeChat: 'Close the Ask tab',
      chatPlaceholder: 'Ask your recordings (Enter to send)',
      empty: 'No terminal is open. Start a shell with the plus button, Claude Code with the agent button, or ask your recordings with the speech bubble.',
      tourPanelBody: 'This panel holds terminals, Claude Code and the other agent programs on this computer, and Ask, which answers questions from your {noun}. It stays out of the way until you open it.',
      tourChatBody: 'Type a question in this line, for example "{example}", and press Enter. {app} answers from your {noun} and links each moment it used.',
      tourClose: 'Skip',
    },
    firstRun: () => {
      if (document.querySelector('dialog[open]')) return false
      setDockTourSeen(true)
      return true
    },
    placement: { mode: 'own', storage: { key: DOCK_KEY }, sizes: DOCK_SIZES },
    isDockChord: (e) => e.code === 'KeyJ' && !e.shiftKey && !e.altKey && (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey),
    chordLabel: () => (mac ? 'Cmd+J' : 'Ctrl+J'),
    tabs: () => ({ builtin: onAndroid() ? ['chat', 'claude', 'codex', 'opencode', 'grok', 'ollama'] : ['chat', 'shell', 'claude', 'codex', 'cursor', 'antigravity', 'grok', 'opencode', 'ollama'] }),
    classes: { iconButton: 'icon-button', button: 'btn btn-ghost', primaryButton: 'rec-dock-primary', input: 'rec-dock-input', select: 'rec-dock-select', note: 'muted' },
    t: (_key, english) => english,
    onTheme: () => undefined,
    errors: {
      message: (err) => (err instanceof DockError ? err.message : null),
      kind: (err) => {
        if (err instanceof TypeError) return 'unreachable'
        if (!(err instanceof DockError)) return null
        if (err.code === 'no-pty' || err.status === 403) return 'refused'
        if (err.code === 'not-installed' || err.status === 409) return 'notInstalled'
        if (err.status === 429) return 'busy'
        if (err.status === 404 && err.code === '') return 'oldEngine'
        return err.status === 502 || err.status === 503 || err.status === 504 ? 'unreachable' : null
      },
    },
    terminal: {
      list: async () => (onAndroid() ? [] : (await call<{ terminals: EngineTerminal[] }>('/api/terminal')).terminals.map(record)),
      open: async (kind, o) => {
        if (onAndroid()) return androidOpen(kind)
        const size = { cols: o.cols, rows: o.rows }
        if (kind === 'shell') return record(await call<EngineTerminal>('/api/terminal', 'POST', size))
        if (kind === 'claude') return record(await call<EngineTerminal>('/api/terminal/claude', 'POST', { ...size, ...(o.prompt ? { prompt: o.prompt } : {}), ...(o.resume ? { resume: o.resume } : {}) }))
        return record(await call<EngineTerminal>('/api/terminal/agent', 'POST', { ...size, kind }))
      },
      restart: async (id) => { await call<EngineTerminal>(`/api/terminal/${encodeURIComponent(id)}/restart`, 'POST', {}) },
      close: async (id) => { await call<{ ok: boolean }>(`/api/terminal/${encodeURIComponent(id)}`, 'DELETE') },
      channel: async (id) => {
        const { ticket } = await call<{ ticket: string }>('/api/terminal/ticket', 'POST', {})
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
        return socketChannel(new WebSocket(`${proto}//${location.host}/api/terminal/${encodeURIComponent(id)}/stream?ticket=${encodeURIComponent(ticket)}`))
      },
    },
    ...(onAndroid() ? {} : { install: installVia }),
    agentStatus: async () => {
      if (onAndroid()) return androidStatus().catch(() => null)
      let now: Said & { agents?: Partial<Record<'codex' | 'cursor' | OwnKind, Said>> }
      try { now = await call('/api/claude-code/status') } catch { return null }
      const out: DockAgentStatus<OwnKind> = {}
      const claude = program(now)
      if (claude) out.claude = claude
      for (const kind of ['codex', 'cursor', 'antigravity', 'grok', 'opencode', 'ollama'] as const) {
        const st = program(now.agents?.[kind])
        if (st) out[kind] = st
      }
      return out
    },
    chat: { pane: askPane, ask: 'line' },
    ...(onAndroid() ? {} : {
      consent: { subscribe: (add: Parameters<NonNullable<DockAdapter<OwnKind>['consent']>['subscribe']>[0], withdraw: Parameters<NonNullable<DockAdapter<OwnKind>['consent']>['subscribe']>[1]) => outsideAgents.subscribe(add, withdraw), answer: (id: string, choice: ConsentChoice) => outsideAgents.answer(id, choice) },
      storedChoice: { get: () => outsideAgents.get(), set: (value: StoredChoice) => outsideAgents.set(value) },
    }),
    openSettings: () => openSettings('agents'),
  }
}

let mounted: Dock<OwnKind> | null = null

export function mountDock(host: HTMLElement): { toggle(): void; open(): void; close(): void; tour(): void } {
  if (!mounted) {
    const adapter = formrecDock()
    const dock = new Dock<OwnKind>(adapter)
    mounted = dock
    dock.mount(host, host.querySelector(':scope > .statusbar'))
    if (!onAndroid()) for (const [kind, name] of INSTALLS) commands.add({ id: `dock.install-${kind}`, label: `Install ${name}`, risk: 'external', run: () => dock.install(kind) })
    // A program installed while the window was away shows up when it comes back (FormDeck's dock does the same), and
    // a "not installed" note left from before is taken down once the engine finds Claude Code.
    window.addEventListener('focus', () => {
      dock.refresh()
      const cmd = host.querySelector<HTMLElement>('.ft-dock-note:not([hidden]) .ft-dock-note-cmd:not([hidden])')
      if (!cmd?.textContent) return
      void adapter.agentStatus().then((st) => {
        if (st?.claude?.installed && cmd.textContent && !cmd.closest('[hidden]')) host.querySelector<HTMLButtonElement>('[data-dock-part="note.dismiss"]')?.click()
      })
    })
  }
  const dock = mounted
  return { toggle: () => dock.toggle(), open: () => dock.toggle(true), close: () => dock.toggle(false), tour: () => void dock.guide() }
}
