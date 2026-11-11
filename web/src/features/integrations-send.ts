/**
 * The player's "Send to" menu: post to Slack or Teams, create an issue (through the API when a token is saved, else
 * a prefilled new issue page), publish or download a page, share by email or on social sites, and copy a rich link.
 * The menu and every item exist when the player is drawn; opening it fetches the links once and only changes
 * attributes and the status line's text.
 */
import { h } from '../dom.js'
import { icon } from '../view-kit.js'
import type { PlayerContext } from './registry.js'
import { integrations, setText, type Targets } from './integrations-api.js'

interface Item { id: string; label: string; needs?: string }
const GROUPS: { title: string; items: Item[] }[] = [
  { title: 'Post', items: [{ id: 'slack', label: 'Slack', needs: 'slack' }, { id: 'teams', label: 'Microsoft Teams', needs: 'teams' }] },
  { title: 'Create an issue', items: [{ id: 'jira', label: 'Jira' }, { id: 'linear', label: 'Linear' }, { id: 'github', label: 'GitHub' }, { id: 'gitlab', label: 'GitLab', needs: 'gitlab' }] },
  { title: 'Page', items: [{ id: 'formmd', label: 'Publish to form.md', needs: 'formmd' }, { id: 'formmd-transcript', label: 'Publish to form.md with the transcript', needs: 'formmd' }, { id: 'confluence', label: 'Publish to Confluence', needs: 'confluence' }, { id: 'page-md', label: 'Download Markdown' }, { id: 'page-html', label: 'Download HTML' }] },
  { title: 'Share', items: [{ id: 'email', label: 'Email' }, { id: 'gmail', label: 'Gmail' }, { id: 'linkedin', label: 'LinkedIn' }, { id: 'x', label: 'X' }, { id: 'facebook', label: 'Facebook' }] },
  { title: 'Copy', items: [{ id: 'copy-link', label: 'Copy link' }, { id: 'copy-rich', label: 'Copy as rich link' }, { id: 'copy-md', label: 'Copy as Markdown' }] },
]

/** Where an item goes, given the links and what is connected. Pure, so tests can check it. */
export function plan(id: string, t: Targets): { kind: 'open'; url: string } | { kind: 'api'; to: string; transcript?: boolean } | { kind: 'copy'; text: string; html?: string } | { kind: 'download'; format: 'md' | 'html' } | { kind: 'missing'; why: string } {
  switch (id) {
    case 'slack': case 'teams': case 'formmd': case 'confluence':
      return t.connected[id] ? { kind: 'api', to: id } : { kind: 'missing', why: 'Connect it in Settings, Integrations.' }
    case 'formmd-transcript':
      return t.connected['formmd'] ? { kind: 'api', to: 'formmd', transcript: true } : { kind: 'missing', why: 'Connect form.md in Settings, Integrations.' }
    case 'jira': case 'linear': case 'github': {
      if (t.connected[id] && (id !== 'github' || t.connected['github-token'] === true)) return { kind: 'api', to: id }
      const url = t.newIssue[id]
      return url ? { kind: 'open', url } : { kind: 'missing', why: 'Add the project in Settings, Integrations.' }
    }
    case 'gitlab': return t.newIssue.gitlab ? { kind: 'open', url: t.newIssue.gitlab } : { kind: 'missing', why: 'Add the GitLab project in Settings, Integrations.' }
    case 'page-md': return { kind: 'download', format: 'md' }
    case 'page-html': return { kind: 'download', format: 'html' }
    case 'email': return { kind: 'open', url: t.mailto }
    case 'gmail': return { kind: 'open', url: t.gmail }
    case 'linkedin': return { kind: 'open', url: t.social.linkedin }
    case 'x': return { kind: 'open', url: t.social.x }
    case 'facebook': return { kind: 'open', url: t.social.facebook }
    case 'copy-link': return { kind: 'copy', text: t.link }
    case 'copy-rich': return { kind: 'copy', text: t.richLink.text, html: t.richLink.html }
    case 'copy-md': return { kind: 'copy', text: t.richLink.markdown }
    default: return { kind: 'missing', why: 'Not available.' }
  }
}

async function copy(text: string, html?: string): Promise<void> {
  if (html && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
    await navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob([text], { type: 'text/plain' }), 'text/html': new Blob([html], { type: 'text/html' }) })])
    return
  }
  await navigator.clipboard.writeText(text)
}

export function sendMenu(ctx: PlayerContext): HTMLElement {
  const status = h('p', { class: 'ig-send-status', 'data-ig-send-status': '', 'aria-live': 'polite' }, 'Choose where to send this recording.')
  const items = GROUPS.map((g) => h('div', { class: 'ig-send-group', role: 'group', 'aria-label': g.title },
    h('span', { class: 'ig-send-head' }, g.title),
    ...g.items.map((i) => h('button', { type: 'button', class: 'rv-menu-item ig-send-item', role: 'menuitem', 'data-ig-send': i.id, 'data-ready': i.needs ? 'false' : 'true' }, i.label))))
  const menu = h('details', { class: 'rv-more ig-send', 'data-integrations-send': '' },
    h('summary', { class: 'rv-btn', 'aria-label': 'Send to' }, icon('external', 14), h('span', { class: 'rv-label' }, 'Send to')),
    h('div', { class: 'rv-menu ig-send-menu', role: 'menu' }, ...items, status))
  let targets: Promise<Targets> | undefined
  const load = () => {
    targets ??= integrations.targets(ctx.rec.id).then((t) => {
      for (const b of menu.querySelectorAll<HTMLElement>('[data-ig-send]')) {
        const p = plan(b.dataset['igSend'] ?? '', t)
        const ready = String(p.kind !== 'missing')
        if (b.dataset['ready'] !== ready) b.dataset['ready'] = ready
      }
      if (t.local) setText(status, 'No share link yet: the link opens on this computer only.')
      return t
    })
    targets.catch(() => { targets = undefined })
    return targets
  }
  menu.addEventListener('toggle', () => { if (menu.hasAttribute('open')) void load().catch((e: Error) => setText(status, e.message)) })
  menu.addEventListener('click', (e) => {
    const id = (e.target as HTMLElement).closest<HTMLElement>('[data-ig-send]')?.dataset['igSend']
    if (!id) return
    void (async () => {
      try {
        const t = await load()
        const p = plan(id, t)
        if (p.kind === 'missing') { setText(status, p.why); return }
        if (p.kind === 'open') { window.open(p.url, '_blank', 'noopener'); setText(status, 'Opened in a new tab.'); return }
        if (p.kind === 'copy') { await copy(p.text, p.html); setText(status, 'Copied.'); return }
        if (p.kind === 'download') {
          const blob = await integrations.page(ctx.rec.id, p.format)
          const a = h('a', { href: URL.createObjectURL(blob), download: `${ctx.rec.id}.${p.format}` }) as HTMLAnchorElement
          a.click()
          setTimeout(() => URL.revokeObjectURL(a.href), 10_000)
          setText(status, 'Downloaded.')
          return
        }
        setText(status, 'Sending...')
        const done = await integrations.send(ctx.rec.id, p.to, p.transcript)
        if (done.url) {
          const how = done.video === 'uploaded' ? ' (with the video)' : done.video === 'unchanged' ? ' (the video there is current)' : done.videoNote ? ` (${done.videoNote}; the link is a card)` : ''
          setText(status, `${done.updated ? 'Updated' : 'Created'}: ${done.url}${how}${done.local ? ' (the recording link opens on this computer only)' : ''}`)
          window.open(done.url, '_blank', 'noopener')
        }
        else setText(status, done.local ? 'Posted (the link opens on this computer only).' : 'Posted.')
      } catch (error) {
        setText(status, (error as Error).message)
      }
    })()
  })
  return menu
}
