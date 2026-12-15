import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { which } from '../agents/clients.js'
import { launchArgv } from '../agents/win-launch.js'
import { agentPath, find, loginShell, shellPath, type Found, type How, type Spec } from './lookup.js'
import type { Launch } from './terminals.js'

/** Each program's official install line: `install` for macOS and Linux, `installWindows` (a PowerShell line) for Windows. */
export const PROGRAMS = {
  claude: { bin: 'claude', title: 'Claude Code', install: 'curl -fsSL https://claude.ai/install.sh | bash', installWindows: 'irm https://claude.ai/install.ps1 | iex',
    lookup: { names: ['claude'], home: ['.claude/local', '.claude/bin'], windows: ['home:.claude/local', 'home:.claude/bin', 'local:Programs/claude', 'roaming:Programs/claude'] } },
  codex: { bin: 'codex', title: 'Codex', install: 'npm install -g @openai/codex', installWindows: 'npm install -g @openai/codex',
    lookup: { names: ['codex'], windows: ['local:Programs/OpenAI/Codex/bin'], macFiles: ['Codex.app/Contents/Resources/codex', 'Codex.app/Contents/Resources/bin/codex'] } },
  cursor: { bin: 'cursor-agent', title: 'Cursor', install: 'curl https://cursor.com/install -fsS | bash', installWindows: "irm 'https://cursor.com/install?win32=true' | iex",
    lookup: { names: ['cursor-agent'], home: ['.local/share/cursor-agent/versions/*'], windows: ['local:cursor-agent'] } },
  antigravity: { bin: 'agy', title: 'Antigravity', install: 'curl -fsSL https://antigravity.google/cli/install.sh | bash', installWindows: 'irm https://antigravity.google/cli/install.ps1 | iex',
    lookup: { names: ['agy'] } },
  grok: { bin: 'grok', title: 'Grok Build', install: 'curl -fsSL https://x.ai/cli/install.sh | bash', installWindows: 'irm https://x.ai/cli/install.ps1 | iex',
    lookup: { names: ['grok'], home: ['.grok/bin'], windows: ['home:.grok/bin', 'local:Programs/grok'] } },
  opencode: { bin: 'opencode', title: 'OpenCode', install: 'curl -fsSL https://opencode.ai/install | bash', installWindows: 'npm install -g opencode-ai',
    lookup: { names: ['opencode'], home: ['.opencode/bin'], windows: ['home:.opencode/bin'] } },
  ollama: { bin: 'ollama', title: 'Ollama', install: 'curl -fsSL https://ollama.com/install.sh | sh', installWindows: 'irm https://ollama.com/install.ps1 | iex',
    lookup: { names: ['ollama'], windows: ['local:Programs/Ollama'], macFiles: ['Ollama.app/Contents/Resources/ollama'] } },
} as const satisfies Record<string, { bin: string; title: string; install: string; installWindows: string; lookup: Spec }>

export type ProgramKind = keyof typeof PROGRAMS
export const AGENT_TABS = ['codex', 'cursor', 'antigravity', 'grok', 'opencode', 'ollama'] as const

/** The Ollama provider's address and model from Settings, AI (CONTRACTS.md C2), for the dock's Ollama entry. */
export function ollamaSetting(dataDir: string): { base: string; model: string } {
  try {
    const s = JSON.parse(readFileSync(path.join(dataDir, 'ai', 'settings.json'), 'utf8')) as { providers?: { list?: { id?: unknown; base_url?: unknown; model?: unknown }[] } }
    const entry = s.providers?.list?.find((e) => e.id === 'ollama')
    const base = typeof entry?.base_url === 'string' && /^https?:\/\//.test(entry.base_url) ? entry.base_url : 'http://127.0.0.1:11434/v1'
    return { base: base.replace(/\/+$/, '').replace(/\/v1$/, ''), model: typeof entry?.model === 'string' ? entry.model : '' }
  } catch {
    return { base: 'http://127.0.0.1:11434', model: '' }
  }
}

/** Whether an Ollama server answers at the address (GET /api/tags), within a short wait. */
export async function ollamaAnswers(base: string): Promise<boolean> {
  try {
    return (await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(1500), redirect: 'error' })).ok
  } catch {
    return false
  }
}
export type AgentTab = (typeof AGENT_TABS)[number]
const SPECS: Spec[] = Object.values(PROGRAMS).map((p) => p.lookup)

/** The program's install line on this system, or '' when it has none. */
export function installLine(kind: ProgramKind, platform: NodeJS.Platform = process.platform): string {
  const p = PROGRAMS[kind]
  return platform === 'win32' ? p.installWindows : p.install
}

/**
 * The words that run the install line in a terminal tab: PowerShell on Windows (the line is a PowerShell line there, and
 * powershell.exe is a program, so cmd.exe never reads it), the login shell elsewhere. Empty when there is no line.
 */
export function installArgv(kind: ProgramKind, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
  const line = installLine(kind, platform)
  if (!line) return []
  if (platform === 'win32') return ['powershell.exe', '-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', line]
  return [loginShell(env, platform), '-l', '-c', line]
}

export interface ProgramStatus {
  installed: boolean; version: string | null; install: string; signedIn: boolean | null; title: string; said?: string; finding: 'runs' | 'missing'
  path?: string; how?: How; looked?: string[]
}

export const TAB_ENTRY = 'formrec_tab'
const VERSION_MS = 4000
const VERSION_KEEP_MS = 10 * 60 * 1000
const versions = new Map<string, { at: number; value: Promise<string | null> }>()

/**
 * A missing program has the person's shell asked again (an install may have changed its PATH), at most this often and
 * in the background, so the status route never waits on a slow shell twice; the next check (the window regaining
 * focus, the dock's menu) sees the new answer. The folders themselves are looked in afresh on every check.
 */
const FRESH_MS = 30_000
let freshAt = 0

/** Ask the person's shell for its PATH now, at the engine's start, so the dock's first question does not wait on it. */
export function warmLookup(): void {
  freshAt = Date.now()
  void shellPath().catch(() => undefined)
}

/** Where the program is (the engine's PATH, the known install folders, the person's shell PATH), and where it looked. */
export async function locateFound(kind: ProgramKind): Promise<Found> {
  const found = await find(PROGRAMS[kind].lookup)
  if (!found.file && Date.now() - freshAt >= FRESH_MS) {
    freshAt = Date.now()
    void shellPath({ fresh: true }).catch(() => undefined)
  }
  return found
}

/** The program's file. Asked to start one, so worth a wait: when it is missing the shell is asked again first. */
export async function locate(kind: ProgramKind): Promise<string | undefined> {
  const found = await find(PROGRAMS[kind].lookup)
  if (found.file) return found.file
  freshAt = Date.now()
  return (await find(PROGRAMS[kind].lookup, { fresh: true })).file
}

/** The environment of an agent program: childEnv with the PATH it needs to start (see lookup.ts `agentPath`). */
export async function agentEnv(file: string, extra: Record<string, string> = {}): Promise<Record<string, string>> {
  const env = childEnv(extra)
  const PATH = await agentPath(file, SPECS)
  if (process.platform === 'win32') for (const k of Object.keys(env)) if (k.toUpperCase() === 'PATH') delete env[k]
  return { ...env, PATH }
}

/** base with the PATH an agent program needs to start (see lookup.ts `agentPath`); for Settings, Agents' claude runs. */
export async function toolEnv(file: string | undefined, base: NodeJS.ProcessEnv = process.env): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...base }
  if (process.platform === 'win32') for (const k of Object.keys(env)) if (k.toUpperCase() === 'PATH') delete env[k]
  return { ...env, PATH: await agentPath(file, SPECS, { env: base }) }
}

function versionOf(file: string, env: Record<string, string>): Promise<string | null> {
  const known = versions.get(file)
  if (known && Date.now() - known.at < VERSION_KEEP_MS) return known.value
  const value = new Promise<string | null>((resolve) => {
    try {
      const launch = launchArgv(file, ['--version'], { platform: process.platform, env, which: (b) => which(b, env) })
      execFile(launch.command, launch.args, { env, timeout: VERSION_MS, windowsHide: true, windowsVerbatimArguments: launch.verbatim, encoding: 'utf8' }, (error, stdout) => {
        const line = String(stdout ?? '').trim().split('\n')[0] ?? ''
        const found = /\d+\.\d+(?:\.\d+)?(?:[-+.][0-9A-Za-z.-]+)?/.exec(line)?.[0]
        resolve(error && !found ? null : found ?? (line || null))
      })
    } catch {
      resolve(null)
    }
  })
  versions.set(file, { at: Date.now(), value })
  return value
}

export async function programStatus(kind: ProgramKind): Promise<ProgramStatus> {
  const p = PROGRAMS[kind]
  const found = await locateFound(kind)
  const file = found.file
  if (!file) {
    const said = `${p.title} was not found on this computer. Install it here with one click, or run the command below; it asks you to sign in the first time.`
    return { installed: false, version: null, install: installLine(kind), signedIn: null, title: p.title, said, finding: 'missing', looked: found.looked }
  }
  return { installed: true, version: await versionOf(file, await agentEnv(file)), install: '', signedIn: null, title: p.title, finding: 'runs', path: file, how: found.how }
}

export function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^FORMREC_(TOKEN|MCP_TOKEN|RELAY_)/.test(k)) env[k] = v
  env.TERM = 'xterm-256color'
  env.COLORTERM = 'truecolor'
  env.FORMREC_TERMINAL = '1'
  return { ...env, ...extra }
}

export function shellLaunch(): Launch {
  if (process.platform === 'win32') return { command: process.env.ComSpec ?? process.env.COMSPEC ?? 'cmd.exe', args: [] }
  return { command: process.env.SHELL || which('bash') || '/bin/sh', args: ['-l'] }
}

export function programLaunch(file: string, args: string[], env: Record<string, string> = process.env as Record<string, string>): Launch {
  const launch = launchArgv(file, args, { platform: process.platform, env, which: (b) => which(b, env) })
  return { command: launch.command, args: launch.verbatim ? launch.args.join(' ') : launch.args }
}

export function tabToken(): string {
  return randomBytes(32).toString('base64url')
}

function writePrivate(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const part = `${file}.part-${process.pid}`
  writeFileSync(part, text, { mode: 0o600 })
  chmodSync(part, 0o600)
  renameSync(part, file)
}

export function claudeConfig(folder: string, id: string, url: string, token: string): string {
  const file = path.join(folder, `${id}.mcp.json`)
  writePrivate(file, `${JSON.stringify({ mcpServers: { [TAB_ENTRY]: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2)}\n`)
  return file
}

export function removeFile(file: string): void {
  rmSync(file, { force: true })
}

function servers(file: string): { mcpServers: Record<string, unknown> } & Record<string, unknown> {
  let data: unknown = {}
  try {
    const text = readFileSync(file, 'utf8')
    data = text.trim() ? JSON.parse(text) : {}
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`${file} is not an MCP servers file FormREC can read, so it was left alone`)
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${file} is not an MCP servers file FormREC can read, so it was left alone`)
  const out = data as Record<string, unknown>
  const list = out.mcpServers ?? {}
  if (!list || typeof list !== 'object' || Array.isArray(list)) throw new Error(`${file} is not an MCP servers file FormREC can read, so it was left alone`)
  return { ...out, mcpServers: list as Record<string, unknown> }
}

export function writeTabEntry(folder: string, url: string, token: string): void {
  const file = path.join(folder, '.agents', 'mcp_config.json')
  const data = servers(file)
  data.mcpServers[TAB_ENTRY] = { serverUrl: url, headers: { Authorization: `Bearer ${token}` } }
  writePrivate(file, `${JSON.stringify(data, null, 2)}\n`)
}

/** Where a tab's program reads its MCP servers in its own working folder: Antigravity's file, or Claude Code's project format for Grok. */
const ENTRY_FILES = { antigravity: path.join('.agents', 'mcp_config.json'), grok: '.mcp.json' } as const
export type EntryKind = keyof typeof ENTRY_FILES
export const hasEntryFile = (kind: string): kind is EntryKind => kind in ENTRY_FILES

/** Grok Build reads a project's `.mcp.json` as Claude Code does: the tab entry is an http server with the tab's token. */
export function writeProjectEntry(folder: string, url: string, token: string): void {
  const file = path.join(folder, ENTRY_FILES.grok)
  const data = servers(file)
  data.mcpServers[TAB_ENTRY] = { type: 'http', url, headers: { Authorization: `Bearer ${token}` } }
  writePrivate(file, `${JSON.stringify(data, null, 2)}\n`)
}

export function removeTabEntry(folder: string, token: string, kind: EntryKind = 'antigravity'): void {
  const file = path.join(folder, ENTRY_FILES[kind])
  try {
    const data = servers(file)
    const entry = data.mcpServers[TAB_ENTRY] as { headers?: { Authorization?: string } } | undefined
    if (entry?.headers?.Authorization !== `Bearer ${token}`) return
    delete data.mcpServers[TAB_ENTRY]
    writePrivate(file, `${JSON.stringify(data, null, 2)}\n`)
  } catch {
    return
  }
}
