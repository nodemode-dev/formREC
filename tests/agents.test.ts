/**
 * The agent kit: the generated tool reference comes from the real MCP server and is in step, drift is detected,
 * the checkout's client configs run the server, and install writes the user-account configs (in a temporary home).
 */
import { describe, expect, it } from 'vitest'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { FEATURE_REFERENCE, REFERENCE, SKILLS, desktopConfig, installClient, readServer, references, serverEntry, syncFiles, toolsMarkdown, type Entry, type Env } from '../src/agents/index.js'
import { CORE_TOOLS } from '../src/mcp/server.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8')
const nodeEntry = (codebase?: string): Entry => serverEntry({ root: ROOT, codebase, preferDesktop: false })

describe('the tool reference', () => {
  it('is generated from the running server and matches what is committed', async () => {
    const { tools, demos } = await readServer(ROOT)
    expect(tools.map((t) => t.name).slice(0, CORE_TOOLS.length)).toEqual([...CORE_TOOLS])
    const refs = references(tools, demos)
    expect(refs[REFERENCE]).toBe(read(REFERENCE))
    expect(refs[FEATURE_REFERENCE]).toBe(read(FEATURE_REFERENCE))
    expect(refs[REFERENCE]).toContain('| `self-tour` | A tour of FormRec | walkthrough |')
    expect(refs[REFERENCE]).not.toMatch(/—/)
    expect(syncFiles(ROOT, refs, true)).toEqual([])
  })

  it('reports drift without writing, then repairs it', async () => {
    const root = await tempDir()
    for (const skill of SKILLS) {
      cpSync(path.join(ROOT, '.claude', 'skills', skill), path.join(root, '.claude', 'skills', skill), { recursive: true })
      cpSync(path.join(ROOT, '.agents', 'skills', skill), path.join(root, '.agents', 'skills', skill), { recursive: true })
    }
    const reference = read(REFERENCE)
    const both = { [REFERENCE]: reference, [FEATURE_REFERENCE]: read(FEATURE_REFERENCE) }
    expect(syncFiles(root, both, true)).toEqual([])
    writeFileSync(path.join(root, '.claude', 'skills', 'formrec-skillset', 'SKILL.md'), 'changed\n')
    const changed = { ...both, [REFERENCE]: `${reference}extra\n` }
    expect(syncFiles(root, changed, true)).toEqual([REFERENCE, path.join('.agents', 'skills', 'formrec-skillset')])
    expect(readFileSync(path.join(root, REFERENCE), 'utf8')).toBe(reference)
    // Writing the reference also changes the harness skill, so its mirror is copied as well.
    expect(syncFiles(root, changed, false)).toEqual([REFERENCE, path.join('.agents', 'skills', 'formrec-harness'), path.join('.agents', 'skills', 'formrec-skillset')])
    expect(syncFiles(root, changed, true)).toEqual([])
    expect(readFileSync(path.join(root, '.agents', 'skills', 'formrec-skillset', 'SKILL.md'), 'utf8')).toBe('changed\n')
  })

  it('escapes table cells', () => {
    const md = toolsMarkdown([{ name: 'x', title: 'X', description: 'a | b, see #/demo/<id>\nnext', annotations: { readOnlyHint: true }, inputSchema: { properties: { k: { type: 'string', enum: ['a', 'b'] } }, required: ['k'] } }], [])
    expect(md).toContain('| `x` | X | no | a \\| b, see `#/demo/<id>` next |')
    expect(md).toContain('- `k`: a|b.')
  })
})

describe('the checkout configs', () => {
  it('run the built server on this checkout for Claude Code, Codex and Cursor', () => {
    const claude = JSON.parse(read('.mcp.json')).mcpServers.formrec
    expect(claude).toEqual({ type: 'stdio', command: 'node', args: ['${CLAUDE_PROJECT_DIR:-.}/dist/src/cli.js', 'mcp', '--codebase', '${CLAUDE_PROJECT_DIR:-.}'] })
    const cursor = JSON.parse(read('.cursor/mcp.json')).mcpServers.formrec
    expect(cursor.args).toEqual(['${workspaceFolder}/dist/src/cli.js', 'mcp', '--codebase', '${workspaceFolder}'])
    expect(read('.codex/config.toml')).toMatch(/\[mcp_servers\.formrec\][\s\S]*dist\/src\/cli\.js\\" mcp --codebase/)
  })

  it('keeps Claude Code attribution off and points other agents at the skills', () => {
    expect(JSON.parse(read('.claude/settings.json')).attribution).toEqual({ commit: '', pr: '', sessionUrl: false })
    const agents = read('AGENTS.md')
    for (const skill of SKILLS) expect(agents).toContain(`.agents/skills/${skill}`)
    expect(agents).toContain('formrec agents')
  })
})

describe('install', () => {
  it('writes Codex, Cursor and Claude Desktop configs once, keeping what was there', async () => {
    const home = await tempDir()
    mkdirSync(path.join(home, '.codex'))
    writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "x"\n\n[mcp_servers.other]\ncommand = "o"\n')
    mkdirSync(path.join(home, '.cursor'))
    writeFileSync(path.join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'o' } } }))
    const e: Env = { home, env: {}, platform: 'linux' }
    const entry = nodeEntry(ROOT)
    const install = (ids: ('codex' | 'cursor' | 'desktop')[], dry = false) => ids.flatMap((id) => installClient(id, { root: ROOT, entry, e, dry }))
    const dry = install(['codex', 'cursor'], true)
    expect(dry.join('\n')).toContain('MCP server formrec ->')
    expect(readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8')).not.toContain('formrec')

    install(['codex', 'cursor', 'desktop'])
    const toml = readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8')
    expect(toml).toContain('model = "x"')
    expect(toml).toContain('[mcp_servers.other]')
    expect(toml).toContain(`command = ${JSON.stringify(process.execPath)}`)
    expect(toml).toContain(`args = ["${path.join(ROOT, 'dist', 'src', 'cli.js')}", "mcp", "--codebase", "${ROOT}"]`)
    const cursor = JSON.parse(readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8')).mcpServers
    expect(cursor.other).toEqual({ command: 'o' })
    expect(cursor.formrec).toEqual({ command: entry.command, args: entry.args })
    const desktop = JSON.parse(readFileSync(desktopConfig(home, 'linux', {}), 'utf8'))
    expect(desktop.mcpServers.formrec).toEqual({ command: entry.command, args: entry.args })
    for (const skill of SKILLS) expect(existsSync(path.join(home, '.agents', 'skills', skill, 'SKILL.md'))).toBe(true)

    const again = install(['codex', 'cursor', 'desktop']).join('\n')
    expect(again).toContain('MCP server formrec already in')
    expect(again).toContain('skill already at')
    expect(readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8')).toBe(toml)
  })

  it('tells the person the claude command when it is not installed, and still copies the skills', async () => {
    const home = await tempDir()
    const said = installClient('claude', { root: ROOT, entry: nodeEntry(), e: { home, env: {}, platform: 'linux' }, claudeBin: null })
    expect(said.join('\n')).toContain(`claude mcp add --scope user formrec -- ${process.execPath} ${path.join(ROOT, 'dist', 'src', 'cli.js')} mcp`)
    for (const skill of SKILLS) expect(existsSync(path.join(home, '.claude', 'skills', skill, 'SKILL.md'))).toBe(true)
  })

  it('finds Claude Desktop per platform', () => {
    expect(desktopConfig('/h', 'darwin', {})).toBe('/h/Library/Application Support/Claude/claude_desktop_config.json')
    expect(desktopConfig('/h', 'linux', {})).toBe('/h/.config/Claude/claude_desktop_config.json')
    expect(desktopConfig('/h', 'win32', { APPDATA: '/a' })).toBe(path.join('/a', 'Claude', 'claude_desktop_config.json'))
  })
})
