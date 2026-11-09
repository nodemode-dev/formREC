#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { parseArgs, type Args } from './args.js'
import { loadConfig } from './store/config.js'
import { Library } from './store/library.js'
import { loadToken } from './server/token.js'
import { createApp } from './app.js'
import { serveMcp } from './mcp/server.js'
import { listTool, recordTool, validateTool } from './mcp/tools.js'
import { version } from './version.js'
import { allowedRoots } from './anchors/codebase.js'

const HELP = `recording ${version()}: walkthrough videos linked to the UI and the code.

  formrec serve [--codebase DIR] [--repo-url URL] [--guest-port N] [--open]
                                                           the studio, library and player
  formrec record WALKTHROUGH.json [--headed] [--base-url URL] [--codebase DIR]
                                                           make a recording without a person
  formrec validate WALKTHROUGH.json [--codebase DIR]         check steps and code anchors
  formrec list                                               saved recordings
  formrec url                                                the player's address with its token
  formrec mcp [--codebase DIR]                               MCP server on stdio
  formrec version | help

Settings: FORMREC_DATA (default ~/formrec), FORMREC_PORT (default 8770), FORMREC_TOKEN,
FORMREC_CODEBASES (folders code anchors may be read from; default: --codebase, else the current folder).`

function stringFlag(args: Args, name: string): string | undefined {
  const value = args.flags[name]
  return typeof value === 'string' ? value : undefined
}

function print(value: unknown): void {
  process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`)
}

async function playerBase(): Promise<string> {
  const config = loadConfig()
  const token = await loadToken(config.dataDir)
  return `http://${config.host}:${config.port}/?token=${token}`
}

async function serve(args: Args): Promise<void> {
  const config = loadConfig()
  const token = await loadToken(config.dataDir)
  const root = typeof args.flags.codebase === 'string' ? args.flags.codebase : undefined
  const repoUrl = typeof args.flags['repo-url'] === 'string' ? args.flags['repo-url'] : undefined
  const guestPort = stringFlag(args, 'guest-port')
  const { server } = createApp({
    dataDir: config.dataDir,
    token,
    codebase: root ? { root, repoUrl } : undefined,
    guestPort: guestPort === undefined ? undefined : Number(guestPort),
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, resolve)
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : config.port
  const url = `http://${config.host}:${port}/?token=${token}`
  print(`formrec ready ${url}`)
  if (args.flags.open) execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], () => undefined)
}

async function main(argv: readonly string[]): Promise<void> {
  const args = parseArgs(argv)
  const library = (): Library => new Library(loadConfig().dataDir)
  const file = args.positional[0]
  const codebase = stringFlag(args, 'codebase')
  const roots = allowedRoots(codebase ? [codebase] : [])
  switch (args.command) {
    case 'serve':
      return serve(args)
    case 'record':
      if (!file) throw new Error('formrec record needs a walkthrough file')
      return print(await recordTool({ library: library(), playerBase: await playerBase(), allowedRoots: roots }, { file, headed: args.flags.headed === true, baseUrl: stringFlag(args, 'base-url') }))
    case 'validate':
      if (!file) throw new Error('formrec validate needs a walkthrough file')
      return print(await validateTool({ allowedRoots: roots }, { file }))
    case 'list':
      return print(await listTool({ library: library() }))
    case 'url':
      return print(await playerBase())
    case 'mcp':
      return serveMcp({ library: library(), playerBase: await playerBase(), allowedRoots: roots }, version())
    case 'version':
      return print(version())
    default:
      return print(HELP)
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`formrec: ${(error as Error).message}\n`)
  process.exitCode = 1
})
