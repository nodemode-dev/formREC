/**
 * The one export control (R3-28, R4-54): a split button. Its main part downloads the MP4 through edit's one exporter
 * (edit-download.ts); the attached menu offers the export dialog's options (the dialog itself, WebM, M4A, WAV) and the
 * FormRec package. The same control is drawn in the player's action row and in the library card menu (`variant`).
 * It is built once with its size reserved (the main label never changes width), the menu opens over the page, and it
 * is keyboard operable: Enter or Space on either part, ArrowDown on the caret to open, ArrowUp, ArrowDown, Home and
 * End inside the menu, Escape to close and return to the caret. One data attribute marks it: data-export-control.
 */
import { h } from './dom.js'
import { downloadMp4 } from './edit-download.js'
import { button, icon, relabel } from './view-kit.js'

export type ExportItem = 'dialog' | 'webm' | 'm4a' | 'wav' | 'package'

export interface ExportControlOptions {
  id: string
  variant: 'player' | 'card'
  /** The URL of one of the recording's files, with the token. */
  src(file: string): string
  /** Open the export dialog, with a format chosen when the item named one. */
  dialog(preset?: { format: string }): void | Promise<void>
  /** Download the .frec package. */
  pack(): void | Promise<void>
}

const ITEMS: [ExportItem, string][] = [
  ['dialog', 'Export options...'],
  ['webm', 'WebM video...'],
  ['m4a', 'M4A audio...'],
  ['wav', 'WAV audio...'],
  ['package', 'FormRec package (.frec)'],
]

export function exportControl(o: ExportControlOptions): HTMLElement {
  const card = o.variant === 'card'
  const main = button('Download MP4', 'download', { class: card ? 'rv-menu-item' : 'rv-split-main', 'data-export-main': '' })
  const toggle = button('Export options', 'chevron', {
    class: card ? 'rv-menu-item' : 'rv-split-toggle', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': 'Export options', 'data-export-toggle': '',
  })
  const items = ITEMS.map(([item, label]) => h('button', { type: 'button', class: 'rv-menu-item', role: 'menuitem', 'data-export-item': item }, label) as HTMLButtonElement)
  const menu = h('div', { class: card ? 'rv-split-list' : 'rv-menu rv-split-menu', role: 'menu', hidden: true, 'data-export-menu': '' }, ...items)
  const root = h('div', { class: `rv-split is-${o.variant}`, 'data-export-control': '', ...(card ? { 'data-states': 'active archived' } : {}) },
    h('div', { class: 'rv-split-bar' }, main, toggle), menu)

  const set = (open: boolean): void => {
    menu.hidden = !open
    toggle.setAttribute('aria-expanded', String(open))
  }
  const shutCard = (): void => { root.closest('details')?.removeAttribute('open') }

  main.addEventListener('click', async () => {
    set(false)
    main.disabled = true
    try {
      await downloadMp4(o.id, o.src, (percent) => relabel(main, `Rendering ${percent}%`))
      relabel(main, 'Download MP4')
      main.title = ''
      shutCard()
    } catch (error) {
      relabel(main, 'Download failed')
      main.title = (error as Error).message
    }
    main.disabled = false
  })
  toggle.addEventListener('click', () => set(menu.hidden))
  toggle.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown') return
    e.preventDefault()
    set(true)
    items[0]?.focus()
  })
  menu.addEventListener('keydown', (e) => {
    const at = items.indexOf(document.activeElement as HTMLButtonElement)
    const to = e.key === 'ArrowDown' ? (at + 1) % items.length : e.key === 'ArrowUp' ? (at - 1 + items.length) % items.length : e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : -1
    if (to >= 0) {
      e.preventDefault()
      items[to]?.focus()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      set(false)
      toggle.focus()
    }
  })
  menu.addEventListener('click', (e) => {
    const item = (e.target as HTMLElement).closest<HTMLElement>('[data-export-item]')?.dataset['exportItem'] as ExportItem | undefined
    if (!item) return
    set(false)
    shutCard()
    if (item === 'package') void o.pack()
    else void o.dialog(item === 'dialog' ? undefined : { format: item })
  })
  root.addEventListener('focusout', (e) => {
    const next = e.relatedTarget as Node | null
    if (next && !root.contains(next)) set(false)
  })
  const away = (e: Event): void => {
    if (!root.isConnected) document.removeEventListener('pointerdown', away, true)
    else if (!root.contains(e.target as Node)) set(false)
  }
  document.addEventListener('pointerdown', away, true)
  return root
}
