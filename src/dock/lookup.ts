/**
 * Where an agent program (Claude Code, Codex, Cursor's agent, Antigravity, Grok) is, the Form family's way: the engine's PATH,
 * then the known install folders, then the person's own shell PATH, asked once and kept. A port of the family's
 * `agent_lookup.py` 1.2.0 (FormDeck and FormVis, `backend/app/services/agent_lookup.py`) to the engine's TypeScript.
 *
 * The reason: an app started from the Finder, the Dock, the Start menu or a desktop launcher gets the system's short
 * PATH (launchd's /usr/bin:/bin:/usr/sbin:/sbin on macOS), not the one a terminal has, so a bare PATH search reports
 * programs installed by Homebrew, npm, a version manager or into the home folder as missing. The same PATH is what a
 * program needs when it starts: an npm-installed `claude` is a `#!/usr/bin/env node` script, so `agentPath` puts the
 * program's own folder, the shell's PATH and the known folders in front of the engine's own.
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { which } from '../agents/clients.js'

export const LOOKUP_VERSION = '1.2.0'
const MARK = '__FORM_AGENT_LOOKUP__'
/** How long the person's shell may take to say its PATH (a slow .zshrc is common; the answer is kept). */
export const SHELL_MS = 5000
/** An empty answer is asked again after this long, so a fix to the person's shell files is picked up. */
const RETRY_MS = 60_000

export type How = 'path' | 'folder' | 'shell'
export const HOW: Record<How, string> = { path: "the engine's PATH", folder: 'a known install folder', shell: "your shell's PATH" }

export interface Spec {
  names: readonly string[]
  /** Folders under the home folder on macOS and Linux; a * stands for version folders, newest first. */
  home?: readonly string[]
  /** Folders on Windows as local:, roaming: or home: and a path. */
  windows?: readonly string[]
  /** Files inside an application bundle in /Applications or ~/Applications (macOS). */
  macFiles?: readonly string[]
}

export interface Found { file?: string; how?: How; looked: string[] }

export interface LookupOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  home?: string
}

let shellAnswer: { path: string[]; note: string; at: number } | undefined
let shellAsking: Promise<{ path: string[]; note: string }> | undefined

/** Forget the shell's answer (tests, and a refresh that must ask again). */
export function forgetShell(): void {
  shellAnswer = undefined
  shellAsking = undefined
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

function versionKey(name: string): number[] {
  const n = name.match(/\d+/g)?.map(Number) ?? []
  return n.length ? n : [0]
}

function newestFirst(a: string, b: string): number {
  const x = versionKey(a)
  const y = versionKey(b)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (y[i] ?? 0) - (x[i] ?? 0)
    if (d) return d
  }
  return 0
}

/** The version folders under base, newest first, each with tail joined. */
function versions(base: string, tail = ''): string[] {
  let names: string[]
  try {
    names = readdirSync(base).filter((n) => isDir(path.join(base, n)))
  } catch {
    return []
  }
  return names.sort(newestFirst).map((n) => (tail ? path.join(base, n, tail) : path.join(base, n)))
}

/** npm's global prefix from ~/.npmrc (`prefix=`), which a person sets instead of the variable. */
function npmrcPrefix(home: string): string | undefined {
  try {
    const line = readFileSync(path.join(home, '.npmrc'), 'utf8').split(/\r?\n/).find((l) => /^\s*prefix\s*=/.test(l))
    const value = line?.split('=').slice(1).join('=').trim().replace(/^["']|["']$/g, '')
    return value ? value.replace(/^~(?=$|[\\/])/, home) : undefined
  } catch {
    return undefined
  }
}

export function systemFolders(platform: NodeJS.Platform): string[] {
  if (platform === 'win32') return []
  if (platform === 'darwin') return ['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin']
  return ['/usr/local/bin', '/usr/bin', '/snap/bin', '/home/linuxbrew/.linuxbrew/bin']
}

/** The known install folders for a program on this system, in the family's order, whether or not they exist. */
export function folders(spec: Spec, o: LookupOptions = {}): string[] {
  const env = o.env ?? process.env
  const platform = o.platform ?? process.platform
  const home = o.home ?? os.homedir()
  const win = platform === 'win32'
  const p = win ? path.win32 : path.posix
  const out: string[] = []
  const prefix = env.NPM_CONFIG_PREFIX || env.npm_config_prefix || npmrcPrefix(home)
  if (prefix) out.push(win ? prefix : p.join(prefix, 'bin'))
  for (const [key, tail] of [['PNPM_HOME', ''], ['VOLTA_HOME', 'bin'], ['BUN_INSTALL', 'bin'], ['NVM_SYMLINK', '']] as const) {
    const value = env[key]
    if (value) out.push(tail ? p.join(value, tail) : value)
  }
  if (win) {
    const roots: Record<string, string> = { home, roaming: env.APPDATA || p.join(home, 'AppData', 'Roaming'), local: env.LOCALAPPDATA || p.join(home, 'AppData', 'Local') }
    out.push(p.join(home, '.local', 'bin'), p.join(roots.roaming!, 'npm'), p.join(roots.local!, 'npm'), p.join(roots.local!, 'pnpm'), p.join(roots.local!, 'Volta', 'bin'),
      p.join(home, '.bun', 'bin'), p.join(home, '.volta', 'bin'))
    for (const place of spec.windows ?? []) {
      const [root, ...rest] = place.split(':')
      out.push(p.join(roots[root!] ?? home, ...rest.join(':').split('/')))
    }
    return [...new Set(out)]
  }
  out.push(p.join(home, '.local', 'bin'), p.join(home, '.npm-global', 'bin'), p.join(home, '.bun', 'bin'), p.join(home, '.volta', 'bin'), p.join(home, '.local', 'share', 'pnpm'))
  if (platform === 'darwin') out.push(p.join(home, 'Library', 'pnpm'))
  out.push(...versions(p.join(home, '.nvm', 'versions', 'node'), 'bin'))
  out.push(...versions(p.join(home, '.local', 'share', 'fnm', 'node-versions'), 'installation/bin'))
  out.push(...versions(p.join(home, 'Library', 'Application Support', 'fnm', 'node-versions'), 'installation/bin'))
  out.push(...versions(p.join(home, '.asdf', 'installs', 'nodejs'), 'bin'))
  out.push(...versions(p.join(home, '.local', 'share', 'mise', 'installs', 'node'), 'bin'))
  out.push(p.join(home, '.asdf', 'shims'), p.join(home, '.local', 'share', 'mise', 'shims'))
  for (const place of spec.home ?? []) {
    const [base, tail] = place.split('*')
    if (tail !== undefined) out.push(...versions(p.join(home, base!), tail.replace(/^\//, '')))
    else out.push(p.join(home, place))
  }
  out.push(...systemFolders(platform))
  return [...new Set(out)]
}

/** The shell the person logs in with: $SHELL, else zsh on macOS, else bash or sh. */
export function loginShell(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.SHELL) return env.SHELL
  if (platform === 'darwin' && existsSync('/bin/zsh')) return '/bin/zsh'
  return which('bash', env, platform) ?? '/bin/sh'
}

/**
 * Ask a shell for its PATH: started in its own session with no terminal (so an interactive start cannot stop on the
 * terminal), stdin closed, killed with its whole group at the deadline. The PATH is read between two markers, so
 * whatever the shell's start files print around it is ignored.
 */
export function askShell(shell: string, flags: string[], env: NodeJS.ProcessEnv, ms: number): Promise<string[] | null> {
  const script = path.basename(shell) === 'fish' ? `printf '%s%s%s' ${MARK} (string join : $PATH) ${MARK}` : `printf "%s%s%s" ${MARK} "$PATH" ${MARK}`
  return new Promise((resolve) => {
    let out = ''
    let done = false
    const finish = (value: string[] | null): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(value)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(shell, [...flags, '-c', script], { env, stdio: ['ignore', 'pipe', 'ignore'], detached: true, windowsHide: true })
    } catch {
      resolve(null)
      return
    }
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
      finish(null)
    }, ms)
    timer.unref()
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => { if (out.length < 1_000_000) out += chunk })
    child.on('error', () => finish(null))
    child.on('close', () => {
      const hit = new RegExp(`${MARK}([\\s\\S]*?)${MARK}`).exec(out)
      const parts = hit ? hit[1]!.split(':').filter(Boolean) : []
      finish(parts.length ? parts : null)
    })
    child.unref()
  })
}

function expandWin(text: string, env: NodeJS.ProcessEnv): string {
  return text.replace(/%([^%]+)%/g, (whole, name: string) => {
    const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase())
    return key ? env[key] ?? whole : whole
  })
}

/** The user and system Path values in the registry (Windows), as a newly opened terminal would have them. */
function registryPath(env: NodeJS.ProcessEnv, ms: number): Promise<string[]> {
  const keys = ['HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment']
  return Promise.all(keys.map((key) => new Promise<string[]>((resolve) => {
    try {
      execFile('reg', ['query', key, '/v', 'Path'], { timeout: ms, windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
        const line = String(stdout ?? '').split(/\r?\n/).find((l) => /^\s*Path\s+REG_/i.test(l))
        const value = line?.replace(/^\s*Path\s+REG_\w+\s+/i, '') ?? ''
        resolve(error && !value ? [] : expandWin(value, env).split(';').map((s) => s.trim()).filter(Boolean))
      })
    } catch {
      resolve([])
    }
  }))).then((both) => [...new Set(both.flat())])
}

/**
 * The person's own PATH: on macOS and Linux what their login, interactive shell ends up with (login only when the
 * interactive start gives nothing), on Windows the Path values in the registry. Asked once and kept; an empty answer is
 * asked again after a minute (in the background: the kept answer is returned meanwhile, so a shell that hangs costs
 * its wait once, not on every question), or at once with fresh. Callers at the same time share one question.
 */
export function shellPath(o: LookupOptions & { fresh?: boolean; ms?: number } = {}): Promise<{ path: string[]; note: string }> {
  const env = o.env ?? process.env
  const platform = o.platform ?? process.platform
  const ms = o.ms ?? SHELL_MS
  if (shellAnswer && !o.fresh) {
    const kept = { path: [...shellAnswer.path], note: shellAnswer.note }
    if (!shellAnswer.path.length && Date.now() - shellAnswer.at >= RETRY_MS && !shellAsking) void shellPath({ ...o, fresh: true })
    return Promise.resolve(kept)
  }
  if (shellAsking) return shellAsking
  const asking = (async (): Promise<{ path: string[]; note: string }> => {
    if (platform === 'win32') {
      const found = await registryPath(env, ms)
      return { path: found, note: found.length ? 'the Path values in the registry' : 'the Path values in the registry (none could be read)' }
    }
    const shell = loginShell(env, platform)
    const name = path.basename(shell)
    const seconds = `${ms / 1000} s`
    const first = await askShell(shell, ['-l', '-i'], env, ms)
    if (first) return { path: first, note: `your shell (${name}, login and interactive)` }
    const second = await askShell(shell, ['-l'], env, ms)
    if (second) return { path: second, note: `your shell (${name}, login only: the interactive start gave no PATH within ${seconds})` }
    return { path: [], note: `your shell (${name} gave no PATH within ${seconds})` }
  })()
  shellAsking = asking
  void asking.then((answer) => {
    if (shellAsking === asking) {
      shellAnswer = { ...answer, at: Date.now() }
      shellAsking = undefined
    }
  })
  return asking
}

function short(p: string, home: string): string {
  return home && home !== path.sep && (p === home || p.startsWith(home + path.sep)) ? `~${p.slice(home.length)}` : p
}

function onPath(names: readonly string[], dirs: string[], env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  if (!dirs.length) return undefined
  const delimiter = platform === 'win32' ? ';' : ':'
  for (const name of names) {
    const hit = which(name, { ...env, PATH: dirs.join(delimiter), Path: undefined }, platform)
    if (hit) return hit
  }
  return undefined
}

function appFile(spec: Spec, home: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'darwin') return undefined
  for (const apps of ['/Applications', path.join(home, 'Applications')]) {
    for (const inside of spec.macFiles ?? []) {
      const file = path.join(apps, ...inside.split('/'))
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
 * Where the program is, in the family's order: the engine's PATH, the known install folders, then the person's shell
 * PATH. `looked` records where it was not, so a not-found message can say so.
 */
export async function find(spec: Spec, o: LookupOptions & { fresh?: boolean } = {}): Promise<Found> {
  const env = o.env ?? process.env
  const platform = o.platform ?? process.platform
  const home = o.home ?? os.homedir()
  const looked: string[] = []
  const enginePath = env.PATH ?? env.Path ?? ''
  const delimiter = platform === 'win32' ? ';' : ':'
  const fromPath = onPath(spec.names, enginePath.split(delimiter).filter(Boolean), env, platform)
  if (fromPath) return { file: fromPath, how: 'path', looked }
  looked.push(`PATH (${enginePath || 'empty'})`)
  const known = folders(spec, { env, platform, home })
  const fromFolder = onPath(spec.names, known, env, platform) ?? appFile(spec, home, platform)
  if (fromFolder) return { file: fromFolder, how: 'folder', looked }
  looked.push(known.map((f) => short(f, home)).join(', '))
  const shell = await shellPath({ env, platform, fresh: o.fresh })
  const fromShell = onPath(spec.names, shell.path, env, platform)
  if (fromShell) return { file: fromShell, how: 'shell', looked }
  looked.push(shell.note)
  return { looked }
}

/**
 * The PATH an agent program starts with (and its `--version` check): its own folder first (so a node script finds the
 * node beside it), the person's shell PATH, the known folders that exist for every program, then the engine's PATH.
 */
export async function agentPath(file: string | undefined, specs: readonly Spec[], o: LookupOptions = {}): Promise<string> {
  const env = o.env ?? process.env
  const platform = o.platform ?? process.platform
  const delimiter = platform === 'win32' ? ';' : ':'
  const shell = await shellPath({ env, platform })
  const known = specs.flatMap((spec) => folders(spec, { env, platform, home: o.home })).filter(isDir)
  const own = file ? [(platform === 'win32' ? path.win32 : path.posix).dirname(file)] : []
  const parts = [...own, ...shell.path, ...known, ...(env.PATH ?? env.Path ?? '').split(delimiter)]
  return [...new Set(parts.filter(Boolean))].join(delimiter)
}
