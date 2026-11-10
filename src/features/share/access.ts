/**
 * Who may watch a share, decided per request from the share's settings and the viewer's cookies (R3-03, R3-10,
 * R3-12, R3-13, R3-14). Kept in memory for the life of the listener: a restart asks viewers again, which is the safe
 * direction. The cookies are HttpOnly, Secure and SameSite=Lax (an embed in a page on another site cannot use them,
 * so protected shares do not play in third-party embeds, as Loom's do not without sign-in).
 *   frs_id         the viewer's email: verified with a one-time code (people shares) or only given (the email gate)
 *   frs_pw_<share> the password of that share was given
 *   frs_ok_<share> the viewer skipped an "ask for email" gate
 * One-time codes are shown to the owner in the Share modal (GET /api/share/recordings/:id/codes) and announced on
 * `codes` so another feature (integrations) can email them.
 */
import { EventEmitter } from 'node:events'
import { randomBytes, randomInt } from 'node:crypto'
import type { Settings, Share } from './model.js'
import { expired } from './store.js'
import { gatedEmailAllowed } from '../workspace/policy.js'
import { maySeeRecording } from '../workspace/visibility.js'
import type { Gate } from './page.js'

const DAY = 86_400_000
const CODE_TTL = 15 * 60_000
const MAX_TRIES = 5

interface Identity { email: string; verified: boolean; until: number }
interface Grant { shareId: string; until: number }
export interface PendingCode { email: string; code: string; shareId: string; until: number; tries: number }

export class Access {
  private identities = new Map<string, Identity>()
  private grants = new Map<string, Grant>()
  private skips = new Map<string, Grant>()
  private codes = new Map<string, PendingCode>()
  private attempts = new Map<string, { n: number; reset: number }>()
  /** 'code' (a PendingCode) whenever a viewer asks for one. */
  readonly events = new EventEmitter<{ code: [PendingCode] }>()

  constructor(private readonly now: () => number = Date.now) {}

  /** At most `limit` tries per key per minute (passwords, codes, events). */
  allow(key: string, limit: number): boolean {
    const t = this.now()
    const a = this.attempts.get(key)
    if (!a || a.reset <= t) {
      this.attempts.set(key, { n: 1, reset: t + 60_000 })
      if (this.attempts.size > 10_000) this.attempts.clear()
      return true
    }
    a.n += 1
    return a.n <= limit
  }

  identity(cookies: Record<string, string>): Identity | undefined {
    const id = this.identities.get(cookies['frs_id'] ?? '')
    return id && id.until > this.now() ? id : undefined
  }

  setIdentity(email: string, verified: boolean): string {
    const token = randomBytes(24).toString('base64url')
    this.identities.set(token, { email, verified, until: this.now() + 30 * DAY })
    return token
  }

  grantPassword(shareId: string): string {
    const token = randomBytes(24).toString('base64url')
    this.grants.set(token, { shareId, until: this.now() + 7 * DAY })
    return token
  }

  hasPassword(cookies: Record<string, string>, shareId: string): boolean {
    const g = this.grants.get(cookies[`frs_pw_${shareId}`] ?? '')
    return Boolean(g && g.shareId === shareId && g.until > this.now())
  }

  skip(shareId: string): string {
    const token = randomBytes(18).toString('base64url')
    this.skips.set(token, { shareId, until: this.now() + 30 * DAY })
    return token
  }

  skipped(cookies: Record<string, string>, shareId: string): boolean {
    const g = this.skips.get(cookies[`frs_ok_${shareId}`] ?? '')
    return Boolean(g && g.shareId === shareId && g.until > this.now())
  }

  /** A one-time code for an email that may watch the share; undefined (and nothing stored) otherwise. */
  startCode(share: Share, settings: Settings, email: string): PendingCode | undefined {
    if (!mayWatch(share, settings, email)) return undefined
    const pending: PendingCode = { email, code: String(randomInt(0, 1_000_000)).padStart(6, '0'), shareId: share.shareId, until: this.now() + CODE_TTL, tries: 0 }
    this.codes.set(email, pending)
    try {
      this.events.emit('code', pending)
    } catch {
      // a listener's failure never fails the viewer
    }
    return pending
  }

  finishCode(email: string, code: string): boolean {
    const p = this.codes.get(email)
    if (!p || p.until <= this.now()) return false
    p.tries += 1
    if (p.tries > MAX_TRIES) {
      this.codes.delete(email)
      return false
    }
    if (p.code !== code) return false
    this.codes.delete(email)
    return true
  }

  pending(shareId: string): { email: string; code: string; expiresAt: string }[] {
    const t = this.now()
    return [...this.codes.values()].filter((p) => p.shareId === shareId && p.until > t).map((p) => ({ email: p.email, code: p.code, expiresAt: new Date(p.until).toISOString() }))
  }
}

/**
 * Whether an email may open a people share: someone the share names (an address, a domain, or a member of one of its
 * workspace groups), or anyone the workspace's gatedEmailAllowed lets through on its allowed domains. A person the
 * workspace has deactivated (Settings, People) is let through by none of these.
 */
export function mayWatch(share: Share, settings: Settings, email: string): boolean {
  const e = email.trim().toLowerCase()
  const p = settings.policy
  if (p.inactive.includes(e)) return false
  const domain = e.split('@')[1] ?? ''
  if (share.people.includes(e) || share.domains.includes(domain)) return true
  if ((share.groups ?? []).some((g) => (p.groups[g] ?? []).includes(e))) return true
  // The workspace's rule, for its allowed domains only: knowing a person does not open every people share.
  return gatedEmailAllowed(p.rules, e, () => false) && p.domains.includes(domain)
}

/**
 * Whether the workspace's policy still lets this share open, whatever it said when it was made: no open links when
 * network links are turned off or a passcode is required, and never past the longest expiry, counted from its making.
 */
export function policyCloses(share: Share, settings: Settings, now: Date): boolean {
  const rules = settings.policy.rules
  if (share.privacy === 'link' && (rules.networkLinks === 'nobody' || rules.requirePasscode)) return true
  if (rules.linkExpiryMaxDays !== null && Date.parse(share.createdAt) + rules.linkExpiryMaxDays * DAY <= now.getTime()) return true
  return false
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of (header ?? '').split(';')) {
    const at = part.indexOf('=')
    if (at < 0) continue
    const k = part.slice(0, at).trim()
    if (/^frs_[A-Za-z0-9_-]{1,40}$/.test(k)) out[k] = part.slice(at + 1).trim()
  }
  return out
}

export function cookie(name: string, value: string, days: number): string {
  return `${name}=${value}; Path=/; Max-Age=${days * 86_400}; HttpOnly; Secure; SameSite=Lax`
}

/**
 * Whether a verified email belongs to the workspace (Open to workspace, R3-07, R4-32): an active person of the
 * workspace (Settings, People) or an address on its allowed domains. A deactivated person is never let in. A
 * recording in a closed space (R4-05) opens only for that space's members: the workspace's one answer,
 * maySeeRecording, decides once the recording is known.
 */
export function mayOpenWorkspace(settings: Settings, email: string, recordingId?: string): boolean {
  const e = email.trim().toLowerCase()
  const p = settings.policy
  if (p.inactive.includes(e)) return false
  if (!(p.known.includes(e) || p.visibility.admins.includes(e) || p.rules.allowedDomains.includes(e.split('@')[1] ?? ''))) return false
  return maySeeRecording(p.visibility, e, recordingId)
}

/** Whether this email may open the share at all, whatever its audience (the listings use it). */
export function mayOpen(share: Share, settings: Settings, email: string, recordingId?: string): boolean {
  if (share.privacy === 'people') return mayWatch(share, settings, email)
  if (share.privacy === 'workspace') return mayOpenWorkspace(settings, email, recordingId)
  return false
}

/** A viewer as the gate sees them: from a sign-in session (always verified) or the older cookies. */
export interface Who { email: string; verified: boolean; session?: boolean }

/**
 * What stands between this viewer and the recording, or undefined when they may watch. `session` is the viewer's
 * sign-in (viewerFrom in viewer-auth.ts); it takes the place of the older one-time-code identity.
 */
export function gateFor(access: Access, share: Share, settings: Settings, cookies: Record<string, string>, now: Date, session?: Who, recordingId?: string): Gate | undefined {
  if (expired(share, now) || policyCloses(share, settings, now)) return 'expired'
  const who: Who | undefined = session ?? access.identity(cookies)
  if (share.privacy === 'password' && !access.hasPassword(cookies, share.shareId)) return 'password'
  if (share.privacy === 'people' && !(who?.verified && mayWatch(share, settings, who.email))) return who?.session ? 'denied' : 'people'
  if (share.privacy === 'workspace' && !(who?.verified && mayOpenWorkspace(settings, who.email, recordingId))) return who?.session ? 'denied' : 'workspace'
  if (share.requireEmail === 'require' && !who) return 'email'
  if (share.requireEmail === 'ask' && !who && !access.skipped(cookies, share.shareId)) return 'email'
  return undefined
}

/**
 * Whether previews (Open Graph, oEmbed, the poster) may show the title and picture without access (R3-24, R4-36): the
 * workspace's one previews switch ('off' none, 'public' link-only shares, 'all' every share).
 */
export function mayPreview(share: Share, settings: Settings, now: Date): boolean {
  if (expired(share, now) || policyCloses(share, settings, now)) return false
  const previews = settings.policy.rules.previews
  if (previews === 'off') return false
  return share.privacy === 'link' || previews === 'all'
}
