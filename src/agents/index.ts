/**
 * `formrec agents install|status|sync`: the one implementation behind the CLI (src/cli.ts), scripts/agents.mjs
 * (`npm run agents`, `agents:sync`, `agents:check`) and the desktop app (`formrec-desktop cli agents ...`).
 */
import { existsSync } from 'node:fs'
import {
  CLIENT_IDS,
  DEFAULT_CLIENTS,
  cliPath,
  clientStatus,
  currentEnv,
  findRoot,
  HTTP_CLIENT_IDS,
  installClient,
  installHttpClient,
  isClient,
  isHttpClient,
  serverEntry,
  type Env,
} from './clients.js'
import { installRelayClient, relayMcpUrl } from './relay-clients.js'
import { sync } from './sync.js'

export * from './clients.js'
export * from './relay-clients.js'
export * from './sync.js'

export const AGENTS_USAGE = `formrec agents: connect Claude Code, Codex, Cursor, Claude Desktop and VS Code to FormREC.

  formrec agents install [claude|codex|cursor|desktop|vscode ...] [--codebase DIR] [--node] [--dry-run]
                    write the formrec MCP server into each client for this user account (Claude Code, Codex and
                    Cursor by default), with a backup of every file changed, and copy the skills. It runs the
                    installed FormREC app (formrec-desktop mcp) when there is one, else this Node and build
                    (--node forces that). --codebase lets code anchors read that folder; any website records without.
  formrec agents install [claude|codex|cursor|vscode ...] --http [--url URL] [--dry-run]
                    connect over Streamable HTTP instead: the endpoint (default http://127.0.0.1:8775/mcp, from
                    formrec mcp --http; the app's is http://127.0.0.1:8770/mcp) and the MCP token go into the
                    client's settings (Claude Desktop cannot; it runs local programs only)
  formrec agents install [claude|codex|cursor|vscode ...] --relay [--url https://your-relay] [--dry-run]
                    connect to the relay's MCP endpoint (recordings shared with the person who signs in, and, for
                    the owner, this computer through the bridge) as formrec-relay; the connected relay by default.
                    No token is written: the client opens a browser to sign in (OAuth 2.1 with PKCE)
  formrec agents status       each client: here or not, connected or not, and the text to paste by hand
  formrec agents sync [--check]
                    in a checkout: regenerate the tool references from the live server, mirror .claude/skills to
                    .agents/skills and check the skills and the plugin; --check changes nothing and exits 1 on drift`

export interface AgentsOptions {
  root?: string
  e?: Env
  log?: (line: string) => void
  claudeBin?: string | null
}

/** Runs one agents command; returns the exit code. */
export async function runAgents(argv: readonly string[], o: AgentsOptions = {}): Promise<number> {
  const [action, ...rest] = argv
  const log = o.log ?? ((line: string) => process.stdout.write(`${line}\n`))
  const root = o.root ?? findRoot()
  const e = o.e ?? currentEnv()
  const at = rest.indexOf('--codebase')
  const codebase = at >= 0 ? rest[at + 1] : undefined
  const entry = serverEntry({ root, codebase, e, preferDesktop: !rest.includes('--node') })
  if (!action || action === 'help' || action === '--help' || action === '-h') {
    log(AGENTS_USAGE)
    return 0
  }
  if (action === 'sync') return sync(root, rest.includes('--check'), log)
  if (action === 'status') {
    log(`server: ${entry.via === 'desktop' ? `the FormREC app, ${entry.command}` : existsSync(cliPath(root)) ? `${cliPath(root)} (Node ${process.version})` : 'not built (npm run build)'}`)
    for (const c of clientStatus(entry, e)) log(`${c.id}: ${c.found ? 'found' : 'not found'}, ${c.state === 'connected' ? 'connected' : c.state === 'different' ? 'formrec set to something else' : 'not connected'} (${c.config})`)
    if (rest.includes('--snippets')) for (const c of clientStatus(entry, e)) log(`\n${c.name}:\n${c.snippet}`)
    return 0
  }
  if (action === 'install') {
    const urlAt = rest.indexOf('--url')
    const named = rest.filter((a, i) => !a.startsWith('--') && !(at >= 0 && i === at + 1) && !(urlAt >= 0 && i === urlAt + 1))
    const unknown = named.filter((n) => !isClient(n))
    if (unknown.length) {
      log(`unknown client ${unknown.join(', ')} (${CLIENT_IDS.join(', ')})`)
      return 2
    }
    if (rest.includes('--relay')) {
      const bad = named.filter((n) => !isHttpClient(n))
      if (bad.length) {
        log(`${bad.join(', ')} cannot connect to a relay (${HTTP_CLIENT_IDS.join(', ')} can)`)
        return 2
      }
      let given = urlAt >= 0 ? rest[urlAt + 1] : undefined
      if (!given) {
        const { readConnection } = await import('../features/relay/state.js')
        const { loadConfig } = await import('../store/config.js')
        given = (await readConnection(loadConfig().dataDir))?.url
      }
      if (!given) {
        log('no relay is connected here: connect one in Settings, Relay, or pass --url https://your-relay')
        return 2
      }
      let url: string
      try {
        url = relayMcpUrl(given)
      } catch (error) {
        log((error as Error).message)
        return 2
      }
      for (const id of named.length ? named.filter(isHttpClient) : HTTP_CLIENT_IDS) {
        for (const line of installRelayClient(id, { url, e, dry: rest.includes('--dry-run'), claudeBin: o.claudeBin })) log(line)
      }
      return 0
    }
    if (rest.includes('--http')) {
      const bad = named.filter((n) => !isHttpClient(n))
      if (bad.length) {
        log(`${bad.join(', ')} cannot connect over HTTP (${HTTP_CLIENT_IDS.join(', ')} can)`)
        return 2
      }
      const { mcpToken } = await import('../mcp/token.js')
      const { loadConfig } = await import('../store/config.js')
      const { DEFAULT_MCP_PORT, MCP_PATH } = await import('../mcp/http.js')
      const ep = { url: (urlAt >= 0 ? rest[urlAt + 1] : undefined) ?? `http://127.0.0.1:${DEFAULT_MCP_PORT}${MCP_PATH}`, token: await mcpToken(loadConfig().dataDir) }
      for (const id of named.length ? named.filter(isHttpClient) : HTTP_CLIENT_IDS.filter((c) => DEFAULT_CLIENTS.includes(c))) {
        for (const line of installHttpClient(id, { ep, e, dry: rest.includes('--dry-run'), claudeBin: o.claudeBin })) log(line)
      }
      return 0
    }
    if (entry.via === 'node' && !existsSync(cliPath(root))) log('note: dist/src/cli.js is not built yet; run npm run build before a client starts the server')
    for (const id of named.length ? named.filter(isClient) : DEFAULT_CLIENTS) {
      for (const line of installClient(id, { root, entry, e, dry: rest.includes('--dry-run'), claudeBin: o.claudeBin })) log(line)
    }
    return 0
  }
  log(`agents: unknown action ${action}\n${AGENTS_USAGE}`)
  return 2
}
