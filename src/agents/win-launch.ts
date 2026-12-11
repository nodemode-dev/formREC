/**
 * How an agent client's command (the `claude` CLI and the like) is started. On Windows such a command is often an npm
 * `.cmd` shim, which Node cannot start without cmd.exe, and cmd.exe reads its line again (the shim passes `%*` on), so
 * quoting does not keep an argument literal. The shim is therefore resolved to the program it wraps (a Node script or
 * an .exe) and that runs with a plain argument list. Only when a shim cannot be resolved does cmd.exe run it, and then
 * every argument must be free of the characters cmd.exe treats specially; anything else is refused. When the program's
 * path and another word both have a space (C:\Users\Jane Doe\...), each such word that names a file or folder is given
 * by its short (8.3) name, which has none, as the family's finder 1.2.0 does.
 */
import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

/** The launch was refused: the command would go through cmd.exe with an argument it cannot keep literal. */
export class LaunchRefused extends Error {}

export interface LaunchEnv {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  exists?: (file: string) => boolean
  /** A shim's text, or undefined when it cannot be read. */
  read?: (file: string) => string | undefined
  /** A command on the PATH. */
  which?: (bin: string) => string | undefined
  /** The short (8.3) name of an existing file or folder, or the path unchanged. */
  short?: (file: string) => string
}

export interface Launch {
  command: string
  args: string[]
  /** True only for cmd.exe, whose line is passed as written. */
  verbatim: boolean
}

/** What cmd.exe reads as syntax even inside quotes, plus the quote itself and control characters. */
const CMD_SPECIAL = /[&|<>^()!%"\x00-\x1f\x7f]/
/** The same set for the program's own path, where parentheses are allowed (Program Files (x86)) inside its quotes. */
const CMD_SPECIAL_PATH = /[&|<>^!%"\x00-\x1f\x7f]/
const SHIM_EXT = /\.(cmd|bat)$/i
const SCRIPT_EXT = /\.(c|m)?js$/i
const SPACED = /[ \t]/
const win = path.win32

/**
 * The short (8.3) name Windows keeps for an existing file or folder, asked of cmd.exe's `for` (`%~sI`); the path
 * unchanged elsewhere, when it does not exist, when the volume keeps no short names, or when the answer still has a space.
 * Only paths cmdLaunch already allows reach it, so they hold none of the characters cmd.exe reads as syntax.
 */
export function shortName(file: string, env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform !== 'win32' || !existsSync(file) || CMD_SPECIAL.test(file)) return file
  try {
    const r = spawnSync(env.ComSpec ?? env.COMSPEC ?? 'cmd.exe', ['/d', '/s', '/c', `"for %I in ("${file}") do @echo %~sI"`], { encoding: 'utf8', timeout: 3000, windowsHide: true, windowsVerbatimArguments: true })
    const out = String(r.stdout ?? '').trim().split(/\r?\n/).pop() ?? ''
    return out && !SPACED.test(out) && win.isAbsolute(out) ? out : file
  } catch {
    return file
  }
}

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

/** The program an npm-style shim runs: the last quoted path under the shim's folder on the line that passes `%*`. */
export function shimTarget(text: string, shimDir: string): string | undefined {
  const line = text.split(/\r?\n/).reverse().find((l) => l.includes('%*'))
  if (!line) return undefined
  const quoted = [...line.matchAll(/"([^"]*)"/g)].map((m) => m[1] ?? '').filter((q) => /%~?dp0%?/i.test(q) && !/%_prog%/i.test(q))
  const last = quoted.at(-1)
  if (!last) return undefined
  const target = win.normalize(last.replace(/%~dp0|%dp0%/gi, `${shimDir}\\`))
  const rel = win.relative(shimDir, target)
  if (!rel || rel.startsWith('..') || win.isAbsolute(rel)) return undefined
  return target
}

function viaShim(bin: string, args: string[], le: LaunchEnv): Launch | undefined {
  const exists = le.exists ?? existsSync
  const dir = win.dirname(bin)
  const text = (le.read ?? readText)(bin)
  const target = text === undefined ? undefined : shimTarget(text, dir)
  if (!target || !exists(target)) return undefined
  if (/\.exe$/i.test(target)) return { command: target, args, verbatim: false }
  if (!SCRIPT_EXT.test(target)) return undefined
  const local = win.join(dir, 'node.exe')
  const node = exists(local) ? local : le.which?.('node')
  return node ? { command: node, args: [target, ...args], verbatim: false } : undefined
}

/** The cmd.exe line for a shim that could not be resolved, refusing any argument cmd.exe would read as syntax. */
export function cmdLaunch(bin: string, args: string[], env: NodeJS.ProcessEnv, short: (file: string) => string = (f) => shortName(f, env)): Launch {
  if (CMD_SPECIAL_PATH.test(bin)) throw new LaunchRefused(`${bin} cannot be started through cmd.exe: its path holds a character cmd.exe treats specially`)
  args.forEach((arg, i) => {
    if (CMD_SPECIAL.test(arg)) {
      throw new LaunchRefused(
        `argument ${i + 1} for ${win.basename(bin)} holds a character cmd.exe treats specially (& | < > ^ ( ) ! % " or a control character), so it is not passed; pass long text through stdin or a file if the tool supports it`,
      )
    }
  })
  const words = SPACED.test(bin) && args.some((a) => SPACED.test(a)) ? [bin, ...args].map((w) => (SPACED.test(w) ? short(w) : w)) : [bin, ...args]
  const line = words.map((w) => `"${w}"`).join(' ')
  return { command: env.ComSpec ?? env.COMSPEC ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true }
}

/** The program and argument list that start `bin` with `args` on this platform. Throws LaunchRefused. */
export function launchArgv(bin: string, args: string[], le: LaunchEnv): Launch {
  if (le.platform !== 'win32' || !SHIM_EXT.test(bin)) return { command: bin, args, verbatim: false }
  return viaShim(bin, args, le) ?? cmdLaunch(bin, args, le.env, le.short)
}

/** spawnSync through launchArgv. Throws LaunchRefused. */
export function runTool(bin: string, args: string[], options: SpawnSyncOptionsWithStringEncoding, le: LaunchEnv): SpawnSyncReturns<string> {
  const launch = launchArgv(bin, args, le)
  return spawnSync(launch.command, launch.args, { ...options, windowsVerbatimArguments: launch.verbatim })
}
