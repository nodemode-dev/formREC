/**
 * The player's Freshness panel (src/wtdiff): for a recording an agent made from a walkthrough, whether each step still
 * matches the site. A row per chapter with its status and, side by side, the picture recorded and the picture the
 * last check took. Buttons check now, record the changed steps again (a new version; the old one is kept) or all of
 * them, and the schedule is a select. Registered by web/src/features/wtdiff.ts.
 *
 * Zero layout shift: every row and picture box exists in the first frame (one per chapter, boxes of a fixed size);
 * the summary arrives later and only changes text, attributes and picture sources inside those boxes. A running check
 * disables the buttons and writes in the status line, whose height is reserved.
 */
import { token } from './api.js'
import { h } from './dom.js'
import type { PlayerContext } from './features/registry.js'
import { button, icon, when } from './view-kit.js'
import { changedIds, infoLine, STATE_WORDS, STEP_WORDS, stateOf, whyText, type Check, type CheckStep, type Summary } from './wtdiff-logic.js'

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

function figure(kind: 'recorded' | 'now', caption: string): HTMLElement {
  const img = h('img', { class: 'wtd-img', alt: '', width: '160', height: '100', hidden: true, decoding: 'async' })
  const none = h('span', { class: 'wtd-none', 'data-wtdiff-none': '' })
  return h('figure', { class: 'wtd-shot', 'data-wtdiff-shot': kind }, h('div', { class: 'wtd-frame' }, img, none), h('figcaption', {}, caption))
}

export function freshnessPanel(ctx: PlayerContext): HTMLElement {
  const { rec } = ctx
  const state = h('span', { class: 'wtd-state', 'data-wtdiff-state': 'unchecked' }, STATE_WORDS.unchecked)
  const line = h('p', { class: 'wtd-line', 'data-wtdiff-line': '' }, 'Loading...')
  const status = h('p', { class: 'wtd-status', 'data-wtdiff-status-line': '', role: 'status' }, '')
  const checkBtn = button('Check now', 'refresh', { 'data-wtdiff-check': '', disabled: true })
  const changedBtn = button('Record changed steps again', 'record', { 'data-wtdiff-rerecord': 'changed', disabled: true })
  const allBtn = button('Record all again', 'film', { 'data-wtdiff-rerecord': 'all', disabled: true })
  const schedule = h('select', { class: 'wtd-schedule', 'data-wtdiff-schedule': '', 'aria-label': 'Check by itself', disabled: true },
    h('option', { value: 'off' }, 'Check on demand'),
    h('option', { value: 'daily' }, 'Check daily'),
    h('option', { value: 'head' }, 'Check when the code changes')) as HTMLSelectElement
  const rows = rec.chapters.map((c) => {
    const chip = h('span', { class: 'wtd-chip', 'data-wtdiff-step-status': '' }, '')
    const why = h('span', { class: 'wtd-why', 'data-wtdiff-why': '' }, '')
    return h('li', { class: 'wtd-row', 'data-wtdiff-step': c.stepId, 'data-status': 'unchecked' },
      h('div', { class: 'wtd-info' }, h('span', { class: 'wtd-title' }, c.title), chip, why),
      h('div', { class: 'wtd-shots' }, figure('recorded', 'Recorded'), figure('now', 'Now')))
  })
  const list = h('ol', { class: 'wtd-list', 'data-wtdiff-list': '', 'aria-label': 'Steps' }, ...rows)
  let summary: Summary | null = null
  let busy = false

  const shot = (row: HTMLElement, kind: 'recorded' | 'now', file: string | undefined, label: string, version: string): void => {
    const fig = row.querySelector<HTMLElement>(`[data-wtdiff-shot="${kind}"]`)
    const img = fig?.querySelector<HTMLImageElement>('.wtd-img')
    const none = fig?.querySelector<HTMLElement>('[data-wtdiff-none]')
    if (!img || !none) return
    const src = file ? `${ctx.src(file)}${ctx.src(file).includes('?') ? '&' : '?'}v=${encodeURIComponent(version)}` : ''
    if (src && img.getAttribute('src') !== src) img.setAttribute('src', src)
    if (!src && img.hasAttribute('src')) img.removeAttribute('src')
    img.hidden = !src
    setText(none, src ? '' : label)
  }

  const draw = (): void => {
    if (!summary) return
    const check: Check | null = summary.check
    const overall = stateOf(check)
    state.dataset['wtdiffState'] = overall
    setText(state, STATE_WORDS[overall])
    setText(line, summary.baseline
      ? infoLine(summary, rec.updatedAt, rec.version, when)
      : 'This recording was made without a freshness baseline (before it existed, or with it turned off). Record the walkthrough again to get one.')
    const by = new Map<string, CheckStep>((check?.steps ?? []).map((s) => [s.stepId, s]))
    const base = new Map(summary.steps.map((s) => [s.stepId, s.shot]))
    const version = check?.at ?? rec.updatedAt ?? rec.createdAt
    for (const row of rows) {
      const id = row.dataset['wtdiffStep']!
      const step = by.get(id)
      const st = step?.status ?? 'unchecked'
      row.dataset['status'] = st
      setText(row.querySelector('[data-wtdiff-step-status]'), STEP_WORDS[st])
      setText(row.querySelector('[data-wtdiff-why]'), whyText(step))
      shot(row, 'recorded', base.get(id), base.has(id) ? 'No picture' : 'No baseline', version)
      const nowFile = st === 'same' ? base.get(id) : step?.shot
      shot(row, 'now', nowFile, !step ? 'Not checked' : step.reasons.includes('target-missing') ? 'Not on the page' : step.status === 'broken' ? 'No picture' : 'No picture', version)
    }
    const ready = summary.baseline && !busy
    checkBtn.disabled = !ready
    allBtn.disabled = !ready
    changedBtn.disabled = !ready || changedIds(check).length === 0
    schedule.disabled = !summary.baseline || busy
    // While a change is being saved the select keeps what the person chose; it follows the saved value after.
    if (!busy && schedule.value !== summary.schedule.mode) schedule.value = summary.schedule.mode
  }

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
  const load = async (): Promise<void> => {
    summary = await call<Summary>(`/api/wtdiff/recordings/${encodeURIComponent(rec.id)}`)
    draw()
  }

  checkBtn.addEventListener('click', () => void run('Checking: replaying the walkthrough on the site...', async () => {
    await call(`/api/wtdiff/recordings/${encodeURIComponent(rec.id)}/check`, 'POST')
    await load()
  }))
  const rerecord = (steps: 'changed' | 'all'): void => void run(steps === 'all' ? 'Recording the whole walkthrough again...' : 'Recording the changed steps again...', async () => {
    await call(`/api/wtdiff/recordings/${encodeURIComponent(rec.id)}/rerecord`, 'POST', { steps })
    ctx.reload()
  })
  changedBtn.addEventListener('click', () => rerecord('changed'))
  allBtn.addEventListener('click', () => rerecord('all'))
  schedule.addEventListener('change', () => {
    const mode = schedule.value
    void run('Saving...', async () => {
      await call(`/api/wtdiff/recordings/${encodeURIComponent(rec.id)}/schedule`, 'PUT', { mode })
      await load()
    })
  })

  void load().catch((error) => {
    if (!ctx.signal.aborted) setText(line, `Could not read the freshness data: ${(error as Error).message}`)
  })

  return h('div', { class: 'wtd-panel', 'data-wtdiff-panel': '' },
    h('header', { class: 'wtd-head' }, icon('refresh', 14), h('strong', {}, 'Freshness'), state),
    line,
    h('div', { class: 'wtd-actions' }, checkBtn, changedBtn, allBtn),
    h('label', { class: 'wtd-sched' }, h('span', {}, 'Schedule'), schedule),
    status,
    list,
  )
}
