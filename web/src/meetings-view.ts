/**
 * #/meetings: today's and the last 30 days' meetings from every connected calendar. Each row has a record switch (the
 * auto-record rule sets it, the person's choice overrides it), Join, Send FormRec Notetaker and Record (this computer's
 * Meeting mode, #/record/meeting?meeting=<id>). Above the list: Record a meeting by pasting a link, the auto-record
 * rule, and the notetaker's runs. The view waits for its data before it is drawn, so it appears whole; later changes
 * (a run's state, the "in 5 min" text) are made in place. Rows keep the integrations view's data attributes.
 */
import { h, safeHref } from './dom.js'
import { button, icon, relabel, toggle } from './view-kit.js'
import { meetings, setText, type MeetingRow, type Rule, type Run, type View } from './meetings-api.js'
import { groupMeetings, RUN_LABELS, runActive, sourceLabel } from './meetings-logic.js'
import { soon } from './features/integrations-meetings.js'

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })

function runItem(r: Run): HTMLElement {
  const stop = button('Stop', 'stop', { class: 'rv-btn', 'data-mt-run-stop': r.id })
  stop.addEventListener('click', () => { stop.disabled = true; void meetings.stop(r.id).catch(() => undefined) })
  const open = h('a', { class: 'rv-btn', href: '#/', 'data-mt-run-open': r.id }, icon('film', 14), h('span', { class: 'rv-label' }, 'Open'))
  return h('li', { class: 'mt-run', 'data-mt-run': r.id },
    h('span', { class: 'mt-run-dot', 'aria-hidden': 'true' }),
    h('div', { class: 'mt-run-main' }, h('strong', { class: 'mt-run-title' }, ''), h('span', { class: 'mt-run-detail' }, '')),
    stop, open)
}

/** Fill a run's row in place. */
export function fillRun(li: HTMLElement, r: Run): void {
  if (li.dataset['state'] !== r.state) li.dataset['state'] = r.state
  setText(li.querySelector('.mt-run-title'), `${r.title}: ${RUN_LABELS[r.state] ?? r.state}`)
  setText(li.querySelector('.mt-run-detail'), r.error ?? r.recapNote ?? r.detail)
  const stop = li.querySelector<HTMLButtonElement>('[data-mt-run-stop]')
  if (stop) stop.hidden = !runActive(r)
  const open = li.querySelector<HTMLAnchorElement>('[data-mt-run-open]')
  if (open) {
    open.hidden = !r.recording
    if (r.recording) open.setAttribute('href', `#/f/${r.recording}`)
  }
}

function row(m: MeetingRow, view: View, onSend: (m: MeetingRow) => void): HTMLElement {
  const join = safeHref(m.joinUrl)
  const mark = h('input', { 'data-mt-mark': m.id, 'aria-label': `Record ${m.title}` }) as HTMLInputElement
  mark.checked = m.marked
  mark.addEventListener('change', () => void meetings.mark(m.id, mark.checked).catch(() => { mark.checked = !mark.checked }))
  const send = button('Notetaker', 'agent', { class: 'rv-btn', 'data-mt-send-meeting': m.id, title: 'Send FormREC Notetaker into this meeting' })
  send.addEventListener('click', () => onSend(m))
  send.hidden = !join || !view.notetakerAllowed
  const meta = [m.organizer, m.attendees?.length ? `${m.attendees.length} people` : undefined, sourceLabel(m.source)].filter(Boolean).join('  ')
  return h('li', { class: 'ig-meeting mt-meeting', 'data-ig-meeting': m.id, 'data-mt-source': m.source },
    h('div', { class: 'ig-meeting-when' }, h('strong', {}, m.allDay ? 'All day' : time(m.start)), h('span', {}, day(m.start))),
    h('div', { class: 'ig-meeting-main' },
      h('strong', { class: 'ig-meeting-title' }, m.title),
      h('span', { class: 'ig-meeting-meta' }, meta || ' '),
      h('span', { class: 'ig-meeting-soon', 'data-ig-meeting-soon': m.id }, soon(m.start, m.end))),
    h('div', { class: 'ig-meeting-actions' },
      h('label', { class: 'mt-mark', title: 'Record this meeting' }, toggle(mark), h('span', { class: 'mt-mark-label' }, 'Record')),
      join ? h('a', { class: 'rv-btn', href: join, target: '_blank', rel: 'noopener noreferrer', 'data-ig-join': m.id }, icon('external', 14), h('span', { class: 'rv-label' }, 'Join')) : null,
      send,
      h('a', { class: 'rv-btn rv-cta', href: m.record, 'data-ig-record': m.id }, icon('record', 14), h('span', { class: 'rv-label' }, 'Record'))))
}

function noteFor(v: View): string {
  if (v.sources.length === 0) return 'No calendar is connected. Add an iCalendar link in Settings, Integrations, or connect Google or Microsoft in Settings, Meetings.'
  const errors = Object.entries(v.errors).map(([s, e]) => `${s}: ${e}`)
  if (errors.length) return `A calendar could not be read: ${errors.join('; ')}`
  return v.meetings.length === 0 ? 'Nothing in the last 30 days or the next week.' : `${v.meetings.length} meetings from the last 30 days and the next week.`
}

export async function meetingsView(): Promise<HTMLElement> {
  let data: View
  try {
    data = await meetings.view()
  } catch (error) {
    data = { now: new Date().toISOString(), remindMinutes: 2, meetings: [], sources: [], errors: { calendar: (error as Error).message }, settings: { rule: 'manual', internalDomains: [], consent: { notice: true, message: '', postInChat: true }, notetaker: { auto: false, headless: true, name: '', admitMinutes: 10, aloneSeconds: 60, maxMinutes: 240 }, recap: { make: true, email: false } }, rules: { all: 'All meetings', internal: 'Internal meetings only', 'internal-no-1on1': 'Internal meetings without one-to-ones', manual: 'Only the meetings I choose' }, domains: [], accounts: { google: { configured: false, connected: false, clientId: '', hasSecret: false, tenant: 'common' }, microsoft: { configured: false, connected: false, clientId: '', hasSecret: false, tenant: 'common' } }, notetakerAllowed: true, runs: [] }
  }
  const allowed = typeof Notification !== 'undefined' && Notification.permission === 'granted'
  const remind = button(allowed ? `Reminders on (${data.remindMinutes} min before)` : 'Turn on reminders', 'clock', { class: 'rv-btn', 'data-ig-remind': '', disabled: allowed || typeof Notification === 'undefined' })
  remind.addEventListener('click', () => {
    void Notification.requestPermission().then((p) => {
      relabel(remind, p === 'granted' ? `Reminders on (${data.remindMinutes} min before)` : 'Reminders are blocked in this browser')
      if (p === 'granted') remind.setAttribute('disabled', '')
    })
  })

  // Record a meeting by pasting a link.
  const status = h('p', { class: 'mt-status', 'data-mt-link-status': '', 'aria-live': 'polite' }, ' ')
  const link = h('input', { class: 'mt-input', type: 'url', placeholder: 'Paste a Zoom, Meet or Teams link', 'aria-label': 'Meeting link', 'data-mt-link': '', autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement
  const sendLink = button('Send FormREC Notetaker', 'agent', { class: 'rv-btn rv-cta', 'data-mt-send': '' })
  sendLink.disabled = !data.notetakerAllowed
  const local = h('a', { class: 'rv-btn', href: '#/record/meeting', 'data-mt-local': '' }, icon('record', 14), h('span', { class: 'rv-label' }, 'Record on this computer'))
  const send = async (url: string, title?: string, meeting?: MeetingRow): Promise<void> => {
    setText(status, 'Sending the notetaker...')
    try {
      await meetings.send({ url, title, meeting: meeting ? { id: meeting.id, attendees: meeting.attendees, organizer: meeting.organizer } : undefined })
      setText(status, 'The notetaker is on its way. If the host has to let it in, it waits in the lobby.')
      status.dataset['tone'] = 'ok'
      void pollRuns()
    } catch (error) {
      setText(status, (error as Error).message)
      status.dataset['tone'] = 'bad'
    }
  }
  sendLink.addEventListener('click', () => { if (link.value.trim()) void send(link.value.trim()) })
  link.addEventListener('keydown', (e) => { if (e.key === 'Enter' && link.value.trim()) void send(link.value.trim()) })

  const rule = h('select', { class: 'mt-input', 'data-mt-rule': '', 'aria-label': 'Auto-record rule' }, ...(Object.entries(data.rules) as [Rule, string][]).map(([v, l]) => h('option', { value: v }, l))) as HTMLSelectElement
  rule.value = data.settings.rule
  rule.addEventListener('change', () => void meetings.settings({ rule: rule.value as Rule }).then(() => meetings.view()).then((v) => { for (const m of v.meetings) { const box = view.querySelector<HTMLInputElement>(`[data-mt-mark="${m.id}"]`); if (box) box.checked = m.marked } }).catch(() => undefined))
  const domains = h('p', { class: 'rv-hint mt-domains', 'data-mt-domains': '' }, data.domains.length ? `Internal means every attendee is on: ${data.domains.join(', ')}` : 'Internal needs your email domain: connect Google or Microsoft, or add it in Settings, Meetings.')

  const runs = h('ul', { class: 'mt-runs', 'data-mt-runs': '' })
  const noRuns = h('p', { class: 'mt-runs-empty', 'data-mt-runs-empty': '' }, data.notetakerAllowed ? 'No notetaker runs yet.' : 'The workspace turned FormREC Notetaker off. An admin can turn it back on in Settings, Meetings.')
  const rows = new Map<string, HTMLElement>()
  const showRuns = (list: Run[]): void => {
    for (const r of [...list].reverse()) {
      let li = rows.get(r.id)
      if (!li) { li = runItem(r); rows.set(r.id, li); runs.prepend(li) }
      fillRun(li, r)
    }
    noRuns.hidden = list.length > 0
  }
  showRuns(data.runs)
  let polling = true
  async function pollRuns(): Promise<void> {
    const r = await meetings.runs().catch(() => undefined)
    if (r && polling) showRuns(r.runs)
  }
  const runTimer = setInterval(() => void pollRuns(), 3000)

  const groups = groupMeetings(data.meetings, new Date(data.now))
  const section = (label: string, list: MeetingRow[], key: string): Node | null => list.length === 0 ? null
    : h('section', { class: 'mt-group', 'data-mt-group': key }, h('h2', { class: 'mt-group-title' }, label), h('ol', { class: 'ig-meetings', 'data-ig-meetings': key }, ...list.map((m) => row(m, data, (x) => void send(x.joinUrl!, x.title, x)))))

  const view = h('section', { class: 'rv ig-meetings-view mt-view', 'data-view': 'meetings' },
    h('header', { class: 'rv-viewhead' },
      h('div', {}, h('h1', {}, 'Meetings'), h('p', { class: 'rv-sub', 'data-ig-meetings-note': '' }, noteFor(data))),
      h('div', { class: 'rv-actions' }, remind, h('a', { class: 'rv-btn', href: '#/', 'data-settings-open': 'meetings' }, icon('editor', 14), h('span', { class: 'rv-label' }, 'Meetings settings')))),
    h('div', { class: 'mt-tools' },
      h('div', { class: 'mt-card' },
        h('h2', { class: 'mt-card-title' }, 'Record a meeting'),
        h('div', { class: 'mt-line' }, link, sendLink, local),
        status),
      h('div', { class: 'mt-card' },
        h('h2', { class: 'mt-card-title' }, 'Auto-record'),
        h('div', { class: 'mt-line' }, rule),
        domains)),
    h('div', { class: 'mt-card mt-runs-card' }, h('h2', { class: 'mt-card-title' }, 'Notetaker'), runs, noRuns),
    section('Today', groups.today, 'today'), section('Coming up', groups.upcoming, 'upcoming'), section('Last 30 days', groups.earlier, 'earlier'))

  const timer = setInterval(() => {
    for (const m of data.meetings) setText(view.querySelector(`[data-ig-meeting-soon="${m.id}"]`), soon(m.start, m.end))
  }, 30_000)
  window.addEventListener('formrec:leave', () => { clearInterval(timer); clearInterval(runTimer); polling = false }, { once: true })
  return view
}
