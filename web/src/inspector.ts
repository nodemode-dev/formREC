import { h } from './dom.js'

export interface InspectorTab {
  id: string
  label: string
  icon: SVGSVGElement
  body: (Node | null)[]
  actions?: (Node | null)[]
  group?: string
}

export interface Inspector {
  el: HTMLElement
  select(id: string, focus?: boolean): void
  selected(): string
  has(id: string): boolean
  append(id: string, ...nodes: (Node | null)[]): void
  badge(id: string, text: string): void
  reveal(node: Node): void
}

interface Slot { tab: HTMLButtonElement; panel: HTMLElement; body: HTMLElement; badge: HTMLElement }

const STORE = 'formrec.inspector.'

function remembered(key: string): string | undefined {
  try { return localStorage.getItem(STORE + key) ?? undefined } catch { return undefined }
}

function remember(key: string, id: string): void {
  try { localStorage.setItem(STORE + key, id) } catch { return }
}

export function createInspector(opts: { key: string; label: string; tabs: InspectorTab[]; initial?: string }): Inspector {
  const slots = new Map<string, Slot>()
  const order: string[] = []
  const rail = h('div', { class: 'ins-rail', role: 'tablist', 'aria-orientation': 'vertical', 'aria-label': opts.label })
  const stack = h('div', { class: 'ins-stack' })
  let lastGroup: string | undefined
  for (const t of opts.tabs) {
    const base = `ins-${opts.key}-${t.id}`
    const badge = h('span', { class: 'ins-badge', 'data-inspector-badge': t.id, 'aria-hidden': 'true' })
    const tab = h('button', {
      type: 'button', class: 'ins-tab', role: 'tab', id: `${base}-tab`, 'aria-controls': `${base}-panel`, 'aria-selected': 'false', tabindex: '-1',
      title: t.label, 'aria-label': t.label, 'data-inspector-tab': t.id,
    }, t.icon, badge) as HTMLButtonElement
    t.icon.classList.add('ins-tab-icon')
    if (lastGroup !== undefined && t.group !== lastGroup) rail.append(h('span', { class: 'ins-sep', 'aria-hidden': 'true' }))
    lastGroup = t.group
    rail.append(tab)
    const body = h('div', { class: 'ins-body' }, ...t.body)
    for (const title of body.querySelectorAll(':scope > .rv-panel > .rv-panel-head .rv-panel-title')) {
      if (title.textContent?.trim().toLowerCase() === t.label.toLowerCase()) title.closest('.rv-panel')!.classList.add('ins-same-title')
    }
    const panel = h('section', { class: 'ins-panel', role: 'tabpanel', id: `${base}-panel`, 'aria-labelledby': `${base}-tab`, 'data-inspector-panel': t.id, hidden: true },
      h('header', { class: 'ins-head' }, h('h2', { class: 'ins-title' }, t.label), ...(t.actions ?? [])),
      body)
    stack.append(panel)
    slots.set(t.id, { tab, panel, body, badge })
    order.push(t.id)
  }
  const pick = (want: string | undefined): string => (want && slots.has(want) ? want : opts.initial && slots.has(opts.initial) ? opts.initial : order[0] ?? '')
  let current = ''
  const show = (id: string): void => {
    const next = slots.get(id)
    if (!next || id === current) return
    const prev = slots.get(current)
    if (prev) {
      prev.tab.setAttribute('aria-selected', 'false')
      prev.tab.tabIndex = -1
      prev.panel.hidden = true
    }
    next.tab.setAttribute('aria-selected', 'true')
    next.tab.tabIndex = 0
    next.panel.hidden = false
    current = id
    el.dataset['inspectorSelected'] = id
  }
  const el = h('div', { class: 'ins', 'data-inspector': opts.key }, rail, stack)
  show(pick(remembered(opts.key)))
  const select = (id: string, focus = false): void => {
    if (!slots.has(id)) return
    show(id)
    remember(opts.key, id)
    if (focus) slots.get(id)!.tab.focus()
  }
  rail.addEventListener('click', (e) => {
    const tab = (e.target as Element).closest<HTMLButtonElement>('[data-inspector-tab]')
    if (tab) select(tab.dataset['inspectorTab']!)
  })
  rail.addEventListener('keydown', (e) => {
    const from = (e.target as Element).closest<HTMLElement>('[data-inspector-tab]')?.dataset['inspectorTab'] ?? current
    const at = order.indexOf(from)
    const step = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0
    const to = step ? (at + step + order.length) % order.length : e.key === 'Home' ? 0 : e.key === 'End' ? order.length - 1 : -1
    if (to < 0) return
    e.preventDefault()
    select(order[to]!, true)
  })
  return {
    el,
    select,
    selected: () => current,
    has: (id) => slots.has(id),
    append: (id, ...nodes) => {
      const slot = slots.get(id)
      if (!slot) return
      for (const n of nodes) if (n) slot.body.append(n)
    },
    badge: (id, text) => {
      const slot = slots.get(id)
      if (!slot || slot.badge.textContent === text) return
      slot.badge.textContent = text
      slot.badge.dataset['shown'] = String(text !== '')
    },
    reveal: (node) => {
      for (const [id, slot] of slots) if (slot.panel.contains(node)) { select(id); return }
    },
  }
}
