/**
 * The workspace feature's MCP tools. The MCP server reads the folder in FORMREC_DATA (deps.dataDir) and says so in
 * every answer; switching a profile changes which folder the app opens next, never this process's.
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { FeatureMcpDeps } from '../types.js'
import { policy, PolicyPatchSchema, setPolicy } from './policy.js'
import { mcpLine, profilesView, switchProfile } from './profiles.js'
import { logActivity, readActivity } from './activity.js'
import { insights, usage } from './insights.js'
import { readSsoSummary } from '../sso/model.js'

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../cli.js')

type Result = { content: { type: 'text'; text: string }[]; isError?: boolean }
async function reply(work: () => Promise<unknown>): Promise<Result> {
  try {
    return { content: [{ type: 'text', text: JSON.stringify(await work(), null, 2) }] }
  } catch (error) {
    return { content: [{ type: 'text', text: (error as Error).message }], isError: true }
  }
}

export async function profilesTool(dataDir: string) {
  const view = await profilesView(dataDir, false)
  return {
    readingNow: path.resolve(dataDir),
    note: 'This MCP server reads the folder in FORMREC_DATA (readingNow). To work in another profile, start an MCP server with FORMREC_DATA set to its folder (connect).',
    active: view.active,
    profiles: view.profiles.map((p) => ({ id: p.id, name: p.name, dir: p.dir, active: p.active, readingNow: p.current, connect: mcpLine(CLI, p.dir) })),
  }
}

export async function switchTool(dataDir: string, id: string) {
  const { profile, restart } = await switchProfile(dataDir, id)
  await logActivity(dataDir, { actor: 'agent', action: 'profile-switched', target: id, detail: profile.dir })
  return {
    active: profile.id,
    dir: profile.dir,
    app: restart ? 'FormREC opens this profile the next time it starts (formrec serve or the desktop app, when FORMREC_DATA is not set).' : 'The app already reads this profile.',
    readingNow: path.resolve(dataDir),
    connect: mcpLine(CLI, profile.dir),
  }
}

export function registerTools(server: McpServer, deps: FeatureMcpDeps): void {
  const dataDir = deps.dataDir
  server.registerTool('formrec_profiles', {
    title: 'List library profiles',
    description: 'The library profiles (separate data folders, like Loom workspaces): which is active in the app, which folder this MCP server reads now, and the command that connects an agent to each one.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, () => reply(() => profilesTool(dataDir)))

  server.registerTool('formrec_profile_switch', {
    title: 'Switch the active profile',
    description: 'Make a profile the one the FormREC app opens (from formrec_profiles). It does not change the folder this MCP server reads; the answer gives the command to connect to that profile.',
    inputSchema: { id: z.string().describe('profile id from formrec_profiles') },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, ({ id }) => reply(() => switchTool(dataDir, id)))

  server.registerTool('formrec_activity', {
    title: 'Read the activity log',
    description: 'Who did what in this library, newest first: saved, removed, shared, exported, policy-changed, profile-switched, retention-archived, retention-trashed and more.',
    inputSchema: {
      action: z.string().optional().describe('only this action, for example saved or shared'),
      since: z.string().optional().describe('ISO date or time; only entries at or after it'),
      limit: z.number().int().min(1).max(1000).optional().describe('at most this many (default 100)'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (q) => reply(async () => ({ readingNow: path.resolve(dataDir), ...(await readActivity(dataDir, { ...q, limit: q.limit ?? 100 })) })))

  server.registerTool('formrec_policy_get', {
    title: 'Read the library policy',
    description: 'The library policy: who may make network links, default privacy for new shares, allowed email domains, link expiry, downloads, required passcode, retention rules, storage limits and per-recording defaults. With a relay, also `sso`: the verified domains (method and date), each domain\'s single sign-on connection (Enforce SSO, Domain Capture, role claim; never a secret) and whether SCIM provisioning is on, as of the last sync.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, () => reply(async () => ({ readingNow: path.resolve(dataDir), policy: await policy(dataDir), sso: (await readSsoSummary(dataDir)) ?? null })))

  server.registerTool('formrec_policy_set', {
    title: 'Change the library policy',
    description: 'Change some policy fields (the others stay). Retention rules can move old recordings to the trash on the next daily sweep, so confirm retention changes with the person first. Logged as policy-changed.',
    inputSchema: { patch: PolicyPatchSchema.describe('the fields to change, in the shape formrec_policy_get returns') },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, ({ patch }) => reply(async () => {
    const result = await setPolicy(dataDir, patch)
    if (result.changed.length) await logActivity(dataDir, { actor: 'agent', action: 'policy-changed', target: 'policy', detail: result.changed.join(', ') })
    return { readingNow: path.resolve(dataDir), changed: result.changed, policy: result.policy }
  }))

  // formrec_insights is engage's (viewer insights per recording); this one is the library-wide admin view.
  server.registerTool('formrec_library_insights', {
    title: 'Library insights',
    description: 'Counts for this library: recordings, total length, by person or agent, per month, the largest recordings, storage per profile, activity in the last 90 days, and usage against the storage limits.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, () => reply(async () => ({ readingNow: path.resolve(dataDir), ...(await insights(deps.library, dataDir)), usage: await usage(deps.library, dataDir) })))
}
