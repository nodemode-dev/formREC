import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { GUIDE } from './guide.js'
import { demosTool } from './demos.js'
import { getTool, listTool, recordTool, resolvePlayerBase, validateTool, type ToolDeps } from './tools.js'
import { FEATURES } from '../features/index.js'

const walkInput = {
  walkthrough: z.record(z.string(), z.unknown()).optional().describe('the walkthrough object (see formrec_guide)'),
  file: z.string().optional().describe('or a path to a walkthrough JSON file'),
}

type Result = { content: { type: 'text'; text: string }[]; isError?: boolean }

async function reply(work: () => Promise<unknown>): Promise<Result> {
  try {
    const value = await work()
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
    return { content: [{ type: 'text', text }] }
  } catch (error) {
    return { content: [{ type: 'text', text: (error as Error).message }], isError: true }
  }
}

export function buildServer(deps: ToolDeps, version: string): McpServer {
  const server = new McpServer({ name: 'formrec', version })
  server.registerTool(
    'formrec_guide',
    { description: 'How to write a recording walkthrough. Read this first.', inputSchema: {} },
    () => reply(async () => GUIDE),
  )
  server.registerTool(
    'formrec_validate',
    {
      description: 'Check a walkthrough and resolve its code anchors without recording. Fix every problem before formrec_record.',
      inputSchema: walkInput,
    },
    (input) => reply(() => validateTool(deps, input)),
  )
  server.registerTool(
    'formrec_record',
    {
      description: 'Record a walkthrough in a headless browser and save it as a recording: video, captions, chapters linked to UI and code.',
      inputSchema: {
        ...walkInput,
        headed: z.boolean().optional().describe('show the browser window while recording'),
        baseUrl: z.string().optional().describe("override the walkthrough's baseUrl, for example a dev server's port"),
      },
    },
    (input) => reply(() => recordTool(deps, input)),
  )
  server.registerTool(
    'formrec_list',
    { description: 'The saved recordings, newest first.', inputSchema: {} },
    () => reply(() => listTool(deps)),
  )
  server.registerTool(
    'formrec_get',
    {
      description: 'One recording: chapters with timestamps, captions, UI anchors and resolved code (path, line, snippet, commit, link).',
      inputSchema: { id: z.string().describe('recording id from formrec_list or formrec_record') },
    },
    (input) => reply(() => getTool(deps, input)),
  )
  server.registerTool(
    'formrec_demos',
    {
      description:
        'The demos that ship with FormRec: id, title, what each shows, its chapters, and the player link (#/demo/<id> on the running server) to point a person at.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () => reply(() => demosTool(deps)),
  )
  // Each feature registers its own tools (src/features/<id>/index.ts `mcp`).
  const featureDeps = { library: deps.library, dataDir: deps.library.dataDir, playerBase: () => resolvePlayerBase(deps.playerBase) }
  for (const feature of FEATURES) feature.mcp?.(server, featureDeps)
  return server
}

export async function serveMcp(deps: ToolDeps, version: string): Promise<void> {
  await buildServer(deps, version).connect(new StdioServerTransport())
}
