import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { GUIDE } from './guide.js'
import { getTool, listTool, recordTool, validateTool, type ToolDeps } from './tools.js'

const walkInput = {
  walkthrough: z.record(z.string(), z.unknown()).optional().describe('the walkthrough object (see froom_guide)'),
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
  const server = new McpServer({ name: 'froom', version })
  server.registerTool(
    'froom_guide',
    { description: 'How to write a froom walkthrough. Read this first.', inputSchema: {} },
    () => reply(async () => GUIDE),
  )
  server.registerTool(
    'froom_validate',
    {
      description: 'Check a walkthrough and resolve its code anchors without recording. Fix every problem before froom_record.',
      inputSchema: walkInput,
    },
    (input) => reply(() => validateTool(deps, input)),
  )
  server.registerTool(
    'froom_record',
    {
      description: 'Record a walkthrough in a headless browser and save it as a froom: video, captions, chapters linked to UI and code.',
      inputSchema: {
        ...walkInput,
        headed: z.boolean().optional().describe('show the browser window while recording'),
        baseUrl: z.string().optional().describe("override the walkthrough's baseUrl, for example a dev server's port"),
      },
    },
    (input) => reply(() => recordTool(deps, input)),
  )
  server.registerTool(
    'froom_list',
    { description: 'The saved frooms, newest first.', inputSchema: {} },
    () => reply(() => listTool(deps)),
  )
  server.registerTool(
    'froom_get',
    {
      description: 'One froom: chapters with timestamps, captions, UI anchors and resolved code (path, line, snippet, commit, link).',
      inputSchema: { id: z.string().describe('froom id from froom_list or froom_record') },
    },
    (input) => reply(() => getTool(deps, input)),
  )
  return server
}

export async function serveMcp(deps: ToolDeps, version: string): Promise<void> {
  await buildServer(deps, version).connect(new StdioServerTransport())
}
