/**
 * The interactive demo editor, at #/interactive/<id>: build the demo from the recording's steps, preview it with the
 * same player the share page uses (interactive-view.ts), edit each step's title and words, hide a step, drag or resize
 * the hotspot on the picture, and export the offline zip. The share links the demo has are shown once the recording is
 * shared.
 *
 * The view is complete in its first frame: the preview pane and the steps column exist before the data arrives, the
 * preview slot has a reserved height, and later changes set values, attributes and text in rows that are already
 * there. Building replaces the preview's contents once (a new picture size), as the person asked for.
 */
import { api } from './api.js'
import { h } from './dom.js'
import { icon } from './view-kit.js'
import { interactiveApi, viewOf, type Demo, type DemoState, type DemoStep, type Hotspot } from './interactive-api.js'
import { insightsBlock } from './interactive-insights.js'
import { mountDemo, type DemoHandle } from './interactive-view.js'

export async function interactiveView(id: string): Promise<HTMLElement> {
  const [rec, first] = await Promise.all([api.get(id), interactiveApi.get(id)])
  let state: DemoState = first
  let handle: DemoHandle | undefined
  const leave = new AbortController()
  window.addEventListener('formrec:leave', () => { leave.abort(); handle?.destroy() }, { once: true })

  const status = h('p', { class: 'ive-status', 'data-ive-status': '', role: 'status' }, '')
  const say = (text: string, kind: 'info' | 'error' = 'info'): void => {
    status.textContent = text
    status.dataset['state'] = kind
  }
  const buildBtn = h('button', { type: 'button', class: 'btn', 'data-ive-build': '' }, icon('refresh', 14), h('span', {}, 'Build'))
  const exportBtn = h('button', { type: 'button', class: 'btn', 'data-ive-export': '' }, icon('download', 14), h('span', {}, 'Export zip'))
  const link = h('input', { class: 'ive-link', 'data-ive-link': '', readonly: '', 'aria-label': 'Demo link', placeholder: 'Share the recording to get a link for the demo' }) as HTMLInputElement
  const slot = h('div', { class: 'ive-preview', 'data-ive-preview': '' })
  const list = h('div', { class: 'ive-steps', 'data-ive-steps': '' })
  const langBox = h('div', { class: 'ive-langs', 'data-ive-langs': '' })
  const insights = insightsBlock(id)
  const root = h('div', { class: 'rv', 'data-interactive-view': '', 'data-ive-state': 'empty' },
    h('section', { class: 'iv-pane' },
      h('div', { class: 'ive-head' }, buildBtn, exportBtn, link),
      status, slot),
    // Above the list of steps, which is empty until the demo is built: what sits above it never moves when the rows arrive.
    h('section', { class: 'iv-pane' }, langBox, h('h3', { class: 'ive-sub' }, 'What viewers did'), insights.el, list))

  const names = typeof Intl !== 'undefined' && 'DisplayNames' in Intl ? new Intl.DisplayNames(['en'], { type: 'language' }) : undefined
  const langName = (code: string): string => {
    try { return names?.of(code) ?? code } catch { return code }
  }
  const langRows = new Map<string, { row: HTMLElement; make: HTMLButtonElement; drop: HTMLButtonElement; label: HTMLElement }>()
  const syncLangs = (): void => {
    const t = state.translation
    for (const l of t.languages) {
      const r = langRows.get(l.code)
      if (!r) continue
      r.row.dataset['state'] = l.translated ? (l.stale ? 'stale' : 'done') : 'none'
      const name = langName(l.code)
      r.label.textContent = l.translated ? (l.stale ? `${name} (out of date)` : `${name} (translated)`) : name
      const text = l.translated ? 'Translate again' : 'Translate'
      if (r.make.textContent !== text) r.make.textContent = text
      r.make.toggleAttribute('disabled', !state.demo || !t.translatorReady)
      r.drop.toggleAttribute('disabled', !l.translated)
    }
  }
  const buildLangs = (): void => {
    const t = state.translation
    const nodes: HTMLElement[] = t.languages.map((l) => {
      const label = h('span', {}, langName(l.code))
      const make = h('button', { type: 'button', class: 'btn btn-ghost', 'data-ive-translate': l.code }, 'Translate') as HTMLButtonElement
      const drop = h('button', { type: 'button', class: 'btn btn-ghost', 'data-ive-untranslate': l.code }, 'Remove') as HTMLButtonElement
      const row = h('div', { class: 'ive-lang', 'data-ive-lang': l.code, 'data-state': 'none' }, label, make, drop)
      make.addEventListener('click', async () => {
        const got = await busy('Translating', () => interactiveApi.translate(id, l.code))
        if (got) apply(got)
      })
      drop.addEventListener('click', async () => {
        const got = await busy('Removing', () => interactiveApi.dropTranslation(id, l.code))
        if (got) apply(got)
      })
      langRows.set(l.code, { row, make, drop, label })
      return row
    })
    langBox.replaceChildren(...(nodes.length > 0 ? nodes : [h('span', { class: 'ive-hint', 'data-ive-lang-hint': '' }, 'To offer the demo in other languages, translate the recording\'s transcript first.')]))
    syncLangs()
  }

  const rows = new Map<string, { row: HTMLElement; title: HTMLInputElement; text: HTMLTextAreaElement; hide: HTMLButtonElement; spot: HTMLButtonElement }>()

  const busy = async <T>(what: string, work: () => Promise<T>): Promise<T | undefined> => {
    root.dataset['iveBusy'] = what
    say(`${what}...`)
    try {
      const out = await work()
      say('')
      return out
    } catch (error) {
      say((error as Error).message, 'error')
      return undefined
    } finally {
      delete root.dataset['iveBusy']
    }
  }

  const imageUrl = (demo: Demo) => (s: { image: string }): string => `${api.media(id, s.image)}&b=${encodeURIComponent(demo.builtAt)}`

  const syncRow = (step: DemoStep): void => {
    const r = rows.get(step.id)
    if (!r) return
    r.row.dataset['hidden'] = String(step.hidden)
    if (document.activeElement !== r.title && r.title.value !== step.title) r.title.value = step.title
    if (document.activeElement !== r.text && r.text.value !== step.text) r.text.value = step.text
    r.hide.setAttribute('aria-pressed', String(step.hidden))
    r.hide.textContent = step.hidden ? 'Show' : 'Hide'
    r.spot.textContent = step.hotspot ? 'Remove hotspot' : 'Add hotspot'
    r.spot.dataset['has'] = String(Boolean(step.hotspot))
  }

  const apply = (next: DemoState): void => {
    state = next
    syncLangs()
    const demo = next.demo
    if (!demo) return
    handle?.setDemo(viewOf(demo))
    for (const step of demo.steps) syncRow(step)
    link.value = next.links[0] ?? ''
  }

  const save = async (edit: { id: string; title?: string; text?: string; hidden?: boolean; hotspot?: Hotspot | null }): Promise<void> => {
    const got = await busy('Saving', () => interactiveApi.edit(id, { steps: [edit] }))
    if (got) apply(got)
    else if (state.demo) for (const step of state.demo.steps) syncRow(step)
  }

  const buildRows = (demo: Demo): void => {
    rows.clear()
    const nodes = demo.steps.map((step, i) => {
      const title = h('input', { type: 'text', maxlength: '200', 'aria-label': `Step ${i + 1} title`, 'data-ive-title': step.id, value: step.title }) as HTMLInputElement
      const text = h('textarea', { maxlength: '2000', 'aria-label': `Step ${i + 1} words`, 'data-ive-text': step.id }, step.text) as HTMLTextAreaElement
      const hide = h('button', { type: 'button', class: 'btn btn-ghost', 'data-ive-hide': step.id, 'aria-pressed': 'false' }, 'Hide') as HTMLButtonElement
      const spot = h('button', { type: 'button', class: 'btn btn-ghost', 'data-ive-spot': step.id }, 'Add hotspot') as HTMLButtonElement
      const row = h('div', { class: 'ive-step', 'data-ive-step': step.id, 'data-hidden': 'false' },
        h('div', { class: 'ive-step-main' }, title, text),
        h('div', { class: 'ive-step-side' }, hide, spot))
      const current = (): DemoStep => state.demo!.steps.find((s) => s.id === step.id)!
      title.addEventListener('change', () => void save({ id: step.id, title: title.value }))
      text.addEventListener('change', () => void save({ id: step.id, text: text.value }))
      hide.addEventListener('click', () => void save({ id: step.id, hidden: !current().hidden }))
      spot.addEventListener('click', () => {
        const pic = state.demo!.picture
        const box = { x: Math.round(pic.width * 0.35), y: Math.round(pic.height * 0.35), width: Math.round(pic.width * 0.3), height: Math.round(pic.height * 0.2) }
        void save({ id: step.id, hotspot: current().hotspot ? null : box })
      })
      row.addEventListener('focusin', () => {
        const visible = state.demo!.steps.filter((s) => !s.hidden)
        const at = visible.findIndex((s) => s.id === step.id)
        if (at >= 0 && handle && handle.index() !== at) handle.go(at)
        for (const r of rows.values()) r.row.toggleAttribute('data-active', r.row === row)
      })
      rows.set(step.id, { row, title, text, hide, spot })
      return row
    })
    list.replaceChildren(...nodes)
    for (const step of demo.steps) syncRow(step)
  }

  const show = (demo: Demo): void => {
    handle?.destroy()
    const stage = h('div', { class: 'iv', 'data-ive-player': '' })
    slot.replaceChildren(stage)
    handle = mountDemo(stage, viewOf(demo), {
      imageUrl: imageUrl(demo),
      editable: {
        onHotspot: (stepId, hotspot) => {
          const rounded = { x: Math.round(hotspot.x * 100) / 100, y: Math.round(hotspot.y * 100) / 100, width: Math.round(hotspot.width * 100) / 100, height: Math.round(hotspot.height * 100) / 100 }
          void save({ id: stepId, hotspot: rounded })
        },
      },
    })
    buildRows(demo)
    root.dataset['iveState'] = 'built'
    buildBtn.querySelector('span')!.textContent = 'Rebuild'
    exportBtn.removeAttribute('disabled')
    link.value = state.links[0] ?? ''
  }

  buildBtn.addEventListener('click', async () => {
    const got = await busy('Building', () => interactiveApi.build(id))
    if (got?.demo) {
      state = got
      show(got.demo)
      syncLangs()
      void insights.load()
    }
  })
  exportBtn.addEventListener('click', async () => {
    const made = await busy('Exporting', () => interactiveApi.exportZip(id))
    if (made) {
      say(`Saved ${made.zip}`)
      const a = h('a', { href: interactiveApi.zipUrl(id), download: `${id}-demo.zip` })
      a.click()
    }
  })

  if (!state.canBuild) {
    buildBtn.setAttribute('disabled', '')
    say(state.reason ?? 'A demo cannot be made from this recording.', 'error')
  }
  buildLangs()
  void insights.load()
  if (state.demo) show(state.demo)
  else {
    exportBtn.setAttribute('disabled', '')
    slot.append(h('div', { class: 'ive-empty', 'data-ive-empty': '' }, `${rec.title}: build the demo to get one picture for each of the recording's steps.`))
  }
  return root
}
