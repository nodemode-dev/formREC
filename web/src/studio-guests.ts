/** Guests on this network: turn the listener on, show the link and a pairing code, see who is here. */
import { api, type GuestsState, type Presence } from './api.js'
import { h } from './dom.js'

export interface GuestsPanel {
  el: HTMLElement
  update(here: Presence[]): void
}

export function guestsPanel(): GuestsPanel {
  const toggle = h('input', { type: 'checkbox', class: 'check' }) as HTMLInputElement
  const info = h('div', { class: 'guest-info' })
  const people = h('ul', { class: 'people' })
  const note = h('p', { class: 'muted' })

  const render = (state: GuestsState): void => {
    toggle.checked = state.enabled
    if (!state.enabled) {
      info.replaceChildren(h('p', { class: 'muted' }, 'Guests on the same Wi-Fi join from a phone or computer. Nothing leaves this network.'))
      return
    }
    const code = h('div', { class: 'code' }, '------')
    const newCode = async (): Promise<void> => {
      try {
        code.textContent = (await api.newCode()).code.replace(/(\d{3})(\d{3})/, '$1 $2')
      } catch (error) {
        note.textContent = (error as Error).message
      }
    }
    info.replaceChildren(
      h('label', {}, 'Guests open'),
      ...state.links.map((link) => h('div', { class: 'link' }, link)),
      h('p', { class: 'muted' }, 'Their browser warns that the connection is not private: this computer made its own certificate. They choose to continue, then enter the code.'),
      h('p', { class: 'muted small' }, state.fingerprint ? `Certificate ${state.fingerprint.slice(0, 23)}` : ''),
      h('label', {}, 'Pairing code (five minutes, one use)'),
      code,
      h('button', { onclick: () => void newCode() }, 'New code'),
    )
    void newCode()
  }

  toggle.addEventListener('change', async () => {
    note.textContent = ''
    try {
      await api.setGuests(toggle.checked)
      render(await api.guests())
    } catch (error) {
      note.textContent = (error as Error).message
      toggle.checked = !toggle.checked
    }
  })
  void api.guests().then(render, (error: Error) => { note.textContent = error.message })

  const update = (here: Presence[]): void => {
    people.replaceChildren(
      ...here.map((p) => h('li', { class: p.online ? 'here' : 'away' }, h('strong', {}, p.name), ` ${p.online ? p.status : 'away'}`)),
    )
  }
  const el = h('section', { class: 'panel' },
    h('label', { class: 'row toggle' }, toggle, h('strong', {}, 'Let guests join on this network')),
    info, people, note,
  )
  return { el, update }
}
