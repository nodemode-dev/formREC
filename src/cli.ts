#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { ownWords, parseArgs, type Args } from './args.js'
import { loadConfig } from './store/config.js'
import { useSecretFiles } from './store/secret-files.js'
import { linkPort } from './store/server-file.js'
import { Library } from './store/library.js'
import { loadToken } from './server/token.js'
import { startServe, type Serving } from './serve.js'
import { checkLine, serveMcp } from './mcp/server.js'
import { DEFAULT_MCP_PORT, serveMcpHttp } from './mcp/http.js'
import { rotateMcpToken } from './mcp/token.js'
import { keyLinks } from './mcp/player-links.js'
import { rotatePlayerLinks } from './server/player-link.js'
import { listTool, recordTool, validateTool } from './mcp/tools.js'
import { version } from './version.js'
import { allowedRoots } from './anchors/codebase.js'
import { activeDataDir } from './features/workspace/profiles.js'

const HELP = `FormREC ${version()}: record any app, website or your whole screen, with camera, microphone and guests,
or have an agent record a walkthrough of any website over MCP.

  formrec serve [--codebase DIR] [--repo-url URL] [--guest-port N] [--open] [--desktop]
                                                           the studio, library and player
                                                           (--desktop: for the FormREC app; prints one JSON line,
                                                           opens no browser, stops when standard input closes)
  formrec record WALKTHROUGH.json [--headed] [--no-redact] [--base-url URL] [--codebase DIR]
                                                           play a walkthrough of any website headless and save it
                                                           (--no-redact: do not cover secrets on the page)
  formrec check WALKTHROUGH.json [--recording ID] [--base-url URL] [--json]
                                                           replay a walkthrough headless without video and compare each
                                                           step with its last recording: same, changed or broken
                                                           (exit status 1 when any step is not the same)
  formrec rerecord ID [--steps a,b | --all]                  make a new version of a recording, keeping the old one: the
                                                           steps the last check found changed or broken (or the ones
                                                           named, or --all) are recorded again and spliced in
  formrec variants WALKTHROUGH.json --values FILE [--recording ID] [--headed]
                                                           record the walkthrough once for each set of values in a JSON
                                                           or CSV file (its {{variables}}), one recording each, linked
                                                           to the source (at most 50; --recording ID uses the walkthrough
                                                           kept with that recording instead of a file)
  formrec login URL [--name NAME]                          sign in to a site in a window and save the signed-in
                                                           state NAME for walkthroughs ("auth": {"state": NAME})
  formrec validate WALKTHROUGH.json [--codebase DIR]         check the steps (and code anchors, when there are any)
  formrec list                                               saved recordings
  formrec url                                                the player's address with its token (the running
                                                           server's, the desktop app's first; else FORMREC_PORT)
  formrec url --rotate-player-links                          make every player link given so far stop working (links
                                                           in tool answers open one recording's player only)
  formrec run mcp [--codebase DIR]                         MCP server on stdio, for Claude Code, Codex, Cursor...
                                                           (formrec mcp and --mcp are the same)
  formrec run mcp --check                                  its name, version and tool count, as one JSON line
  formrec mcp --http [--port 8775] [--host 127.0.0.1] [--json-response]
                                                           the same tools over Streamable HTTP at /mcp, with a bearer
                                                           token (<data>/mcp/token); --rotate-token makes a new one
  formrec agents install|status|sync                         connect agent clients (formrec agents help)
  formrec relay [--port N] [--data DIR] [--public-url URL]   run a relay: your share links on the internet, from a
                                                           server you own (docs/relay.md); prints a single-use
                                                           enrollment code on first start
  formrec relay enroll [--data DIR]                          make a new enrollment code (24 hours)
  formrec version | help

Settings: FORMREC_DATA (default ~/formrec), FORMREC_PORT (default 8770), FORMREC_TOKEN,
FORMREC_CODEBASES (folders optional code anchors may be read from; default: --codebase, else the current folder).
Relay: FORMREC_RELAY_DATA (default ~/formrec-relay), PORT (default 8780), FORMREC_RELAY_URL, FORMREC_RELAY_SEAL_KEY,
FORMREC_RELAY_TRUST_PROXY=1.`

function stringFlag(args: Args, name: string): string | undefined {
  const value = args.flags[name]
  return typeof value === 'string' ? value : undefined
}

function print(value: unknown): void {
  process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`)
}

/**
 * The player's address for links: the running server this data folder published (the desktop app's first, checked
 * live with the token; see store/server-file.ts), else FORMREC_PORT. Always 127.0.0.1. It carries no run token: a
 * recording's link gets its player key from `keyed` (MCP answers get theirs in buildServer).
 */
async function playerBase(): Promise<string> {
  const config = loadConfig()
  const token = await loadToken(config.dataDir)
  const port = await linkPort(config.dataDir, token, config.port)
  return `http://${config.host}:${port}/`
}

/** The app's own address with the run's token, for `formrec url`: the person running the command opens the whole app. */
async function appUrl(): Promise<string> {
  const config = loadConfig()
  return `${await playerBase()}?token=${await loadToken(config.dataDir)}`
}

/** A tool's JSON with its player links keyed, as an MCP answer's are (mcp/player-links.ts). */
async function keyed<T>(value: T): Promise<T> {
  return keyLinks(value, await playerBase().catch(() => undefined), loadConfig().dataDir)
}

async function serve(args: Args): Promise<void> {
  const config = loadConfig()
  // The app opens the active library profile (Settings, Profiles) unless FORMREC_DATA names a folder.
  if (process.env.FORMREC_DATA === undefined) config.dataDir = await activeDataDir(config.dataDir)
  const root = typeof args.flags.codebase === 'string' ? args.flags.codebase : undefined
  const repoUrl = typeof args.flags['repo-url'] === 'string' ? args.flags['repo-url'] : undefined
  const guestPort = stringFlag(args, 'guest-port')
  const desktop = args.flags.desktop === true
  // The host (src/serve.ts) opens the app, says where this server is (so `formrec url` and the MCP tools' links open
  // it; removed again on a clean stop) and switches workspaces live: the app closes and the other profile opens on the
  // same port.
  const serving = await startServe({
    dataDir: config.dataDir,
    host: config.host,
    port: config.port,
    desktop,
    app: { codebase: root ? { root, repoUrl } : undefined, guestPort: guestPort === undefined ? undefined : Number(guestPort) },
  })
  if (desktop) return desktopReady(serving)
  print(`formrec ready ${serving.url}`)
  if (args.flags.open) execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [serving.url], () => undefined)
  let stopping = false
  const stop = (): void => {
    if (stopping) return
    stopping = true
    serving.close().finally(() => process.exit(0))
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}

/**
 * Desktop mode, for the FormRec app's Tauri shell: one JSON line on standard output that the shell reads (the window
 * address with its token, the port, and whether the headless recorder's browser is on this computer), no browser
 * opened, and the server stops when standard input closes, so it never outlives the app, even one that crashed.
 */
function desktopReady(serving: Serving): void {
  process.stdout.write(
    `${JSON.stringify({ formrec: 'desktop', version: version(), url: serving.url, port: serving.port, data: serving.dataDir, recorderBrowser: recorderBrowserReady() })}\n`,
  )
  let stopping = false
  const stop = (): void => {
    if (stopping) return
    stopping = true
    serving.close().finally(() => process.exit(0))
  }
  process.stdin.on('end', stop)
  process.stdin.on('error', stop)
  process.stdin.resume()
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}

/** Whether Playwright's headless Chromium (what `formrec record` launches) is already downloaded, without loading Playwright. */
function recorderBrowserReady(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const require = createRequire(import.meta.url)
    const browsers = JSON.parse(readFileSync(path.join(path.dirname(require.resolve('playwright-core/package.json')), 'browsers.json'), 'utf8')) as {
      browsers: { name: string; revision: string }[]
    }
    const revision = browsers.browsers.find((b) => b.name === 'chromium-headless-shell')?.revision
    const home = os.homedir()
    const root = env.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== '0'
      ? env.PLAYWRIGHT_BROWSERS_PATH
      : process.platform === 'darwin'
        ? path.join(home, 'Library', 'Caches', 'ms-playwright')
        : process.platform === 'win32'
          ? path.join(env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'), 'ms-playwright')
          : path.join(env.XDG_CACHE_HOME ?? path.join(home, '.cache'), 'ms-playwright')
    return revision !== undefined && existsSync(path.join(root, `chromium_headless_shell-${revision}`))
  } catch {
    return false
  }
}

/** `formrec mcp --http`: MCP over Streamable HTTP on its own loopback port, until stopped. */
async function serveHttp(args: Args, roots: readonly string[]): Promise<void> {
  const config = loadConfig()
  const port = stringFlag(args, 'port') === undefined ? DEFAULT_MCP_PORT : Number(stringFlag(args, 'port'))
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('--port must be a port number')
  const host = stringFlag(args, 'host') ?? '127.0.0.1'
  const library = new Library(config.dataDir)
  const http = await serveMcpHttp({
    deps: { library, playerBase, allowedRoots: roots },
    version: version(),
    dataDir: config.dataDir,
    port,
    host,
    jsonResponse: args.flags['json-response'] === true,
  })
  print(`formrec mcp ready ${http.url}`)
  print(`Authorization: Bearer ${http.token}`)
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) process.stderr.write(`formrec: ${host} is not loopback: the endpoint is plain HTTP, put TLS in front of it\n`)
  const stop = (): void => void http.close().finally(() => process.exit(0))
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}

async function main(argv: readonly string[]): Promise<void> {
  const args = parseArgs(argv)
  const library = (): Library => new Library(loadConfig().dataDir)
  const file = args.positional[0]
  const codebase = stringFlag(args, 'codebase')
  const roots = allowedRoots(codebase ? [codebase] : [])
  if (args.command !== 'relay') useSecretFiles()
  switch (args.command) {
    case 'serve':
      return serve(args)
    case 'record':
      if (!file) throw new Error('formrec record needs a walkthrough file')
      // The person named this file on the command line, so its folder may be read even when formrec runs from the
      // home folder (where no codebase is allowed by default): a walkthrough of a website needs no codebase.
      return print(await keyed(await recordTool({ library: library(), playerBase: await playerBase(), allowedRoots: roots.length > 0 ? roots : [path.dirname(path.resolve(file))] }, { file, headed: args.flags.headed === true, baseUrl: stringFlag(args, 'base-url'), ...(args.flags['no-redact'] === true ? { autoRedact: false } : {}) })))
    case 'check': {
      if (!file) throw new Error('formrec check needs a walkthrough file')
      const { checkTool } = await import('./wtdiff/tools.js')
      const report = await keyed(await checkTool({ library: library(), playerBase: await playerBase().catch(() => undefined), allowedRoots: roots.length > 0 ? roots : [path.dirname(path.resolve(file))] }, { file, recording: stringFlag(args, 'recording'), baseUrl: stringFlag(args, 'base-url') }))
      const { text, ...json } = report
      print(args.flags.json === true ? json : text)
      process.exitCode = report.status === 'fresh' ? 0 : 1
      return
    }
    case 'rerecord': {
      if (!file) throw new Error('formrec rerecord needs a recording id (formrec list)')
      const { rerecordTool } = await import('./wtdiff/tools.js')
      const named = stringFlag(args, 'steps')
      const done = await rerecordTool({ library: library(), playerBase: await playerBase().catch(() => undefined), allowedRoots: roots.length > 0 ? roots : undefined }, { recording: file, steps: args.flags.all === true ? 'all' : named ? named.split(',').map((s) => s.trim()).filter(Boolean) : undefined })
      return print(await keyed({ id: done.recording.id, version: done.version, rerecorded: done.steps, kept: done.kept, durationMs: done.recording.durationMs, chapters: done.recording.chapters.length, player: done.player }))
    }
    case 'variants': {
      const recording = stringFlag(args, 'recording')
      const valuesFile = stringFlag(args, 'values')
      if (!file && !recording) throw new Error('formrec variants needs a walkthrough file (or --recording ID)')
      if (!valuesFile) throw new Error('formrec variants needs --values FILE (JSON or CSV)')
      const { variantsTool } = await import('./variants/tools.js')
      // The person named these files on the command line, so their folders may be read (as for record).
      const named = [file, valuesFile].filter((f): f is string => Boolean(f)).map((f) => path.dirname(path.resolve(f)))
      const done = await variantsTool(
        { library: library(), playerBase: await playerBase().catch(() => undefined), allowedRoots: roots.length > 0 ? roots : [...new Set(named)] },
        { file: file || undefined, recording, valuesFile, headed: args.flags.headed === true },
        { onProgress: (p) => { if (p.state === 'start') process.stderr.write(`formrec: variant ${p.index + 1} of ${p.total}: ${p.title}\n`) } },
      )
      print(await keyed(done))
      process.exitCode = done.cancelled || done.results.some((r) => !r.ok) ? 1 : 0
      return
    }
    case 'login': {
      if (!file) throw new Error('formrec login needs the address of the sign-in page')
      const { loginFlow, enterPressed } = await import('./runner/login.js')
      const name = stringFlag(args, 'name') ?? new URL(file).hostname.replace(/^www\./, '').replace(/[^a-z0-9]+/gi, '-').toLowerCase().slice(0, 64)
      process.stderr.write(`formrec: sign in in the window that opens, then close it (or press Enter here) to save "${name}".\n`)
      return print(await loginFlow({ url: file, name, dataDir: loadConfig().dataDir, done: (page) => Promise.race([page.waitForEvent('close', { timeout: 0 }).then(() => undefined), enterPressed()]) }))
    }
    case 'validate':
      if (!file) throw new Error('formrec validate needs a walkthrough file')
      return print(await validateTool({ allowedRoots: roots }, { file }))
    case 'list':
      return print(await listTool({ library: library() }))
    case 'url':
      if (args.flags['rotate-player-links'] === true) {
        await rotatePlayerLinks(loadConfig().dataDir)
        return print('Player links replaced: every player link given so far stops working.')
      }
      return print(await appUrl())
    case 'mcp':
      if (args.flags.check === true) return print(await checkLine({ library: library(), playerBase, allowedRoots: roots }, version()))
      if (args.flags['rotate-token'] === true) return print(await rotateMcpToken(loadConfig().dataDir))
      if (args.flags.http === true) return serveHttp(args, roots)
      // Asked on every call: the desktop app or `formrec serve` may start or stop while the MCP server runs.
      return serveMcp({ library: library(), playerBase, allowedRoots: roots }, version())
    case 'agents': {
      const { runAgents } = await import('./agents/index.js')
      process.exitCode = await runAgents(argv.slice(1))
      return
    }
    case 'relay': {
      const { runRelay } = await import('./relay/cli.js')
      return runRelay(args, print)
    }
    case 'version':
      return print(version())
    default:
      return print(HELP)
  }
}

main(ownWords(process.argv.slice(2))).catch((error: unknown) => {
  process.stderr.write(`formrec: ${(error as Error).message}\n`)
  process.exitCode = 1
})
