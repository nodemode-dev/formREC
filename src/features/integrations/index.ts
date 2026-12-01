/**
 * The integrations feature: send a recording to the tools people work in. Routes (behind the run's token):
 *   GET    /api/integrations                       connections (secrets redacted), webhooks, recent deliveries, SDK state
 *   PUT    /api/integrations/services/:service     save a service's fields (empty secret fields keep the saved value)
 *   DELETE /api/integrations/services/:service     disconnect a service
 *   POST   /api/integrations/services/:service/test  check the connection (a test message for Slack and Teams)
 *   GET    /api/integrations/apps                  the twelve integration apps: fields (secrets as set or not), address, status (?check=1 probes the address)
 *   PUT    /api/integrations/apps/:id              { values } keep locally (0600) and push to the relay with a signed PUT /relay-api/apps/:id
 *   PUT    /api/integrations/options               { previews, publicBase }
 *   POST   /api/integrations/webhooks              { label, url, events } -> the webhook with its secret (shown once)
 *   DELETE /api/integrations/webhooks/:id          remove a webhook
 *   POST   /api/integrations/webhooks/:id/test     a signed test delivery
 *   POST   /api/integrations/events                { event: shared|viewed|commented, recording, data } for webhooks
 *   GET    /api/integrations/targets/:recording    email, Gmail, social, new-issue and rich-link links for one recording
 *                                                   (`links`: the share buttons, links.ts outgoingLinks, the one place they are built;
 *                                                   ?link= builds them around the link the Share dialog shows)
 *   POST   /api/integrations/formmd/workspaces     { address?, token? } the workspaces that token may write to in form.md (blank
 *                                                   fields use the saved ones, so the token is never sent back to the client)
 *   POST   /api/integrations/send/:recording       { to: slack|teams|jira|linear|github|formmd|confluence, note, title, transcript }
 *                                                   (formmd: the page link comes back; a second send replaces the same page)
 *   POST   /api/integrations/agent-work-item/:recording  { target?: claude|cursor|codex, assignee?: { kind: agent|person, accountId? | query? }, title?, issueType? }
 *                                                   the recording's prompt for an agent as a Jira work item, assigned to an agent account or a
 *                                                   person (agent-work-item.ts); answers { service, id, url, assignee?, truncated }
 *   GET    /api/integrations/page/:recording       ?format=md|html, the recording as a page (a download)
 *   GET    /api/integrations/meetings              upcoming meetings from the connected calendar
 *   GET    /api/integrations/cta-presets           scheduling-link CTA presets (cta-presets.ts)
 *   GET    /api/integrations/sdk                   the recorder SDK listener: on, port, waiting pairings, paired pages
 *   PUT    /api/integrations/sdk                   { enabled, port }
 *   POST   /api/integrations/sdk/pairings/:id      { approve } a page's pairing request
 *   DELETE /api/integrations/sdk/paired            ?origin= forget a paired page
 * MCP: formrec_integrations, formrec_post_message, formrec_create_issue, formrec_agent_prompt_to_jira, formrec_export_page,
 * formrec_share_links, formrec_webhook_test, formrec_meetings.
 * Webhooks fire on the library's saved, and (notices.ts) on share's new shares, views and one-time codes and engage's
 * comments, notifications and digest.
 */
import type http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { Feature, FeatureContext, FeatureMcpDeps } from '../types.js'
import type { Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { readJsonBody } from '../../server/files.js'
import {
  addWebhook, lanUrl, outgoingUrl, readConnections, recordTest, redact, removeService, removeWebhook, saveService, service, SERVICE_IDS,
  updateConnections, WEBHOOK_EVENTS, type Connections, type ServiceId, type WebhookEvent,
} from './connections.js'
import { APP_IDS, type AppId } from '../../apps/types.js'
import { AppValues, appsState, saveApp } from './apps.js'
import { subscribe } from './notices.js'
import { emailNotice } from '../mail/send.js'
import { subjectOf, type Subject } from './subject.js'
import { slackMessage, teamsMessage } from './messages.js'
import { gmail, mailto, newIssueLinks, outgoingLinks, richLinkHtml, richLinkMarkdown, social } from './links.js'
import { createIssue, type IssueService } from './issues.js'
import { AssigneeSchema, createAgentWorkItem } from './agent-work-item.js'
import { TargetSchema } from '../ai/schema.js'
import { OPEN_WORLD, reply as structuredReply } from '../../mcp/reply.js'
import { pageHtml, pageMarkdown, publishConfluence } from './pages.js'
import { formmdMe, pageIdFrom, publishToFormmd, testFormmd } from './formmd.js'
import { dispatch, readDeliveries, setSink, testWebhook } from './webhooks.js'
import { meetingsFrom, readCalendar, type Meeting } from './calendar.js'
import { CTA_PRESETS } from './cta-presets.js'
import { createSdkServer, SdkPairing } from './sdk.js'
import { recSdkReport, recsdkRoute } from './recsdk.js'
import { OutgoingError, sendOk } from './outgoing.js'

export const SEND_TARGETS = ['slack', 'teams', 'jira', 'linear', 'github', 'formmd', 'confluence'] as const
export type SendTarget = (typeof SEND_TARGETS)[number]

// --- what sends ---

export async function sendTo(library: Library, c: Connections, to: SendTarget, s: Subject, opts: { note?: string; title?: string; transcript?: boolean } = {}) {
  if (to === 'slack' || to === 'teams') {
    const svc = service(c, to)
    if (!svc) throw new OutgoingError(`${to === 'slack' ? 'Slack' : 'Teams'} is not connected: add an incoming webhook link in Settings, Integrations`)
    const message = to === 'slack' ? slackMessage(s, { previews: c.previews, note: opts.note }) : teamsMessage(s, { previews: c.previews, note: opts.note })
    if (to === 'slack' && service(c, 'slack')?.channel) (message as Record<string, unknown>)['channel'] = service(c, 'slack')!.channel
    await sendOk(to === 'slack' ? 'Slack' : 'Teams', { url: svc.webhookUrl, json: message })
    return { to, posted: true, link: s.link, local: s.local }
  }
  if (to === 'formmd') return { to, ...(await publishToFormmd(library, c, s, { transcript: opts.transcript })) }
  if (to === 'confluence') return { to, ...(await publishConfluence(c, s)) }
  return { to, ...(await createIssue(c, to as IssueService, s, opts.title)) }
}

const AgentWorkItemOutput = {
  service: z.literal('jira'),
  id: z.string().describe('the work item key, for example OPS-123'),
  url: z.string().describe('the work item in Jira'),
  assignee: z.object({ accountId: z.string(), displayName: z.string().optional(), kind: z.enum(['agent', 'person']) }).optional().describe('absent when the work item is unassigned'),
  truncated: z.boolean().describe('the prompt was cut to fit Jira\'s description limit'),
}

export const AgentWorkItemBody = z.object({
  target: TargetSchema.default('claude'),
  assignee: AssigneeSchema.optional(),
  title: z.string().max(250).optional(),
  issueType: z.string().min(1).max(60).optional(),
})

/** The prompt for an agent as a Jira work item; `prompt` reads the recording's prompt for the target (the ai feature). */
export async function sendAgentWorkItem(c: Connections, s: Subject, input: z.infer<typeof AgentWorkItemBody>, prompt: (target: z.infer<typeof TargetSchema>) => Promise<string>) {
  return createAgentWorkItem(c, s, { prompt: await prompt(input.target), assignee: input.assignee, title: input.title, issueType: input.issueType })
}

export function targets(c: Connections, s: Subject) {
  return {
    link: s.link,
    local: s.local,
    poster: s.poster,
    mailto: mailto(s),
    gmail: gmail(s),
    social: social(s),
    links: outgoingLinks(s),
    newIssue: newIssueLinks(s, c),
    richLink: { html: richLinkHtml(s), markdown: richLinkMarkdown(s), text: `${s.title} ${s.link}` },
    connected: { ...Object.fromEntries(SERVICE_IDS.map((id) => [id, service(c, id) !== undefined])), 'github-token': Boolean(service(c, 'github')?.token) },
  }
}

export async function testService(c: Connections, id: ServiceId, now = new Date()): Promise<string> {
  switch (id) {
    case 'slack':
    case 'teams': {
      const svc = service(c, id)!
      const text = 'FormREC is connected. Recordings you send here will show their title, poster and link.'
      await sendOk(id === 'slack' ? 'Slack' : 'Teams', { url: svc.webhookUrl, json: id === 'slack' ? { text } : { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: { type: 'AdaptiveCard', version: '1.4', body: [{ type: 'TextBlock', text, wrap: true }] } }] } })
      return 'a test message was posted'
    }
    case 'jira': {
      const j = service(c, 'jira')!
      const reply = await sendOk('Jira', { url: `${j.site.replace(/\/+$/, '')}/rest/api/3/myself`, headers: { Authorization: `Basic ${Buffer.from(`${j.email}:${j.token}`).toString('base64')}`, Accept: 'application/json' } })
      return `signed in as ${String((reply.json as { displayName?: string })?.displayName ?? j.email)}`
    }
    case 'linear': {
      const l = service(c, 'linear')!
      const reply = await sendOk('Linear', { url: `${(l.apiBase ?? 'https://api.linear.app').replace(/\/+$/, '')}/graphql`, headers: { Authorization: l.token }, json: { query: '{ viewer { name } }' } })
      const name = (reply.json as { data?: { viewer?: { name?: string } } })?.data?.viewer?.name
      if (!name) throw new OutgoingError('Linear did not accept the API key')
      return `signed in as ${name}`
    }
    case 'github': {
      const g = service(c, 'github')!
      await sendOk('GitHub', { url: `${(g.apiBase ?? 'https://api.github.com').replace(/\/+$/, '')}/repos/${g.repo}`, headers: { Accept: 'application/vnd.github+json', ...(g.token ? { Authorization: `Bearer ${g.token}` } : {}) } })
      return g.token ? `${g.repo} is reachable with the token` : `${g.repo} is reachable; without a token FormREC opens a prefilled new issue page`
    }
    case 'gitlab':
      return 'GitLab uses prefilled new issue links only (no token is kept)'
    case 'formmd':
      return testFormmd(service(c, 'formmd')!)
    case 'confluence': {
      const f = service(c, 'confluence')!
      await sendOk('Confluence', { url: `${f.site.replace(/\/+$/, '')}/wiki/rest/api/space/${encodeURIComponent(f.spaceKey)}`, headers: { Authorization: `Basic ${Buffer.from(`${f.email}:${f.token}`).toString('base64')}`, Accept: 'application/json' } })
      return `space ${f.spaceKey} is reachable`
    }
    case 'calendar': {
      const cal = service(c, 'calendar')!
      const list = meetingsFrom(await readCalendar(cal), now, new Date(now.getTime() + 14 * 86_400_000))
      return `${list.length} meetings in the next two weeks`
    }
  }
}

// --- meetings, cached for a minute ---

let meetingCache: { key: string; at: number; meetings: Meeting[] } | undefined

export async function upcomingMeetings(c: Connections, now = new Date(), days = 7): Promise<{ connected: boolean; meetings: Meeting[]; remindMinutes: number; error?: string }> {
  const cal = service(c, 'calendar')
  if (!cal) return { connected: false, meetings: [], remindMinutes: 2 }
  const key = JSON.stringify([cal.url, cal.file, days])
  if (meetingCache && meetingCache.key === key && now.getTime() - meetingCache.at < 60_000) return { connected: true, meetings: meetingCache.meetings.filter((m) => new Date(m.end) > now), remindMinutes: cal.remindMinutes }
  try {
    const meetings = meetingsFrom(await readCalendar(cal), now, new Date(now.getTime() + days * 86_400_000))
    meetingCache = { key, at: now.getTime(), meetings }
    return { connected: true, meetings, remindMinutes: cal.remindMinutes }
  } catch (error) {
    return { connected: true, meetings: [], remindMinutes: cal.remindMinutes, error: (error as Error).message }
  }
}

// --- routes ---

function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
  return true
}

async function body<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  return schema.parse(await readJsonBody(req, 64 * 1024).catch(() => ({})))
}

/** A link a person's page may name: http or https, no credentials, of reasonable length. */
function httpLink(value: string): boolean {
  try {
    const u = new URL(value)
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password && value.length <= 2000
  } catch {
    return false
  }
}

async function recordingOf(library: Library, id: string): Promise<Recording | undefined> {
  try {
    return await library.get(id)
  } catch {
    return undefined
  }
}

const SdkInput = z.object({ enabled: z.boolean(), port: z.number().int().min(1024).max(65535).optional() })

/** The SDK listener's life (start, stop, turned on and off from Settings). */
class SdkControl {
  server: http.Server | undefined
  port: number | undefined
  error: string | undefined
  constructor(readonly ctx: FeatureContext, readonly pairing: SdkPairing) {}

  async apply(enabled: boolean, port: number): Promise<void> {
    await this.close()
    this.error = undefined
    if (!enabled) return
    const server = createSdkServer({
      library: this.ctx.library, pairing: this.pairing, webDir: this.ctx.webDir,
      playerBase: () => (this.ctx.port() ? `http://127.0.0.1:${this.ctx.port()}/` : undefined),
    })
    await new Promise<void>((resolve) => {
      server.once('error', (e: Error) => { this.error = e.message; resolve() })
      server.listen(port, '127.0.0.1', () => resolve())
    })
    if (this.error) return
    const address = server.address()
    this.server = server
    this.port = address && typeof address === 'object' ? address.port : port
  }

  async close(): Promise<void> {
    const s = this.server
    this.server = undefined
    this.port = undefined
    if (s) {
      s.closeAllConnections()
      await new Promise<void>((r) => s.close(() => r()))
    }
  }
}

/** Each app's SDK listener (tests run several apps in one process). */
const controls = new Map<FeatureContext, SdkControl>()

function routes(ctx: FeatureContext) {
  const pairing = new SdkPairing(ctx.dataDir)
  const sdk = new SdkControl(ctx, pairing)
  controls.set(ctx, sdk)
  const playerBase = () => (ctx.port() ? `http://127.0.0.1:${ctx.port()}/` : undefined)
  const subject = async (c: Connections, rec: Recording) => subjectOf(ctx.library, rec, { publicBase: c.publicBase, playerBase: playerBase() })
  const sdkState = async () => {
    const c = await readConnections(ctx.dataDir)
    return { enabled: c.sdk.enabled, port: c.sdk.port, running: sdk.port, error: sdk.error, waiting: pairing.waiting(), paired: (await pairing.paired()).map(({ origin, name, created }) => ({ origin, name, created })) }
  }

  return async (req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<boolean> => {
    if (parts[1] !== 'integrations') return false
    const method = req.method ?? 'GET'
    const [, , kind, arg, extra] = parts
    try {
      if (!kind && method === 'GET') {
        const c = await readConnections(ctx.dataDir)
        return json(res, 200, { ...redact(c), deliveries: (await readDeliveries(ctx.dataDir)).slice(0, 20), sdk: await sdkState() })
      }
      if (kind === 'apps') {
        const env = { dataDir: ctx.dataDir, now: () => ctx.now() }
        if (!arg && method === 'GET') return json(res, 200, await appsState(env, url.searchParams.get('check') === '1'))
        const id = arg && (APP_IDS as readonly string[]).includes(arg) ? (arg as AppId) : undefined
        if (id && !extra && method === 'PUT') {
          const input = await body(req, AppValues)
          try {
            return json(res, 200, await saveApp(env, id, input.values))
          } catch (error) {
            return json(res, 400, { error: (error as Error).message })
          }
        }
      }
      if (kind === 'formmd' && arg === 'workspaces' && method === 'POST') {
        const input = await body(req, z.object({ address: z.string().max(2000).optional(), token: z.string().max(4000).optional() }))
        const saved = service(await readConnections(ctx.dataDir), 'formmd')
        const address = input.address?.trim() || saved?.address
        const token = input.token || saved?.token
        if (!address || !token) return json(res, 400, { error: 'enter form.md\'s address and a personal API token first' })
        if (!lanUrl(address)) return json(res, 400, { error: 'the address must be https, or http on this computer or the local network' })
        try {
          const me = await formmdMe({ address: new URL(address).origin, token })
          return json(res, 200, { user: me.user, workspaces: me.workspaces })
        } catch (error) {
          return json(res, error instanceof OutgoingError && !error.status ? 400 : 502, { error: (error as Error).message })
        }
      }
      if (kind === 'services' && arg && (SERVICE_IDS as readonly string[]).includes(arg)) {
        const id = arg as ServiceId
        if (!extra && method === 'PUT') {
          const input = await body(req, z.record(z.string(), z.unknown()))
          if (id === 'calendar' && typeof input['url'] === 'string') input['url'] = input['url'].replace(/^webcal:/i, 'https:')
          if (id === 'calendar' && typeof input['remindMinutes'] === 'string') input['remindMinutes'] = Number(input['remindMinutes'])
          meetingCache = undefined
          if (id === 'formmd' && typeof input['parentPageId'] === 'string' && input['parentPageId'].trim()) {
            const page = pageIdFrom(input['parentPageId'])
            if (!page) return json(res, 400, { error: 'the parent page is a form.md page link (.../p/<id>) or its id' })
            input['parentPageId'] = page
          }
          return json(res, 200, redact(await saveService(ctx.dataDir, id, input)))
        }
        if (!extra && method === 'DELETE') return json(res, 200, redact(await removeService(ctx.dataDir, id)))
        if (extra === 'test' && method === 'POST') {
          const c = await readConnections(ctx.dataDir)
          if (!service(c, id)) return json(res, 400, { error: `${id} is not connected` })
          try {
            const detail = await testService(c, id, ctx.now())
            await recordTest(ctx.dataDir, id, true, detail)
            return json(res, 200, { ok: true, detail })
          } catch (error) {
            await recordTest(ctx.dataDir, id, false, (error as Error).message)
            return json(res, 200, { ok: false, detail: (error as Error).message })
          }
        }
      }
      if (kind === 'options' && !arg && method === 'PUT') {
        const input = await body(req, z.object({ previews: z.boolean().optional(), publicBase: z.string().max(2000).optional() }))
        if (input.publicBase && !outgoingUrl(input.publicBase)) return json(res, 400, { error: 'the public link base must be https' })
        return json(res, 200, redact(await updateConnections(ctx.dataDir, (c) => ({ ...c, previews: input.previews ?? c.previews, publicBase: input.publicBase === '' ? undefined : input.publicBase ?? c.publicBase }))))
      }
      if (kind === 'webhooks') {
        if (!arg && method === 'POST') {
          const input = await body(req, z.object({ label: z.string().min(1).max(80), url: z.string(), events: z.array(z.enum(WEBHOOK_EVENTS)).min(1) }))
          const hook = await addWebhook(ctx.dataDir, input, ctx.now())
          return json(res, 201, { id: hook.id, label: hook.label, events: hook.events, secret: hook.secret })
        }
        if (arg && !extra && method === 'DELETE') return json(res, (await removeWebhook(ctx.dataDir, arg)) ? 200 : 404, { removed: arg })
        if (arg && extra === 'test' && method === 'POST') return json(res, 200, await testWebhook(ctx.dataDir, arg))
      }
      if (kind === 'events' && !arg && method === 'POST') {
        const input = await body(req, z.object({ event: z.enum(['shared', 'viewed', 'commented']), recording: z.string().max(100), data: z.record(z.string(), z.unknown()).optional() }))
        const rec = await recordingOf(ctx.library, input.recording)
        if (!rec) return json(res, 404, { error: `no recording ${input.recording}` })
        const c = await readConnections(ctx.dataDir)
        const s = await subject(c, rec)
        void dispatch(ctx.dataDir, input.event, { ...input.data, recording: { id: rec.id, title: s.title, link: s.link } })
        return json(res, 202, { queued: c.webhooks.filter((w) => w.events.includes(input.event)).length })
      }
      if ((kind === 'targets' || kind === 'send' || kind === 'page' || kind === 'agent-work-item') && arg) {
        const rec = await recordingOf(ctx.library, arg)
        if (!rec) return json(res, 404, { error: `no recording ${arg}` })
        const c = await readConnections(ctx.dataDir)
        const s = await subject(c, rec)
        if (kind === 'targets' && method === 'GET') {
          // ?link= is the link the Share dialog is showing (the share link with its start time); the links are built around it.
          const shown = url.searchParams.get('link')
          if (shown !== null && !httpLink(shown)) return json(res, 400, { error: 'link must be an http or https address' })
          return json(res, 200, targets(c, shown === null ? s : { ...s, link: shown }))
        }
        if (kind === 'send' && method === 'POST') {
          const input = await body(req, z.object({ to: z.enum(SEND_TARGETS), note: z.string().max(2000).optional(), title: z.string().max(250).optional(), transcript: z.boolean().optional() }))
          try {
            return json(res, 200, await sendTo(ctx.library, c, input.to, s, input))
          } catch (error) {
            return json(res, error instanceof OutgoingError && !error.status ? 400 : 502, { error: (error as Error).message })
          }
        }
        if (kind === 'agent-work-item' && method === 'POST') {
          const input = await body(req, AgentWorkItemBody)
          try {
            const { engineFor } = await import('../ai/index.js')
            const { agentPromptText } = await import('../ai/prompt-text.js')
            return json(res, 200, await sendAgentWorkItem(c, s, input, (target) => agentPromptText(engineFor(ctx), rec.id, target)))
          } catch (error) {
            return json(res, error instanceof OutgoingError && !error.status ? 400 : 502, { error: (error as Error).message })
          }
        }
        if (kind === 'page' && method === 'GET') {
          const html = url.searchParams.get('format') === 'html'
          const name = `${rec.id}.${html ? 'html' : 'md'}`
          res.writeHead(200, { 'Content-Type': html ? 'text/html; charset=utf-8' : 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'" })
          res.end(html ? pageHtml(s) : pageMarkdown(s))
          return true
        }
      }
      if (kind === 'meetings' && !arg && method === 'GET') return json(res, 200, await upcomingMeetings(await readConnections(ctx.dataDir), ctx.now()))
      if (kind === 'cta-presets' && !arg && method === 'GET') return json(res, 200, CTA_PRESETS)
      if (kind === 'sdk') {
        if (!arg && method === 'GET') return json(res, 200, await sdkState())
        if (!arg && method === 'PUT') {
          const input = await body(req, SdkInput)
          const c = await updateConnections(ctx.dataDir, (x) => ({ ...x, sdk: { enabled: input.enabled, port: input.port ?? x.sdk.port } }))
          await sdk.apply(c.sdk.enabled, c.sdk.port)
          return json(res, 200, await sdkState())
        }
        if (arg === 'pairings' && extra && method === 'POST') {
          const input = await body(req, z.object({ approve: z.boolean() }))
          return json(res, (await pairing.decide(extra, input.approve)) ? 200 : 404, await sdkState())
        }
        if (arg === 'paired' && method === 'DELETE') {
          await pairing.unpair(url.searchParams.get('origin') ?? '')
          return json(res, 200, await sdkState())
        }
      }
      if (kind === 'recsdk' && (await recsdkRoute({ dataDir: ctx.dataDir, now: () => ctx.now() }, req, res, parts.slice(3)))) return true
      return json(res, 404, { error: 'no such integrations route' })
    } catch (error) {
      if (error instanceof z.ZodError) return json(res, 400, { error: error.issues.map((i) => `${i.path.join('.') || 'value'}: ${i.message}`) })
      throw error
    }
  }
}

const listeners = new Map<FeatureContext, (rec: Recording) => void>()
const unsubscribers = new Map<FeatureContext, () => void>()

async function start(ctx: FeatureContext): Promise<void> {
  const playerBase = () => (ctx.port() ? `http://127.0.0.1:${ctx.port()}/` : undefined)
  const fire = (event: WebhookEvent, data: Record<string, unknown>) => {
    void dispatch(ctx.dataDir, event, data).catch(() => undefined)
    // The email-style notices also go out by email from the person's own account when mail is set up (no middleman).
    void emailNotice(ctx.dataDir, event, data)
  }
  // Share's new shares, views and one-time codes, and engage's notifications and digest (notices.ts).
  unsubscribers.get(ctx)?.()
  unsubscribers.set(ctx, subscribe(ctx, fire, async (rec) => {
    const c = await readConnections(ctx.dataDir)
    const s = await subjectOf(ctx.library, rec, { publicBase: c.publicBase, playerBase: playerBase() })
    return { id: rec.id, title: s.title, link: s.link }
  }))
  const onSaved = (rec: Recording) => {
    void (async () => {
      const c = await readConnections(ctx.dataDir)
      if (!c.webhooks.some((w) => w.events.includes('saved'))) return
      const s = await subjectOf(ctx.library, rec, { publicBase: c.publicBase, playerBase: playerBase() })
      fire('saved', { recording: { id: rec.id, title: s.title, link: s.link, durationMs: rec.durationMs, createdAt: rec.createdAt } })
    })().catch(() => undefined)
  }
  ctx.events.on('saved', onSaved)
  listeners.set(ctx, onSaved)
  setSink((event, data) => fire(event, data))
  const c = await readConnections(ctx.dataDir)
  const sdk = controls.get(ctx)
  if (c.sdk.enabled && sdk) await sdk.apply(true, c.sdk.port)
}

/** Stops every app this module started (the feature contract's stop takes no context). */
async function stop(): Promise<void> {
  for (const [ctx, onSaved] of listeners) ctx.events.off('saved', onSaved)
  listeners.clear()
  for (const off of unsubscribers.values()) off()
  unsubscribers.clear()
  setSink(undefined)
  await Promise.allSettled([...controls.values()].map((c) => c.close()))
  controls.clear()
}

// --- MCP ---

function reply(work: () => Promise<unknown>) {
  return work().then(
    (value) => ({ content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] }),
    (error: unknown) => ({ content: [{ type: 'text' as const, text: (error as Error).message }], isError: true }),
  )
}

export async function mcpSubject(deps: FeatureMcpDeps, id: string): Promise<{ c: Connections; s: Subject }> {
  const rec = await recordingOf(deps.library, id)
  if (!rec) throw new Error(`no recording ${id}; formrec_list gives the ids`)
  const c = await readConnections(deps.dataDir)
  return { c, s: await subjectOf(deps.library, rec, { publicBase: c.publicBase, playerBase: await deps.playerBase().catch(() => undefined) }) }
}

function mcp(server: import('@modelcontextprotocol/sdk/server/mcp.js').McpServer, deps: FeatureMcpDeps): void {
  const recording = z.string().describe('recording id from formrec_list')
  server.registerTool('formrec_integrations', {
    title: 'List integrations',
    description: 'Which services are connected (Slack, Teams, Jira, Linear, GitHub, GitLab, form.md, Confluence, calendar), their non-secret settings and last test, the outgoing webhooks, the twelve integration apps (Slack, Google, Salesforce, HubSpot, Zendesk, Intercom, GitHub, GitLab, Jira, Linear, form.md, Figma): for each its install folder and INSTALL.md, whether it is configured, which fields are set, the public address it uses (relay or tunnel) and whether that address answers, and the recorder SDK apps (id, mode, allowed origins, key ids, guest limits, and the relay script address). Secrets are never shown. Read this before posting or creating issues.',
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, () => reply(async () => ({ ...redact(await readConnections(deps.dataDir)), apps: await appsState({ dataDir: deps.dataDir, now: () => new Date() }, true), recorderSdk: await recSdkReport(deps.dataDir) })))
  server.registerTool('formrec_post_message', {
    title: 'Post a recording to Slack or Teams',
    description: "Post a recording's link, poster, title and summary (the ai feature's summary when there is one) to the Slack or Microsoft Teams channel the person connected with an incoming webhook. Add a short note above it if useful. Fails with a clear message when the service is not connected.",
    inputSchema: { recording, to: z.enum(['slack', 'teams']), note: z.string().max(2000).optional().describe('a line above the card, for example "Here is the walkthrough of the new export"') },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, (input) => reply(async () => { const { c, s } = await mcpSubject(deps, input.recording); return sendTo(deps.library, c, input.to, s, input) }))
  server.registerTool('formrec_create_issue', {
    title: 'Create an issue from a recording',
    description: "Create a Jira work item, Linear issue or GitHub issue from a recording through the service's API with the token the person saved; the body is the ai feature's bug report when there is one, else the summary, with the link and chapters. Without a token (or with prefilledOnly) it returns a prefilled new-issue link to give the person instead, and creates nothing.",
    inputSchema: { recording, service: z.enum(['jira', 'linear', 'github']), title: z.string().max(250).optional(), prefilledOnly: z.boolean().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, (input) => reply(async () => {
    const { c, s } = await mcpSubject(deps, input.recording)
    const tokenless = input.prefilledOnly || (input.service === 'github' && !service(c, 'github')?.token) || !service(c, input.service)
    if (tokenless) {
      const link = newIssueLinks(s, c)[input.service]
      if (!link) throw new Error(`${input.service} is not connected and has no prefilled link without its site or project; ask the person to add it in Settings, Integrations`)
      return { created: false, prefilledUrl: link, note: 'Nothing was created. Give the person this link; it opens a new issue with the recording filled in.' }
    }
    return { created: true, ...(await createIssue(c, input.service, s, input.title)) }
  }))
  server.registerTool('formrec_agent_prompt_to_jira', {
    title: 'Send the prompt for an agent to Jira as a work item',
    description: "Record for agent, handed on: open the recording's prompt for an agent (formrec_agent_prompt) as a Jira work item through the Jira connection the person saved, assigned to an agent account or a person. assignee.query is a name or email looked up with Jira's Find users (kind agent matches app accounts, kind person regular accounts; an unclear match is an error naming the candidates); assignee.accountId is used as given. Without an assignee the work item is unassigned. The description holds the recording link and the prompt (cut at 30000 characters). Creates one work item per call.",
    inputSchema: {
      recording,
      target: TargetSchema.default('claude').describe('which agent the prompt is written for'),
      assignee: AssigneeSchema.optional().describe('who the work item is assigned to: { kind: "agent" | "person", accountId? | query? }'),
      title: z.string().max(250).optional(),
      issueType: z.string().min(1).max(60).optional().describe('overrides the issue type saved with the connection'),
    },
    outputSchema: AgentWorkItemOutput,
    annotations: OPEN_WORLD,
  }, (input) => structuredReply(async () => {
    const { c, s } = await mcpSubject(deps, input.recording)
    const { AiEngine } = await import('../ai/engine.js')
    const { agentPromptText } = await import('../ai/prompt-text.js')
    const engine = new AiEngine({ library: deps.library, dataDir: deps.dataDir, player: async (id) => { const base = await deps.playerBase(); return base ? `${base}#/f/${id}` : undefined } })
    return sendAgentWorkItem(c, s, input, (target) => agentPromptText(engine, input.recording, target))
  }, { structured: true }))
  server.registerTool('formrec_export_page', {
    title: 'Export a recording as a page',
    description: 'The recording as a page with its link (paste it on its own line in form.md, Confluence, Trello or Medium: form.md makes a bookmark card, Trello and Medium a player), poster, summary and chapters: Markdown or HTML returned as text, or published to form.md or Confluence with the token the person saved. Publishing to form.md writes the share link, summary, chapters as timestamped links and tasks (and the transcript when transcript is true or the person turned it on) to a page in the workspace they chose; calling it again for the same recording replaces that page body instead of making a second page, and the reply has the page link. Confluence creates a new page each time.',
    inputSchema: { recording, format: z.enum(['markdown', 'html']).default('markdown'), publish: z.enum(['formmd', 'confluence']).optional(), transcript: z.boolean().optional().describe('form.md only: include the transcript (default: the person\'s setting)') },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, (input) => reply(async () => {
    const { c, s } = await mcpSubject(deps, input.recording)
    if (input.publish === 'formmd') return publishToFormmd(deps.library, c, s, { transcript: input.transcript })
    if (input.publish) return publishConfluence(c, s)
    return input.format === 'html' ? pageHtml(s) : pageMarkdown(s)
  }))
  server.registerTool('formrec_share_links', {
    title: 'Share links for a recording',
    description: "Links that open another app with the recording filled in, without any token: mailto and Gmail compose (with the poster or GIF preview), LinkedIn, X and Facebook share intents, prefilled new-issue pages for GitHub, GitLab, Jira and Linear, and a rich link (HTML and Markdown with the poster) to paste into Salesforce, HubSpot, Zendesk, Intercom or Google Docs. 'local' true means the link only opens on this computer until the recording is shared.",
    inputSchema: { recording },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, (input) => reply(async () => { const { c, s } = await mcpSubject(deps, input.recording); return targets(c, s) }))
  server.registerTool('formrec_webhook_test', {
    title: 'Send a webhook test',
    description: 'Send one signed test delivery to an outgoing webhook (ids from formrec_integrations) and report the status. The receiver checks X-FormREC-Signature as docs/integrations.md shows.',
    inputSchema: { id: z.string().regex(/^wh-[a-f0-9]{12}$/) },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, (input) => reply(() => testWebhook(deps.dataDir, input.id)))
  server.registerTool('formrec_meetings', {
    title: 'Upcoming meetings',
    description: "The next week's meetings from the calendar the person connected (an iCalendar link or .ics file), each with its join link and the studio route that records it on this computer (#/record?mode=audio&meeting=<id>).",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, () => reply(async () => upcomingMeetings(await readConnections(deps.dataDir))))
}

export const feature: Feature = { id: 'integrations', routes, start, stop, mcp }
