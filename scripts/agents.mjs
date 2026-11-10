#!/usr/bin/env node
/**
 * node scripts/agents.mjs: Claude Code, Codex, Cursor and Claude Desktop driving FormRec.
 *
 *   sync [--check]   regenerate .claude/skills/formrec-harness/references/tools.md from the MCP server itself
 *                    (node dist/src/cli.js mcp over stdio: tools/list and formrec_demos) and mirror
 *                    .claude/skills/formrec-* to .agents/skills; --check changes nothing and exits 1 on drift
 *   install [--dry-run] [--codebase DIR] [claude|codex|cursor|desktop ...]
 *                    set the clients up for this user account: the MCP server from this checkout and the skills
 *                    (claude, codex and cursor by default; desktop when named)
 *   status           which clients are on this computer, whether the server is built, whether the skills are in step
 *
 * Needs a build (npm run build). Nothing here is shipped in the app; it is the checkout's agent kit.
 */
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, copyFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const NAME = 'formrec'
export const SKILLS = ['formrec-harness', 'formrec-skillset']
export const REFERENCE = path.join('.claude', 'skills', 'formrec-harness', 'references', 'tools.md')
const HEAD = 'Generated from the FormRec MCP server by `node scripts/agents.mjs sync`; do not edit by hand.'

const cliPath = (root) => path.join(root, 'dist', 'src', 'cli.js')

/** The live tool list and demos, from `node dist/src/cli.js mcp` over stdio, with a throwaway data folder. */
export async function readServer(root = ROOT) {
  if (!existsSync(cliPath(root))) throw new Error('agents: dist/src/cli.js is missing; run npm run build first')
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
  const data = mkdtempSync(path.join(os.tmpdir(), 'formrec-agents-'))
  const env = { ...process.env, FORMREC_DATA: data }
  delete env.FORMREC_CODEBASES
  const transport = new StdioClientTransport({ command: process.execPath, args: [cliPath(root), 'mcp', '--codebase', root], cwd: root, env, stderr: 'pipe' })
  const client = new Client({ name: 'formrec-agents-sync', version: '1' })
  try {
    await client.connect(transport)
    const { tools } = await client.listTools()
    const result = await client.callTool({ name: 'formrec_demos', arguments: {} })
    const demos = JSON.parse(result.content[0].text).demos
    return { tools, demos }
  } finally {
    await client.close().catch(() => {})
    rmSync(data, { recursive: true, force: true })
  }
}

/** One table-safe line: no newlines, pipes escaped, and <placeholders> set as code so they are not read as HTML. */
const oneLine = (s) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\|/g, '\\|')
    .replace(/(^|[^`])([^\s()`]*<[a-z]+>[^\s()`]*)/g, (_, pre, word) => `${pre}\`${word}\``)
    .trim()

function kindOf(schema) {
  if (!schema || typeof schema !== 'object') return 'any'
  if (Array.isArray(schema.enum)) return schema.enum.join('|')
  if (schema.type === 'object' && !schema.properties) return 'object'
  return Array.isArray(schema.type) ? schema.type.join('|') : schema.type ?? 'any'
}

/** tools.md from a tools/list result and the formrec_demos listing. Pure, so tests can feed it. */
export function toolsMarkdown(tools, demos) {
  const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name))
  const out = ['# FormRec MCP tools', '', HEAD, '', '## Contents', '', '- The tool table, below', '- Parameters, one heading per tool', '- The demos, as formrec_demos returns them', '- Command line equivalents', '']
  out.push('## Tools', '', '| Tool | Changes anything | What it does |', '| --- | --- | --- |')
  for (const t of sorted) {
    const changes = t.annotations?.readOnlyHint ? 'no' : t.name === 'formrec_record' ? 'yes, saves a recording' : 'no'
    out.push(`| \`${t.name}\` | ${changes} | ${oneLine(t.description)} |`)
  }
  out.push('', '## Parameters', '')
  for (const t of sorted) {
    const props = t.inputSchema?.properties ?? {}
    const required = new Set(t.inputSchema?.required ?? [])
    out.push(`### ${t.name}`, '')
    const keys = Object.keys(props)
    if (keys.length === 0) out.push('No parameters.')
    for (const k of keys) out.push(`- \`${k}\`${required.has(k) ? '' : ' (optional)'}: ${kindOf(props[k])}. ${oneLine(props[k].description)}`.trimEnd())
    out.push('')
  }
  out.push('## Demos', '', 'Open one at `<player base>#/demo/<id>` while FormRec runs (`formrec_demos` returns the full link with the run\'s token).', '')
  out.push('| Id | Title | Kind | Chapters | Point a person at it for |', '| --- | --- | --- | --- | --- |')
  for (const d of demos) {
    const chapters = (d.chapters ?? []).map((c) => c.title).join(', ') || 'none'
    out.push(`| \`${d.id}\` | ${oneLine(d.title)} | ${d.kind} | ${oneLine(chapters)} | ${oneLine(d.pointAt)} |`)
  }
  out.push('', '## Command line equivalents', '')
  out.push('`node dist/src/cli.js validate FILE`, `record FILE [--base-url URL] [--headed]`, `list`, `url` (the player base with the token), `serve [--codebase DIR] [--repo-url URL] [--open]`. Output is the same JSON the tools return. The guide and the demos are MCP only.')
  return out.join('\n') + '\n'
}

function files(folder) {
  const found = {}
  if (!existsSync(folder)) return found
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      if (statSync(full).isDirectory()) walk(full)
      else found[path.relative(folder, full)] = readFileSync(full).toString('base64')
    }
  }
  walk(folder)
  return found
}

const same = (a, b) => JSON.stringify(files(a)) === JSON.stringify(files(b))

/** Regenerate the reference and the mirror; with check, only report. Returns the drifted paths. */
export function syncFiles(root, reference, check) {
  const drift = []
  const ref = path.join(root, REFERENCE)
  if (!existsSync(ref) || readFileSync(ref, 'utf8') !== reference) {
    drift.push(REFERENCE)
    if (!check) {
      mkdirSync(path.dirname(ref), { recursive: true })
      writeFileSync(ref, reference)
    }
  }
  for (const skill of SKILLS) {
    const from = path.join(root, '.claude', 'skills', skill)
    const to = path.join(root, '.agents', 'skills', skill)
    if (!same(from, to)) {
      drift.push(path.join('.agents', 'skills', skill))
      if (!check) {
        rmSync(to, { recursive: true, force: true })
        cpSync(from, to, { recursive: true })
      }
    }
  }
  return drift
}

export async function sync(check, root = ROOT) {
  const { tools, demos } = await readServer(root)
  const drift = syncFiles(root, toolsMarkdown(tools, demos), check)
  if (check) {
    console.log(drift.length ? `agents: drifted: ${drift.join(', ')} (run node scripts/agents.mjs sync)` : 'agents: in step')
    return drift.length ? 1 : 0
  }
  console.log(`agents: ${drift.length ? `updated ${drift.join(', ')}` : 'already in step'}`)
  return 0
}

/** The user-account server entry: this checkout's build, and a codebase only when one was named. */
export function serverEntry(root, codebase) {
  return { command: 'node', args: [cliPath(root), 'mcp', ...(codebase ? ['--codebase', path.resolve(codebase)] : [])] }
}

function backup(file, dry) {
  if (!dry && existsSync(file)) copyFileSync(file, `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`)
}

function copySkills(root, skillsDir, dry, said) {
  for (const skill of SKILLS) {
    const from = path.join(root, '.claude', 'skills', skill)
    const to = path.join(skillsDir, skill)
    if (same(from, to)) {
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

function which(bin) {
  const run = spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], { encoding: 'utf8' })
  return run.status === 0 ? run.stdout.split(/\r?\n/)[0] : undefined
}

function jsonConfig(file, key, entry, dry, said) {
  const raw = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const data = raw.trim() ? JSON.parse(raw) : {}
  if (JSON.stringify(data.mcpServers?.[key]) === JSON.stringify(entry)) {
    said.push(`  MCP server ${key} already in ${file}`)
    return
  }
  said.push(`  MCP server ${key} -> ${file}`)
  if (dry) return
  backup(file, dry)
  data.mcpServers = { ...(data.mcpServers ?? {}), [key]: entry }
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`)
}

export function desktopConfig(home, platform = process.platform, env = process.env) {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
  if (platform === 'win32') return path.join(env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json')
  return path.join(env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'Claude', 'claude_desktop_config.json')
}

export const CLIENTS = {
  claude({ root, home, dry, entry, said, claudeBin = which('claude') }) {
    said.push('Claude Code:')
    const line = [entry.command, ...entry.args]
    if (!claudeBin) {
      said.push(`  the claude command is not installed here; once it is, run: claude mcp add --scope user ${NAME} -- ${line.join(' ')}`)
    } else {
      const have = spawnSync(claudeBin, ['mcp', 'get', NAME], { encoding: 'utf8' })
      if (have.status === 0 && have.stdout.includes(cliPath(root))) said.push(`  MCP server ${NAME} already set (user scope)`)
      else {
        said.push(`  claude mcp add --scope user ${NAME} -- ${line.join(' ')}`)
        if (!dry) {
          if (have.status === 0) spawnSync(claudeBin, ['mcp', 'remove', NAME, '--scope', 'user'])
          const add = spawnSync(claudeBin, ['mcp', 'add', '--scope', 'user', NAME, '--', ...line], { encoding: 'utf8' })
          if (add.status !== 0) said.push(`  claude mcp add failed: ${add.stderr.trim()}`)
        }
      }
    }
    copySkills(root, path.join(home, '.claude', 'skills'), dry, said)
  },
  codex({ root, home, dry, entry, said, env = process.env }) {
    said.push('Codex:')
    const file = path.join(env.CODEX_HOME ?? path.join(home, '.codex'), 'config.toml')
    const block = `[mcp_servers.${NAME}]\ncommand = ${JSON.stringify(entry.command)}\nargs = [${entry.args.map((a) => JSON.stringify(a)).join(', ')}]\nstartup_timeout_sec = 60\ntool_timeout_sec = 900\n`
    const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
    const found = new RegExp(`^\\[mcp_servers\\.${NAME}\\]\\n[\\s\\S]*?(?=^\\[|(?![\\s\\S]))`, 'm').exec(text)
    if (found && found[0].trim() === block.trim()) said.push(`  MCP server ${NAME} already in ${file}`)
    else {
      said.push(`  MCP server ${NAME} -> ${file}`)
      if (!dry) {
        backup(file, dry)
        mkdirSync(path.dirname(file), { recursive: true })
        const next = found
          ? `${text.slice(0, found.index)}${block}\n${text.slice(found.index + found[0].length)}`
          : `${text.trim() ? `${text.replace(/\n*$/, '')}\n\n` : ''}${block}`
        writeFileSync(file, next)
      }
    }
    copySkills(root, path.join(home, '.agents', 'skills'), dry, said)
  },
  cursor({ root, home, dry, entry, said }) {
    said.push('Cursor:')
    jsonConfig(path.join(home, '.cursor', 'mcp.json'), NAME, entry, dry, said)
    copySkills(root, path.join(home, '.agents', 'skills'), dry, said)
  },
  desktop({ home, dry, entry, said, codebase, platform, env }) {
    said.push('Claude Desktop:')
    jsonConfig(desktopConfig(home, platform, env), NAME, entry, dry, said)
    if (!codebase) said.push('  Claude Desktop starts servers outside any project: add --codebase DIR so code anchors can be read')
    said.push('  restart Claude Desktop to load it')
  },
}

export function install(args, opts = {}) {
  const dry = args.includes('--dry-run')
  const at = args.indexOf('--codebase')
  const codebase = at >= 0 ? args[at + 1] : undefined
  const named = args.filter((a, i) => !a.startsWith('--') && !(at >= 0 && i === at + 1))
  const root = opts.root ?? ROOT
  const home = opts.home ?? process.env.HOME ?? os.homedir()
  const said = []
  if (!existsSync(cliPath(root))) said.push('note: dist/src/cli.js is not built yet; run npm run build before a client starts the server')
  const entry = serverEntry(root, codebase)
  for (const name of named.length ? named : ['claude', 'codex', 'cursor']) {
    const client = CLIENTS[name]
    if (client) client({ root, home, dry, entry, said, codebase, ...opts })
    else said.push(`unknown client ${name} (claude, codex, cursor or desktop)`)
  }
  return said
}

export async function status(root = ROOT) {
  const home = process.env.HOME ?? os.homedir()
  for (const [name, bin] of [['claude', 'claude'], ['codex', 'codex'], ['cursor', 'cursor-agent']]) console.log(`${name}: ${which(bin) ? 'found' : 'not found'}`)
  console.log(`desktop: ${existsSync(path.dirname(desktopConfig(home))) ? 'found' : 'not found'}`)
  console.log(`server: ${existsSync(cliPath(root)) ? 'built' : 'not built (npm run build)'}`)
  if (!existsSync(cliPath(root))) return 1
  return sync(true, root)
}

const USAGE = readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(2, 14).map((l) => l.replace(/^ \*\s?/, '')).join('\n')

async function main(argv) {
  const [action, ...rest] = argv
  if (!action || ['-h', '--help', 'help'].includes(action)) {
    console.log(USAGE)
    return 0
  }
  if (action === 'sync') return sync(rest.includes('--check'))
  if (action === 'install') {
    console.log(install(rest).join('\n'))
    return 0
  }
  if (action === 'status') return status()
  console.error(`agents: unknown action ${action}\n${USAGE}`)
  return 2
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error.message)
      process.exit(1)
    },
  )
}
