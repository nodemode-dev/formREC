import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { which } from '../agents/clients.js'
import { launchArgv } from '../agents/win-launch.js'
import type { Launch } from './terminals.js'

export const PROGRAMS = {
  claude: { bin: 'claude', title: 'Claude Code', install: 'npm install -g @anthropic-ai/claude-code' },
  codex: { bin: 'codex', title: 'Codex', install: 'npm install -g @openai/codex' },
  cursor: { bin: 'cursor-agent', title: 'Cursor', install: 'curl https://cursor.com/install -fsS | bash' },
  antigravity: { bin: 'agy', title: 'Antigravity', install: '' },
} as const

export type ProgramKind = keyof typeof PROGRAMS
export const AGENT_TABS = ['codex', 'cursor', 'antigravity'] as const
export type AgentTab = (typeof AGENT_TABS)[number]

export interface ProgramStatus { installed: boolean; version: string | null; install: string; signedIn: boolean | null; title: string; said?: string; finding: 'runs' | 'missing' }

export const TAB_ENTRY = 'formrec_tab'
const VERSION_MS = 4000
const VERSION_KEEP_MS = 10 * 60 * 1000
const versions = new Map<string, { at: number; value: Promise<string | null> }>()

export function locate(kind: ProgramKind, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return which(PROGRAMS[kind].bin, env)
}

function versionOf(file: string): Promise<string | null> {
  const known = versions.get(file)
  if (known && Date.now() - known.at < VERSION_KEEP_MS) return known.value
  const value = new Promise<string | null>((resolve) => {
    try {
      const launch = launchArgv(file, ['--version'], { platform: process.platform, env: process.env, which: (b) => which(b) })
      execFile(launch.command, launch.args, { timeout: VERSION_MS, windowsHide: true, windowsVerbatimArguments: launch.verbatim, encoding: 'utf8' }, (error, stdout) => {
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
  const file = locate(kind)
  if (!file) {
    const said = kind === 'antigravity'
      ? 'Antigravity was not found on this computer. Install it from antigravity.google, then open a new tab here.'
      : `${p.title} was not found on this computer. Install it with the command below, then sign in once in a terminal.`
    return { installed: false, version: null, install: p.install, signedIn: null, title: p.title, said, finding: 'missing' }
  }
  return { installed: true, version: await versionOf(file), install: '', signedIn: null, title: p.title, finding: 'runs' }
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

export function programLaunch(file: string, args: string[]): Launch {
  const launch = launchArgv(file, args, { platform: process.platform, env: process.env, which: (b) => which(b) })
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

export function removeTabEntry(folder: string, token: string): void {
  const file = path.join(folder, '.agents', 'mcp_config.json')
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
