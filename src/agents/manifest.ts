import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { PROGRAMS } from '../dock/programs.js'
import { version } from '../version.js'
import { NAME, SKILLS } from './clients.js'
import type { ToolInfo } from './sync.js'

export const MANIFEST = path.join('agents', 'manifest.json')

function subSkills(root: string, skill: string): string[] {
  const dir = path.join(root, '.claude', 'skills', skill, 'sub-skills')
  return existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort() : []
}

function shell(root: string): string {
  const conf = JSON.parse(readFileSync(path.join(root, 'src-tauri', 'tauri.conf.json'), 'utf8')) as { mainBinaryName?: unknown }
  if (typeof conf.mainBinaryName !== 'string' || !conf.mainBinaryName) throw new Error('agents: src-tauri/tauri.conf.json has no mainBinaryName')
  return conf.mainBinaryName
}

/** agents/manifest.json, the family's description of an app for its agents, from the live tool list and the code. */
export function manifestText(root: string, tools: ToolInfo[]): string {
  const names = (list: ToolInfo[]): string[] => list.map((t) => t.name).sort()
  return `${JSON.stringify(
    {
      format: 'form-agent-manifest',
      version: 1,
      app: NAME,
      app_version: version(),
      mcp: {
        tools: names(tools),
        read_only: names(tools.filter((t) => t.annotations?.readOnlyHint === true)),
        approval_gated: names(tools.filter((t) => t.annotations?.readOnlyHint !== true)),
        transports: ['http', 'stdio'],
        launch: { binary: shell(root), args: ['run', 'mcp'] },
      },
      skills: SKILLS.map((name) => ({ name, sub_skills: subSkills(root, name) })),
      dock: { present: true, positions: ['bottom', 'right'], tabs: ['chat', 'shell', ...Object.keys(PROGRAMS)] },
      extensions: null,
    },
    null,
    2,
  )}\n`
}
