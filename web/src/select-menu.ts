import { onAndroid } from './android.js'
import { h } from './dom.js'

const PAD = 4
const SEARCH_FROM = 15

export function wireSelectMenus(): void {
  if (onAndroid()) return
  const search = h('input', { class: 'fr-dd-search', type: 'search', placeholder: 'Find', 'aria-label': 'Find a choice', autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement
  const list = h('div', { class: 'fr-dd-list', role: 'listbox' })
  const pop = h('div', { class: 'menu-list fr-dd-pop', tabindex: '-1', hidden: true }, search, list)
  let owner: HTMLSelectElement | null = null
  let picked = 0

  const items = (): HTMLButtonElement[] => [...list.querySelectorAll<HTMLButtonElement>('.fr-dd-item')]
  const takes = (t: EventTarget | null): HTMLSelectElement | null => {
    const s = t instanceof HTMLOptionElement ? t.closest('select') : t
    return s instanceof HTMLSelectElement && !s.disabled && !s.multiple && s.size < 2 && !s.hasAttribute('data-native') ? s : null
  }
  const mark = (): void => items().forEach((n, i) => {
    if (n.classList.contains('is-picked') !== (i === picked)) n.classList.toggle('is-picked', i === picked)
  })
  const close = (back: boolean): void => {
    const select = owner
    if (!select) return
    owner = null
    pop.hidden = true
    select.removeAttribute('aria-expanded')
    if (back) select.focus({ preventScroll: true })
  }
  const fill = (select: HTMLSelectElement): void => {
    const want = search.value.trim().toLowerCase()
    const rows: HTMLElement[] = []
    for (const node of [...select.children]) {
      const group = node instanceof HTMLOptGroupElement ? node : null
      const options = (group ? [...group.children] : [node]).filter((o): o is HTMLOptionElement => o instanceof HTMLOptionElement && !o.hidden)
      const shown = options.filter((o) => !want || o.text.toLowerCase().includes(want))
      if (shown.length === 0) continue
      if (group && !want) rows.push(h('div', { class: 'menu-label' }, group.label))
      for (const o of shown) {
        const on = o === select.selectedOptions[0]
        const row = h('button', { class: `fr-dd-item${on ? ' is-chosen' : ''}`, type: 'button', role: 'option', 'aria-selected': String(on), tabindex: '-1', disabled: o.disabled },
          h('span', { class: 'fr-dd-tick', 'aria-hidden': 'true' }), h('span', { class: 'fr-dd-label' }, o.text))
        row.addEventListener('click', () => {
          close(true)
          if (select.value === o.value) return
          select.value = o.value
          select.dispatchEvent(new Event('input', { bubbles: true }))
          select.dispatchEvent(new Event('change', { bubbles: true }))
        })
        rows.push(row)
      }
    }
    list.replaceChildren(...rows)
    picked = want ? 0 : Math.max(0, items().findIndex((n) => n.classList.contains('is-chosen')))
    mark()
  }
  const open = (select: HTMLSelectElement): void => {
    close(false)
    owner = select
    const host = select.closest('dialog[open]') ?? document.body
    if (pop.parentElement !== host) host.append(pop)
    search.value = ''
    search.hidden = select.options.length <= SEARCH_FROM
    list.setAttribute('aria-label', select.getAttribute('aria-label') ?? select.labels[0]?.textContent ?? 'Choices')
    pop.style.visibility = 'hidden'
    pop.hidden = false
    fill(select)
    const r = select.getBoundingClientRect()
    pop.style.minWidth = `${Math.round(r.width)}px`
    const wide = pop.offsetWidth
    const tall = pop.offsetHeight
    const below = r.bottom + PAD
    const top = below + tall <= window.innerHeight - PAD ? below : Math.max(PAD, r.top - PAD - tall)
    const box = host instanceof HTMLDialogElement && getComputedStyle(host).translate !== 'none' ? host.getBoundingClientRect() : { left: 0, top: 0 }
    pop.style.left = `${Math.round(Math.max(PAD, Math.min(r.left, window.innerWidth - wide - PAD)) - box.left)}px`
    pop.style.top = `${Math.round(top - box.top)}px`
    pop.style.visibility = ''
    select.setAttribute('aria-expanded', 'true')
    items()[picked]?.scrollIntoView({ block: 'nearest' })
    ;(search.hidden ? pop : search).focus({ preventScroll: true })
  }

  document.addEventListener('mousedown', (e) => {
    const select = e.button === 0 ? takes(e.target) : null
    if (select) {
      e.preventDefault()
      if (owner === select) { close(true); return }
      select.focus({ preventScroll: true })
      open(select)
      return
    }
    if (owner && !pop.contains(e.target as Node)) close(false)
  }, true)
  document.addEventListener('keydown', (e) => {
    if (owner) return
    const select = takes(e.target)
    if (!select || e.ctrlKey || e.metaKey || !['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(e.key)) return
    e.preventDefault()
    e.stopPropagation()
    open(select)
  }, true)
  pop.addEventListener('keydown', (e) => {
    const all = items()
    const step = (n: number): void => {
      if (all.length === 0) return
      picked = (n + all.length) % all.length
      mark()
      all[picked]?.scrollIntoView({ block: 'nearest' })
    }
    e.stopPropagation()
    if (e.key === 'Escape' || e.key === 'Tab') close(true)
    else if (e.key === 'ArrowDown') step(picked + 1)
    else if (e.key === 'ArrowUp') step(picked - 1)
    else if (e.key === 'Home' && search.hidden) step(0)
    else if (e.key === 'End' && search.hidden) step(all.length - 1)
    else if (e.key === 'Enter' || (e.key === ' ' && search.hidden)) all[picked]?.click()
    else if (search.hidden && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const hit = all.findIndex((_, i) => (all[(picked + 1 + i) % all.length]?.textContent ?? '').trim().toLowerCase().startsWith(e.key.toLowerCase()))
      if (hit >= 0) step(picked + 1 + hit)
    } else return
    e.preventDefault()
  })
  list.addEventListener('pointermove', (e) => {
    const at = items().indexOf((e.target as Element).closest('.fr-dd-item') as HTMLButtonElement)
    if (at < 0 || at === picked) return
    picked = at
    mark()
  })
  search.addEventListener('input', () => { if (owner) fill(owner) })
  window.addEventListener('resize', () => close(false))
  window.addEventListener('blur', () => close(false))
  window.addEventListener('scroll', (e) => { if (owner && !(e.target instanceof Node && pop.contains(e.target))) close(false) }, true)
}
