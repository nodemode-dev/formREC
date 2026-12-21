/**
 * The agent kit stays true to the server: the formrec-harness tool references are generated from the built MCP server
 * (tools/list and formrec_demos over stdio), `.agents/skills` mirrors `.claude/skills`, and the skills, their
 * EVALS.json and the Claude Code plugin pass the family's format gates. `formrec agents sync [--check]`.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CORE_TOOLS } from '../mcp/server.js'
import { NAME, SKILLS, cliPath, sameTree } from './clients.js'
import { MANIFEST, manifestText } from './manifest.js'

export const REFERENCE = path.join('.claude', 'skills', 'formrec-harness', 'references', 'tools.md')
export const FEATURE_REFERENCE = path.join('.claude', 'skills', 'formrec-harness', 'references', 'feature-tools.md')
const HEAD = 'Generated from the FormREC MCP server by `formrec agents sync` (`npm run agents:sync`); do not edit by hand.'

/** The family's skill limits (formvis setup/agents.py, the skill format contract). */
export const LIMITS = { name: 64, description: 1024, files: 200, bytes: 30 * 1024 * 1024, skillLines: 500 }

export interface ToolInfo {
  name: string
  title?: string
  description?: string
  inputSchema?: { properties?: Record<string, { description?: string; type?: unknown; enum?: unknown[] }>; required?: string[] }
  outputSchema?: { properties?: Record<string, { description?: string; type?: unknown; enum?: unknown[] }> }
  annotations?: { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean }
}

export interface DemoInfo {
  id: string
  title: string
  kind: string
  pointAt?: string
  chapters?: { title?: string }[]
}

/** The live tool list and demos, from `node dist/src/cli.js mcp` over stdio, with a throwaway data folder. */
export async function readServer(root: string): Promise<{ tools: ToolInfo[]; demos: DemoInfo[] }> {
  if (!existsSync(cliPath(root))) throw new Error('agents: dist/src/cli.js is missing; run npm run build first')
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
  const data = mkdtempSync(path.join(os.tmpdir(), 'formrec-agents-'))
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'FORMREC_CODEBASES') env[k] = v
  env.FORMREC_DATA = data
  const transport = new StdioClientTransport({ command: process.execPath, args: [cliPath(root), 'mcp', '--codebase', root], cwd: root, env, stderr: 'pipe' })
  const client = new Client({ name: 'formrec-agents-sync', version: '1' })
  try {
    await client.connect(transport)
    const { tools } = await client.listTools()
    const result = await client.callTool({ name: 'formrec_demos', arguments: {} })
    const demos = (result.structuredContent as { demos: DemoInfo[] } | undefined)?.demos
      ?? (JSON.parse((result.content as { text: string }[])[0]!.text) as { demos: DemoInfo[] }).demos
    return { tools: tools as ToolInfo[], demos }
  } finally {
    await client.close().catch(() => undefined)
    rmSync(data, { recursive: true, force: true })
  }
}

/** One table-safe line: no newlines, pipes escaped, and placeholders written [name] (never tag-shaped) and set as code. */
export const oneLine = (s: unknown): string =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\|/g, '\\|')
    .replace(/<([A-Za-z][A-Za-z0-9 _-]*)>/g, '[$1]')
    .replace(/(^|[^`])([^\s()`]*\[[A-Za-z]+\][^\s()`]*)/g, (_, pre: string, word: string) => `${pre}\`${word}\``)
    .trim()

function kindOf(schema: { type?: unknown; enum?: unknown[]; properties?: unknown } | undefined): string {
  if (!schema || typeof schema !== 'object') return 'any'
  if (Array.isArray(schema.enum)) return schema.enum.join('|')
  if (schema.type === 'object' && !schema.properties) return 'object'
  return Array.isArray(schema.type) ? schema.type.join('|') : typeof schema.type === 'string' ? schema.type : 'any'
}

/** What the "Changes anything" column says, from the annotations alone. */
export function changes(t: ToolInfo): string {
  const a = t.annotations ?? {}
  if (a.readOnlyHint) return 'no'
  if (a.destructiveHint) return 'yes, removes or overwrites'
  if (a.openWorldHint) return 'yes, reaches outside FormREC'
  return 'yes'
}

function toolSections(tools: ToolInfo[], out: string[]): void {
  out.push('| Tool | Title | Changes anything | What it does |', '| --- | --- | --- | --- |')
  for (const t of tools) out.push(`| \`${t.name}\` | ${oneLine(t.title ?? t.annotations?.title ?? '')} | ${changes(t)} | ${oneLine(t.description)} |`)
  out.push('', '## Parameters and results', '')
  for (const t of tools) {
    const props = t.inputSchema?.properties ?? {}
    const required = new Set(t.inputSchema?.required ?? [])
    out.push(`### ${t.name}`, '')
    const keys = Object.keys(props)
    if (keys.length === 0) out.push('No parameters.')
    for (const k of keys) out.push(`- \`${k}\`${required.has(k) ? '' : ' (optional)'}: ${kindOf(props[k])}. ${oneLine(props[k]?.description)}`.trimEnd())
    const outs = Object.keys(t.outputSchema?.properties ?? {})
    if (outs.length) out.push('', `Returns structured content: ${outs.map((k) => `\`${k}\``).join(', ')}.`)
    out.push('')
  }
}

const sortTools = (tools: ToolInfo[]): ToolInfo[] => [...tools].sort((a, b) => a.name.localeCompare(b.name))

/** tools.md (the core tools) from a tools/list result and the formrec_demos listing. Pure, so tests can feed it. */
export function toolsMarkdown(tools: ToolInfo[], demos: DemoInfo[]): string {
  const core = sortTools(tools.filter((t) => (CORE_TOOLS as readonly string[]).includes(t.name) || !t.name.startsWith('formrec_')))
  const out = ['# FormREC MCP tools', '', HEAD, '', '## Contents', '', '- The core tools, below (the feature tools are in feature-tools.md)', '- Parameters and results, one heading per tool', '- The demos, as formrec_demos returns them', '- Command line equivalents', '']
  out.push('## Tools', '')
  toolSections(core, out)
  out.push('## Demos', '', 'Open one at `[player base]#/demo/[id]` while FormREC runs (`formrec_demos` returns the full link; demos need no token).', '')
  out.push('| Id | Title | Kind | Chapters | Point a person at it for |', '| --- | --- | --- | --- | --- |')
  for (const d of demos) {
    const chapters = (d.chapters ?? []).map((c) => c.title).join(', ') || 'none'
    out.push(`| \`${d.id}\` | ${oneLine(d.title)} | ${d.kind} | ${oneLine(chapters)} | ${oneLine(d.pointAt)} |`)
  }
  out.push('', '## Command line equivalents', '')
  out.push('`formrec validate FILE`, `record FILE [--base-url URL] [--headed]`, `list`, `url` (the app\'s address with the run\'s token; `--rotate-player-links` stops every player link given so far), `serve [--codebase DIR] [--repo-url URL] [--open]`, `agents install|status|sync`. Output is the same JSON the tools return. The guide, the demos and the feature tools are MCP only.')
  return out.join('\n') + '\n'
}

/** feature-tools.md: every tool a feature module registers (src/features/<id>/index.ts), from the live server. */
export function featureToolsMarkdown(tools: ToolInfo[]): string {
  const features = sortTools(tools.filter((t) => t.name.startsWith('formrec_') && !(CORE_TOOLS as readonly string[]).includes(t.name)))
  const out = ['# FormREC feature tools', '', HEAD, '']
  out.push(
    'The tools FormREC\'s feature modules add next to the core tools in tools.md: editing, transcripts, sharing, comments, the library, documents, integrations and the rest. Each carries a title and annotations; trust "Changes anything" and ask the person before a tool that removes or reaches outside FormREC. They take a recording id from `formrec_list` or `formrec_record` unless they say otherwise.',
    '',
  )
  if (features.length === 0) {
    out.push('No feature tools are registered in this build.')
    return out.join('\n') + '\n'
  }
  out.push(`${features.length} tools.`, '', '## Tools', '')
  toolSections(features, out)
  return out.join('\n').replace(/\n+$/, '') + '\n'
}

// Emoji and pictographs, by code point (the family's check).
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}\u{FE0F}]/u

/** Markdown without code spans and fenced blocks, where angle brackets are text, not tags. */
const prose = (text: string): string => text.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '')

/** Every format problem in the skills, EVALS.json and the plugin; empty when they pass. */
export function skillProblems(root: string): string[] {
  const bad: string[] = []
  for (const skill of SKILLS) {
    const dir = path.join(root, '.claude', 'skills', skill)
    if (!existsSync(path.join(dir, 'SKILL.md'))) {
      bad.push(`${skill}: SKILL.md is missing`)
      continue
    }
    const all = listFiles(dir)
    const bytes = all.reduce((n, f) => n + statSync(f).size, 0)
    if (all.length > LIMITS.files) bad.push(`${skill}: ${all.length} files, more than ${LIMITS.files}`)
    if (bytes > LIMITS.bytes) bad.push(`${skill}: ${bytes} bytes, more than ${LIMITS.bytes}`)
    for (const file of all) {
      const rel = path.relative(root, file)
      if (/\.(zip|tar|gz|tgz|7z|rar)$/i.test(file)) bad.push(`${rel}: archives are not allowed in a skill`)
      if (!/\.(md|json)$/.test(file)) continue
      const text = readFileSync(file, 'utf8')
      if (text.includes('—')) bad.push(`${rel}: contains an em dash`)
      if (EMOJI.test(text)) bad.push(`${rel}: contains an emoji`)
      if (file.endsWith('.md') && /<\/?[A-Za-z][A-Za-z0-9_.:-]*>/.test(prose(text))) bad.push(`${rel}: tag-shaped text outside code (write [name] or put it in backticks)`)
      const base = path.basename(file)
      if (base === 'SKILL.md' || base === 'SUB-SKILL.md') bad.push(...frontMatterProblems(rel, text))
      if (base === 'SKILL.md' && text.split('\n').length > LIMITS.skillLines) bad.push(`${rel}: over ${LIMITS.skillLines} lines; move detail into references or sub-skills`)
    }
    bad.push(...evalsProblems(root, skill))
  }
  bad.push(...pluginProblems(root))
  return bad
}

export function frontMatterProblems(rel: string, text: string): string[] {
  const head = /^---\n([\s\S]*?)\n---\n/.exec(text)
  const fields = Object.fromEntries([...(head?.[1] ?? '').matchAll(/^(name|description): *(.*)$/gm)].map((m) => [m[1], m[2]]))
  if (!fields.name || !fields.description) return [`${rel}: front matter needs a name and a description`]
  const bad: string[] = []
  if (fields.name.length > LIMITS.name) bad.push(`${rel}: name over ${LIMITS.name} characters`)
  if (!/^[a-z0-9-]+$/.test(fields.name)) bad.push(`${rel}: name must be lower case letters, digits and dashes`)
  if (fields.description.length > LIMITS.description) bad.push(`${rel}: description over ${LIMITS.description} characters (${fields.description.length})`)
  if (/<\/?[A-Za-z][^>]*>/.test(fields.name + fields.description)) bad.push(`${rel}: an XML tag in the front matter`)
  if (fields.description.includes(': ') && !/^['"]/.test(fields.description)) bad.push(`${rel}: a colon and space in an unquoted description is not valid YAML`)
  return bad
}

interface Evals {
  skill?: string
  should_trigger?: { prompt?: string }[]
  should_not_trigger?: { prompt?: string }[]
}

function evalsProblems(root: string, skill: string): string[] {
  const file = path.join(root, '.claude', 'skills', skill, 'EVALS.json')
  const rel = path.relative(root, file)
  if (!existsSync(file)) return [`${rel}: missing (trigger tests for the skill)`]
  let data: Evals
  try {
    data = JSON.parse(readFileSync(file, 'utf8')) as Evals
  } catch {
    return [`${rel}: not JSON`]
  }
  const bad: string[] = []
  if (data.skill !== skill) bad.push(`${rel}: "skill" must be ${skill}`)
  for (const key of ['should_trigger', 'should_not_trigger'] as const) {
    const list = data[key]
    if (!Array.isArray(list) || list.length < 3) bad.push(`${rel}: ${key} needs at least three prompts`)
    else if (list.some((p) => typeof p.prompt !== 'string' || p.prompt.length < 10)) bad.push(`${rel}: every ${key} entry needs a prompt`)
  }
  return bad
}

export const PLUGIN = path.join('.claude-plugin', 'plugin.json')
export const MARKETPLACE = path.join('.claude-plugin', 'marketplace.json')

interface Plugin {
  name?: string
  description?: string
  version?: string
  skills?: string[]
  mcpServers?: Record<string, { command?: string; args?: string[] }>
}

/** The Claude Code plugin: its manifest names the skills that exist and the formrec server; the marketplace lists it. */
export function pluginProblems(root: string): string[] {
  const bad: string[] = []
  let plugin: Plugin
  try {
    plugin = JSON.parse(readFileSync(path.join(root, PLUGIN), 'utf8')) as Plugin
  } catch {
    return [`${PLUGIN}: missing or not JSON`]
  }
  if (plugin.name !== NAME) bad.push(`${PLUGIN}: name must be ${NAME}`)
  if (!plugin.description || plugin.description.length > LIMITS.description) bad.push(`${PLUGIN}: needs a description of at most ${LIMITS.description} characters`)
  if (plugin.version !== undefined) bad.push(`${PLUGIN}: no version here (the version sites are listed in CLAUDE.md; Claude Code reads the git commit)`)
  const skills = plugin.skills ?? []
  for (const skill of SKILLS) if (!skills.includes(`./.claude/skills/${skill}`)) bad.push(`${PLUGIN}: skills must list ./.claude/skills/${skill}`)
  for (const s of skills) if (!existsSync(path.join(root, s, 'SKILL.md'))) bad.push(`${PLUGIN}: ${s} has no SKILL.md`)
  const server = plugin.mcpServers?.[NAME]
  if (!server?.command || !server.args?.includes('mcp')) bad.push(`${PLUGIN}: mcpServers.${NAME} must run the mcp command`)
  try {
    const market = JSON.parse(readFileSync(path.join(root, MARKETPLACE), 'utf8')) as { name?: string; owner?: { name?: string }; plugins?: { name?: string; source?: string }[] }
    if (!market.name || !market.owner?.name) bad.push(`${MARKETPLACE}: needs a name and an owner`)
    if (!market.plugins?.some((p) => p.name === NAME && p.source === './')) bad.push(`${MARKETPLACE}: must list the ${NAME} plugin with source ./`)
  } catch {
    bad.push(`${MARKETPLACE}: missing or not JSON`)
  }
  return bad
}

function listFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) out.push(...listFiles(full))
    else out.push(full)
  }
  return out
}

/** Regenerate the references and the mirror; with check, only report. Returns the drifted paths. */
export function syncFiles(root: string, references: Record<string, string>, check: boolean): string[] {
  const drift: string[] = []
  for (const [rel, want] of Object.entries(references)) {
    const file = path.join(root, rel)
    if (!existsSync(file) || readFileSync(file, 'utf8') !== want) {
      drift.push(rel)
      if (!check) {
        mkdirSync(path.dirname(file), { recursive: true })
        writeFileSync(file, want)
      }
    }
  }
  for (const skill of SKILLS) {
    const from = path.join(root, '.claude', 'skills', skill)
    const to = path.join(root, '.agents', 'skills', skill)
    if (!sameTree(from, to)) {
      drift.push(path.join('.agents', 'skills', skill))
      if (!check) {
        rmSync(to, { recursive: true, force: true })
        cpSync(from, to, { recursive: true })
      }
    }
  }
  return drift
}

export function references(tools: ToolInfo[], demos: DemoInfo[]): Record<string, string> {
  return { [REFERENCE]: toolsMarkdown(tools, demos), [FEATURE_REFERENCE]: featureToolsMarkdown(tools) }
}

/** sync [--check]: 0 when in step (or brought in step), 1 on drift or a format problem. */
export async function sync(root: string, check: boolean, log: (line: string) => void = console.log): Promise<number> {
  if (!existsSync(path.join(root, '.claude', 'skills'))) {
    log('agents: sync works in a FormREC checkout (it regenerates .claude/skills); this install has none')
    return 1
  }
  const { tools, demos } = await readServer(root)
  const drift = syncFiles(root, { ...references(tools, demos), [MANIFEST]: manifestText(root, tools) }, check)
  const problems = skillProblems(root)
  for (const p of problems) log(`agents: ${p}`)
  if (check) {
    log(drift.length ? `agents: drifted: ${drift.join(', ')} (run npm run agents:sync)` : `agents: in step (${tools.length} tools)`)
    return drift.length || problems.length ? 1 : 0
  }
  log(`agents: ${drift.length ? `updated ${drift.join(', ')}` : 'already in step'} (${tools.length} tools)`)
  return problems.length ? 1 : 0
}
