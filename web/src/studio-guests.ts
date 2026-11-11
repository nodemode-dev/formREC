/** Guests on this network: turn the listener on, show the link and a pairing code, see who is here. */
import { api, type GuestsState, type Presence } from './api.js'
import { h } from './dom.js'
import { button, icon, panel, relabel, toggle as switchFor } from './view-kit.js'

export interface GuestsPanel {
  el: HTMLElement
  update(here: Presence[]): void
}

export function guestsPanel(): GuestsPanel {
  const toggle = h('input', { type: 'checkbox', class: 'check', 'data-guests-toggle': '' }) as HTMLInputElement
  const info = h('div', { class: 'guest-info', 'data-guests-info': '' })
  const people = h('ul', { class: 'people rv-people', 'data-guests-people': '' })
  const note = h('p', { class: 'rv-note', 'data-guests-note': '' })
  // Guests are off until the server says otherwise, so the off hint is there from the first frame and the panel keeps its height.
  const offHint = h('p', { class: 'rv-hint' }, 'Guests on the same Wi-Fi join from a phone or computer. Nothing leaves this network.')
  info.append(offHint)

  const render = (state: GuestsState): void => {
    toggle.checked = state.enabled
    if (!state.enabled) {
      if (info.firstChild !== offHint || info.childNodes.length !== 1) info.replaceChildren(offHint)
      return
    }
    const code = h('div', { class: 'code rv-code', 'data-guests-code': '' }, '--- ---')
    const newCode = async (): Promise<void> => {
      try {
        code.textContent = (await api.newCode()).code.replace(/(\d{3})(\d{3})/, '$1 $2')
      } catch (error) {
        note.textContent = (error as Error).message
      }
    }
    const copy = (text: string, el: HTMLButtonElement): void => {
      void navigator.clipboard?.writeText(text).then(() => relabel(el, 'Copied'), () => undefined)
      setTimeout(() => relabel(el, 'Copy'), 1500)
    }
    info.replaceChildren(...[
      h('div', { class: 'rv-field' }, h('label', {}, 'Guests open'),
        ...state.links.map((link) => {
          const b = button('Copy', 'link', { class: 'rv-ghost rv-sm', title: 'Copy the link', 'data-guests-copy': '' })
          b.addEventListener('click', () => copy(link, b))
          return h('div', { class: 'rv-linkrow' }, h('span', { class: 'link', 'data-guests-link': '' }, link), b)
        })),
      h('p', { class: 'rv-hint' }, 'Their browser warns that the connection is not private: this computer made its own certificate. They choose to continue, then enter the code.'),
      state.fingerprint ? h('p', { class: 'rv-hint rv-mono' }, icon('shield', 12), ` Certificate ${state.fingerprint.slice(0, 23)}`) : null,
      h('div', { class: 'rv-field' }, h('label', {}, 'Pairing code (five minutes, one use)'),
        h('div', { class: 'rv-coderow' }, code, button('New code', 'refresh', { class: 'rv-ghost rv-sm', onclick: () => void newCode(), 'data-guests-newcode': '' }))),
    ].filter((n): n is HTMLElement => n !== null))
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

  /** One row per person, kept and updated in place so the list never flickers on the poll. */
  const rows = new Map<string, HTMLElement>()
  const nobody = h('li', { class: 'rv-person-empty' }, 'No one has joined yet.')
  people.append(nobody)
  const update = (here: Presence[]): void => {
    const ids = new Set(here.map((p) => p.id))
    for (const [id, row] of rows) if (!ids.has(id)) { row.remove(); rows.delete(id) }
    for (const p of here) {
      let row = rows.get(p.id)
      if (!row) {
        row = h('li', { 'data-person': p.id }, h('span', { class: 'rv-presence', 'aria-hidden': 'true' }), h('strong', {}, p.name), h('span', { class: 'rv-person-status' }))
        rows.set(p.id, row)
        people.append(row)
      }
      const cls = p.online ? 'here' : 'away'
      if (row.className !== cls) row.className = cls
      row.dataset['status'] = p.online ? p.status : 'away'
      const name = row.querySelector('strong')
      if (name && name.textContent !== p.name) name.textContent = p.name
      const status = row.querySelector('.rv-person-status')
      const text = ` ${p.online ? p.status : 'away'}`
      if (status && status.textContent !== text) status.textContent = text
    }
    nobody.hidden = rows.size > 0
  }
  const el = panel('Guests', 'users', [
    h('label', { class: 'row toggle rv-toggle-row' }, h('strong', {}, 'Let guests join on this network'), switchFor(toggle)),
    info,
    h('div', { class: 'rv-field' }, h('label', {}, 'People'), people),
    note,
  ], { 'data-studio-guests': '' })
  return { el, update }
}
