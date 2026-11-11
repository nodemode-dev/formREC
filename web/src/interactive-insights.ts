/**
 * What viewers did with a recording's interactive demo: views, completion, call-to-action clicks, how often the
 * hotspot moved a viewer on against Next and the keys, and for each shown step how many reached it and where they
 * stopped. One block, drawn in the demo editor and in the player's Demo insights panel. The block exists complete
 * (four tiles at zero, a list box of a fixed height) before any number arrives; numbers and rows are set in place.
 */
import { h } from './dom.js'
import { interactiveApi, type DemoInsights } from './interactive-api.js'

const pct = (r: number): string => `${Math.round(r * 100)}%`

export interface InsightsBlock { el: HTMLElement; load(): Promise<void> }

export function insightsBlock(id: string): InsightsBlock {
  const tiles: [string, string][] = [['views', 'Views'], ['completion', 'Completed'], ['cta', 'Button clicks'], ['hotspot', 'Moved on by hotspot']]
  const values = new Map(tiles.map(([k]) => [k, h('strong', { class: 'ivi-v', 'data-ivi-stat': k }, '0')]))
  const note = h('p', { class: 'ivi-note', 'data-ivi-note': '' }, 'No views of the demo yet. Views come from the share page; your own preview is left out.')
  const list = h('ul', { class: 'ivi-steps', 'data-ivi-steps': '' })
  const rows = new Map<string, { row: HTMLElement; meta: HTMLElement }>()

  const set = (ins: DemoInsights): void => {
    values.get('views')!.textContent = String(ins.views)
    values.get('completion')!.textContent = pct(ins.completionRate)
    values.get('cta')!.textContent = String(ins.ctaClicks)
    values.get('hotspot')!.textContent = pct(ins.hotspotShare)
    el.toggleAttribute('data-ivi-empty', ins.views === 0)
    const keep = new Set(ins.steps.map((s) => s.id))
    for (const [sid, r] of rows) if (!keep.has(sid)) { r.row.remove(); rows.delete(sid) }
    ins.steps.forEach((s, i) => {
      let r = rows.get(s.id)
      if (!r) {
        const meta = h('span', { class: 'ivi-meta' })
        r = { row: h('li', { class: 'ivi-step', 'data-ivi-step': s.id }, h('span', { class: 'ivi-name' }, ''), meta), meta }
        rows.set(s.id, r)
        list.append(r.row)
      }
      const name = r.row.firstElementChild as HTMLElement
      const label = `${i + 1}. ${s.title}`
      if (name.textContent !== label) name.textContent = label
      const text = `${s.reached} reached, ${s.stoppedHere} stopped here, left by hotspot ${s.leftBy.hotspot}, Next ${s.leftBy.next}, keys ${s.leftBy.key}`
      if (r.meta.textContent !== text) r.meta.textContent = text
      r.row.dataset['reached'] = String(s.reached)
    })
  }

  // The note keeps its row whether it is shown or not (data-ivi-empty is what shows it), so the list never moves.
  const el = h('div', { class: 'ivi', 'data-ivi': '', 'data-ivi-empty': '' },
    h('div', { class: 'ivi-stats' }, ...tiles.map(([k, label]) => h('div', { class: 'ivi-stat' }, values.get(k)!, h('span', {}, label)))),
    note, list)
  return {
    el,
    async load() {
      try {
        set(await interactiveApi.insights(id))
      } catch (error) {
        el.setAttribute('data-ivi-empty', '')
        const said = (error as Error).message
        note.textContent = said.charAt(0).toUpperCase() + said.slice(1)
      }
    },
  }
}
