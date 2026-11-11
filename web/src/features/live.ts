/**
 * The live feature's client side, registered through ./registry.ts when this module loads: a record bar indicator (its
 * place reserved from the first frame: live, reconnecting, failed with the reason, seconds sent) and a panel in the
 * studio's side column that keeps the destinations (an RTMP or RTMPS address and a stream key). A key is typed once and
 * never shown again: the field is cleared on saving and the list holds only masked destinations.
 */
import { authHeaders } from '../api.js'
import { h } from '../dom.js'
import { button, field, icon, toggle } from '../view-kit.js'
import { studioPlugins } from './registry.js'
import { chipFor, type Chip, type LiveReply } from './live-logic.js'

interface Dest { id: string; name: string; url: string; enabled: boolean; keySet: boolean }

async function call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(path, { method, headers: { ...authHeaders(), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
  const json = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new Error(json.error ?? res.statusText)
  return json
}

const enc = encodeURIComponent
/** The panel tells the indicator how many destinations are on, so it shows only when there is something to say. */
const DESTINATIONS_EVENT = 'formrec:live-destinations'
const SVG = 'http://www.w3.org/2000/svg'

/** A broadcast mark: a dot with two arcs each side. Inline, currentColor. */
function broadcast(size = 14): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg')
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: String(size), height: String(size), fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'aria-hidden': 'true', class: 'rv-icon' })) svg.setAttribute(k, v)
  const dot = document.createElementNS(SVG, 'circle')
  for (const [k, v] of Object.entries({ cx: '12', cy: '12', r: '2' })) dot.setAttribute(k, v)
  const arcs = document.createElementNS(SVG, 'path')
  arcs.setAttribute('d', 'M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4M4.9 4.9a10 10 0 0 0 0 14.2M19.1 4.9a10 10 0 0 1 0 14.2')
  svg.append(dot, arcs)
  return svg
}

/** The indicator: always in the record bar, its width fixed; only its attributes and its text change. */
function indicator(signal: AbortSignal): HTMLElement {
  const text = h('span', { 'data-live-chip-text': '' }, 'Live off')
  const chip = h('span', { class: 'live-chip', 'data-live-chip': '', 'data-live-state': 'off', 'data-live-quiet': 'true', title: 'Not streaming' }, h('span', { class: 'live-dot', 'aria-hidden': 'true' }), text)
  const apply = (c: Chip, quiet: boolean): void => {
    if (chip.dataset['liveState'] !== c.state) chip.dataset['liveState'] = c.state
    const q = String(quiet)
    if (chip.dataset['liveQuiet'] !== q) chip.dataset['liveQuiet'] = q
    if (text.textContent !== c.text) text.textContent = c.text
    if (chip.title !== c.title) chip.title = c.title
  }
  /** Whether a destination is on: with none, and no stream, the indicator keeps its place but stays invisible. */
  let armed = false
  let busy = false
  const poll = async (): Promise<void> => {
    if (busy) return
    busy = true
    try {
      const studio = await call<{ state?: string; sessionId?: string }>('/api/studio/state')
      if (studio.sessionId && (studio.state === 'recording' || studio.state === 'paused' || studio.state === 'stopped')) {
        const reply = await call<LiveReply>(`/api/live/${enc(studio.sessionId)}`)
        apply(chipFor(reply), !armed && !reply.status && !reply.error)
      }
    } catch {
      // The bar keeps what it shows; the next poll tries again.
    } finally {
      busy = false
    }
  }
  const every = setInterval(() => void poll(), 1000)
  signal.addEventListener('abort', () => clearInterval(every))
  const onDestinations = (e: Event): void => {
    armed = ((e as CustomEvent<{ enabled: number }>).detail?.enabled ?? 0) > 0
    if (chip.dataset['liveState'] === 'off') apply({ state: 'off', text: 'Live off', title: 'Not streaming' }, !armed)
  }
  window.addEventListener(DESTINATIONS_EVENT, onDestinations)
  signal.addEventListener('abort', () => window.removeEventListener(DESTINATIONS_EVENT, onDestinations))
  return chip
}

interface LinkReply { link?: { liveId: string; privacy: string; ended: boolean }; urls: string[]; note?: string }

/**
 * The live link's controls, inside the panel: who may watch, a password or the people, turn on and off, and the address
 * to copy. Every control is always there at its size; the ones that do not apply are disabled, so turning the link on
 * or off moves nothing. The link is for the take the studio has now (ready, recording or paused).
 */
function linkSection(signal: AbortSignal): HTMLElement {
  const privacy = h('select', { 'data-live-link-privacy': '', 'aria-label': 'Who can watch' },
    h('option', { value: 'link' }, 'Anyone with the link'), h('option', { value: 'password' }, 'Anyone with the password'), h('option', { value: 'people' }, 'Only these people')) as HTMLSelectElement
  const password = h('input', { 'data-live-link-password': '', type: 'password', maxlength: '200', placeholder: 'Password', autocomplete: 'off' }) as HTMLInputElement
  const people = h('input', { 'data-live-link-people': '', maxlength: '2000', placeholder: 'ana@example.com, example.org', autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement
  const address = h('input', { 'data-live-link-url': '', readonly: '', placeholder: 'The address appears when the link is on', 'aria-label': 'Live link address' }) as HTMLInputElement
  const note = h('p', { class: 'rv-hint live-note', 'data-live-link-note': '' }, '')
  const say = (text: string): void => { if (note.textContent !== text) note.textContent = text }
  let sessionId = ''
  let on = false
  const on_ = button('Turn link on', undefined, { 'data-live-link-on': '', onclick: () => void turnOn() }) as HTMLButtonElement
  const off = button('Turn link off', undefined, { 'data-live-link-off': '', onclick: () => void turnOff() }) as HTMLButtonElement
  const copy = button('Copy', undefined, { 'data-live-link-copy': '', onclick: () => { if (address.value) void navigator.clipboard?.writeText(address.value).then(() => say('Copied.'), () => say('Copy the address by hand.')) } }) as HTMLButtonElement

  const apply = (reply: LinkReply): void => {
    on = Boolean(reply.link && !reply.link.ended)
    address.value = on ? reply.urls[0] ?? '' : ''
    privacy.disabled = on
    password.disabled = on || privacy.value !== 'password'
    people.disabled = on || privacy.value !== 'people'
    on_.disabled = on || !sessionId
    off.disabled = !on
    copy.disabled = !address.value
    if (reply.note) say(reply.note)
  }
  const refresh = async (): Promise<void> => {
    try {
      const studio = await call<{ state?: string; sessionId?: string }>('/api/studio/state')
      sessionId = studio.sessionId && (studio.state === 'ready' || studio.state === 'recording' || studio.state === 'paused') ? studio.sessionId : ''
      apply(sessionId ? await call<LinkReply>(`/api/live/${enc(sessionId)}/link`) : { urls: [] })
    } catch {
      // The next refresh tries again.
    }
  }
  const turnOn = async (): Promise<void> => {
    const list = people.value.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
    try {
      apply(await call<LinkReply>(`/api/live/${enc(sessionId)}/link`, 'POST', {
        privacy: privacy.value,
        ...(privacy.value === 'password' ? { password: password.value } : {}),
        ...(privacy.value === 'people' ? { people: list.filter((s) => s.includes('@')), domains: list.filter((s) => !s.includes('@')) } : {}),
      }))
      password.value = ''
      say('')
    } catch (error) {
      say((error as Error).message)
    }
  }
  const turnOff = async (): Promise<void> => {
    try {
      apply(await call<LinkReply>(`/api/live/${enc(sessionId)}/link`, 'DELETE'))
      say('')
    } catch (error) {
      say((error as Error).message)
    }
  }
  privacy.addEventListener('change', () => apply({ link: on ? { liveId: '', privacy: privacy.value, ended: false } : undefined, urls: on ? [address.value] : [] }))
  const every = setInterval(() => void refresh(), 3000)
  signal.addEventListener('abort', () => clearInterval(every))
  void refresh()
  apply({ urls: [] })
  return h('div', { class: 'live-link', 'data-live-link': '' },
    h('p', { class: 'rv-hint' }, 'Let people watch this take while it records, at a link on the share server (Settings, Sharing, or the tunnel). It works with no destination at all. When the take ends the link goes to the recording if it is shared, else it says the live ended.'),
    field('Who can watch', privacy), field('Password', password), field('People or domains', people),
    h('div', { class: 'rv-row studio-row' }, on_, off),
    field('Address', address),
    h('div', { class: 'rv-row studio-row' }, copy),
    note)
}

/** The destinations panel: closed by default (a disclosure), so what loads into it moves nothing. */
function panel(signal: AbortSignal): HTMLElement {
  const count = h('span', { class: 'rv-count', 'data-live-count': '' }, '0')
  const list = h('ul', { class: 'live-list', 'data-live-list': '' })
  const note = h('p', { class: 'rv-hint live-note', 'data-live-note': '' }, '')
  const say = (text: string): void => { if (note.textContent !== text) note.textContent = text }
  const name = h('input', { 'data-live-name': '', maxlength: '60', placeholder: 'YouTube', autocomplete: 'off' }) as HTMLInputElement
  const url = h('input', { 'data-live-url': '', maxlength: '500', placeholder: 'rtmps://a.rtmps.youtube.com:443/live2', autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement
  const key = h('input', { 'data-live-key': '', type: 'password', maxlength: '500', placeholder: 'Stream key', autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement
  let items: Dest[] = []

  const row = (d: Dest): HTMLElement => {
    const on = h('input', { 'data-live-enabled': d.id }) as HTMLInputElement
    on.checked = d.enabled
    on.addEventListener('change', () => void save({ id: d.id, name: d.name, url: d.url, enabled: on.checked }))
    const del = button('Remove', undefined, { 'data-live-remove': d.id, 'aria-label': `Remove ${d.name}`, class: 'live-remove', onclick: () => void remove(d.id) })
    return h('li', { class: 'live-item', 'data-live-item': d.id },
      h('div', { class: 'live-item-text' }, h('strong', {}, d.name), h('span', { class: 'rv-hint' }, `${d.url}, key saved`)),
      toggle(on), del)
  }
  const draw = (): void => {
    count.textContent = String(items.length)
    list.replaceChildren(...items.map(row))
    window.dispatchEvent(new CustomEvent(DESTINATIONS_EVENT, { detail: { enabled: items.filter((d) => d.enabled).length } }))
  }
  const refresh = async (): Promise<void> => {
    items = (await call<{ destinations: Dest[] }>('/api/live/destinations')).destinations
    draw()
  }
  const save = async (input: Record<string, unknown>): Promise<boolean> => {
    try {
      await call('/api/live/destinations', 'PUT', input)
      say('')
      await refresh()
      return true
    } catch (error) {
      say((error as Error).message)
      await refresh().catch(() => undefined)
      return false
    }
  }
  const remove = async (id: string): Promise<void> => {
    await call(`/api/live/destinations/${enc(id)}`, 'DELETE').catch((e: Error) => say(e.message))
    await refresh().catch(() => undefined)
  }
  const add = button('Add destination', undefined, { 'data-live-add': '', onclick: () => {
    void save({ name: name.value || 'Live', url: url.value.trim(), key: key.value, enabled: true }).then((ok) => {
      if (!ok) return
      key.value = ''
      url.value = ''
      name.value = ''
    })
  } })
  void refresh().catch(() => undefined)
  return h('details', { class: 'rv-panel rv-disclose live-panel', 'data-live-panel': '' },
    h('summary', { class: 'rv-panel-head' }, broadcast(), h('span', { class: 'rv-panel-title' }, 'Live streaming'), count, h('span', { class: 'rv-chev', 'aria-hidden': 'true' }, icon('back', 14))),
    h('div', { class: 'rv-panel-body' },
      h('p', { class: 'rv-hint' }, 'A take streams to every destination that is on while it records, with the camera bubble as in the player. The recording never depends on the stream. Keys are kept on this computer and are never shown again.'),
      list,
      field('Name', name),
      field('Server address', url),
      field('Stream key', key),
      h('div', { class: 'rv-row studio-row' }, add),
      note,
      linkSection(signal),
    ),
  )
}

studioPlugins.add({
  id: 'live',
  order: 90,
  panel: (ctx) => panel(ctx.signal),
  recbar: (ctx) => indicator(ctx.signal),
})
