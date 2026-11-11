/**
 * Invitations and domain join on every share server (R4-23, R4-24): the LAN listener, the tunnel's origin and the
 * relay all answer through handleShareRequest, which hands these paths here.
 *   GET  /s-api/invite/:token   a page that says who invited you and with which role, and the sign-in methods when the
 *                               server has any; or JSON when asked for JSON. Reading never accepts (mail scanners
 *                               open links), so accepting is a POST:
 *   POST /s-api/invite/:token   accept. With a sign-in method set up the viewer must be signed in as the invited
 *                               email (a different email is refused and the invitation stays open); with none, the
 *                               link alone is the proof. Single use, 7 days, revocable (workspace/invitations.ts).
 *   GET  /s-api/join            whether the signed-in viewer's domain lets them join and what happens
 *   POST /s-api/join            ask to join through an approved domain: instant access as a creator, or a request an
 *                               admin approves, as the workspace's domainJoin says
 * Both answer HTML (a form post from the page) or JSON (Accept: application/json).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { sendJson } from '../../server/http.js'
import { acceptInvitation, lookupInvitation, requestJoin, type Accepted } from '../workspace/invitations.js'
import { readPeople } from '../workspace/people.js'
import { policy } from '../workspace/policy.js'
import { esc, fill, loadTemplate, signInForms, svg } from './page.js'
import { pageHeaders, sendHtml, type ListenerDeps } from './listener.js'
import { signInOptions, viewerFrom } from './viewer-auth.js'

const REASON: Record<string, string> = {
  unknown: 'This invitation link does not open anything. Ask for a new one.',
  used: 'This invitation was already used.',
  revoked: 'This invitation was cancelled. Ask for a new one.',
  expired: 'This invitation expired (they last 7 days). Ask for a new one.',
  'sign-in': 'Sign in with the invited email address to accept.',
  'wrong-email': 'You are signed in with a different email address than the one invited. Sign out and sign in with the invited address.',
}

const wantsJson = (req: IncomingMessage): boolean => String(req.headers.accept ?? '').includes('application/json')

function card(title: string, inner: string): string {
  return `<div class="sv-gate" data-sv-gate="invite"><div class="sv-gate-card"><span class="sv-gate-icon">${svg('lock', 22)}</span><h1 class="sv-gate-title">${esc(title)}</h1>${inner}</div></div>`
}

async function page(deps: ListenerDeps, res: ServerResponse, status: number, title: string, inner: string): Promise<void> {
  pageHeaders(res, 'network')
  sendHtml(res, status, fill(await loadTemplate(deps.webDir), { title, description: title }, card(title, inner), '/s/'))
}

/** Whether an open invitation, or an approved domain, makes this address worth a sign-in link (viewer-auth.ts). */
export async function mayJoin(dataDir: string, email: string, now = new Date()): Promise<boolean> {
  const e = email.trim().toLowerCase()
  const { invitations } = await readPeople(dataDir)
  if (invitations.some((i) => i.email === e && !i.usedAt && !i.revokedAt && Date.parse(i.expiresAt) > now.getTime())) return true
  const rules = await policy(dataDir)
  return rules.domainJoin !== 'off' && rules.allowedDomains.includes(e.split('@')[1] ?? '')
}

/** /s-api/invite/:token and /s-api/join. */
export async function handleInvite(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, parts: string[], method: string): Promise<void> {
  if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
  if (parts[1] === 'join') return handleJoin(deps, req, res, method)
  const token = parts[2] ?? ''
  const options = await signInOptions(deps, `/s-api/invite/${token}`)
  const signInConfigured = options.email || options.providers.length > 0
  const signed = await viewerFrom(deps, req)
  if (method === 'POST') {
    if (!deps.access.allow(`invite:${req.socket.remoteAddress ?? '?'}`, 20)) return sendJson(res, 429, { error: 'too many tries; wait a minute' })
    const result = await acceptInvitation({ dataDir: deps.dataDir, library: deps.library, now: deps.now(), signInConfigured }, token, signed ? { email: signed.email, name: signed.name } : undefined)
    return answerAccept(deps, req, res, result, signInConfigured)
  }
  const looked = await lookupInvitation(deps.dataDir, token, deps.now())
  if (!looked.ok) {
    if (wantsJson(req)) return sendJson(res, looked.status, { error: REASON[looked.reason], reason: looked.reason })
    return page(deps, res, looked.status, 'This invitation cannot be used', `<p class="sv-gate-text">${esc(REASON[looked.reason]!)}</p>`)
  }
  const inv = looked.invitation
  const signedOk = signed?.email === inv.email
  if (wantsJson(req)) return sendJson(res, 200, { email: inv.email, role: inv.role, signIn: signInConfigured, signedIn: signed?.email ?? null, canAccept: !signInConfigured || signedOk, expiresAt: inv.expiresAt })
  const intro = `<p class="sv-gate-text">You are invited as a <strong>${esc(inv.role)}</strong> with the email ${esc(inv.email)}.</p>`
  if (signInConfigured && !signed) return page(deps, res, 200, 'Accept your invitation', `${intro}<p class="sv-gate-text">Sign in with ${esc(inv.email)} to accept.</p>${signInForms(options)}`)
  if (signInConfigured && !signedOk) return page(deps, res, 200, 'Accept your invitation', `${intro}<p class="sv-gate-text">${esc(REASON['wrong-email']!)}</p><div class="sv-form"><button class="sv-btn is-primary" type="button" data-sv-signout>Sign out</button></div>`)
  return page(deps, res, 200, 'Accept your invitation', `${intro}<form class="sv-form" method="post" action="/s-api/invite/${esc(token)}" data-invite-form><button class="sv-btn is-primary" type="submit" data-invite-accept>Accept the invitation</button></form>`)
}

async function answerAccept(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, result: Accepted, signInConfigured: boolean): Promise<void> {
  if (!result.ok) {
    if (wantsJson(req)) return sendJson(res, result.status, { error: REASON[result.reason], reason: result.reason, signIn: signInConfigured })
    return page(deps, res, result.status, 'This invitation was not accepted', `<p class="sv-gate-text">${esc(REASON[result.reason]!)}</p>`)
  }
  if (wantsJson(req)) return sendJson(res, 200, { ok: true, email: result.person.email, role: result.person.role, spaces: result.spaces })
  return page(deps, res, 200, 'You joined', `<p class="sv-gate-text">Welcome, ${esc(result.person.name)}. You are in as a ${esc(result.person.role)}.</p><div class="sv-form"><a class="sv-btn is-primary" href="/">Continue</a></div>`)
}

async function handleJoin(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, method: string): Promise<void> {
  const signed = await viewerFrom(deps, req)
  const options = await signInOptions(deps, '/s-api/join')
  if (!signed) {
    if (wantsJson(req)) return sendJson(res, 401, { error: 'sign in first', signIn: true })
    return page(deps, res, 200, 'Join this workspace', `<p class="sv-gate-text">Sign in with your work email to join.</p>${signInForms(options)}`)
  }
  const rules = await policy(deps.dataDir)
  const domainOk = rules.domainJoin !== 'off' && rules.allowedDomains.includes(signed.email.split('@')[1] ?? '')
  if (method !== 'POST') {
    if (wantsJson(req)) return sendJson(res, 200, { email: signed.email, mode: rules.domainJoin, allowed: domainOk })
    if (!domainOk) return page(deps, res, 403, 'Join this workspace', '<p class="sv-gate-text">Your email domain is not approved for this workspace.</p>')
    return page(deps, res, 200, 'Join this workspace', `<form class="sv-form" method="post" action="/s-api/join" data-join-form><button class="sv-btn is-primary" type="submit" data-join-accept>${rules.domainJoin === 'instant' ? 'Join as a creator' : 'Ask to join'}</button></form>`)
  }
  if (!deps.access.allow(`join:${signed.email}`, 5)) return sendJson(res, 429, { error: 'too many tries; wait a minute' })
  const result = await requestJoin({ dataDir: deps.dataDir, now: deps.now() }, { email: signed.email, name: signed.name })
  const status = result.status === 'refused' ? 403 : 200
  if (wantsJson(req)) return sendJson(res, status, result.status === 'refused' ? { error: result.reason, status: 'refused' } : { status: result.status, role: 'person' in result ? result.person.role : undefined })
  const text = result.status === 'joined' ? 'You joined as a creator.' : result.status === 'already' ? 'You are already in this workspace.' : result.status === 'pending' ? 'Your request is with an admin. You will be in once they approve it.' : result.reason
  return page(deps, res, status, 'Join this workspace', `<p class="sv-gate-text">${esc(text)}</p>`)
}
