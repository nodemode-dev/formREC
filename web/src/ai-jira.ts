/**
 * "Send the prompt to Jira as a work item": the row at the foot of the player's Prompt for agent dialog. The person
 * picks agent or person, types a name, an email or a Jira account id, and sends; the server (POST
 * /api/integrations/agent-work-item/:id) creates the work item through the saved Jira connection and answers its key and
 * link. The row exists when the dialog is built, with a fixed height; opening the dialog only sets attributes and the
 * status text in place (zero layout shift).
 */
import { h } from './dom.js'
import { integrations, setText } from './features/integrations-api.js'
import type { PlayerContext } from './features/registry.js'
import { aiIcon, type Target } from './ai-client.js'

/** A Jira Cloud account id: 24 hex characters, or "<digits>:<uuid>". Anything else is a name or an email to look up. */
const ACCOUNT_ID = /^(?:[0-9a-f]{24}|\d+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

export type Assignee = { kind: 'agent' | 'person'; accountId?: string; query?: string }

/** The assignee the box means; undefined for an empty box (the work item is left unassigned). Pure, so tests check it. */
export function assigneeFrom(kind: 'agent' | 'person', text: string): Assignee | undefined {
  const t = text.trim()
  if (!t) return undefined
  return ACCOUNT_ID.test(t) ? { kind, accountId: t } : { kind, query: t }
}

export function jiraRow(ctx: PlayerContext, target: () => Target): { root: HTMLElement; refresh(): void } {
  const kind = h('select', { class: 'ai-select', 'data-ai-jira-kind': '', 'aria-label': 'Assign to' },
    h('option', { value: 'agent' }, 'Agent'), h('option', { value: 'person' }, 'Person')) as HTMLSelectElement
  const who = h('input', { class: 'ai-input', type: 'text', 'data-ai-jira-who': '', 'aria-label': 'Assignee name, email or account id', placeholder: 'Assignee name, email or account id (optional)', maxlength: '200', autocomplete: 'off' }) as HTMLInputElement
  const send = h('button', { type: 'button', class: 'ai-btn', 'data-ai-jira-send': '', 'data-ready': 'false' }, aiIcon('agent'), 'Send to Jira') as HTMLButtonElement
  const status = h('p', { class: 'ai-jira-status', 'data-ai-jira-status': '', 'aria-live': 'polite' }, 'Opens the prompt as a Jira work item.')
  const link = h('a', { class: 'ai-jira-link', 'data-ai-jira-link': '', target: '_blank', rel: 'noopener noreferrer', hidden: true }, '') as HTMLAnchorElement
  const root = h('div', { class: 'ai-jira', 'data-ai-jira': '' }, h('div', { class: 'ai-jira-row' }, kind, who, send), h('div', { class: 'ai-jira-out' }, status, link))
  let connected: boolean | undefined
  const refresh = (): void => {
    void integrations.targets(ctx.rec.id).then((t) => {
      connected = t.connected['jira'] === true
      send.dataset['ready'] = String(connected)
      if (!connected) setText(status, 'Jira is not connected: add the site, email, API token and project in Settings, Integrations.')
    }, () => undefined)
  }
  send.addEventListener('click', () => {
    if (send.dataset['busy'] === 'true') return
    if (connected === false) return setText(status, 'Jira is not connected: add the site, email, API token and project in Settings, Integrations.')
    send.dataset['busy'] = 'true'
    setText(status, 'Creating the work item...')
    link.hidden = true
    const assignee = assigneeFrom(kind.value as 'agent' | 'person', who.value)
    void integrations.agentWorkItem(ctx.rec.id, { target: target(), ...(assignee ? { assignee } : {}) }).then((done) => {
      setText(status, `Created ${done.id}${done.assignee ? ` for ${done.assignee.displayName ?? 'the assignee'}` : ' (unassigned)'}${done.truncated ? '; the prompt was cut to fit Jira' : ''}.`)
      setText(link, done.id)
      link.href = done.url
      link.hidden = false
    }, (error: Error) => setText(status, error.message)).finally(() => { delete send.dataset['busy'] })
  })
  return { root, refresh }
}
