/**
 * The share feature's owner side: the player's Share action and its modal (privacy, password, people, expiry, email
 * gate, downloads, view counts, speed, branding, the link, the link at the current time, embed code, the GIF for
 * email, social links, the static page export, one-time codes, the MP4), the Settings section "Sharing" (defaults, the
 * network listener and its port, where exported pages are hosted, copy the link after saving; the policy and branding
 * are the workspace's, in Settings, Policies and Branding, and the section points there),
 * the library-wide "Shared" list (#/shared), and copying the link when a recording is saved.
 * Everything is built when its view is built; values are filled in place afterwards (zero layout shift).
 */
import { api, token, type Recording } from '../api.js'
import { h } from '../dom.js'
import { button, icon } from '../view-kit.js'
import { integrations } from './integrations-api.js'
import { ws } from '../workspace-api.js'
import { commands, playerActions, recordingActions, settingsSections, studioPlugins, viewRoutes, type PlayerContext } from './registry.js'
import { relayShareSection } from './relay.js'

type Privacy = 'link' | 'password' | 'people' | 'workspace'
interface Share {
  shareId: string; privacy: Privacy; hasPassword: boolean; people: string[]; domains: string[]; message: string
  expiresAt: string | null; requireEmail: 'off' | 'ask' | 'require'; download: boolean; showViews: boolean; speed: number; listed: boolean
  branding: { accent?: string; hideBranding?: boolean }; by: 'person' | 'agent'; updatedAt: string
}
/** The background job that makes the smaller qualities (R3-33): height 0 is the main export being rendered. */
interface Preparing { state: 'idle' | 'queued' | 'running' | 'failed'; height?: number; percent?: number; error?: string }
interface ShareView {
  recordingId: string; title?: string; share: Share | null; links: string[]; embed?: { responsive: string; fixed: string; src: string }; views: number; expired: boolean
  qualities?: { height: number; width: number; kbps: number }[]; preparing?: Preparing
}

/** The one line the share dialog shows about the qualities; fixed text patterns, so the line only changes in place. */
export function qualityLine(v: Pick<ShareView, 'share' | 'qualities' | 'preparing'>): string {
  if (!v.share) return ''
  const p = v.preparing
  if (p?.state === 'running') return `Preparing qualities: ${p.height ? `${p.height}p` : 'main export'} ${Math.max(0, Math.min(100, Math.round(p.percent ?? 0)))}%`
  if (p?.state === 'queued') return 'Preparing qualities: waiting'
  if (p?.state === 'failed') return `Qualities not made: ${p.error ?? 'the encoder failed'}`
  const heights = (v.qualities ?? []).map((q) => `${q.height}p`)
  return heights.length > 0 ? `Qualities on the share page: Auto, ${heights.join(', ')}` : 'Qualities: the original only'
}
interface Settings {
  defaults: { privacy: Privacy; requireEmail: 'off' | 'ask' | 'require'; download: boolean; showViews: boolean; speed: number; expiryDays: number; listed: boolean }
  branding: { accent: string; name: string; hideBranding: boolean; logo: boolean }
  listener: { enabled: boolean; port: number }
  policy: { linkPrivacy: 'everyone' | 'person' | 'nobody'; downloads: boolean; privatePreview: boolean; domains: string[] }
  hostedAt: string
  autoCopy: boolean
}
interface Listener { enabled: boolean; port?: number; addresses: string[]; fingerprint?: string }
interface ExportResult { folder: string; zip: string; files: string[]; encrypted: boolean; bytes: number; hostedUrl?: string }

/**
 * Features that add a row to the Share dialog (the tunnel's "Make a public link"). Each is called once when a dialog is
 * built, with the dialog and the empty row reserved for it at the top of the link section; it fills the row in place and
 * can ask the dialog to refresh its links by dispatching `formrec:share-open` on it.
 */
export const shareDialogSlots: ((dialog: HTMLDialogElement, slot: HTMLElement) => void)[] = []

const SPEEDS = [0.5, 0.8, 1, 1.2, 1.5, 1.7, 2, 2.5]
const base = (id: string): string => `/api/share/recordings/${encodeURIComponent(id)}`

export const shareApi = {
  get: (id: string) => api.json<ShareView>(base(id), 'GET'),
  save: (id: string, body: Record<string, unknown>) => api.json<ShareView>(base(id), 'PUT', body),
  stop: (id: string) => api.json<{ stopped: boolean }>(base(id), 'DELETE'),
  codes: (id: string) => api.json<{ codes: { email: string; code: string; expiresAt: string }[] }>(`${base(id)}/codes`, 'GET'),
  make: (id: string, what: 'poster' | 'gif' | 'mp4') => api.json<{ file: string }>(`${base(id)}/make`, 'POST', { what }),
  exportPage: (id: string, password?: string) => api.json<ExportResult>(`${base(id)}/export`, 'POST', password ? { password } : {}),
  settings: () => api.json<{ settings: Settings; listener: Listener; ffmpeg: boolean }>('/api/share/settings', 'GET'),
  setSettings: (patch: Record<string, unknown>) => api.json<{ settings: Settings; listener: Listener }>('/api/share/settings', 'PUT', patch),
  list: (q = '') => api.json<{ shares: ShareView[]; listener: Listener }>(`/api/share/shares${q ? `?q=${encodeURIComponent(q)}` : ''}`, 'GET'),
  file: (id: string, what: 'gif' | 'mp4' | 'poster', download = false) => `${base(id)}/file/${what}?token=${encodeURIComponent(token())}${download ? '&download=1' : ''}`,
  zip: (id: string) => `${base(id)}/export.zip?token=${encodeURIComponent(token())}`,
}

/** "1m20s" for t= (R3-16). */
export function timeParam(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(s / 60)
  return m > 0 ? `${m}m${s % 60}s` : `${s}s`
}

export function linkAt(link: string, ms: number | undefined): string {
  if (!ms || ms < 1000) return link
  const u = new URL(link)
  u.searchParams.set('t', timeParam(ms))
  return u.toString()
}

/** The embed code with the chosen URL parameters (R3-19, R3-20). */
export function embedHtml(link: string, title: string, o: { fixed: boolean; autoplay: boolean; muted: boolean; hideTitle: boolean; t?: number; speed?: number }): string {
  const src = new URL(link.replace('/v/', '/e/'))
  src.search = ''
  if (o.autoplay) src.searchParams.set('autoplay', '1')
  if (o.muted) src.searchParams.set('muted', '1')
  if (o.hideTitle) src.searchParams.set('hide_title', '1')
  if (o.t && o.t >= 1000) src.searchParams.set('t', timeParam(o.t))
  if (o.speed && o.speed !== 1) src.searchParams.set('speed', String(o.speed))
  const s = src.toString().replace(/&/g, '&amp;')
  const t = title.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
  return o.fixed
    ? `<iframe src="${s}" title="${t}" width="640" height="360" frameborder="0" allow="fullscreen; picture-in-picture" allowfullscreen></iframe>`
    : `<div style="position:relative;padding-bottom:56.25%;height:0"><iframe src="${s}" title="${t}" frameborder="0" allow="fullscreen; picture-in-picture" allowfullscreen style="position:absolute;inset:0;width:100%;height:100%"></iframe></div>`
}

/** An email-ready snippet: the GIF (or poster) linking to the recording (R3-26). */
export function emailHtml(link: string, title: string, image: string | undefined): string {
  const t = title.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
  const l = link.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
  return image
    ? `<a href="${l}"><img src="${image.replace(/"/g, '&quot;')}" alt="${t}" width="480" style="max-width:100%;border-radius:8px"></a><br><a href="${l}">${t}</a>`
    : `<a href="${l}">${t}</a>`
}

/**
 * The social share buttons (R3-17), drawn from the first frame and disabled until there is a link. Their hrefs are not
 * built here: the integrations feature owns outgoing links (src/features/integrations/links.ts outgoingLinks) and the
 * dialog asks its targets route for them, around the link it is showing.
 */
export const SOCIAL_BUTTONS: readonly { id: string; label: string }[] = [
  { id: 'linkedin', label: 'LinkedIn' }, { id: 'x', label: 'X' }, { id: 'facebook', label: 'Facebook' }, { id: 'gmail', label: 'Gmail' }, { id: 'email', label: 'Email' },
]

export function parseList(text: string): string[] {
  return text.split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)
}

async function copy(text: string, el?: HTMLElement): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    if (el) {
      el.dataset['copied'] = 'true'
      setTimeout(() => { delete el.dataset['copied'] }, 1400)
    }
    return true
  } catch {
    return false
  }
}

const opt = (value: string, label: string): HTMLElement => h('option', { value }, label)
const field = (label: string, control: HTMLElement, attrs: Record<string, string> = {}): HTMLElement =>
  h('label', { class: 'sh-field', ...attrs }, h('span', { class: 'sh-label' }, label), control)
const check = (name: string, label: string): HTMLElement =>
  h('label', { class: 'sh-check' }, h('input', { type: 'checkbox', 'data-share-field': name }), h('span', {}, label))

// ---- the Share modal ----

function shareModal(ctx: PlayerContext): HTMLDialogElement {
  const rec = ctx.rec
  const q = <T extends HTMLElement = HTMLInputElement>(sel: string): T => dialog.querySelector<T>(sel)!
  const f = <T extends HTMLElement = HTMLInputElement>(name: string): T => q<T>(`[data-share-field="${name}"]`)
  const note = h('p', { class: 'sh-note', 'data-share-note': '', role: 'status' })
  const say = (text: string): void => { if (note.textContent !== text) note.textContent = text }
  const linkBox = h('input', { class: 'sh-input sh-mono', readonly: true, 'data-share-link': '', 'aria-label': 'Share link', value: '' }) as HTMLInputElement
  const embedBox = h('textarea', { class: 'sh-input sh-mono sh-code', readonly: true, rows: '3', 'data-share-embed': '', 'aria-label': 'Embed code' }) as HTMLTextAreaElement
  const emailBox = h('textarea', { class: 'sh-input sh-mono sh-code', readonly: true, rows: '2', 'data-share-email-html': '', 'aria-label': 'Email snippet' }) as HTMLTextAreaElement
  const views = h('span', { class: 'sh-pill', 'data-share-views': '' }, '0 views')
  const state = h('span', { class: 'sh-pill', 'data-share-state': '' }, 'Not shared')
  const social = h('div', { class: 'sh-row sh-social', 'data-share-social': '' },
    ...SOCIAL_BUTTONS.map((s) => h('a', { class: 'sh-btn', 'data-share-social-link': s.id, target: '_blank', rel: 'noopener noreferrer', href: '#', 'aria-disabled': 'true' }, s.label)))
  const qualityNote = h('p', { class: 'sh-hint sh-quality', 'data-share-qualities': '', role: 'status' })
  const codes = h('ul', { class: 'sh-codes', 'data-share-codes': '' })
  const exportOut = h('p', { class: 'sh-note sh-mono', 'data-share-export-out': '' })
  const zipLink = h('a', { class: 'sh-btn', 'data-share-zip': '', href: shareApi.zip(rec.id), download: `${rec.id}-share-page.zip`, hidden: true }, icon('download', 14), 'Download zip')
  const mp4Link = h('a', { class: 'sh-btn', 'data-share-mp4-link': '', href: shareApi.file(rec.id, 'mp4', true), hidden: true }, icon('download', 14), 'Download MP4')
  // Published to the relay, the public link comes first (the server puts it first in the links) and says so.
  const relay = relayShareSection(rec.id, rec.title)
  const linkHeading = h('h3', { class: 'sh-h3', 'data-share-link-heading': '' }, 'Link')
  const dialog = h('dialog', { class: 'sh-modal', 'data-share-modal': '', 'aria-labelledby': `sh-title-${rec.id}` },
    h('form', { method: 'dialog', class: 'sh-frame' },
      h('header', { class: 'sh-head' },
        h('h2', { class: 'sh-title', id: `sh-title-${rec.id}` }, icon('link', 16), 'Share'),
        state, views,
        h('button', { type: 'submit', class: 'sh-x', 'aria-label': 'Close', 'data-share-close': '' }, '×'),
      ),
      h('div', { class: 'sh-body' },
        relay.el,
        h('section', { class: 'sh-section', 'data-share-section': 'link' },
          linkHeading,
          h('div', { class: 'sh-row sh-slot', 'data-share-public-slot': '' }),
          h('div', { class: 'sh-row' }, linkBox, h('button', { type: 'button', class: 'sh-btn is-primary', 'data-share-copy': 'link' }, icon('link', 14), 'Copy link')),
          h('label', { class: 'sh-check' }, h('input', { type: 'checkbox', 'data-share-at-time': '' }), h('span', { 'data-share-at-label': '' }, 'Start at the current time')),
          social,
          qualityNote,
        ),
        h('section', { class: 'sh-section sh-grid', 'data-share-section': 'access' },
          field('Who can watch', h('select', { class: 'sh-input', 'data-share-field': 'privacy' },
            opt('link', 'Public: anyone with the link'), opt('workspace', 'Open to workspace: any signed-in person of it'), opt('people', 'Restricted: specific people, signed in'), opt('password', 'People with the password'))),
          field('Password', h('input', { class: 'sh-input', type: 'password', autocomplete: 'new-password', maxlength: '200', 'data-share-field': 'password', placeholder: 'Unchanged' })),
          field('People (emails)', h('textarea', { class: 'sh-input', rows: '2', 'data-share-field': 'people', placeholder: 'ana@example.com, sam@example.org' })),
          field('Email domains', h('input', { class: 'sh-input', 'data-share-field': 'domains', placeholder: 'example.com' })),
          field('Expires', h('select', { class: 'sh-input', 'data-share-field': 'expiry' },
            opt('keep', 'Keep as it is'), opt('0', 'Never'), opt('1', 'In 1 day'), opt('7', 'In 7 days'), opt('30', 'In 30 days'), opt('90', 'In 90 days'))),
          field('Ask for email', h('select', { class: 'sh-input', 'data-share-field': 'requireEmail' },
            opt('off', 'No'), opt('ask', 'Ask (viewers may skip)'), opt('require', 'Require'))),
          field('Recommended speed', h('select', { class: 'sh-input', 'data-share-field': 'speed' }, ...SPEEDS.map((s) => opt(String(s), `${s}x`)))),
          field('Accent colour', h('input', { class: 'sh-input sh-mono', 'data-share-field': 'accent', placeholder: '#f97316 (empty: the default)', maxlength: '7' })),
          field('Message', h('input', { class: 'sh-input', 'data-share-field': 'message', maxlength: '500', placeholder: 'Shown above the recording' }), { class: 'sh-field is-wide' }),
          h('div', { class: 'sh-checks is-wide' },
            check('download', 'Viewers may download'), check('showViews', 'Show the view count'), check('listed', 'List on the network front page'), check('hideBranding', 'Hide FormREC branding'),
            check('brandedPlayer', 'Branded player'), check('gifThumbnail', 'Animated GIF thumbnail')),
          h('div', { class: 'sh-row is-wide' },
            h('button', { type: 'button', class: 'sh-btn is-primary', 'data-share-save': '' }, icon('save', 14), 'Save link settings'),
            h('button', { type: 'button', class: 'sh-btn is-danger', 'data-share-stop': '' }, icon('trash', 14), 'Stop sharing')),
        ),
        h('section', { class: 'sh-section', 'data-share-section': 'codes' },
          h('h3', { class: 'sh-h3' }, 'Codes for people', h('button', { type: 'button', class: 'sh-btn is-small', 'data-share-codes-refresh': '' }, icon('refresh', 12), 'Refresh')),
          h('p', { class: 'sh-hint' }, 'A person on the list asks for a code on the share page; give them this one. Codes last 15 minutes.'),
          codes,
        ),
        h('section', { class: 'sh-section', 'data-share-section': 'embed' },
          h('h3', { class: 'sh-h3' }, 'Embed'),
          h('div', { class: 'sh-row' },
            h('select', { class: 'sh-input sh-auto', 'data-share-embed-size': '' }, opt('responsive', 'Responsive'), opt('fixed', 'Fixed 640 x 360')),
            h('label', { class: 'sh-check' }, h('input', { type: 'checkbox', 'data-share-embed-opt': 'autoplay' }), h('span', {}, 'Autoplay')),
            h('label', { class: 'sh-check' }, h('input', { type: 'checkbox', 'data-share-embed-opt': 'muted' }), h('span', {}, 'Muted')),
            h('label', { class: 'sh-check' }, h('input', { type: 'checkbox', 'data-share-embed-opt': 'hideTitle' }), h('span', {}, 'Hide title')),
          ),
          embedBox,
          h('div', { class: 'sh-row' }, h('button', { type: 'button', class: 'sh-btn', 'data-share-copy': 'embed' }, icon('code', 14), 'Copy embed code')),
          h('h3', { class: 'sh-h3' }, 'For email'),
          emailBox,
          h('div', { class: 'sh-row' },
            h('button', { type: 'button', class: 'sh-btn', 'data-share-make': 'gif' }, icon('film', 14), 'Make GIF thumbnail'),
            h('button', { type: 'button', class: 'sh-btn', 'data-share-copy': 'email' }, icon('link', 14), 'Copy for email')),
        ),
        h('section', { class: 'sh-section', 'data-share-section': 'export' },
          h('h3', { class: 'sh-h3' }, 'Anywhere: a page you host'),
          h('p', { class: 'sh-hint' }, 'A folder (and zip) with the page, the player, the media, captions, chapters and transcript, for any static host or your own domain. With a password the media is encrypted and the page decrypts it in the browser.'),
          h('div', { class: 'sh-row' },
            h('input', { class: 'sh-input', type: 'password', autocomplete: 'new-password', maxlength: '200', 'data-share-export-password': '', placeholder: 'Password (optional)', 'aria-label': 'Export password' }),
            h('button', { type: 'button', class: 'sh-btn', 'data-share-export': '' }, icon('download', 14), 'Export page'), zipLink),
          exportOut,
          h('div', { class: 'sh-row' }, h('button', { type: 'button', class: 'sh-btn', 'data-share-make': 'mp4' }, icon('film', 14), 'Make MP4'), mp4Link),
        ),
      ),
      note,
    ),
  ) as HTMLDialogElement
  for (const slot of shareDialogSlots) slot(dialog, q('[data-share-public-slot]'))
  let view: ShareView | undefined
  const embedOpts = (): Parameters<typeof embedHtml>[2] => ({
    fixed: q<HTMLSelectElement>('[data-share-embed-size]').value === 'fixed',
    autoplay: q('[data-share-embed-opt="autoplay"]').checked,
    muted: q('[data-share-embed-opt="muted"]').checked,
    hideTitle: q('[data-share-embed-opt="hideTitle"]').checked,
    t: q('[data-share-at-time]').checked ? ctx.now() : undefined,
  })
  const currentLink = (): string => {
    const first = view?.links[0]
    return first ? linkAt(first, q('[data-share-at-time]').checked ? ctx.now() : undefined) : ''
  }
  // The buttons keep their place; only href and aria-disabled change, when the owner's answer for the shown link arrives.
  let socialFor = 0
  const paintSocial = (link: string): void => {
    const mine = ++socialFor
    const apply = (links: { id: string; href: string }[]): void => {
      for (const a of social.querySelectorAll<HTMLAnchorElement>('[data-share-social-link]')) {
        const s = links.find((x) => x.id === a.dataset['shareSocialLink'])
        if (a.getAttribute('href') !== (s?.href ?? '#')) a.href = s?.href ?? '#'
        a.setAttribute('aria-disabled', String(!s))
      }
    }
    if (!/^https?:\/\//.test(link)) return apply([])
    void integrations.targets(rec.id, link).then((t) => { if (mine === socialFor) apply(t.links) }, () => { if (mine === socialFor) apply([]) })
  }
  const paintLinks = (): void => {
    const link = currentLink()
    linkBox.value = link || (view?.share ? 'Turn on sharing on this network in Settings, Sharing, to get a link' : 'Save link settings to make a link')
    embedBox.value = link ? embedHtml(view!.links[0]!, rec.title, embedOpts()) : ''
    const gif = link && view?.share ? `${new URL(link).origin}/s-api/${view.share.shareId}/media/gif` : undefined
    emailBox.value = link ? emailHtml(link, rec.title, gif) : ''
    paintSocial(link)
    q('[data-share-at-label]').textContent = `Start at ${clockOf(ctx.now())}`
    const heading = relay.el.dataset['published'] === 'true' ? 'Share link (public, on your relay)' : 'Link'
    if (linkHeading.textContent !== heading) linkHeading.textContent = heading
  }
  // While the qualities are being made the dialog asks again every 1.5 s, in place, until they are ready.
  let polling: ReturnType<typeof setTimeout> | undefined
  const watchQualities = (v: ShareView): void => {
    const line = qualityLine(v)
    if (qualityNote.textContent !== line) qualityNote.textContent = line
    clearTimeout(polling)
    if (v.share && (v.preparing?.state === 'running' || v.preparing?.state === 'queued')) {
      polling = setTimeout(() => {
        if (dialog.open) void shareApi.get(rec.id).then(watchQualities, () => undefined)
      }, 1500)
    }
  }
  dialog.addEventListener('close', () => clearTimeout(polling))
  relay.onChange = () => { void shareApi.get(rec.id).then(paint, (err: Error) => say(err.message)) }
  const paint = (v: ShareView): void => {
    view = v
    watchQualities(v)
    const s = v.share
    state.textContent = !s ? 'Not shared' : v.expired ? 'Expired' : s.privacy === 'link' ? 'Public' : s.privacy === 'password' ? 'Password' : s.privacy === 'workspace' ? 'Open to workspace' : 'Restricted'
    views.textContent = `${v.views} ${v.views === 1 ? 'view' : 'views'}`
    const d = s ?? undefined
    f<HTMLSelectElement>('privacy').value = d?.privacy ?? 'link'
    f('password').placeholder = d?.hasPassword ? 'Unchanged (set)' : 'Not set'
    f('password').value = ''
    f<HTMLTextAreaElement>('people').value = (d?.people ?? []).join(', ')
    f('domains').value = (d?.domains ?? []).join(', ')
    f<HTMLSelectElement>('expiry').value = 'keep'
    f<HTMLSelectElement>('requireEmail').value = d?.requireEmail ?? 'off'
    f<HTMLSelectElement>('speed').value = String(d?.speed ?? 1)
    f('accent').value = d?.branding.accent ?? ''
    f('message').value = d?.message ?? ''
    f('download').checked = d?.download ?? false
    f('showViews').checked = d?.showViews ?? true
    f('listed').checked = d?.listed ?? false
    f('hideBranding').checked = d?.branding.hideBranding ?? false
    void ws<{ brandedPlayer: boolean; gifThumbnail: boolean }>(`recordings/${rec.id}/settings`).then((own) => {
      f('brandedPlayer').checked = own.brandedPlayer
      f('gifThumbnail').checked = own.gifThumbnail
    }, () => undefined)
    q<HTMLButtonElement>('[data-share-stop]').disabled = !s
    say(s?.expiresAt ? `${v.expired ? 'Expired' : 'Expires'} ${new Date(s.expiresAt).toLocaleString()}` : s ? 'The link does not expire.' : '')
    paintLinks()
  }
  const values = (): Record<string, unknown> => {
    const body: Record<string, unknown> = {
      privacy: f<HTMLSelectElement>('privacy').value,
      people: parseList(f<HTMLTextAreaElement>('people').value),
      domains: parseList(f('domains').value),
      requireEmail: f<HTMLSelectElement>('requireEmail').value,
      speed: Number(f<HTMLSelectElement>('speed').value),
      accent: f('accent').value.trim(),
      message: f('message').value,
      download: f('download').checked,
      showViews: f('showViews').checked,
      listed: f('listed').checked,
      hideBranding: f('hideBranding').checked,
    }
    if (f('password').value) body['password'] = f('password').value
    const exp = f<HTMLSelectElement>('expiry').value
    if (exp !== 'keep') body['expiresInDays'] = Number(exp)
    return body
  }
  const refreshCodes = async (): Promise<void> => {
    const list = await shareApi.codes(rec.id).catch(() => ({ codes: [] }))
    codes.replaceChildren(...(list.codes.length === 0
      ? [h('li', { class: 'sh-hint' }, 'No one is waiting for a code.')]
      : list.codes.map((c) => h('li', { class: 'sh-code-row', 'data-share-code': c.email }, h('span', {}, c.email), h('strong', { class: 'sh-mono' }, c.code)))))
  }
  dialog.addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    const act = (sel: string): HTMLElement | null => t.closest<HTMLElement>(sel)
    if (act('[data-share-save]')) {
      void Promise.all([
        shareApi.save(rec.id, values()),
        ws(`recordings/${rec.id}/settings`, { method: 'PATCH', body: { brandedPlayer: f('brandedPlayer').checked, gifThumbnail: f('gifThumbnail').checked } }),
      ]).then(([v]) => { paint(v); say('Saved.'); void relay.refresh() }, (err: Error) => say(err.message))
    } else if (act('[data-share-stop]')) {
      if (!confirm('Stop sharing? The link stops working for everyone; a new share gets a new link.')) return
      void shareApi.stop(rec.id).then(() => shareApi.get(rec.id)).then((v) => { paint(v); say('Sharing stopped.'); void relay.refresh() }, (err: Error) => say(err.message))
    } else if (act('[data-share-copy]')) {
      const what = act('[data-share-copy]')!.dataset['shareCopy']
      const text = what === 'link' ? currentLink() : what === 'embed' ? embedBox.value : emailBox.value
      if (text) void copy(text, act('[data-share-copy]')!).then((ok) => say(ok ? 'Copied.' : 'The clipboard refused; select the text and copy it.'))
    } else if (act('[data-share-codes-refresh]')) {
      void refreshCodes()
    } else if (act('[data-share-make]')) {
      const what = act('[data-share-make]')!.dataset['shareMake'] as 'gif' | 'mp4'
      say(what === 'gif' ? 'Making the GIF...' : 'Making the MP4, this can take a while...')
      void shareApi.make(rec.id, what).then(() => {
        if (what === 'mp4') mp4Link.hidden = false
        say(what === 'gif' ? 'GIF ready; the email snippet uses it.' : 'MP4 ready.')
      }, (err: Error) => say(err.message))
    } else if (act('[data-share-export]')) {
      const pw = q('[data-share-export-password]').value
      say('Exporting...')
      void shareApi.exportPage(rec.id, pw || undefined).then((r) => {
        exportOut.textContent = `${r.folder}${r.hostedUrl ? `  ->  ${r.hostedUrl}` : ''}`
        zipLink.hidden = false
        say(r.encrypted ? 'Exported, encrypted with the password.' : 'Exported.')
      }, (err: Error) => say(err.message))
    }
  })
  dialog.addEventListener('change', (e) => {
    const t = e.target as HTMLElement
    if (t.closest('[data-share-at-time], [data-share-embed-size], [data-share-embed-opt]')) paintLinks()
  })
  dialog.addEventListener('formrec:share-open', () => {
    void relay.refresh().then(() => shareApi.get(rec.id)).then(paint, (err: Error) => say(err.message))
    void refreshCodes()
  })
  return dialog
}

function clockOf(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

playerActions.add({
  id: 'share',
  order: 10,
  render(ctx) {
    const modal = shareModal(ctx)
    const open = button('Share', 'link', { class: 'primary', 'data-share-open': '' })
    open.addEventListener('click', () => {
      if (!modal.isConnected) document.body.append(modal)
      modal.showModal()
      modal.dispatchEvent(new Event('formrec:share-open'))
    })
    ctx.signal.addEventListener('abort', () => modal.remove(), { once: true })
    // Opened from a library card's Share action.
    if (sessionStorage.getItem('formrec.share.open') === ctx.rec.id) {
      sessionStorage.removeItem('formrec.share.open')
      queueMicrotask(() => open.click())
    }
    return h('span', { class: 'sh-action', 'data-share-action': '' }, open)
  },
})

recordingActions.add({
  id: 'share',
  label: 'Share',
  order: 10,
  run(rec: Recording) {
    sessionStorage.setItem('formrec.share.open', rec.id)
    location.hash = `#/f/${rec.id}`
  },
})

// ---- the Shared list (R3-66, R3-67) ----

function sharedView(): HTMLElement {
  const search = h('input', { class: 'sh-input', type: 'search', 'data-shared-search': '', placeholder: 'Search shared recordings', 'aria-label': 'Search shared recordings' }) as HTMLInputElement
  const status = h('p', { class: 'sh-hint', 'data-shared-status': '' }, ' ')
  const body = h('tbody', { 'data-shared-rows': '' })
  const table = h('table', { class: 'sh-table', 'data-shared-table': '' },
    h('thead', {}, h('tr', {}, h('th', {}, 'Recording'), h('th', {}, 'Who can watch'), h('th', {}, 'Views'), h('th', {}, 'Expires'), h('th', {}, 'Link'), h('th', {}, ''))),
    body)
  let timer: ReturnType<typeof setTimeout> | undefined
  const load = async (): Promise<void> => {
    try {
      const { shares, listener } = await shareApi.list(search.value)
      status.textContent = `${shares.length} shared. ${listener.enabled ? `Sharing on this network on port ${listener.port}.` : 'Sharing on this network is off (Settings, Sharing).'}`
      body.replaceChildren(...shares.map((v) => sharedRow(v, load)))
    } catch (error) {
      status.textContent = (error as Error).message
    }
  }
  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => void load(), 200) })
  void load()
  return h('section', { class: 'rv sh-shared', 'data-view': 'shared' },
    h('header', { class: 'rv-viewhead' }, h('h1', {}, 'Shared'), search,
      h('button', { type: 'button', class: 'sh-btn', 'data-settings-open': 'sharing', 'data-shared-settings': '' }, icon('shield', 14), 'Sharing settings')),
    status,
    h('div', { class: 'sh-table-box' }, table))
}

function sharedRow(v: ShareView, reload: () => Promise<void>): HTMLElement {
  const s = v.share!
  const privacy = h('select', { class: 'sh-input sh-auto', 'data-shared-privacy': v.recordingId, 'aria-label': 'Who can watch' },
    opt('link', 'Public'), opt('workspace', 'Open to workspace'), opt('people', 'Restricted'), opt('password', 'Password')) as HTMLSelectElement
  privacy.value = s.privacy
  privacy.addEventListener('change', () => {
    void shareApi.save(v.recordingId, { privacy: privacy.value }).then(() => reload(), (err: Error) => { alert(err.message); privacy.value = s.privacy })
  })
  const link = v.links[0]
  return h('tr', { 'data-shared-row': v.recordingId },
    h('td', {}, h('a', { href: `#/f/${v.recordingId}` }, v.title ?? v.recordingId), s.by === 'agent' ? h('span', { class: 'sh-pill' }, 'by an agent') : null),
    h('td', {}, privacy),
    h('td', { class: 'sh-mono' }, s.showViews ? String(v.views) : `${v.views} (hidden)`),
    h('td', {}, v.expired ? 'Expired' : s.expiresAt ? new Date(s.expiresAt).toLocaleDateString() : 'Never'),
    h('td', {}, link ? h('button', { type: 'button', class: 'sh-btn is-small', 'data-shared-copy': v.recordingId, onclick: (e) => void copy(link, e.currentTarget as HTMLElement) }, icon('link', 12), 'Copy') : h('span', { class: 'sh-hint' }, 'off')),
    h('td', {}, h('button', { type: 'button', class: 'sh-btn is-small is-danger', 'data-shared-stop': v.recordingId, onclick: () => {
      if (confirm('Stop sharing this recording?')) void shareApi.stop(v.recordingId).then(() => reload())
    } }, 'Stop')),
  )
}

viewRoutes.add({ id: 'shared', pattern: /^\/shared$/, title: 'Shared', view: () => sharedView() })
commands.add({ id: 'share.shared', label: 'Shared recordings', run: () => { location.hash = '#/shared' } })

// ---- Settings, Sharing ----

function settingsPage(): HTMLElement {
  const row = (label: string, hint: string, control: HTMLElement): HTMLElement =>
    h('div', { class: 'settings-row' }, h('div', { class: 'settings-label' }, h('strong', {}, label), h('span', {}, hint)), control)
  const sel = (name: string, ...options: [string, string][]): HTMLElement => h('select', { 'data-share-set': name }, ...options.map(([v, l]) => opt(v, l)))
  const tog = (name: string): HTMLElement => h('input', { type: 'checkbox', 'data-share-set': name, class: 'sh-toggle' })
  const text = (name: string, placeholder: string): HTMLElement => h('input', { class: 'sh-input sh-set-text', 'data-share-set': name, placeholder })
  const status = h('span', { class: 'settings-value mono', 'data-share-listener-state': '' }, 'Off')
  const note = h('p', { class: 'settings-note', 'data-share-settings-note': '', role: 'status' }, ' ')
  const page = h('div', { class: 'sh-settings', 'data-share-settings': '' },
    h('div', { class: 'settings-group' },
      row('Share on this network', 'An HTTPS listener on this computer\'s addresses serving only shared recordings, at unguessable links.', h('span', { class: 'sh-row' }, tog('listener.enabled'), status)),
      row('Port', 'The share listener\'s port (8773 unless changed).', h('input', { class: 'sh-input sh-port', type: 'number', min: '1024', max: '65535', 'data-share-set': 'listener.port' })),
      row('Copy link after saving', 'When a recording is saved, share it with the defaults below and copy its link.', tog('autoCopy')),
    ),
    h('h4', { class: 'sh-subhead' }, 'Defaults for new links'),
    h('div', { class: 'settings-group' },
      row('Who can watch', 'Each share can change it.', sel('defaults.privacy', ['link', 'Public: anyone with the link'], ['workspace', 'Open to workspace'], ['people', 'Restricted: specific people'], ['password', 'People with the password'])),
      row('Ask for email', 'Viewers give their email before watching.', sel('defaults.requireEmail', ['off', 'No'], ['ask', 'Ask'], ['require', 'Require'])),
      row('Recommended speed', 'What the share page plays at first.', sel('defaults.speed', ...SPEEDS.map((s) => [String(s), `${s}x`] as [string, string]))),
      row('Viewers may download', '', tog('defaults.download')),
      row('Where you host exported pages', 'For example https://videos.example.com/ ; exports get links, previews and a CNAME for it.', text('hostedAt', 'https://videos.example.com/')),
    ),
    h('h4', { class: 'sh-subhead' }, 'Policy and branding'),
    h('div', { class: 'settings-group' },
      row('Sharing policy', 'Who may make open links, passcodes, link expiry, downloads, link previews, allowed domains and view counts.', h('button', { type: 'button', class: 'btn', 'data-share-goto': 'policies' }, 'Open Policies')),
      row('Branding', 'The logo, name, accent and "Made with FormREC" on share pages.', h('button', { type: 'button', class: 'btn', 'data-share-goto': 'branding' }, 'Open Branding')),
    ),
    h('div', { class: 'sh-row' },
      h('button', { type: 'button', class: 'btn primary', 'data-share-settings-save': '' }, 'Save sharing settings'),
      h('a', { class: 'btn', href: '#/shared', 'data-share-shared-link': '' }, 'Open the Shared list')),
    note,
  )
  const fields = (): HTMLInputElement[] => Array.from(page.querySelectorAll<HTMLInputElement>('[data-share-set]'))
  const get = (o: Record<string, unknown>, keyPath: string): unknown => keyPath.split('.').reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], o)
  const fill = (s: Settings, l: Listener): void => {
    for (const el of fields()) {
      const v = get(s as unknown as Record<string, unknown>, el.dataset['shareSet']!)
      if (el.type === 'checkbox') el.checked = Boolean(v)
      else el.value = Array.isArray(v) ? v.join(', ') : String(v ?? '')
    }
    status.textContent = l.enabled ? `On, port ${l.port}` : 'Off'
  }
  const collect = (): Record<string, unknown> => {
    const out: Record<string, Record<string, unknown> | unknown> = {}
    for (const el of fields()) {
      const [a, b] = el.dataset['shareSet']!.split('.') as [string, string | undefined]
      let v: unknown = el.type === 'checkbox' ? el.checked : el.value
      if (el.type === 'number' || a === 'defaults' && b === 'speed') v = Number(v)
      if (b) out[a] = { ...(out[a] as object ?? {}), [b]: v }
      else out[a] = v
    }
    return out
  }
  const load = (): void => { void shareApi.settings().then((r) => fill(r.settings, r.listener), () => { note.textContent = 'Sharing settings are not available.' }) }
  page.addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    // The policy and branding are the workspace's sections: go to them through the dialog's own tab.
    const goto = t.closest<HTMLElement>('[data-share-goto]')?.dataset['shareGoto']
    if (goto) page.closest('[data-settings]')?.querySelector<HTMLElement>(`[data-settings-tab="${goto}"]`)?.click()
    if (t.closest('[data-share-settings-save]')) {
      note.textContent = 'Saving...'
      void shareApi.setSettings(collect()).then((r) => { fill(r.settings, r.listener); note.textContent = 'Saved.' }, (err: Error) => { note.textContent = err.message })
    }
  })
  load()
  return page
}

settingsSections.add({
  id: 'sharing',
  title: 'Sharing',
  order: 30,
  icon: () => icon('link', 18),
  render: settingsPage,
})

// ---- copy the link after saving (R3-01) ----

studioPlugins.add({
  id: 'share',
  order: 90,
  onState(state, _ctx, savedId) {
    if (state !== 'saved' || !savedId) return
    void (async () => {
      const { settings } = await shareApi.settings()
      if (!settings.autoCopy) return
      const v = await shareApi.save(savedId, {})
      if (v.links[0]) await copy(v.links[0])
    })().catch(() => undefined)
  },
})
