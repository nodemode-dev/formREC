/**
 * The workspace feature's client side: six Settings sections (Profiles, People, Policies, Branding, Activity, Privacy
 * and security), registered at module load so they are in the dialog before the first paint. Every section is built
 * once with its rows and fixed-size boxes; values arrive afterwards and are written in place (text, value, checked),
 * and lists are filled inside boxes of fixed height, so nothing outside a box ever moves.
 */
import { h } from '../dom.js'
import { api } from '../api.js'
import { playerPanels, settingsSections } from './registry.js'
import {
  activityCsv, bytes, imageUrl, lastMonths, list, maybeInt, meter, SPEEDS, verb, VIDEO_DEFAULTS, ws,
  type Account, type Activity, type Branding, type Group, type Insights, type Person, type Policy, type ProfilesView, type VideoDefaultKey,
} from '../workspace-api.js'
import { moveToWorkspace, type SwitchAnswer } from '../workspace-live.js'

const SVG = 'http://www.w3.org/2000/svg'

function ic(paths: string[]): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg')
  for (const [k, v] of Object.entries({ class: 'ic', viewBox: '0 0 24 24', width: '18', height: '18', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v)
  for (const d of paths) {
    const p = document.createElementNS(SVG, 'path')
    p.setAttribute('d', d)
    svg.append(p)
  }
  return svg
}

const ICONS = {
  profiles: ['M4 6h16v5H4zM4 13h16v5H4z', 'M7 8.5h.01M7 15.5h.01'],
  people: ['M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20a6.5 6.5 0 0 1 13 0', 'M16 4.5a3.5 3.5 0 0 1 0 7M18 14.5a6.5 6.5 0 0 1 3.5 5.5'],
  policies: ['M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z', 'M9 12l2 2 4-4'],
  branding: ['M12 3a9 9 0 1 0 0 18c1 0 1.5-.7 1.5-1.5 0-1.2-1-1.5-1-2.5s.8-1.5 1.8-1.5H17a4 4 0 0 0 4-4c0-4.7-4-8.5-9-8.5z', 'M7.5 11h.01M10 7.5h.01M15 7.5h.01'],
  activity: ['M3 12h4l3-8 4 16 3-8h4'],
  privacy: ['M6 11h12v9H6z', 'M8.5 11V8a3.5 3.5 0 0 1 7 0v3'],
}

/** Write text only when it changed. */
function setText(el: Element | null | undefined, text: string): void {
  if (el && el.textContent !== text) el.textContent = text
}

function row(label: string, hint: string, ...controls: (Node | null)[]): HTMLElement {
  return h('div', { class: 'settings-row' }, h('div', { class: 'settings-label' }, h('strong', {}, label), h('span', {}, hint)), ...controls)
}

function btn(label: string, attrs: Record<string, string | ((e: Event) => void)>): HTMLButtonElement {
  return h('button', { class: 'btn', type: 'button', ...attrs }, label) as HTMLButtonElement
}

function input(attrs: Record<string, string>): HTMLInputElement {
  return h('input', { class: 'ws-input', ...attrs }) as HTMLInputElement
}

function select(attr: string, options: [string, string][]): HTMLSelectElement {
  return h('select', { class: 'ws-select', [attr]: '' }, ...options.map(([v, l]) => h('option', { value: v }, l))) as HTMLSelectElement
}

function check(attr: string): HTMLInputElement {
  return h('input', { type: 'checkbox', class: 'ws-check', [attr]: '' }) as HTMLInputElement
}

/** A status line of fixed height under a section: what just happened, or why it did not. */
function statusLine(id: string): { el: HTMLElement; say(text: string, bad?: boolean): void } {
  const el = h('p', { class: 'ws-status', 'data-ws-status': id, role: 'status' }, ' ')
  return {
    el,
    say(text, bad = false) {
      setText(el, text || ' ')
      el.classList.toggle('is-bad', bad)
    },
  }
}

async function attempt(status: { say(t: string, bad?: boolean): void }, work: () => Promise<string | void>): Promise<void> {
  try {
    const said = await work()
    if (said) status.say(said)
  } catch (error) {
    status.say((error as Error).message, true)
  }
}

/** Replace a fixed box's rows (the box keeps its size). */
function fill(box: HTMLElement, rows: Node[], empty: string): void {
  box.replaceChildren(...(rows.length ? rows : [h('p', { class: 'ws-empty', 'data-ws-empty': '' }, empty)]))
}

const refreshers: (() => Promise<void>)[] = []
let cli = ''

// ---------------------------------------------------------------- Profiles

function profilesSection(): HTMLElement {
  const status = statusLine('profiles')
  const reading = h('span', { class: 'settings-value mono', 'data-ws-value': 'reading-now', title: '' }, '')
  const opens = h('span', { class: 'settings-value', 'data-ws-value': 'opens-next' }, '')
  const box = h('div', { class: 'ws-list ws-list-profiles', 'data-ws-list': 'profiles' })
  const name = input({ 'data-ws-field': 'profile-name', placeholder: 'Name, for example Client work', maxlength: '60' })
  const dir = input({ 'data-ws-field': 'profile-dir', placeholder: 'Folder (optional, absolute; default inside the home folder)' })
  const recSel = select('data-ws-field', [['', 'Choose a recording']])
  recSel.setAttribute('data-ws-field', 'move-recording')
  const toSel = select('data-ws-field', [['', 'Choose a profile']])
  toSel.setAttribute('data-ws-field', 'move-to')
  const mcp = h('pre', { 'data-ws-value': 'mcp-line' }, 'claude mcp add formrec-profile --env FORMREC_DATA=/path/to/profile -- node /path/to/formrec/dist/src/cli.js mcp')
  let view: ProfilesView | undefined

  const draw = async (): Promise<void> => {
    view = await ws<ProfilesView>('profiles')
    const now = view.profiles.find((p) => p.current)
    const next = view.profiles.find((p) => p.active)
    setText(reading, now ? `${now.name}: ${now.dir}` : 'a folder outside the list (FORMREC_DATA)')
    reading.title = now?.dir ?? ''
    setText(opens, next ? (next.current ? `${next.name} (open now)` : `${next.name} (reopen FormREC to switch)`) : '')
    fill(box, view.profiles.map((p) => h('div', { class: 'ws-item', 'data-ws-profile': p.id },
      h('div', { class: 'ws-item-main' }, h('strong', {}, p.name), h('span', { class: 'mono ws-item-sub', title: p.dir }, p.dir)),
      p.current ? h('span', { class: 'ws-badge', 'data-ws-badge': 'current' }, 'Open now') : null,
      p.active && p.current ? h('span', { class: 'ws-badge is-accent', 'data-ws-badge': 'active' }, 'Active') : btn(p.active ? 'Open now' : 'Switch to', { 'data-ws-act': 'switch', onclick: () => void attempt(status, async () => {
        const r = await ws<SwitchAnswer>(`profiles/${p.id}/switch`, { method: 'POST' })
        if (r.live && r.url) {
          status.say(`Opening ${p.name}...`)
          await moveToWorkspace(r.url, undefined, r.profile.dir)
          return
        }
        await draw()
        return r.restart ? `${p.name} is active. FormREC opens it the next time it starts.` : `${p.name} is active.`
      }) }),
      p.current || p.active || p.dir === view?.home ? null : btn('Remove', { 'data-ws-act': 'forget', title: 'Take off the list; the folder stays', onclick: () => void attempt(status, async () => {
        await ws(`profiles/${p.id}`, { method: 'DELETE' })
        await draw()
        return `${p.name} is off the list. Its folder was left as it was.`
      }) }),
    )), 'No profiles yet.')
    toSel.replaceChildren(h('option', { value: '' }, 'Choose a profile'), ...view.profiles.filter((p) => !p.current).map((p) => h('option', { value: p.id }, p.name)))
    const target = next ?? now
    if (target && cli) setText(mcp, `claude mcp add formrec-${target.id} --env FORMREC_DATA=${target.dir} -- node ${cli} mcp`)
    const recs = await api.list().catch(() => [])
    recSel.replaceChildren(h('option', { value: '' }, 'Choose a recording'), ...recs.map((r) => h('option', { value: r.id }, r.title || r.id)))
  }
  refreshers.push(draw)

  return h('div', { class: 'ws', 'data-ws': 'profiles' },
    h('p', { class: 'settings-note' }, 'A profile is a separate library: its own data folder with its own recordings, people, policies and token, like a Loom workspace. FormREC opens the active profile when it starts, unless FORMREC_DATA names a folder.'),
    h('div', { class: 'settings-group' },
      row('Open now', 'The folder this window reads.', reading),
      row('Active', 'What FormREC opens when it starts.', opens)),
    box,
    h('div', { class: 'ws-form', 'data-ws-form': 'add-profile' }, name, dir, btn('Add profile', { 'data-ws-act': 'add-profile', onclick: () => void attempt(status, async () => {
      const body: { name: string; dir?: string } = { name: name.value }
      if (dir.value.trim()) body.dir = dir.value.trim()
      const p = await ws<{ name: string; dir: string }>('profiles', { method: 'POST', body })
      name.value = ''
      dir.value = ''
      await draw()
      return `Added ${p.name} at ${p.dir}.`
    }) })),
    h('div', { class: 'ws-form', 'data-ws-form': 'move' }, recSel, toSel, btn('Move', { 'data-ws-act': 'move', title: 'A move, not a copy; never overwrites', onclick: () => void attempt(status, async () => {
      if (!recSel.value || !toSel.value) return 'Choose a recording and a profile first.'
      const r = await ws<{ moved: string[]; skipped: { reason: string }[] }>('transfer', { method: 'POST', body: { ids: [recSel.value], to: toSel.value } })
      await draw()
      return r.moved.length ? 'Moved. It is in the other profile now.' : `Not moved: ${r.skipped[0]?.reason ?? 'unknown'}`
    }) })),
    h('div', { class: 'settings-code' },
      h('div', { class: 'settings-code-head' }, h('strong', {}, 'Point an agent at the active profile'), h('span', { class: 'muted ws-small' }, 'The CLI and MCP read FORMREC_DATA')),
      mcp),
    status.el,
  )
}

// ---------------------------------------------------------------- People

function peopleSection(): HTMLElement {
  const status = statusLine('people')
  const avatar = h('img', { class: 'ws-avatar', 'data-ws-img': 'avatar', width: '40', height: '40', alt: '' }) as HTMLImageElement
  const display = input({ 'data-ws-field': 'account-name', placeholder: 'Your name on comments and shares', maxlength: '80' })
  const email = input({ 'data-ws-field': 'account-email', placeholder: 'you@example.com', type: 'email' })
  const avatarFile = h('input', { type: 'file', accept: 'image/png,image/jpeg', class: 'ws-file', 'data-ws-field': 'avatar-file' }) as HTMLInputElement
  const box = h('div', { class: 'ws-list ws-list-people', 'data-ws-list': 'people' })
  const groupsBox = h('div', { class: 'ws-chips', 'data-ws-list': 'groups' })
  const pName = input({ 'data-ws-field': 'person-name', placeholder: 'Name', maxlength: '80' })
  const pEmail = input({ 'data-ws-field': 'person-email', placeholder: 'Email', type: 'email' })
  const gName = input({ 'data-ws-field': 'group-name', placeholder: 'New group', maxlength: '60' })
  const importFile = h('input', { type: 'file', accept: '.csv,.vcf,text/csv,text/vcard', class: 'ws-file', 'data-ws-field': 'import-file' }) as HTMLInputElement
  const count = h('span', { class: 'settings-value mono', 'data-ws-value': 'people-count' }, '0')
  let groups: Group[] = []

  const drawAvatar = async (a: Account): Promise<void> => {
    const url = a.avatar ? await imageUrl('account/avatar') : undefined
    if (avatar.src.startsWith('blob:')) URL.revokeObjectURL(avatar.src)
    if (url) avatar.src = url
    else avatar.removeAttribute('src')
    avatar.classList.toggle('is-empty', !url)
  }

  const draw = async (): Promise<void> => {
    const [a, data] = await Promise.all([ws<Account>('account'), ws<{ people: Person[]; groups: Group[] }>('people')])
    if (document.activeElement !== display) display.value = a.name
    if (document.activeElement !== email) email.value = a.email
    await drawAvatar(a)
    groups = data.groups
    setText(count, String(data.people.length))
    fill(groupsBox, groups.map((g) => h('span', { class: 'ws-chip', 'data-ws-group': g.id }, g.name,
      h('button', { type: 'button', class: 'ws-chip-x', 'aria-label': `Remove group ${g.name}`, 'data-ws-act': 'remove-group', onclick: () => void attempt(status, async () => {
        await ws(`groups/${g.id}`, { method: 'DELETE' })
        await draw()
        return `Removed the group ${g.name}.`
      }) }, ic(['M6 6l12 12M18 6L6 18'])))), 'No groups yet.')
    fill(box, data.people.map((p) => {
      const groupSel = h('select', { class: 'ws-select ws-select-sm', 'data-ws-field': 'person-group', 'aria-label': `Group for ${p.name}` },
        h('option', { value: '' }, 'No group'), ...groups.map((g) => h('option', { value: g.id }, g.name))) as HTMLSelectElement
      groupSel.value = p.groups[0] ?? ''
      groupSel.addEventListener('change', () => void attempt(status, async () => {
        await ws(`people/${p.id}`, { method: 'PATCH', body: { groups: groupSel.value ? [groupSel.value] : [] } })
        return `Saved ${p.name}'s group.`
      }))
      return h('div', { class: `ws-item${p.active ? '' : ' is-off'}`, 'data-ws-person': p.id },
        h('div', { class: 'ws-item-main' }, h('strong', {}, p.name), h('span', { class: 'ws-item-sub' }, p.email)),
        groupSel,
        btn(p.active ? 'Deactivate' : 'Activate', { 'data-ws-act': p.active ? 'deactivate' : 'activate', onclick: () => void attempt(status, async () => {
          await ws(`people/${p.id}`, { method: 'PATCH', body: { active: !p.active } })
          await draw()
          return p.active ? `${p.name} is deactivated: kept, but no longer let through gated shares.` : `${p.name} is active again.`
        }) }),
        p.active ? null : btn('Delete', { 'data-ws-act': 'delete-person', onclick: () => void attempt(status, async () => {
          const typed = window.prompt(`Type ${p.email} to delete ${p.name} for good.`) ?? ''
          if (!typed) return 'Not deleted.'
          await ws(`people/${p.id}?confirm=${encodeURIComponent(typed)}`, { method: 'DELETE' })
          await draw()
          return `Deleted ${p.name}. Recordings are the library's and stay.`
        }) }),
      )
    }), 'Nobody yet. Add people or import a CSV or vCard file from your contacts.')
  }
  refreshers.push(draw)

  const saveAccount = (): void => void attempt(status, async () => {
    await ws('account', { method: 'PATCH', body: { name: display.value, email: email.value.trim() } })
    return 'Saved your account.'
  })
  display.addEventListener('change', saveAccount)
  email.addEventListener('change', saveAccount)
  avatarFile.addEventListener('change', () => void attempt(status, async () => {
    const file = avatarFile.files?.[0]
    if (!file) return
    await ws('account/avatar', { method: 'PUT', body: file })
    avatarFile.value = ''
    await draw()
    return 'Saved your picture.'
  }))
  importFile.addEventListener('change', () => void attempt(status, async () => {
    const file = importFile.files?.[0]
    if (!file) return
    const format = /\.vcf$/i.test(file.name) || /vcard/.test(file.type) ? 'vcard' : 'csv'
    const r = await ws<{ added: number; skipped: number; rejected: number }>('people/import', { method: 'POST', body: { format, text: await file.text() } })
    importFile.value = ''
    await draw()
    return `Imported ${r.added}; ${r.skipped} were already here, ${r.rejected} had no email.`
  }))

  return h('div', { class: 'ws', 'data-ws': 'people' },
    h('div', { class: 'settings-group' },
      row('Your name', 'Shown on your comments and on share pages.', display),
      row('Your email', 'Shown to people you share with; gated shares send nothing by email.', email),
      row('Picture', 'PNG or JPEG, up to 2 MB.', avatar, h('label', { class: 'btn ws-file-btn' }, 'Choose', avatarFile))),
    h('div', { class: 'settings-group' },
      row('People', 'Contacts for mentions and email-gated shares. Deactivate, then delete.', count,
        h('label', { class: 'btn ws-file-btn', 'data-ws-act': 'import' }, 'Import CSV or vCard', importFile))),
    box,
    h('div', { class: 'ws-form', 'data-ws-form': 'add-person' }, pName, pEmail, btn('Add', { 'data-ws-act': 'add-person', onclick: () => void attempt(status, async () => {
      await ws('people', { method: 'POST', body: { name: pName.value, email: pEmail.value.trim() } })
      pName.value = ''
      pEmail.value = ''
      await draw()
      return 'Added.'
    }) })),
    h('div', { class: 'ws-form', 'data-ws-form': 'groups' }, groupsBox, gName, btn('Add group', { 'data-ws-act': 'add-group', onclick: () => void attempt(status, async () => {
      await ws('groups', { method: 'POST', body: { name: gName.value } })
      gName.value = ''
      await draw()
      return 'Added the group.'
    }) })),
    status.el,
  )
}

// ---------------------------------------------------------------- Policies

function policiesSection(): HTMLElement {
  const status = statusLine('policies')
  const networkLinks = select('data-ws-policy', [['anyone', 'Anyone using this library'], ['owner', 'Only the owner'], ['groups', 'The owner and some groups'], ['nobody', 'Nobody (off)']])
  networkLinks.dataset.wsPolicy = 'networkLinks'
  const groupsField = input({ 'data-ws-policy': 'networkLinkGroups', placeholder: 'Group ids, comma separated' })
  const privacy = select('data-ws-policy', [['private', 'Private (only you)'], ['people', 'Restricted: people you choose, signed in'], ['workspace', 'Open to workspace: any signed-in person of it'], ['network', 'Public: anyone with the link']])
  privacy.dataset.wsPolicy = 'defaultPrivacy'
  const gated = select('data-ws-policy', [['people', 'Only people this library knows'], ['domains', 'Also anyone on the allowed domains']])
  gated.dataset.wsPolicy = 'gatedAccess'
  const domains = input({ 'data-ws-policy': 'allowedDomains', placeholder: 'example.com, example.org' })
  const expDefault = input({ 'data-ws-policy': 'linkExpiryDefaultDays', type: 'number', min: '1', placeholder: 'Never', class: 'ws-input ws-num' })
  const expMax = input({ 'data-ws-policy': 'linkExpiryMaxDays', type: 'number', min: '1', placeholder: 'No maximum', class: 'ws-input ws-num' })
  const downloads = check('data-ws-policy'); downloads.dataset.wsPolicy = 'downloads'
  const passcode = check('data-ws-policy'); passcode.dataset.wsPolicy = 'requirePasscode'
  const passLen = input({ 'data-ws-policy': 'passcodeMinLength', type: 'number', min: '4', max: '64', class: 'ws-input ws-num' })
  const commentsEmail = check('data-ws-policy'); commentsEmail.dataset.wsPolicy = 'commentsNeedEmail'
  const previews = select('data-ws-policy', [['public', 'Open links show the poster and summary'], ['all', 'Every share shows them'], ['off', 'Title and link only']])
  previews.dataset.wsPolicy = 'previews'
  const retAction = select('data-ws-policy', [['keep', 'Keep forever'], ['archive', 'Archive'], ['trash', 'Move to trash']])
  retAction.dataset.wsPolicy = 'retention-action'
  const retDays = input({ 'data-ws-policy': 'retention-days', type: 'number', min: '1', placeholder: 'Days', class: 'ws-input ws-num' })
  const folderRules = h('div', { class: 'ws-list ws-list-rules', 'data-ws-list': 'folder-rules' })
  const fId = input({ 'data-ws-field': 'rule-folder', placeholder: 'Folder id (from Library folders)' })
  const fAction = select('data-ws-field', [['archive', 'Archive'], ['trash', 'Move to trash'], ['keep', 'Keep forever']])
  fAction.dataset.wsField = 'rule-action'
  const fDays = input({ 'data-ws-field': 'rule-days', type: 'number', min: '1', placeholder: 'Days', class: 'ws-input ws-num' })
  const maxGb = input({ 'data-ws-policy': 'maxBytes', type: 'number', min: '1', placeholder: 'No limit', class: 'ws-input ws-num' })
  const maxRecs = input({ 'data-ws-policy': 'maxRecordings', type: 'number', min: '1', placeholder: 'No limit', class: 'ws-input ws-num' })
  const maxMin = input({ 'data-ws-policy': 'maxDurationMinutes', type: 'number', min: '1', placeholder: 'No limit', class: 'ws-input ws-num' })
  const defaults = VIDEO_DEFAULTS.map(([k]) => { const c = check('data-ws-default'); c.dataset.wsDefault = k; return c })
  const speedDefault = select('data-ws-default-speed', SPEEDS.map((s) => [String(s), `${s}x`] as [string, string]))
  const plan = h('span', { class: 'settings-value', 'data-ws-value': 'retention-plan' }, '')

  const GB = 1024 ** 3
  const draw = async (): Promise<void> => {
    const p = await ws<Policy>('policy')
    networkLinks.value = p.networkLinks
    groupsField.value = p.networkLinkGroups.join(', ')
    privacy.value = p.defaultPrivacy
    gated.value = p.gatedAccess
    domains.value = p.allowedDomains.join(', ')
    expDefault.value = p.linkExpiryDefaultDays === null ? '' : String(p.linkExpiryDefaultDays)
    expMax.value = p.linkExpiryMaxDays === null ? '' : String(p.linkExpiryMaxDays)
    downloads.checked = p.downloads
    passcode.checked = p.requirePasscode
    passLen.value = String(p.passcodeMinLength)
    commentsEmail.checked = p.commentsNeedEmail
    previews.value = p.previews
    retAction.value = p.retention.library?.action ?? 'keep'
    retDays.value = p.retention.library ? String(p.retention.library.days) : ''
    maxGb.value = p.limits.maxBytes ? String(Math.round(p.limits.maxBytes / GB)) : ''
    maxRecs.value = p.limits.maxRecordings ? String(p.limits.maxRecordings) : ''
    maxMin.value = p.limits.maxDurationMinutes ? String(p.limits.maxDurationMinutes) : ''
    for (const c of defaults) c.checked = Boolean(p.recordingDefaults[c.dataset.wsDefault as VideoDefaultKey])
    speedDefault.value = String(p.recordingDefaults.speed)
    fill(folderRules, Object.entries(p.retention.folders).map(([id, r]) => h('div', { class: 'ws-item', 'data-ws-rule': id },
      h('div', { class: 'ws-item-main' }, h('strong', { class: 'mono' }, id), h('span', { class: 'ws-item-sub' }, r.action === 'keep' ? 'Keep forever' : `${r.action === 'trash' ? 'Move to trash' : 'Archive'} after ${r.days} days`)),
      btn('Remove', { 'data-ws-act': 'remove-rule', onclick: () => void save({ retention: { folders: { [id]: null } } }, 'Removed the folder rule.') }))), 'No folder rules: the library rule applies to every folder.')
    const preview = await ws<{ plan: unknown[] }>('retention')
    setText(plan, preview.plan.length ? `${preview.plan.length} recordings due now` : 'Nothing due')
  }
  refreshers.push(draw)

  const save = (patch: Record<string, unknown>, said = 'Saved. New shares follow it; existing ones keep their own settings.'): void => void attempt(status, async () => {
    await ws('policy', { method: 'PATCH', body: patch })
    await draw()
    return said
  })
  networkLinks.addEventListener('change', () => save({ networkLinks: networkLinks.value }))
  groupsField.addEventListener('change', () => save({ networkLinkGroups: list(groupsField.value) }))
  privacy.addEventListener('change', () => save({ defaultPrivacy: privacy.value }))
  gated.addEventListener('change', () => save({ gatedAccess: gated.value }))
  domains.addEventListener('change', () => save({ allowedDomains: list(domains.value) }))
  expDefault.addEventListener('change', () => save({ linkExpiryDefaultDays: maybeInt(expDefault.value) }))
  expMax.addEventListener('change', () => save({ linkExpiryMaxDays: maybeInt(expMax.value) }))
  downloads.addEventListener('change', () => save({ downloads: downloads.checked }))
  passcode.addEventListener('change', () => save({ requirePasscode: passcode.checked }))
  passLen.addEventListener('change', () => save({ passcodeMinLength: maybeInt(passLen.value) ?? 6 }))
  commentsEmail.addEventListener('change', () => save({ commentsNeedEmail: commentsEmail.checked }))
  previews.addEventListener('change', () => save({ previews: previews.value }))
  const saveRetention = (): void => {
    const days = maybeInt(retDays.value)
    if (retAction.value !== 'keep' && !days) { status.say('Give the number of days first.'); return }
    save({ retention: { library: retAction.value === 'keep' ? null : { action: retAction.value, days } } }, 'Saved. The daily sweep applies it; trashed recordings can be restored.')
  }
  retAction.addEventListener('change', saveRetention)
  retDays.addEventListener('change', saveRetention)
  maxGb.addEventListener('change', () => { const n = maybeInt(maxGb.value); save({ limits: { maxBytes: n ? n * GB : null } }) })
  maxRecs.addEventListener('change', () => save({ limits: { maxRecordings: maybeInt(maxRecs.value) } }))
  maxMin.addEventListener('change', () => save({ limits: { maxDurationMinutes: maybeInt(maxMin.value) } }))
  for (const c of defaults) c.addEventListener('change', () => save({ recordingDefaults: { [c.dataset.wsDefault!]: c.checked } }))
  speedDefault.addEventListener('change', () => save({ recordingDefaults: { speed: Number(speedDefault.value) } }))

  const sw = (c: HTMLInputElement): HTMLElement => h('span', { class: 'ws-switch' }, c)
  return h('div', { class: 'ws', 'data-ws': 'policies' },
    h('h4', { class: 'ws-sub' }, 'Shares'),
    h('div', { class: 'settings-group' },
      row('Network links', 'Who may make a link anyone on this network can open.', networkLinks),
      row('Groups allowed', 'When network links are limited to groups (People).', groupsField),
      row('Default privacy', 'What a new share starts as. Each share can change its own.', privacy),
      row('Email-gated shares open for', 'People this library knows, or any address on the allowed domains.', gated),
      row('Allowed domains', 'Email domains whose addresses may open gated shares.', domains),
      row('Link expiry', 'Default and longest, in days. Empty: never, no maximum.', expDefault, expMax),
      row('Downloads', 'Share pages offer the video and transcript for download.', sw(downloads)),
      row('Require a passcode', 'Every new link needs a passcode of at least this many characters.', sw(passcode), passLen),
      row('Viewers give an email to comment', 'Anyone may watch an open link; commenting and reacting ask for an email.', sw(commentsEmail)),
      row('Link previews', 'Share pages\' previews and oEmbed, and the poster and summary in Slack and Teams messages.', previews)),
    h('h4', { class: 'ws-sub' }, 'Retention'),
    h('div', { class: 'settings-group' },
      row('Library rule', 'Counted from each recording\'s creation; at most 2000 per daily sweep.', retAction, retDays),
      row('Due now', 'Runs when FormREC starts and daily.', plan, btn('Sweep now', { 'data-ws-act': 'sweep', onclick: () => void attempt(status, async () => {
        const r = await ws<{ done: unknown[] }>('retention/sweep', { method: 'POST' })
        await draw()
        return `Swept: ${r.done.length} recordings changed.`
      }) }))),
    folderRules,
    h('div', { class: 'ws-form', 'data-ws-form': 'folder-rule' }, fId, fAction, fDays, btn('Add folder rule', { 'data-ws-act': 'add-rule', onclick: () => {
      const days = maybeInt(fDays.value) ?? 36_500
      save({ retention: { folders: { [fId.value.trim().toLowerCase()]: { action: fAction.value, days } } } }, 'Saved the folder rule. It overrides the library rule.')
      fId.value = ''
      fDays.value = ''
    } })),
    h('h4', { class: 'ws-sub' }, 'Storage limits'),
    h('div', { class: 'settings-group' },
      row('Storage (GB)', 'The meter in Activity warns at 90 percent.', maxGb),
      row('Recordings', 'At most this many in this library.', maxRecs),
      row('Length (minutes)', 'Longer recordings are flagged in Activity.', maxMin)),
    h('h4', { class: 'ws-sub' }, 'New recordings start with'),
    h('p', { class: 'settings-hint' }, 'Each setting applies to recordings saved from now on; every recording keeps its own and you change it in its player or share dialog.'),
    h('div', { class: 'settings-group ws-defaults' },
      ...VIDEO_DEFAULTS.map(([, label, hint], i) => row(label, hint, sw(defaults[i]!))),
      row('Playback speed', 'The speed a share page starts at.', speedDefault)),
    status.el,
  )
}

// ---------------------------------------------------------------- Branding

function brandingSection(): HTMLElement {
  const status = statusLine('branding')
  const accent = h('input', { type: 'color', class: 'ws-color', 'data-ws-brand': 'accent', value: '#f97316' }) as HTMLInputElement
  const name = input({ 'data-ws-brand': 'name', placeholder: 'Shown beside the logo', maxlength: '80' })
  const hide = check('data-ws-brand'); hide.dataset.wsBrand = 'hideFormrec'
  const prompt = check('data-ws-brand'); prompt.dataset.wsBrand = 'promptViewers'
  const logo = h('img', { class: 'ws-logo', 'data-ws-img': 'logo', width: '160', height: '100', alt: '' }) as HTMLImageElement
  const logoFile = h('input', { type: 'file', accept: 'image/png,image/jpeg', class: 'ws-file', 'data-ws-field': 'logo-file' }) as HTMLInputElement
  const previewLogo = h('img', { class: 'ws-preview-logo', width: '48', height: '30', alt: '' }) as HTMLImageElement
  const previewName = h('span', { class: 'ws-preview-name', 'data-ws-value': 'preview-name' }, '')
  const previewMade = h('span', { class: 'ws-preview-made', 'data-ws-value': 'preview-made' }, 'Made with FormREC')
  const preview = h('div', { class: 'ws-preview', 'data-ws-preview': '' },
    h('div', { class: 'ws-preview-head' }, previewLogo, previewName),
    h('div', { class: 'ws-preview-stage' }, h('span', { class: 'ws-preview-play' }, ic(['M8 5.5v13l10-6.5z']))),
    h('div', { class: 'ws-preview-bar' }, h('span', { class: 'ws-preview-fill' })),
    previewMade)

  const draw = async (): Promise<void> => {
    const b = await ws<Branding>('branding')
    accent.value = b.accent ?? '#f97316'
    preview.style.setProperty('--ws-brand', b.accent ?? 'var(--accent)')
    if (document.activeElement !== name) name.value = b.name
    setText(previewName, b.name || 'Your name')
    hide.checked = b.hideFormrec
    prompt.checked = b.promptViewers
    previewMade.classList.toggle('is-hidden', b.hideFormrec)
    const url = b.logo ? await imageUrl('branding/logo') : undefined
    for (const img of [logo, previewLogo]) {
      if (url) img.src = url
      else img.removeAttribute('src')
      img.classList.toggle('is-empty', !url)
    }
  }
  refreshers.push(draw)

  const save = (patch: Partial<Branding>): void => void attempt(status, async () => {
    await ws('branding', { method: 'PATCH', body: patch })
    await draw()
    return 'Saved. Share pages use it from their next load.'
  })
  accent.addEventListener('change', () => save({ accent: accent.value }))
  name.addEventListener('change', () => save({ name: name.value }))
  hide.addEventListener('change', () => save({ hideFormrec: hide.checked }))
  prompt.addEventListener('change', () => save({ promptViewers: prompt.checked }))
  logoFile.addEventListener('change', () => void attempt(status, async () => {
    const file = logoFile.files?.[0]
    if (!file) return
    await ws('branding/logo', { method: 'PUT', body: file })
    logoFile.value = ''
    await draw()
    return 'Saved the logo.'
  }))

  const sw = (c: HTMLInputElement): HTMLElement => h('span', { class: 'ws-switch' }, c)
  return h('div', { class: 'ws', 'data-ws': 'branding' },
    h('div', { class: 'ws-brand-grid' },
      h('div', { class: 'settings-group' },
        row('Accent', 'Buttons and the timeline on share pages.', accent, btn('Reset', { 'data-ws-act': 'reset-accent', onclick: () => save({ accent: null }) })),
        row('Name', 'Beside the logo.', name),
        row('Logo', 'PNG or JPEG, up to 2 MB; shown at the top left.', logo, h('label', { class: 'btn ws-file-btn' }, 'Choose', logoFile),
          btn('Remove', { 'data-ws-act': 'remove-logo', onclick: () => void attempt(status, async () => { await ws('branding/logo', { method: 'DELETE' }); await draw(); return 'Removed the logo.' }) })),
        row('Hide Made with FormREC', 'Share pages carry no FormREC mark.', sw(hide)),
        row('Invite viewers to record', 'A small "Record your own with FormREC" link for viewers.', sw(prompt))),
      preview),
    status.el,
  )
}

// ---------------------------------------------------------------- Activity and insights

function activitySection(): HTMLElement {
  const status = statusLine('activity')
  const filter = select('data-ws-field', [['', 'Everything'], ['saved', 'Saved'], ['removed', 'Removed'], ['shared', 'Shared'], ['exported', 'Exported'], ['policy-changed', 'Policy changed'], ['profile-switched', 'Profile switched'], ['moved', 'Moved'], ['retention-archived', 'Archived by retention'], ['retention-trashed', 'Trashed by retention']])
  filter.dataset.wsField = 'activity-filter'
  const box = h('div', { class: 'ws-list ws-list-activity', 'data-ws-list': 'activity' })
  const total = h('span', { class: 'settings-value mono', 'data-ws-value': 'activity-total' }, '0')
  const stat = (id: string, label: string): [HTMLElement, HTMLElement] => {
    const v = h('strong', { class: 'ws-stat-value mono', 'data-ws-stat': id }, '0')
    return [h('div', { class: 'ws-stat' }, v, h('span', {}, label)), v]
  }
  const [sRec, vRec] = stat('recordings', 'Recordings')
  const [sLen, vLen] = stat('length', 'Total length')
  const [sPer, vPer] = stat('by-person', 'By you')
  const [sAg, vAg] = stat('by-agent', 'By agents')
  const meterFill = h('span', { class: 'ws-meter-fill', 'data-ws-meter': '' })
  const meterLabel = h('span', { class: 'ws-meter-label', 'data-ws-value': 'usage' }, '')
  const bars = h('div', { class: 'ws-bars', 'data-ws-bars': '' }, ...Array.from({ length: 12 }, (_, i) => h('div', { class: 'ws-bar', 'data-ws-bar': String(i) }, h('span', { class: 'ws-bar-fill' }), h('span', { class: 'ws-bar-label' }, ''))))
  const largest = h('div', { class: 'ws-list ws-list-largest', 'data-ws-list': 'largest' })
  const perProfile = h('div', { class: 'ws-list ws-list-storage', 'data-ws-list': 'storage' })

  const draw = async (): Promise<void> => {
    const q = filter.value ? `?action=${encodeURIComponent(filter.value)}&limit=300` : '?limit=300'
    const [a, ins] = await Promise.all([ws<{ entries: Activity[]; total: number }>(`activity${q}`), ws<Insights>('insights')])
    setText(total, String(a.total))
    fill(box, a.entries.map((e) => h('div', { class: 'ws-log', 'data-ws-entry': e.action },
      h('span', { class: 'ws-log-at mono' }, new Date(e.at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })),
      h('span', { class: 'ws-log-actor' }, e.actor),
      h('span', { class: 'ws-log-action' }, verb(e.action)),
      h('span', { class: 'ws-log-target mono', title: e.detail ?? '' }, e.target ?? ''))), 'Nothing yet. Saving, sharing, exporting and policy changes are logged here.')
    setText(vRec, String(ins.recordings))
    const mins = Math.round(ins.totalMs / 60_000)
    setText(vLen, mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins} min`)
    setText(vPer, String(ins.bySource.person))
    setText(vAg, String(ins.bySource.agent))
    const m = meter(ins.usage)
    meterFill.style.transform = `scaleX(${m.fill})`
    meterFill.parentElement?.setAttribute('data-state', ins.usage.state)
    setText(meterLabel, `${m.label}${ins.usage.state === 'over' ? ' (over the limit)' : ins.usage.state === 'near' ? ' (near the limit)' : ''}${ins.usage.overLength.length ? `; ${ins.usage.overLength.length} longer than the length limit` : ''}`)
    const months = lastMonths(ins.perMonth, new Date())
    const top = Math.max(1, ...months.map((x) => x.count))
    months.forEach((x, i) => {
      const bar = bars.children[i] as HTMLElement
      ;(bar.firstElementChild as HTMLElement).style.transform = `scaleY(${x.count / top})`
      bar.title = `${x.month}: ${x.count}`
      setText(bar.lastElementChild, x.month.slice(5))
    })
    fill(largest, ins.largest.map((r) => h('div', { class: 'ws-log', 'data-ws-largest': r.id }, h('span', { class: 'ws-log-target' }, r.title || r.id), h('span', { class: 'mono ws-log-at' }, bytes(r.bytes)))), 'No recordings yet.')
    fill(perProfile, ins.profiles.map((p) => h('div', { class: 'ws-log', 'data-ws-storage': p.id }, h('span', { class: 'ws-log-target' }, p.name), h('span', { class: 'mono ws-log-at' }, `${p.recordings} recordings, ${bytes(p.bytes)}`))), 'No profiles.')
  }
  refreshers.push(draw)
  filter.addEventListener('change', () => void attempt(status, async () => { await draw() }))

  return h('div', { class: 'ws', 'data-ws': 'activity' },
    h('div', { class: 'ws-stats' }, sRec, sLen, sPer, sAg),
    h('div', { class: 'ws-meter', 'data-state': 'ok' }, meterFill),
    meterLabel,
    h('h4', { class: 'ws-sub' }, 'Recordings per month'),
    bars,
    h('div', { class: 'ws-two' },
      h('div', {}, h('h4', { class: 'ws-sub' }, 'Largest recordings'), largest),
      h('div', {}, h('h4', { class: 'ws-sub' }, 'Storage per profile'), perProfile)),
    h('h4', { class: 'ws-sub' }, 'Activity log'),
    h('div', { class: 'settings-group' },
      row('Entries', 'Append-only, in workspace/activity.jsonl in the data folder.', total, filter,
        btn('Export CSV', { 'data-ws-act': 'export-activity', onclick: () => void attempt(status, async () => {
          const blob = await activityCsv(filter.value || undefined)
          const url = URL.createObjectURL(blob)
          const a = h('a', { href: url, download: 'formrec-activity.csv' })
          a.click()
          setTimeout(() => URL.revokeObjectURL(url), 10_000)
          await draw()
          return 'Exported the activity log as CSV.'
        }) }))),
    box,
    status.el,
  )
}

// ---------------------------------------------------------------- Privacy and security

function privacySection(): HTMLElement {
  const mode = h('span', { class: 'settings-value mono', 'data-ws-value': 'folder-mode' }, '')
  const loose = h('span', { class: 'settings-value', 'data-ws-value': 'loose-files' }, '')
  const draw = async (): Promise<void> => {
    const p = await ws<{ folderMode: string; loose: string[]; checked: number }>('privacy')
    setText(mode, p.folderMode)
    setText(loose, p.loose.length ? `${p.loose.length} readable by others: ${p.loose.slice(0, 3).join(', ')}` : `None of ${p.checked} checked`)
    loose.classList.toggle('is-bad', p.loose.length > 0)
  }
  refreshers.push(draw)
  const does = [
    'Everything stays on this computer: recordings, transcripts, comments, people, policies and the activity log are files in the data folder. FormREC has no account server. Nothing leaves the computer on its own: only what you turn on does (a share listener, the tunnel, a relay you run, mail, an integration app or a webhook).',
    'The data folder and every folder in it are 0700 and every file 0600: only your user account can read them.',
    'The app\'s server listens on 127.0.0.1 only, answers only loopback host names, and every API call needs this run\'s token.',
    'Only what you share leaves the computer: guests and share links are served by their own listeners on this network, over TLS with a certificate made on this computer, on fixed routes with no access to the token.',
    'Policies here decide what a share may be: network links, expiry, passcodes, downloads, allowed email domains.',
  ]
  const doesNot = [
    'Encryption at rest on this computer is your disk\'s: FormREC does not encrypt files itself. Turn on FileVault, BitLocker or LUKS. A relay you run can seal the media it keeps with AES-256-GCM when you set its seal key.',
    'No data residency choice is needed: data stays where this computer is. A share is reachable only from the networks this computer is on.',
    'FormREC makes no SOC 2, ISO 27001, HIPAA, GDPR or CCPA certification claim, and no uptime promise: it is software you run, not a service. Your organisation\'s controls over this computer apply.',
    'Single sign-on and directory sync (SCIM) exist only on a relay you run, set up from Settings; on this computer people are the contacts you add or import here.',
  ]
  return h('div', { class: 'ws', 'data-ws': 'privacy' },
    h('div', { class: 'settings-group' },
      row('Data folder mode', 'Should be 0700.', mode),
      row('Readable by others', 'Files or folders in the data folder other accounts could read.', loose)),
    h('h4', { class: 'ws-sub' }, 'What FormREC does'),
    h('ul', { class: 'ws-claims', 'data-ws-claims': 'does' }, ...does.map((t) => h('li', {}, t))),
    h('h4', { class: 'ws-sub' }, 'What it does not claim'),
    h('ul', { class: 'ws-claims', 'data-ws-claims': 'does-not' }, ...doesNot.map((t) => h('li', {}, t))),
  )
}

// ---------------------------------------------------------------- registration

async function refreshAll(): Promise<void> {
  await Promise.allSettled(refreshers.map((r) => r()))
}

let loaded = false
function once(render: () => HTMLElement): () => HTMLElement {
  return () => {
    const el = render()
    if (!loaded) {
      loaded = true
      // After every section exists: fill them all, then again whenever Settings opens.
      queueMicrotask(() => {
        void api.info().then((info) => { cli = info.cli ?? '' }, () => undefined).finally(() => void refreshAll())
        document.addEventListener('click', (e) => {
          if ((e.target as HTMLElement).closest?.('[data-settings-open]')) void refreshAll()
        })
      })
    }
    return el
  }
}

settingsSections.add({ id: 'profiles', title: 'Profiles', order: 60, icon: () => ic(ICONS.profiles), render: once(profilesSection) })
settingsSections.add({ id: 'people', title: 'People', order: 61, icon: () => ic(ICONS.people), render: peopleSection })
settingsSections.add({ id: 'policies', title: 'Policies', order: 62, icon: () => ic(ICONS.policies), render: policiesSection })
settingsSections.add({ id: 'branding', title: 'Branding', order: 63, icon: () => ic(ICONS.branding), render: brandingSection })
settingsSections.add({ id: 'activity', title: 'Activity', order: 64, icon: () => ic(ICONS.activity), render: activitySection })
settingsSections.add({ id: 'privacy-security', title: 'Privacy and security', order: 65, icon: () => ic(ICONS.privacy), render: privacySection })

// ---------------------------------------------------------------- one recording's settings

/**
 * Every per-video setting in one panel (R4-40): the rows exist before the values arrive, so nothing moves. A change
 * saves at once and belongs to this recording alone; the workspace defaults (Settings, Policies) apply to new ones.
 */
function videoPanel(rec: string): HTMLElement {
  const boxes = VIDEO_DEFAULTS.map(([k]) => { const c = check('data-ws-video-key'); c.dataset.wsVideoKey = k; c.disabled = true; return c })
  const speed = select('data-ws-video-speed', SPEEDS.map((s) => [String(s), `${s}x`] as [string, string]))
  speed.disabled = true
  const status = statusLine('video')
  const send = async (patch: Record<string, unknown>): Promise<void> => {
    try {
      await ws(`recordings/${rec}/settings`, { method: 'PATCH', body: patch })
      status.say('Saved for this recording.')
    } catch (error) {
      status.say((error as Error).message, true)
    }
  }
  for (const c of boxes) c.addEventListener('change', () => void send({ [c.dataset.wsVideoKey!]: c.checked }))
  speed.addEventListener('change', () => void send({ speed: Number(speed.value) }))
  void ws<Policy['recordingDefaults']>(`recordings/${rec}/settings`).then((v) => {
    for (const c of boxes) { c.checked = Boolean(v[c.dataset.wsVideoKey as VideoDefaultKey]); c.disabled = false }
    speed.value = String(v.speed)
    speed.disabled = false
  }, (error: Error) => status.say(error.message, true))
  const sw = (c: HTMLInputElement): HTMLElement => h('span', { class: 'ws-switch' }, c)
  return h('div', { class: 'ws', 'data-ws': 'video', 'data-ws-video': rec },
    h('div', { class: 'settings-group' },
      ...VIDEO_DEFAULTS.map(([, label, hint], i) => row(label, hint, sw(boxes[i]!))),
      row('Playback speed', 'The speed a share page starts at.', speed)),
    status.el)
}

playerPanels.add({ id: 'workspace-video', title: 'Settings', order: 90, render: (ctx) => videoPanel(ctx.rec.id) })
