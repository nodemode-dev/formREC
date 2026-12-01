/**
 * The mail feature: the owner of "send email from my own account" (src/mail has the transports; this module is the
 * Settings, Email page's API, the MCP test tool and the invitation sender). Routes (behind the run's token):
 *   GET    /api/mail                         status: configured, via, from, redacted settings, recent sends, redirect URIs
 *   PUT    /api/mail/settings                { provider?, from?, smtp?, gmail?, outlook? } secrets are write-only
 *   POST   /api/mail/test                    { to } sends a test email now; { ok, id, via } or 502 { ok:false, error }
 *   POST   /api/mail/oauth/start             { provider: gmail | outlook } -> { url, redirectUri } to open in the browser
 *   DELETE /api/mail/oauth/:provider         forget the connection (refresh token)
 *   GET    /api/mail/oauth/callback          the browser's return from Google or Microsoft; answered before the token
 *                                            check (a redirect cannot carry it), proven by the one-time `state`
 * MCP: formrec_mail_test.
 * Senders: a 'people' share emails its invitation (send.ts inviteShare, on share's `shared` news); notices (a one-time
 * code, notifications, the digest) are emailed from integrations/notices.ts through send.ts emailNotice.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Feature, FeatureContext, FeatureMcpDeps } from '../types.js'
import { sendJson } from '../../server/http.js'
import { readJsonBody } from '../../server/files.js'
import { mailStatus, sendMail } from '../../mail/index.js'
import { MailSettingsInput, applyInput, updateMailSettings } from '../../mail/settings.js'
import { disconnect, finishOAuth, forgetTokens, OAuthError, redirectUri, startOAuth, type OAuthProvider } from '../../mail/oauth.js'
import { addressOf } from '../../mail/mime.js'
import { renderCard } from '../../mail/templates.js'
import { OPEN_WORLD, reply } from '../../mcp/reply.js'
import { shareNews } from '../share/store.js'
import type { Share } from '../share/model.js'
import { inviteShare, logSend, readLog } from './send.js'

const ProviderBody = z.object({ provider: z.enum(['gmail', 'outlook']) })
const TestBody = z.object({ to: z.string().min(3).max(254) })

/** Sends a test email and says what happened. Throws the reason when it could not go. */
export async function sendTest(dataDir: string, to: string): Promise<{ ok: true; via: string; to: string }> {
  const status = await mailStatus(dataDir)
  if (!status.configured || !status.via) throw new Error(status.problem ?? 'email is not set up; choose SMTP, Gmail or Outlook in Settings, Email')
  const address = addressOf(to)
  const { html, text } = renderCard({
    preheader: 'Email from FormREC works.',
    heading: 'Email from FormREC works',
    paragraphs: ['This is a test message. FormREC sent it directly from your own email account, through no other service.', `Sent ${new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC')}.`],
    footer: 'Sent by FormREC.',
  })
  const subject = 'FormREC test email'
  try {
    const sent = await sendMail(dataDir, { to: [address], subject, text, html })
    await logSend(dataDir, { at: new Date().toISOString(), to: [address], subject, ok: true, via: sent.via }).catch(() => undefined)
    return { ok: true, via: sent.via, to: address }
  } catch (error) {
    await logSend(dataDir, { at: new Date().toISOString(), to: [address], subject, ok: false, error: (error as Error).message.slice(0, 300) }).catch(() => undefined)
    throw error
  }
}

const redirects = (port: number | undefined) => (port ? { gmail: redirectUri('gmail', port), outlook: redirectUri('outlook', port) } : undefined)

async function statusBody(ctx: Pick<FeatureContext, 'dataDir' | 'port'>) {
  return { ...(await mailStatus(ctx.dataDir)), recent: await readLog(ctx.dataDir), redirectUris: redirects(ctx.port()) }
}

function json(res: ServerResponse, status: number, body: unknown): true {
  sendJson(res, status, body)
  return true
}

function page(res: ServerResponse, status: number, title: string, line: string): true {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  }).end(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title></head><body style="font:16px system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1 style="font-size:1.3rem">${esc(title)}</h1><p>${esc(line)}</p></body></html>`)
  return true
}

/**
 * The OAuth redirect lands here with no token (a browser navigation cannot carry one). It answers only this path and
 * only a `state` FormRec made and has not used; everything else goes on to the token check.
 */
export function mailGate(): (req: IncomingMessage, res: ServerResponse, parts: string[], url: URL) => Promise<boolean> {
  return async (req, res, parts, url) => {
    if (parts[1] !== 'mail' || parts[2] !== 'oauth' || parts[3] !== 'callback' || parts.length !== 4) return false
    if (req.method !== 'GET') return json(res, 405, { error: 'GET only' })
    try {
      const done = await finishOAuth(url.searchParams)
      return page(res, 200, 'Email connected', `${done.provider === 'gmail' ? 'Gmail' : 'Outlook'} is connected${done.email ? ` as ${done.email}` : ''}. You can close this tab and go back to FormREC.`)
    } catch (error) {
      return page(res, 400, 'Email was not connected', error instanceof OAuthError ? error.message : 'the sign-in could not be finished')
    }
  }
}

function routes(ctx: FeatureContext) {
  return async (req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<boolean> => {
    if (parts[1] !== 'mail') return false
    const method = req.method ?? 'GET'
    const [, , kind, arg] = parts
    try {
      if (!kind && method === 'GET') return json(res, 200, await statusBody(ctx))
      if (kind === 'settings' && !arg && method === 'PUT') {
        const input = MailSettingsInput.parse(await readJsonBody(req, 64 * 1024).catch(() => ({})))
        await updateMailSettings(ctx.dataDir, (old) => applyInput(old, input))
        forgetTokens(ctx.dataDir)
        return json(res, 200, await statusBody(ctx))
      }
      if (kind === 'test' && !arg && method === 'POST') {
        const { to } = TestBody.parse(await readJsonBody(req, 4096).catch(() => ({})))
        try {
          return json(res, 200, await sendTest(ctx.dataDir, to))
        } catch (error) {
          return json(res, 502, { ok: false, error: (error as Error).message })
        }
      }
      if (kind === 'oauth' && arg === 'start' && method === 'POST') {
        const { provider } = ProviderBody.parse(await readJsonBody(req, 4096).catch(() => ({})))
        const port = ctx.port()
        if (!port) return json(res, 503, { error: 'the server is not listening yet' })
        return json(res, 200, await startOAuth(ctx.dataDir, provider, port))
      }
      if (kind === 'oauth' && (arg === 'gmail' || arg === 'outlook') && method === 'DELETE') {
        await disconnect(ctx.dataDir, arg as OAuthProvider)
        return json(res, 200, await statusBody(ctx))
      }
      return json(res, 404, { error: 'no such mail route' })
    } catch (error) {
      if (error instanceof z.ZodError) return json(res, 400, { error: error.issues.map((i) => `${i.path.join('.') || 'value'}: ${i.message}`).join('; ') })
      if (error instanceof OAuthError || (error instanceof Error && error.message.startsWith('not an email address'))) return json(res, 400, { error: (error as Error).message })
      throw error
    }
  }
}

// --- invitations ---

const stops = new Map<FeatureContext, () => void>()

async function start(ctx: FeatureContext): Promise<void> {
  stops.get(ctx)?.()
  const onShared = (dataDir: string, recordingId: string, share: Share) => {
    if (dataDir !== ctx.dataDir || share.privacy !== 'people') return
    void (async () => {
      const rec = await ctx.library.get(recordingId).catch(() => undefined)
      if (rec) await inviteShare(ctx, rec, share)
    })().catch(() => undefined)
  }
  shareNews.on('shared', onShared)
  stops.set(ctx, () => shareNews.off('shared', onShared))
}

async function stop(): Promise<void> {
  for (const off of stops.values()) off()
  stops.clear()
}

// --- MCP ---

function mcp(server: McpServer, deps: FeatureMcpDeps): void {
  server.registerTool('formrec_mail_test', {
    title: 'Send a test email',
    description: "Send a short test email to an address through the email account the person set up in Settings, Email (their own SMTP server, Gmail or Outlook; no other service is involved). Use it to check that email works before relying on invitations, one-time codes and notifications. Fails with the reason (not set up, refused by the server) when it cannot send. Sends exactly one message.",
    inputSchema: { to: z.string().min(3).max(254).describe('the address to send the test to, for example the person asking') },
    outputSchema: {
      ok: z.boolean().describe('true when the provider accepted the message'),
      via: z.enum(['smtp', 'gmail', 'outlook']).describe('which transport sent it'),
      to: z.string().describe('the address it was sent to'),
    },
    annotations: OPEN_WORLD,
  }, (input) => reply(() => sendTest(deps.dataDir, input.to), { structured: true }))
}

export const feature: Feature = { id: 'mail', routes, start, stop, mcp }
