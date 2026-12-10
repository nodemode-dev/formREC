/**
 * The share feature's MCP tools. Handlers are plain functions (testable without a transport); `registerShareTools`
 * puts them on the stdio server. The MCP process runs apart from the app: links come from the listener the app
 * published (<data>/share/listener.json), and are empty, with a note, while sharing on the network is off.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { defaultWebDir } from '../../server/http.js'
import type { FeatureMcpDeps } from '../types.js'
import { exportPage } from './export.js'
import { EMAIL_GATE, PRIVACY, ShareInputSchema } from './model.js'
import { describe } from './routes.js'
import { queueFor } from './renditions.js'
import { runtimeFor, type Runtime } from './runtime.js'
import { draftShare, getShare, listShares, readSettings, saveShare, ShareError, stopShare } from './store.js'

type Result = { content: { type: 'text'; text: string }[]; isError?: boolean }

async function reply(work: () => Promise<unknown>): Promise<Result> {
  try {
    const value = await work()
    return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] }
  } catch (error) {
    return { content: [{ type: 'text', text: (error as Error).message }], isError: true }
  }
}

const settingsShape = {
  privacy: z.enum(PRIVACY).optional().describe('link: anyone with the link on this network; password: people with the password; people: only the emails, domains or groups listed, who sign in (an email link or OpenID Connect; a one-time code only when neither is set up); workspace: any signed-in person whose verified email is an active person of the workspace or on its allowed domains'),
  password: z.string().min(4).max(200).optional().describe('required for privacy "password"; stored only as a hash'),
  people: z.array(z.string().email()).max(200).optional().describe('emails allowed for privacy "people"'),
  domains: z.array(z.string()).max(20).optional().describe('email domains allowed for privacy "people", for example example.com'),
  message: z.string().max(500).optional().describe('a note shown above the recording'),
  expiresInDays: z.number().int().min(0).max(3650).optional().describe('the link stops working after this many days; 0 never'),
  requireEmail: z.enum(EMAIL_GATE).optional().describe('ask viewers for their email: off, ask (skippable) or require'),
  download: z.boolean().optional().describe('let viewers download the recording'),
  showViews: z.boolean().optional().describe('show the view count on the page'),
  speed: z.number().min(0.5).max(2.5).optional().describe('the recommended playback speed'),
  listed: z.boolean().optional().describe('list it on the share listener front page (link shares only)'),
}

export interface ShareToolDeps {
  deps: FeatureMcpDeps
  rt: Runtime
  now?: () => Date
}

function context(t: ShareToolDeps) {
  return { library: t.deps.library, now: t.now ?? (() => new Date()) }
}

async function note(t: ShareToolDeps): Promise<string | undefined> {
  return (await t.rt.listenerInfo()) ? undefined : 'Sharing on this network is off, so there are no links yet. Ask the person to turn it on in Settings, Sharing, or export a static page.'
}

export async function shareTool(t: ShareToolDeps, input: { id: string } & Record<string, unknown>) {
  const { id, ...rest } = input
  const rec = await t.deps.library.get(id)
  if (!rec) throw new ShareError(404, `no recording ${id}`)
  const share = await saveShare(t.deps.library, id, ShareInputSchema.parse(rest), 'agent', context(t).now())
  // The smaller qualities are made in the background; `qualities` lists the ones ready and `preparing` the progress.
  queueFor(t.deps.library).enqueue(id)
  return { ...(await describe(t.rt, context(t), id, share, rec.title)), note: await note(t) }
}

export async function shareSettingsTool(t: ShareToolDeps, input: { id: string } & Record<string, unknown>) {
  if (!(await getShare(t.deps.library, input.id))) throw new ShareError(404, `${input.id} is not shared; use formrec_share first`)
  return shareTool(t, input)
}

export async function sharesTool(t: ShareToolDeps, input: { query?: string }) {
  const q = (input.query ?? '').toLowerCase()
  const out = []
  for (const { recordingId, share } of await listShares(t.deps.library)) {
    const rec = await t.deps.library.get(recordingId).catch(() => undefined)
    if (!rec || (q && !rec.title.toLowerCase().includes(q))) continue
    out.push(await describe(t.rt, context(t), recordingId, share, rec.title))
  }
  return { shares: out, note: await note(t) }
}

export async function stopTool(t: ShareToolDeps, input: { id: string }) {
  return { id: input.id, stopped: await stopShare(t.deps.library, input.id) }
}

export async function exportTool(t: ShareToolDeps, input: { id: string; password?: string }, webDir = defaultWebDir()) {
  const rec = await t.deps.library.get(input.id)
  if (!rec) throw new ShareError(404, `no recording ${input.id}`)
  const settings = await readSettings(t.deps.dataDir)
  const share = (await getShare(t.deps.library, input.id)) ?? draftShare(settings)
  return exportPage(t.deps.library, webDir, rec, share, settings, { password: input.password })
}

export function registerShareTools(server: McpServer, deps: FeatureMcpDeps): void {
  const rt = runtimeFor({ library: deps.library, dataDir: deps.dataDir, webDir: defaultWebDir(), now: () => new Date() })
  const t: ShareToolDeps = { deps, rt }
  const id = z.string().describe('recording id from formrec_list')
  server.registerTool('formrec_share', {
    title: 'Share a recording',
    description: 'Share a recording on this network and get its links (https://<address>:<port>/v/<shareId>), its embed code, view count and the qualities the share page offers (`qualities`: heights from 360p up to the recording\'s own, made in the background; `preparing` says how far they are). Makes the share if there is none, otherwise changes it. Settings left out keep their value (new shares start from the person\'s defaults). The sharing policy may refuse link-only shares made by agents; then use a password or people.',
    inputSchema: { id, ...settingsShape },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => reply(() => shareTool(t, input)))
  server.registerTool('formrec_share_settings', {
    title: 'Change a share\'s link settings',
    description: 'Change who may watch a shared recording and how: privacy, password, people, expiry, email gate, downloads, view counts, recommended speed, listing. Fails when the recording is not shared yet.',
    inputSchema: { id, ...settingsShape },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => reply(() => shareSettingsTool(t, input)))
  server.registerTool('formrec_shares', {
    title: 'List shared recordings',
    description: 'Every shared recording with its privacy, links, expiry, views and available qualities (`qualities`). Give query to filter by title.',
    inputSchema: { query: z.string().max(200).optional() },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => reply(() => sharesTool(t, input)))
  server.registerTool('formrec_share_export', {
    title: 'Export a static share page',
    description: 'Write a self-contained share page (index.html, the player, the media, captions, chapters, transcript) the person can host on any static host or their own domain; returns its folder and a zip. With password the media and text are encrypted (AES-GCM, key from the password by PBKDF2) and the page decrypts them in the browser.',
    inputSchema: { id, password: z.string().min(4).max(200).optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => reply(() => exportTool(t, input)))
  server.registerTool('formrec_share_stop', {
    title: 'Stop sharing a recording',
    description: 'Stop sharing: the link stops working for everyone at once and cannot be brought back (a new share gets a new link). The recording itself is kept.',
    inputSchema: { id },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, (input) => reply(() => stopTool(t, input)))
}
