/**
 * The player's Privacy panel (src/features/redact): what looks secret in the recording, by kind and time. Findings in
 * the words (transcript, captions, AI outputs) and blur suggestions from a scan of the picture, each with an Apply
 * button; Apply all; Scan the picture (needs Tesseract on this computer, and the panel says when it is missing).
 * Registered by web/src/features/redact.ts.
 *
 * Zero layout shift: the list sits in a box of fixed height that scrolls, every row has the same fixed height, and the
 * summary line and the note have reserved heights. Rows are added, updated and removed in place by id, never rebuilt;
 * nothing the panel shows is text that was found, only a kind, a place and a time.
 */
import { token } from './api.js'
import { clock, h } from './dom.js'
import type { PlayerContext } from './features/registry.js'
import { KIND_WORDS, pending, rowsOf, summaryLine, type Overview, type Row } from './redact-logic.js'
import { button, icon, relabel } from './view-kit.js'

async function call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { Authorization: `Bearer ${token()}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new Error(json.error ?? res.statusText)
  return json
}

const setText = (el: Element | null, text: string): void => {
  if (el && el.textContent !== text) el.textContent = text
}

function timeText(row: Row): string {
  if (row.startMs === undefined) return ''
  const start = clock(row.startMs)
  return row.endMs !== undefined && row.source === 'picture' ? `${start} to ${clock(row.endMs)}` : start
}

export function privacyPanel(ctx: PlayerContext): HTMLElement {
  const { rec } = ctx
  const base = `/api/redact/${encodeURIComponent(rec.id)}`
  const line = h('p', { class: 'prv-line', 'data-redact-line': '' }, 'Looking...')
  const note = h('p', { class: 'prv-note', 'data-redact-note': '' }, '')
  const status = h('p', { class: 'prv-status', 'data-redact-status': '', role: 'status' }, '')
  const applyAll = button('Apply all', 'check', { 'data-redact-apply-all': '', disabled: true })
  const scan = button('Scan the picture', 'refresh', { 'data-redact-scan': '', disabled: true })
  const list = h('ul', { class: 'prv-list', 'data-redact-list': '', 'aria-label': 'What looks secret' })
  const empty = h('li', { class: 'prv-empty', 'data-redact-empty': '' }, '')
  list.append(empty)
  const rows = new Map<string, HTMLElement>()
  let view: Overview | null = null
  let busy = false
  let timer: number | undefined

  const draw = (): void => {
    if (!view) return
    const all = rowsOf(view)
    setText(line, summaryLine(view))
    setText(note, view.frames.note ?? '')
    const keep = new Set(all.map((r) => r.id))
    for (const [id, el] of rows) if (!keep.has(id)) { el.remove(); rows.delete(id) }
    let previous: Element | null = null
    for (const row of all) {
      let el = rows.get(row.id)
      if (!el) {
        const seek = h('button', { type: 'button', class: 'prv-when', 'data-redact-seek': '', 'aria-label': 'Go to this moment' }, '')
        seek.addEventListener('click', () => { const ms = Number(el?.dataset['startMs']); if (Number.isFinite(ms)) ctx.seek(ms) })
        const one = button('Apply', undefined, { 'data-redact-apply': '' })
        one.addEventListener('click', () => void run('Applying...', async () => { await call(base, 'POST', { ids: [row.id] }); ctx.reload() }))
        el = h('li', { class: 'prv-row', 'data-redact-row': row.id },
          h('span', { class: 'prv-what' }, h('span', { class: 'prv-kind', 'data-redact-kind': '' }, ''), h('span', { class: 'prv-where' }, '')),
          seek,
          one)
        rows.set(row.id, el)
      }
      el.dataset['kind'] = row.kind
      el.dataset['source'] = row.source
      el.dataset['state'] = row.applied ? 'done' : 'open'
      el.dataset['startMs'] = row.startMs === undefined ? '' : String(row.startMs)
      setText(el.querySelector('.prv-kind'), KIND_WORDS[row.kind])
      setText(el.querySelector('.prv-where'), row.label)
      const seek = el.querySelector<HTMLButtonElement>('[data-redact-seek]')!
      setText(seek, timeText(row))
      seek.disabled = row.startMs === undefined
      const one = el.querySelector<HTMLButtonElement>('[data-redact-apply]')!
      relabel(one, row.applied ? 'Applied' : 'Apply')
      one.disabled = row.applied || busy
      const place: Element | null = previous ? previous.nextElementSibling : list.firstElementChild
      if (el !== place) list.insertBefore(el, place)
      previous = el
    }
    empty.hidden = all.length > 0
    setText(empty, all.length === 0 ? 'Nothing found' : '')
    applyAll.disabled = busy || pending(all) === 0
    scan.disabled = busy || view.scanning !== null || !view.frames.tesseract
    list.dataset['count'] = String(all.length)
  }

  const load = async (): Promise<void> => {
    view = await call<Overview>(base)
    draw()
    if (view.scanning && timer === undefined) timer = window.setInterval(() => void poll(), 1000)
  }
  const poll = async (): Promise<void> => {
    try {
      await load()
    } catch {
      // the next tick tries again
    }
    if (!view?.scanning && timer !== undefined) {
      window.clearInterval(timer)
      timer = undefined
    }
  }
  ctx.signal.addEventListener('abort', () => { if (timer !== undefined) window.clearInterval(timer) })

  const run = async (working: string, work: () => Promise<void>): Promise<void> => {
    busy = true
    setText(status, working)
    draw()
    try {
      await work()
      setText(status, '')
    } catch (error) {
      setText(status, (error as Error).message)
    } finally {
      busy = false
      draw()
    }
  }

  applyAll.addEventListener('click', () => void run('Applying...', async () => { await call(base, 'POST', {}); ctx.reload() }))
  scan.addEventListener('click', () => void run('Starting the scan...', async () => {
    await call(`${base}/scan`, 'POST')
    await load()
  }))

  void load().catch((error) => {
    if (!ctx.signal.aborted) setText(line, `Could not read the privacy data: ${(error as Error).message}`)
  })

  return h('div', { class: 'prv-panel', 'data-redact-panel': '' },
    h('header', { class: 'prv-head' }, icon('shield', 14), h('strong', {}, 'Privacy')),
    line,
    note,
    h('div', { class: 'prv-actions' }, applyAll, scan),
    status,
    list,
  )
}
