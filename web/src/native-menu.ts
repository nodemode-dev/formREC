import { invoke } from './desktop-logic.js'
import { isCommand, isHeading, isSlot, isSub, visible, type MenuCommand, type MenuDef, type MenuHost, type MenuItem } from './menu.js'

/** The person's choice to keep the menus in the window on macOS (View > Menus in Window); it applies at the next start. */
export const MENUS_IN_WINDOW_KEY = 'formrec.menusInWindow'

export function menusInWindow(): boolean {
  try { return localStorage.getItem(MENUS_IN_WINDOW_KEY) === '1' } catch { return false }
}

export function setMenusInWindow(on: boolean): void {
  try { if (on) localStorage.setItem(MENUS_IN_WINDOW_KEY, '1'); else localStorage.removeItem(MENUS_IN_WINDOW_KEY) } catch { return }
}

/** The FormREC desktop app on macOS, where the system menu bar can hold the menus. */
export const onMacDesktop = (): boolean => '__TAURI_INTERNALS__' in window && /Mac/.test(navigator.platform)

/** The menus go to the macOS menu bar, unless the person keeps them in the window; on Linux and Windows they stay in it. */
export const wantsNativeMenus = (): boolean => onMacDesktop() && !menusInWindow()

/** 'Mod+Shift+N' as a Tauri accelerator ('CmdOrCtrl+Shift+N'); null for what Tauri has no name for. */
export function accelerator(combo: string | undefined): string | null {
  if (!combo) return null
  const names: Record<string, string> = { Mod: 'CmdOrCtrl', Alt: 'Alt', Shift: 'Shift', Ctrl: 'Ctrl', ',': ',', '.': '.', '=': '=', '-': '-', '[': '[', ']': ']', Delete: 'Delete', Backspace: 'Backspace', Escape: 'Escape', Enter: 'Enter', Tab: 'Tab', Space: 'Space' }
  const out: string[] = []
  for (const p of combo.split('+')) {
    if (names[p]) out.push(names[p]!)
    else if (/^[A-Za-z0-9]$/.test(p)) out.push(p.toUpperCase())
    else if (/^F([1-9]|1[0-2])$/.test(p)) out.push(p)
    else return null
  }
  return out.join('+')
}

type NativeNode =
  | { kind: 'item'; id: string; label: string; accel: string | null; enabled: boolean; checked: boolean | null }
  | { kind: 'sep' }
  | { kind: 'sub'; label: string; items: NativeNode[] }

interface NativeState { id: string; enabled: boolean; checked: boolean | null }

/** The macOS system menu from the same MenuDef list as the in-window bar. The shell (src-tauri/src/menu.rs) builds it and
 *  sends a chosen item back as a 'formrec:menu' event; enabled and tick states follow the app a moment after it changes. */
export class NativeMenus {
  private index = new Map<string, MenuCommand>()
  private sent = new Map<string, string>()
  private timer = 0

  constructor(private readonly host: MenuHost, private readonly menus: () => MenuDef[]) {
    window.addEventListener('formrec:menu', (e) => {
      const item = this.index.get((e as CustomEvent<string>).detail)
      if (!item) return
      this.host.perform(item, false)
      this.refresh()
    })
    for (const ev of ['pointerup', 'keyup', 'focusin', 'hashchange'] as const) window.addEventListener(ev, () => this.refresh(), { passive: true })
  }

  async build(): Promise<void> {
    this.index.clear()
    this.sent.clear()
    const node = (i: MenuItem): NativeNode | null => {
      if (i === '-') return { kind: 'sep' }
      if (isSub(i)) return { kind: 'sub', label: i.label, items: i.items.map(node).filter((n): n is NativeNode => n !== null) }
      if (isHeading(i)) return { kind: 'item', id: '', label: i.heading, accel: null, enabled: false, checked: null }
      if (isSlot(i) || !isCommand(i)) return null
      this.index.set(i.id, i)
      const s = this.state(i)
      this.sent.set(i.id, JSON.stringify(s))
      return { kind: 'item', id: i.id, label: i.label, accel: accelerator(i.keys ?? i.accel), enabled: s.enabled, checked: s.checked }
    }
    const menus = this.menus().map((def) => ({ label: def.label, items: visible(typeof def.items === 'function' ? def.items() : def.items).map(node).filter((n): n is NativeNode => n !== null) }))
    await invoke('menu_set', { menus })
  }

  private state(i: MenuCommand): NativeState {
    return { id: i.id, enabled: this.host.enabled(i), checked: i.checked ? i.checked() : null }
  }

  refresh(): void {
    if (this.timer || this.index.size === 0) return
    this.timer = window.setTimeout(() => {
      this.timer = 0
      const states: NativeState[] = []
      for (const i of this.index.values()) {
        const s = this.state(i), key = JSON.stringify(s)
        if (this.sent.get(i.id) === key) continue
        this.sent.set(i.id, key)
        states.push(s)
      }
      if (states.length) void invoke('menu_state', { states })
    }, 150)
  }
}
