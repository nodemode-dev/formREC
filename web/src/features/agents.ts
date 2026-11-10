/**
 * The agents feature's client side: Settings > Agents (static in index.html, so it exists before the first paint).
 * This fills each client's text, state and the tool list from GET /api/agents, in place (text and attributes only,
 * in blocks whose size is fixed by agents.css and by the text having the same number of lines), and answers the
 * Connect buttons with POST /api/agents/install. settings.ts calls refreshAgents when the dialog opens.
 */
import { api } from '../api.js'

export interface AgentClient {
  id: string
  name: string
  config: string
  found: boolean
  state: 'connected' | 'different' | 'absent'
  snippet: string
  /** The same client over HTTP (Claude Desktop has none). */
  http?: { state: AgentClient['state']; snippet: string }
}

export interface AgentsInfo {
  server: { command: string; args: string[]; via: 'desktop' | 'node' }
  clients: AgentClient[]
  tools: string[]
  /** This server's MCP endpoint and token. */
  http: { url: string; token: string }
}

const STATE_TEXT: Record<AgentClient['state'], string> = { connected: 'Connected', different: 'Set elsewhere', absent: 'Not connected' }

/** What the state badge says: connected, set to something else, or not connected (and whether the client is here). */
export function stateText(c: Pick<AgentClient, 'state' | 'found'>): string {
  if (c.state === 'absent' && !c.found) return 'Not found here'
  return STATE_TEXT[c.state]
}

function setText(node: Element | null, text: string): void {
  if (node && node.textContent !== text) node.textContent = text
  if (node instanceof HTMLElement && node.dataset.titled !== undefined && node.title !== text) node.title = text
}

function paintHttpClient(root: ParentNode, id: string, http: NonNullable<AgentClient['http']>, found: boolean): void {
  setText(root.querySelector(`[data-settings-value="agents-http-${id}"]`), http.snippet)
  const badge = root.querySelector<HTMLElement>(`[data-agents-http-state="${id}"]`)
  if (badge) {
    setText(badge, stateText({ state: http.state, found }))
    if (badge.dataset.state !== http.state) badge.dataset.state = http.state
  }
  const button = root.querySelector<HTMLButtonElement>(`[data-agents-connect-http="${id}"]`)
  if (button) setText(button, http.state === 'connected' ? 'Reconnect' : 'Connect')
}

function paint(root: ParentNode, info: Pick<AgentsInfo, 'clients'> & Partial<AgentsInfo>): void {
  if (info.server) {
    setText(root.querySelector('[data-settings-value="agents-server"]'), [info.server.command, ...info.server.args].join(' '))
    setText(root.querySelector('[data-agents-via]'), info.server.via === 'desktop' ? 'The FormRec app on this computer, with its own Node.' : 'This Node and build, by absolute path (no FormRec app found).')
  }
  for (const c of info.clients) {
    setText(root.querySelector(`[data-settings-value="agents-${c.id}"]`), c.snippet)
    const badge = root.querySelector<HTMLElement>(`[data-agents-state="${c.id}"]`)
    if (badge) {
      setText(badge, stateText(c))
      if (badge.dataset.state !== c.state) badge.dataset.state = c.state
      if (badge.title !== c.config) badge.title = c.config
    }
    const button = root.querySelector<HTMLButtonElement>(`[data-agents-connect="${c.id}"]`)
    if (button) setText(button, c.state === 'connected' ? 'Reconnect' : 'Connect')
    if (c.http) paintHttpClient(root, c.id, c.http, c.found)
  }
  if (info.http) {
    setText(root.querySelector('[data-settings-value="agents-http-url"]'), info.http.url)
    setText(root.querySelector('[data-settings-value="agents-http-token"]'), info.http.token)
  }
  if (info.tools?.length) setText(root.querySelector('[data-settings-value="agents-tools"]'), info.tools.join(', '))
}

export async function refreshAgents(root: ParentNode = document): Promise<void> {
  try {
    paint(root, await api.json<AgentsInfo>('/api/agents', 'GET'))
  } catch {
    for (const badge of root.querySelectorAll('[data-agents-state]')) setText(badge, 'Not available')
  }
}

async function rotate(root: ParentNode, button: HTMLButtonElement): Promise<void> {
  const result = root.querySelector<HTMLElement>('[data-agents-result]')
  if (button.getAttribute('aria-busy') === 'true') return
  button.setAttribute('aria-busy', 'true')
  try {
    const done = await api.json<Pick<AgentsInfo, 'http' | 'clients'>>('/api/agents/mcp-token/rotate', 'POST', {})
    paint(root, done)
    if (result) {
      delete result.dataset.error
      setText(result, 'New MCP token. Agents using the old one are refused; Connect over HTTP again, or paste the new one.')
    }
  } catch (error) {
    if (result) {
      result.dataset.error = ''
      setText(result, (error as Error).message)
    }
  } finally {
    button.removeAttribute('aria-busy')
  }
}

async function connect(root: ParentNode, button: HTMLButtonElement): Promise<void> {
  const http = button.dataset.agentsConnectHttp
  const client = http ?? button.dataset.agentsConnect
  const result = root.querySelector<HTMLElement>('[data-agents-result]')
  if (!client || button.getAttribute('aria-busy') === 'true') return
  button.setAttribute('aria-busy', 'true')
  try {
    const done = await api.json<{ said: string[]; clients: AgentClient[] }>('/api/agents/install', 'POST', http ? { client, transport: 'http' } : { client })
    paint(root, done)
    // The lines after the client's name: what was written and where, the backup, a note to restart.
    if (result) {
      delete result.dataset.error
      setText(result, done.said.slice(1).map((l) => l.trim()).join('\n'))
    }
  } catch (error) {
    if (result) {
      result.dataset.error = ''
      setText(result, (error as Error).message)
    }
  } finally {
    button.removeAttribute('aria-busy')
  }
}

/** One delegated listener on the page; the buttons are static, so nothing is added or removed. */
export function wireAgents(root: Document = document): void {
  const page = root.querySelector('[data-settings-page="agents"]')
  if (!page) return
  page.addEventListener('click', (e) => {
    const target = e.target as HTMLElement
    const rotating = target.closest<HTMLButtonElement>('[data-agents-rotate]')
    if (rotating) return void rotate(page, rotating)
    const button = target.closest<HTMLButtonElement>('[data-agents-connect], [data-agents-connect-http]')
    if (button) void connect(page, button)
  })
}
