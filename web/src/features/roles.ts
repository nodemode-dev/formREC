/**
 * The roles feature's client side (workspace roles, seats, invitations, spaces, leaving; R4-22, R4-23, R4-24, R4-26,
 * R4-27, R4-29, R4-39, R4-43):
 *  - the workspace switcher in the title bar. Its markup is static in index.html (a fixed-width button and a hidden
 *    list), so loading the workspaces moves nothing: names and checked marks are written in place.
 *  - Settings, Roles and seats: seat counts and the optional seat limit, the people with their roles, invitations,
 *    domain join and its requests, who did what (one person, a date range, CSV), every recording's owner and access,
 *    and deleting a workspace. Lists live in boxes of fixed height; values are written in place.
 */
import { h } from '../dom.js'
import { token } from '../api.js'
import { settingsSections } from './registry.js'
import { ws } from '../workspace-api.js'
import { moveToWorkspace, type SwitchAnswer } from '../workspace-live.js'

const ROLE_LABEL: Record<string, string> = { owner: 'Owner', admin: 'Admin', creator: 'Creator', viewer: 'Viewer' }
const ACCESS_LABEL: Record<string, string> = { private: 'Private', link: 'Public link', password: 'Password', people: 'People', workspace: 'Workspace' }

interface PersonRow { id: string; name: string; email: string; active: boolean; role: 'admin' | 'creator' | 'viewer'; via: string }
interface Seats { counts: Record<string, number>; used: number; limit: number | null; state: 'ok' | 'near' | 'full' | 'over' }
interface InvitationRow { id: string; email: string; role: string; state: 'open' | 'used' | 'revoked' | 'expired'; expiresAt: string }
interface RequestRow { id: string; email: string; name: string }
interface PeopleView { people: PersonRow[]; seats: Seats; invitations: InvitationRow[]; requests: RequestRow[]; workspace: string }
interface AdminRow { id: string; title: string; owner: string; access: string; shareId?: string }
interface ProfilesView { current: string; active: string; profiles: { id: string; name: string; current: boolean; active: boolean }[] }

function setText(el: Element | null | undefined, text: string): void {
  if (el && el.textContent !== text) el.textContent = text
}

// ---------------------------------------------------------------- the switcher

async function drawSwitcher(root: HTMLElement): Promise<void> {
  const view = await ws<ProfilesView>('profiles')
  const name = root.querySelector('[data-ws-switcher-name]')
  const items = root.querySelector<HTMLElement>('[data-ws-switcher-items]')
  const note = root.querySelector('[data-ws-switcher-note]')
  const shown = view.profiles.find((p) => p.current) ?? view.profiles.find((p) => p.active)
  setText(name, shown?.name ?? 'Workspace')
  root.querySelector('[data-ws-switcher-button]')?.setAttribute('title', shown ? `Workspace: ${shown.name}` : 'Workspace')
  if (!items) return
  const rows = view.profiles.map((p) => {
    const b = h('button', { class: 'menu-item', role: 'menuitemradio', type: 'button', 'aria-checked': String(p.current), 'data-ws-switch': p.id }, p.name) as HTMLButtonElement
    b.addEventListener('click', () => void (async () => {
      try {
        const r = await ws<SwitchAnswer>(`profiles/${p.id}/switch`, { method: 'POST' })
        for (const el of items.querySelectorAll<HTMLElement>('[data-ws-switch]')) el.setAttribute('aria-checked', String(el.dataset.wsSwitch === p.id && !r.restart))
        if (r.live && r.url) {
          setText(note, `Opening ${r.profile.name}...`)
          await moveToWorkspace(r.url, undefined, r.profile.dir)
          return
        }
        setText(note, r.restart ?`${r.profile.name} opens the next time FormRec starts. Its people, policies and relay are its own.` : `${r.profile.name} is open.`)
      } catch (error) {
        setText(note, (error as Error).message)
      }
    })())
    return b
  })
  items.replaceChildren(...rows)
}

function wireSwitcher(): void {
  const root = document.querySelector<HTMLElement>('[data-ws-switcher]')
  if (!root) return
  const refresh = (): void => { void drawSwitcher(root).catch(() => undefined) }
  refresh()
  root.querySelector('[data-ws-switcher-button]')?.addEventListener('click', refresh)
}

// ---------------------------------------------------------------- Settings, Roles and seats

const SVG = 'http://www.w3.org/2000/svg'
function icon(): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg')
  for (const [k, v] of Object.entries({ class: 'ic', viewBox: '0 0 24 24', width: '18', height: '18', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v)
  for (const d of ['M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z', 'M9.5 12.5l1.8 1.8 3.4-3.6']) {
    const p = document.createElementNS(SVG, 'path')
    p.setAttribute('d', d)
    svg.append(p)
  }
  return svg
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

function select(attrs: Record<string, string>, options: [string, string][], small = false): HTMLSelectElement {
  return h('select', { class: small ? 'ws-select ws-select-sm' : 'ws-select', ...attrs }, ...options.map(([v, l]) => h('option', { value: v }, l))) as HTMLSelectElement
}

function fill(box: HTMLElement, rows: Node[], empty: string): void {
  box.replaceChildren(...(rows.length ? rows : [h('p', { class: 'ws-empty', 'data-ws-empty': '' }, empty)]))
}

function stat(key: string, label: string): { el: HTMLElement; set(value: string, state?: string): void } {
  const value = h('span', { class: 'ws-stat-value', 'data-roles-value': key }, '0')
  const el = h('div', { class: 'ws-stat', 'data-roles-stat': key }, h('span', {}, label), value)
  return { el, set(v, state) { setText(value, v); if (state) el.dataset.state = state } }
}

async function downloadCsv(query: URLSearchParams): Promise<void> {
  const res = await fetch(`/api/workspace/activity.csv?${query}`, { headers: { Authorization: `Bearer ${token()}` } })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const url = URL.createObjectURL(await res.blob())
  const a = h('a', { href: url, download: 'formrec-activity.csv' }) as HTMLAnchorElement
  a.click()
  URL.revokeObjectURL(url)
}

function rolesSection(): HTMLElement {
  const status = h('p', { class: 'ws-status', 'data-ws-status': 'roles', role: 'status' }, ' ')
  const say = (text: string, bad = false): void => { setText(status, text || ' '); status.classList.toggle('is-bad', bad) }
  const attempt = async (work: () => Promise<string | void>): Promise<void> => {
    try { const said = await work(); if (said) say(said) } catch (error) { say((error as Error).message, true) }
  }
  let view: PeopleView | undefined

  const owner = stat('owner', 'Owner')
  const admins = stat('admin', 'Admins')
  const creators = stat('creator', 'Creators')
  const viewers = stat('viewer', 'Viewers')
  const seatState = h('p', { class: 'ws-meter-label', 'data-roles-seat-state': '' }, ' ')
  const limit = input({ 'data-roles-field': 'seat-limit', type: 'number', min: '1', placeholder: 'No limit', class: 'ws-input ws-num' })
  const peopleBox = h('div', { class: 'ws-list ws-list-roles', 'data-roles-list': 'people' })
  const inviteEmail = input({ 'data-roles-field': 'invite-email', type: 'email', placeholder: 'Email to invite' })
  const inviteRole = select({ 'data-roles-field': 'invite-role' }, [['viewer', 'Viewer'], ['creator', 'Creator'], ['admin', 'Admin']])
  const inviteSpaces = input({ 'data-roles-field': 'invite-spaces', placeholder: 'Space ids (optional)' })
  const inviteLink = h('p', { class: 'ws-link', 'data-roles-link': '', title: '' }, ' ')
  const inviteBox = h('div', { class: 'ws-list ws-list-invites', 'data-roles-list': 'invitations' })
  const joinMode = select({ 'data-roles-field': 'domain-join' }, [['off', 'Nobody joins by domain'], ['approval', 'An admin approves each request'], ['instant', 'Instant access as a creator']])
  const requestBox = h('div', { class: 'ws-list ws-list-invites', 'data-roles-list': 'requests' })
  const leaveEmail = input({ 'data-roles-field': 'leave-email', type: 'email', placeholder: 'Type their email to delete' })
  const leaveWho = select({ 'data-roles-field': 'leave-person' }, [['', 'Choose a deactivated person']])
  const leaveTo = select({ 'data-roles-field': 'leave-to' }, [['owner', 'Hand their recordings to me'], ['__delete', 'Move their recordings to the Trash']])
  const actWho = select({ 'data-roles-field': 'activity-person' }, [['', 'Everyone']])
  const since = input({ 'data-roles-field': 'activity-since', type: 'date' })
  const until = input({ 'data-roles-field': 'activity-until', type: 'date' })
  const adminBox = h('div', { class: 'ws-list ws-list-admin', 'data-roles-list': 'recordings' })
  const adminOwner = select({ 'data-roles-field': 'admin-owner' }, [['', 'Any owner']])
  const adminAccess = select({ 'data-roles-field': 'admin-access' }, [['', 'Any access'], ...Object.entries(ACCESS_LABEL)])
  const confirm = input({ 'data-roles-field': 'delete-name', placeholder: 'Type the workspace name' })
  const keepRecs = h('input', { type: 'checkbox', class: 'ws-check', 'data-roles-field': 'delete-recordings' }) as HTMLInputElement
  const peopleOptions = (rows: PersonRow[]): [string, string][] => rows.map((p) => [p.email, p.name])

  const drawPeople = async (): Promise<void> => {
    view = await ws<PeopleView>('people')
    const s = view.seats
    owner.set('1')
    admins.set(String(s.counts['admin'] ?? 0))
    creators.set(String(s.counts['creator'] ?? 0))
    viewers.set(String(s.counts['viewer'] ?? 0))
    if (document.activeElement !== limit) limit.value = s.limit === null ? '' : String(s.limit)
    setText(seatState, s.limit === null ? `${s.used} seats in use (owner, admins, creators). No limit set.` : s.state === 'over' ? `${s.used} of ${s.limit} seats: over the limit by ${s.used - s.limit}. Nobody is removed.` : `${s.used} of ${s.limit} seats in use${s.state === 'full' ? ': full' : s.state === 'near' ? ': nearly full' : ''}.`)
    seatState.classList.toggle('is-bad', s.state === 'over' || s.state === 'full')
    fill(peopleBox, view.people.map((p) => {
      const role = select({ 'data-roles-field': 'person-role', 'aria-label': `Role of ${p.name}` }, [['viewer', 'Viewer'], ['creator', 'Creator'], ['admin', 'Admin']], true)
      role.value = p.role
      role.addEventListener('change', () => void attempt(async () => {
        await ws(`people/${p.id}`, { method: 'PATCH', body: { role: role.value } })
        await drawPeople()
        return `${p.name} is a ${ROLE_LABEL[role.value]!.toLowerCase()} now.`
      }))
      return h('div', { class: `ws-item${p.active ? '' : ' is-off'}`, 'data-roles-person': p.id },
        h('div', { class: 'ws-item-main' }, h('strong', {}, p.name), h('span', { class: 'ws-item-sub' }, `${p.email} (${p.via})`)),
        role,
        btn(p.active ? 'Deactivate' : 'Activate', { 'data-roles-act': p.active ? 'deactivate' : 'activate', onclick: () => void attempt(async () => {
          await ws(`people/${p.id}`, { method: 'PATCH', body: { active: !p.active } })
          await drawPeople()
          return p.active ? `${p.name} is deactivated. Their recordings stay until you delete them.` : `${p.name} is active again.`
        }) }))
    }), 'Nobody yet. Invite someone below.')
    fill(inviteBox, view.invitations.map((i) => h('div', { class: 'ws-item', 'data-roles-invitation': i.id },
      h('div', { class: 'ws-item-main' }, h('strong', {}, i.email), h('span', { class: 'ws-item-sub' }, `${ROLE_LABEL[i.role] ?? i.role}, ${i.state}${i.state === 'open' ? ` until ${i.expiresAt.slice(0, 10)}` : ''}`)),
      i.state === 'open' ? btn('Revoke', { 'data-roles-act': 'revoke', onclick: () => void attempt(async () => { await ws(`invitations/${i.id}`, { method: 'DELETE' }); await drawPeople(); return `Revoked the invitation to ${i.email}.` }) }) : null)), 'No invitations yet.')
    fill(requestBox, view.requests.map((r) => h('div', { class: 'ws-item', 'data-roles-request': r.id },
      h('div', { class: 'ws-item-main' }, h('strong', {}, r.name), h('span', { class: 'ws-item-sub' }, r.email)),
      btn('Approve', { 'data-roles-act': 'approve', onclick: () => void attempt(async () => { await ws(`requests/${r.id}/approve`, { method: 'POST', body: {} }); await drawPeople(); return `${r.name} joined as a creator.` }) }),
      btn('Deny', { 'data-roles-act': 'deny', onclick: () => void attempt(async () => { await ws(`requests/${r.id}/deny`, { method: 'POST' }); await drawPeople(); return `Denied ${r.name}.` }) }))), 'No one is waiting to join.')
    const off = view.people.filter((p) => !p.active)
    leaveWho.replaceChildren(h('option', { value: '' }, 'Choose a deactivated person'), ...off.map((p) => h('option', { value: p.id, 'data-email': p.email }, `${p.name} (${p.email})`)))
    leaveTo.replaceChildren(h('option', { value: 'owner' }, 'Hand their recordings to me'), ...peopleOptions(view.people.filter((p) => p.active)).map(([v, l]) => h('option', { value: v }, `Hand their recordings to ${l}`)), h('option', { value: '__delete' }, 'Move their recordings to the Trash'))
    const keep = actWho.value
    actWho.replaceChildren(h('option', { value: '' }, 'Everyone'), h('option', { value: 'owner' }, 'Owner (this computer)'), ...peopleOptions(view.people).map(([v, l]) => h('option', { value: v }, l)))
    actWho.value = keep
    adminOwner.replaceChildren(h('option', { value: '' }, 'Any owner'), h('option', { value: 'owner' }, 'Owner (this computer)'), ...peopleOptions(view.people.filter((p) => p.active)).map(([v, l]) => h('option', { value: v }, l)))
    confirm.placeholder = `Type "${view.workspace}" to delete this workspace`
  }

  const drawAdmin = async (): Promise<void> => {
    const q = new URLSearchParams()
    if (adminOwner.value) q.set('owner', adminOwner.value)
    if (adminAccess.value) q.set('access', adminAccess.value)
    const { recordings } = await ws<{ recordings: AdminRow[] }>(`admin/recordings?${q}`)
    const ownerOptions = [['owner', 'Owner'], ...(view?.people.filter((p) => p.active).map((p) => [p.email, p.name] as [string, string]) ?? [])] as [string, string][]
    fill(adminBox, recordings.map((r) => {
      const who = select({ 'data-roles-field': 'recording-owner', 'aria-label': `Owner of ${r.title}` }, ownerOptions, true)
      who.value = ownerOptions.some(([v]) => v === r.owner) ? r.owner : 'owner'
      who.addEventListener('change', () => void attempt(async () => { await ws(`admin/recordings/${r.id}`, { method: 'PATCH', body: { owner: who.value } }); return `Owner of ${r.title} changed. Its links keep working.` }))
      const access = select({ 'data-roles-field': 'recording-access', 'aria-label': `Access of ${r.title}` }, Object.entries(ACCESS_LABEL), true)
      access.value = r.access
      access.addEventListener('change', () => void attempt(async () => {
        try { await ws(`admin/recordings/${r.id}`, { method: 'PATCH', body: { access: access.value } }) } catch (error) { access.value = r.access; throw error }
        return `${r.title} is ${ACCESS_LABEL[access.value]!.toLowerCase()} now.`
      }))
      return h('div', { class: 'ws-item', 'data-roles-recording': r.id }, h('div', { class: 'ws-item-main' }, h('strong', {}, r.title || r.id), h('span', { class: 'ws-item-sub' }, r.id)), who, access)
    }), 'No recordings match.')
  }

  const refresh = async (): Promise<void> => { await drawPeople(); await drawAdmin() }
  adminOwner.addEventListener('change', () => void drawAdmin())
  adminAccess.addEventListener('change', () => void drawAdmin())
  limit.addEventListener('change', () => void attempt(async () => {
    const n = limit.value.trim() === '' ? null : Number(limit.value)
    await ws('seats', { method: 'PUT', body: { limit: n && n > 0 ? Math.trunc(n) : null } })
    await drawPeople()
    return n ? `Seat limit is ${Math.trunc(n)}. It warns; nobody is removed.` : 'No seat limit.'
  }))
  joinMode.addEventListener('change', () => void attempt(async () => { await ws('policy', { method: 'PATCH', body: { domainJoin: joinMode.value } }); return 'Saved. People on your allowed domains can join as you chose.' }))
  void ws<{ domainJoin: string }>('policy').then((p) => { joinMode.value = p.domainJoin }, () => undefined)

  const section = h('div', { class: 'ws', 'data-ws': 'roles' },
    h('p', { class: 'settings-note' }, 'Owner, Admin, Creator and Viewer. Viewers watch and comment, creators also record, upload and share, admins also manage people, policies, branding and spaces. Seats are the owner, admins and creators.'),
    h('div', { class: 'ws-seats' }, owner.el, admins.el, creators.el, viewers.el),
    h('div', { class: 'settings-group' }, row('Seat limit', 'Warns when the seats in use reach it; nobody is removed.', limit)),
    seatState,
    h('h4', { class: 'ws-sub' }, 'People and roles'),
    peopleBox,
    h('h4', { class: 'ws-sub' }, 'Invite'),
    h('div', { class: 'ws-form', 'data-ws-form': 'invite' }, inviteEmail, inviteRole, inviteSpaces, btn('Send invitation', { 'data-roles-act': 'invite', onclick: () => void attempt(async () => {
      const r = await ws<{ link: string; mail: { sent: boolean; problem?: string; via?: string } }>('invitations', { method: 'POST', body: { email: inviteEmail.value.trim(), role: inviteRole.value, spaces: inviteSpaces.value.split(/[\s,]+/).filter(Boolean) } })
      setText(inviteLink, r.link)
      inviteLink.title = r.link
      inviteEmail.value = ''
      await drawPeople()
      return r.mail.sent ? `Invitation emailed (${r.mail.via}). The link is below.` : (r.mail.problem ?? 'Not emailed; copy the link.')
    }) }), btn('Copy link', { 'data-roles-act': 'copy-link', onclick: () => void navigator.clipboard?.writeText(inviteLink.title).then(() => say('Link copied.'), () => say('Select the link and copy it yourself.', true)) })),
    inviteLink,
    inviteBox,
    h('h4', { class: 'ws-sub' }, 'Join by email domain'),
    h('div', { class: 'settings-group' }, row('Domain join', 'People signed in with an address on an allowed domain (Policies) may join. Share page: /s-api/join.', joinMode)),
    requestBox,
    h('h4', { class: 'ws-sub' }, 'Leaving'),
    h('div', { class: 'ws-form', 'data-ws-form': 'leave' }, leaveWho, leaveTo, leaveEmail, btn('Delete person', { 'data-roles-act': 'delete-person', class: 'btn ws-danger', onclick: () => void attempt(async () => {
      if (!leaveWho.value) return 'Choose a deactivated person first.'
      const q = new URLSearchParams({ confirm: leaveEmail.value.trim() })
      if (leaveTo.value === '__delete') q.set('content', 'delete')
      else q.set('to', leaveTo.value)
      const r = await ws<{ transferred: string[]; trashed: string[]; to?: string }>(`people/${leaveWho.value}?${q}`, { method: 'DELETE' })
      leaveEmail.value = ''
      await refresh()
      return r.to ? `Deleted. ${r.transferred.length} recordings now belong to ${r.to}; their links still work.` : `Deleted. ${r.trashed.length} recordings are in the Trash.`
    }) })),
    h('h4', { class: 'ws-sub' }, 'Who did what'),
    h('div', { class: 'ws-form', 'data-ws-form': 'activity-export' }, actWho, since, until, btn('Download CSV', { 'data-roles-act': 'activity-csv', onclick: () => void attempt(async () => {
      const q = new URLSearchParams()
      if (actWho.value) q.set('actor', actWho.value)
      if (since.value) q.set('since', since.value)
      if (until.value) q.set('until', until.value)
      await downloadCsv(q)
      return 'Downloaded the activity log for that person and those dates.'
    }) })),
    h('h4', { class: 'ws-sub' }, 'Every recording'),
    h('div', { class: 'ws-form', 'data-ws-form': 'admin-filter' }, adminOwner, adminAccess),
    adminBox,
    h('h4', { class: 'ws-sub' }, 'Delete this workspace'),
    h('p', { class: 'settings-note' }, 'Clears its people, invitations, spaces, policies and branding. Recordings stay unless you tick the box (then they go to the Trash).'),
    h('div', { class: 'ws-form', 'data-ws-form': 'delete-workspace' }, confirm, h('label', { class: 'ws-small' }, keepRecs, ' Also move all recordings to the Trash'), btn('Delete workspace', { 'data-roles-act': 'delete-workspace', class: 'btn ws-danger', onclick: () => void attempt(async () => {
      const r = await ws<{ people: number; spaces: number; trashedRecordings: number }>('delete', { method: 'POST', body: { confirm: confirm.value, recordings: keepRecs.checked } })
      confirm.value = ''
      keepRecs.checked = false
      await refresh()
      return `Workspace cleared: ${r.people} people and ${r.spaces} spaces removed${r.trashedRecordings ? `, ${r.trashedRecordings} recordings in the Trash` : ', recordings kept'}.`
    }) })),
    status,
  )
  queueMicrotask(() => {
    void refresh().catch((error: Error) => say(error.message, true))
    document.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest?.('[data-settings-open]')) void refresh().catch(() => undefined)
    })
  })
  return section
}

settingsSections.add({ id: 'roles', title: 'Roles and seats', order: 61.5, icon: icon, render: rolesSection })
wireSwitcher()
