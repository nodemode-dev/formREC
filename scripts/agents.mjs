#!/usr/bin/env node
/**
 * node scripts/agents.mjs: the checkout's way into `formrec agents` (npm run agents, agents:sync, agents:check).
 * The code is src/agents/ (shipped in the app as `formrec agents` and `formrec-desktop cli agents`); this file only
 * runs the build of it, so it needs `npm run build` first.
 *
 *   sync [--check]   regenerate the formrec-harness tool references from the live MCP server, mirror .claude/skills
 *                    to .agents/skills, check the skills, EVALS.json and .claude-plugin; --check exits 1 on drift
 *   install [claude|codex|cursor|desktop|vscode ...] [--codebase DIR] [--node] [--dry-run]
 *   status [--snippets]
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const built = path.join(ROOT, 'dist', 'src', 'agents', 'index.js')

async function main(argv) {
  if (!existsSync(built)) {
    console.error('agents: dist/src/agents is missing; run npm run build first')
    return 1
  }
  const { runAgents } = await import(pathToFileURL(built).href)
  return runAgents(argv, { root: ROOT })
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

