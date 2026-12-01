/**
 * The agents feature's client side: Settings > Agents (static in index.html, so it exists before the first paint).
 * This fills each client's text, state and the tool list from GET /api/agents, in place (text and attributes only,
 * in blocks whose size is fixed by agents.css and by the text having the same number of lines), and answers the
 * Connect buttons with POST /api/agents/install. settings.ts calls refreshAgents when the dialog opens.
 */
import { api } from '../api.js'
import { commands } from './registry.js'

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

export interface RelayAgents {
  connected: boolean
  url?: string
  bridgeUrl?: string
  owner?: boolean
  clients: { id: string; state: AgentClient['state']; snippet: string }[]
}

export interface AgentsInfo {
  server: { command: string; args: string[]; via: 'desktop' | 'node' }
  clients: AgentClient[]
  tools: string[]
  /** This server's MCP endpoint and token. */
  http: { url: string; token: string }
  /** The connected relay's MCP endpoint, for agents that sign in with OAuth. */
  relay?: RelayAgents
}

export type BridgeScope = 'all' | 'no-destructive' | 'read-only'

/** The deny list as typed: names separated by commas or spaces, each once. */
export function parseDeny(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).filter(Boolean))]
}

/** What the deny note says under the field: nothing, or the names that are not tools (a typo would offer the tool it meant to hide). */
export function denyNote(unknown: readonly string[]): string {
  return unknown.length === 0 ? '' : `Not a tool name: ${unknown.join(', ')}`
}

/** GET /api/relay/remote: the bridge switch and the agents connected through the relay. */
export interface RemoteInfo {
  connected: boolean
  owner: boolean
  bridgeUrl?: string
  settings: { bridge: boolean; ownerEmail: string; scope: BridgeScope; deny: string[] }
  /** Names in the deny list that no tool has. */
  unknownDeny: string[]
  bridge: { running: boolean; online?: boolean; lastCallAt?: string; lastError?: { at: string; message: string } }
  agents: { grantId: string; clientName: string; email: string; scope: string[]; createdAt: string; lastUsedAt?: string }[]
  relayError?: string
}

/** The six slots in Settings for connected agents; more are counted in the last one. */
export const AGENT_SLOTS = 6

/** What a connected agent's row says under its name. */
export function agentDetail(a: RemoteInfo['agents'][number]): string {
  const used = a.lastUsedAt ? `, last used ${a.lastUsedAt.slice(0, 10)}` : ''
  return `${a.email}, ${a.scope.map((s) => s.replace('formrec.', '')).join(' ')}, connected ${a.createdAt.slice(0, 10)}${used}`
}

/** What the bridge note says: off, waiting for the relay, or whether the computer is reaching the relay now. */
export function bridgeNote(r: Pick<RemoteInfo, 'connected' | 'owner' | 'settings' | 'bridge' | 'relayError'>): string {
  if (!r.connected) return 'Connect a relay in Settings, Relay first.'
  if (!r.owner) return 'Only the computer that owns the relay can turn this on.'
  if (!r.settings.bridge) return 'Off. Nothing on this computer can be reached through the relay.'
  if (r.relayError) return `On, but the relay could not be asked: ${r.relayError}`
  return r.bridge.online ? 'On. This computer is connected to the relay and answers your signed-in agent.' : 'On. Waiting for this computer to reach the relay.'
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

function paintRelay(root: ParentNode, relay: RelayAgents): void {
  setText(root.querySelector('[data-settings-value="agents-relay-url"]'), relay.url ?? 'Not connected')
  setText(root.querySelector('[data-agents-relay-note]'), relay.connected ? 'Agents sign in here with OAuth; no token is stored in their settings.' : 'Connect a relay in Settings, Relay first.')
  for (const c of relay.clients) {
    setText(root.querySelector(`[data-settings-value="agents-relay-${c.id}"]`), c.snippet)
    const badge = root.querySelector<HTMLElement>(`[data-agents-relay-state="${c.id}"]`)
    if (badge) {
      setText(badge, STATE_TEXT[c.state])
      if (badge.dataset.state !== c.state) badge.dataset.state = c.state
    }
    const button = root.querySelector<HTMLButtonElement>(`[data-agents-connect-relay="${c.id}"]`)
    if (button) {
      setText(button, c.state === 'connected' ? 'Reconnect' : 'Connect')
      button.disabled = !relay.connected
    }
  }
}

function paintRemote(root: ParentNode, remote: RemoteInfo): void {
  const select = root.querySelector<HTMLSelectElement>('[data-agents-bridge]')
  if (select) {
    const want = remote.settings.bridge ? 'on' : 'off'
    if (select.value !== want) select.value = want
    select.disabled = !remote.connected || !remote.owner
  }
  const email = root.querySelector<HTMLInputElement>('[data-agents-owner-email]')
  if (email && document.activeElement !== email && email.value !== remote.settings.ownerEmail) email.value = remote.settings.ownerEmail
  if (email) email.disabled = !remote.connected || !remote.owner
  const scope = root.querySelector<HTMLSelectElement>('[data-agents-scope]')
  if (scope) {
    if (scope.value !== remote.settings.scope) scope.value = remote.settings.scope
    scope.disabled = !remote.connected || !remote.owner
  }
  const deny = root.querySelector<HTMLInputElement>('[data-agents-deny]')
  if (deny) {
    const text = remote.settings.deny.join(', ')
    if (document.activeElement !== deny && deny.value !== text) deny.value = text
    deny.disabled = !remote.connected || !remote.owner
  }
  setText(root.querySelector('[data-agents-deny-note]'), denyNote(remote.unknownDeny))
  const save = root.querySelector<HTMLButtonElement>('[data-agents-bridge-save]')
  if (save) save.disabled = !remote.connected || !remote.owner
  setText(root.querySelector('[data-agents-bridge-note]'), bridgeNote(remote))
  const rows = [...root.querySelectorAll<HTMLElement>('[data-agents-remote-row]')]
  rows.forEach((row, i) => {
    const agent = remote.agents[i]
    const last = i === AGENT_SLOTS - 1 && remote.agents.length > AGENT_SLOTS
    const button = row.querySelector<HTMLButtonElement>('[data-agents-revoke]')
    const shown = Boolean(agent) || (i === 0 && remote.agents.length === 0)
    if (shown !== !row.hasAttribute('data-empty')) row.toggleAttribute('data-empty', !shown)
    setText(row.querySelector('[data-agents-remote-name]'), agent ? agent.clientName : i === 0 ? 'No agents connected' : '')
    setText(row.querySelector('[data-agents-remote-detail]'), agent ? `${agentDetail(agent)}${last ? ` (and ${remote.agents.length - AGENT_SLOTS} more; revoke one to see the rest)` : ''}` : i === 0 ? 'Agents that sign in through the relay appear here.' : '')
    if (agent) row.dataset.agentsGrant = agent.grantId
    else delete row.dataset.agentsGrant
    if (button) button.disabled = !agent
  })
}

function paint(root: ParentNode, info: Pick<AgentsInfo, 'clients'> & Partial<AgentsInfo>): void {
  if (info.relay) paintRelay(root, info.relay)
  if (info.server) {
    setText(root.querySelector('[data-settings-value="agents-server"]'), [info.server.command, ...info.server.args].join(' '))
    setText(root.querySelector('[data-agents-via]'), info.server.via === 'desktop' ? 'The FormREC app on this computer, with its own Node.' : 'This Node and build, by absolute path (no FormREC app found).')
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
  try {
    paintRemote(root, await api.json<RemoteInfo>('/api/relay/remote', 'GET'))
  } catch {
    setText(root.querySelector('[data-agents-bridge-note]'), 'The relay settings are not available.')
  }
}

function report(root: ParentNode, error?: Error, text?: string): void {
  const result = root.querySelector<HTMLElement>('[data-agents-result]')
  if (!result) return
  if (error) result.dataset.error = ''
  else delete result.dataset.error
  setText(result, error ? error.message : text ?? '')
}

async function saveBridge(root: ParentNode, button: HTMLElement): Promise<void> {
  if (button.getAttribute('aria-busy') === 'true') return
  button.setAttribute('aria-busy', 'true')
  const select = root.querySelector<HTMLSelectElement>('[data-agents-bridge]')
  const email = root.querySelector<HTMLInputElement>('[data-agents-owner-email]')
  try {
    const scope = root.querySelector<HTMLSelectElement>('[data-agents-scope]')
    const deny = root.querySelector<HTMLInputElement>('[data-agents-deny]')
    const done = await api.json<RemoteInfo>('/api/relay/remote/bridge', 'PUT', { bridge: select?.value === 'on', ownerEmail: email?.value.trim() ?? '', scope: scope?.value ?? 'all', deny: parseDeny(deny?.value ?? '') })
    paintRemote(root, done)
    report(root, undefined, done.settings.bridge ? `The bridge is on. Add ${done.bridgeUrl ?? 'the relay\'s /mcp/bridge address'} to an agent as an MCP server and sign in as ${done.settings.ownerEmail}.` : 'The bridge is off.')
  } catch (error) {
    report(root, error as Error)
    void refreshAgents(root)
  } finally {
    button.removeAttribute('aria-busy')
  }
}

async function revoke(root: ParentNode, button: HTMLButtonElement): Promise<void> {
  const grant = button.closest<HTMLElement>('[data-agents-remote-row]')?.dataset.agentsGrant
  if (!grant || button.getAttribute('aria-busy') === 'true') return
  button.setAttribute('aria-busy', 'true')
  try {
    paintRemote(root, await api.json<RemoteInfo>(`/api/relay/remote/clients/${encodeURIComponent(grant)}`, 'DELETE'))
    report(root, undefined, 'Revoked. That agent can no longer use the relay; its tokens stopped working at once.')
  } catch (error) {
    report(root, error as Error)
  } finally {
    button.removeAttribute('aria-busy')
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

/** POST /api/agents/player-links/rotate: every player link given so far stops working. */
export function rotatePlayerLinks(): Promise<{ rotated: boolean }> {
  return api.json<{ rotated: boolean }>('/api/agents/player-links/rotate', 'POST', {})
}

async function rotateLinks(root: ParentNode, button: HTMLButtonElement): Promise<void> {
  const result = root.querySelector<HTMLElement>('[data-agents-result]')
  if (button.getAttribute('aria-busy') === 'true') return
  button.setAttribute('aria-busy', 'true')
  try {
    await rotatePlayerLinks()
    if (result) {
      delete result.dataset.error
      setText(result, 'Player links replaced. Every player link given so far stops working; agents give new ones in their next answers.')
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
  const relay = button.dataset.agentsConnectRelay
  const client = http ?? relay ?? button.dataset.agentsConnect
  const result = root.querySelector<HTMLElement>('[data-agents-result]')
  if (!client || button.getAttribute('aria-busy') === 'true') return
  button.setAttribute('aria-busy', 'true')
  try {
    const done = await api.json<{ said: string[]; clients: AgentClient[]; relay?: RelayAgents }>('/api/agents/install', 'POST', http ? { client, transport: 'http' } : relay ? { client, transport: 'relay' } : { client })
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
    const links = target.closest<HTMLButtonElement>('[data-agents-rotate-player-links]')
    if (links) return void rotateLinks(page, links)
    const saving = target.closest<HTMLElement>('[data-agents-bridge-save]')
    if (saving) return void saveBridge(page, saving)
    const revoking = target.closest<HTMLButtonElement>('[data-agents-revoke]')
    if (revoking) return void revoke(page, revoking)
    const button = target.closest<HTMLButtonElement>('[data-agents-connect], [data-agents-connect-http], [data-agents-connect-relay]')
    if (button) void connect(page, button)
  })
}

// On demand from the window (the desktop menu and the extension run commands by id): the same route Settings calls.
commands.add({ id: 'agents.rotate-player-links', label: 'Replace player links', run: async () => { await rotatePlayerLinks() } })
