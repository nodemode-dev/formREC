/**
 * Recording a call on this computer, with consent. Three always-present, fixed-position pieces (built once at load, shown
 * with the `hidden` attribute, so nothing in the page moves):
 * - the Recording indicator, always visible while a Meeting take is recording, with a Stop button;
 * - the consent dialog: the notice, a ready-to-paste message for the meeting chat (Copy), and "Start recording". It is
 *   asked before the studio's Record button starts a Meeting take (a setting: Settings, Meetings, Show a notice);
 * - the offer: when a meeting is in progress (a calendar event on now, plus its app open or only its link when windows
 *   cannot be listed) it offers to record it, or to send the notetaker.
 * While a Meeting take records, a watcher stops it when the meeting window closes or the calendar's end has passed.
 */
import { h } from './dom.js'
import { button, icon } from './view-kit.js'
import { meetings, setText, type Consent, type Now } from './meetings-api.js'
import { isMeetingLayout, meetingIdOfHash, shouldStop } from './meetings-logic.js'

const acknowledged = new Set<string>()
let pendingConsent: Consent | undefined

const indicator = h('div', { class: 'mt-indicator', 'data-meetings-indicator': '', role: 'status', hidden: true },
  h('span', { class: 'mt-indicator-dot', 'aria-hidden': 'true' }),
  h('strong', { class: 'mt-indicator-text', 'data-meetings-indicator-text': '' }, 'Recording'),
  h('span', { class: 'mt-indicator-where', 'data-meetings-indicator-where': '' }, 'this computer'))
const stopButton = button('Stop', 'stop', { class: 'mt-indicator-stop', 'data-meetings-indicator-stop': '' })
indicator.append(stopButton)
stopButton.addEventListener('click', () => requestStop())

function requestStop(): void {
  window.dispatchEvent(new CustomEvent('formrec:desktop-control', { detail: { action: 'stop' } }))
}

export function showIndicator(on: boolean, where = 'this computer'): void {
  if (indicator.hidden === !on) { setText(indicator.querySelector('[data-meetings-indicator-where]'), where); return }
  setText(indicator.querySelector('[data-meetings-indicator-where]'), where)
  indicator.hidden = !on
}

// --- the consent dialog ---

const copyButton = button('Copy message', 'link', { class: 'rv-btn', 'data-meetings-consent-copy': '' })
const messageBox = h('textarea', { class: 'mt-consent-message', readonly: true, rows: '4', 'data-meetings-consent-message': '', 'aria-label': 'Message for the meeting chat' }) as HTMLTextAreaElement
const points = h('ul', { class: 'mt-consent-points', 'data-meetings-consent-points': '' })
const startButton = button('Start recording', 'record', { class: 'rv-btn rv-cta', 'data-meetings-consent-start': '' })
const cancelButton = button('Cancel', undefined, { class: 'rv-btn', 'data-meetings-consent-cancel': '' })
const dialog = h('dialog', { class: 'mt-consent', 'data-meetings-consent': '', 'aria-labelledby': 'mt-consent-title' },
  h('h2', { id: 'mt-consent-title', class: 'mt-consent-title' }, 'Before you record this meeting'),
  points,
  h('p', { class: 'rv-hint' }, 'Paste this in the meeting chat so everyone knows:'),
  messageBox,
  h('div', { class: 'mt-consent-actions' }, copyButton, cancelButton, startButton)) as HTMLDialogElement

copyButton.addEventListener('click', () => {
  void navigator.clipboard?.writeText(messageBox.value).catch(() => undefined)
  messageBox.select()
  const label = copyButton.querySelector('.rv-label')
  setText(label, 'Copied')
  setTimeout(() => setText(label, 'Copy message'), 1500)
})

/** Ask for consent: resolves true when the person starts, false when they cancel. */
export function askConsent(consent: Consent): Promise<boolean> {
  pendingConsent = consent
  messageBox.value = consent.message
  points.replaceChildren(...consent.points.map((p) => h('li', {}, p)))
  return new Promise((resolve) => {
    const done = (ok: boolean) => { startButton.removeEventListener('click', yes); cancelButton.removeEventListener('click', no); dialog.removeEventListener('cancel', no); dialog.close(); resolve(ok) }
    const yes = () => done(true)
    const no = () => done(false)
    startButton.addEventListener('click', yes)
    cancelButton.addEventListener('click', no)
    dialog.addEventListener('cancel', no)
    if (!dialog.open) dialog.showModal()
  })
}

export const consentKey = (): string => meetingIdOfHash(location.hash) ?? 'adhoc'
export const wasAcknowledged = (): boolean => acknowledged.has(consentKey())
export const acknowledge = (): void => { acknowledged.add(consentKey()) }
export const lastConsent = (): Consent | undefined => pendingConsent

// --- the offer ---

const offerTitle = h('strong', { class: 'mt-offer-title', 'data-meetings-offer-title': '' }, ' ')
const offerText = h('span', { class: 'mt-offer-text', 'data-meetings-offer-text': '' }, ' ')
const offerRecord = h('a', { class: 'rv-btn rv-cta', href: '#/record/meeting', 'data-meetings-offer-record': '' }, icon('record', 14), h('span', { class: 'rv-label' }, 'Record'))
const offerNotetaker = button('Notetaker', 'agent', { class: 'rv-btn', 'data-meetings-offer-notetaker': '' })
const offerDismiss = button('Not now', undefined, { class: 'rv-btn', 'data-meetings-offer-dismiss': '' })
const offer = h('div', { class: 'mt-offer', 'data-meetings-offer': '', role: 'region', 'aria-label': 'A meeting is in progress', hidden: true },
  h('div', { class: 'mt-offer-main' }, offerTitle, offerText), h('div', { class: 'mt-offer-actions' }, offerRecord, offerNotetaker, offerDismiss))

const dismissed = new Set<string>()
let shown: Now | undefined
const offerKey = (n: Now): string => n.meeting?.id ?? `app-${n.app?.product}`

offerDismiss.addEventListener('click', () => { if (shown) dismissed.add(offerKey(shown)); offer.hidden = true })
offerNotetaker.addEventListener('click', () => {
  const m = shown?.meeting
  if (!m?.joinUrl) return
  offerNotetaker.disabled = true
  void meetings.send({ url: m.joinUrl, title: m.title, meeting: { id: m.id, attendees: m.attendees, organizer: m.organizer } })
    .then(() => { if (shown) dismissed.add(offerKey(shown)); offer.hidden = true })
    .catch((error: Error) => setText(offerText, error.message))
    .finally(() => { offerNotetaker.disabled = false })
})

const PRODUCTS: Record<string, string> = { zoom: 'Zoom', meet: 'Google Meet', teams: 'Microsoft Teams', webex: 'Webex', whereby: 'Whereby', jitsi: 'Jitsi Meet' }

/** Show or hide the offer for what the server sees right now. Exported for tests. */
export function applyOffer(now: Now, allowNotetaker: boolean): void {
  shown = now
  if (!now.offer || dismissed.has(offerKey(now)) || isMeetingLayout(location.hash)) { offer.hidden = true; return }
  const product = PRODUCTS[now.product ?? ''] ?? 'A'
  setText(offerTitle, now.meeting ? now.meeting.title : `${product} meeting in progress`)
  setText(offerText, now.app ? `${product} is open on this computer. Record it with its sound and your microphone?` : `${product} meeting on now. Record it on this computer?`)
  offerRecord.setAttribute('href', now.meeting?.record ?? '#/record/meeting')
  offerNotetaker.hidden = !(allowNotetaker && now.meeting?.joinUrl)
  offer.hidden = false
}

// --- stopping when the meeting ends or the person leaves ---

let watching: ReturnType<typeof setInterval> | undefined
let watchState = { seen: false, missing: 0 }

export function startWatching(): void {
  stopWatching()
  watchState = { seen: false, missing: 0 }
  const check = async (): Promise<void> => {
    const now = await meetings.now().catch(() => undefined)
    if (!now) return
    const id = meetingIdOfHash(location.hash)
    const end = id && now.meeting?.id === id ? now.meeting.end : undefined
    const verdict = shouldStop(watchState, { appOpen: Boolean(now.app), windows: now.windows, endIso: end ?? (id ? undefined : now.meeting?.end), nowMs: Date.now() })
    watchState = { seen: verdict.seen, missing: verdict.missing }
    if (verdict.stop) { stopWatching(); requestStop() }
  }
  watching = setInterval(() => void check(), 15_000)
}

export function stopWatching(): void {
  if (watching) clearInterval(watching)
  watching = undefined
}

let polling: ReturnType<typeof setInterval> | undefined
let allowNotetaker = true

async function poll(): Promise<void> {
  if (document.hidden) return
  const now = await meetings.now().catch(() => undefined)
  if (now) applyOffer(now, allowNotetaker)
}

/** The banner polls every 30 seconds in the app window (not in pages that merely load this module). */
export function startOffers(): void {
  if (polling || !document.getElementById('view')) return
  document.body.append(indicator, offer, dialog)
  polling = setInterval(() => void poll(), 30_000)
  setTimeout(() => void poll(), 8_000)
  void meetings.runs().then((r) => { allowNotetaker = r.allowed }).catch(() => undefined)
}

export function setAllowNotetaker(v: boolean): void {
  allowNotetaker = v
}
