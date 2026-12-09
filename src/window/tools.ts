/**
 * formrec_window_commands and formrec_window_command_run: the open window's command registry for agents (bridge.ts).
 * Registered by buildServer when it is given a WindowCaller; the relay's bridge is not (no window there).
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { READ_ONLY, reply } from '../mcp/reply.js'
import type { WindowCaller } from './bridge.js'

export const WINDOW_TOOLS = ['formrec_window_commands', 'formrec_window_command_run'] as const

export function registerWindowTools(server: McpServer, caller: WindowCaller, agent: () => string): void {
  server.registerTool(
    'formrec_window_commands',
    {
      title: 'List or describe the window\'s commands',
      description:
        'Every action a person can take in the open FormREC window, as commands: pages (nav.go), menus (file.*, view.*, help.*), the studio (studio.*: start, pause, stop, camera...), drawing (annotate.*), the player (player.play, player.seek, player.panel), recording actions from the library card and player menus (recording.action), Preferences (settings.open, prefs.get, prefs.set) and each feature\'s commands. Without id: a compact list (id, label, args as `name?: type`, risk), filtered by query words. With id: that command\'s full arguments (types, allowed values, ranges) and whether it can run now. window says which page is open. Use the engine tools for data (they work without a window); use these to make the window do what the person would click.',
      inputSchema: {
        query: z.string().max(200).optional().describe('words that must all appear in the id or label, for example "studio" or "theme"'),
        id: z.string().max(120).optional().describe('describe this one command'),
        limit: z.number().int().min(1).max(500).optional().describe('at most this many (default 200)'),
      },
      annotations: READ_ONLY,
    },
    (input) => reply(() => caller.commands(input)),
  )
  server.registerTool(
    'formrec_window_command_run',
    {
      title: 'Run a window command',
      description:
        'Run one command in the open FormREC window by id with its args (see formrec_window_commands), exactly as if the person chose it: the window shows the result at once. Commands that delete, publish outside this computer, or turn on the camera, microphone or screen ask the person in the window every time and fail if they decline. Returns { ok, id, risk, value? } with what the command reports (for example prefs.get\'s values, or the page it opened). Fails when no window is open or the command cannot run now (no studio open, no recording open), saying why.',
      inputSchema: {
        id: z.string().min(1).max(120).describe('the command id, for example nav.go, studio.start or recording.action'),
        args: z.record(z.string(), z.unknown()).optional().describe('the command\'s arguments, for example { "page": "library" }'),
      },
      // Any window command: deleting and publishing outside this computer among them (each of those asks every time).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    (input) => reply(() => caller.run({ id: input.id, args: input.args, agent: agent() })),
  )
}
