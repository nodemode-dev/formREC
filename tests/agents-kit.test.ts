/**
 * The agent kit beyond the reference: which server each client runs (the installed app's binary first, else an
 * absolute Node), the text per client, connected state, the writers for every client with backups (in a temporary
 * home), `formrec agents`, /api/agents behind the token, the skill and plugin gates, and the plugin manifest.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import {
  clientStatus,
  desktopBinary,
  desktopCandidates,
  frontMatterProblems,
  installClient,
  pluginProblems,
  runAgents,
  serverEntry,
  skillProblems,
  snippet,
  vscodeConfig,
  type Env,
} from '../src/agents/index.js'
import { createApp, type App } from '../src/app.js'
import { WINDOW_HEADER } from '../src/server/window-key.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const CLI = path.join(ROOT, 'dist', 'src', 'cli.js')

describe('which server a client runs', () => {
  it('registers the installed app binary when it is there, else this Node with the build', () => {
    const app = '/Applications/FormREC.app/Contents/MacOS/formrec-desktop'
    const mac: Env = { home: '/h', platform: 'darwin', env: {}, exists: (f) => f === app }
    expect(desktopBinary(mac)).toBe(app)
    expect(serverEntry({ root: ROOT, e: mac })).toEqual({ command: app, args: ['mcp'], via: 'desktop' })
    expect(serverEntry({ root: ROOT, e: mac, codebase: '/repo' }).args).toEqual(['mcp', '--codebase', path.resolve('/repo')])
    const none: Env = { ...mac, exists: () => false }
    expect(serverEntry({ root: ROOT, e: none })).toEqual({ command: process.execPath, args: [CLI, 'mcp'], via: 'node' })
    expect(path.isAbsolute(serverEntry({ root: ROOT, e: none }).command)).toBe(true)
    expect(serverEntry({ root: ROOT, e: mac, preferDesktop: false }).via).toBe('node')
  })

  it('looks in each platform install place, and FORMREC_DESKTOP_BIN first', () => {
    expect(desktopCandidates({ home: '/h', platform: 'linux', env: { APPIMAGE: '/apps/FormREC_0.4.0_amd64.AppImage' } })).toEqual([
      '/apps/FormREC_0.4.0_amd64.AppImage', '/usr/bin/formrec-desktop', '/opt/FormREC/formrec-desktop', '/h/.local/bin/formrec-desktop',
    ])
    expect(desktopCandidates({ home: '/h', platform: 'linux', env: { APPIMAGE: '/apps/Other.AppImage' } })[0]).toBe('/usr/bin/formrec-desktop')
    expect(desktopCandidates({ home: 'C:\\U', platform: 'win32', env: { LOCALAPPDATA: 'L' } })[0]).toBe(path.join('L', 'Programs', 'FormREC', 'formrec-desktop.exe'))
    expect(desktopCandidates({ home: '/h', platform: 'darwin', env: { FORMREC_DESKTOP_BIN: '/x/formrec-desktop' } })[0]).toBe('/x/formrec-desktop')
  })
})

describe('the text per client', () => {
  const entry = { command: '/opt/node 22/bin/node', args: ['/app/cli.js', 'mcp'], via: 'node' as const }
  it('quotes paths per OS and gives each client its own format', () => {
    expect(snippet('claude', entry, 'linux')).toBe("claude mcp add --scope user formrec -- '/opt/node 22/bin/node' /app/cli.js mcp")
    expect(snippet('claude', entry, 'win32')).toBe('claude mcp add --scope user formrec -- "/opt/node 22/bin/node" /app/cli.js mcp')
    expect(snippet('codex', entry)).toBe('[mcp_servers.formrec]\ncommand = "/opt/node 22/bin/node"\nargs = ["/app/cli.js", "mcp"]\nstartup_timeout_sec = 60\ntool_timeout_sec = 1200')
    expect(JSON.parse(snippet('cursor', entry))).toEqual({ mcpServers: { formrec: { command: entry.command, args: entry.args } } })
    expect(JSON.parse(snippet('desktop', entry))).toEqual({ mcpServers: { formrec: { command: entry.command, args: entry.args } } })
    expect(JSON.parse(snippet('vscode', entry))).toEqual({ servers: { formrec: { type: 'stdio', command: entry.command, args: entry.args } } })
  })
})

describe('install writers per client, in a temporary home', () => {
  it('writes every client, keeps what was there, backs it up, and reports connected', async () => {
    const home = await tempDir()
    const e: Env = { home, env: {}, platform: 'linux' }
    const entry = serverEntry({ root: ROOT, preferDesktop: false })
    const none = (): undefined => undefined
    expect(clientStatus(entry, e, none).map((c) => [c.id, c.found, c.state])).toEqual([
      ['claude', false, 'absent'], ['codex', false, 'absent'], ['cursor', false, 'absent'], ['desktop', false, 'absent'], ['vscode', false, 'absent'],
    ])
    const vscode = vscodeConfig(home, 'linux', {})
    mkdirSync(path.dirname(vscode), { recursive: true })
    writeFileSync(vscode, JSON.stringify({ servers: { other: { type: 'stdio', command: 'o' } }, inputs: [] }))
    // A fake claude command: records its arguments and writes the user-scope entry like the real one.
    const bin = path.join(home, 'claude')
    writeFileSync(bin, `#!/bin/sh\necho "$@" >> "${home}/claude-calls"\nif [ "$2" = add ]; then printf '{"mcpServers":{"formrec":{"command":"%s","args":["%s","mcp"]}}}' "$7" "$8" > "${home}/.claude.json"; fi\n`)
    chmodSync(bin, 0o755)
    writeFileSync(path.join(home, '.claude.json'), '{"projects":{}}')
    for (const id of ['claude', 'codex', 'cursor', 'desktop', 'vscode'] as const) installClient(id, { root: ROOT, entry, e, claudeBin: bin, skills: id === 'claude' })
    expect(readFileSync(path.join(home, 'claude-calls'), 'utf8')).toContain(`mcp add --scope user formrec -- ${entry.command} ${entry.args.join(' ')}`)
    expect(readdirSync(home).some((n) => n.startsWith('.claude.json.bak-'))).toBe(true)
    expect(existsSync(path.join(home, '.claude', 'skills', 'formrec-harness', 'SKILL.md'))).toBe(true)
    const vs = JSON.parse(readFileSync(vscode, 'utf8'))
    expect(vs.servers.other).toEqual({ type: 'stdio', command: 'o' })
    expect(vs.inputs).toEqual([])
    expect(vs.servers.formrec).toEqual({ type: 'stdio', command: entry.command, args: entry.args })
    expect(readdirSync(path.dirname(vscode)).some((n) => n.startsWith('mcp.json.bak-'))).toBe(true)
    expect(clientStatus(entry, e, none).map((c) => c.state)).toEqual(['connected', 'connected', 'connected', 'connected', 'connected'])
    const other = { ...entry, args: ['/elsewhere/cli.js', 'mcp'] }
    expect(clientStatus(other, e, none).map((c) => c.state)).toEqual(['different', 'different', 'different', 'different', 'different'])
    expect(installClient('vscode', { root: ROOT, entry, e }).join('\n')).toContain('already in')
  })

  it('refuses a config that is not a JSON object instead of overwriting it', async () => {
    const home = await tempDir()
    mkdirSync(path.join(home, '.cursor'))
    writeFileSync(path.join(home, '.cursor', 'mcp.json'), '[1]')
    expect(() => installClient('cursor', { root: ROOT, entry: serverEntry({ root: ROOT, preferDesktop: false }), e: { home, env: {}, platform: 'linux' }, skills: false })).toThrow('not a JSON object')
    expect(readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8')).toBe('[1]')
  })
})

describe('formrec agents', () => {
  it('installs, reports status and refuses unknown clients', async () => {
    const home = await tempDir()
    const lines: string[] = []
    const o = { root: ROOT, e: { home, env: {}, platform: 'linux' as const, exists: (f: string) => existsSync(f) && !f.includes('formrec-desktop') }, log: (l: string) => lines.push(l), claudeBin: null }
    expect(await runAgents(['install', 'vscode', 'desktop', '--dry-run'], o)).toBe(0)
    expect(existsSync(vscodeConfig(home, 'linux', {}))).toBe(false)
    expect(await runAgents(['install', 'vscode', '--node'], o)).toBe(0)
    expect(existsSync(vscodeConfig(home, 'linux', {}))).toBe(true)
    lines.length = 0
    expect(await runAgents(['status', '--snippets'], o)).toBe(0)
    expect(lines.join('\n')).toMatch(/vscode: found, connected/)
    expect(lines.join('\n')).toContain('VS Code:\n{')
    expect(await runAgents(['install', 'emacs'], o)).toBe(2)
    expect(await runAgents(['help'], o)).toBe(0)
  })

  it('is a formrec command', () => {
    const out = execFileSync(process.execPath, [CLI, 'agents', 'help'], { encoding: 'utf8' })
    expect(out).toContain('formrec agents install')
    expect(execFileSync(process.execPath, [CLI, 'help'], { encoding: 'utf8' })).toMatch(/any app, website or your whole screen[\s\S]*formrec agents install\|status\|sync/)
  })
})

describe('/api/agents', () => {
  let app: App
  let base: string
  let home: string
  const TOKEN = 't'.repeat(32)
  beforeAll(async () => {
    home = await tempDir()
    process.env.FORMREC_AGENTS_HOME = home
    app = createApp({ dataDir: await tempDir(), token: TOKEN, windowKey: 'w'.repeat(43), guestPort: 0 })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  })
  afterAll(async () => {
    delete process.env.FORMREC_AGENTS_HOME
    await app.close()
  })
  // The window's requests: Settings, Agents is window-only for changes (src/server/window-key.ts).
  const call = (p: string, init: RequestInit = {}, token = TOKEN) => fetch(`${base}${p}`, { ...init, headers: { Authorization: `Bearer ${token}`, [WINDOW_HEADER]: 'w'.repeat(43), 'Content-Type': 'application/json', ...init.headers } })

  it('needs the token', async () => {
    expect((await call('/api/agents', {}, 'wrong')).status).toBe(401)
    expect((await call('/api/agents/install', { method: 'POST', body: '{"client":"vscode"}' }, 'wrong')).status).toBe(401)
    expect(existsSync(path.join(home, '.config'))).toBe(false)
  })

  it('lists each client with its text and state, and the tools from the server', async () => {
    const r = await call('/api/agents')
    expect(r.status).toBe(200)
    const body = (await r.json()) as { server: { command: string }; clients: { id: string; state: string; snippet: string }[]; tools: string[] }
    expect(body.clients.map((c) => c.id)).toEqual(['claude', 'codex', 'cursor', 'desktop', 'vscode'])
    expect(body.clients.every((c) => c.state === 'absent' && c.snippet.includes('formrec'))).toBe(true)
    expect(body.tools).toContain('formrec_record')
    expect(body.tools).toContain('formrec_demos')
  })

  it('connects one client with a POST and says what it did', async () => {
    const bad = await call('/api/agents/install', { method: 'POST', body: '{"client":"emacs"}' })
    expect(bad.status).toBe(400)
    const r = await call('/api/agents/install', { method: 'POST', body: '{"client":"vscode"}' })
    expect(r.status).toBe(200)
    const body = (await r.json()) as { said: string[]; clients: { id: string; state: string }[] }
    expect(body.said.join('\n')).toContain('MCP server formrec ->')
    expect(body.clients.find((c) => c.id === 'vscode')?.state).toBe('connected')
    expect(JSON.parse(readFileSync(vscodeConfig(home, process.platform, {}), 'utf8')).servers.formrec.type).toBe('stdio')
  })
})

describe('skill and plugin gates', () => {
  it('pass on this checkout', () => {
    expect(skillProblems(ROOT)).toEqual([])
  })

  it('catch long, tagged, unquoted or em-dashed front matter', () => {
    const long = `---\nname: x\ndescription: ${'a'.repeat(1025)}\n---\n`
    expect(frontMatterProblems('S.md', long).join()).toContain('description over 1024')
    expect(frontMatterProblems('S.md', '---\nname: Bad Name\ndescription: ok\n---\n').join()).toContain('lower case')
    expect(frontMatterProblems('S.md', '---\nname: x\ndescription: use <tool> here\n---\n').join()).toContain('XML tag')
    expect(frontMatterProblems('S.md', '---\nname: x\ndescription: one: two\n---\n').join()).toContain('colon')
    expect(frontMatterProblems('S.md', 'no front matter')).toEqual(['S.md: front matter needs a name and a description'])
  })

  it('catch em dashes, emoji, tags outside code, missing EVALS.json and a broken plugin in a copy', async () => {
    const root = await tempDir()
    cpSync(path.join(ROOT, '.claude', 'skills'), path.join(root, '.claude', 'skills'), { recursive: true })
    cpSync(path.join(ROOT, '.claude-plugin'), path.join(root, '.claude-plugin'), { recursive: true })
    expect(skillProblems(root)).toEqual([])
    const ref = path.join(root, '.claude', 'skills', 'formrec-harness', 'references', 'concepts.md')
    writeFileSync(ref, `${readFileSync(ref, 'utf8')}\nA \u2014 dash, a \u{1F600}, and <b>bold</b>, but \`<id>\` in code is fine.\n`)
    writeFileSync(path.join(root, '.claude', 'skills', 'formrec-skillset', 'EVALS.json'), '{"skill":"formrec-skillset","should_trigger":[],"should_not_trigger":[]}')
    writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'formrec', description: 'd', version: '1', skills: ['./.claude/skills/formrec-harness'], mcpServers: {} }))
    const bad = skillProblems(root).join('\n')
    expect(bad).toContain('concepts.md: contains an em dash')
    expect(bad).toContain('concepts.md: contains an emoji')
    expect(bad).toContain('concepts.md: tag-shaped text outside code')
    expect(bad).toContain('should_trigger needs at least three prompts')
    expect(bad).toContain('no version here')
    expect(bad).toContain('skills must list ./.claude/skills/formrec-skillset')
    expect(bad).toContain('mcpServers.formrec must run the mcp command')
  })

  it('the plugin manifest names both skills and the formrec server, and the marketplace lists it', () => {
    const plugin = JSON.parse(readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'))
    expect(plugin).toMatchObject({ name: 'formrec', license: 'Apache-2.0', skills: ['./.claude/skills/formrec-harness', './.claude/skills/formrec-skillset'] })
    expect(plugin.mcpServers.formrec).toEqual({ command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/dist/src/cli.js', 'mcp'] })
    expect(plugin.description).toMatch(/any app, website or desktop/)
    const market = JSON.parse(readFileSync(path.join(ROOT, '.claude-plugin', 'marketplace.json'), 'utf8'))
    expect(market.plugins).toEqual([expect.objectContaining({ name: 'formrec', source: './' })])
    expect(pluginProblems(ROOT)).toEqual([])
    for (const skill of ['formrec-harness', 'formrec-skillset']) {
      const evals = JSON.parse(readFileSync(path.join(ROOT, '.claude', 'skills', skill, 'EVALS.json'), 'utf8'))
      expect(evals.skill).toBe(skill)
      expect(evals.should_trigger.length).toBeGreaterThanOrEqual(3)
    }
    const harness = JSON.parse(readFileSync(path.join(ROOT, '.claude', 'skills', 'formrec-harness', 'EVALS.json'), 'utf8'))
    expect(harness.should_trigger.some((p: { prompt: string }) => /https:\/\/example\.com/.test(p.prompt))).toBe(true)
    expect(readFileSync(path.join(ROOT, '.cursor', 'rules', 'formrec.mdc'), 'utf8')).toMatch(/^---\ndescription: .+\nalwaysApply: false\n---/)
  })
})
