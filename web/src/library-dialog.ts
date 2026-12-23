/**
 * The library's one dialog: a modal <dialog> that exists from the view's first frame (closed), filled with a small
 * form each time it opens (it is in the top layer, so filling it moves nothing on the page). ask() resolves with the
 * field values, or undefined when cancelled. Text is set with textContent and values, never parsed as HTML.
 */
import { h } from './dom.js'

export interface AskField {
  name: string
  label: string
  type?: 'text' | 'select' | 'number' | 'textarea' | 'checkbox'
  value?: string
  placeholder?: string
  hint?: string
  options?: { value: string; label: string }[]
}

export interface Ask {
  title: string
  intro?: string
  fields?: AskField[]
  ok: string
  cancel?: string
  danger?: boolean
}

export function libraryDialog(): { el: HTMLDialogElement; ask(spec: Ask): Promise<Record<string, string> | undefined>; info(title: string, lines: string[]): void } {
  const el = h('dialog', { class: 'lib-dialog', 'data-library-dialog': '', 'aria-labelledby': 'lib-dialog-title' }) as HTMLDialogElement
  let settle: ((v: Record<string, string> | undefined) => void) | undefined
  el.addEventListener('close', () => { settle?.(el.returnValue === 'ok' ? read() : undefined); settle = undefined })
  let fields: AskField[] = []
  const read = (): Record<string, string> => {
    const out: Record<string, string> = {}
    for (const f of fields) {
      const input = el.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(`[name="${f.name}"]`)
      if (!input) continue
      out[f.name] = input instanceof HTMLInputElement && input.type === 'checkbox' ? String(input.checked) : input.value
    }
    return out
  }
  const control = (f: AskField): HTMLElement => {
    const id = `lib-field-${f.name}`
    if (f.type === 'select') {
      const s = h('select', { id, name: f.name, class: 'lib-input' }, ...(f.options ?? []).map((o) => h('option', { value: o.value }, o.label))) as HTMLSelectElement
      if (f.value !== undefined) s.value = f.value
      return s
    }
    if (f.type === 'textarea') {
      const t = h('textarea', { id, name: f.name, class: 'lib-input', rows: '4', placeholder: f.placeholder }) as HTMLTextAreaElement
      t.value = f.value ?? ''
      return t
    }
    if (f.type === 'checkbox') {
      const c = h('input', { id, name: f.name, type: 'checkbox' }) as HTMLInputElement
      c.checked = f.value === 'true'
      return c
    }
    const i = h('input', { id, name: f.name, class: 'lib-input', type: f.type === 'number' ? 'number' : 'text', placeholder: f.placeholder, autocomplete: 'off' }) as HTMLInputElement
    i.value = f.value ?? ''
    return i
  }
  const fill = (title: string, body: Node[], buttons: Node[]): void => {
    el.replaceChildren(h('form', { method: 'dialog', class: 'lib-dialog-form' },
      h('h2', { id: 'lib-dialog-title', class: 'lib-dialog-title' }, title),
      ...body,
      h('div', { class: 'lib-dialog-actions' }, ...buttons)))
  }
  return {
    el,
    ask(spec) {
      fields = spec.fields ?? []
      fill(spec.title, [
        spec.intro ? h('p', { class: 'lib-dialog-intro' }, spec.intro) : '',
        ...fields.map((f) => h('div', { class: f.type === 'checkbox' ? 'lib-dialog-check' : 'lib-dialog-field' },
          h('label', { for: `lib-field-${f.name}` }, f.label), control(f), f.hint ? h('p', { class: 'lib-dialog-hint' }, f.hint) : '')),
      ].filter((n): n is HTMLElement => typeof n !== 'string'), [
        h('button', { type: 'submit', value: 'cancel', class: 'rv-btn', 'data-library-dialog-cancel': '' }, spec.cancel ?? 'Cancel'),
        h('button', { type: 'submit', value: 'ok', class: `rv-btn ${spec.danger ? 'lib-btn-danger' : 'rv-btn-primary'}`, 'data-library-dialog-ok': '' }, spec.ok),
      ])
      el.returnValue = ''
      el.showModal()
      el.querySelector<HTMLElement>('.lib-input')?.focus()
      return new Promise((resolve) => { settle = resolve })
    },
    info(title, lines) {
      fields = []
      fill(title, lines.map((l) => h('p', { class: 'lib-dialog-intro' }, l)), [h('button', { type: 'submit', value: 'cancel', class: 'rv-btn rv-btn-primary', 'data-library-dialog-ok': '' }, 'Close')])
      el.returnValue = ''
      el.showModal()
    },
  }
}
