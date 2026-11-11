/**
 * Connecting agent clients to a relay's MCP endpoint (`formrec agents install --relay`, Settings, Agents, "Through the
 * relay"). The relay is an OAuth 2.1 resource (src/relay/oauth.ts), so the entries carry no token: the client discovers the
 * authorization server from the URL, registers itself and opens the browser for the person to sign in. The entry is named
 * `formrec-relay`, so it sits next to the local `formrec` entry. Each client's own documentation:
 *   Claude Code  https://code.claude.com/docs/en/mcp         `claude mcp add --transport http NAME URL`, then /mcp to sign in
 *   Codex        https://learn.chatgpt.com/docs/extend/mcp   [mcp_servers.NAME] url, then `codex mcp login NAME`
 *   Cursor       https://cursor.com/docs/context/mcp         mcpServers.NAME { url }, OAuth with dynamic client registration
 *   VS Code      https://code.visualstudio.com/docs/agents/reference/mcp-configuration   servers.NAME { type: "http", url }
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { backup, claudeJson, codexToml, cursorJson, quote, vscodeConfig, which, type Env, type HttpClientId } from './clients.js'

export const RELAY_NAME = 'formrec-relay'
const LABELS: Record<HttpClientId, string> = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor', vscode: 'VS Code' }

/** A relay's MCP URL from what a person typed: the relay's address (https, or http on this computer) or its /mcp URL. */
export function relayMcpUrl(input: string): string {
  let url: URL
  try {
    url = new URL(input.trim())
  } catch {
    throw new Error('the relay address is not a web address')
  }
  const local = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new Error('the relay address must start with https:// (http:// only for this computer)')
  return `${url.origin}${url.pathname.replace(/\/+$/, '') || '/mcp'}`
}

/** The JSON entry for Claude Code, Cursor and VS Code. */
export function relayEntry(id: Exclude<HttpClientId, 'codex'>, url: string): Record<string, unknown> {
  return id === 'cursor' ? { url } : { type: 'http', url }
}

export function relayCodexBlock(url: string): string {
  return `[mcp_servers.${RELAY_NAME}]\nurl = ${JSON.stringify(url)}\n`
}

/** What a person pastes to connect a client to the relay. */
export function relaySnippet(id: HttpClientId, url: string, platform: NodeJS.Platform = process.platform): string {
  switch (id) {
    case 'claude':
      return `claude mcp add --scope user --transport http ${RELAY_NAME} ${quote(url, platform)}`
    case 'codex':
      return `${relayCodexBlock(url).trimEnd()}\n# then: codex mcp login ${RELAY_NAME}`
    case 'vscode':
      return JSON.stringify({ servers: { [RELAY_NAME]: relayEntry('vscode', url) } }, null, 2)
    default:
      return JSON.stringify({ mcpServers: { [RELAY_NAME]: relayEntry('cursor', url) } }, null, 2)
  }
}

function readJson(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {}
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch {
    return {}
  }
}

const codexFindRelay = (text: string): RegExpExecArray | null => new RegExp(`^\\[mcp_servers\\.${RELAY_NAME}\\]\\n[\\s\\S]*?(?=^\\[|(?![\\s\\S]))`, 'm').exec(text)

function fileOf(id: HttpClientId, e: Env): { file: string; key: 'mcpServers' | 'servers' } {
  if (id === 'claude') return { file: claudeJson(e), key: 'mcpServers' }
  if (id === 'cursor') return { file: cursorJson(e), key: 'mcpServers' }
  return { file: vscodeConfig(e.home, e.platform, e.env), key: 'servers' }
}

/** Whether a client has the relay set up at this URL. */
export function relayState(id: HttpClientId, url: string, e: Env): 'connected' | 'different' | 'absent' {
  if (id === 'codex') {
    const file = codexToml(e)
    const have = existsSync(file) ? codexFindRelay(readFileSync(file, 'utf8'))?.[0] : undefined
    if (!have) return 'absent'
    return have.trim() === relayCodexBlock(url).trim() ? 'connected' : 'different'
  }
  const { file, key } = fileOf(id, e)
  const have = (readJson(file)[key] as Record<string, unknown> | undefined)?.[RELAY_NAME]
  if (have === undefined) return 'absent'
  return JSON.stringify(have) === JSON.stringify(relayEntry(id, url)) ? 'connected' : 'different'
}

const SIGN_IN: Record<HttpClientId, string> = {
  claude: 'in Claude Code run /mcp and choose formrec-relay to sign in',
  codex: `run: codex mcp login ${RELAY_NAME}`,
  cursor: 'Cursor asks you to sign in the first time it uses formrec-relay',
  vscode: 'VS Code asks you to sign in the first time it starts formrec-relay',
}

/** Set one client up for the relay. Returns what it did, one line each; no secret is written anywhere. */
export function installRelayClient(id: HttpClientId, o: { url: string; e: Env; dry?: boolean; claudeBin?: string | null }): string[] {
  const said: string[] = [`${LABELS[id]} (relay):`]
  const dry = o.dry === true
  const { e, url } = o
  if (id === 'claude') {
    const bin = o.claudeBin === undefined ? which('claude') : o.claudeBin ?? undefined
    if (!bin) said.push(`  the claude command is not installed here; once it is, run: ${relaySnippet('claude', url, e.platform)}`)
    else if (relayState('claude', url, e) === 'connected') said.push(`  MCP server ${RELAY_NAME} already set (user scope)`)
    else {
      said.push(`  claude mcp add --scope user --transport http ${RELAY_NAME} ${url}`)
      if (!dry) {
        const saved = backup(claudeJson(e))
        if (saved) said.push(`  backup ${saved}`)
        spawnSync(bin, ['mcp', 'remove', RELAY_NAME, '--scope', 'user'], { encoding: 'utf8', timeout: 10_000 })
        const add = spawnSync(bin, ['mcp', 'add', '--scope', 'user', '--transport', 'http', RELAY_NAME, url], { encoding: 'utf8', timeout: 15_000 })
        if (add.status !== 0) said.push(`  claude mcp add failed: ${(add.stderr || add.stdout || '').trim()}`)
      }
    }
  } else if (id === 'codex') {
    const file = codexToml(e)
    const block = relayCodexBlock(url)
    const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
    const found = codexFindRelay(text)
    if (found && found[0].trim() === block.trim()) said.push(`  MCP server ${RELAY_NAME} already in ${file}`)
    else {
      said.push(`  MCP server ${RELAY_NAME} -> ${file}`)
      if (!dry) {
        const saved = backup(file)
        if (saved) said.push(`  backup ${saved}`)
        mkdirSync(path.dirname(file), { recursive: true })
        const next = found
          ? `${text.slice(0, found.index)}${block}\n${text.slice(found.index + found[0].length)}`
          : `${text.trim() ? `${text.replace(/\n*$/, '')}\n\n` : ''}${block}`
        writeFileSync(file, next)
      }
    }
  } else {
    const { file, key } = fileOf(id, e)
    const data = readJson(file)
    const servers = (data[key] as Record<string, unknown> | undefined) ?? {}
    const entry = relayEntry(id, url)
    if (JSON.stringify(servers[RELAY_NAME]) === JSON.stringify(entry)) said.push(`  MCP server ${RELAY_NAME} already in ${file}`)
    else {
      said.push(`  MCP server ${RELAY_NAME} -> ${file}`)
      if (!dry) {
        const saved = backup(file)
        if (saved) said.push(`  backup ${saved}`)
        mkdirSync(path.dirname(file), { recursive: true })
        writeFileSync(file, `${JSON.stringify({ ...data, [key]: { ...servers, [RELAY_NAME]: entry } }, null, 2)}\n`)
      }
    }
  }
  said.push(`  ${SIGN_IN[id]}`)
  return said
}
