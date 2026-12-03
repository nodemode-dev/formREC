/**
 * The agent clients FormRec connects to (Claude Code, Codex, Cursor, Claude Desktop, VS Code): what to run, the exact
 * text a person pastes, whether each one is set up, and the writers that set it up for the user account with a backup.
 * Shared by `formrec agents` (src/cli.ts), scripts/agents.mjs, and Settings > Agents (/api/agents in
 * src/features/agents). Standard library only.
 *
 * What runs: the installed FormRec app's own binary (`formrec-desktop mcp`, which works without Node on the PATH) when
 * it is on this computer, else this Node (process.execPath, an absolute path, so GUI clients started outside a shell
 * still find it) running this build's cli.js. A codebase is optional: name one only to let code anchors read it.
 */
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { LaunchRefused, runTool, type LaunchEnv } from './win-launch.js'

export const NAME = 'formrec'
export const SKILLS = ['formrec-harness', 'formrec-skillset'] as const
export const CLIENT_IDS = ['claude', 'codex', 'cursor', 'desktop', 'vscode'] as const
export type ClientId = (typeof CLIENT_IDS)[number]
export const DEFAULT_CLIENTS: readonly ClientId[] = ['claude', 'codex', 'cursor']

/** The FormRec checkout or install: the nearest folder above this file with FormRec's package.json. */
export function findRoot(from = path.dirname(fileURLToPath(import.meta.url))): string {
  let dir = from
  for (;;) {
    const pkg = path.join(dir, 'package.json')
    if (existsSync(pkg)) {
      try {
        if ((JSON.parse(readFileSync(pkg, 'utf8')) as { name?: string }).name === NAME) return dir
      } catch {
        // keep looking
      }
    }
    const up = path.dirname(dir)
    if (up === dir) return path.resolve(from, '..', '..')
    dir = up
  }
}

export const cliPath = (root: string): string => path.join(root, 'dist', 'src', 'cli.js')

export interface Env {
  home: string
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  /** File existence (tests pass their own). */
  exists?: (file: string) => boolean
  /**
   * The environment the claude command runs with, when it is not this process's (the app's Settings, Agents passes one
   * whose PATH holds the login shell's and the known install folders, src/dock/lookup.ts, so an npm-installed claude
   * finds node when the app was started from the Finder or the Dock). Default: this process's environment.
   */
  toolEnv?: NodeJS.ProcessEnv
}

/**
 * This user account. FORMREC_AGENTS_HOME stands in for the home folder (tests, a dry look at another account); it
 * also drops the variables that point configs elsewhere, so nothing is written outside it.
 */
export function currentEnv(env: NodeJS.ProcessEnv = process.env): Env {
  const sandbox = env.FORMREC_AGENTS_HOME
  if (!sandbox) return { home: env.HOME ?? os.homedir(), platform: process.platform, env }
  const { XDG_CONFIG_HOME: _x, APPDATA: _a, CODEX_HOME: _c, LOCALAPPDATA: _l, ...rest } = env
  return { home: sandbox, platform: process.platform, env: rest }
}

/** Where the FormRec app's binary is when the app is installed, first match wins; FORMREC_DESKTOP_BIN overrides. */
export function desktopCandidates({ home, platform, env }: Env): string[] {
  const list: string[] = []
  if (env.FORMREC_DESKTOP_BIN) list.push(env.FORMREC_DESKTOP_BIN)
  if (platform === 'darwin') {
    list.push('/Applications/FormREC.app/Contents/MacOS/formrec-desktop', path.join(home, 'Applications', 'FormREC.app', 'Contents', 'MacOS', 'formrec-desktop'))
  } else if (platform === 'win32') {
    const local = env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local')
    list.push(path.join(local, 'Programs', 'FormREC', 'formrec-desktop.exe'), path.join(local, 'FormREC', 'formrec-desktop.exe'))
    if (env.ProgramFiles) list.push(path.join(env.ProgramFiles, 'FormREC', 'formrec-desktop.exe'))
  } else {
    // The AppImage the app runs from (Tauri sets APPIMAGE), then the deb's and a user install.
    if (env.APPIMAGE && /formrec/i.test(path.basename(env.APPIMAGE))) list.push(env.APPIMAGE)
    list.push('/usr/bin/formrec-desktop', '/opt/FormREC/formrec-desktop', path.join(home, '.local', 'bin', 'formrec-desktop'))
  }
  return list
}

export function desktopBinary(e: Env): string | undefined {
  const exists = e.exists ?? existsSync
  return desktopCandidates(e).find((file) => exists(file))
}

export interface Entry {
  command: string
  args: string[]
  /** desktop: the installed app's binary; node: this build run by an absolute Node. */
  via: 'desktop' | 'node'
}

/** The server every client runs. */
export function serverEntry(opts: { root: string; codebase?: string; e?: Env; node?: string; preferDesktop?: boolean }): Entry {
  const tail = ['mcp', ...(opts.codebase ? ['--codebase', path.resolve(opts.codebase)] : [])]
  const bin = opts.preferDesktop === false ? undefined : desktopBinary(opts.e ?? currentEnv())
  if (bin) return { command: bin, args: tail, via: 'desktop' }
  return { command: opts.node ?? process.execPath, args: [cliPath(opts.root), ...tail], via: 'node' }
}

const plain = (entry: Entry) => ({ command: entry.command, args: entry.args })

/** A shell word, quoted only when it needs it (POSIX, or Windows cmd on win32). */
export function quote(word: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[A-Za-z0-9_./:=@%+-]+$/.test(word)) return word
  return platform === 'win32' ? `"${word.replace(/"/g, '""')}"` : `'${word.replace(/'/g, `'\\''`)}'`
}

export function claudeJson(e: Env): string {
  return path.join(e.home, '.claude.json')
}
export function codexToml(e: Env): string {
  return path.join(e.env.CODEX_HOME ?? path.join(e.home, '.codex'), 'config.toml')
}
export function cursorJson(e: Env): string {
  return path.join(e.home, '.cursor', 'mcp.json')
}
export function desktopConfig(home: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
  if (platform === 'win32') return path.join(env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json')
  return path.join(env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'Claude', 'claude_desktop_config.json')
}
/** VS Code's user mcp.json (servers.<name>, type stdio). */
export function vscodeConfig(home: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json')
  if (platform === 'win32') return path.join(env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'Code', 'User', 'mcp.json')
  return path.join(env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'Code', 'User', 'mcp.json')
}

export function codexBlock(entry: Entry): string {
  return `[mcp_servers.${NAME}]\ncommand = ${JSON.stringify(entry.command)}\nargs = [${entry.args.map((a) => JSON.stringify(a)).join(', ')}]\nstartup_timeout_sec = 60\ntool_timeout_sec = 1200\n`
}

/** What a person pastes, per client: a command (Claude Code) or a config block (the others). */
export function snippet(client: ClientId | 'any', entry: Entry, platform: NodeJS.Platform = process.platform): string {
  const line = [entry.command, ...entry.args].map((w) => quote(w, platform)).join(' ')
  switch (client) {
    case 'claude':
      return `claude mcp add --scope user ${NAME} -- ${line}`
    case 'codex':
      return codexBlock(entry).trimEnd()
    case 'vscode':
      return jsonBlock({ servers: { [NAME]: { type: 'stdio', ...plain(entry) } } })
    default:
      return jsonBlock({ mcpServers: { [NAME]: plain(entry) } })
  }
}

/** Indented JSON with each args array on one line, so a block has the same number of lines whatever it runs. */
function jsonBlock(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(/"args": \[\s*([\s\S]*?)\s*\]/g, (_, inner: string) => `"args": [${inner.split(/,\s*\n\s*/).join(', ')}]`)
}

export interface ClientInfo {
  id: ClientId
  name: string
  /** The file that holds the server entry. */
  config: string
  /** Whether this client seems to be on this computer. */
  found: boolean
  /** connected: the entry is the one FormRec would write; different: a formrec entry that runs something else. */
  state: 'connected' | 'different' | 'absent'
  snippet: string
  /** The same client over HTTP, when an endpoint was given and the client supports it (not Claude Desktop). */
  http?: { state: 'connected' | 'different' | 'absent'; snippet: string }
}

/** A command on the PATH, found by looking at the folders (no child process, so the server's event loop never waits). */
export function which(bin: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const exts = platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : ['']
  for (const dir of (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const file = path.join(dir, bin + ext)
      try {
        if (statSync(file).isFile()) return file
      } catch {
        // not here
      }
    }
  }
  return undefined
}

/**
 * Replace a user-scope entry with the claude command: remove `name`, then add with `addArgs`. Bounded, because Settings'
 * Connect runs this inside the server, which must never hang on a stuck claude command. Returns why the add failed.
 */
export function claudeReplace(bin: string, name: string, addArgs: string[], e: Env): string | undefined {
  const runEnv = e.toolEnv ?? e.env
  const le: LaunchEnv = { platform: e.platform, env: runEnv, exists: e.exists, which: (b) => which(b, runEnv, e.platform) }
  const own = e.toolEnv ? { env: e.toolEnv } : {}
  try {
    runTool(bin, ['mcp', 'remove', name, '--scope', 'user'], { encoding: 'utf8', timeout: 10_000, ...own }, le)
    const add = runTool(bin, ['mcp', 'add', ...addArgs], { encoding: 'utf8', timeout: 15_000, ...own }, le)
    return add.status === 0 ? undefined : (add.stderr || add.stdout || add.error?.message || '').trim()
  } catch (err) {
    if (err instanceof LaunchRefused) return err.message
    throw err
  }
}

function readJson(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {}
  const raw = readFileSync(file, 'utf8')
  if (!raw.trim()) return {}
  const data = JSON.parse(raw) as unknown
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${file} is not a JSON object`)
  return data as Record<string, unknown>
}

function jsonEntry(file: string, key: 'mcpServers' | 'servers'): unknown {
  try {
    return (readJson(file)[key] as Record<string, unknown> | undefined)?.[NAME]
  } catch {
    return undefined
  }
}

function codexEntry(file: string): string | undefined {
  if (!existsSync(file)) return undefined
  return codexFind(readFileSync(file, 'utf8'))?.[0]
}

function codexFind(text: string): RegExpExecArray | null {
  return new RegExp(`^\\[mcp_servers\\.${NAME}\\]\\n[\\s\\S]*?(?=^\\[|(?![\\s\\S]))`, 'm').exec(text)
}

const sameEntry = (have: unknown, entry: Entry): boolean => {
  if (!have || typeof have !== 'object') return false
  const h = have as { command?: unknown; args?: unknown }
  return h.command === entry.command && JSON.stringify(h.args) === JSON.stringify(entry.args)
}

function stateOf(have: unknown, entry: Entry): ClientInfo['state'] {
  if (have === undefined) return 'absent'
  return sameEntry(have, entry) ? 'connected' : 'different'
}

const NAMES: Record<ClientId, string> = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor', desktop: 'Claude Desktop', vscode: 'VS Code' }

/** Every client: where its config is, whether it is here, whether FormRec is set up in it, and the text to paste. */
export function clientStatus(entry: Entry, e: Env = currentEnv(), find: (bin: string) => string | undefined = which, ep?: HttpEndpoint): ClientInfo[] {
  const exists = e.exists ?? existsSync
  const dirOf = (file: string): boolean => exists(path.dirname(file))
  const rows: [ClientId, string, boolean, unknown][] = [
    ['claude', claudeJson(e), Boolean(find('claude')) || exists(path.join(e.home, '.claude')), jsonEntry(claudeJson(e), 'mcpServers')],
    ['codex', codexToml(e), Boolean(find('codex')) || dirOf(codexToml(e)), codexState(codexToml(e), entry)],
    ['cursor', cursorJson(e), dirOf(cursorJson(e)), jsonEntry(cursorJson(e), 'mcpServers')],
    ['desktop', desktopConfig(e.home, e.platform, e.env), dirOf(desktopConfig(e.home, e.platform, e.env)), jsonEntry(desktopConfig(e.home, e.platform, e.env), 'mcpServers')],
    ['vscode', vscodeConfig(e.home, e.platform, e.env), dirOf(vscodeConfig(e.home, e.platform, e.env)), jsonEntry(vscodeConfig(e.home, e.platform, e.env), 'servers')],
  ]
  return rows.map(([id, config, found, have]) => ({
    id,
    name: NAMES[id],
    config,
    found,
    state: id === 'codex' ? (have as ClientInfo['state']) : stateOf(have, entry),
    snippet: snippet(id, entry, e.platform),
    ...(ep && isHttpClient(id) ? { http: { state: httpState(id, ep, e), snippet: httpSnippet(id, ep, e.platform) } } : {}),
  }))
}

function codexState(file: string, entry: Entry): ClientInfo['state'] {
  const have = codexEntry(file)
  if (!have) return 'absent'
  return have.trim() === codexBlock(entry).trim() ? 'connected' : 'different'
}

/** Copy file aside as file.bak-<time> before changing it. */
export function backup(file: string, now: Date = new Date()): string | undefined {
  if (!existsSync(file)) return undefined
  const to = `${file}.bak-${now.toISOString().replace(/[:.]/g, '-')}`
  copyFileSync(file, to)
  return to
}

function writeJsonEntry(file: string, key: 'mcpServers' | 'servers', value: unknown, dry: boolean, said: string[]): void {
  const data = readJson(file)
  const servers = (data[key] as Record<string, unknown> | undefined) ?? {}
  if (JSON.stringify(servers[NAME]) === JSON.stringify(value)) {
    said.push(`  MCP server ${NAME} already in ${file}`)
    return
  }
  said.push(`  MCP server ${NAME} -> ${file}`)
  if (dry) return
  const saved = backup(file)
  if (saved) said.push(`  backup ${saved}`)
  data[key] = { ...servers, [NAME]: value }
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`)
}

function files(folder: string): Record<string, string> {
  const found: Record<string, string> = {}
  if (!existsSync(folder)) return found
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      if (statSync(full).isDirectory()) walk(full)
      else found[path.relative(folder, full)] = readFileSync(full).toString('base64')
    }
  }
  walk(folder)
  return found
}

export const sameTree = (a: string, b: string): boolean => JSON.stringify(files(a)) === JSON.stringify(files(b))

function copySkills(root: string, skillsDir: string, dry: boolean, said: string[]): void {
  for (const skill of SKILLS) {
    const from = path.join(root, '.claude', 'skills', skill)
    const to = path.join(skillsDir, skill)
    if (!existsSync(path.join(from, 'SKILL.md'))) {
      said.push(`  skill ${skill} is not in this install; get it from the FormREC repository (.claude/skills) or the Claude Code plugin`)
      continue
    }
    if (sameTree(from, to)) {
      said.push(`  skill already at ${to}`)
      continue
    }
    said.push(`  skill -> ${to}`)
    if (!dry) {
      rmSync(to, { recursive: true, force: true })
      mkdirSync(skillsDir, { recursive: true })
      cpSync(from, to, { recursive: true })
    }
  }
}

export interface InstallOptions {
  root: string
  entry: Entry
  e: Env
  dry?: boolean
  /** The claude command, or null when it is not installed (tests); default: found on the PATH. */
  claudeBin?: string | null
  /** Copy the skills too (default true). */
  skills?: boolean
}

/** Set one client up. Returns what it did, one line each. */
export function installClient(id: ClientId, o: InstallOptions): string[] {
  const said: string[] = [`${NAMES[id]}:`]
  const dry = o.dry === true
  const skills = o.skills !== false
  const { e, entry } = o
  if (id === 'claude') {
    const bin = o.claudeBin === undefined ? which('claude') : o.claudeBin ?? undefined
    const line = [entry.command, ...entry.args]
    if (!bin) {
      said.push(`  the claude command is not installed here; once it is, run: ${snippet('claude', entry, e.platform)}`)
    } else if (sameEntry(jsonEntry(claudeJson(e), 'mcpServers'), entry)) {
      said.push(`  MCP server ${NAME} already set (user scope)`)
    } else {
      said.push(`  claude mcp add --scope user ${NAME} -- ${line.join(' ')}`)
      if (!dry) {
        const saved = backup(claudeJson(e))
        if (saved) said.push(`  backup ${saved}`)
        const failed = claudeReplace(bin, NAME, ['--scope', 'user', NAME, '--', ...line], e)
        if (failed !== undefined) said.push(`  claude mcp add failed: ${failed}`)
      }
    }
    if (skills) copySkills(o.root, path.join(e.home, '.claude', 'skills'), dry, said)
  } else if (id === 'codex') {
    const file = codexToml(e)
    const block = codexBlock(entry)
    const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
    const found = codexFind(text)
    if (found && found[0].trim() === block.trim()) said.push(`  MCP server ${NAME} already in ${file}`)
    else {
      said.push(`  MCP server ${NAME} -> ${file}`)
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
    if (skills) copySkills(o.root, path.join(e.home, '.agents', 'skills'), dry, said)
  } else if (id === 'cursor') {
    writeJsonEntry(cursorJson(e), 'mcpServers', plain(entry), dry, said)
    if (skills) copySkills(o.root, path.join(e.home, '.agents', 'skills'), dry, said)
  } else if (id === 'desktop') {
    writeJsonEntry(desktopConfig(e.home, e.platform, e.env), 'mcpServers', plain(entry), dry, said)
    said.push('  restart Claude Desktop to load it')
  } else {
    writeJsonEntry(vscodeConfig(e.home, e.platform, e.env), 'servers', { type: 'stdio', ...plain(entry) }, dry, said)
  }
  return said
}

export function isClient(name: string): name is ClientId {
  return (CLIENT_IDS as readonly string[]).includes(name)
}

/**
 * The HTTP transport: clients that connect to a URL (the app's /mcp, or `formrec mcp --http`) with the MCP token in an
 * Authorization header. Claude Desktop is left out: its config file runs local programs only. Each client's own docs:
 *   Claude Code  https://code.claude.com/docs/en/mcp                      `claude mcp add --transport http NAME URL --header "..."`
 *   Codex        https://learn.chatgpt.com/docs/extend/mcp                 [mcp_servers.NAME] url, http_headers
 *   Cursor       https://cursor.com/docs/context/mcp                       mcpServers.NAME { url, headers }
 *   VS Code      https://code.visualstudio.com/docs/agents/reference/mcp-configuration   servers.NAME { type: "http", url, headers }
 * The entry keeps the name `formrec`, so a client has FormRec over stdio or over HTTP, never both at once.
 */
export const HTTP_CLIENT_IDS = ['claude', 'codex', 'cursor', 'vscode'] as const
export type HttpClientId = (typeof HTTP_CLIENT_IDS)[number]

export interface HttpEndpoint {
  url: string
  token: string
}

export function isHttpClient(name: string): name is HttpClientId {
  return (HTTP_CLIENT_IDS as readonly string[]).includes(name)
}

const bearer = (ep: HttpEndpoint): Record<string, string> => ({ Authorization: `Bearer ${ep.token}` })

/** The JSON entry a client keeps for the HTTP server (Claude Code, Cursor, VS Code). */
export function httpEntry(id: Exclude<HttpClientId, 'codex'>, ep: HttpEndpoint): Record<string, unknown> {
  if (id === 'cursor') return { url: ep.url, headers: bearer(ep) }
  return { type: 'http', url: ep.url, headers: bearer(ep) }
}

export function codexHttpBlock(ep: HttpEndpoint): string {
  return `[mcp_servers.${NAME}]\nurl = ${JSON.stringify(ep.url)}\nhttp_headers = { "Authorization" = ${JSON.stringify(`Bearer ${ep.token}`)} }\nstartup_timeout_sec = 60\ntool_timeout_sec = 1200\n`
}

/** What a person pastes to connect over HTTP. */
export function httpSnippet(id: HttpClientId, ep: HttpEndpoint, platform: NodeJS.Platform = process.platform): string {
  switch (id) {
    case 'claude':
      return `claude mcp add --scope user --transport http ${NAME} ${quote(ep.url, platform)} --header ${quote(`Authorization: Bearer ${ep.token}`, platform)}`
    case 'codex':
      return codexHttpBlock(ep).trimEnd()
    case 'vscode':
      return jsonBlock({ servers: { [NAME]: httpEntry('vscode', ep) } })
    default:
      return jsonBlock({ mcpServers: { [NAME]: httpEntry('cursor', ep) } })
  }
}

/** Whether a client has FormRec set up over HTTP at this endpoint with this token. */
export function httpState(id: HttpClientId, ep: HttpEndpoint, e: Env = currentEnv()): ClientInfo['state'] {
  const same = (have: unknown, want: unknown): ClientInfo['state'] =>
    have === undefined ? 'absent' : JSON.stringify(have) === JSON.stringify(want) ? 'connected' : 'different'
  switch (id) {
    case 'claude':
      return same(jsonEntry(claudeJson(e), 'mcpServers'), httpEntry('claude', ep))
    case 'cursor':
      return same(jsonEntry(cursorJson(e), 'mcpServers'), httpEntry('cursor', ep))
    case 'vscode':
      return same(jsonEntry(vscodeConfig(e.home, e.platform, e.env), 'servers'), httpEntry('vscode', ep))
    default: {
      const have = codexEntry(codexToml(e))
      if (!have) return 'absent'
      return have.trim() === codexHttpBlock(ep).trim() ? 'connected' : 'different'
    }
  }
}

/** A file that now holds the MCP token: readable by this user only. */
function keepPrivate(file: string, dry: boolean): void {
  if (!dry && existsSync(file)) chmodSync(file, 0o600)
}

/** Set one client up over HTTP, replacing a `formrec` entry of either transport. Returns what it did, one line each. */
export function installHttpClient(id: HttpClientId, o: { ep: HttpEndpoint; e: Env; dry?: boolean; claudeBin?: string | null }): string[] {
  const said: string[] = [`${NAMES[id]} (HTTP):`]
  const dry = o.dry === true
  const { e, ep } = o
  if (id === 'claude') {
    const bin = o.claudeBin === undefined ? which('claude') : o.claudeBin ?? undefined
    if (!bin) said.push(`  the claude command is not installed here; once it is, run: ${httpSnippet('claude', ep, e.platform)}`)
    else if (httpState('claude', ep, e) === 'connected') said.push(`  MCP server ${NAME} already set over HTTP (user scope)`)
    else {
      said.push(`  claude mcp add --scope user --transport http ${NAME} ${ep.url} --header "Authorization: Bearer <MCP token>"`)
      if (!dry) {
        const saved = backup(claudeJson(e))
        if (saved) said.push(`  backup ${saved}`)
        const failed = claudeReplace(bin, NAME, ['--scope', 'user', '--transport', 'http', NAME, ep.url, '--header', `Authorization: Bearer ${ep.token}`], e)
        if (failed !== undefined) said.push(`  claude mcp add failed: ${failed}`)
      }
    }
  } else if (id === 'codex') {
    const file = codexToml(e)
    const block = codexHttpBlock(ep)
    const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
    const found = codexFind(text)
    if (found && found[0].trim() === block.trim()) said.push(`  MCP server ${NAME} already in ${file}`)
    else {
      said.push(`  MCP server ${NAME} (HTTP) -> ${file}`)
      if (!dry) {
        const saved = backup(file)
        if (saved) said.push(`  backup ${saved}`)
        mkdirSync(path.dirname(file), { recursive: true })
        const next = found
          ? `${text.slice(0, found.index)}${block}\n${text.slice(found.index + found[0].length)}`
          : `${text.trim() ? `${text.replace(/\n*$/, '')}\n\n` : ''}${block}`
        writeFileSync(file, next)
        keepPrivate(file, dry)
      }
    }
  } else {
    const file = id === 'cursor' ? cursorJson(e) : vscodeConfig(e.home, e.platform, e.env)
    writeJsonEntry(file, id === 'cursor' ? 'mcpServers' : 'servers', httpEntry(id, ep), dry, said)
    keepPrivate(file, dry)
  }
  return said
}
