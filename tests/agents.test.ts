/**
 * The agent kit: the generated tool reference comes from the real MCP server and is in step, drift is detected,
 * the checkout's client configs run the server, and install writes the user-account configs (in a temporary home).
 */
import { describe, expect, it } from 'vitest'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { CLIENTS, REFERENCE, SKILLS, desktopConfig, install, readServer, serverEntry, syncFiles, toolsMarkdown } from '../scripts/agents.mjs'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8')

describe('the tool reference', () => {
  it('is generated from the running server and matches what is committed', async () => {
    const { tools, demos } = await readServer(ROOT)
    expect(tools.map((t: { name: string }) => t.name).sort()).toEqual(['formrec_demos', 'formrec_get', 'formrec_guide', 'formrec_list', 'formrec_record', 'formrec_validate'])
    const markdown = toolsMarkdown(tools, demos)
    expect(markdown).toBe(read(REFERENCE))
    expect(markdown).toContain('| `self-tour` | A tour of FormRec | walkthrough |')
    expect(markdown).not.toMatch(/—/)
    expect(syncFiles(ROOT, markdown, true)).toEqual([])
  })

  it('reports drift without writing, then repairs it', async () => {
    const root = await tempDir()
    for (const skill of SKILLS) {
      cpSync(path.join(ROOT, '.claude', 'skills', skill), path.join(root, '.claude', 'skills', skill), { recursive: true })
      cpSync(path.join(ROOT, '.agents', 'skills', skill), path.join(root, '.agents', 'skills', skill), { recursive: true })
    }
    const reference = read(REFERENCE)
    expect(syncFiles(root, reference, true)).toEqual([])
    writeFileSync(path.join(root, '.claude', 'skills', 'formrec-skillset', 'SKILL.md'), 'changed\n')
    const changed = `${reference}extra\n`
    expect(syncFiles(root, changed, true)).toEqual([REFERENCE, path.join('.agents', 'skills', 'formrec-skillset')])
    expect(readFileSync(path.join(root, REFERENCE), 'utf8')).toBe(reference)
    // Writing the reference also changes the harness skill, so its mirror is copied as well.
    expect(syncFiles(root, changed, false)).toEqual([REFERENCE, path.join('.agents', 'skills', 'formrec-harness'), path.join('.agents', 'skills', 'formrec-skillset')])
    expect(syncFiles(root, changed, true)).toEqual([])
    expect(readFileSync(path.join(root, '.agents', 'skills', 'formrec-skillset', 'SKILL.md'), 'utf8')).toBe('changed\n')
  })

  it('escapes table cells', () => {
    const md = toolsMarkdown([{ name: 'x', description: 'a | b, see #/demo/<id>\nnext', inputSchema: { properties: { k: { type: 'string', enum: ['a', 'b'] } }, required: ['k'] } }], [])
    expect(md).toContain('| `x` | no | a \\| b, see `#/demo/<id>` next |')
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
    expect(agents).toContain('node scripts/agents.mjs')
  })
})

describe('install', () => {
  it('writes Codex, Cursor and Claude Desktop configs once, keeping what was there', async () => {
    const home = await tempDir()
    mkdirSync(path.join(home, '.codex'))
    writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "x"\n\n[mcp_servers.other]\ncommand = "o"\n')
    mkdirSync(path.join(home, '.cursor'))
    writeFileSync(path.join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'o' } } }))
    const opts = { root: ROOT, home, env: {}, platform: 'linux' }
    const dry = install(['--dry-run', 'codex', 'cursor'], opts)
    expect(dry.join('\n')).toContain('MCP server formrec ->')
    expect(readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8')).not.toContain('formrec')

    install(['codex', 'cursor', 'desktop', '--codebase', ROOT], opts)
    const toml = readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8')
    expect(toml).toContain('model = "x"')
    expect(toml).toContain('[mcp_servers.other]')
    expect(toml).toContain(`args = ["${path.join(ROOT, 'dist', 'src', 'cli.js')}", "mcp", "--codebase", "${ROOT}"]`)
    const cursor = JSON.parse(readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8')).mcpServers
    expect(cursor.other).toEqual({ command: 'o' })
    expect(cursor.formrec).toEqual(serverEntry(ROOT, ROOT))
    const desktop = JSON.parse(readFileSync(desktopConfig(home, 'linux', {}), 'utf8'))
    expect(desktop.mcpServers.formrec).toEqual(serverEntry(ROOT, ROOT))
    for (const skill of SKILLS) expect(existsSync(path.join(home, '.agents', 'skills', skill, 'SKILL.md'))).toBe(true)

    const again = install(['codex', 'cursor', 'desktop', '--codebase', ROOT], opts).join('\n')
    expect(again).toContain('MCP server formrec already in')
    expect(again).toContain('skill already at')
    expect(readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8')).toBe(toml)
  })

  it('tells the person the claude command when it is not installed, and still copies the skills', async () => {
    const home = await tempDir()
    const said: string[] = []
    CLIENTS.claude({ root: ROOT, home, dry: false, entry: serverEntry(ROOT), said, claudeBin: null })
    expect(said.join('\n')).toContain(`claude mcp add --scope user formrec -- node ${path.join(ROOT, 'dist', 'src', 'cli.js')} mcp`)
    for (const skill of SKILLS) expect(existsSync(path.join(home, '.claude', 'skills', skill, 'SKILL.md'))).toBe(true)
  })

  it('finds Claude Desktop per platform', () => {
    expect(desktopConfig('/h', 'darwin', {})).toBe('/h/Library/Application Support/Claude/claude_desktop_config.json')
    expect(desktopConfig('/h', 'linux', {})).toBe('/h/.config/Claude/claude_desktop_config.json')
    expect(desktopConfig('/h', 'win32', { APPDATA: '/a' })).toBe(path.join('/a', 'Claude', 'claude_desktop_config.json'))
  })
})
