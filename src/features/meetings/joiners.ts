/**
 * How the notetaker gets into each product's meeting as a named guest, from the products' own public join pages:
 * - Google Meet: open the link, type the name, "Ask to join"; a person inside admits it
 *   (https://support.google.com/meet/answer/9303069). Some Workspace admins only let signed-in people in.
 * - Microsoft Teams: "Continue on this browser", type the name, "Join now"; the lobby holds it until someone admits it
 *   (https://support.microsoft.com/office/join-a-meeting-without-an-account-in-microsoft-teams-c6efc38f-4e03-4e79-b28f-e65a4c039508).
 * - Zoom: the web client at /wc/join/<id> ("Join from your browser"), name and passcode, Join, then audio by computer.
 * - Anything else, and the test page: the first name field and the first Join button.
 * The notetaker never signs in. When a product asks for a sign-in or a verification code, that is reported as it is.
 * The page texts below are the English ones; the browser is opened with the en-US locale. They are the part most likely to
 * need an update when a product changes its page, which is why each adapter is a small table.
 */
import type { Frame, Locator, Page } from 'playwright'
import { productOfUrl, type Product } from './detect.js'

export type JoinState = 'in' | 'lobby' | 'ended' | 'denied' | 'sign-in' | 'joining'

export class MeetingError extends Error {
  constructor(message: string, readonly code: 'admit' | 'denied' | 'sign-in' | 'passcode' | 'ended' | 'page' | 'setup') {
    super(message)
  }
}

interface Adapter {
  product: Product | 'generic'
  /** The address to open (Zoom: the web client's join page). */
  open(url: string): string
  /** Clicks to make before the name step (a launcher page, a dialog). */
  before: RegExp[]
  name: RegExp[]
  joinButton: RegExp
  /** Clicks after joining (audio by computer). */
  after: RegExp[]
  lobby: RegExp
  denied: RegExp
  signIn: RegExp
  ended: RegExp
  leaveButton: RegExp
  confirmLeave?: RegExp
  chatButton?: RegExp
  chatInput: RegExp
  count?: { selector: string }
}

const COMMON_DENIED = /(denied your request|you can.t join this (video )?call|you were (denied|removed)|removed from the meeting|the host (has )?(declined|denied)|no one (responded|let you in))/i
const COMMON_ENDED = /(you left the (meeting|call)|you.ve left the (meeting|call)|the (meeting|call) (has )?ended|this meeting has been ended|meeting ended|call ended|you have left the meeting)/i

const ADAPTERS: Record<Product | 'generic', Adapter> = {
  meet: {
    product: 'meet', open: (u) => u, before: [/continue without (microphone|audio)/i, /^got it$/i],
    name: [/your name/i], joinButton: /^(ask to join|join now)$/i, after: [],
    lobby: /(asking to be let in|someone will let you in soon|waiting for the host|you.ll join when someone lets you in)/i,
    denied: COMMON_DENIED, signIn: /(sign in to join|you need to sign in|use a google account)/i, ended: COMMON_ENDED,
    leaveButton: /^leave call$/i, chatButton: /chat with everyone/i, chatInput: /send a message/i, count: { selector: '[aria-label*="Show everyone" i]' },
  },
  teams: {
    product: 'teams', open: (u) => u, before: [/continue on this browser/i, /use the web app instead/i, /continue without audio or video/i],
    name: [/type your name/i, /enter name/i], joinButton: /^join now$/i, after: [/continue without audio or video/i],
    lobby: /(someone in the meeting should let you in soon|waiting for someone to let you in|in the lobby)/i,
    denied: COMMON_DENIED, signIn: /(sign in to join|verify your email|enter your email)/i, ended: COMMON_ENDED,
    leaveButton: /^leave$/i, chatButton: /^chat$|show conversation/i, chatInput: /type a message/i, count: { selector: '#roster-button' },
  },
  zoom: {
    product: 'zoom', open: zoomWebClient, before: [/join from your browser/i, /launch meeting/i, /^i agree$/i],
    name: [/your name/i], joinButton: /^join$/i, after: [/join audio by computer/i, /^computer audio$/i],
    lobby: /(please wait, the meeting host will let you in soon|waiting room|the host will let you in)/i,
    denied: COMMON_DENIED, signIn: /(sign in to join|only authenticated users|authenticated users can join)/i, ended: /(this meeting has been ended|you have left the meeting|meeting is ended|meeting has ended)/i,
    leaveButton: /^leave$/i, confirmLeave: /^leave meeting$/i, chatButton: /^chat$|open the chat panel/i, chatInput: /type message here/i, count: { selector: '.footer-button__number-counter' },
  },
  webex: genericFor('webex'), whereby: genericFor('whereby'), jitsi: genericFor('jitsi'),
  generic: genericFor('generic'),
}

function genericFor(product: Product | 'generic'): Adapter {
  return {
    product, open: (u) => u, before: [], name: [/name/i], joinButton: /(ask to join|join now|join meeting|^join$)/i, after: [],
    lobby: /(waiting|let you in|be let in|lobby)/i, denied: COMMON_DENIED, signIn: /(sign in to join|log in to join)/i, ended: COMMON_ENDED,
    leaveButton: /^(leave|leave call|leave meeting|hang up)$/i, chatInput: /(message|chat)/i, count: { selector: '[data-testid="participant-count"]' },
  }
}

/** https://acme.zoom.us/j/123456789?pwd=abc -> https://acme.zoom.us/wc/join/123456789?pwd=abc (the web client's join page). */
export function zoomWebClient(url: string): string {
  try {
    const u = new URL(url)
    const m = /^\/(?:j|wc\/join|wc\/\d+\/join)\/(\d{8,12})/.exec(u.pathname)
    if (m) { u.pathname = `/wc/join/${m[1]}`; return u.toString() }
  } catch { /* not a URL */ }
  return url
}

export function adapterFor(url: string): Adapter {
  return ADAPTERS[productOfUrl(url) ?? 'generic']
}

export const productName = (a: Adapter): string => (a.product === 'generic' ? 'the meeting page' : { meet: 'Google Meet', teams: 'Microsoft Teams', zoom: 'Zoom', webex: 'Webex', whereby: 'Whereby', jitsi: 'Jitsi Meet' }[a.product])

// --- looking at the page (and its frames: Zoom's web client lives in one) ---

const scopes = (page: Page): (Page | Frame)[] => [page, ...page.frames().filter((f) => f !== page.mainFrame())]

async function visible(l: Locator): Promise<boolean> {
  return l.first().isVisible({ timeout: 500 }).catch(() => false)
}

async function find(page: Page, make: (s: Page | Frame) => Locator): Promise<Locator | undefined> {
  for (const s of scopes(page)) {
    const l = make(s).first()
    if (await visible(l)) return l
  }
  return undefined
}

async function bodyText(page: Page): Promise<string> {
  const parts: string[] = []
  for (const s of scopes(page)) parts.push(await s.locator('body').innerText({ timeout: 1500 }).catch(() => ''))
  return parts.join('\n')
}

async function clickIfThere(page: Page, patterns: readonly RegExp[]): Promise<boolean> {
  let clicked = false
  for (const p of patterns) {
    const b = await find(page, (s) => s.getByRole('button', { name: p }).or(s.getByRole('link', { name: p })))
    if (b) { await b.click({ timeout: 3000 }).catch(() => undefined); clicked = true }
  }
  return clicked
}

async function nameField(page: Page, a: Adapter): Promise<Locator | undefined> {
  for (const p of a.name) {
    const f = await find(page, (s) => s.getByPlaceholder(p).or(s.getByLabel(p)))
    if (f) return f
  }
  return find(page, (s) => s.locator('input[type="text"], input:not([type])'))
}

/**
 * Put the name in and press the join button. Waits up to `ms` for the name step to show (launcher pages come first).
 * Throws a MeetingError saying what the page wants instead when it never shows.
 */
export async function join(page: Page, a: Adapter, name: string, ms = 30_000): Promise<void> {
  const until = Date.now() + ms
  let field: Locator | undefined
  while (Date.now() < until) {
    await clickIfThere(page, a.before)
    field = await nameField(page, a)
    if (field) break
    const text = await bodyText(page)
    if (a.signIn.test(text)) throw new MeetingError(`${productName(a)} wants a sign-in before anyone can join; the notetaker never signs in, so this meeting cannot be joined as a guest`, 'sign-in')
    if (COMMON_DENIED.test(text) || a.denied.test(text)) throw new MeetingError(`${productName(a)} would not let a guest join this meeting`, 'denied')
    await page.waitForTimeout(500)
  }
  if (!field) throw new MeetingError(`the notetaker did not find a place to type its name on ${productName(a)}'s join page (the page may have changed, or this meeting does not allow guests)`, 'page')
  await field.fill(name, { timeout: 5000 })
  const button = await find(page, (s) => s.getByRole('button', { name: a.joinButton }))
  if (!button) throw new MeetingError(`the notetaker did not find the join button on ${productName(a)}'s join page`, 'page')
  await button.click({ timeout: 5000 })
  // A passcode the link did not carry cannot be guessed.
  await page.waitForTimeout(600)
  const pwd = await find(page, (s) => s.locator('#input-for-pwd, input[type="password"]'))
  if (pwd && !(await pwd.inputValue().catch(() => ''))) throw new MeetingError('the meeting needs a passcode that the link does not contain: use the invitation link that includes it', 'passcode')
}

/** Where the notetaker is now, from what the page shows. */
export async function stateOf(page: Page, a: Adapter): Promise<JoinState> {
  if (page.isClosed()) return 'ended'
  const text = await bodyText(page)
  if (a.ended.test(text)) return 'ended'
  if (a.denied.test(text)) return 'denied'
  const leave = await find(page, (s) => s.getByRole('button', { name: a.leaveButton }))
  if (leave) return 'in'
  if (a.lobby.test(text)) return 'lobby'
  if (a.signIn.test(text)) return 'sign-in'
  if (a.product === 'generic') {
    const stillAsking = await nameField(page, a)
    return stillAsking ? 'joining' : 'in'
  }
  return 'joining'
}

/** Clicks the page wants once inside (audio by computer). */
export async function afterJoin(page: Page, a: Adapter): Promise<void> {
  await clickIfThere(page, a.after)
}

/** How many people are in the meeting, when the page says. */
export async function participants(page: Page, a: Adapter): Promise<number | undefined> {
  if (!a.count) return undefined
  for (const s of scopes(page)) {
    const text = await s.locator(a.count.selector).first().evaluate((el) => `${el.getAttribute('aria-label') ?? ''} ${(el as HTMLElement).innerText ?? ''} ${el.getAttribute('data-count') ?? ''}`, { timeout: 800 }).catch(() => undefined)
    const n = text && /\d+/.exec(text)
    if (n) return Number(n[0])
  }
  return undefined
}

/** Post a line in the meeting chat. Returns false when the page has no chat the notetaker can reach. */
export async function postChat(page: Page, a: Adapter, text: string): Promise<boolean> {
  try {
    if (a.chatButton) await clickIfThere(page, [a.chatButton])
    const input = await find(page, (s) => s.getByRole('textbox', { name: a.chatInput }).or(s.getByPlaceholder(a.chatInput)).or(s.locator('textarea')))
    if (!input) return false
    await input.fill(text, { timeout: 4000 })
    await input.press('Enter', { timeout: 3000 })
    await page.waitForTimeout(400)
    return true
  } catch {
    return false
  }
}

export async function leave(page: Page, a: Adapter): Promise<void> {
  if (page.isClosed()) return
  const b = await find(page, (s) => s.getByRole('button', { name: a.leaveButton }))
  if (b) await b.click({ timeout: 3000 }).catch(() => undefined)
  if (a.confirmLeave) await clickIfThere(page, [a.confirmLeave])
}
