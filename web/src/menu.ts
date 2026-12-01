import { h } from './dom.js'

/** A row that runs something: `keys` are shown in the window and are the macOS accelerator; `accel` is the accelerator only. */
export interface MenuCommand {
  id: string
  label: string
  keys?: string
  accel?: string
  /** Data attributes the page's own delegation acts on when the row is clicked in the window. */
  data?: Record<string, string>
  act?: () => void
  enabled?: () => boolean
  checked?: () => boolean
  radio?: boolean
  /** Left out of the menu while this is false. */
  when?: () => boolean
}
export interface SubMenu { label: string; items: MenuItem[] }
export interface MenuHeading { heading: string }
/** A group another module fills with its own rows (File > Open Recent): rendered as `[data-<slot>]`. */
export interface MenuSlot { slot: string; label: string }
export type MenuItem = MenuCommand | '-' | SubMenu | MenuHeading | MenuSlot

/** A menu bar menu: `key` is its `data-menu` name; a function is called afresh each time the menu opens. */
export interface MenuDef { key: string; label: string; mark?: boolean; items: MenuItem[] | (() => MenuItem[]) }

export const isSub = (i: MenuItem): i is SubMenu => typeof i === 'object' && 'items' in i
export const isHeading = (i: MenuItem): i is MenuHeading => typeof i === 'object' && 'heading' in i
export const isSlot = (i: MenuItem): i is MenuSlot => typeof i === 'object' && 'slot' in i
export const isCommand = (i: MenuItem): i is MenuCommand => typeof i === 'object' && 'id' in i

/** What runs a row and says whether it is enabled; `clicked` when a click in the page chose it. */
export interface MenuHost {
  perform(item: MenuCommand, clicked: boolean): void
  enabled(item: MenuCommand): boolean
}

export const itemsOf = (def: MenuDef): MenuItem[] => visible(typeof def.items === 'function' ? def.items() : def.items)

/** The items that show now: no row whose `when` is false, no empty submenu, no separator leading, trailing or doubled. */
export function visible(items: MenuItem[]): MenuItem[] {
  const out: MenuItem[] = []
  for (const i of items) {
    if (i === '-') { if (out.length && out[out.length - 1] !== '-') out.push(i); continue }
    if (isSub(i)) { const inner = visible(i.items); if (inner.some((x) => x !== '-')) out.push({ label: i.label, items: inner }); continue }
    if (isCommand(i) && i.when && !i.when()) continue
    out.push(i)
  }
  while (out.length && out[out.length - 1] === '-') out.pop()
  return out
}

const MAC = /Mac|iPhone|iPad/.test(navigator.platform)

/** 'Mod+Shift+N' as the window shows it: 'Cmd Shift N' on a Mac, 'Ctrl Shift N' elsewhere. */
export function keyLabel(keys: string): string {
  return keys.split('+').map((p) => (p === 'Mod' ? (MAC ? 'Cmd' : 'Ctrl') : p)).join(' ')
}

const MENU_SHARE = 0.75, MENU_PAD = 4
/** How tall a menu may be when its top is at `top`: three quarters of the window at most, and never past its bottom edge. */
export const menuCap = (top: number): number => Math.max(0, Math.min(Math.floor(window.innerHeight * MENU_SHARE), Math.floor(window.innerHeight - top - MENU_PAD)))

let barHost: HTMLElement | null = null
export function setBarHost(host: HTMLElement): void { barHost = host.closest<HTMLElement>('.titlebar') ?? host }
/** The line a menu opened at a point may not go above: just under the in-window menu bar when it shows, else the window's top. */
export const barFloor = (): number => { const r = barHost?.getBoundingClientRect(); return r && r.height > 0 ? r.bottom + MENU_PAD : MENU_PAD }

const SVG = 'http://www.w3.org/2000/svg'
function svg(viewBox: string, d: string, cls: string): SVGSVGElement {
  const s = document.createElementNS(SVG, 'svg')
  s.setAttribute('viewBox', viewBox)
  s.setAttribute('class', cls)
  s.setAttribute('aria-hidden', 'true')
  const p = document.createElementNS(SVG, 'path')
  p.setAttribute('d', d)
  p.setAttribute('fill', 'none')
  p.setAttribute('stroke', 'currentColor')
  p.setAttribute('stroke-width', '1.5')
  p.setAttribute('stroke-linecap', 'round')
  p.setAttribute('stroke-linejoin', 'round')
  s.append(p)
  return s
}

const setClass = (el: Element, name: string, on: boolean): void => { if (el.classList.contains(name) !== on) el.classList.toggle(name, on) }
const dialogOpen = (): boolean => document.querySelector('dialog[open]') !== null

export class PopupMenu {
  readonly panel: HTMLElement
  private readonly list: HTMLElement
  private rows: Array<{ item: MenuCommand; node: HTMLButtonElement }> = []
  private subs: Array<{ sub: SubMenu; node: HTMLButtonElement; menu: PopupMenu }> = []
  private key = ''
  private openSub: PopupMenu | null = null
  private subTop = 0
  private floor: number | null = null
  onClose: (() => void) | null = null

  constructor(private readonly host: MenuHost, private readonly parent: PopupMenu | null = null, standalone = false) {
    this.list = h('div', { class: 'menu-pop-list', role: 'none' })
    const more = h('div', { class: 'menu-more', 'aria-hidden': 'true' })
    more.append(svg('0 0 12 8', 'M1.5 1.5 6 6l4.5-4.5', 'menu-more-arrow'))
    this.panel = h('div', { class: 'menu-list menu-pop', role: 'menu', hidden: true }, this.list, more)
    document.body.append(this.panel)
    this.panel.addEventListener('contextmenu', (e) => e.preventDefault())
    this.list.addEventListener('scroll', () => { if (this.list.scrollTop !== this.subTop) this.closeSub(); this.showMore() }, { passive: true })
    this.list.addEventListener('click', (e) => this.chosen(e))
    if (standalone) document.addEventListener('pointerdown', (e) => { if (this.isOpen && !this.contains(e.target as Node)) this.close() }, true)
  }

  get isOpen(): boolean { return !this.panel.hidden }

  contains(t: Node): boolean { return this.panel.contains(t) || !!this.openSub?.contains(t) }

  setItems(items: MenuItem[]): void {
    const key = JSON.stringify(items)
    if (key === this.key) return
    this.key = key
    this.closeSub()
    for (const s of this.subs) s.menu.panel.remove()
    this.list.replaceChildren()
    this.rows = []
    this.subs = []
    for (const item of items) {
      if (item === '-') { this.list.append(h('div', { class: 'menu-sep', role: 'separator' })); continue }
      if (isHeading(item)) { this.list.append(h('div', { class: 'menu-label' }, item.heading)); continue }
      if (isSlot(item)) { this.list.append(h('div', { class: item.slot, role: 'group', 'aria-label': item.label, [`data-${item.slot}`]: '' })); continue }
      if (isSub(item)) {
        const arrow = h('span', { class: 'menu-key menu-sub-arrow' })
        arrow.append(svg('0 0 8 12', 'M2 1.5 6.5 6 2 10.5', 'menu-sub-chevron'))
        const node = h('button', { class: 'menu-item menu-sub', role: 'menuitem', type: 'button', 'aria-haspopup': 'menu' }, h('span', { class: 'menu-text' }, item.label), arrow) as HTMLButtonElement
        const menu = new PopupMenu(this.host, this)
        menu.setItems(item.items)
        node.addEventListener('pointerenter', () => this.showSub(menu, node))
        this.subs.push({ sub: item, node, menu })
        this.list.append(node)
        continue
      }
      const data: Record<string, string> = {}
      for (const [k, v] of Object.entries(item.data ?? {})) data[`data-${k}`] = v
      const role = item.radio ? 'menuitemradio' : item.checked ? 'menuitemcheckbox' : 'menuitem'
      const node = h('button', { class: 'menu-item', role, type: 'button', 'data-cmd': item.id, ...data },
        h('span', { class: 'menu-text' }, item.label), item.keys ? h('kbd', { class: 'menu-key' }, keyLabel(item.keys)) : null) as HTMLButtonElement
      node.addEventListener('pointerenter', () => this.closeSub())
      this.rows.push({ item, node })
      this.list.append(node)
    }
  }

  private chosen(e: MouseEvent): void {
    const node = (e.target as Element).closest<HTMLElement>('.menu-item')
    if (!node || !this.list.contains(node)) return
    const sub = this.subs.find((s) => s.node === node)
    if (sub) { this.showSub(sub.menu, node); return }
    if ((node as HTMLButtonElement).disabled || node.getAttribute('aria-disabled') === 'true') return
    const row = this.rows.find((r) => r.node === node)
    this.root().close()
    if (row) this.host.perform(row.item, true)
  }

  private root(): PopupMenu { let m: PopupMenu = this; while (m.parent) m = m.parent; return m }

  /** The rows a key can reach, in order: enabled rows, submenu rows and the rows a slot holds. */
  items(): HTMLElement[] {
    return [...this.list.querySelectorAll<HTMLElement>('.menu-item')].filter((n) => !(n as HTMLButtonElement).disabled && n.getAttribute('aria-disabled') !== 'true')
  }

  deepest(): PopupMenu { let m: PopupMenu = this; while (m.openSub?.isOpen) m = m.openSub; return m }

  openSubAt(row: HTMLElement): PopupMenu | null {
    const s = this.subs.find((x) => x.node === row)
    if (!s) return null
    this.showSub(s.menu, row)
    return s.menu
  }

  leave(): boolean {
    const p = this.parent
    if (!p) return false
    const row = p.subs.find((x) => x.menu === this)?.node
    p.closeSub()
    row?.focus()
    return true
  }

  private showSub(menu: PopupMenu, row: HTMLElement): void {
    if (this.openSub === menu && menu.isOpen) return
    this.closeSub()
    this.openSub = menu
    this.subTop = this.list.scrollTop
    setClass(row, 'is-open', true)
    row.setAttribute('aria-expanded', 'true')
    menu.onClose = () => { setClass(row, 'is-open', false); row.setAttribute('aria-expanded', 'false') }
    menu.openBeside(row.getBoundingClientRect())
  }

  private closeSub(): void {
    const s = this.openSub
    this.openSub = null
    s?.close()
  }

  /** At a point (a right-click): below and right of it, or flipped above or left; never above the bar, capped, the rest scrolls. */
  openAt(x: number, y: number): void {
    this.floor = barFloor()
    this.refresh()
    this.panel.style.visibility = 'hidden'
    this.panel.hidden = false
    this.panel.style.maxHeight = `${menuCap(this.floor)}px`
    this.list.scrollTop = 0
    const { width: w, height: hgt } = this.panel.getBoundingClientRect()
    const fitsRight = x + w <= window.innerWidth - MENU_PAD, fitsBelow = y + hgt <= window.innerHeight - MENU_PAD
    const left = Math.max(MENU_PAD, Math.min(fitsRight ? x : x - w, window.innerWidth - w - MENU_PAD))
    const top = Math.max(this.floor, Math.min(fitsBelow ? y : y - hgt, window.innerHeight - hgt - MENU_PAD))
    this.panel.style.left = `${Math.round(left)}px`
    this.panel.style.top = `${Math.round(top)}px`
    this.showMore(true)
    this.panel.style.visibility = ''
  }

  /** A menu bar menu: its top on `y`, just under the bar, never moved up; capped before it is measured; the rest scrolls. */
  openUnder(x: number, y: number): void {
    this.floor = y
    this.refresh()
    this.panel.style.visibility = 'hidden'
    this.panel.hidden = false
    this.panel.style.maxHeight = `${menuCap(y)}px`
    this.list.scrollTop = 0
    const w = this.panel.offsetWidth
    const left = Math.max(MENU_PAD, Math.min(x, window.innerWidth - w - MENU_PAD))
    this.panel.style.left = `${Math.round(left)}px`
    this.panel.style.top = `${Math.round(y)}px`
    this.showMore(true)
    this.panel.style.visibility = ''
  }

  /** A submenu beside its row, right or else left; never above the floor of the menu it hangs from, and to the same cap. */
  private openBeside(row: DOMRect): void {
    this.refresh()
    this.panel.style.visibility = 'hidden'
    this.panel.hidden = false
    const floor = this.root().floor
    this.panel.style.maxHeight = floor === null ? '' : `${menuCap(floor)}px`
    this.list.scrollTop = 0
    const w = this.panel.offsetWidth, hgt = this.panel.offsetHeight
    const right = row.right - 2, left = row.left - w + 2
    const x = right + w <= window.innerWidth - MENU_PAD ? right : Math.max(MENU_PAD, left)
    const y = Math.max(floor ?? MENU_PAD, Math.min(row.top - MENU_PAD, window.innerHeight - hgt - MENU_PAD))
    this.panel.style.left = `${Math.round(x)}px`
    this.panel.style.top = `${Math.round(y)}px`
    this.showMore(true)
    this.panel.style.visibility = ''
  }

  /** The fade and the pill while rows remain below; `instant` on opening, so the hint is already there in the first frame. */
  private showMore(instant = false): void {
    const l = this.list
    const more = this.root().floor !== null && !this.panel.hidden && l.scrollHeight - l.clientHeight - l.scrollTop > 1
    if (instant) setClass(this.panel, 'no-fade', true)
    setClass(this.panel, 'has-more', more)
    if (instant) { void getComputedStyle(this.panel.lastElementChild ?? this.panel).opacity; setClass(this.panel, 'no-fade', false) }
  }

  private refresh(): void {
    for (const r of this.rows) {
      const on = this.host.enabled(r.item)
      if (r.node.disabled === on) r.node.disabled = !on
      if (r.item.checked) {
        const c = String(r.item.checked())
        if (r.node.getAttribute('aria-checked') !== c) r.node.setAttribute('aria-checked', c)
      }
    }
  }

  close(): void {
    this.closeSub()
    if (this.panel.hidden) return
    this.panel.hidden = true
    this.onClose?.()
  }
}

/** The in-window menu bar. Adopts `[data-menu]` buttons already in `host` (drawn in the first frame), else draws them. */
export class MenuBar {
  private readonly bars: Array<{ btn: HTMLButtonElement; menu: PopupMenu; def: MenuDef }> = []
  private openIndex = -1
  private returnTo: HTMLElement | null = null
  private typed = ''
  private typedAt = 0
  private altLone = false
  private barBack: HTMLElement | null = null

  constructor(host: HTMLElement, menuHost: MenuHost, defs: MenuDef[]) {
    const anchor = host.firstChild
    for (const def of defs) {
      let btn = host.querySelector<HTMLButtonElement>(`[data-menu="${def.key}"] > .menu-button`)
      if (!btn) {
        btn = h('button', { class: def.mark ? 'menu-button menu-app' : 'menu-button', type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false' }) as HTMLButtonElement
        if (def.mark) btn.append(
          h('img', { class: 'mark mark-dark', src: '/brand/mark-dark-40.png', width: '20', height: '20', alt: '' }),
          h('img', { class: 'mark mark-light', src: '/brand/mark-light-40.png', width: '20', height: '20', alt: '' }))
        btn.append(h('span', { class: 'menu-bar-label' }, def.label))
        host.insertBefore(h('div', { class: 'menu-bar-item', 'data-menu': def.key }, btn), anchor)
      }
      const menu = new PopupMenu(menuHost)
      menu.setItems(itemsOf(def))
      const idx = this.bars.length
      const b = btn
      menu.onClose = () => {
        if (this.openIndex !== idx) return
        const inside = !!document.activeElement?.closest('.menu-pop'), back = this.returnTo
        this.openIndex = -1
        b.setAttribute('aria-expanded', 'false')
        this.returnTo = null
        if (inside && back?.isConnected) back.focus()
      }
      btn.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return
        e.preventDefault()
        if (this.openIndex === idx) this.close(); else this.open(idx)
      })
      btn.addEventListener('click', (e) => { if (e.detail === 0 && this.openIndex !== idx) this.open(idx, true) })
      btn.addEventListener('pointerenter', () => { if (this.openIndex >= 0 && this.openIndex !== idx) this.open(idx) })
      this.bars.push({ btn, menu, def })
    }
    document.addEventListener('pointerdown', (e) => {
      if (this.openIndex < 0) return
      const m = this.bars[this.openIndex]!
      const t = e.target as Node
      if (!m.menu.contains(t) && !m.btn.contains(t)) this.close()
    }, true)
    window.addEventListener('blur', () => this.close())
    window.addEventListener('resize', () => this.close())
    window.addEventListener('formrec:leave', () => this.close())
    document.addEventListener('keydown', (e) => this.key(e), true)
    document.addEventListener('keyup', (e) => this.altUp(e), true)
    document.addEventListener('pointerdown', () => { this.altLone = false }, true)
    window.addEventListener('blur', () => { this.altLone = false; setClass(document.documentElement, 'is-menu-mnemonics', false) })
  }

  get isOpen(): boolean { return this.openIndex >= 0 }

  private altUp(e: KeyboardEvent): void {
    if (e.key !== 'Alt') return
    setClass(document.documentElement, 'is-menu-mnemonics', false)
    if (!this.altLone) return
    this.altLone = false
    if (this.openIndex >= 0 || dialogOpen() || !this.bars.length) return
    e.preventDefault()
    const from = document.activeElement
    this.barBack = from instanceof HTMLElement && !this.bars.some((b) => b.btn === from) ? from : this.barBack
    this.bars[0]!.btn.focus()
  }

  private leaveBar(): void {
    const back = this.barBack
    this.barBack = null
    if (back?.isConnected && back !== document.body) back.focus(); else (document.activeElement as HTMLElement | null)?.blur()
  }

  private label(b: { btn: HTMLButtonElement }): string { return (b.btn.textContent ?? '').trim().charAt(0).toLowerCase() }

  /** F10, or Alt with a menu's first letter, opens a menu; arrows move through it and across the bar, Enter runs a row,
   *  Escape steps back, and letters jump to the next row that starts with them. */
  private key(e: KeyboardEvent): void {
    const stop = (): void => { e.preventDefault(); e.stopPropagation() }
    if (e.key === 'Alt') {
      if (!e.repeat && !MAC && this.openIndex < 0 && !dialogOpen() && !e.ctrlKey && !e.metaKey && !e.shiftKey) { this.altLone = true; setClass(document.documentElement, 'is-menu-mnemonics', true) }
      return
    }
    this.altLone = false
    if (this.openIndex < 0) {
      if (dialogOpen() || e.ctrlKey || e.metaKey) return
      const at = this.bars.findIndex((b) => b.btn === document.activeElement)
      if (at >= 0 && !e.altKey && !e.shiftKey) {
        const focus = (i: number): void => this.bars[(i + this.bars.length) % this.bars.length]!.btn.focus()
        if (e.key === 'ArrowRight') { stop(); focus(at + 1); return }
        if (e.key === 'ArrowLeft') { stop(); focus(at - 1); return }
        if (e.key === 'Home') { stop(); focus(0); return }
        if (e.key === 'End') { stop(); focus(-1); return }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') { stop(); this.open(at, true); return }
        if (e.key === 'Escape') { stop(); this.leaveBar(); return }
        if (e.key.length === 1 && /\S/.test(e.key)) {
          const hit = this.bars.findIndex((b) => this.label(b) === e.key.toLowerCase())
          if (hit >= 0) { stop(); this.open(hit, true) }
          return
        }
      }
      if (e.key === 'F10' && !e.altKey && !e.shiftKey) { stop(); this.open(0, true); return }
      if (!e.altKey || e.shiftKey || MAC || !/^Key[A-Z]$/.test(e.code)) return
      const letter = e.code.slice(3).toLowerCase()
      const hit = this.bars.findIndex((b) => this.label(b) === letter)
      if (hit < 0) return
      stop()
      this.open(hit, true)
      return
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return
    const cur = this.bars[this.openIndex]!.menu.deepest(), items = cur.items(), row = document.activeElement, at = items.findIndex((n) => n === row)
    const go = (i: number): void => { if (items.length) items[(i + items.length) % items.length]!.focus() }
    if (e.key === 'ArrowDown') { stop(); go(at + 1) }
    else if (e.key === 'ArrowUp') { stop(); go(at < 0 ? -1 : at - 1) }
    else if (e.key === 'Home') { stop(); go(0) }
    else if (e.key === 'End') { stop(); go(-1) }
    else if (e.key === 'ArrowRight') { stop(); const sub = at >= 0 ? cur.openSubAt(items[at]!) : null; if (sub) sub.items()[0]?.focus(); else this.open((this.openIndex + 1) % this.bars.length, true) }
    else if (e.key === 'ArrowLeft') { stop(); if (!cur.leave()) this.open((this.openIndex + this.bars.length - 1) % this.bars.length, true) }
    else if ((e.key === 'Enter' || e.key === ' ') && at >= 0) { stop(); const sub = cur.openSubAt(items[at]!); if (sub) sub.items()[0]?.focus(); else items[at]!.click() }
    else if (e.key === 'Escape') { stop(); if (!cur.leave()) this.close() }
    else if (e.key === 'Tab') { stop(); this.close() }
    else if (e.key.length === 1 && /\S/.test(e.key) && !e.shiftKey) {
      stop()
      const now = performance.now(), word = now - this.typedAt < 700 ? this.typed + e.key.toLowerCase() : e.key.toLowerCase()
      this.typed = word
      this.typedAt = now
      const starts = (n: HTMLElement): boolean => (n.textContent ?? '').trim().toLowerCase().startsWith(word)
      const from = word.length === 1 ? at + 1 : Math.max(0, at)
      for (let k = 0; k < items.length; k++) { const n = items[(from + k) % items.length]!; if (starts(n)) { n.focus(); break } }
    }
  }

  open(i: number, keyboard = false): void {
    const from = document.activeElement, keep = this.returnTo
    this.shut()
    this.returnTo = keep ?? (keyboard && from instanceof HTMLElement && !from.closest('.menu-pop') ? from : null)
    const b = this.bars[i]!
    b.menu.setItems(itemsOf(b.def))
    this.openIndex = i
    b.btn.setAttribute('aria-expanded', 'true')
    const r = b.btn.getBoundingClientRect()
    b.menu.openUnder(r.left, Math.max(r.bottom + MENU_PAD, barFloor()))
    if (keyboard) b.menu.items()[0]?.focus()
  }

  private shut(): void {
    if (this.openIndex < 0) return
    const b = this.bars[this.openIndex]!
    this.openIndex = -1
    b.btn.setAttribute('aria-expanded', 'false')
    b.menu.close()
  }

  close(): void {
    const inside = !!document.activeElement?.closest('.menu-pop')
    this.shut()
    const back = this.returnTo
    this.returnTo = null
    if (inside && back && back.isConnected) back.focus()
  }
}
