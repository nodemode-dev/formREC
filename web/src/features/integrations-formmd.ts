/**
 * Settings, Integrations, form.md: the Form family's workspace as the place a recording is published to. The block
 * has form.md's address (default http://127.0.0.1:8750; http only on this computer or the local network, https
 * anywhere), a personal API token (write-only like the other secrets: made in form.md, Account settings, API tokens),
 * the workspace (listed from form.md with "Load workspaces", chosen from a menu) and an optional parent page (a page
 * link or id), and "Video in the page" (the share link as a card, or the MP4 itself; its note is part of the first
 * paint, so choosing changes no height). It is built once with the rest of Settings and filled in place from GET /api/integrations, so the menu
 * and the result line keep their height and nothing moves when the lists arrive.
 */
import { h } from '../dom.js'
import { integrations, type ServiceState } from './integrations-api.js'

export const FORMMD_DEFAULT_ADDRESS = 'http://127.0.0.1:8750'

interface Runner { act(result: HTMLElement, work: () => Promise<string>): Promise<void> }

export function formmdBlock(name: string, run: Runner): HTMLElement {
  const input = (key: string, label: string, props: Record<string, string>) => h('input', {
    class: 'ig-input', type: 'text', autocomplete: 'off', spellcheck: 'false', 'data-ig-field': key, 'aria-label': `${name} ${label}`, ...props,
  }) as HTMLInputElement
  const address = input('address', 'address', { placeholder: FORMMD_DEFAULT_ADDRESS })
  const token = input('token', 'personal API token', { type: 'password', placeholder: 'fmd_...' })
  const parent = input('parentPageId', 'parent page', { placeholder: 'a form.md page link, or leave empty' })
  const workspace = h('select', { class: 'ig-input', 'data-ig-field': 'workspaceId', 'aria-label': `${name} workspace` },
    h('option', { value: '' }, 'Load workspaces first')) as HTMLSelectElement
  const transcript = h('input', { type: 'checkbox', 'data-ig-formmd-transcript': '', 'aria-label': 'Include the transcript when publishing' }) as HTMLInputElement
  const video = h('select', { class: 'ig-input', 'data-ig-field': 'video', 'aria-label': `${name} video in the page` },
    h('option', { value: 'card' }, 'The share link as a card'), h('option', { value: 'video' }, 'The video itself')) as HTMLSelectElement
  const result = h('p', { class: 'ig-result', 'data-ig-result': 'formmd', 'aria-live': 'polite' }, '')
  const load = h('button', { class: 'btn', type: 'button', 'data-ig-formmd-load': '' }, 'Load workspaces')
  const save = h('button', { class: 'btn', type: 'button', 'data-ig-save': 'formmd' }, 'Save')
  const test = h('button', { class: 'btn', type: 'button', 'data-ig-test': 'formmd' }, 'Test')
  const remove = h('button', { class: 'btn ig-quiet', type: 'button', 'data-ig-remove': 'formmd' }, 'Disconnect')

  const field = (label: string, control: HTMLElement) => h('label', { class: 'ig-field' }, h('span', {}, label), control)
  const block = h('details', { class: 'ig-service settings-group', 'data-ig-service': 'formmd' },
    h('summary', { class: 'ig-summary' },
      h('span', { class: 'ig-name' }, name),
      h('span', { class: 'ig-chip', 'data-ig-state': 'formmd', 'data-on': 'false' }, 'Not connected')),
    h('div', { class: 'ig-body' },
      h('p', { class: 'settings-note' }, 'Publish a recording as a page in form.md, the Form family workspace: the share link as a card, the summary, chapters as links into the recording, and tasks. Publishing again updates the same page.'),
      h('p', { class: 'settings-note' }, 'Make a personal API token in form.md (Account settings, API tokens) that can write. Plain http is for form.md on this computer or your local network; use https for anything else.'),
      h('div', { class: 'ig-fields' }, field('Address', address), field('Personal API token', token), field('Workspace', workspace), field('Parent page (optional)', parent), field('Video in the page', video)),
      h('p', { class: 'settings-note ig-note', 'data-ig-formmd-note': '' }, 'The video is a copy of the recording\'s MP4 stored in form.md. It plays in form.md and on its published sites, and the views there are form.md\'s, not FormREC\'s. Over form.md\'s upload limit, the page gets the card and says why.'),
      h('label', { class: 'ig-check' }, transcript, h('span', {}, 'Include the transcript when publishing')),
      h('div', { class: 'ig-buttons' }, load, save, test, remove),
      result))

  const fields = (): Record<string, unknown> => ({
    address: address.value.trim() || FORMMD_DEFAULT_ADDRESS, token: token.value.trim(), workspaceId: workspace.value, parentPageId: parent.value.trim(), transcript: transcript.checked, video: video.value,
  })
  load.addEventListener('click', () => void run.act(result, async () => {
    const found = await integrations.formmdWorkspaces(address.value.trim() || FORMMD_DEFAULT_ADDRESS, token.value.trim())
    const keep = workspace.value
    workspace.replaceChildren(...found.workspaces.map((w) => h('option', { value: w.id }, w.name)))
    if (found.workspaces.length === 0) workspace.append(h('option', { value: '' }, 'No workspace to write to'))
    workspace.value = found.workspaces.some((w) => w.id === keep) ? keep : (found.workspaces[0]?.id ?? '')
    return `Signed in as ${found.user}. ${found.workspaces.length} workspace${found.workspaces.length === 1 ? '' : 's'}.`
  }))
  save.addEventListener('click', () => void run.act(result, async () => {
    await integrations.save('formmd', fields())
    token.value = ''
    return 'Saved.'
  }))
  test.addEventListener('click', () => void run.act(result, async () => { const r = await integrations.test('formmd'); return `${r.ok ? 'Works' : 'Failed'}: ${r.detail}` }))
  remove.addEventListener('click', () => void run.act(result, async () => {
    await integrations.remove('formmd')
    for (const i of [address, token, parent]) i.value = ''
    transcript.checked = false
    video.value = 'card'
    return 'Disconnected.'
  }))
  return block
}

/** Fill the block from the server's state, in place: the address, the saved workspace in the menu, the parent page. */
export function fillFormmd(root: ParentNode, svc: ServiceState): void {
  const block = root.querySelector('[data-ig-service="formmd"]')
  if (!block) return
  const select = block.querySelector<HTMLSelectElement>('select[data-ig-field="workspaceId"]')
  const saved = svc.fields['workspaceId']
  if (select && typeof saved === 'string' && saved && document.activeElement !== select) {
    if (![...select.options].some((o) => o.value === saved)) select.replaceChildren(h('option', { value: saved }, `Workspace ${saved.slice(0, 6)}...`))
    if (select.value !== saved) select.value = saved
  }
  const box = block.querySelector<HTMLInputElement>('[data-ig-formmd-transcript]')
  if (box && document.activeElement !== box) box.checked = svc.fields['transcript'] === true
  const video = block.querySelector<HTMLSelectElement>('select[data-ig-field="video"]')
  const chosen = svc.fields['video'] === 'video' ? 'video' : 'card'
  if (video && document.activeElement !== video && video.value !== chosen) video.value = chosen
}
