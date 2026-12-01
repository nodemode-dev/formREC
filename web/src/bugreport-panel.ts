/**
 * The player's Bug report panel (Loom R2-37 Bug Report mode): what the browser extension kept while it recorded a tab
 * with Bug report on. A device line, counts, a timeline strip with a mark for every error and failed request (click to
 * seek), and the list of rows (click to seek). Registered by web/src/features/extension.ts.
 *
 * Zero layout shift: the panel's head, the strip (fixed height) and the list box (fills the side page and scrolls) exist
 * in the first frame; the report arrives later and only changes text and the strip's and list's children inside their
 * reserved boxes. Everything from the page is text (textContent), never HTML.
 */
import { token } from './api.js'
import { h } from './dom.js'
import type { PlayerContext } from './features/registry.js'
import { icon } from './view-kit.js'
import { clock, codeText, counts, deviceLine, markAt, rows, type BugCode, type BugReport, type Row } from './bugreport-logic.js'

async function load(id: string, signal: AbortSignal): Promise<{ report: BugReport | null; code: BugCode | null }> {
  const res = await fetch(`/api/extension/recordings/${encodeURIComponent(id)}/bugreport`, { headers: { Authorization: `Bearer ${token()}` }, signal })
  if (!res.ok) throw new Error(`FormREC answered ${res.status}`)
  const body = (await res.json()) as { bugReport: BugReport | null; code?: BugCode | null }
  return { report: body.bugReport, code: body.code ?? null }
}

const NONE = 'No bug report with this recording. In the browser extension, turn on Bug report and record a tab: its console errors, failed requests and browser details are kept with the take.'
const LIMITS = 'Kept by the extension from the recorded tab only: not what was logged before recording started, not workers or other sites\' frames, not request bodies, and not pages on another site after a navigation. Secret-looking URL parameters are redacted.'

function setText(el: Element, text: string): void {
  if (el.textContent !== text) el.textContent = text
}

export function bugReportPanel(ctx: PlayerContext): HTMLElement {
  const device = h('p', { class: 'bug-device', 'data-bugreport-device': '' }, 'Loading...')
  const tally = h('span', { class: 'bug-tally', 'data-bugreport-counts': '' }, '')
  const strip = h('div', { class: 'bug-strip', 'data-bugreport-timeline': '', role: 'group', 'aria-label': 'Errors and failed requests on the timeline' })
  const head = h('div', { class: 'bug-playhead', 'aria-hidden': 'true' })
  strip.append(head)
  const all = h('input', { type: 'checkbox', 'data-bugreport-all': '' }) as HTMLInputElement
  const list = h('ol', { class: 'bug-list', 'data-bugreport-list': '', 'aria-label': 'Bug report entries' })
  const note = h('p', { class: 'bug-note', 'data-bugreport-note': '' }, LIMITS)
  // Where in the code (stack frames and the failing step); a box of fixed height that only its text changes.
  const codeBox = h('pre', { class: 'bug-code', 'data-bugreport-code': '', 'aria-label': 'Code the report points at' }, '')
  let report: BugReport | null = null

  const rowEl = (r: Row): HTMLElement =>
    h('li', { class: 'bug-row', 'data-bugreport-row': r.kind },
      h('button', { type: 'button', class: 'bug-time', 'data-bugreport-seek': String(r.atMs), title: 'Play from here', onclick: () => ctx.seek(r.atMs) }, clock(r.atMs)),
      h('span', { class: 'bug-kind', 'data-kind': r.kind }, r.kind === 'request' ? 'request' : r.kind),
      h('span', { class: 'bug-body' }, h('span', { class: 'bug-title' }, r.title), h('span', { class: 'bug-detail' }, r.detail)))

  const draw = (): void => {
    if (!report) return
    const shown = rows(report, all.checked ? 'all' : 'problems')
    list.replaceChildren(...(shown.length > 0 ? shown.map(rowEl) : [h('li', { class: 'bug-empty' }, 'No errors or failed requests were seen in this take.')]))
    const marks = rows(report, 'problems').map((r) => {
      const mark = h('button', {
        type: 'button', class: 'bug-mark', 'data-bugreport-mark': r.kind,
        title: `${clock(r.atMs)} ${r.title}`, 'aria-label': `${r.kind} at ${clock(r.atMs)}`, onclick: () => ctx.seek(r.atMs),
      })
      // CSSOM, not a style attribute: the page's CSP allows no inline style attributes.
      mark.style.left = `${markAt(r.atMs, ctx.rec.durationMs)}%`
      return mark
    })
    strip.replaceChildren(head, ...marks)
  }
  all.addEventListener('change', draw)

  ctx.onTime((ms) => { head.style.left = `${markAt(ms, ctx.rec.durationMs)}%` })

  void load(ctx.rec.id, ctx.signal).then(({ report: got, code }) => {
    report = got
    setText(codeBox, codeText(code))
    if (!got) {
      device.textContent = NONE
      list.replaceChildren(h('li', { class: 'bug-empty' }, 'Nothing to show.'))
      return
    }
    const c = counts(got)
    device.textContent = `${deviceLine(got.device)}${got.page.url ? `. Page: ${got.page.url}` : ''}`
    tally.textContent = `${c.errors} errors, ${c.warnings} warnings, ${c.failed} failed requests${got.truncated ? ' (some lines were dropped to keep it small)' : ''}`
    draw()
  }, (error) => {
    if (ctx.signal.aborted) return
    device.textContent = `Could not read the bug report: ${(error as Error).message}`
  })

  return h('div', { class: 'bug-panel', 'data-bugreport-panel': '' },
    h('header', { class: 'bug-head' }, icon('warn', 14), h('strong', {}, 'Bug report'), tally),
    device,
    strip,
    h('label', { class: 'bug-filter' }, all, 'Show every console line and page load'),
    codeBox,
    list,
    note)
}
