/**
 * The meetings feature: record calls like Loom AI for Meetings, on this computer. Routes (behind the run's token):
 *   GET    /api/meetings                         the Meetings view: the last 30 days and the next 7 from every connected calendar
 *                                                (an iCalendar link, Google Calendar, Microsoft Graph), each with its record decision
 *   PUT    /api/meetings/settings                { rule, internalDomains, consent, notetaker, recap }
 *   PUT    /api/meetings/meeting/:id             { record: true | false | null } the per-meeting toggle (null: follow the rule)
 *   GET    /api/meetings/now                     the meeting in progress and the meeting app open on this computer, and whether to offer recording
 *   GET    /api/meetings/consent                 the consent notice and the ready-to-paste chat message
 *   PUT    /api/meetings/accounts/:provider      { clientId, clientSecret?, tenant? } the owner's own OAuth client (google | microsoft)
 *   DELETE /api/meetings/accounts/:provider      forget the client and its tokens
 *   POST   /api/meetings/accounts/:provider/connect   start the PKCE sign-in through a loopback redirect -> { authUrl }
 *   GET    /api/meetings/accounts/:provider/status    { state: waiting | done | failed | none }
 *   GET    /api/meetings/notetaker               the notetaker's runs
 *   POST   /api/meetings/notetaker               { url, title?, meeting? } send FormRec Notetaker to a link
 *   POST   /api/meetings/notetaker/:run/stop     leave now and save
 *   GET    /api/meetings/recordings/:id          the meeting a recording is (meetings.json)
 *   PUT    /api/meetings/recordings/:id          { title, link?, attendees?, meetingId?, noticeShown? } mark a studio recording as a meeting
 *   POST   /api/meetings/recordings/:id/recap    make the recap document (meeting-recap.md)
 *   POST   /api/meetings/recordings/:id/email    { to? } email the recap through src/mail
 * MCP: formrec_meetings_list, formrec_meeting_recap (the notetaker itself runs in the app's server, so it is sent from the
 * Meetings view or POST /api/meetings/notetaker, not from the stdio tool process). Policy: workspace policy `notetaker`.
 * The notetaker joins marked meetings by itself only when Settings, Meetings turns that on (a one-minute check).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Feature, FeatureContext, FeatureMcpDeps } from '../types.js'
import { readJsonBody } from '../../server/files.js'
import { readSidecar, writeSidecar } from '../store.js'
import { policy } from '../workspace/policy.js'
import { readConnections, service } from '../integrations/connections.js'
import { clearMeetingCache, listMeetings, type CalendarMeeting } from './calendars.js'
import { consentInfo } from './consent.js'
import { answerNow, listWindows, type WindowList } from './detect.js'
import { MeetingError } from './joiners.js'
import { MeetingFileSchema } from './meeting-file.js'
import { beginSignIn, cancelSignIn, pendingFor } from './oauth.js'
import { emailRecap, makeRecap, RECAP_FILES } from './recap.js'
import { decide, ownerDomains, RULE_LABELS } from './rules.js'
import { NotetakerDisabled, Notetakers, ownerName } from './runs.js'
import { AccountSchema, PROVIDERS, patchSettings, publicAccounts, readAccounts, readSettings, setOverride, SettingsPatchSchema, updateAccounts, type Provider } from './settings.js'

/** One per app (tests run several apps in one process); stop() lets every run leave. */
const notetakers = new Map<FeatureContext, Notetakers>()

export function notetakersFor(ctx: FeatureContext): Notetakers {
  let n = notetakers.get(ctx)
  if (!n) { n = new Notetakers(ctx); notetakers.set(ctx, n) }
  return n
}

function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
  return true
}

async function body<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  return schema.parse(await readJsonBody(req, 64 * 1024).catch(() => ({})))
}

const isProvider = (v: string | undefined): v is Provider => (PROVIDERS as readonly string[]).includes(v ?? '')

/** The view's data: every meeting with the decision the rule and the toggle give it. */
export async function meetingsView(ctx: FeatureContext, now = ctx.now()) {
  const [settings, accounts, pol] = await Promise.all([readSettings(ctx.dataDir), readAccounts(ctx.dataDir), policy(ctx.dataDir)])
  const list = await listMeetings(ctx.dataDir, now)
  const domains = ownerDomains(settings, list.meetings, [accounts.google?.email, accounts.microsoft?.email])
  const meetings = list.meetings.map((m) => { const d = decide(m, settings, domains); return { ...m, marked: d.record, why: d.why } })
  const connections = await readConnections(ctx.dataDir)
  return {
    remindMinutes: service(connections, 'calendar')?.remindMinutes ?? 2,
    now: now.toISOString(),
    meetings,
    sources: list.sources,
    errors: list.errors,
    settings: { rule: settings.rule, internalDomains: settings.internalDomains, consent: settings.consent, notetaker: settings.notetaker, recap: settings.recap },
    rules: RULE_LABELS,
    domains: [...domains],
    accounts: publicAccounts(accounts),
    notetakerAllowed: pol.notetaker,
    runs: notetakersFor(ctx).list(),
  }
}

let windowCache: { at: number; list: WindowList } | undefined
async function windows(): Promise<WindowList> {
  if (windowCache && Date.now() - windowCache.at < 4000) return windowCache.list
  const list = await listWindows()
  windowCache = { at: Date.now(), list }
  return list
}

function routes(ctx: FeatureContext) {
  const runs = notetakersFor(ctx)
  return async (req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<boolean> => {
    if (parts[1] !== 'meetings') return false
    const method = req.method ?? 'GET'
    const [, , kind, arg, extra] = parts
    try {
      if (!kind && method === 'GET') return json(res, 200, await meetingsView(ctx))
      if (kind === 'settings' && !arg && method === 'PUT') {
        const s = await patchSettings(ctx.dataDir, await body(req, SettingsPatchSchema))
        clearMeetingCache()
        return json(res, 200, s)
      }
      if (kind === 'meeting' && arg && /^m-[a-f0-9]{16}$/.test(arg) && method === 'PUT') {
        const input = await body(req, z.object({ record: z.boolean().nullable() }))
        await setOverride(ctx.dataDir, arg, input.record)
        return json(res, 200, { id: arg, record: input.record })
      }
      if (kind === 'now' && method === 'GET') {
        const list = await listMeetings(ctx.dataDir, ctx.now()).catch(() => ({ meetings: [] as CalendarMeeting[] }))
        const settings = await readSettings(ctx.dataDir)
        return json(res, 200, { ...answerNow(list.meetings, await windows(), ctx.now()), consent: consentInfo(settings, ownerName()) })
      }
      if (kind === 'consent' && method === 'GET') return json(res, 200, consentInfo(await readSettings(ctx.dataDir), ownerName()))

      if (kind === 'accounts' && isProvider(arg)) {
        if (!extra && method === 'PUT') {
          const input = await body(req, AccountSchema.pick({ clientId: true, clientSecret: true, tenant: true }).partial({ tenant: true }))
          await updateAccounts(ctx.dataDir, (all) => ({ ...all, [arg]: { ...all[arg], clientId: input.clientId, clientSecret: input.clientSecret || all[arg]?.clientSecret, tenant: input.tenant ?? all[arg]?.tenant ?? 'common' } }))
          clearMeetingCache()
          return json(res, 200, publicAccounts(await readAccounts(ctx.dataDir)))
        }
        if (!extra && method === 'DELETE') {
          cancelSignIn(arg)
          await updateAccounts(ctx.dataDir, (all) => { const next = { ...all }; delete next[arg]; return next })
          clearMeetingCache()
          return json(res, 200, publicAccounts(await readAccounts(ctx.dataDir)))
        }
        if (extra === 'connect' && method === 'POST') {
          try {
            const p = await beginSignIn(ctx.dataDir, arg)
            return json(res, 200, { authUrl: p.authUrl, redirectUri: p.redirectUri })
          } catch (error) {
            return json(res, 400, { error: (error as Error).message })
          }
        }
        if (extra === 'status' && method === 'GET') {
          const p = pendingFor(arg)
          if (p?.state === 'done') clearMeetingCache()
          return json(res, 200, { state: p?.state ?? 'none', error: p?.error, accounts: publicAccounts(await readAccounts(ctx.dataDir)) })
        }
      }

      if (kind === 'notetaker') {
        if (!arg && method === 'GET') return json(res, 200, { allowed: (await policy(ctx.dataDir)).notetaker, runs: runs.list() })
        if (!arg && method === 'POST') {
          const input = await body(req, z.object({
            url: z.string().min(8).max(2000), title: z.string().max(200).optional(),
            meeting: z.object({ id: z.string().regex(/^m-[a-f0-9]{16}$/).optional(), attendees: z.array(z.string().max(320)).max(200).optional(), organizer: z.string().max(200).optional(), start: z.string().optional(), end: z.string().optional() }).optional(),
          }))
          try {
            return json(res, 202, await runs.start(input))
          } catch (error) {
            if (error instanceof NotetakerDisabled) return json(res, 403, { error: error.message })
            if (error instanceof MeetingError) return json(res, 400, { error: error.message })
            throw error
          }
        }
        if (arg && extra === 'stop' && method === 'POST') return json(res, runs.stop(arg) ? 200 : 404, { stopped: arg })
      }

      if (kind === 'recordings' && arg && /^[a-z0-9][a-z0-9-]{0,80}$/.test(arg)) {
        if (!(await ctx.library.exists(arg))) return json(res, 404, { error: `no recording ${arg}` })
        if (!extra && method === 'GET') return json(res, 200, (await readSidecar(ctx.library, arg, 'meetings', MeetingFileSchema)) ?? null)
        if (!extra && method === 'PUT') {
          const input = await body(req, z.object({
            title: z.string().max(300), link: z.string().max(2000).optional(), attendees: z.array(z.string().max(320)).max(200).optional(),
            meetingId: z.string().regex(/^m-[a-f0-9]{16}$/).optional(), noticeShown: z.boolean().optional(), organizer: z.string().max(200).optional(),
          }))
          const rec = await ctx.library.get(arg)
          const consent = consentInfo(await readSettings(ctx.dataDir), ownerName())
          const file = await writeSidecar(ctx.library, arg, 'meetings', MeetingFileSchema, {
            meetings: 1, via: 'this-computer', title: input.title, link: input.link, attendees: input.attendees ?? [], meetingId: input.meetingId, organizer: input.organizer,
            startedAt: rec?.createdAt ?? ctx.now().toISOString(), ended: 'left', consent: { posted: false, message: consent.message, noticeShown: input.noticeShown },
          })
          if ((await readSettings(ctx.dataDir)).recap.make) void makeRecap(runs.recap(), arg).catch(() => undefined)
          return json(res, 200, file)
        }
        if (extra === 'recap' && method === 'POST') return json(res, 200, { text: await makeRecap(runs.recap(), arg) })
        if (extra === 'email' && method === 'POST') {
          const input = await body(req, z.object({ to: z.array(z.string().max(320)).max(100).optional() }))
          return json(res, 200, await emailRecap(runs.recap(), arg, input.to))
        }
      }
      return json(res, 404, { error: 'no such meetings route' })
    } catch (error) {
      if (error instanceof z.ZodError) return json(res, 400, { error: error.issues.map((i) => `${i.path.join('.') || 'value'}: ${i.message}`) })
      throw error
    }
  }
}

// --- the auto-joiner ---

const timers = new Map<FeatureContext, NodeJS.Timeout>()
/** Meetings the auto-joiner started, per data folder: two workspaces (a live switch) can list the same event id. */
const launched = new Set<string>()
const launchKey = (ctx: FeatureContext, id: string): string => `${path.resolve(ctx.dataDir)}\0${id}`

/** One check: start the notetaker in marked meetings that are starting or on, when Settings turned auto-join on. Exported for tests. */
export async function autoTick(ctx: FeatureContext, now = ctx.now()): Promise<string[]> {
  const settings = await readSettings(ctx.dataDir)
  if (!settings.notetaker.auto || !(await policy(ctx.dataDir)).notetaker) return []
  const view = await meetingsView(ctx, now)
  const started: string[] = []
  for (const m of view.meetings) {
    if (!m.marked || !m.joinUrl || m.allDay || launched.has(launchKey(ctx, m.id))) continue
    const t = now.getTime()
    if (new Date(m.start).getTime() - 60_000 > t || new Date(m.end).getTime() <= t) continue
    launched.add(launchKey(ctx, m.id))
    try {
      await notetakersFor(ctx).start({ url: m.joinUrl, title: m.title, meeting: { id: m.id, attendees: m.attendees, organizer: m.organizer, start: m.start, end: m.end } })
      started.push(m.id)
    } catch {
      // The run list shows nothing for a link that could not start; the next meeting still gets its turn.
    }
  }
  return started
}

async function start(ctx: FeatureContext): Promise<void> {
  timers.get(ctx) && clearInterval(timers.get(ctx))
  const t = setInterval(() => void autoTick(ctx).catch(() => undefined), 30_000)
  t.unref()
  timers.set(ctx, t)
}

async function stop(): Promise<void> {
  for (const t of timers.values()) clearInterval(t)
  timers.clear()
  for (const ctx of [...notetakers.keys()]) {
    const n = notetakers.get(ctx)!
    n.stopAll()
    await n.idle()
  }
  notetakers.clear()
}

// --- MCP ---

function reply(work: () => Promise<unknown>) {
  return work().then(
    (value) => ({ content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] }),
    (error: unknown) => ({ content: [{ type: 'text' as const, text: (error as Error).message }], isError: true }),
  )
}

function mcp(server: McpServer, deps: FeatureMcpDeps): void {
  server.registerTool('formrec_meetings_list', {
    title: 'Meetings with record decisions',
    description: "The last 30 days and next 7 days of meetings from the calendars the person connected (iCalendar, Google Calendar, Microsoft Graph), each with whether it is marked to record (the auto-record rule or the person's own toggle). Read only.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, () => reply(async () => {
    const [settings, accounts] = await Promise.all([readSettings(deps.dataDir), readAccounts(deps.dataDir)])
    const list = await listMeetings(deps.dataDir)
    const domains = ownerDomains(settings, list.meetings, [accounts.google?.email, accounts.microsoft?.email])
    return { rule: settings.rule, sources: list.sources, errors: list.errors, meetings: list.meetings.map((m) => ({ id: m.id, title: m.title, start: m.start, end: m.end, joinUrl: m.joinUrl, attendees: m.attendees, marked: decide(m, settings, domains).record, why: decide(m, settings, domains).why })) }
  }))
  server.registerTool('formrec_meeting_recap', {
    title: 'Recap of a meeting recording',
    description: "Make (or read) the AI recap of a meeting recording: summary, highlights and action items as Markdown, saved beside the recording as meeting-recap.md. The recap is made with the ai feature's provider.",
    inputSchema: { recording: z.string().describe('recording id from formrec_list') },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (input) => reply(async () => {
    const { AiEngine } = await import('../ai/engine.js')
    const ai = new AiEngine({ library: deps.library, dataDir: deps.dataDir, now: () => new Date(), player: async (id) => { const base = await deps.playerBase(); return base ? `${base}#/f/${id}` : undefined } })
    return makeRecap({ library: deps.library, dataDir: deps.dataDir, ai, now: () => new Date() }, input.recording)
  }))
}

export const feature: Feature = { id: 'meetings', files: RECAP_FILES, routes, start, stop, mcp }
