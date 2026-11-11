/**
 * The player's Variants panel (src/variants): for a recording an agent made from a walkthrough that declares variables
 * ({{name}}), record it again for each set of values pasted as CSV or JSON. Each variant is a recording of its own
 * (listed here, linked to this one), recorded one after another with progress and a Cancel. Registered by
 * web/src/features/variants.ts.
 *
 * Zero layout shift: every box exists in the first frame at a fixed size (the variables list, the values box, the
 * progress bar, the status line and the variants list scroll inside their own boxes); the server's answer only changes
 * text, attributes and the bar's --p custom property, and rows are added at the end of their own scrolling box.
 */
import { token } from './api.js'
import { h } from './dom.js'
import type { PlayerContext } from './features/registry.js'
import { button, icon, when } from './view-kit.js'

interface Declared { name: string; default?: string; description?: string; private: boolean }
interface Item { id: string; title: string; createdAt: string; values: Record<string, string> }
interface Result { index: number; ok: boolean; id?: string; title?: string; values: Record<string, string>; error?: string; failedSteps?: string[] }
interface Job { id: string; state: 'running' | 'done' | 'cancelled' | 'failed'; total: number; done: number; results: Result[]; current: { index: number; step: number; steps: number; title: string } | null; error?: string }
interface Summary { variables: Declared[]; variants: Item[]; job: Job | null }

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

/** A CSV to start from: the variable names, then one row of their defaults. */
export function csvTemplate(vars: readonly Declared[]): string {
  const cell = (s: string): string => (/[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s)
  return `${vars.map((v) => cell(v.name)).join(',')}\n${vars.map((v) => cell(v.default ?? '')).join(',')}\n`
}

export function valuesLine(values: Record<string, string>): string {
  return Object.entries(values).map(([k, v]) => `${k}=${v}`).join(', ')
}

export function statusLine(job: Job | null): string {
  if (!job) return ''
  const failed = job.results.filter((r) => !r.ok)
  const base = `${job.results.length - failed.length} of ${job.total} recorded${failed.length > 0 ? `, ${failed.length} failed` : ''}`
  if (job.state === 'running') {
    const c = job.current
    return c ? `Recording ${c.index + 1} of ${job.total}${c.steps > 0 ? `, step ${c.step} of ${c.steps}` : ''}: ${c.title}` : base
  }
  if (job.state === 'cancelled') return `Cancelled: ${base}`
  if (job.state === 'failed') return `Stopped: ${job.error ?? 'the run failed'}`
  return failed[0]?.error ? `${base}. ${failed[0].error.split('\n')[0]}` : base
}

export function progressOf(job: Job | null): number {
  if (!job || job.total === 0) return 0
  if (job.state !== 'running') return job.results.length / job.total
  const step = job.current && job.current.steps > 0 ? job.current.step / job.current.steps : 0
  return Math.min(1, (job.results.length + step) / job.total)
}

export function variantsPanel(ctx: PlayerContext): HTMLElement {
  const { rec } = ctx
  const id = encodeURIComponent(rec.id)
  const line = h('p', { class: 'var-line', 'data-variants-line': '' }, 'Loading...')
  const vars = h('ul', { class: 'var-vars', 'data-variants-vars': '', 'aria-label': 'Variables' })
  const values = h('textarea', { class: 'var-values', 'data-variants-values': '', 'aria-label': 'Value sets as CSV or JSON', spellcheck: 'false', disabled: true, placeholder: 'One row per variant: a CSV whose first row names the variables, or a JSON array of {name: value}.' }) as HTMLTextAreaElement
  const run = button('Record variants', 'record', { 'data-variants-run': '', disabled: true })
  const cancel = button('Cancel', 'refresh', { 'data-variants-cancel': '', disabled: true })
  const bar = h('div', { class: 'var-bar', 'data-variants-bar': '', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0' }, h('span', { class: 'var-fill' }))
  const status = h('p', { class: 'var-status', 'data-variants-status': '', role: 'status' }, '')
  const list = h('ul', { class: 'var-list', 'data-variants-list': '', 'aria-label': 'Variants' })
  let summary: Summary | null = null
  let job: Job | null = null
  let timer: number | undefined
  let busy = false
  /** Why the last Record variants press was refused; shown in place of the run's status until the next press. */
  let refused = ''

  const draw = (): void => {
    if (!summary) return
    const has = summary.variables.length > 0
    setText(line, rec.variantOf
      ? `A variant${rec.variantOf.id ? ' of another recording' : ''}: ${valuesLine(rec.variantOf.values) || 'no values kept'}.`
      : has ? `${summary.variables.length} variable${summary.variables.length === 1 ? '' : 's'}. Each row of values becomes a recording of its own, one after another (at most 50).`
        : 'This walkthrough declares no variables. Add "variables" and use {{name}} in it to record variants.')
    for (const v of summary.variables) {
      if (vars.querySelector(`[data-variants-var="${CSS.escape(v.name)}"]`)) continue
      vars.append(h('li', { class: 'var-var', 'data-variants-var': v.name },
        h('code', {}, `{{${v.name}}}`), h('span', { class: 'var-default' }, v.default === undefined ? 'no default' : `default ${v.default}`), v.private ? h('span', { class: 'var-priv' }, 'private') : null))
    }
    if (has && values.value === '' && !values.dataset['touched']) values.value = csvTemplate(summary.variables)
    const running = job?.state === 'running'
    values.disabled = !has || busy || running
    run.disabled = !has || busy || running
    cancel.disabled = !running
    const shown = new Set([...list.querySelectorAll<HTMLElement>('[data-variants-item]')].map((el) => el.dataset['variantsItem']))
    for (const item of summary.variants) {
      if (shown.has(item.id)) continue
      const row = h('li', { class: 'var-item', 'data-variants-item': item.id },
        h('a', { class: 'var-title', href: `#/f/${encodeURIComponent(item.id)}` }, item.title),
        h('span', { class: 'var-vals' }, valuesLine(item.values)),
        h('span', { class: 'var-when' }, when(item.createdAt)))
      list.append(row)
    }
    setText(status, refused || (busy && job?.state !== 'running' ? 'Checking the values...' : statusLine(job)))
    const p = progressOf(job)
    bar.style.setProperty('--p', String(p))
    bar.setAttribute('aria-valuenow', String(Math.round(p * 100)))
    bar.dataset['state'] = job?.state ?? 'idle'
  }

  const stopPolling = (): void => {
    if (timer !== undefined) window.clearInterval(timer)
    timer = undefined
  }
  const load = async (): Promise<void> => {
    summary = await call<Summary>(`/api/variants/recordings/${id}`)
    if (summary.job && !job) job = summary.job
    draw()
    if (job?.state === 'running' && timer === undefined) poll()
  }
  const poll = (): void => {
    stopPolling()
    timer = window.setInterval(() => {
      if (ctx.signal.aborted || !job) return stopPolling()
      void call<Job>(`/api/variants/jobs/${job.id}`).then(async (next) => {
        const grew = next.results.length !== job?.results.length
        job = next
        if (next.state !== 'running') stopPolling()
        if (grew || next.state !== 'running') summary = { ...(summary as Summary), variants: (await call<Summary>(`/api/variants/recordings/${id}`)).variants }
        draw()
      }).catch((error: Error) => {
        stopPolling()
        setText(status, error.message)
      })
    }, 700)
  }
  ctx.signal.addEventListener('abort', stopPolling)

  values.addEventListener('input', () => { values.dataset['touched'] = '1' })
  run.addEventListener('click', () => {
    busy = true
    refused = ''
    draw()
    void call<Job>(`/api/variants/recordings/${id}/run`, 'POST', { values: values.value }).then((started) => {
      job = started
      poll()
    }).catch((error: Error) => { refused = error.message }).finally(() => {
      busy = false
      draw()
    })
  })
  cancel.addEventListener('click', () => {
    if (!job) return
    cancel.disabled = true
    void call<Job>(`/api/variants/jobs/${job.id}/cancel`, 'POST').then((next) => { job = next; draw() }).catch((error: Error) => setText(status, error.message))
  })

  void load().catch((error) => {
    if (!ctx.signal.aborted) setText(line, `Could not read the variants: ${(error as Error).message}`)
  })

  return h('div', { class: 'var-panel', 'data-variants-panel': '' },
    h('header', { class: 'var-head' }, icon('film', 14), h('strong', {}, 'Variants')),
    line,
    vars,
    values,
    h('div', { class: 'var-actions' }, run, cancel),
    bar,
    status,
    list,
  )
}
