/**
 * The engage feature's client side. In the owner's player: the Comments, Tasks, Buttons (CTAs) and Insights panels,
 * the reactions strip under the picture (layer 'below') and the CTA buttons over it (layer 'stage'). Library wide: the
 * insights hub (#/insights), notifications (#/notifications), recently watched (#/history), the Notifications section of
 * Settings, commands, and a poller that fires `formrec:notify` { title, body } for the desktop shell's native notifications.
 * The widgets themselves live in ../engage-widgets.ts so the share page draws the same UI.
 */
import { token } from '../api.js'
import { clock, h, safeHref } from '../dom.js'
import { icon } from '../view-kit.js'
import { commands, playerLayers, playerPanels, settingsSections, viewRoutes, type PlayerContext } from './registry.js'
import { engageClient, glyph, mountComments, mountReactions, mountTimeline, type EngageWidgetContext, type WCta, type WState } from '../engage-widgets.js'
import { historyView, hubView, notificationsView } from '../engage-views.js'
import { DEMOS } from '../demos.js'
import { watchUnsaved } from '../studio-control.js'

/** The owner's engage API: the token as a header, never in a URL that could be logged. */
export function engageFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`/api/engage/${path}`, { ...init, headers: { ...(init.headers as Record<string, string> | undefined ?? {}), Authorization: `Bearer ${token()}` } })
}

export async function engageJson<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await engageFetch(path, body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const value = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new Error(value.error ?? res.statusText)
  return value
}

/** A CSV link: the media-style ?token= query, because a download link cannot send a header. */
export function csvHref(path: string): string {
  return `/api/engage/${path}${path.includes('?') ? '&' : '?'}token=${encodeURIComponent(token())}`
}

const REPLY_UNSENT = { title: 'Close while recording a reply?', intro: 'The reply is not sent yet. Closing now loses it.', stay: 'Keep recording' }

/** One widget context per player view, so every panel shares one state and one poll. */
const contexts = new WeakMap<PlayerContext, EngageWidgetContext>()
function widgetContext(ctx: PlayerContext): EngageWidgetContext {
  let w = contexts.get(ctx)
  if (!w) {
    const id = encodeURIComponent(ctx.rec.id)
    w = { api: (p, init) => engageFetch(`rec/${id}/${p}`, init), recordingId: ctx.rec.id, now: () => ctx.now(), seek: (ms) => ctx.seek(ms), canModerate: true, recording: () => watchUnsaved(() => REPLY_UNSENT) }
    contexts.set(ctx, w)
    trackPlays(ctx)
  }
  return w
}

/** Local plays: start, progress every 5 s of playing, complete; they feed insights (own plays left out by default) and history. */
function trackPlays(ctx: PlayerContext): void {
  const viewId = `local-${Math.random().toString(36).slice(2, 12)}`
  let started = false
  let last = -1
  let done = false
  const send = (type: 'start' | 'progress' | 'complete', positionMs: number) =>
    void engageFetch(`rec/${encodeURIComponent(ctx.rec.id)}/plays`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type, positionMs: Math.round(positionMs), viewId }) }).catch(() => undefined)
  ctx.onTime((ms) => {
    if (ctx.signal.aborted || ms <= 0) return
    if (!started) { started = true; last = ms; send('start', ms); return }
    if (!done && ctx.rec.durationMs > 0 && ms >= ctx.rec.durationMs - 500) { done = true; send('complete', ms); return }
    if (Math.abs(ms - last) >= 5000) { last = ms; send('progress', ms) }
  })
}

// Player panels -----------------------------------------------------------------------------------------------------

playerPanels.add({
  id: 'engage-comments',
  title: 'Comments',
  order: 20,
  render(ctx) {
    const root = h('div', { class: 'eg-panel', 'data-engage-panel': 'comments' })
    mountComments(root, widgetContext(ctx))
    root.append(switchesBox(ctx))
    return root
  },
})

/**
 * A demo's comments: read only, from the demo's comments.json (a fixed file name the server allows), each at its moment;
 * the time seeks the player. Only demos that list comments in demos.ts get the tab, so no demo shows an empty one.
 */
playerPanels.add({
  id: 'demo-comments',
  title: 'Comments',
  order: 21,
  demo: true,
  when: (ctx) => ctx.demo && DEMOS.some((d) => d.id === ctx.rec.id && d.comments === true),
  render(ctx) {
    const list = h('div', { class: 'eg-demo-comments', 'data-demo-comments': ctx.rec.id })
    const note = h('p', { class: 'eg-empty' }, 'Comments from viewers of this demo, each at its moment. Comments on your own recordings are left and answered here.')
    void fetch(ctx.src('comments.json')).then((r) => (r.ok ? r.json() : { comments: [] })).then((data: { comments?: { id: string; atMs: number; who: string; text: string }[] }) => {
      list.replaceChildren(...(data.comments ?? []).map((c) => {
        const time = h('button', { type: 'button', class: 'eg-time', 'data-eg-seek': '', title: 'Play from here' }, clock(c.atMs))
        time.addEventListener('click', () => { ctx.seek(c.atMs); ctx.play() })
        return h('div', { class: 'eg-thread', 'data-demo-comment': c.id },
          h('div', { class: 'eg-comment is-root' },
            h('div', { class: 'eg-meta' }, h('span', { class: 'eg-avatar', 'aria-hidden': 'true' }, c.who.slice(0, 1).toUpperCase()), h('strong', { class: 'eg-author' }, c.who), time),
            h('div', { class: 'eg-text' }, c.text)))
      }))
    }, () => undefined)
    return h('div', { class: 'eg-root eg-panel', 'data-engage-panel': 'demo-comments' }, note, list)
  },
})

/** The recording's own switches (R3-45, R3-49, R3-50, R3-53, R3-58). */
function switchesBox(ctx: PlayerContext): HTMLElement {
  const client = engageClient(widgetContext(ctx))
  const rows: [keyof WState['switches'], string][] = [
    ['comments', 'Viewers can comment'], ['reactions', 'Viewers can react'], ['replies', 'Viewers can record a reply'],
    ['showViewCount', 'Show the view count to viewers'], ['notifyComments', 'Notify me of new comments'],
  ]
  const inputs = rows.map(([key, label]) => {
    const input = h('input', { type: 'checkbox', 'data-eg-switch': key }) as HTMLInputElement
    input.addEventListener('change', () => void client.send('switches', 'PATCH', { [key]: input.checked }).catch(() => { input.checked = !input.checked }))
    return { key, row: h('label', { class: 'eg-switch' }, input, h('span', {}, label)), input }
  })
  client.on((s) => { for (const i of inputs) i.input.checked = s.switches[i.key] })
  return h('details', { class: 'eg-switches', 'data-eg-switches': '' }, h('summary', {}, 'Viewer settings for this recording'), ...inputs.map((i) => i.row))
}

playerPanels.add({
  id: 'engage-tasks',
  title: 'Tasks',
  order: 21,
  render(ctx) {
    const w = widgetContext(ctx)
    const client = engageClient(w)
    const text = h('input', { class: 'eg-input', maxlength: '400', placeholder: 'A task, for example: update the onboarding doc', 'data-eg-task-text': '' }) as HTMLInputElement
    const at = h('input', { type: 'checkbox', checked: true, 'data-eg-task-at': '' }) as HTMLInputElement
    const note = h('span', { class: 'eg-note', role: 'status' })
    const form = h('form', { class: 'eg-composer', 'data-eg-task-form': '' }, text,
      h('div', { class: 'eg-row' }, h('label', { class: 'eg-at' }, at, h('span', {}, 'at the playhead')), h('span', { class: 'eg-spacer' }), note,
        h('button', { type: 'submit', class: 'eg-btn eg-primary', 'data-eg-task-add': '' }, 'Add task')))
    form.addEventListener('submit', (e) => {
      e.preventDefault()
      if (!text.value.trim()) return
      void client.send('tasks', 'POST', { text: text.value.trim(), ...(at.checked ? { atMs: Math.round(ctx.now()) } : {}) })
        .then(() => { text.value = ''; note.textContent = '' }, (error: Error) => { note.textContent = error.message })
    })
    const list = h('ul', { class: 'eg-tasks', 'data-eg-tasks': '' })
    const empty = h('p', { class: 'eg-empty' }, 'No tasks. Tasks show on the strip under the picture, and viewers check them off.')
    const count = h('span', { class: 'eg-count' }, '0/0')
    const rows = new Map<string, { node: HTMLElement; box: HTMLInputElement; label: HTMLElement; time: HTMLButtonElement }>()
    client.on((s) => {
      count.textContent = `${s.tasks.filter((t) => t.done).length}/${s.tasks.length}`
      empty.hidden = s.tasks.length > 0
      const keep = new Set(s.tasks.map((t) => t.id))
      for (const [id, r] of rows) if (!keep.has(id)) { r.node.remove(); rows.delete(id) }
      for (const t of s.tasks) {
        let r = rows.get(t.id)
        if (!r) {
          const box = h('input', { type: 'checkbox', 'data-eg-task-done': t.id }) as HTMLInputElement
          const label = h('span', { class: 'eg-task-text' })
          const time = h('button', { type: 'button', class: 'eg-time' }) as HTMLButtonElement
          const del = h('button', { type: 'button', class: 'eg-icon', title: 'Delete task', 'aria-label': 'Delete task', 'data-eg-task-delete': t.id }, glyph('trash', 13))
          box.addEventListener('change', () => void client.send(`tasks/${t.id}`, 'PATCH', { done: box.checked }).catch(() => undefined))
          time.addEventListener('click', () => { const ms = Number(time.dataset['at']); if (!Number.isNaN(ms)) ctx.seek(ms) })
          del.addEventListener('click', () => void client.send(`tasks/${t.id}`, 'DELETE').catch(() => undefined))
          r = { node: h('li', { class: 'eg-task', 'data-eg-task': t.id }, box, label, time, del), box, label, time }
          rows.set(t.id, r)
        }
        r.box.checked = t.done
        r.node.classList.toggle('is-done', t.done)
        if (r.label.textContent !== t.text) r.label.textContent = t.text
        r.time.hidden = t.atMs === undefined
        r.time.dataset['at'] = String(t.atMs ?? '')
        r.time.textContent = t.atMs === undefined ? '' : clock(t.atMs)
        list.append(r.node)
      }
    })
    return h('div', { class: 'eg-root eg-panel', 'data-engage-panel': 'tasks' },
      h('div', { class: 'eg-head' }, glyph('task', 14), h('span', { class: 'eg-head-title' }, 'Tasks'), count), form, empty, list)
  },
})

const SHOW_LABEL: Record<WCta['show'], string> = { whole: 'Whole recording', end: 'At the end', window: 'Between two times' }

/** A scheduling-link preset as src/features/integrations/cta-presets.ts serves it. */
export interface CtaPreset { id: string; label: string; buttonText: string; placeholder: string; hosts: string[] }

let presetList: Promise<CtaPreset[]> | undefined

/** The presets, asked once per page; none when the integrations feature is not there. */
function ctaPresets(): Promise<CtaPreset[]> {
  presetList ??= fetch('/api/integrations/cta-presets', { headers: { Authorization: `Bearer ${token()}` } })
    .then((r) => (r.ok ? r.json() : []))
    .then((v: unknown) => (Array.isArray(v) ? (v as CtaPreset[]).filter((p) => typeof p?.id === 'string' && Array.isArray(p.hosts)) : []))
    .catch(() => [])
  return presetList
}

/** Whether a link is on one of the preset's hosts (exact, or a subdomain), as cta-presets.ts checkCtaLink does. */
export function presetHost(p: CtaPreset, link: string): boolean {
  try {
    const host = new URL(link).hostname.toLowerCase()
    return p.hosts.some((h) => host === h || host.endsWith(`.${h}`))
  } catch {
    return false
  }
}

/** Why a link does not fit the chosen preset, or undefined when it does (https, its hosts, a page past the home page). */
export function presetProblem(p: CtaPreset, link: string): string | undefined {
  let url: URL
  try { url = new URL(link) } catch { return 'that is not a link' }
  if (url.protocol !== 'https:') return 'scheduling links must be https'
  if (!presetHost(p, link)) return `a ${p.label} link is on ${p.hosts.join(' or ')}`
  if (url.pathname === '/' || url.pathname === '') return `paste your ${p.label} booking page, not its home page`
  return undefined
}

playerPanels.add({
  id: 'engage-ctas',
  title: 'Buttons',
  order: 22,
  render(ctx) {
    const client = engageClient(widgetContext(ctx))
    const label = h('input', { class: 'eg-input', maxlength: '60', placeholder: 'Button text', 'data-eg-cta-label': '' }) as HTMLInputElement
    const url = h('input', { class: 'eg-input', type: 'url', placeholder: 'https://', 'data-eg-cta-url': '' }) as HTMLInputElement
    const show = h('select', { class: 'eg-input', 'data-eg-cta-show': '' }, ...(['whole', 'end', 'window'] as const).map((v) => h('option', { value: v }, SHOW_LABEL[v]))) as HTMLSelectElement
    const style = h('select', { class: 'eg-input', 'data-eg-cta-style': '' }, h('option', { value: 'primary' }, 'Filled'), h('option', { value: 'secondary' }, 'Quiet'), h('option', { value: 'outline' }, 'Outline')) as HTMLSelectElement
    const from = h('input', { class: 'eg-input', placeholder: 'from 0:00', 'data-eg-cta-from': '', disabled: true }) as HTMLInputElement
    const to = h('input', { class: 'eg-input', placeholder: 'to 0:30', 'data-eg-cta-to': '', disabled: true }) as HTMLInputElement
    show.addEventListener('change', () => { from.disabled = to.disabled = show.value !== 'window' })
    const note = h('span', { class: 'eg-note', role: 'status' })
    // Scheduling-link presets (the integrations feature's, GET /api/integrations/cta-presets): picking one fills the
    // button text and the start of the link; the options join the select in place, so nothing moves.
    const preset = h('select', { class: 'eg-input', 'data-eg-cta-preset': '', 'aria-label': 'Scheduling link preset' }, h('option', { value: '' }, 'Any link')) as HTMLSelectElement
    let presets: CtaPreset[] = []
    void ctaPresets().then((list) => {
      presets = list
      preset.append(...list.map((p) => h('option', { value: p.id, 'data-eg-cta-preset-option': p.id }, p.label)))
    })
    preset.addEventListener('change', () => {
      const p = presets.find((x) => x.id === preset.value)
      url.placeholder = p?.placeholder ?? 'https://'
      if (!p) return
      if (!label.value.trim() || presets.some((x) => x.buttonText === label.value.trim())) label.value = p.buttonText
      if (!presetHost(p, url.value)) url.value = `https://${p.hosts[0]}/`
      note.textContent = ''
    })
    const form = h('form', { class: 'eg-composer eg-cta-form', 'data-eg-cta-form': '' },
      h('div', { class: 'eg-grid2' }, label, url, show, style, from, to, preset),
      h('div', { class: 'eg-row' }, h('button', { type: 'button', class: 'eg-btn eg-ghost', 'data-eg-cta-suggest': '', title: 'Suggest buttons for the pages this recording visited' }, 'Suggest from pages visited'),
        h('span', { class: 'eg-spacer' }), note, h('button', { type: 'submit', class: 'eg-btn eg-primary', 'data-eg-cta-add': '' }, 'Add button')))
    form.querySelector('[data-eg-cta-suggest]')!.addEventListener('click', () => void client.send('ctas/suggest', 'POST').then(
      (added) => { note.textContent = (added as unknown[]).length ? `${(added as unknown[]).length} suggested; accept the ones you want.` : 'No pages or links to suggest.' },
      (error: Error) => { note.textContent = error.message }))
    form.addEventListener('submit', (e) => {
      e.preventDefault()
      const chosen = presets.find((x) => x.id === preset.value)
      if (chosen) {
        const why = presetProblem(chosen, url.value.trim())
        if (why) { note.textContent = why; return }
      }
      const body: Record<string, unknown> = { label: label.value.trim(), url: url.value.trim(), show: show.value, style: style.value }
      if (show.value === 'window') { body['startMs'] = parseClock(from.value); body['endMs'] = parseClock(to.value) }
      void client.send('ctas', 'POST', body).then(() => { label.value = ''; url.value = ''; preset.value = ''; url.placeholder = 'https://'; note.textContent = '' }, (error: Error) => { note.textContent = error.message })
    })
    const list = h('ul', { class: 'eg-ctas', 'data-eg-ctas': '' })
    const empty = h('p', { class: 'eg-empty' }, 'No buttons. A button links viewers to a page, over the picture.')
    const rows = new Map<string, HTMLElement>()
    client.on((s) => {
      empty.hidden = s.ctas.length > 0
      const keep = new Set(s.ctas.map((c) => c.id))
      for (const [id, r] of rows) if (!keep.has(id)) { r.remove(); rows.delete(id) }
      for (const c of s.ctas) {
        let r = rows.get(c.id)
        if (!r) {
          r = h('li', { class: 'eg-cta-row', 'data-eg-cta': c.id })
          rows.set(c.id, r)
        }
        // A row is small and owned by this panel; its few children are rebuilt when its CTA changes.
        const sig = JSON.stringify(c)
        if (r.dataset['sig'] !== sig) {
          r.dataset['sig'] = sig
          const when = c.show === 'window' ? `${clock(c.startMs ?? 0)} to ${clock(c.endMs ?? 0)}` : SHOW_LABEL[c.show]
          r.replaceChildren(
            h('span', { class: `eg-cta-chip is-${c.style}` }, c.label),
            h('span', { class: 'eg-cta-meta' }, h('span', { class: 'eg-cta-url' }, c.url), h('span', {}, `${when}${c.source === 'suggested' ? ', suggested' : ''}${c.enabled ? '' : ', off'}`)),
            c.source === 'suggested'
              ? h('button', { type: 'button', class: 'eg-btn eg-ghost', 'data-eg-cta-accept': c.id, onclick: () => void client.send(`ctas/${c.id}`, 'PATCH', { accept: true, enabled: true }).catch(() => undefined) }, 'Accept')
              : h('label', { class: 'eg-switch' }, h('input', { type: 'checkbox', checked: c.enabled, 'data-eg-cta-enabled': c.id, onchange: (e) => void client.send(`ctas/${c.id}`, 'PATCH', { enabled: (e.target as HTMLInputElement).checked }).catch(() => undefined) }), h('span', {}, 'On')),
            h('button', { type: 'button', class: 'eg-icon', title: 'Delete button', 'aria-label': 'Delete button', 'data-eg-cta-delete': c.id, onclick: () => void client.send(`ctas/${c.id}`, 'DELETE').catch(() => undefined) }, glyph('trash', 13)),
          )
        }
        list.append(r)
      }
    })
    return h('div', { class: 'eg-root eg-panel', 'data-engage-panel': 'ctas' },
      h('div', { class: 'eg-head' }, icon('link', 14), h('span', { class: 'eg-head-title' }, 'Call-to-action buttons')), form, empty, list)
  },
})

export function parseClock(text: string): number | undefined {
  const m = /^\s*(?:(\d+):)?(\d{1,2})(?::(\d{2}))?\s*$/.exec(text)
  if (!m) return undefined
  const parts = [m[1], m[2], m[3]].filter((x) => x !== undefined).map(Number)
  const s = parts.length === 3 ? parts[0]! * 3600 + parts[1]! * 60 + parts[2]! : parts.length === 2 ? parts[0]! * 60 + parts[1]! : parts[0]!
  return s * 1000
}

interface InsightsValue {
  views: number; uniqueViewers: number; completionRate: number; avgWatchMs: number; avgWatchPct: number; ctaClicks: number; ctaClickRate: number
  comments: number; reactions: number; replies: number; heatmap: number[]
  viewers: { viewerId: string; name: string; email?: string; views: number; furthestPct: number; watchMs: number; ctaClicks: number; lastAt: string; source: string }[]
}

const pct = (r: number) => `${Math.round(r * 100)}%`

playerPanels.add({
  id: 'engage-insights',
  title: 'Insights',
  order: 23,
  render(ctx) {
    const id = encodeURIComponent(ctx.rec.id)
    const tiles: [string, string][] = [['views', 'Views'], ['unique', 'Unique viewers'], ['completion', 'Completion'], ['watch', 'Average watch'], ['cta', 'CTA click rate']]
    const values = new Map(tiles.map(([k]) => [k, h('strong', { class: 'eg-stat-v', 'data-eg-stat': k }, '0')]))
    const BUCKETS = 40
    const cells = Array.from({ length: BUCKETS }, (_, i) => h('span', { class: 'eg-heat-cell', 'data-eg-heat': String(i), title: '' }))
    const viewers = h('ul', { class: 'eg-viewers', 'data-eg-viewers': '' })
    const empty = h('p', { class: 'eg-empty' }, 'No views yet. Views come from the share page; your own plays are left out.')
    const own = h('input', { type: 'checkbox', 'data-eg-own': '' }) as HTMLInputElement
    const csv = h('a', { class: 'eg-btn eg-ghost', href: csvHref(`rec/${id}/insights/csv`), download: `${ctx.rec.id}-viewers.csv`, 'data-eg-csv': '' }, icon('download', 13), h('span', {}, 'Export CSV'))
    const load = () => void engageJson<InsightsValue>(`rec/${id}/insights${own.checked ? '?own=1' : ''}`).then((v) => {
      values.get('views')!.textContent = String(v.views)
      values.get('unique')!.textContent = String(v.uniqueViewers)
      values.get('completion')!.textContent = pct(v.completionRate)
      values.get('watch')!.textContent = `${clock(v.avgWatchMs)} (${v.avgWatchPct}%)`
      values.get('cta')!.textContent = pct(v.ctaClickRate)
      const top = Math.max(1, ...v.heatmap)
      v.heatmap.forEach((n, i) => {
        const cell = cells[i]
        if (!cell) return
        cell.style.setProperty('--eg-heat', String(n / top))
        cell.title = `${clock((i / BUCKETS) * ctx.rec.durationMs)}: ${n} ${n === 1 ? 'view' : 'views'}`
      })
      empty.hidden = v.viewers.length > 0
      viewers.replaceChildren(...v.viewers.slice(0, 100).map((p) => h('li', { class: 'eg-viewer', 'data-eg-viewer': p.viewerId },
        h('span', { class: 'eg-avatar', 'aria-hidden': 'true' }, p.name.charAt(0).toUpperCase()),
        h('span', { class: 'eg-viewer-name' }, h('strong', {}, p.name), h('span', {}, `${p.views} ${p.views === 1 ? 'view' : 'views'}, ${p.furthestPct}% watched${p.ctaClicks ? `, ${p.ctaClicks} CTA ${p.ctaClicks === 1 ? 'click' : 'clicks'}` : ''}`)),
        h('span', { class: 'eg-when' }, new Date(p.lastAt).toLocaleDateString()))))
    }, () => undefined)
    own.addEventListener('change', () => {
      csv.setAttribute('href', csvHref(`rec/${id}/insights/csv${own.checked ? '?own=1' : ''}`))
      load()
    })
    load()
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') load() }, 30_000)
    ctx.signal.addEventListener('abort', () => window.clearInterval(timer))
    return h('div', { class: 'eg-root eg-panel', 'data-engage-panel': 'insights' },
      h('div', { class: 'eg-head' }, icon('users', 14), h('span', { class: 'eg-head-title' }, 'Insights'), h('span', { class: 'eg-spacer' }), csv),
      h('div', { class: 'eg-stats' }, ...tiles.map(([k, label]) => h('div', { class: 'eg-stat' }, values.get(k)!, h('span', {}, label)))),
      h('div', { class: 'eg-sub' }, 'Where people watched'),
      h('div', { class: 'eg-heat', 'data-eg-heatmap': '', role: 'img', 'aria-label': 'Watch heatmap across the recording' }, ...cells),
      h('label', { class: 'eg-switch' }, own, h('span', {}, 'Count my own plays')),
      h('div', { class: 'eg-sub' }, 'Viewers'), empty, viewers)
  },
})

// Layers ------------------------------------------------------------------------------------------------------------

playerLayers.add({
  id: 'engage-strip',
  order: 20,
  place: 'below',
  render(ctx) {
    const w = widgetContext(ctx)
    const strip = h('div', { class: 'eg-strip-track' })
    mountTimeline(strip, w, ctx.rec.durationMs)
    const reactions = h('div', { class: 'eg-strip-reactions' })
    mountReactions(reactions, w)
    return h('div', { class: 'eg-root eg-strip', 'data-engage-layer': 'strip' }, strip, reactions)
  },
})

playerLayers.add({
  id: 'engage-cta',
  order: 20,
  place: 'stage',
  render(ctx) {
    const client = engageClient(widgetContext(ctx))
    const box = h('div', { class: 'eg-root eg-cta-layer', 'data-engage-layer': 'cta' })
    const buttons = new Map<string, HTMLAnchorElement>()
    let ctas: WCta[] = []
    const duration = ctx.rec.durationMs
    const visible = (c: WCta, ms: number) => c.enabled && c.source === 'manual' && (c.show === 'whole' || (c.show === 'end' && duration > 0 && ms >= duration - 3000) || (c.show === 'window' && ms >= (c.startMs ?? 0) && ms < (c.endMs ?? 0)))
    const update = (ms: number) => { for (const c of ctas) { const b = buttons.get(c.id); if (b) b.hidden = !visible(c, ms) } }
    client.on((s) => {
      ctas = s.ctas
      const keep = new Set(ctas.map((c) => c.id))
      for (const [id, b] of buttons) if (!keep.has(id)) { b.remove(); buttons.delete(id) }
      for (const c of ctas) {
        const href = safeHref(c.url)
        let b = buttons.get(c.id)
        if (!b && href) {
          b = h('a', { class: 'eg-cta', target: '_blank', rel: 'noopener noreferrer', 'data-eg-cta-button': c.id, hidden: true }) as HTMLAnchorElement
          b.addEventListener('click', () => void client.send(`ctas/${c.id}/click`, 'POST').catch(() => undefined))
          buttons.set(c.id, b)
          box.append(b)
        }
        if (!b) continue
        b.href = href ?? ''
        b.className = `eg-cta is-${c.style}`
        if (b.textContent !== c.label) b.textContent = c.label
      }
      update(ctx.now())
    })
    ctx.onTime(update)
    return box
  },
})

// Library-wide routes, commands, settings ---------------------------------------------------------------------------

viewRoutes.add({ id: 'engage-insights', pattern: /^\/insights$/, title: 'Insights', view: () => hubView() })
viewRoutes.add({ id: 'engage-notifications', pattern: /^\/notifications$/, title: 'Notifications', view: () => notificationsView() })
viewRoutes.add({ id: 'engage-history', pattern: /^\/history$/, title: 'Recently watched', view: () => historyView() })

commands.add({ id: 'engage.insights', label: 'Open Insights', shortcut: 'mod+shift+i', run: () => { location.hash = '#/insights' } })
commands.add({ id: 'engage.notifications', label: 'Open Notifications', shortcut: 'mod+shift+n', run: () => { location.hash = '#/notifications' } })
commands.add({ id: 'engage.history', label: 'Open Recently watched', shortcut: 'mod+shift+y', run: () => { location.hash = '#/history' } })
commands.add({ id: 'engage.request', label: 'Request a video', run: () => { location.hash = '#/notifications'; sessionStorage.setItem('formrec.engage.tab', 'requests') } })

interface SettingsValue {
  ownerName: string; ownerEmail?: string; os: boolean
  kinds: Record<string, boolean>
  digest: { enabled: boolean; hour: number; send: boolean }
}

const KIND_LABELS: [string, string][] = [
  ['first-view', 'The first view of a recording'], ['comment', 'New comments'], ['mention', 'Mentions of you'], ['reply', 'Recorded replies'],
  ['reaction', 'Reactions'], ['task', 'Tasks checked off'], ['cta-click', 'CTA clicks'], ['request', 'Answered video requests'], ['digest', 'The daily digest'],
]

settingsSections.add({
  id: 'notifications',
  title: 'Notifications',
  order: 40,
  icon: () => glyph('bell', 16),
  render() {
    const email = h('input', { class: 'eg-input', type: 'email', 'data-eg-pref': 'ownerEmail', placeholder: 'optional' }) as HTMLInputElement
    const os = h('input', { type: 'checkbox', 'data-eg-pref': 'os' }) as HTMLInputElement
    const kinds = KIND_LABELS.map(([k, label]) => ({ k, input: h('input', { type: 'checkbox', 'data-eg-pref-kind': k }) as HTMLInputElement, label }))
    const digest = h('input', { type: 'checkbox', 'data-eg-pref': 'digest' }) as HTMLInputElement
    const hour = h('select', { class: 'eg-input', 'data-eg-pref': 'digest-hour' }, ...Array.from({ length: 24 }, (_, i) => h('option', { value: String(i) }, `${String(i).padStart(2, '0')}:00`))) as HTMLSelectElement
    const send = h('input', { type: 'checkbox', 'data-eg-pref': 'digest-send' }) as HTMLInputElement
    const note = h('span', { class: 'eg-note', role: 'status', 'data-eg-pref-note': '' })
    const save = (patch: unknown) => void engageJson('settings', 'PATCH', patch).then(() => { note.textContent = 'Saved' }, (e: Error) => { note.textContent = e.message })
    email.addEventListener('change', () => { if (email.value.trim()) save({ ownerEmail: email.value.trim() }) })
    os.addEventListener('change', () => save({ os: os.checked }))
    for (const k of kinds) k.input.addEventListener('change', () => save({ kinds: { [k.k]: k.input.checked } }))
    digest.addEventListener('change', () => save({ digest: { enabled: digest.checked } }))
    hour.addEventListener('change', () => save({ digest: { hour: Number(hour.value) } }))
    send.addEventListener('change', () => save({ digest: { send: send.checked } }))
    void engageJson<SettingsValue>('settings').then((s) => {
      email.value = s.ownerEmail ?? ''
      os.checked = s.os
      for (const k of kinds) k.input.checked = s.kinds[k.k] !== false
      digest.checked = s.digest.enabled
      hour.value = String(s.digest.hour)
      send.checked = s.digest.send
    }, () => undefined)
    const row = (label: string, control: HTMLElement) => h('label', { class: 'eg-pref-row' }, h('span', {}, label), control)
    return h('div', { class: 'eg-root eg-prefs', 'data-engage-settings': '' },
      row('Your email (for mentions)', email),
      h('label', { class: 'eg-switch' }, os, h('span', {}, 'Show notifications on this computer (the desktop app)')),
      h('div', { class: 'eg-sub' }, 'Tell me about'),
      ...kinds.map((k) => h('label', { class: 'eg-switch' }, k.input, h('span', {}, k.label))),
      h('div', { class: 'eg-sub' }, 'Daily digest'),
      h('label', { class: 'eg-switch' }, digest, h('span', {}, 'Make a digest once a day')), row('At', hour),
      h('label', { class: 'eg-switch' }, send, h('span', {}, 'Also send it by email or webhook (Integrations)')),
      note)
  },
})

// The notifier: new notifications become formrec:notify events (the desktop shell shows them natively) ---------------

interface NotificationItem { id: string; kind: string; title: string; body: string; recordingId?: string; read: boolean }
let seen: Set<string> | null = null

export async function pollNotifications(): Promise<void> {
  if (!token()) return
  let value: { items: NotificationItem[]; unread: number }
  try {
    value = await engageJson('notifications')
  } catch {
    return
  }
  const slot = document.querySelector('[data-count="notifications"]')
  if (slot && slot.textContent !== (value.unread ? String(value.unread) : '')) slot.textContent = value.unread ? String(value.unread) : ''
  const fresh = seen ? value.items.filter((n) => !n.read && !seen!.has(n.id)) : []
  seen = new Set(value.items.map((n) => n.id))
  if (fresh.length === 0) return
  const settings = await engageJson<SettingsValue>('settings').catch(() => undefined)
  if (settings && !settings.os) return
  for (const n of fresh.slice(0, 5)) {
    window.dispatchEvent(new CustomEvent('formrec:notify', { detail: { title: n.title, body: n.body, id: n.id, route: n.recordingId ? `#/f/${n.recordingId}` : '#/notifications' } }))
  }
}

// After the app has read the token (app.ts runs after the feature modules load).
window.setTimeout(() => void pollNotifications(), 1500)
window.setInterval(() => void pollNotifications(), 30_000)
