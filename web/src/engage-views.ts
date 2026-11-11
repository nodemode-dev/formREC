/**
 * The engage feature's own views: the insights hub (#/insights), notifications with the digest, requests and inline
 * replies (#/notifications), and recently watched (#/history). Each view is built whole, with every slot it fills
 * already in place (zero values, empty lists with reserved heights); data then fills text and rows in place.
 */
import { clock, h } from './dom.js'
import { icon } from './view-kit.js'
import { glyph } from './engage-widgets.js'
import { csvHref, engageJson } from './features/engage.js'

const SVG = 'http://www.w3.org/2000/svg'
const pct = (r: number) => `${Math.round(r * 100)}%`

interface Hub {
  since: string
  totals: { recordings: number; views: number; uniqueViewers: number; comments: number; reactions: number; ctaClicks: number; avgCompletion: number }
  viewsByDay: { day: string; views: number; created: number }[]
  spotlight: { id: string; title: string; views: number; completionRate: number } | null
  recordings: { recordingId: string; title: string; createdAt: string; views: number; uniqueViewers: number; completionRate: number; avgWatchMs: number; ctaClickRate: number; comments: number; reactions: number }[]
  topViewers: { viewerId: string; name: string; views: number }[]
}

interface ActivityItem { at: string; kind: string; actorName: string; recordingId?: string; detail: string }

function head(title: string, sub: string, ...tools: (Node | null)[]): HTMLElement {
  return h('header', { class: 'rv-viewhead eg-viewhead' }, h('div', {}, h('h1', {}, title), h('p', { class: 'rv-sub' }, sub)), h('div', { class: 'rv-actions' }, ...tools))
}

/** Async: the router waits, so the view arrives filled and its tables never push the panels below them. */
export async function hubView(): Promise<HTMLElement> {
  const days = h('select', { class: 'eg-input', 'data-eg-hub-days': '', 'aria-label': 'Period' },
    h('option', { value: '30' }, 'Last 30 days'), h('option', { value: '90', selected: true }, 'Last 90 days'), h('option', { value: '365' }, 'Last year')) as HTMLSelectElement
  const csv = h('a', { class: 'rv-btn rv-ghost', href: csvHref('hub/csv?days=90'), download: 'formrec-engagement.csv', 'data-eg-hub-csv': '' }, icon('download', 14), h('span', {}, 'Export CSV'))
  const tiles: [keyof Hub['totals'], string][] = [['views', 'Views'], ['uniqueViewers', 'Unique viewers'], ['avgCompletion', 'Average completion'], ['comments', 'Comments'], ['reactions', 'Reactions'], ['ctaClicks', 'CTA clicks'], ['recordings', 'Recordings']]
  const values = new Map(tiles.map(([k]) => [k, h('strong', { class: 'eg-stat-v', 'data-eg-hub-stat': k }, '0')]))
  const chart = document.createElementNS(SVG, 'svg')
  for (const [k, v] of Object.entries({ viewBox: '0 0 730 120', preserveAspectRatio: 'none', class: 'eg-chart', role: 'img', 'aria-label': 'Views per day', 'data-eg-hub-chart': '' })) chart.setAttribute(k, v)
  const chartLabel = h('span', { class: 'eg-when', 'data-eg-hub-range': '' }, '')
  const spotlight = h('div', { class: 'eg-spot', 'data-eg-hub-spotlight': '' }, h('span', { class: 'eg-sub' }, 'Spotlight'), h('strong', { 'data-eg-spot-title': '' }, 'No views yet'), h('span', { class: 'eg-when', 'data-eg-spot-meta': '' }, 'Share a recording to see who watches it.'))
  const viewers = h('ol', { class: 'eg-top', 'data-eg-hub-viewers': '' })
  const table = h('tbody', { 'data-eg-hub-rows': '' })
  const from = h('input', { type: 'date', class: 'eg-input', 'data-eg-act-from': '' }) as HTMLInputElement
  const to = h('input', { type: 'date', class: 'eg-input', 'data-eg-act-to': '' }) as HTMLInputElement
  const actCsv = h('a', { class: 'rv-btn rv-ghost', href: csvHref('activity/csv'), download: 'formrec-activity.csv', 'data-eg-act-csv': '' }, icon('download', 14), h('span', {}, 'Export activity'))
  const activity = h('ul', { class: 'eg-activity', 'data-eg-activity': '' })

  const loadHub = () => engageJson<Hub>(`hub?days=${days.value}`).then((hub) => {
    for (const [k] of tiles) values.get(k)!.textContent = k === 'avgCompletion' ? pct(hub.totals[k]) : String(hub.totals[k])
    const top = Math.max(1, ...hub.viewsByDay.map((d) => d.views))
    const w = 730 / hub.viewsByDay.length
    chart.replaceChildren(...hub.viewsByDay.map((d, i) => {
      const r = document.createElementNS(SVG, 'rect')
      const height = d.views ? Math.max(2, (d.views / top) * 110) : 1
      for (const [k, v] of Object.entries({ x: String(i * w + w * 0.15), width: String(w * 0.7), y: String(120 - height), height: String(height), class: d.views ? 'eg-bar' : 'eg-bar is-zero' })) r.setAttribute(k, v)
      const t = document.createElementNS(SVG, 'title')
      t.textContent = `${d.day}: ${d.views} ${d.views === 1 ? 'view' : 'views'}${d.created ? `, ${d.created} recorded` : ''}`
      r.append(t)
      return r
    }))
    chartLabel.textContent = `${hub.viewsByDay[0]?.day ?? ''} to ${hub.viewsByDay[hub.viewsByDay.length - 1]?.day ?? ''}`
    const s = hub.spotlight
    spotlight.querySelector('[data-eg-spot-title]')!.textContent = s ? s.title : 'No views yet'
    spotlight.querySelector('[data-eg-spot-meta]')!.textContent = s ? `${s.views} views, ${pct(s.completionRate)} completion` : 'Share a recording to see who watches it.'
    spotlight.toggleAttribute('data-eg-has', !!s)
    if (s) spotlight.setAttribute('data-eg-spot-id', s.id)
    viewers.replaceChildren(...(hub.topViewers.length ? hub.topViewers.map((v) => h('li', {}, h('span', {}, v.name), h('span', { class: 'eg-count' }, String(v.views))))
      : [h('li', { class: 'eg-empty' }, 'No viewers yet.')]))
    table.replaceChildren(...hub.recordings.map((r) => h('tr', { 'data-eg-hub-row': r.recordingId },
      h('td', {}, h('a', { href: `#/f/${r.recordingId}` }, r.title)), h('td', {}, String(r.views)), h('td', {}, String(r.uniqueViewers)), h('td', {}, pct(r.completionRate)),
      h('td', {}, clock(r.avgWatchMs)), h('td', {}, pct(r.ctaClickRate)), h('td', {}, String(r.comments)), h('td', {}, String(r.reactions)))))
  }, () => undefined)
  const loadActivity = () => {
    const q = new URLSearchParams()
    if (from.value) q.set('from', from.value)
    if (to.value) q.set('to', to.value)
    actCsv.setAttribute('href', csvHref(`activity/csv${q.size ? `?${q}` : ''}`))
    return engageJson<ActivityItem[]>(`activity${q.size ? `?${q}` : ''}`).then((items) => {
      activity.replaceChildren(...(items.length ? items.slice(0, 100).map((a) => h('li', { 'data-eg-act': a.kind },
        h('span', { class: 'eg-when' }, new Date(a.at).toLocaleString()), h('strong', {}, a.actorName), h('span', {}, ACT[a.kind] ?? a.kind),
        a.recordingId ? h('a', { href: `#/f/${a.recordingId}` }, a.recordingId) : null, a.detail ? h('span', { class: 'eg-act-detail' }, a.detail) : null))
        : [h('li', { class: 'eg-empty' }, 'Nothing in this range.')]))
    }, () => undefined)
  }
  days.addEventListener('change', () => { csv.setAttribute('href', csvHref(`hub/csv?days=${days.value}`)); void loadHub() })
  from.addEventListener('change', () => void loadActivity())
  to.addEventListener('change', () => void loadActivity())
  await Promise.all([loadHub(), loadActivity()])
  return h('section', { class: 'rv eg-root eg-view', 'data-view': 'insights' },
    head('Insights', 'Who watched, how far, and what they did, across every recording in this library.', days, csv),
    h('div', { class: 'eg-stats eg-stats-wide' }, ...tiles.map(([k, label]) => h('div', { class: 'eg-stat' }, values.get(k)!, h('span', {}, label)))),
    h('div', { class: 'eg-cols' },
      h('section', { class: 'rv-panel eg-card eg-card-chart' }, h('header', { class: 'rv-panel-head' }, icon('film', 14), h('span', { class: 'rv-panel-title' }, 'Views over time'), h('span', { class: 'eg-spacer' }), chartLabel), h('div', { class: 'eg-chart-box' }, chart)),
      h('section', { class: 'rv-panel eg-card' }, h('header', { class: 'rv-panel-head' }, icon('users', 14), h('span', { class: 'rv-panel-title' }, 'Top viewers')), spotlight, viewers)),
    h('section', { class: 'rv-panel eg-card' }, h('header', { class: 'rv-panel-head' }, icon('chapters', 14), h('span', { class: 'rv-panel-title' }, 'Recordings')),
      h('div', { class: 'eg-table-box' }, h('table', { class: 'eg-table' }, h('thead', {}, h('tr', {}, ...['Recording', 'Views', 'Viewers', 'Completion', 'Avg watch', 'CTA rate', 'Comments', 'Reactions'].map((t) => h('th', {}, t)))), table))),
    h('section', { class: 'rv-panel eg-card' }, h('header', { class: 'rv-panel-head' }, icon('clock', 14), h('span', { class: 'rv-panel-title' }, 'Activity log'), h('span', { class: 'eg-spacer' }), from, to, actCsv), activity),
  )
}

const ACT: Record<string, string> = {
  view: 'watched', comment: 'commented', reply: 'recorded a reply', edit: 'edited a comment', delete: 'deleted', resolve: 'resolved a thread', reopen: 'reopened a thread',
  reaction: 'reacted', task: 'added a task', 'task-done': 'changed a task', cta: 'changed a button', 'cta-click': 'clicked a button', follow: 'followed', unfollow: 'unfollowed',
  request: 'asked for a video', 'request-fulfilled': 'answered a video request', switches: 'changed viewer settings',
}

interface Note { id: string; kind: string; title: string; body: string; snippet?: string; recordingId?: string; commentId?: string; atMs?: number; at: string; read: boolean }
interface Digest { views: number; comments: number; reactions: number; ctaClicks: number; replies: number; recordings: { id: string; title: string; views: number; comments: number }[] }
interface Request { id: string; secret: string; title: string; message: string; toName: string; createdAt: string; status: string; recordingId?: string; fulfilledBy?: string }

const TABS: [string, string, (n: Note) => boolean][] = [
  ['all', 'All', () => true],
  ['comments', 'Comments', (n) => ['comment', 'mention', 'reply', 'task'].includes(n.kind)],
  ['views', 'Views', (n) => ['first-view', 'cta-click', 'reaction', 'digest'].includes(n.kind)],
  ['received', 'Received', (n) => n.kind === 'request'],
]

export async function notificationsView(): Promise<HTMLElement> {
  let tab = sessionStorage.getItem('formrec.engage.tab') ?? 'all'
  sessionStorage.removeItem('formrec.engage.tab')
  const tabs = h('div', { class: 'eg-segs eg-tabs', role: 'tablist', 'data-eg-note-tabs': '' },
    ...[...TABS.map(([id, label]) => [id, label] as const), ['requests', 'Requests'] as const].map(([id, label]) => h('button', { type: 'button', role: 'tab', class: 'eg-seg', 'data-eg-note-tab': id, 'aria-pressed': String(id === tab) }, label)))
  const unread = h('span', { class: 'eg-count', 'data-eg-unread': '' }, '0')
  const readAll = h('button', { type: 'button', class: 'rv-btn rv-ghost', 'data-eg-read-all': '' }, icon('check', 14), h('span', {}, 'Mark all read'))
  const digestText = h('p', { class: 'eg-digest-text', 'data-eg-digest': '' }, 'In the last day: 0 views, 0 comments, 0 reactions, 0 CTA clicks.')
  const list = h('ul', { class: 'eg-notes', 'data-eg-notes': '' })
  const empty = h('p', { class: 'eg-empty', 'data-eg-notes-empty': '' }, 'Nothing here yet. Views, comments, mentions and reactions on your recordings show up here.')
  const requests = requestsBox()
  let items: Note[] = []
  const rows = new Map<string, HTMLElement>()
  const draw = () => {
    for (const b of tabs.querySelectorAll<HTMLElement>('[data-eg-note-tab]')) b.setAttribute('aria-pressed', String(b.dataset['egNoteTab'] === tab))
    requests.hidden = tab !== 'requests'
    list.hidden = tab === 'requests'
    const test = TABS.find(([id]) => id === tab)?.[2] ?? (() => false)
    const shown = tab === 'requests' ? [] : items.filter(test)
    empty.hidden = tab === 'requests' || shown.length > 0
    const keep = new Set(shown.map((n) => n.id))
    for (const [id, r] of rows) if (!keep.has(id)) { r.remove(); rows.delete(id) }
    for (const n of shown) {
      let r = rows.get(n.id)
      if (!r) { r = noteRow(n); rows.set(n.id, r) }
      r.classList.toggle('is-unread', !n.read)
      list.append(r)
    }
  }
  const load = () => engageJson<{ items: Note[]; unread: number }>('notifications').then((v) => {
    items = v.items
    unread.textContent = String(v.unread)
    draw()
  }, () => undefined)
  tabs.addEventListener('click', (e) => {
    const id = (e.target as HTMLElement).closest<HTMLElement>('[data-eg-note-tab]')?.dataset['egNoteTab']
    if (id) { tab = id; draw() }
  })
  readAll.addEventListener('click', () => void engageJson('notifications/read', 'POST', { all: true }).then(load, () => undefined))
  const digest = engageJson<Digest>('digest?hours=24').then((d) => {
    digestText.textContent = `In the last day: ${d.views} ${d.views === 1 ? 'view' : 'views'}, ${d.comments} ${d.comments === 1 ? 'comment' : 'comments'}, ${d.reactions} ${d.reactions === 1 ? 'reaction' : 'reactions'}, ${d.ctaClicks} CTA ${d.ctaClicks === 1 ? 'click' : 'clicks'}${d.replies ? `, ${d.replies} recorded replies` : ''}.${d.recordings[0] ? ` Most active: ${d.recordings[0].title}.` : ''}`
  }, () => undefined)
  draw()
  await Promise.all([load(), digest])
  return h('section', { class: 'rv eg-root eg-view', 'data-view': 'notifications' },
    head('Notifications', 'Views, comments, mentions, reactions and the videos people recorded for you.', readAll),
    h('section', { class: 'rv-panel eg-card eg-digest' }, h('header', { class: 'rv-panel-head' }, glyph('bell', 14), h('span', { class: 'rv-panel-title' }, 'Daily digest'), h('span', { class: 'eg-spacer' }), h('a', { href: '#/insights' }, 'Insights')), digestText),
    h('div', { class: 'eg-row' }, tabs, h('span', { class: 'eg-spacer' }), h('span', { class: 'eg-when' }, 'Unread'), unread),
    empty, list, requests)
}

function noteRow(n: Note): HTMLElement {
  const canReply = n.recordingId && n.commentId && ['comment', 'mention', 'reply'].includes(n.kind)
  const slot = h('div', { class: 'eg-answer-slot' })
  const replyBtn = canReply ? h('button', { type: 'button', class: 'eg-link', 'data-eg-note-reply': n.id }, glyph('reply', 12), h('span', {}, 'Reply')) : null
  replyBtn?.addEventListener('click', () => {
    if (slot.firstChild) { slot.replaceChildren(); return }
    const text = h('textarea', { class: 'eg-input', rows: '2', maxlength: '4000', 'data-eg-note-text': '' }) as HTMLTextAreaElement
    const status = h('span', { class: 'eg-note', role: 'status' })
    const form = h('form', { class: 'eg-composer is-thread' }, text, h('div', { class: 'eg-row' }, h('span', { class: 'eg-spacer' }), status, h('button', { type: 'submit', class: 'eg-btn eg-primary', 'data-eg-note-send': '' }, 'Send')))
    form.addEventListener('submit', (e) => {
      e.preventDefault()
      if (!text.value.trim()) return
      void engageJson(`rec/${encodeURIComponent(n.recordingId!)}/comments`, 'POST', { text: text.value.trim(), parentId: n.commentId })
        .then(() => { slot.replaceChildren(h('span', { class: 'eg-note' }, 'Replied.')) }, (err: Error) => { status.textContent = err.message })
    })
    slot.append(form)
    text.focus()
  })
  return h('li', { class: 'eg-note-row', 'data-eg-note': n.id, 'data-eg-note-kind': n.kind },
    h('span', { class: 'eg-note-icon', 'aria-hidden': 'true' }, glyph(KIND_GLYPH[n.kind] ?? 'bell', 16)),
    h('div', { class: 'eg-note-main' },
      h('div', { class: 'eg-row' }, n.recordingId ? h('a', { href: `#/f/${n.recordingId}`, class: 'eg-note-title' }, n.title) : h('strong', { class: 'eg-note-title' }, n.title), h('span', { class: 'eg-spacer' }), h('span', { class: 'eg-when' }, new Date(n.at).toLocaleString())),
      n.body ? h('p', { class: 'eg-text' }, n.body) : null,
      n.snippet ? h('p', { class: 'eg-snippet', 'data-eg-snippet': '' }, n.atMs !== undefined ? `${clock(n.atMs)}  ` : '', n.snippet) : null,
      replyBtn, slot))
}

const KIND_GLYPH: Record<string, string> = { 'first-view': 'play', comment: 'comment', mention: 'comment', reply: 'camera', reaction: 'love', task: 'task', 'cta-click': 'like', request: 'camera', digest: 'bell' }

/** Video requests (R3-63): ask someone to record; the share listener's request link (/r/<secret>) takes their video. */
function requestsBox(): HTMLElement {
  const title = h('input', { class: 'eg-input', maxlength: '200', placeholder: 'What to record, for example: show me the bug', 'data-eg-req-title': '' }) as HTMLInputElement
  const to = h('input', { class: 'eg-input', maxlength: '80', placeholder: 'Who you are asking (optional)', 'data-eg-req-to': '' }) as HTMLInputElement
  const message = h('textarea', { class: 'eg-input', rows: '2', maxlength: '2000', placeholder: 'A note for them (optional)', 'data-eg-req-message': '' }) as HTMLTextAreaElement
  const note = h('span', { class: 'eg-note', role: 'status' })
  const list = h('ul', { class: 'eg-notes', 'data-eg-requests': '' })
  const load = () => void engageJson<Request[]>('requests').then((items) => {
    list.replaceChildren(...(items.length ? items.map((r) => h('li', { class: 'eg-note-row', 'data-eg-request': r.id },
      h('span', { class: 'eg-note-icon', 'aria-hidden': 'true' }, glyph('camera', 16)),
      h('div', { class: 'eg-note-main' },
        h('div', { class: 'eg-row' }, h('strong', {}, r.title), h('span', { class: 'eg-spacer' }), h('span', { class: `eg-badge is-${r.status}` }, r.status)),
        h('p', { class: 'eg-text' }, r.toName ? `For ${r.toName}. ` : '', r.message),
        r.status === 'open' ? h('p', { class: 'eg-snippet' }, 'Request link on the share listener: ', h('code', { 'data-eg-req-link': r.id }, `/r/${r.secret}`)) : null,
        r.recordingId ? h('a', { href: `#/f/${r.recordingId}` }, `Recorded by ${r.fulfilledBy ?? 'them'}: open it`) : null,
        r.status === 'open' ? h('button', { type: 'button', class: 'eg-link', 'data-eg-req-close': r.id, onclick: () => void engageJson(`requests/${r.id}`, 'DELETE').then(load, () => undefined) }, 'Close the request') : null)))
      : [h('li', { class: 'eg-empty' }, 'No requests yet.')]))
  }, () => undefined)
  const form = h('form', { class: 'eg-composer', 'data-eg-req-form': '' }, title, to, message,
    h('div', { class: 'eg-row' }, h('span', { class: 'rv-hint' }, 'They open the link, record in their browser, and the video arrives in your library.'), h('span', { class: 'eg-spacer' }), note,
      h('button', { type: 'submit', class: 'eg-btn eg-primary', 'data-eg-req-add': '' }, 'Create the request')))
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    if (!title.value.trim()) return
    void engageJson('requests', 'POST', { title: title.value.trim(), toName: to.value.trim(), message: message.value.trim() })
      .then(() => { title.value = ''; to.value = ''; message.value = ''; note.textContent = ''; load() }, (err: Error) => { note.textContent = err.message })
  })
  load()
  return h('div', { class: 'eg-requests', 'data-eg-requests-box': '', hidden: true }, form, list)
}

interface Watched { recordingId: string; title: string; at: string; positionMs: number; durationMs: number }

export async function historyView(): Promise<HTMLElement> {
  const list = h('ul', { class: 'eg-notes', 'data-eg-history': '' })
  const empty = h('p', { class: 'eg-empty' }, 'Nothing watched this week. The list starts over after a week without watching.')
  await engageJson<Watched[]>('history').then((items) => {
    empty.hidden = items.length > 0
    list.replaceChildren(...items.map((w) => h('li', { class: 'eg-note-row', 'data-eg-watched': w.recordingId },
      h('span', { class: 'eg-note-icon', 'aria-hidden': 'true' }, glyph('play', 14)),
      h('div', { class: 'eg-note-main' },
        h('div', { class: 'eg-row' }, h('a', { href: `#/f/${w.recordingId}`, class: 'eg-note-title' }, w.title), h('span', { class: 'eg-spacer' }), h('span', { class: 'eg-when' }, new Date(w.at).toLocaleString())),
        h('div', { class: 'eg-progress', role: 'img', 'aria-label': `Watched to ${clock(w.positionMs)} of ${clock(w.durationMs)}` }, h('span', { class: 'eg-progress-fill', 'data-eg-progress': String(w.durationMs ? Math.min(1, w.positionMs / w.durationMs) : 0) }))))))
    for (const fill of list.querySelectorAll<HTMLElement>('[data-eg-progress]')) fill.style.setProperty('--eg-p', fill.dataset['egProgress'] ?? '0')
  }, () => undefined)
  return h('section', { class: 'rv eg-root eg-view', 'data-view': 'history' },
    head('Recently watched', 'The recordings you played in this app, newest first.'), empty, list)
}
